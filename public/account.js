// Accounts on the public site (Cloudflare Worker, see worker/index.js):
// sign-in with Google, decks stored in the account, and Claude through the
// user's own API key, which the Worker keeps encrypted and adds to requests.

const H = { "x-notably": "1" };

export class AccountError extends Error {
  constructor(message, code, status) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function call(path, { method = "GET", body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? H : { ...H, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new AccountError("Нет связи с сервером", "unavailable");
  }
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) throw new AccountError(data.error || `Ошибка сервера (${res.status})`, data.code || (res.status >= 500 ? "unavailable" : "error"), res.status);
  return data;
}

export const signIn = (credential) => call("api/auth/google", { method: "POST", body: { credential } });
export const signOut = () => call("api/auth/logout", { method: "POST", body: {} });
export const deleteAccount = () => call("api/me", { method: "DELETE" });
export const removeKeyQuietly = () => call("api/key", { method: "DELETE" }).catch(() => {});

/** Saves the key, then checks it with one small call to Claude; a key Anthropic refuses is removed again. */
export async function saveKey(key) {
  const saved = await call("api/key", { method: "PUT", body: { key } });
  const { Anthropic, client: c } = await client();
  try {
    await c.models.list({ limit: 1 });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      await removeKeyQuietly();
      throw new AccountError(
        e instanceof Anthropic.AuthenticationError ? "Anthropic не принял этот ключ — проверь, что скопировал его целиком" : "У этого ключа нет доступа к Claude API",
        "bad_key",
      );
    }
    if (!(e instanceof Anthropic.RateLimitError)) return { ...saved, unchecked: true };
  }
  return saved;
}
export const removeKey = () => call("api/key", { method: "DELETE" });

/** The same shape as the claude.ai store the sync code already uses: get(), doc(id).set(), doc(id).delete(). */
export const deckStore = {
  async get() {
    const { decks } = await call("api/decks");
    return { docs: decks.map((deck) => ({ data: () => ({ deck }) })) };
  },
  doc(id) {
    const path = `api/decks/${encodeURIComponent(id)}`;
    return {
      set: (value) => call(path, { method: "PUT", body: value }),
      delete: () => call(path, { method: "DELETE" }),
    };
  },
};

/* ---------------- Google button ---------------- */
let gis = null;
function loadGis() {
  gis ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.onload = () => resolve(window.google.accounts.id);
    s.onerror = () => { gis = null; reject(new Error("Не удалось загрузить вход Google")); };
    document.head.append(s);
  });
  return gis;
}

/** Draws "Sign in with Google" into each element; `onCredential` gets the ID token. */
export async function renderGoogleButtons(clientId, elements, onCredential) {
  const id = await loadGis();
  id.initialize({ client_id: clientId, callback: (r) => onCredential(r.credential), ux_mode: "popup", auto_select: false, cancel_on_tap_outside: true });
  for (const el of elements) {
    el.replaceChildren();
    id.renderButton(el, { theme: "outline", size: "large", shape: "pill", text: "signin_with", locale: "ru", width: Math.min(260, el.clientWidth || 260) });
  }
}

export function disableGoogleAutoSelect() {
  window.google?.accounts?.id?.disableAutoSelect();
}

/* ---------------- Claude through the account ---------------- */
let sdk = null;
async function client() {
  sdk ??= import("./vendor/anthropic.mjs").then(({ default: Anthropic }) => ({
    Anthropic,
    client: new Anthropic({
      apiKey: "added-by-server", // the Worker replaces it with the user's own key
      baseURL: new URL("api/anthropic", document.baseURI).href,
      dangerouslyAllowBrowser: true,
      defaultHeaders: H,
      maxRetries: 2,
    }),
  }));
  return sdk;
}

const MODEL = "claude-opus-5-5";

/**
 * Ask Claude for a deck with the user's own key.
 * @param {string} input   material + instructions
 * @param {Blob[]} images
 * @param {(n:number)=>void} onProgress  number of cards written so far
 */
export async function askAccount(input, images, onProgress) {
  const { SYSTEM, DECK_SCHEMA, cleanDeck } = await import("./prompt.js");
  const { Anthropic, client: c } = await client();
  const content = [];
  for (const img of images) content.push(await imageBlock(img));
  content.push({ type: "text", text: input });
  let message;
  try {
    // Streaming keeps long generations clear of timeouts and lets us show progress.
    const stream = c.beta.messages.stream({
      model: MODEL,
      max_tokens: 64000,
      system: SYSTEM,
      output_config: { effort: "medium", format: { type: "json_schema", schema: DECK_SCHEMA } },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      messages: [{ role: "user", content }],
    });
    let text = "";
    stream.on("text", (delta) => {
      text += delta;
      onProgress?.((text.match(/"term"\s*:/g) || []).length);
    });
    message = await stream.finalMessage();
  } catch (e) {
    throw explain(e, Anthropic);
  }
  if (message.stop_reason === "refusal") throw new Error("Claude отказался обрабатывать этот материал. Попробуй другой файл или измени пожелания.");
  if (message.stop_reason === "max_tokens") throw new Error("Материал слишком большой для одного раза. Раздели лекцию на части или попроси меньше карточек.");
  let deck;
  try {
    deck = cleanDeck(JSON.parse(message.content.filter((b) => b.type === "text").map((b) => b.text).join("")));
  } catch {
    throw new Error("Ответ пришёл в неожиданном формате. Нажми «Повторить».");
  }
  if (!deck.cards.length) throw new Error("ИИ не нашёл в материале, из чего сделать карточки.");
  return { ...deck, model: message.model };
}

function explain(e, Anthropic) {
  const type = e?.error?.error?.type || e?.error?.type;
  const msg = e?.error?.error?.message || e?.message || "";
  if (type === "notably_no_key") return new AccountError(msg, "no_key");
  if (e instanceof Anthropic.AuthenticationError) {
    return e.error?.code === "signed_out" || /Войди/.test(msg)
      ? new AccountError("Войди в аккаунт ещё раз", "signed_out")
      : new AccountError("Твой ключ Claude больше не работает — замени его в аккаунте", "no_key");
  }
  if (e instanceof Anthropic.PermissionDeniedError) return new Error("У твоего ключа нет доступа к этой модели Claude.");
  if (e instanceof Anthropic.RateLimitError) return new Error("Достигнут лимит запросов твоего ключа. Подожди минуту и попробуй снова.");
  if (e instanceof Anthropic.BadRequestError) {
    if (/credit balance/i.test(msg)) return new Error("На балансе Anthropic закончились деньги — пополни его в Claude Console → Billing.");
    if (/too long|too large|exceeds/i.test(msg)) return new Error("Материал слишком большой для одного раза. Раздели лекцию на части.");
    return new Error(`Claude не принял запрос: ${msg}`);
  }
  if (e instanceof Anthropic.APIConnectionError) return new Error("Связь с Claude прервалась. Проверь интернет и нажми «Повторить».");
  if (e instanceof Anthropic.APIError) {
    return new Error(e.status === 529 ? "Claude сейчас перегружен. Попробуй через минуту." : `Ошибка Claude (${e.status ?? "сеть"}). Нажми «Повторить».`);
  }
  return e instanceof Error ? e : new Error("Что-то пошло не так. Нажми «Повторить».");
}

/** Image block for the API; big photos are shrunk so they stay under the per-image limit. */
async function imageBlock(blob) {
  const ok = ["image/jpeg", "image/png", "image/webp", "image/gif"];
  let out = blob;
  if (!ok.includes(blob.type) || blob.size > 3.5 * 1024 * 1024) {
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
    out = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.85));
  }
  const bytes = new Uint8Array(await out.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { type: "image", source: { type: "base64", media_type: out.type, data: btoa(s) } };
}
