// Notably on Cloudflare Workers: the site itself is static (public/), served by
// Workers assets. This Worker answers /api/* only:
//   - sign-in with Google (ID token from Google Identity Services) and sessions;
//   - the signed-in user's decks, so they follow the account to every device;
//   - Quizlet sets by link (worker/quizlet.js), for everyone, without sign-in;
//   - free AI for signed-in users: an open model on Cloudflare Workers AI makes
//     or reworks a deck, with a daily limit per person (the free Workers AI
//     allowance is shared by the whole site).
//
// Bindings (wrangler.jsonc):
//   DB               D1 database (tables are created on first use)
//   GOOGLE_CLIENT_ID OAuth client ID of type "Web application" (not a secret)
//   AI               Workers AI
//   FREE_AI_PER_DAY  AI requests per person per day (default 5)
//   FREE_AI_MODEL    optional: model to try first
import { SYSTEM, JSON_FORMAT, DECK_SCHEMA, cleanDeck } from "../public/prompt.js";
import { handleQuizlet } from "./quizlet.js";

const SESSION_COOKIE = "nb_session";
const SESSION_DAYS = 30;
const MAX_DECK_BYTES = 1_000_000;
const MAX_DECKS = 1000;
// Open models on Workers AI, best first; the next one is tried if a model is missing or fails.
const FREE_MODELS = ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/meta/llama-3.1-8b-instruct-fast"];
const MAX_INPUT_CHARS = 36000; // fits the models' context with room for the answer

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/api/")) return new Response("Not found", { status: 404 });
    try {
      return await route(req, env, url);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, code: e.code }, e.status);
      console.error(e);
      return json({ error: "Ошибка на сервере. Попробуй ещё раз." }, 500);
    }
  },
};

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });

const accountsOn = (env) => Boolean(env.DB && env.GOOGLE_CLIENT_ID);

async function route(req, env, url) {
  const p = url.pathname;
  const m = req.method;

  if (p === "/api/quizlet") return handleQuizlet(req, url, env);

  if (p === "/api/status" && m === "GET") {
    if (!accountsOn(env)) return json({ ai: false, accounts: false });
    const user = await currentUser(req, env);
    const freeAi = Boolean(env.AI);
    return json({
      ai: false,
      accounts: true,
      googleClientId: env.GOOGLE_CLIENT_ID,
      freeAi,
      freeLimit: dailyLimit(env),
      user: user && { ...publicUser(user), freeLeft: freeAi ? dailyLimit(env) - (await usedToday(env, user.id)) : 0 },
    });
  }

  if (!accountsOn(env)) throw new HttpError(404, "Вход на этом сайте не настроен");
  // Every request that changes something must come from our own page: a custom
  // header forces a CORS preflight that other sites cannot pass.
  if (m !== "GET" && (req.headers.get("x-notably") !== "1" || !sameOrigin(req, url))) {
    throw new HttpError(403, "Запрос отклонён");
  }

  if (p === "/api/auth/google" && m === "POST") return signIn(req, env, url);
  if (p === "/api/auth/logout" && m === "POST") return signOut(req, env, url);

  const user = await currentUser(req, env);
  if (!user) throw new HttpError(401, "Войди в аккаунт", "signed_out");

  if (p === "/api/me" && m === "DELETE") {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM decks WHERE user_id = ?").bind(user.id),
      env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id),
      env.DB.prepare("DELETE FROM ai_usage WHERE user_id = ?").bind(user.id),
      env.DB.prepare("DELETE FROM users WHERE id = ?").bind(user.id),
    ]);
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0, url) });
  }

  if (p === "/api/decks" && m === "GET") {
    const { results } = await env.DB.prepare("SELECT data FROM decks WHERE user_id = ?").bind(user.id).all();
    return new Response(`{"decks":[${results.map((r) => r.data).join(",")}]}`, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
  }
  const deckPath = /^\/api\/decks\/([\w-]{1,64})$/.exec(p);
  if (deckPath && m === "PUT") return putDeck(req, env, user, deckPath[1]);
  if (deckPath && m === "DELETE") {
    await env.DB.prepare("DELETE FROM decks WHERE user_id = ? AND id = ?").bind(user.id, deckPath[1]).run();
    return json({ ok: true });
  }

  if (p === "/api/free-ai" && m === "POST") return freeAi(req, env, user);

  throw new HttpError(404, "Нет такого адреса");
}

function sameOrigin(req, url) {
  const o = req.headers.get("origin");
  return !o || o === url.origin;
}

/* ---------------- storage ---------------- */
let schemaReady = null;
function ensureSchema(db) {
  schemaReady ??= db
    .batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, email TEXT, name TEXT, picture TEXT,
        api_key_enc TEXT, api_key_hint TEXT, created_at INTEGER, seen_at INTEGER)`),
      db.prepare(`CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL)`),
      db.prepare("CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id)"),
      db.prepare(`CREATE TABLE IF NOT EXISTS decks (
        user_id TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER,
        PRIMARY KEY (user_id, id))`),
      db.prepare(`CREATE TABLE IF NOT EXISTS ai_usage (
        user_id TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (user_id, day))`),
    ])
    .catch((e) => {
      schemaReady = null;
      throw e;
    });
  return schemaReady;
}

async function currentUser(req, env) {
  const token = cookie(req, SESSION_COOKIE);
  if (!token) return null;
  await ensureSchema(env.DB);
  return env.DB.prepare(
    "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?",
  )
    .bind(await sha256(token), Date.now())
    .first();
}

const publicUser = (u) => ({ name: u.name, email: u.email, picture: u.picture });

function cookie(req, name) {
  for (const part of (req.headers.get("cookie") || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

function sessionCookie(value, maxAge, url) {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/* ---------------- sign-in with Google ---------------- */
async function signIn(req, env, url) {
  const { credential } = await req.json().catch(() => ({}));
  if (typeof credential !== "string") throw new HttpError(400, "Нет данных входа");
  const claims = await verifyGoogleToken(credential, env);
  await ensureSchema(env.DB);
  const now = Date.now();
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, email, name, picture, created_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET email = excluded.email, name = excluded.name, picture = excluded.picture, seen_at = excluded.seen_at`,
    ).bind(claims.sub, claims.email, claims.name || claims.email, claims.picture || "", now, now),
    env.DB.prepare("INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)").bind(await sha256(token), claims.sub, now + SESSION_DAYS * 864e5),
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
  ]);
  const user = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(claims.sub).first();
  const freeLeft = env.AI ? dailyLimit(env) - (await usedToday(env, user.id)) : 0;
  return json({ user: { ...publicUser(user), freeLeft } }, 200, { "set-cookie": sessionCookie(token, SESSION_DAYS * 86400, url) });
}

async function signOut(req, env, url) {
  const token = cookie(req, SESSION_COOKIE);
  if (token) {
    await ensureSchema(env.DB);
    await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(await sha256(token)).run();
  }
  return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0, url) });
}

let googleKeys = { keys: [], until: 0 };
async function googleKey(kid, env, refresh = false) {
  if (refresh || Date.now() > googleKeys.until) {
    const res = await fetch(env.GOOGLE_JWKS_URL || "https://www.googleapis.com/oauth2/v3/certs");
    if (!res.ok) throw new HttpError(502, "Google сейчас недоступен — попробуй войти через минуту");
    const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get("cache-control") || "")?.[1] || 3600);
    googleKeys = { keys: (await res.json()).keys || [], until: Date.now() + maxAge * 1000 };
  }
  const jwk = googleKeys.keys.find((k) => k.kid === kid);
  if (!jwk && !refresh) return googleKey(kid, env, true); // Google rotated its keys
  return jwk;
}

async function verifyGoogleToken(token, env) {
  const bad = () => new HttpError(401, "Google не подтвердил вход — попробуй ещё раз");
  const [h, p, s] = token.split(".");
  if (!h || !p || !s) throw bad();
  let header, claims;
  try {
    header = JSON.parse(new TextDecoder().decode(unbase64url(h)));
    claims = JSON.parse(new TextDecoder().decode(unbase64url(p)));
  } catch {
    throw bad();
  }
  if (header.alg !== "RS256") throw bad();
  const jwk = await googleKey(header.kid, env);
  if (!jwk) throw bad();
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, unbase64url(s), new TextEncoder().encode(`${h}.${p}`));
  const now = Date.now() / 1000;
  if (
    !ok ||
    claims.aud !== env.GOOGLE_CLIENT_ID ||
    !["accounts.google.com", "https://accounts.google.com"].includes(claims.iss) ||
    !(claims.exp > now - 60) ||
    !claims.sub
  ) {
    throw bad();
  }
  if (claims.email && claims.email_verified === false) throw new HttpError(401, "Почта этого Google-аккаунта не подтверждена");
  return claims;
}

/* ---------------- decks ---------------- */
async function putDeck(req, env, user, id) {
  const text = await req.text();
  if (text.length > MAX_DECK_BYTES) throw new HttpError(413, "Колода слишком большая для облака", "invalid_argument");
  let deck;
  try {
    deck = JSON.parse(text).deck;
  } catch {
    throw new HttpError(400, "Неверные данные колоды", "invalid_argument");
  }
  if (!deck || deck.id !== id || !Array.isArray(deck.cards)) throw new HttpError(400, "Неверные данные колоды", "invalid_argument");
  const exists = await env.DB.prepare("SELECT 1 FROM decks WHERE user_id = ? AND id = ?").bind(user.id, id).first();
  if (!exists) {
    const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM decks WHERE user_id = ?").bind(user.id).first();
    if (n >= MAX_DECKS) throw new HttpError(507, "В аккаунте слишком много колод — удали старые", "quota_exceeded");
  }
  await env.DB.prepare(
    `INSERT INTO decks (user_id, id, data, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
  )
    .bind(user.id, id, JSON.stringify(deck), Date.now())
    .run();
  return json({ ok: true });
}

/* ---------------- free AI (Cloudflare Workers AI) ---------------- */
const dailyLimit = (env) => Math.max(0, Number(env.FREE_AI_PER_DAY ?? 5) || 0);
const today = () => new Date().toISOString().slice(0, 10);

async function usedToday(env, userId) {
  await ensureSchema(env.DB);
  const row = await env.DB.prepare("SELECT n FROM ai_usage WHERE user_id = ? AND day = ?").bind(userId, today()).first();
  return row?.n || 0;
}

/**
 * Makes or reworks a deck with an open model. The page sends the material and the
 * instructions (built by public/prompt.js); the answer is the deck as JSON.
 */
async function freeAi(req, env, user) {
  if (!env.AI) throw new HttpError(503, "Бесплатный ИИ на этом сайте не включён");
  const used = await usedToday(env, user.id);
  const limit = dailyLimit(env);
  if (used >= limit) throw new HttpError(429, `На сегодня бесплатные запросы к ИИ закончились (${limit} в день). Завтра будут новые — а карточки без ИИ работают всегда.`, "limit");
  const { input } = await req.json().catch(() => ({}));
  if (typeof input !== "string" || !input.trim()) throw new HttpError(400, "Пустой запрос");
  let text = input;
  let cut = false;
  if (text.length > MAX_INPUT_CHARS) {
    // keep the instructions at the end, shorten the material
    const tail = text.slice(-4000);
    text = text.slice(0, MAX_INPUT_CHARS - tail.length) + "\n[…материал сокращён…]\n" + tail;
    cut = true;
  }
  const messages = [
    { role: "system", content: `${SYSTEM}\n\n${JSON_FORMAT}` },
    { role: "user", content: text },
  ];
  const models = [...new Set([env.FREE_AI_MODEL, ...FREE_MODELS].filter(Boolean))];
  let lastErr = null;
  for (const model of models) {
    for (const jsonMode of [true, false]) {
      let out;
      try {
        out = await env.AI.run(model, {
          messages,
          max_tokens: 4096,
          temperature: 0.3,
          ...(jsonMode ? { response_format: { type: "json_schema", json_schema: DECK_SCHEMA } } : {}),
        });
      } catch (e) {
        const msg = String(e?.message || e);
        if (/4006|daily free allocation|neurons/i.test(msg)) {
          throw new HttpError(429, "Бесплатный ИИ на сегодня исчерпан для всего сайта. Попробуй завтра — а карточки без ИИ работают всегда.", "quota");
        }
        lastErr = msg;
        continue;
      }
      const deck = parseDeck(out);
      if (deck?.cards.length) {
        await env.DB.prepare(
          `INSERT INTO ai_usage (user_id, day, n) VALUES (?, ?, 1)
           ON CONFLICT(user_id, day) DO UPDATE SET n = n + 1`,
        ).bind(user.id, today()).run();
        return json({ deck: { ...deck, model }, left: limit - used - 1, cut });
      }
      lastErr = "unreadable answer";
    }
  }
  console.error("free AI failed:", lastErr);
  throw new HttpError(502, "ИИ не справился с этим материалом. Попробуй ещё раз, сократи текст или сделай карточки без ИИ.");
}

/** The model's answer as a clean deck; tolerates code fences, <think> blocks and a cut-off ending. */
function parseDeck(out) {
  let raw = out?.response ?? out?.choices?.[0]?.message?.content ?? out;
  if (raw && typeof raw === "object") return safeClean(raw);
  if (typeof raw !== "string") return null;
  raw = raw.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/```(?:json)?/g, "");
  const start = raw.indexOf("{");
  if (start < 0) return null;
  raw = raw.slice(start);
  try {
    return safeClean(JSON.parse(raw.slice(0, raw.lastIndexOf("}") + 1)));
  } catch {
    // cut off mid-way: keep the cards that are complete
    const lastCard = raw.lastIndexOf("},");
    if (lastCard < 0) return null;
    try {
      return safeClean(JSON.parse(raw.slice(0, lastCard + 1) + "]}"));
    } catch {
      return null;
    }
  }
}

function safeClean(d) {
  try {
    return cleanDeck(d);
  } catch {
    return null;
  }
}

/* ---------------- helpers ---------------- */
async function sha256(text) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

function base64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unbase64url(s) {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
