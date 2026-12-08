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
  for (const s of sentences(joinLines(text))) {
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

/* ---------- main ideas of a lecture with no definitions ---------- */

// PDF text breaks lines mid-sentence and mid-word; glue them back.
export function joinLines(text) {
  return text
    .replace(/(\p{L})[-­]\n(\p{Ll})/gu, "$1$2")
    .replace(/([^\n.!?…:;])\n(?=\p{Ll})/gu, "$1 ");
}

const STOP_WORDS = new Set(`
этот этого этой этом этих эти этим также тоже может могут можно нужно между более менее очень только когда если чтобы потому поэтому
который которая которое которые которых которым которой которую котором является являются будет были было была быть есть свой своей
своих свою свои своего всех весь вся всего всей всем другие другой других другая после перед через около однако даже уже ещё еще здесь
там тогда теперь сейчас всегда иногда часто именно лишь почти самый самые самая самое такой такие такая такое таких каждый каждая
время разные разных один одна одно одной двух трех трёх при для без под над про как так что это где куда того тем чем него неё нее
них ним ими себя себе всё все она они оно его если лекция лекции глава раздел тема например пример вывод итак кроме вместе также
також який яка яке які яких якому цього цей ця цих може можуть можна між більш менш дуже тільки лише коли якщо щоб тому через після
перед однак навіть вже ще тут там тоді зараз завжди саме свій своїх свою всіх весь вся всього інші інший інших одне була було були бути
tento táto toto tieto tohto tejto také taký takže ktorý ktorá ktoré ktorí ktorých ktorým môže môžu možno medzi viac menej veľmi iba
keď preto pretože potom pred však dokonca ešte teraz vždy často práve svoj svoje všetky všetkých celý jeden jedna jedno bola bolo boli
byť alebo tiež teda ako pre pri prednáška kapitola príklad
this that these those with which while where when what from have has had were will would could should their there they them then
than also into about only other such some more most many much very each both been being does doing over under after before between
because through during without within upon among however therefore thus here your lecture chapter example
`.split(/\s+/).filter(Boolean));

const ENDINGS_CYR = /(ями|ами|ого|его|ому|ему|ыми|ими|ией|ии|ие|ия|ий|ый|ой|ей|ая|яя|ое|ее|ые|ую|юю|ом|ем|ах|ях|ам|ям|ов|ев|ию|ью|ье|ья|ів|ою|ею|а|я|ы|и|і|у|ю|е|о|ь|й|є|ї)$/;
const ENDINGS_LAT = /(ami|ách|ého|ému|ých|ými|ým|ies|ing|es|ov|om|ou|ej|ia|ie|iu|ed|s|í|a|e|i|o|u|y|ú|é|á|ý)$/;
const ADJ = /(ый|ий|ой|ая|яя|ые|ого|ому|ыми|ых|ую|юю|ий|ій|іє|ого|ých|ými|ého|ému|ný|ná|né|ive|ous|ful|ical|al)$/;
const VERB = /(ться|тся|ешь|ете|ают|яют|ует|уют|ить|ать|ять|еть|уть|ался|алась|ались|ють|ати|ити|ovať|ovať|uje|ujú|ia|ať|iť)$/;

function stem(w) {
  const lw = w.toLocaleLowerCase().replace(/ё/g, "е");
  const re = /\p{Script=Cyrillic}/u.test(lw) ? ENDINGS_CYR : ENDINGS_LAT;
  const m = re.exec(lw);
  return m && lw.length - m[0].length >= 3 ? lw.slice(0, -m[0].length) : lw;
}
const isAbbr = (w) => w.length >= 2 && w.length <= 6 && w === w.toLocaleUpperCase() && w !== w.toLocaleLowerCase();
const content = (w, min = 4) => isAbbr(w) || (w.length >= min && !STOP_WORDS.has(w.toLocaleLowerCase()));

/**
 * The lecture's main ideas when it has no "X — это Y" definitions: the concepts it
 * keeps coming back to, each with the sentence that says the most about it. The
 * concept is blanked out on the back («___ поглощает красный свет»).
 * @returns {{term: string, definition: string}[]}
 */
export function keyCards(text, { max = 20, skip = [] } = {}) {
  const lines = joinLines(text).split(/\n/).map((l) => l.trim()).filter((l) => l && !/^---.*---$/.test(l) && !/^\[.*\]$/.test(l));
  const isHeading = (l) => l.length <= 80 && words(l) <= 9 && !/[.!?…:;]$/.test(l);
  const heads = lines.filter(isHeading);
  const sents = lines.filter((l) => !isHeading(l)).flatMap((p) => p.split(/(?<=[.!?…])\s+(?=[\p{Lu}«"„(\d])/u)).map((s) => s.replace(BULLET, "").trim()).filter((s) => words(s) >= 4);
  if (sents.length < 3) return [];

  const toks = (s) => [...s.matchAll(/[\p{L}][\p{L}\p{M}'’-]*/gu)].map((m) => ({ w: m[0], i: m.index, s: stem(m[0]) }));
  const stats = new Map(); // key -> {n: sentences it is in, forms: Map(form -> count), bi: bool}
  const add = (key, form, seen, bi) => {
    if (seen.has(key)) return;
    seen.add(key);
    const st = stats.get(key) || { n: 0, forms: new Map(), bi };
    st.n++;
    st.forms.set(form, (st.forms.get(form) || 0) + 1);
    stats.set(key, st);
  };
  const sentToks = sents.map((s) => {
    const t = toks(s), seen = new Set();
    t.forEach((x, k) => {
      if (!content(x.w)) return;
      add(x.s, x.w, seen, false);
      const y = t[k + 1];
      if (y && content(y.w, 3) && s.slice(x.i + x.w.length, y.i).trim() === "") add(`${x.s} ${y.s}`, `${x.w} ${y.w}`, seen, true);
    });
    return t;
  });
  const headStems = new Set(heads.flatMap((h) => toks(h).map((x) => x.s)));
  const skipStems = new Set(skip.map((t) => toks(t).map((x) => x.s).join(" ")));

  const formOf = (st) => {
    const forms = [...st.forms.entries()];
    // the shortest common spelling is usually the dictionary form; keep capitals only for names
    forms.sort((a, b) => b[1] - a[1] || a[0].length - b[0].length);
    const best = forms.reduce((a, b) => (b[0].length < a[0].length && b[1] >= a[1] / 2 ? b : a));
    const always = forms.every(([f]) => /^\p{Lu}/u.test(f));
    let w = always || isAbbr(best[0]) ? best[0] : best[0].toLocaleLowerCase();
    // «хлоропласта», «хлоропластах» and no feminine endings: a masculine noun, name it «хлоропласт»
    const ends = forms.map(([f]) => f.toLocaleLowerCase());
    const head = w.slice(0, -1);
    if (!w.includes(" ") && /[бвдзлмнпрстф]а$/.test(w) && ends.every((f) => f.startsWith(head) && /^(а|у|ом|е|ах|ам|ами|ов)$/.test(f.slice(head.length))) && ends.some((f) => /(ах|ом|ов|ам|ами)$/.test(f))) w = head;
    return w;
  };
  const adjectival = (st) => {
    let adj = 0, all = 0;
    for (const [f, c] of st.forms) { all += c; if (ADJ.test(f.toLocaleLowerCase()) || VERB.test(f.toLocaleLowerCase())) adj += c; }
    return adj / all > 0.5;
  };

  let cands = [...stats.entries()]
    .filter(([k, st]) => st.n >= 2 && !skipStems.has(k) && (st.bi || !adjectival(st)))
    .map(([k, st]) => ({ k, st, score: st.n * (st.bi ? 1.6 : 1) * (k.split(" ").some((p) => headStems.has(p)) ? 1.5 : 1) }));
  // a two-word concept replaces its words when it covers most of their uses
  for (const c of cands.filter((c) => c.st.bi)) {
    for (const part of c.k.split(" ")) {
      const u = cands.find((x) => x.k === part);
      if (u && c.st.n >= u.st.n * 0.6) u.score = 0;
    }
  }
  cands = cands.filter((c) => c.score > 0).sort((a, b) => b.score - a.score);

  const used = new Set();
  const cards = [];
  const cue = /\s[—–]\s|это|называ|является|означа|представля|понима|це |назива|є |\sje\s|\ssú\s|nazýva|znamená|\sis\s|\sare\s|refers|means|:/i;
  for (const c of cands) {
    if (cards.length >= max) break;
    const parts = c.k.split(" ");
    let best = null;
    sents.forEach((s, si) => {
      if (used.has(si) || s.length > 320) return;
      const t = sentToks[si];
      const at = t.findIndex((x, j) => parts.every((p, q) => t[j + q]?.s === p));
      if (at < 0) return;
      const pos = t[at].i / s.length;
      const score = (s.length >= 40 ? 2 : 0) + (cue.test(s) ? 2 : 0) + (1 - pos) * 2 - (s.length > 220 ? 1 : 0);
      if (!best || score > best.score) best = { si, score };
    });
    if (!best) continue;
    used.add(best.si);
    const s = sents[best.si], t = sentToks[best.si];
    // blank out every mention of the concept
    let out = "", last = 0;
    for (let j = 0; j < t.length; j++) {
      if (!parts.every((p, q) => t[j + q]?.s === p)) continue;
      const end = t[j + parts.length - 1].i + t[j + parts.length - 1].w.length;
      out += s.slice(last, t[j].i) + "___";
      last = end;
      j += parts.length - 1;
    }
    out += s.slice(last);
    cards.push({ term: niceTerm(formOf(c.st)), definition: niceDef(out) });
  }
  return cards;
}

/** First meaningful line, for a deck title. */
export function guessTitle(text, fallback) {
  const first = text
    .split(/\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("---") && !l.startsWith("[") && l.length <= 80 && words(l) <= 10);
  return (first || fallback || "").replace(/[.:;]+$/, "");
}
