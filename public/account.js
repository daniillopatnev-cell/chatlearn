// Accounts on the public site (Cloudflare Worker, see worker/index.js):
// sign-in with Google, decks stored in the account, and the free AI
// (an open model on Cloudflare Workers AI) with a daily limit per person.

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

/* ---------------- free AI ---------------- */
/**
 * Make or rework a deck with the free AI on the server.
 * @param {string} input  material + instructions (public/prompt.js)
 * @returns {Promise<{deck: object, left: number, cut: boolean}>}
 */
export function freeAi(input) {
  return call("api/free-ai", { method: "POST", body: { input } });
}
