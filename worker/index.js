// Notably on Cloudflare Workers: the site itself is static (public/), served by
// Workers assets. This Worker answers /api/* only:
//   - sign-in with Google (ID token from Google Identity Services) and sessions;
//   - the signed-in user's decks, so they follow the account to every device;
//   - the user's own Claude API key, stored encrypted, and a pass-through to the
//     Claude API that adds that key. The browser builds the request with the
//     Anthropic SDK; the Worker only streams bytes, which keeps its CPU time tiny
//     and needs no libraries at all.
//
// Bindings (wrangler.jsonc / dashboard):
//   DB               D1 database (tables are created on first use)
//   GOOGLE_CLIENT_ID OAuth client ID of type "Web application" (not a secret)
//   KEY_SECRET       secret used to encrypt the users' API keys
const SESSION_COOKIE = "nb_session";
const SESSION_DAYS = 30;
const MAX_DECK_BYTES = 1_000_000;
const MAX_DECKS = 1000;
const ANTHROPIC_URL = "https://api.anthropic.com";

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

  if (p === "/api/status" && m === "GET") {
    if (!accountsOn(env)) return json({ ai: false, accounts: false });
    const user = await currentUser(req, env);
    return json({ ai: Boolean(user?.api_key_enc), accounts: true, googleClientId: env.GOOGLE_CLIENT_ID, user: user && publicUser(user) });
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
      env.DB.prepare("DELETE FROM users WHERE id = ?").bind(user.id),
    ]);
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0, url) });
  }
  if (p === "/api/key" && m === "PUT") return saveKey(req, env, user);
  if (p === "/api/key" && m === "DELETE") {
    await env.DB.prepare("UPDATE users SET api_key_enc = NULL, api_key_hint = NULL WHERE id = ?").bind(user.id).run();
    return json({ user: publicUser({ ...user, api_key_enc: null, api_key_hint: null }) });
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

  if ((p === "/api/anthropic/v1/messages" && m === "POST") || (p === "/api/anthropic/v1/models" && m === "GET")) {
    return passToClaude(req, env, user, p.slice("/api/anthropic".length) + url.search);
  }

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

const publicUser = (u) => ({ name: u.name, email: u.email, picture: u.picture, hasKey: Boolean(u.api_key_enc), keyHint: u.api_key_hint || "" });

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
  return json({ user: publicUser(user) }, 200, { "set-cookie": sessionCookie(token, SESSION_DAYS * 86400, url) });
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

/* ---------------- the user's Claude API key ---------------- */
async function saveKey(req, env, user) {
  if (!env.KEY_SECRET) throw new HttpError(503, "Владелец сайта ещё не включил хранение ключей (нет KEY_SECRET)");
  const { key } = await req.json().catch(() => ({}));
  const apiKey = typeof key === "string" ? key.trim() : "";
  if (!/^sk-ant-[\w-]{20,}$/.test(apiKey)) {
    throw new HttpError(400, "Это не похоже на ключ Claude API — он начинается с sk-ant-");
  }
  // The page checks the key right after saving (one small call through passToClaude) and removes it if Anthropic refuses it.
  const enc = await encrypt(apiKey, user.id, env);
  const hint = `${apiKey.slice(0, 7)}…${apiKey.slice(-4)}`;
  await env.DB.prepare("UPDATE users SET api_key_enc = ?, api_key_hint = ? WHERE id = ?").bind(enc, hint, user.id).run();
  return json({ user: publicUser({ ...user, api_key_enc: enc, api_key_hint: hint }) });
}

async function aesKey(env) {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`notably-api-keys:${env.KEY_SECRET}`));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encrypt(text, userId, env) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(userId) }, await aesKey(env), new TextEncoder().encode(text));
  return `v1.${base64url(iv)}.${base64url(new Uint8Array(ct))}`;
}

async function decrypt(enc, userId, env) {
  const [v, iv, ct] = enc.split(".");
  if (v !== "v1") throw new Error("unknown key format");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unbase64url(iv), additionalData: new TextEncoder().encode(userId) }, await aesKey(env), unbase64url(ct));
  return new TextDecoder().decode(pt);
}

/**
 * Streams the browser's request to the Claude API with the user's own key and
 * streams the answer back. Errors use the API's error shape, so the SDK in the
 * browser reports them like any other API error.
 */
async function passToClaude(req, env, user, apiPath) {
  const fail = (status, type, message) => json({ type: "error", error: { type, message } }, status);
  if (!user.api_key_enc) return fail(400, "notably_no_key", "Добавь свой ключ Claude в аккаунте");
  let apiKey;
  try {
    apiKey = await decrypt(user.api_key_enc, user.id, env);
  } catch {
    return fail(400, "notably_no_key", "Сохранённый ключ не читается — добавь его заново");
  }
  // The same header the Anthropic SDK itself sends the key in.
  const headers = new Headers({ "content-type": "application/json", authorization: `Bearer ${apiKey}` });
  for (const h of ["anthropic-version", "anthropic-beta", "accept"]) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }
  const upstream = await fetch(`${env.ANTHROPIC_BASE_URL || ANTHROPIC_URL}${apiPath}`, {
    method: req.method,
    headers,
    body: req.method === "POST" ? req.body : undefined,
  });
  const out = new Headers();
  for (const h of ["content-type", "request-id", "retry-after", "x-should-retry"]) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set("cache-control", "no-store");
  return new Response(upstream.body, { status: upstream.status, headers: out });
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
