// Notably — front end.
// On claude.ai: cards are made by Claude through the viewer's own account and decks sync to it.
// Self-hosted: cards are made by our Node server (lib/ai.js); decks live in localStorage.
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const shuffle = (a) => a.map((v) => [Math.random(), v]).sort((x, y) => x[0] - y[0]).map((x) => x[1]);
const plural = (n, one, few, many) => {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
};
const cardsWord = (n) => `${n} ${plural(n, "карточка", "карточки", "карточек")}`;

/* ---------------- storage ---------------- */
const KEY = "notably.decks.v1";
const DEMO = {
  title: "Микроэкономика: спрос и предложение",
  src: "пример колоды",
  summary:
    "## Спрос и предложение\n\n- **Спрос** падает при росте цены, **предложение** — растёт.\n- Точка пересечения кривых — **равновесие**.\n- Если цена ниже равновесной — возникает **дефицит**, выше — **избыток**.\n\n## Связанные товары\n\n- *Субституты* заменяют друг друга (чай и кофе).\n- *Комплементы* потребляются вместе (принтер и картриджи).",
  cards: [
    ["Эластичность спроса", "Степень изменения величины спроса при изменении цены на 1%.", ["Предельная полезность", "Равновесная цена", "Дефицит"]],
    ["Равновесная цена", "Цена, при которой величина спроса равна величине предложения.", ["Дефицит", "Эластичность спроса", "Субституты"]],
    ["Дефицит", "Ситуация, когда величина спроса превышает величину предложения при данной цене.", ["Избыток", "Равновесная цена", "Инфляция"]],
    ["Субституты", "Товары-заменители: рост цены одного увеличивает спрос на другой.", ["Комплементы", "Нормальные товары", "Товары Гиффена"]],
    ["Комплементы", "Взаимодополняющие товары, которые потребляются вместе.", ["Субституты", "Инфериорные товары", "Общественные блага"]],
    ["Предельная полезность", "Дополнительная полезность от потребления ещё одной единицы блага.", ["Общая полезность", "Предельные издержки", "Эластичность спроса"]],
  ].map(([term, definition, distractors]) => ({ id: uid(), term, definition, example: "", distractors })),
};

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return JSON.parse(raw);
  } catch { /* fall through */ }
  return [{ ...DEMO, id: uid(), createdAt: Date.now(), demo: true }];
}
let decks = load();
const save = () => {
  try {
    localStorage.setItem(KEY, JSON.stringify(decks));
  } catch {
    if (!cloud) toast("Не удалось сохранить: в браузере закончилось место");
  }
  scheduleSync();
};
let curId = (() => { try { return localStorage.getItem("notably.cur"); } catch { return null; } })() || decks[0]?.id;
const cur = () => decks.find((d) => d.id === curId) || decks[0];
const setCur = (id) => { curId = id; try { localStorage.setItem("notably.cur", id); } catch { /* private mode */ } };

/* ---------------- cloud sync (on claude.ai: decks follow the account to every device) ---------------- */
// One document per deck under the viewer's private subtree: data/users/<id>/profile/decks/<deckId>.
let cloud = null;            // collection ref, once connected
const synced = new Map();    // deckId -> JSON last written / read
let syncTimer, syncing = false;
const SYNCED_KEY = "notably.synced";
const knownSynced = () => { try { return new Set(JSON.parse(localStorage.getItem(SYNCED_KEY) || "[]")); } catch { return new Set(); } };
const rememberSynced = () => { try { localStorage.setItem(SYNCED_KEY, JSON.stringify([...synced.keys()])); } catch { /* ignore */ } };

async function connectCloud() {
  if (!window.claude?.use) return;
  const [db, user] = await Promise.all([claude.use("db"), claude.use("user")]);
  const id = db && user ? await user.id() : null;
  if (!id) return;
  await attachCloud(db.doc(`data/users/${id}/profile`).collection("decks"), "Колоды сохраняются в твоём аккаунте Claude — открываются на любом устройстве");
}

/** Merge the decks stored in `col` with the local ones and keep them in sync from now on. */
async function attachCloud(col, note) {
  let snap;
  try {
    snap = await Promise.race([col.get(), new Promise((_, r) => setTimeout(() => r({ code: "timeout" }), 10000))]);
  } catch {
    setSyncNote("Не удалось связаться с облаком — колоды пока только на этом устройстве");
    return;
  }
  const before = knownSynced();
  const remote = new Map();
  for (const d of snap.docs) {
    const deck = d.data()?.deck;
    if (deck?.id && Array.isArray(deck.cards)) { remote.set(deck.id, deck); synced.set(deck.id, JSON.stringify(deck)); }
  }
  // Local decks: keep ones never uploaded; drop ones uploaded before but deleted on another device.
  const localOnly = decks.filter((d) => !remote.has(d.id) && !before.has(d.id) && !(d.demo && remote.size));
  const merged = [...remote.values(), ...localOnly].sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0));
  cloud = col;
  decks = merged;
  rememberSynced();
  try { localStorage.setItem(KEY, JSON.stringify(decks)); } catch { /* ignore */ }
  if (!decks.some((d) => d.id === curId)) setCur(decks[0]?.id || "");
  renderLists();
  if ($("#view-study").classList.contains("show")) { resetStudy(); openDeck(); }
  setSyncNote(note);
  scheduleSync();
}

/** After sign-out: forget the account's decks on this device, keep ones never uploaded. */
function detachCloud() {
  clearTimeout(syncTimer);
  cloud = null;
  decks = decks.filter((d) => !synced.has(d.id) && !knownSynced().has(d.id));
  synced.clear();
  try { localStorage.removeItem(SYNCED_KEY); localStorage.setItem(KEY, JSON.stringify(decks)); } catch { /* ignore */ }
  if (!decks.some((d) => d.id === curId)) setCur(decks[0]?.id || "");
  const n = $("#syncNote"); if (n) n.hidden = true;
  renderLists();
  if ($("#view-study").classList.contains("show")) { resetStudy(); openDeck(); }
}

function scheduleSync() {
  if (!cloud) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(flushSync, 900);
}

async function flushSync() {
  if (!cloud || syncing) return scheduleSync();
  syncing = true;
  try {
    const ids = new Set(decks.map((d) => d.id));
    for (const d of decks) {
      const json = JSON.stringify(d);
      if (synced.get(d.id) === json) continue;
      try {
        await cloud.doc(d.id).set({ deck: JSON.parse(json), updatedAt: Date.now() });
        synced.set(d.id, json);
      } catch (e) {
        if (e?.code === "invalid_argument") toast(`«${d.title}» слишком большая для облака — хранится только на этом устройстве`);
        else if (e?.code === "quota_exceeded") toast("Облачное хранилище заполнено — удали старые колоды");
        else if (e?.code !== "unavailable") setSyncNote("Синхронизация недоступна — колоды сохраняются только на этом устройстве");
        synced.set(d.id, json); // don't hammer the store with the same failing write
      }
    }
    for (const id of [...synced.keys()]) {
      if (ids.has(id)) continue;
      try { await cloud.doc(id).delete(); } catch { /* retried next time */ continue; }
      synced.delete(id);
    }
    rememberSynced();
  } finally {
    syncing = false;
  }
}
const setSyncNote = (t) => { const n = $("#syncNote"); if (n) { n.textContent = t; n.hidden = false; } };

/* ---------------- toast ---------------- */
let toastTimer;
function toast(msg, action) {
  const t = $("#toast");
  t.innerHTML = `<span>${esc(msg)}</span>`;
  if (action) {
    const b = document.createElement("button");
    b.textContent = action.label;
    b.onclick = () => { action.run(); t.hidden = true; };
    t.append(b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), action ? 8000 : 3500);
}

/* ---------------- AI: Claude on claude.ai, or our own server ---------------- */
// On claude.ai the page asks Claude directly with the viewer's own account (no key needed).
// Self-hosted, it calls the Node server, which holds the API key.
const ai = { mode: null, sample: null, maxImages: 0, maxBytes: 262144 };
let status = { ai: false, needCode: false };

function showAiStatus(on, text) {
  const box = $("#aiStatus");
  box.classList.toggle("on", on);
  box.classList.toggle("off", !on);
  $("#aiStatusText").textContent = text;
}

async function checkStatus() {
  try { await detectAi(); } finally { ai.checked = true; }
}
async function detectAi() {
  if (window.claude?.use) {
    showAiStatus(false, "Подключаюсь к Claude…");
    const sample = await claude.use("sample");
    if (sample) {
      ai.mode = "claude";
      ai.sample = sample;
      const lim = await sample.limits().catch(() => null);
      ai.maxImages = lim?.images?.maxCount || 0;
      ai.maxBytes = lim?.maxPromptBytes || ai.maxBytes;
      status.ai = true;
      showAiStatus(true, "Подключён к твоему аккаунту. Используется только по кнопкам «Сделать с ИИ» и «Изменить».");
      return;
    }
  }
  try {
    status = await (await fetch("api/status")).json();
    if (status.accounts) return setupAccounts();
    ai.mode = status.ai ? "server" : null;
    showAiStatus(status.ai, status.ai ? "Подключён. Используется только по кнопкам «Сделать с ИИ» и «Изменить»." : "Не подключён — сайт работает без ИИ. Для Claude нужен ключ API на сервере.");
  } catch {
    showAiStatus(false, "Не подключён — сайт работает без ИИ. Claude доступен, если открыть сайт на claude.ai.");
  }
}

const SAMPLE_ERRORS = {
  not_granted: "Ты не разрешил сайту пользоваться Claude. Обнови страницу и нажми «Разрешить».",
  sampling_disabled: "Claude недоступен для этого аккаунта.",
  rate_limited: "Достигнут лимит использования Claude. Попробуй чуть позже.",
  session_expired: "Сессия истекла — войди в claude.ai заново.",
  prompt_too_large: "Материал слишком большой для одного раза. Раздели лекцию на части.",
  image_rejected: "Одно из изображений не подошло (формат или размер). Попробуй другое фото.",
  images_unavailable: "Здесь нельзя отправлять картинки — используй текстовые файлы.",
  refused: "Claude отказался обрабатывать этот материал. Попробуй другой файл или измени пожелания.",
  empty_completion: "Claude вернул пустой ответ. Попробуй ещё раз или попроси меньше карточек.",
  invalid_json: "Ответ пришёл в неожиданном формате. Нажми «Повторить».",
};
const sampleError = (e) => new Error(SAMPLE_ERRORS[e?.code] || (e?.code === "cancelled" ? "Отменено." : "Связь с Claude прервалась. Нажми «Повторить»."));

/** Ask Claude for a deck; `onProgress(n)` gets the number of cards written so far. */
async function askClaude(input, images, onProgress) {
  const { SYSTEM, JSON_FORMAT, cleanDeck } = await import("./prompt.js");
  const full = `${SYSTEM}\n\n${input}\n\n${JSON_FORMAT}`;
  if (new TextEncoder().encode(full).length > ai.maxBytes) {
    throw new Error(`Материал слишком большой (${Math.round(full.length / 1000)} тыс. знаков). Раздели лекцию на 2–3 части и сделай несколько колод.`);
  }
  let deck;
  try {
    deck = await ai.sample.json(full, {
      images: images.length ? images : undefined,
      cache: false,
      onText: ({ text }) => onProgress?.((text.match(/"term"\s*:/g) || []).length),
    });
  } catch (e) {
    throw sampleError(e);
  }
  deck = cleanDeck(deck);
  if (!deck.cards.length) throw new Error("ИИ не нашёл в материале, из чего сделать карточки.");
  return deck;
}

async function generate(job, onProgress) {
  const { extractFiles, expandZips } = await import("./extract.js");
  const unzipped = await expandZips(job.files);
  job.notes = unzipped.notes;
  if (ai.mode === "claude" || ai.mode === "free") {
    const { generateInstruction } = await import("./prompt.js");
    let files = unzipped.files;
    if (ai.mode === "free") {
      // the free model reads text only
      const pics = files.filter((f) => /\.(png|jpe?g|webp|gif)$/i.test(f.name) || f.type.startsWith("image/"));
      if (pics.length) {
        unzipped.notes.push(`фото пропущены (${pics.length}) — их читает только Claude на claude.ai`);
        files = files.filter((f) => !pics.includes(f));
      }
      if (!files.length && !job.text && !job.sets?.length) throw new Error("Бесплатный ИИ читает только текст, а здесь одни фото. Открой версию сайта на claude.ai — там Claude читает фото.");
    }
    const { docs: read, images, notes } = await extractFiles(files, { maxImages: ai.maxImages });
    if (job.text) read.push({ name: "Вставленный текст", text: job.text });
    job.notes = [...unzipped.notes, ...notes, ...(job.setNotes || [])];
    // exported sets (Quizlet «Экспортировать», Anki, CSV) are copied exactly, not given to the AI to rewrite
    const L = await import("./local.js");
    const docs = [];
    for (const d of read) {
      const cards = L.parseTabSet(d.text) || (/\.(csv|tsv)$/i.test(d.name) ? L.parseSet(d.text, d.name) : null);
      if (cards) (job.sets ||= []).push({ title: d.name === "Вставленный текст" ? "Вставленный набор" : d.name.replace(/\.[^.]+$/, ""), cards });
      else docs.push(d);
    }
    // Quizlet cards are copied exactly; the AI works on the lectures
    if (job.sets?.length) return withSets(job, docs, images, onProgress);
    const input = `${material(docs)}\n\n${generateInstruction(job.options, job.prompt)}`;
    return askAi(input, images, onProgress);
  }
  const fd = new FormData();
  unzipped.files.forEach((f) => fd.append("files", f, f.name));
  fd.append("text", [job.text, ...(job.sets || []).map(setToTsv)].filter(Boolean).join("\n\n"));
  fd.append("prompt", job.prompt);
  fd.append("options", JSON.stringify(job.options));
  return (await api("api/generate", fd)).deck;
}

const material = (docs) => docs.map((d) => `<document name="${d.name.replace(/"/g, "'")}">\n${d.text}\n</document>`).join("\n\n");
async function askAi(input, images, onProgress) {
  if (ai.mode === "free") return askFree(input);
  return { ...(await askClaude(input, images, onProgress)), model: "claude.ai" };
}

const normKey = (s) => String(s || "").toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * A deck from Quizlet sets plus lectures. The set cards are copied exactly, never rewritten.
 * The AI reads the lectures once: it makes cards only for what the sets lack, and may add a
 * lecture note to a set card (answered as a card with term "#N"), shown on the card's back.
 */
async function withSets(job, docs, images, onProgress) {
  const { generateInstruction, SETS_RULE } = await import("./prompt.js");
  const seen = new Set();
  const setCards = job.sets.flatMap((s) => s.cards).filter((c) => {
    const k = c.term + "\u0000" + c.definition;
    return !seen.has(k) && seen.add(k);
  }).map((c) => ({ term: c.term, definition: c.definition, example: "", distractors: [] }));
  let title = job.sets.map((s) => s.title).join(" + ").slice(0, 80), summary = "", model = ai.mode === "free" ? "" : "claude.ai";
  if (!docs.length && !images.length) {
    job.notes.push("карточки Quizlet скопированы точь-в-точь");
    return { title, summary, cards: setCards, model };
  }
  const list = setCards.map((c, i) => `${i + 1}. ${c.term.replace(/\s+/g, " ")}\t${c.definition.replace(/\s+/g, " ")}`).join("\n");
  const input = `${material([{ name: "Готовые карточки пользователя", text: list }, ...docs])}\n\n${generateInstruction(job.options, job.prompt)}\n\n${SETS_RULE}`;
  const deck = await askAi(input, images, onProgress);
  model = deck.model || model;
  summary = deck.summary || "";
  // a Quizlet set's own name wins; a pasted set has none, so the AI's title is used
  if (deck.title && (job.sets.length > 1 || title === "Вставленный набор")) title = deck.title;
  const fresh = [];
  let added = 0;
  for (const c of deck.cards) {
    const n = c.term.match(/^#\s*(\d+)$/);
    if (!n) { fresh.push(c); continue; }
    const card = setCards[Number(n[1]) - 1];
    if (card && c.definition) {
      card.example = card.example ? `${card.example}\n${c.definition}` : `Из лекции: ${c.definition}`;
      added++;
    }
  }
  // new cards that only repeat a set card are dropped
  const have = new Set(setCards.map((c) => normKey(c.term)));
  const extra = fresh.filter((c) => !have.has(normKey(c.term)));
  job.notes.push(`${cardsWord(setCards.length)} из Quizlet скопированы точь-в-точь, ${extra.length ? `ещё ${cardsWord(extra.length)} — из лекций` : "новых по лекциям нет"}${added ? `, к ${added} добавлено «Из лекции»` : ""}`);
  return { title, summary, cards: [...setCards, ...extra], model };
}

async function refine(deck, prompt, onProgress) {
  if (ai.mode === "claude") {
    const { refineInstruction } = await import("./prompt.js");
    return askClaude(refineInstruction(deck, prompt), [], onProgress);
  }
  if (ai.mode === "free") {
    const { refineInstruction } = await import("./prompt.js");
    return askFree(refineInstruction(deck, prompt));
  }
  return (await api("api/refine", { deck, prompt })).deck;
}

function askCode() {
  return new Promise((resolve) => {
    const dlg = $("#codeDialog");
    $("#codeInput").value = localStorage.getItem("notably.code") || "";
    dlg.onclose = () => {
      if (dlg.returnValue === "ok" && $("#codeInput").value.trim()) {
        localStorage.setItem("notably.code", $("#codeInput").value.trim());
        resolve(true);
      } else resolve(false);
    };
    dlg.showModal();
  });
}

async function api(path, body, retried = false) {
  const headers = { "x-access-code": localStorage.getItem("notably.code") || "" };
  if (!(body instanceof FormData)) headers["content-type"] = "application/json";
  let res;
  try {
    res = await fetch(path, { method: "POST", headers, body: body instanceof FormData ? body : JSON.stringify(body) });
  } catch {
    throw new Error("Нет связи с сервером. Проверь интернет и попробуй ещё раз.");
  }
  let data = {};
  try { data = await res.json(); } catch { /* non-JSON error page */ }
  if (res.status === 401 && data.needCode && !retried) {
    if (await askCode()) return api(path, body, true);
  }
  if (!res.ok) throw new Error(data.error || `Ошибка сервера (${res.status})`);
  return data;
}

function deckFromAi(ai, extra) {
  return {
    id: uid(),
    createdAt: Date.now(),
    title: ai.title?.trim() || "Новая колода",
    summary: ai.summary || "",
    cards: ai.cards.map((c) => ({ id: uid(), term: c.term, definition: c.definition, example: c.example || "", distractors: c.distractors || [] })),
    ...extra,
  };
}

/* ---------------- accounts (public site): Google sign-in, decks in the account, free AI ---------------- */
let me = null; // signed-in user: {name, email, picture, freeLeft}
let acc = null; // ./account.js, loaded only where accounts are on

const timesWord = (n) => `${n} ${plural(n, "раз", "раза", "раз")}`;

/** True if the AI can be called now; otherwise explains what is missing (and opens the right window). */
function needAi() {
  if (ai.mode === "free" && me && me.freeLeft <= 0) {
    toast(`На сегодня бесплатные запросы к ИИ закончились (${status.freeLimit} в день). Карточки без ИИ работают всегда.`);
    return false;
  }
  if (ai.mode) return true;
  if (!ai.checked) toast("ИИ ещё подключается — подожди пару секунд");
  else if (status.accounts && status.freeAi && !me) { closeMenu(); $("#loginDialog").showModal(); }
  else toast("ИИ здесь не подключён. Без ИИ работает кнопка «Сделать карточки», а Claude — в версии сайта на claude.ai");
  return false;
}

async function setupAccounts() {
  acc = await import("./account.js");
  $("#accountBox").hidden = false;
  if (status.freeAi) {
    $$("[data-free]").forEach((el) => (el.textContent = el.dataset.free));
    $("#loginLimit").textContent = timesWord(status.freeLimit);
  }
  setUser(status.user || null);
  if (me) attachCloud(acc.deckStore, "Колоды сохраняются в твоём аккаунте — открываются на любом устройстве");
  acc.renderGoogleButtons(status.googleClientId, $$("[data-gbtn]"), onGoogleCredential).catch(() => {
    $$("[data-gbtn]").forEach((el) => (el.textContent = "Вход Google не загрузился — проверь интернет или блокировщик рекламы"));
  });
}

function setUser(user) {
  me = user;
  ai.mode = me && status.freeAi ? "free" : null;
  ai.maxImages = 0;
  $(".account-box .signed-out").hidden = Boolean(me);
  $("#accountBtn").hidden = !me;
  if (me) {
    $("#accountName").textContent = me.name || me.email;
    $("#accountKey").textContent = status.freeAi ? `ИИ сегодня: ещё ${timesWord(Math.max(0, me.freeLeft))}` : me.email || "";
    const pic = $("#accountPic");
    if (me.picture) pic.src = me.picture; else pic.removeAttribute("src");
  }
  if (!status.freeAi) showAiStatus(false, "Сайт работает без ИИ. Claude доступен в версии сайта на claude.ai.");
  else if (!me) showAiStatus(false, `Войди через Google — и кнопки «Сделать с ИИ» и «Изменить» заработают бесплатно (${timesWord(status.freeLimit)} в день). Без входа работает всё остальное.`);
  else if (me.freeLeft > 0) showAiStatus(true, `Бесплатный ИИ: сегодня ещё ${timesWord(me.freeLeft)}. Используется только по кнопкам «Сделать с ИИ» и «Изменить».`);
  else showAiStatus(false, "Бесплатный ИИ на сегодня закончился — завтра будет снова. Карточки без ИИ работают всегда.");
}

async function onGoogleCredential(credential) {
  try {
    const { user } = await acc.signIn(credential);
    if ($("#loginDialog").open) $("#loginDialog").close();
    setUser(user);
    toast(`Привет, ${user.name?.split(" ")[0] || user.email}!`);
    await attachCloud(acc.deckStore, "Колоды сохраняются в твоём аккаунте — открываются на любом устройстве");
  } catch (e) {
    toast(e.message);
  }
}

/** Deck from the free AI on the server; keeps the "requests left today" up to date. */
async function askFree(input) {
  try {
    const { deck, left, cut } = await acc.freeAi(input);
    if (me) setUser({ ...me, freeLeft: left });
    if (cut) toast("Материал длинный — ИИ прочитал только его начало. Для длинных лекций лучше делать несколько колод");
    return deck;
  } catch (e) {
    if (e.code === "signed_out") { setUser(null); detachCloud(); }
    if (e.code === "limit" && me) setUser({ ...me, freeLeft: 0 });
    throw e;
  }
}

function openAccount() {
  closeMenu();
  $("#accWho").textContent = me ? `${me.name || ""} · ${me.email || ""}` : "";
  $("#freeLeft").textContent = !status.freeAi ? "Бесплатный ИИ на этом сайте не включён." : me?.freeLeft > 0 ? `Сегодня осталось: ${timesWord(me.freeLeft)} из ${status.freeLimit}.` : `На сегодня запросы закончились — завтра снова ${timesWord(status.freeLimit)}.`;
  if (!$("#accountDialog").open) $("#accountDialog").showModal();
}

$("#accountBtn").onclick = openAccount;
$("#signOutBtn").onclick = async () => {
  try { await acc.signOut(); } catch { /* the server drops the session on its own when it expires */ }
  acc.disableGoogleAutoSelect();
  $("#accountDialog").close();
  setUser(null);
  detachCloud();
  toast("Ты вышел из аккаунта");
};
$("#deleteAccBtn").onclick = async () => {
  const b = $("#deleteAccBtn");
  if (b.dataset.sure !== "1") {
    b.dataset.sure = "1";
    b.textContent = "Точно удалить? Нажми ещё раз";
    setTimeout(() => { b.dataset.sure = ""; b.textContent = "Удалить аккаунт и колоды из облака"; }, 5000);
    return;
  }
  try {
    await acc.deleteAccount();
    acc.disableGoogleAutoSelect();
    $("#accountDialog").close();
    setUser(null);
    detachCloud();
    toast("Аккаунт удалён вместе с колодами из облака");
  } catch (e) { toast(e.message); }
};

/* ---------------- navigation ---------------- */
function go(v) {
  $$("main > .view").forEach((e) => e.classList.toggle("show", e.id === "view-" + v));
  $$(".nav button").forEach((b) => (b.dataset.go === v ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current")));
  closeMenu();
  if (v === "study") openDeck();
  if (v === "library") renderLists();
  window.scrollTo({ top: 0 });
}
const closeMenu = () => { $("#side").classList.remove("open"); $("#scrim").hidden = true; };
document.addEventListener("click", (e) => {
  const g = e.target.closest("[data-go]");
  if (g) go(g.dataset.go);
  if (e.target.closest("[data-menu]")) { $("#side").classList.add("open"); $("#scrim").hidden = false; }
  const d = e.target.closest("[data-deck]");
  if (d) { setCur(d.dataset.deck); resetStudy(); go("study"); }
});
$("#scrim").onclick = closeMenu;

function renderLists() {
  const c = cur();
  $("#sideDecks").innerHTML = decks.length
    ? decks.map((d) => `<button data-deck="${d.id}" class="${d === c ? "active" : ""}"><span>${esc(d.title)}</span><span class="count mono">${d.cards.length}</span></button>`).join("")
    : `<p class="none">Пока пусто</p>`;
  $("#decks").innerHTML = decks.length
    ? decks.map((d) => {
        const known = d.cards.filter((x) => x.known).length;
        const p = d.cards.length ? Math.round((known / d.cards.length) * 8) : 0;
        const sel = selected.has(d.id);
        return `<div class="deck-wrap${sel ? " sel" : ""}"><button class="deck" data-deck="${d.id}" aria-label="${selecting ? `${sel ? "Снять выбор" : "Выбрать"}: ` : "Учить: "}${esc(d.title)}"${selecting ? ` aria-pressed="${sel}"` : ""}><div class="stack"><div class="sheet"></div><div class="sheet"></div><div class="sheet top"><h3>${esc(d.title)}</h3><div><div class="meta mono"><span>${cardsWord(d.cards.length)}</span><span>${esc(d.src || "")}</span></div><div class="progress" title="Знаю ${known} из ${d.cards.length}">${Array.from({ length: 8 }, (_, i) => `<i class="${i < p ? "on" : ""}"></i>`).join("")}</div></div></div></div></button><span class="sel-mark" aria-hidden="true"></span><button type="button" class="deck-del" data-del="${d.id}" title="Удалить колоду" aria-label="Удалить колоду «${esc(d.title)}»"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg></button></div>`;
      }).join("")
    : `<div class="empty"><img src="logo-mark.svg" alt="" width="72"><h2>Пока нет колод</h2><p class="sub">Загрузи лекцию — ИИ сделает из неё карточки.</p><button class="btn btn-primary" data-go="import">Загрузить лекцию</button></div>`;
  if (selecting && !decks.length) return setSelecting(false);
  $("#selectBtn").hidden = selecting || !decks.length;
  if (selecting) renderSelectBar();
}

/* ---------------- deleting decks ---------------- */
let selecting = false;
const selected = new Set();

function deleteDecks(ids) {
  const gone = [];
  for (let i = decks.length - 1; i >= 0; i--) if (ids.includes(decks[i].id)) gone.unshift([i, decks.splice(i, 1)[0]]);
  if (!gone.length) return;
  if (!decks.some((d) => d.id === curId)) { setCur(decks[0]?.id || ""); resetStudy(); }
  save();
  renderLists();
  toast(gone.length > 1 ? `Удалено колод: ${gone.length}` : `Колода «${gone[0][1].title}» удалена`, {
    label: "Вернуть",
    run: () => {
      for (const [i, d] of gone) decks.splice(Math.min(i, decks.length), 0, d);
      save();
      renderLists();
    },
  });
}

function setSelecting(on) {
  selecting = on;
  selected.clear();
  $("#view-library").classList.toggle("selecting", on);
  $("#selectBtn").hidden = on || !decks.length;
  $("#selectBar").hidden = !on;
  renderLists();
}
function renderSelectBar() {
  $("#selCount").textContent = selected.size ? `Выбрано: ${selected.size}` : "Нажимай на колоды, чтобы выбрать";
  $("#delSelected").disabled = !selected.size;
  $("#selAll").textContent = selected.size === decks.length && decks.length ? "Снять все" : "Выбрать все";
}
$("#selectBtn").onclick = () => setSelecting(true);
$("#selCancel").onclick = () => setSelecting(false);
$("#selAll").onclick = () => {
  if (selected.size === decks.length) selected.clear();
  else decks.forEach((d) => selected.add(d.id));
  renderLists();
};
$("#delSelected").onclick = () => {
  const ids = [...selected];
  setSelecting(false);
  deleteDecks(ids);
};
$("#decks").addEventListener("click", (e) => {
  const del = e.target.closest("[data-del]");
  if (del) { e.stopPropagation(); deleteDecks([del.dataset.del]); return; }
  if (!selecting) return;
  const d = e.target.closest("[data-deck]");
  if (!d) return;
  e.stopPropagation();
  const id = d.dataset.deck;
  selected.has(id) ? selected.delete(id) : selected.add(id);
  renderLists();
}, true);

/* ---------------- import form ---------------- */
let picked = [];
const opts = { style: "term", count: "auto", level: "normal" };
const fmtSize = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + " МБ" : Math.max(1, Math.round(b / 1024)) + " КБ");
const extOf = (n) => (n.split(".").pop() || "FILE").slice(0, 4).toUpperCase();

function renderPicked() {
  $("#picked").innerHTML = picked
    .map((f, i) => `<li><span class="ext mono">${esc(extOf(f.name))}</span><span class="nm">${esc(f.name)}</span><span class="sz mono">${fmtSize(f.size)}</span><button type="button" data-rm="${i}" aria-label="Убрать ${esc(f.name)}">×</button></li>`)
    .join("");
}
function addFiles(list) {
  for (const f of list) {
    if (!picked.some((p) => p.name === f.name && p.size === f.size)) picked.push(f);
  }
  renderPicked();
}
$("#picked").onclick = (e) => {
  const b = e.target.closest("[data-rm]");
  if (b) { picked.splice(Number(b.dataset.rm), 1); renderPicked(); }
};
const drop = $("#drop");
["dragenter", "dragover"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (e) => addFiles(e.dataTransfer.files));
$("#fileIn").onchange = (e) => { addFiles(e.target.files); e.target.value = ""; };

$$(".seg").forEach((seg) => {
  seg.onclick = (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    opts[seg.dataset.opt] = b.dataset.v;
    $$("button", seg).forEach((x) => x.setAttribute("aria-pressed", x === b));
  };
});

function addPreset(container, field) {
  container.onclick = (e) => {
    const b = e.target.closest(".chip-btn");
    if (!b) return;
    const t = field.value.trim();
    field.value = t ? `${t}${/[.!?]$/.test(t) ? "" : "."} ${b.textContent.trim()}.` : `${b.textContent.trim()}.`;
    field.focus();
  };
}
addPreset($("#presets"), $("#prompt"));
addPreset($("#refinePresets"), $("#refinePrompt"));

/* ---------------- Quizlet sets by link ---------------- */
// The site's server reads the set (worker/quizlet.js); the claude.ai copy asks the published site.
const API_BASE = window.claude?.use ? "https://notably.folioatlas.workers.dev/" : "";
const QL_MAX = 10;
const QL_RE = /^(https?:\/\/)?([\w-]+\.)*quizlet\.com\/\S+/i;
const setToTsv = (set) => set.cards.map((c) => `${c.term.replace(/\s+/g, " ")}\t${c.definition.replace(/\s+/g, " ")}`).join("\n");

async function fetchQuizlet(link) {
  let res;
  try {
    res = await fetch(`${API_BASE}api/quizlet?url=${encodeURIComponent(link)}`);
  } catch {
    throw new Error("сайт не смог связаться со своим сервером");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.cards) throw new Error(data?.error || `ошибка ${res.status}`);
  return data;
}

/** Downloads the job's Quizlet sets into job.sets; links that fail go to job.setNotes. */
async function loadSets(job) {
  job.sets = [];
  job.setNotes = [];
  if (!job.links?.length) return;
  const results = await Promise.allSettled(job.links.map(fetchQuizlet));
  const errors = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") job.sets.push(r.value);
    else errors.push(`${shortLink(job.links[i])}: ${r.reason.message.replace(/\.$/, "")}`);
  });
  if (errors.length) {
    throw new Error(`Не открылся набор Quizlet — ${errors.join("; ")}. Колоду не делаю, чтобы она не вышла без него. Перенеси набор вручную — карточки скопируются точь-в-точь: в Quizlet открой набор → «⋯» → «Экспортировать» → «Копировать текст» (разделители оставь как есть: Tab и новая строка), вставь в «Или вставь текст» вместо ссылки и нажми кнопку ещё раз.`);
  }
}
const shortLink = (l) => l.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "").slice(0, 60);

function qlRow(value = "") {
  const li = document.createElement("li");
  li.innerHTML = `<label class="sr-only">Ссылка на набор Quizlet</label><input type="text" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://quizlet.com/ru/123456789/…" /><button type="button" aria-label="Убрать ссылку">×</button>`;
  const input = $("input", li);
  input.value = value;
  input.oninput = () => li.classList.remove("bad");
  // several links pasted at once → one row each
  input.onpaste = (e) => {
    const many = (e.clipboardData?.getData("text") || "").match(/(https?:\/\/)?([\w-]+\.)*quizlet\.com\/[^\s,;]+/gi);
    if (!many || many.length < 2) return;
    e.preventDefault();
    input.value = many[0];
    let after = li;
    for (const l of many.slice(1)) {
      if ($("#qlList").children.length >= QL_MAX) { toast(`Не больше ${QL_MAX} ссылок за раз`); break; }
      const row = qlRow(l);
      after.after(row);
      after = row;
    }
  };
  $("button", li).onclick = () => {
    if ($("#qlList").children.length > 1) li.remove();
    else input.value = "";
  };
  return li;
}
function resetLinks() {
  $("#qlList").replaceChildren(qlRow());
}
$("#qlAdd").onclick = () => {
  const empty = [...$$("#qlList input")].find((i) => !i.value.trim());
  if (empty) return empty.focus();
  if ($("#qlList").children.length >= QL_MAX) return toast(`Не больше ${QL_MAX} ссылок за раз`);
  const row = qlRow();
  $("#qlList").append(row);
  $("input", row).focus();
};
resetLinks();

/** The filled-in links, or null (and the bad rows marked) if one is not a Quizlet link. */
function readLinks() {
  const links = [];
  let bad = false;
  for (const li of $("#qlList").children) {
    const v = $("input", li).value.trim();
    if (!v) continue;
    if (!QL_RE.test(v)) { li.classList.add("bad"); bad = true; continue; }
    if (!links.includes(v)) links.push(v);
  }
  if (bad) {
    toast("Это не ссылка на Quizlet — нужен адрес страницы набора, например quizlet.com/ru/123456789/…");
    $("#aiBox").open = true;
    return null;
  }
  return links;
}

/* ---------------- cards without AI (default) ---------------- */
const IMG_RE = /\.(png|jpe?g|webp|gif)$/i;
async function localGenerate(job) {
  const L = await import("./local.js");
  const { extractFiles, expandZips } = await import("./extract.js");
  const cards = [], texts = [];
  const { files, notes } = await expandZips(job.files);
  let title = "", summary = "";
  notes.push(...(job.setNotes || []));
  for (const set of job.sets || []) { cards.push(...set.cards.map((c) => ({ ...c, fromSet: true }))); title ||= set.title; }
  for (const f of files) {
    if (IMG_RE.test(f.name) || f.type.startsWith("image/")) { notes.push(`${f.name}: фото может прочитать только ИИ`); continue; }
    if (/\.json$/i.test(f.name)) {
      const d = L.parseNotablyJson(await f.text());
      if (d) { cards.push(...d.cards); title ||= d.title; summary ||= d.summary; continue; }
    }
    try {
      texts.push({ name: f.name, text: (await extractFiles([f], { maxImages: 0 })).docs[0].text });
    } catch (err) {
      notes.push(/скан/.test(err.message) ? `${f.name}: скан без текста — его прочитает только ИИ` : err.message);
    }
  }
  if (job.text) texts.push({ name: "", text: job.text });
  const lectureText = [];
  for (const t of texts) {
    const base = t.name.replace(/\.[^.]+$/, "");
    const set = L.parseTabSet(t.text) || L.parseSet(t.text, t.name);
    if (set) { cards.push(...set.map((c) => ({ ...c, fromSet: true }))); title ||= base || "Вставленный набор"; continue; }
    const found = L.lectureToCards(t.text);
    // the lecture's main concepts, as fill-in-the-blank cards («___ идёт на мембранах тилакоидов»)
    const size = t.text.split(/\s+/).length;
    const keys = L.keyCards(t.text, { skip: found.map((c) => c.term), max: Math.max(5, Math.min(25, Math.round(size / 50))) });
    if (!found.length && !keys.length) notes.push(`${t.name || "Текст"}: главного не нашлось`);
    cards.push(...found, ...keys);
    lectureText.push(t.text);
    title ||= L.guessTitle(t.text, base);
  }
  // a short summary of the lecture(s), for the «Конспект» tab
  if (!summary && lectureText.length) summary = L.summarize(lectureText.join("\n\n"));
  if (!title && cards.length) title = cards.slice(0, 2).map((c) => c.term).join(", ") + (cards.length > 2 ? "…" : "");
  const seen = new Set();
  let out = cards.filter((c) => {
    const t = c.term.toLocaleLowerCase();
    // a set may have one term with two meanings; lecture cards are one per term
    const k = c.fromSet ? c.term + "\u0000" + c.definition : t;
    if (seen.has(k) || (!c.fromSet && seen.has(t))) return false;
    seen.add(k); seen.add(t);
    return true;
  });
  if (job.options.count && job.options.count !== "auto") out = out.slice(0, Number(job.options.count));
  job.notes = notes;
  if (!out.length) {
    throw new Error(`Сайт сам не нашёл, из чего сделать карточки${notes.length ? ` (${notes.join("; ")})` : ""}. Попробуй «Сделать с ИИ».`);
  }
  return { title, summary, cards: out.map((c) => ({ example: "", distractors: [], ...c })), model: "local" };
}

/* ---------------- generation queue ---------------- */
const jobs = [];
const STAGES = ["Читаю материал…", "Выделяю главные понятия…", "Формулирую определения…", "Составляю варианты для теста…", "Проверяю карточки…"];

function renderQueue() {
  $("#queuePanel").hidden = !jobs.length;
  $("#queue").innerHTML = jobs
    .map((j) => {
      const sec = Math.round(((j.end || Date.now()) - j.start) / 1000);
      let meta, badge, bar;
      if (j.state === "busy") {
        meta = j.written ? `ИИ пишет карточки: уже ${j.written} · ${sec} с` : `${STAGES[Math.min(STAGES.length - 1, Math.floor(sec / 12))]} · ${sec} с`;
        badge = `<span class="status">${j.mode === "ai" ? "ИИ работает" : "Обрабатываю"}</span>`;
        bar = `<div class="bar busy"><span></span></div>`;
      } else if (j.state === "done") {
        meta = esc(`${cardsWord(j.count)} · ${j.mode === "ai" ? `${ai.mode === "free" ? "ИИ" : "Claude"} · ${sec} с` : "без ИИ"}${j.summary ? " · с конспектом" : ""}${j.notes?.length ? " · " + j.notes.join("; ") : ""}`);
        badge = `<button class="btn btn-marker" data-open="${j.deckId}">Учить</button>`;
        bar = `<div class="bar"><span style="width:100%"></span></div>`;
      } else {
        meta = esc(j.error);
        badge = j.mode === "local"
          ? `<button class="btn btn-marker" data-ai="${j.id}">Сделать с ИИ</button>`
          : `<button class="btn btn-ghost" data-retry="${j.id}">Повторить</button>`;
        bar = "";
      }
      return `<div class="file ${j.state === "fail" ? "err" : ""}"><div class="file-icon mono">${esc(j.type)}</div><div class="file-info"><div class="file-name">${esc(j.name)}</div>${bar}<div class="file-meta">${meta}</div></div>${badge}</div>`;
    })
    .join("");
}
setInterval(() => jobs.some((j) => j.state === "busy") && renderQueue(), 1000);
$("#queue").onclick = (e) => {
  const o = e.target.closest("[data-open]");
  if (o) { setCur(o.dataset.open); resetStudy(); go("study"); }
  const r = e.target.closest("[data-retry]");
  if (r) runJob(jobs.find((j) => j.id === r.dataset.retry));
  const a = e.target.closest("[data-ai]");
  if (a) {
    // Claude is called only here, on the person's click
    if (!needAi()) return;
    const j = jobs.find((x) => x.id === a.dataset.ai);
    Object.assign(j, { mode: "ai", prompt: $("#prompt").value.trim(), options: { ...j.options, ...aiOptions() } });
    runJob(j);
  }
};
const aiOptions = () => ({ style: opts.style, level: opts.level, frontLang: $("#langFront").value, backLang: $("#langBack").value, summary: $("#wantSummary").checked });

async function runJob(job) {
  job.state = "busy";
  job.start = Date.now();
  job.end = 0;
  job.written = 0;
  renderQueue();
  try {
    await loadSets(job);
    const deck = job.mode === "ai" ? await generate(job, (n) => { job.written = n; }) : await localGenerate(job);
    const d = deckFromAi(deck, {
      src: job.name,
      prompt: job.mode === "ai" ? job.prompt : "",
      model: deck.model,
      ...(job.mode === "ai" ? { frontLang: job.options.frontLang, backLang: job.options.backLang } : {}),
    });
    decks.unshift(d);
    save();
    renderLists();
    Object.assign(job, { state: "done", deckId: d.id, count: d.cards.length, summary: !!d.summary, end: Date.now() });
    if (job.mode === "local" && $("#view-import").classList.contains("show")) {
      setCur(d.id); resetStudy(); go("study");
      toast(`Готово без ИИ: ${cardsWord(d.cards.length)}${job.notes?.length ? ". " + job.notes.join("; ") : ""}`);
    } else {
      toast(`Готово: «${d.title}»`, { label: "Учить", run: () => { setCur(d.id); resetStudy(); go("study"); } });
    }
  } catch (err) {
    Object.assign(job, { state: "fail", error: err.message, end: Date.now() });
  }
  renderQueue();
}

$("#genForm").onsubmit = (e) => {
  e.preventDefault();
  const mode = e.submitter?.value === "ai" ? "ai" : "local";
  const text = $("#pasteText").value.trim();
  const links = readLinks();
  if (!links) return;
  if (!picked.length && !text && !links.length) {
    toast("Добавь файл лекции, вставь текст или ссылку на Quizlet");
    return;
  }
  if (mode === "ai" && !needAi()) return;
  const qlName = links.length ? (links.length > 1 ? `Quizlet ×${links.length}` : `Quizlet: ${shortLink(links[0])}`) : "";
  const name = [picked.map((f) => f.name).join(", "), qlName].filter(Boolean).join(" + ") || "Вставленный текст";
  const job = {
    id: uid(),
    name,
    type: picked.length + links.length > 1 ? `${picked.length + links.length}×` : picked.length ? extOf(picked[0].name) : links.length ? "QZL" : "TXT",
    files: [...picked],
    links,
    text,
    mode,
    prompt: mode === "ai" ? $("#prompt").value.trim() : "",
    options: mode === "ai" ? { count: opts.count, ...aiOptions() } : { count: opts.count },
  };
  jobs.unshift(job);
  picked = [];
  renderPicked();
  $("#pasteText").value = "";
  resetLinks();
  runJob(job);
  $("#queuePanel").scrollIntoView({ behavior: "smooth", block: "nearest" });
};

/* ---------------- study ---------------- */
let mode = "cards", order = [], idx = 0;
function resetStudy() { order = []; idx = 0; }

function openDeck() {
  const d = cur();
  $("#noDeck").hidden = !!d;
  $("#studyBody").hidden = !d;
  $(".modes").hidden = !d;
  if (!d) { $("#h-study").textContent = "Учить"; $("#studySub").textContent = ""; renderLists(); return; }
  $("#h-study").textContent = d.title;
  $("#studySub").textContent = `${cardsWord(d.cards.length)} · источник: ${d.src || "—"}`;
  $("#summaryTab").hidden = !d.summary;
  if (mode === "summary" && !d.summary) mode = "cards";
  if (!order.length || order.some((i) => i >= d.cards.length)) { order = d.cards.map((_, i) => i); idx = 0; }
  renderLists();
  setMode(mode);
}

function setMode(m) {
  const d = cur();
  if (!d) return;
  if (!d.cards.length && m !== "edit") m = "edit";
  mode = m;
  $$("[data-mode]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.mode === m));
  ["cards", "test", "write", "summary", "edit"].forEach((x) => $("#mode-" + x).classList.toggle("show", x === m));
  if (m === "cards") showCard();
  if (m === "test") startTest();
  if (m === "write") startWrite();
  if (m === "summary") $("#summary").innerHTML = md(d.summary);
  if (m === "edit") renderEdit();
}
$$("[data-mode]").forEach((b) => (b.onclick = () => setMode(b.dataset.mode)));

function showCard() {
  const d = cur();
  if (!order.length) order = d.cards.map((_, i) => i);
  idx = (idx + order.length) % order.length;
  const c = d.cards[order[idx]];
  $("#flash").classList.remove("flipped");
  setTimeout(() => {
    $("#term").textContent = c.term;
    $("#def").textContent = c.definition;
    $("#example").textContent = c.example || "";
    // correct lang attribute -> right fonts, hyphenation and screen-reader voice for sk/uk/en cards
    const lang = (v) => (v && v !== "auto" ? v : "");
    $("#term").lang = lang(d.frontLang);
    $("#def").lang = $("#example").lang = lang(d.backLang);
  }, 120);
  $("#pos").textContent = $("#pos2").textContent = `${idx + 1} / ${order.length}`;
  $("#src").textContent = d.src || d.title;
  $("#kn").textContent = d.cards.filter((x) => x.known).length;
  $("#ln").textContent = d.cards.filter((x) => x.learn).length;
}
const flip = () => $("#flash").classList.toggle("flipped");
$("#flash").onclick = flip;
$("#flash").onkeydown = (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); flip(); } };
$("#next").onclick = () => { idx++; showCard(); };
$("#prev").onclick = () => { idx--; showCard(); };
function mark(known) {
  const c = cur().cards[order[idx]];
  c.known = known;
  c.learn = !known;
  save();
  idx++;
  showCard();
  renderLists();
}
$("#know").onclick = () => mark(true);
$("#dunno").onclick = () => mark(false);
$("#shuffleBtn").onclick = () => { order = shuffle(order); idx = 0; showCard(); toast("Карточки перемешаны"); };
$("#onlyLearning").onclick = () => {
  const d = cur();
  const l = d.cards.map((c, i) => (c.learn || !c.known ? i : -1)).filter((i) => i >= 0);
  if (!l.length) { toast("Ты знаешь все карточки этой колоды!"); return; }
  order = l; idx = 0; showCard();
  toast(`Повторяем: ${cardsWord(l.length)}`);
};
document.addEventListener("keydown", (e) => {
  if (!$("#view-study").classList.contains("show") || mode !== "cards" || /INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || $("#codeDialog").open) return;
  if (e.key === "ArrowRight") $("#next").click();
  if (e.key === "ArrowLeft") $("#prev").click();
  if (e.key === " " && e.target === document.body) { e.preventDefault(); flip(); }
});

/* test */
let tq = [], ti = 0, tscore = 0;
function startTest() { tq = shuffle(cur().cards.map((_, i) => i)); ti = 0; tscore = 0; renderQ(); }
function renderQ() {
  const d = cur(), box = $("#test");
  if (ti >= tq.length) {
    const pct = tq.length ? tscore / tq.length : 0;
    box.innerHTML = `<div class="q result"><div class="num mono">РЕЗУЛЬТАТ</div><div class="big">${tscore} / ${tq.length}</div><p class="sub">${pct === 1 ? "Идеально. Можно идти на экзамен." : pct >= 0.7 ? "Хорошо! Повтори карточки, где ошибся." : "Есть что подучить — вернись к карточкам."}</p><div style="margin-top:20px;display:flex;gap:10px;justify-content:center;flex-wrap:wrap"><button class="btn btn-primary" id="again">Пройти ещё раз</button><button class="btn btn-ghost" id="toCards">К карточкам</button></div></div>`;
    $("#again").onclick = startTest;
    $("#toCards").onclick = () => setMode("cards");
    return;
  }
  const i = tq[ti], card = d.cards[i], right = card.term;
  let wrong = (card.distractors || []).filter((x) => x && x.trim().toLowerCase() !== right.trim().toLowerCase());
  if (wrong.length < 3) {
    const others = shuffle(d.cards.filter((_, j) => j !== i).map((c) => c.term)).filter((t) => !wrong.includes(t) && t !== right);
    wrong = [...wrong, ...others];
  }
  const options = shuffle([right, ...shuffle(wrong).slice(0, 3)]);
  box.innerHTML = `<div class="q"><div class="num mono">ВОПРОС ${ti + 1} ИЗ ${tq.length}</div><h3>${esc(card.definition)}</h3><div class="answers">${options.map((o, k) => `<button class="ans" data-k="${k}"><span class="k mono">${k + 1}</span><span>${esc(o)}</span></button>`).join("")}</div></div><div class="test-foot"><span class="score">Правильно: ${tscore}</span><button class="btn btn-primary" id="tnext" disabled>Дальше</button></div>`;
  $$(".ans", box).forEach((b) => (b.onclick = () => {
    $$(".ans", box).forEach((x) => { x.disabled = true; if (options[x.dataset.k] === right) x.classList.add("right"); });
    if (options[b.dataset.k] === right) tscore++; else b.classList.add("wrong");
    const n = $("#tnext"); n.disabled = false; n.focus();
  }));
  $("#tnext").onclick = () => { ti++; renderQ(); };
}
document.addEventListener("keydown", (e) => {
  if (mode !== "test" || !$("#view-study").classList.contains("show")) return;
  const b = $$("#test .ans")[Number(e.key) - 1];
  if (b && !b.disabled) b.click();
});

/* write */
let wq = [], wi = 0, wright = 0, wlock = false;
const norm = (s) => s.toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
// Without accents/diacritics: "čiara" ≈ "ciara", "їжак" ≈ "іжак" — so a Russian keyboard is not a problem.
const bare = (s) => s.normalize("NFD").replace(/\p{M}/gu, "").normalize("NFC");
function lev(a, b) {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]; dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}
function startWrite() { wq = shuffle(cur().cards.map((_, i) => i)); wi = 0; wright = 0; renderW(); }
function renderW() {
  const d = cur();
  if (wi >= wq.length) { toast(`Круг пройден: ${wright} из ${wq.length} верно. Начинаем заново`); startWrite(); return; }
  wlock = false;
  $("#wnum").textContent = `ОПРЕДЕЛЕНИЕ ${wi + 1} ИЗ ${wq.length}`;
  $("#wdef").textContent = d.cards[wq[wi]].definition;
  $("#win").value = "";
  $("#wfb").textContent = "";
  $("#wscore").textContent = `Верно: ${wright}`;
  $("#win").focus({ preventScroll: true });
}
$("#wform").onsubmit = (e) => {
  e.preventDefault();
  if (wlock) return;
  const right = cur().cards[wq[wi]].term, v = norm($("#win").value), r = norm(right);
  if (!v) return;
  wlock = true;
  if (v === r) { wright++; $("#wfb").innerHTML = "<mark>Верно!</mark>"; setTimeout(() => { wi++; renderW(); }, 700); }
  else if (bare(v) === bare(r)) { wright++; $("#wfb").innerHTML = `<mark>Верно!</mark> С диакритикой пишется так: <b>${esc(right)}</b>`; setTimeout(() => { wi++; renderW(); }, 1600); }
  else if (lev(bare(v), bare(r)) <= Math.max(1, Math.floor(r.length / 6))) { wright++; $("#wfb").innerHTML = `<mark>Почти!</mark> Правильно пишется: <b>${esc(right)}</b>`; setTimeout(() => { wi++; renderW(); }, 1600); }
  else { $("#wfb").innerHTML = `Правильный ответ: <b>${esc(right)}</b>`; setTimeout(() => { wi++; renderW(); }, 2000); }
};
$("#wskip").onclick = () => {
  if (wlock) return;
  wlock = true;
  $("#wfb").innerHTML = `Ответ: <b>${esc(cur().cards[wq[wi]].term)}</b>`;
  setTimeout(() => { wi++; renderW(); }, 1800);
};

/* summary: tiny, safe Markdown (escaped first) */
function md(src) {
  const inline = (s) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/(^|[^*])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");
  const out = [];
  let list = null;
  const close = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const raw of String(src || "").split(/\r?\n/)) {
    const line = raw.trimEnd();
    let m;
    if ((m = /^(#{1,3})\s+(.*)/.exec(line))) { close(); out.push(`<h${m[1].length + 1}>${inline(m[2])}</h${m[1].length + 1}>`); }
    else if ((m = /^\s*[-*•]\s+(.*)/.exec(line))) { if (list !== "ul") { close(); out.push("<ul>"); list = "ul"; } out.push(`<li>${inline(m[1])}</li>`); }
    else if ((m = /^\s*\d+[.)]\s+(.*)/.exec(line))) { if (list !== "ol") { close(); out.push("<ol>"); list = "ol"; } out.push(`<li>${inline(m[1])}</li>`); }
    else if (!line.trim()) close();
    else { close(); out.push(`<p>${inline(line)}</p>`); }
  }
  close();
  return out.join("") || "<p class='hint'>Конспекта нет.</p>";
}

/* edit */
function renderEdit() {
  const d = cur();
  $("#editList").innerHTML = d.cards.length
    ? d.cards.map((c, i) => `<div class="edit-row" data-i="${i}"><span class="n mono">${i + 1}</span><textarea class="t" data-f="term" rows="1" aria-label="Термин ${i + 1}">${esc(c.term)}</textarea><textarea class="d" data-f="definition" rows="2" aria-label="Определение ${i + 1}">${esc(c.definition)}</textarea><button class="del" data-del="${i}" aria-label="Удалить карточку ${i + 1}">×</button></div>`).join("")
    : `<p class="hint">В колоде нет карточек — добавь вручную или попроси ИИ ниже.</p>`;
}
$("#editList").addEventListener("input", (e) => {
  const t = e.target.closest("textarea");
  if (!t) return;
  const d = cur(), i = Number(t.closest(".edit-row").dataset.i);
  d.cards[i][t.dataset.f] = t.value;
  if (t.dataset.f === "term") d.cards[i].distractors = d.cards[i].distractors || [];
  save();
});
$("#editList").addEventListener("change", () => { renderLists(); openDeckHeader(); });
$("#editList").onclick = (e) => {
  const b = e.target.closest("[data-del]");
  if (!b) return;
  const d = cur(), i = Number(b.dataset.del);
  const [removed] = d.cards.splice(i, 1);
  save(); resetStudy(); renderEdit(); renderLists(); openDeckHeader();
  toast("Карточка удалена", { label: "Вернуть", run: () => { d.cards.splice(i, 0, removed); save(); renderEdit(); renderLists(); openDeckHeader(); } });
};
const openDeckHeader = () => { const d = cur(); if (d) $("#studySub").textContent = `${cardsWord(d.cards.length)} · источник: ${d.src || "—"}`; };
$("#addCard").onclick = () => {
  cur().cards.push({ id: uid(), term: "", definition: "", example: "", distractors: [] });
  save(); resetStudy(); renderEdit(); openDeckHeader();
  const rows = $$("#editList .edit-row");
  rows[rows.length - 1]?.querySelector("textarea").focus();
};
async function download(name, text, type) {
  // On claude.ai a page can't start downloads itself: ask the viewer through the platform.
  const dl = window.claude?.use ? await claude.use("downloads") : null;
  if (dl) {
    try { await dl.save({ filename: name, data: text }); return true; }
    catch (e) { if (e?.code !== "declined") toast("Скачать здесь не получилось — открой сайт в браузере на компьютере"); return false; }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return true;
}
const fileName = (d) => d.title.replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 60) || "deck";
$("#exportTsv").onclick = async () => {
  const d = cur(), clean = (s) => String(s).replace(/[\t\r\n]+/g, " ");
  if (await download(fileName(d) + ".txt", d.cards.map((c) => `${clean(c.term)}\t${clean(c.definition)}`).join("\n"), "text/plain;charset=utf-8")) {
    toast("Скачано. В Quizlet: «Импорт» → разделитель Tab");
  }
};
$("#exportJson").onclick = () => { const d = cur(); download(fileName(d) + ".json", JSON.stringify(d, null, 2), "application/json"); };
$("#deleteDeck").onclick = () => {
  deleteDecks([cur().id]);
  go("library");
};

/* AI refine */
$("#refineForm").onsubmit = async (e) => {
  e.preventDefault();
  const d = cur(), prompt = $("#refinePrompt").value.trim(), st = $("#refineStatus");
  if (!prompt) { $("#refinePrompt").focus(); return; }
  if (!needAi()) return;
  const btn = $("#refineBtn");
  btn.disabled = true;
  st.className = "hint small";
  const t0 = Date.now();
  let written = 0;
  const tick = setInterval(() => (st.textContent = `ИИ переделывает колоду… ${written ? `готово карточек: ${written} · ` : ""}${Math.round((Date.now() - t0) / 1000)} с`), 500);
  try {
    const deck = await refine(d, prompt, (n) => { written = n; });
    const before = JSON.parse(JSON.stringify(d));
    const nd = deckFromAi(deck, {});
    // keep progress marks for cards that survived the edit
    const marks = new Map(d.cards.map((c) => [c.term.trim().toLowerCase(), c]));
    d.cards = nd.cards.map((c) => { const old = marks.get(c.term.trim().toLowerCase()); return old ? { ...c, known: old.known, learn: old.learn } : c; });
    d.title = nd.title || d.title;
    d.summary = nd.summary || d.summary;
    save();
    resetStudy();
    openDeck();
    $("#refinePrompt").value = "";
    st.textContent = "";
    toast(`Колода обновлена: ${cardsWord(d.cards.length)}`, { label: "Отменить", run: () => { Object.assign(d, before); save(); resetStudy(); openDeck(); } });
  } catch (err) {
    st.className = "hint small err";
    st.textContent = err.message;
  } finally {
    clearInterval(tick);
    btn.disabled = false;
    if (st.textContent.startsWith("ИИ переделывает")) st.textContent = "";
  }
};

/* ---------------- boot ---------------- */
try { if (!localStorage.getItem(KEY)) save(); } catch { /* storage unavailable */ }
renderLists();
checkStatus();
connectCloud();

// Installable app with offline start, on the public site only (not inside claude.ai, where the page runs in a frame).
if ("serviceWorker" in navigator && window.top === window && !window.claude && (location.protocol === "https:" || location.hostname === "localhost")) {
  addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
}
