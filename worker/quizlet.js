// Reads a public Quizlet set from its link: GET /api/quizlet?url=<link>
// → { id, title, url, cards: [{ term, definition }] }.
//
// Only quizlet.com is ever fetched, and only by set number, so this is not an
// open proxy. It answers any origin (no cookies are read), so the claude.ai copy
// of the site can use it too. Quizlet has no public API: first the JSON its own
// pages load is tried, then the set page itself. Quizlet may refuse requests
// from servers; then the answer is 502 with code "blocked".

const ORIGIN = "https://quizlet.com";
const MAX_CARDS = 2000;
const CACHE_SECONDS = 3600;
const HEADERS = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  accept: "text/html,application/json;q=0.9,*/*;q=0.8",
  "accept-language": "ru,en;q=0.8",
};

export class QuizletError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const CORS = { "access-control-allow-origin": "*" };
const answer = (data, status = 200, cache = "no-store") =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": cache, ...CORS },
  });

/** The set number in a Quizlet link, or null. Short share links (quizlet.com/_abc) return "short". */
export function setIdOf(link) {
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(link) ? link : "https://" + link);
  } catch {
    return null;
  }
  if (!/(^|\.)quizlet\.com$/i.test(u.hostname)) return null;
  // quizlet.com/123456/name-flash-cards/, /ru/123456/…, /gb/123456/…, /flashcards/name-123456, ?setId=123456
  const q = u.searchParams.get("setId") || u.searchParams.get("i");
  if (q && /^\d{3,12}$/.test(q)) return q;
  const parts = u.pathname.split("/").filter(Boolean);
  for (const p of parts) if (/^\d{3,12}$/.test(p)) return p;
  const tail = parts[parts.length - 1]?.match(/-(\d{3,12})$/);
  if (tail) return tail[1];
  if (parts.length === 1 && /^_[\w-]+$/.test(parts[0])) return "short";
  return null;
}

export async function handleQuizlet(req, url, env) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, "access-control-allow-methods": "GET" } });
  if (req.method !== "GET") return answer({ error: "Только GET" }, 405);
  const link = (url.searchParams.get("url") || "").trim().slice(0, 500);
  try {
    let id = setIdOf(link);
    if (!id) throw new QuizletError(400, "Это не ссылка на набор Quizlet. Скопируй адрес страницы набора, например quizlet.com/ru/123456789/…", "bad_link");
    const base = env?.QUIZLET_ORIGIN || ORIGIN;
    if (id === "short") id = await resolveShort(base, link);
    const cache = typeof caches !== "undefined" ? caches.default : null;
    const key = new Request(`https://notably.cache/quizlet/${id}`);
    const hit = cache && (await cache.match(key));
    if (hit) return new Response(hit.body, hit);
    const set = await readSet(base, id);
    const res = answer(set, 200, `public, max-age=${CACHE_SECONDS}`);
    if (cache) await cache.put(key, res.clone()).catch(() => {});
    return res;
  } catch (e) {
    if (e instanceof QuizletError) return answer({ error: e.message, code: e.code }, e.status);
    console.error(e);
    return answer({ error: "Не получилось открыть набор Quizlet. Попробуй ещё раз.", code: "failed" }, 502);
  }
}

async function get(link) {
  const res = await fetch(link, { headers: HEADERS, redirect: "follow" });
  const body = await res.text();
  if (res.status === 404 || res.status === 410) throw new QuizletError(404, "Такого набора нет на Quizlet (или он удалён).", "not_found");
  if (res.status === 401) throw new QuizletError(403, "Набор закрыт: Quizlet показывает его только автору или классу.", "private");
  if (res.status === 403 || res.status === 429 || res.status === 503 || isChallenge(body)) {
    throw new QuizletError(502, "Quizlet не пустил сайт к набору.", "blocked");
  }
  if (!res.ok) throw new QuizletError(502, `Quizlet ответил ошибкой ${res.status}.`, "failed");
  return { body, url: res.url || link };
}

const isChallenge = (body) => /cf-chl|challenge-platform|captcha-delivery|datadome|Just a moment\.\.\./i.test(body.slice(0, 20000));

async function resolveShort(base, link) {
  const u = new URL(/^https?:\/\//i.test(link) ? link : "https://" + link);
  const { url } = await get(base + u.pathname);
  const id = setIdOf(url.replace(/^https?:\/\/[^/]+/, ORIGIN));
  if (!id || id === "short") throw new QuizletError(400, "Не получилось понять, на какой набор ведёт короткая ссылка. Открой её и скопируй полный адрес.", "bad_link");
  return id;
}

async function readSet(base, id) {
  let cards = [], title = "", blocked = null;
  try {
    cards = await readApi(base, id);
  } catch (e) {
    if (e instanceof QuizletError && (e.code === "not_found" || e.code === "private")) throw e;
    blocked = e;
  }
  if (!cards.length || !title) {
    try {
      const page = await get(`${base}/${id}/`);
      const fromPage = parsePage(page.body);
      if (!cards.length) cards = fromPage.cards;
      title = fromPage.title;
      if (fromPage.private && !cards.length) throw new QuizletError(403, "Набор закрыт: Quizlet показывает его только автору или классу.", "private");
    } catch (e) {
      if (!cards.length) throw e instanceof QuizletError ? e : blocked || e;
    }
  }
  if (!cards.length) throw new QuizletError(422, "В наборе не нашлось карточек (или Quizlet спрятал их от сайта).", "empty");
  return { id, title: title || `Набор Quizlet ${id}`, url: `${ORIGIN}/${id}/`, cards: cards.slice(0, MAX_CARDS) };
}

/** The JSON Quizlet's own pages load: studiable items with two card sides each. */
async function readApi(base, id) {
  const cards = [];
  let token = "";
  for (let page = 1; page <= 5 && cards.length < MAX_CARDS; page++) {
    const q = `filters%5BstudiableContainerId%5D=${id}&filters%5BstudiableContainerType%5D=1&perPage=1000&page=${page}${token ? `&pagingToken=${encodeURIComponent(token)}` : ""}`;
    const { body } = await get(`${base}/webapi/3.4/studiable-item-documents?${q}`);
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      throw new QuizletError(502, "Quizlet не пустил сайт к набору.", "blocked");
    }
    const r = data?.responses?.[0];
    const items = r?.models?.studiableItem || [];
    for (const it of items) {
      const c = fromSides(it.cardSides);
      if (c) cards.push(c);
    }
    token = r?.paging?.token;
    const total = r?.paging?.total || 0;
    if (!items.length || !token || cards.length >= total) break;
  }
  return cards;
}

function fromSides(sides) {
  if (!Array.isArray(sides) || sides.length < 2) return null;
  const text = (s) => clean((s?.media || []).map((m) => m?.plainText || "").filter(Boolean).join(" "));
  const word = sides.find((s) => s.label === "word") || sides[0];
  const def = sides.find((s) => s.label === "definition") || sides[1];
  const term = text(word), definition = text(def);
  return term && definition ? { term, definition } : null;
}

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
const unescape = (s) =>
  s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (m, e) =>
    e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e.toLowerCase()] ?? m);
const clean = (s) => unescape(String(s || "")).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/[ \t]+/g, " ").trim().slice(0, 2000);

/** The set page: cards in the page's embedded JSON, or the rendered term spans. */
export function parsePage(html) {
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["']/i) || html.match(/<title>([^<]*)<\/title>/i);
  const title = clean(og?.[1] || "").replace(/\s*(\||-)\s*Quizlet.*$/i, "").replace(/^(Карточки|Flashcards|Kartičky)\s*/i, "").trim();
  const cards = [];
  const seen = new Set();
  const add = (c) => {
    if (!c) return;
    const k = c.term + "\u0000" + c.definition;
    if (!seen.has(k)) seen.add(k), cards.push(c);
  };
  const walk = (v, depth = 0) => {
    if (!v || typeof v !== "object" || depth > 40 || cards.length >= MAX_CARDS) return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    if (Array.isArray(v.cardSides)) return add(fromSides(v.cardSides));
    if (typeof v.word === "string" && typeof v.definition === "string") {
      const term = clean(v.word), definition = clean(v.definition);
      if (term && definition) return add({ term, definition });
    }
    for (const k in v) walk(v[k], depth + 1);
  };
  for (const m of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)) {
    const s = m[1];
    if (!/cardSides|"definition"/.test(s)) continue;
    for (const chunk of jsonChunks(s)) walk(chunk);
  }
  if (!cards.length) {
    // the rendered page: term and definition spans come in pairs
    const spans = [...html.matchAll(/<span[^>]*class="[^"]*TermText[^"]*"[^>]*>([\s\S]*?)<\/span>/gi)].map((m) => clean(m[1]));
    for (let i = 0; i + 1 < spans.length; i += 2) if (spans[i] && spans[i + 1]) add({ term: spans[i], definition: spans[i + 1] });
  }
  const isPrivate = !cards.length && /(set is private|набор (закрыт|скрыт)|приватн|password protected|защищ[её]н паролем)/i.test(html);
  return { title, cards, private: isPrivate };
}

/** JSON values embedded in a script: the whole script, or `= {...}` / JSON.parse("...") assignments. */
function jsonChunks(s) {
  const out = [];
  const t = s.trim();
  try {
    out.push(JSON.parse(t));
    return out;
  } catch {}
  for (const m of t.matchAll(/JSON\.parse\(("(?:[^"\\]|\\.)*")\)/g)) {
    try { out.push(JSON.parse(JSON.parse(m[1]))); } catch {}
  }
  for (const m of t.matchAll(/=\s*(\{)/g)) {
    const end = matchBrace(t, m.index + m[0].length - 1);
    if (end > 0) {
      try { out.push(JSON.parse(t.slice(m.index + m[0].length - 1, end + 1))); } catch {}
    }
  }
  return out;
}

function matchBrace(s, i) {
  let depth = 0, str = false;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (str) {
      if (c === "\\") j++;
      else if (c === '"') str = false;
    } else if (c === '"') str = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return j;
  }
  return -1;
}
