// Cards without AI: the site itself finds definitions in lecture text and reads
// ready-made sets (Quizlet, Anki, CSV/TSV, Notably JSON). Instant, free, offline.
// Claude is used only when the person presses "Сделать с ИИ".

const clean = (s) =>
  String(s ?? "")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/?[a-z][a-z0-9]*(?:\s[^>]*)?\/?>/gi, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
const words = (s) => s.split(/\s+/).filter(Boolean).length;
const BULLET = /^\s*(?:[-–—•*▪●◦·]|\d{1,3}[.)]|[a-zа-я][.)])\s+/i;

function niceTerm(t) {
  t = clean(t).replace(BULLET, "").replace(/^[«"“„']+|[»"”'":;,.]+$/g, "").replace(/^(?:a|an|the)\s+/i, "").trim();
  return t ? t[0].toLocaleUpperCase() + t.slice(1) : t;
}
function niceDef(d) {
  d = clean(d).replace(/^[:;,\s—–-]+/, "").replace(/^(?:это|це|то есть|тобто)\s+/i, "").replace(/[,;:\s]+$/, "").trim();
  if (!d) return d;
  d = d[0].toLocaleUpperCase() + d.slice(1);
  if (!/[.!?…)»"]$/.test(d)) d += ".";
  return d;
}
const STOP_TERMS = /^(пример|например|примеры|вывод|выводы|итог|итоги|задание|вопрос|ответ|примечание|замечание|важно|приклад|висновок|завдання|príklad|príklady|poznámka|záver|úloha|otázka|odpoveď|example|examples|note|summary|conclusion|task|question|answer|see|tip|рис|рисунок|таблица|obrázok|tabuľka|figure|table|slide|слайд|страница)(?=$|[\s:,.])/i;
const termOk = (t) => !STOP_TERMS.test(t) && t.length >= 2 && t.length <= 80 && words(t) <= 8 && /\p{L}/u.test(t) && !/[.!?]$/.test(t);
const defOk = (d) => words(d) >= 2 && d.length <= 600;

/* ---------- ready-made sets ---------- */

function parseCsv(text, sep) {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"' && cell === "") q = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (c !== "\r") cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/** Split one line into [term, definition] if it looks like a pair. */
function splitPair(line) {
  if (line.includes("\t")) {
    const [a, b] = line.split("\t");
    return [a, b ?? ""];
  }
  const m = /^(.{1,80}?)\s+[—–-]{1,2}\s+(.+)$/.exec(line) || /^(.{1,60}?)\s*[:=]\s+(.+)$/.exec(line) || /^([^;]{1,60});\s*(.+)$/.exec(line);
  return m ? [m[1], m[2]] : null;
}

/**
 * Ready-made set (Quizlet/Anki export, CSV, list of "term — definition")?
 * Returns cards, or null when the text doesn't look like a set.
 */
export function parseSet(text, fileName = "") {
  const ext = (/\.([a-z]+)$/i.exec(fileName)?.[1] || "").toLowerCase();
  if (ext === "csv") {
    const first = text.split("\n")[0] || "";
    const sep = (first.match(/;/g) || []).length > (first.match(/,/g) || []).length ? ";" : ",";
    const cards = parseCsv(text, sep)
      .filter((r) => r.length >= 2)
      .map((r) => ({ term: niceTerm(r[0]), definition: clean(r[1]) }))
      .filter((c) => c.term && c.definition);
    // drop a header row like "term,definition"
    if (cards.length > 1 && /^(term|термин|pojem|слово|word|front)$/i.test(cards[0].term)) cards.shift();
    return cards.length ? cards : null;
  }

  let lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  // Quizlet export with ";" between cards and everything on one line
  if (lines.length <= 2 && (text.match(/;/g) || []).length >= 3 && /\t|,| - /.test(text)) {
    lines = text.split(";").map((l) => l.trim()).filter(Boolean);
    const cards = lines
      .map((l) => (l.includes("\t") ? l.split("\t") : l.includes(" - ") ? l.split(" - ") : l.split(",")))
      .filter((p) => p.length >= 2)
      .map((p) => ({ term: niceTerm(p[0]), definition: clean(p.slice(1).join(", ")) }))
      .filter((c) => c.term && c.definition);
    return cards.length >= 2 ? cards : null;
  }
  if (lines.length < 2) return null;
  const pairs = lines.map(splitPair);
  const ok = pairs.filter((p) => p && clean(p[0]) && clean(p[1]));
  // A set, not a lecture: most lines are pairs.
  if (ok.length < 2 || ok.length / lines.length < 0.6) return null;
  return ok.map(([t, d]) => ({ term: niceTerm(t), definition: setDef(d) })).filter((c) => c.term && c.definition);
}

/** A pasted "X — это Y" line keeps its text, without the leading "это". */
function setDef(d) {
  d = clean(d);
  const bare = d.replace(/^(?:это|це)\s+/i, "");
  return bare === d || !bare ? d : bare[0].toLocaleUpperCase() + bare.slice(1);
}

/** A deck exported from Notably (JSON). */
export function parseNotablyJson(text) {
  try {
    const d = JSON.parse(text);
    const list = Array.isArray(d) ? d : d?.cards;
    if (!Array.isArray(list)) return null;
    const cards = list
      .map((c) => (Array.isArray(c) ? { term: c[0], definition: c[1] } : c))
      .filter((c) => c && c.term && (c.definition ?? c.def))
      .map((c) => ({
        term: String(c.term),
        definition: String(c.definition ?? c.def),
        example: String(c.example ?? ""),
        distractors: Array.isArray(c.distractors) ? c.distractors.map(String) : [],
      }));
    return cards.length ? { title: typeof d.title === "string" ? d.title : "", summary: typeof d.summary === "string" ? d.summary : "", cards } : null;
  } catch {
    return null;
  }
}

/* ---------- lecture text -> definitions ---------- */

// After «Под X понимают» / «называется X» the term is in the instrumental case
// («эластичностью спроса», «равновесной ценой»). Put the common endings back
// to the dictionary form; anything unusual is left as written.
function toNominative(term) {
  return term
    .split(" ")
    .map((w, i, all) => {
      if (!/^[\p{Script=Cyrillic}-]+$/u.test(w)) return w;
      const lw = w.toLocaleLowerCase();
      // later words that depend on the first (genitive «спроса») stay as they are
      if (i > 0 && !/(ой|ей|ым|им|ою|ею)$/.test(all[i - 1].toLocaleLowerCase())) return w;
      const rules = [
        [/стью$/, "сть"], [/ью$/, "ь"],
        [/([бвгджзклмнпрстфхцчшщ]н|ск|ческ)ой$/, "$1ая"], [/([бвгджзклмнпрстфхцчшщ]н|ск|ческ|ов|ев)ою$/, "$1а"],
        [/^(втор|друг|так|как|прост|основн|больш|молод|золот|густ)ым$/, "$1ой"],
        [/ым$/, "ый"], [/(к|г|х|ж|ш|ч|щ|н)им$/, "$1ий"],
        [/ією$/, "ія"], [/ой$/, "а"], [/ою$/, "а"], [/ей$/, "я"], [/[еє]ю$/, "я"],
        [/ом$/, ""],
      ];
      for (const [re, to] of rules) if (re.test(lw)) return w.slice(0, w.length - lw.match(re)[0].length) + lw.match(re)[0].replace(re, to);
      return w;
    })
    .join(" ");
}

// [regex, which group is the term, which is the definition, term in instrumental case?]
const PATTERNS = [
  // ru / uk: «X — это Y», «X — це Y», «X – Y» (sentence form)
  [/^(.{2,80}?)\s+[—–-]\s+(?:это|це|то есть|тобто)\s+(.{6,})$/i, 1, 2],
  [/^(.{2,80}?)\s+[—–]\s+(.{6,})$/, 1, 2],
  // «Под X понимают Y», «Під X розуміють Y», «Pod pojmom X rozumieme Y»
  [/^под\s+(.{2,80}?)\s+(?:понимают|понимается|подразумевают|подразумевается)\s+(.{6,})$/i, 1, 2, true],
  [/^під\s+(.{2,80}?)\s+(?:розуміють|розуміється)\s+(.{6,})$/i, 1, 2, true],
  [/^pod\s+(?:pojmom\s+)?(.{2,80}?)\s+(?:rozumieme|sa rozumie|chápeme)\s+(.{6,})$/i, 1, 2],
  // «X называется/называют Y» is usually «Y называется X»: definition first
  [/^(.{6,}?)\s+(?:называется|называют|называются|називається|називають)\s+(.{2,80})$/i, 2, 1, true],
  [/^(.{6,}?)\s+(?:sa nazýva|sa nazývajú|nazývame|is called|are called)\s+(.{2,80})$/i, 2, 1],
  // «X представляет собой / является / означает Y»
  [/^(.{2,80}?)\s+(?:представляет собой|представляют собой|является|являются|означает|означают|являє собою|є|означає)\s+(.{6,})$/i, 1, 2],
  // sk: «X je Y», «X znamená Y», «X predstavuje Y»
  [/^(.{2,60}?)\s+(?:je|sú|znamená|znamenajú|predstavuje|predstavujú|označuje)\s+(.{6,})$/i, 1, 2],
  // en: «X is a/an/the Y», «X refers to Y», «X is defined as Y», «X means Y»
  [/^(.{2,60}?)\s+(?:is defined as|are defined as|refers to|refer to|means|is an?|is the|are)\s+(.{6,})$/i, 1, 2],
];

function sentences(text) {
  return text
    .split(/\n+/)
    .flatMap((para) => para.split(/(?<=[.!?…])\s+(?=[\p{Lu}«"„(])/u))
    .map((s) => s.trim())
    .filter(Boolean);
}

/** "Heading" followed by its explanation, for slides and outlines with no definition phrases. */
function outlineCards(text) {
  if (/^--- Слайд \d+ ---$/m.test(text)) {
    // PPTX: slide title -> its bullet points
    return text
      .split(/^--- Слайд \d+ ---$/m)
      .map((slide) => slide.split("[Заметки докладчика]")[0].split("\n").map((l) => l.trim()).filter(Boolean))
      .filter((ls) => ls.length >= 2)
      .map(([title, ...body]) => ({ term: niceTerm(title), definition: niceDef(body.map((b) => b.replace(BULLET, "")).join("; ").slice(0, 400)) }))
      .filter((c) => termOk(c.term) && words(c.definition) >= 2);
  }
  const lines = text.split(/\n/).map((l) => l.trim());
  const cards = [];
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i];
    if (!h || h.startsWith("---") || h.startsWith("[")) continue;
    const isHeading = h.length <= 70 && words(h) <= 7 && !/[.,;!?]$/.test(h) && /^\p{Lu}/u.test(h.replace(BULLET, ""));
    if (!isHeading) continue;
    const body = [];
    for (let j = i + 1; j < lines.length && body.join(" ").length < 260; j++) {
      const l = lines[j];
      if (!l || l.startsWith("---") || l.startsWith("[")) break;
      const nextIsHeading = l.length <= 70 && words(l) <= 7 && !/[.,;!?]$/.test(l) && !BULLET.test(l) && body.length;
      if (nextIsHeading) break;
      body.push(l.replace(BULLET, ""));
    }
    const def = body.join("; ");
    if (words(def) >= 3) cards.push({ term: niceTerm(h), definition: niceDef(def) });
  }
  return cards;
}

/**
 * Find term/definition pairs in lecture text (ru, sk, en, uk).
 * @returns {{term: string, definition: string}[]}
 */
export function lectureToCards(text) {
  const found = [];
  // 1) explicit "term — definition" / "term: definition" lines (glossaries inside lectures)
  for (const line of text.split(/\n/)) {
    const l = line.trim();
    if (!l || l.length > 300 || /[.!?…]\s+\p{Lu}/u.test(l)) continue;
    const p = splitPair(l.replace(BULLET, ""));
    // a glossary line may have a one-word definition («Лизосома — переваривание»)
    if (p && termOk(niceTerm(p[0])) && clean(p[1]).length >= 2 && clean(p[1]).length <= 600) found.push({ term: niceTerm(p[0]), definition: niceDef(p[1]) });
  }
  // 2) definition sentences
  for (const s of sentences(text)) {
    if (s.length > 500) continue;
    const body = s.replace(BULLET, "").replace(/[.!?…]+$/, "");
    for (const [re, ti, di, inst] of PATTERNS) {
      const m = re.exec(body);
      if (!m) continue;
      const term = niceTerm(inst ? toNominative(m[ti]) : m[ti]);
      if (!termOk(term) || !defOk(clean(m[di]))) continue;
      // "Это очень важно" / "This is the" — skip pronoun subjects
      if (/^(это|он|она|они|оно|воно|вона|вони|to|ten|tá|tie|this|that|it|they|there|here|which|кто|что|який|яка)$/i.test(term)) continue;
      found.push({ term, definition: niceDef(m[di]) });
      break;
    }
  }
  // 3) fall back to the outline (slide titles and their bullets)
  if (found.length < 2) found.push(...outlineCards(text));

  const seen = new Set();
  return found.filter((c) => {
    const k = c.term.toLocaleLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** First meaningful line, for a deck title. */
export function guessTitle(text, fallback) {
  const first = text
    .split(/\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("---") && !l.startsWith("[") && l.length <= 80 && words(l) <= 10);
  return (first || fallback || "").replace(/[.:;]+$/, "");
}
