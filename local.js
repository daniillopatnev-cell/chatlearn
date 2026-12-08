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
/**
 * A Quizlet/Anki export with a Tab between term and definition, cards on separate lines,
 * kept exactly as written: a line without a Tab continues the previous definition
 * (Quizlet exports multi-line definitions that way). Null if the text is not such a set.
 */
export function parseTabSet(text) {
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n").filter((l) => !/^#\w+:/.test(l));
  const first = lines.find((l) => l.trim());
  if (!first || !first.includes("\t")) return null;
  const cards = [];
  let tabs = 0, manyTabs = 0;
  for (const line of lines) {
    const i = line.indexOf("\t");
    if (i >= 0) {
      tabs++;
      if (line.indexOf("\t", i + 1) >= 0) manyTabs++;
      cards.push({ term: line.slice(0, i).trim(), definition: line.slice(i + 1).trim() });
    } else if (line.trim() && cards.length) {
      const c = cards[cards.length - 1];
      c.definition = c.definition ? `${c.definition}\n${line.trim()}` : line.trim();
    }
  }
  // several Tabs a line: an Anki export with more fields, parseSet handles that
  if (tabs < 2 || manyTabs > tabs * 0.3) return null;
  const ok = cards.filter((c) => c.term && c.definition);
  return ok.length >= 2 ? ok : null;
}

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

// «Этот процесс», «Такое явление», «Tento jav», «This process» — the definition is the sentence before.
const THIS_ONE = /^(?:этот|эта|это|эти|такой|такая|такое|такие|данный|данная|данное|цей|ця|це|такий|така|таке|tento|táto|toto|tieto|taký|taká|takéto|this|these|such)\s+\p{L}+$/iu;

// Role words in the instrumental case before «является / je»: «Продуктом X является Y».
const ROLE_RU = /^(продукт|результат|итог|причин|основ|цел|задач|функци|част|пример|источник|признак|следстви|особенност|единиц|форм|вид|тип|условие|услови|этап|стади|фаз|метод|способ|средств)(?:ом|ем|ой|ей|ью|ию|ами|ями)$/i;
const ROLE_SK = {
  fázou: "fáza", úlohou: "úloha", funkciou: "funkcia", príčinou: "príčina", súčasťou: "súčasť", výsledkom: "výsledok",
  produktom: "produkt", zdrojom: "zdroj", cieľom: "cieľ", príkladom: "príklad", jednotkou: "jednotka", podmienkou: "podmienka",
  formou: "forma", metódou: "metóda", časťou: "časť", základom: "základ", dôsledkom: "dôsledok", typom: "typ", druhom: "druh",
};
const ADJ_SK = { prvou: "prvá", druhou: "druhá", treťou: "tretia", poslednou: "posledná", hlavnou: "hlavná", základnou: "základná", konečnou: "konečná", dôležitou: "dôležitá" };
const RU_FIX = { продуктом: "продукт", результатом: "результат", итогом: "итог", примером: "пример", источником: "источник", признаком: "признак", следствием: "следствие", условием: "условие", этапом: "этап", методом: "метод", способом: "способ", средством: "средство", видом: "вид", типом: "тип" };

/** «Продуктом темновой фазы» -> «Продукт темновой фазы», «Prvou fázou» -> «Prvá fáza»; null if not a role phrase. */
function roleNominative(term) {
  const ws = term.trim().split(/\s+/);
  const lw = ws.map((w) => w.toLocaleLowerCase());
  const keepCase = (src, to) => (/^\p{Lu}/u.test(src) ? to[0].toLocaleUpperCase() + to.slice(1) : to);
  // Slovak: optional adjective + role noun
  const skAt = lw.findIndex((w) => ROLE_SK[w]);
  if (skAt === 0 || (skAt === 1 && ADJ_SK[lw[0]])) {
    if (skAt === 1) ws[0] = keepCase(ws[0], ADJ_SK[lw[0]]);
    ws[skAt] = keepCase(ws[skAt], ROLE_SK[lw[skAt]]);
    return ws.join(" ");
  }
  // Russian: optional adjective («Первой», «Основной») + role noun
  let at = ROLE_RU.test(lw[0]) ? 0 : ws.length > 1 && /(ой|ей|ым|им)$/.test(lw[0]) && ROLE_RU.test(lw[1]) ? 1 : -1;
  if (at < 0) return null;
  if (at === 1) ws[0] = keepCase(ws[0], lw[0].replace(/^(перв|втор)ой$/, "$1ая").replace(/^(.*)(н|ск|ческ|ж|ш|ч|щ|г|к|х)ой$/, "$1$2ая").replace(/ей$/, "яя").replace(/ым$/, "ый").replace(/им$/, "ий"));
  ws[at] = keepCase(ws[at], RU_FIX[lw[at]] || toNominative(ws[at]).toLocaleLowerCase());
  return ws.join(" ");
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
  let prev = "";
  for (const s of sentences(joinLines(text))) {
    const before = prev;
    prev = s;
    if (s.length > 500) continue;
    const body = s.replace(BULLET, "").replace(/[.!?…]+$/, "");
    for (const [re, ti, di, inst] of PATTERNS) {
      const m = re.exec(body);
      if (!m) continue;
      let rawTerm = inst ? toNominative(m[ti]) : m[ti];
      let def = m[di];
      // «Продуктом темновой фазы является глюкоза»: the role is the question, the subject the answer
      const role = roleNominative(rawTerm);
      if (role) rawTerm = role;
      const term = niceTerm(rawTerm);
      // «Этот процесс называют циклом Кальвина»: what the process is was said one sentence earlier
      if (THIS_ONE.test(clean(def)) && before && words(before) >= 4) def = before;
      if (!termOk(term) || !defOk(clean(def))) continue;
      // "Это очень важно" / "This is the" — skip pronoun subjects
      if (/^(это|он|она|они|оно|воно|вона|вони|to|ten|tá|tie|this|that|it|they|there|here|which|кто|что|який|яка)$/i.test(term)) continue;
      found.push({ term, definition: niceDef(def) });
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
byť alebo tiež teda ako pre pri prednáška kapitola príklad prebieha prebiehajú vzniká vznikajú obsahuje obsahujú používa používajú
nemá nemajú dochádza závisí závisia vyrába vyrábajú vstupuje vstupujú uvoľňuje uvoľňujú štiepi zapája tvorí tvoria slúži slúžia
происходит происходят протекает протекают становится становятся зависит зависят содержит содержат образует образуют служит служат
называют называется называются является являются используют используется поступает поступать выделяется связывается
відбувається відбуваються залежить містить утворює служить називають називається використовують
occurs occur takes place depends contains contain forms form used uses called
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
    // a concept that opens a sentence is its subject: that spelling is the dictionary form
    const [a, b, c] = t;
    if (a && a.i <= 2) {
      const mark = (key, form) => { const st = stats.get(key); if (st && !st.subject) st.subject = form; };
      if (b && content(b.w, 3) && s.slice(a.i + a.w.length, b.i).trim() === "") {
        mark(`${a.s} ${b.s}`, `${a.w} ${b.w}`);
        // «Bunkové dýchanie prebieha…», «Световая фаза идёт…»: an adjective + noun subject
        if (ADJ.test(a.w.toLocaleLowerCase()) || /(ové|ová|ový|ná|ný|né|ая|яя|ый|ий|ое|ее)$/i.test(a.w)) {
          const st = stats.get(`${a.s} ${b.s}`);
          if (st) st.n += 1;
        }
      }
      if (content(a.w) && !ROLE_RU.test(a.w) && !ROLE_SK[a.w.toLocaleLowerCase()]) mark(a.s, a.w);
      void c;
    }
    return t;
  });
  const headStems = new Set(heads.flatMap((h) => toks(h).map((x) => x.s)));
  const skipStems = new Set(skip.map((t) => toks(t).map((x) => x.s).join(" ")));

  const formOf = (st) => {
    if (st.subject) {
      const f = st.subject;
      return /^\p{Lu}/u.test(f.slice(1)) || isAbbr(f.split(" ")[0]) ? f : f[0].toLocaleLowerCase() + f.slice(1);
    }
    const forms = [...st.forms.entries()];
    const lows = forms.map(([f]) => f.toLocaleLowerCase());
    // Slovak verbal nouns: «kvasení», «dýchaní» -> «kvasenie», «dýchanie»
    if (lows.every((f) => !f.includes(" ") && /[nť]í$/.test(f))) return lows[0] + "e";
    const nie = lows.find((f) => /[nť]ie$/.test(f));
    if (nie) return nie;
    // only oblique cases seen («воды», «dýchacom reťazci»): no good dictionary form, leave it out
    if (lows.every((f) => !f.includes(" ") && /\p{Script=Cyrillic}/u.test(f) && /(ы|и|е|у|ю|ой|ом|ем|ах|ях|ами|ями|ов)$/.test(f) && !/(ие|ия)$/.test(f))) return null;
    if (lows.every((f) => f.includes(" ") && /^\p{Script=Latin}/u.test(f) && /^\S+(om|ej|ou|ých|ými)\s/u.test(f))) return null;
    if (lows.every((f) => !f.includes(" ") && /^\p{Script=Latin}/u.test(f) && /[^aeiouyáéíóúý](om|ou|ách|och|ami)$/u.test(f))) return null;
    // the shortest common spelling is usually the dictionary form; keep capitals only for names
    forms.sort((a, b) => b[1] - a[1] || a[0].length - b[0].length);
    const best = forms.reduce((a, b) => (b[0].length < a[0].length && b[1] >= a[1] / 2 ? b : a));
    const always = forms.every(([f]) => /^\p{Lu}/u.test(f));
    let w = always || isAbbr(best[0]) ? best[0] : best[0].toLocaleLowerCase();
    // «хлоропласта», «хлоропластах» and no feminine endings: a masculine noun, name it «хлоропласт»
    const ends = forms.map(([f]) => f.toLocaleLowerCase());
    const head = w.slice(0, -1);
    // «световой фазы», «темновой фазе» (feminine, not nominative) -> «световая фаза»
    const bi = /^(\p{Script=Cyrillic}+)(ой|ей) (\p{Script=Cyrillic}+?)(ы|и|е|у|ю|ой|ою)$/u.exec(w);
    if (bi) {
      const adj = bi[1] + (bi[2] === "ой" ? "ая" : "яя");
      const noun = bi[3] + (/[кгхжшчщ]$/.test(bi[3]) && bi[4] === "и" ? "а" : bi[4] === "ю" || (bi[4] === "и" && /[ьлн]$/.test(bi[3])) ? "я" : "а");
      return `${adj} ${noun}`;
    }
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
    const form = formOf(c.st);
    if (!form) continue;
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
    cards.push({ term: niceTerm(form), definition: niceDef(out) });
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

/**
 * Short summary without AI: the sentences that carry most of the lecture's key
 * concepts, in their original order, with the concept in bold. Markdown.
 */
export function summarize(text, { max = 8 } = {}) {
  const lines = joinLines(text).split(/\n/).map((l) => l.trim()).filter((l) => l && !/^---.*---$/.test(l) && !/^\[.*\]$/.test(l));
  const sents = lines
    .filter((l) => !(l.length <= 80 && words(l) <= 9 && !/[.!?…:;]$/.test(l)))
    .flatMap((p) => p.split(/(?<=[.!?…])\s+(?=[\p{Lu}«"„(\d])/u))
    .map((s) => s.replace(BULLET, "").trim())
    .filter((s) => words(s) >= 5 && s.length <= 300 && !/\?$/.test(s));
  if (sents.length < 4) return "";
  const toks = (s) => [...s.matchAll(/[\p{L}][\p{L}\p{M}'’-]*/gu)].map((m) => ({ w: m[0], s: stem(m[0]) })).filter((x) => content(x.w));
  const df = new Map();
  const sentToks = sents.map((s) => {
    const t = toks(s);
    for (const st of new Set(t.map((x) => x.s))) df.set(st, (df.get(st) || 0) + 1);
    return t;
  });
  // Greedy cover: each next sentence is worth the key concepts the summary doesn't have yet.
  const k = Math.max(3, Math.min(max, Math.round(sents.length / 3)));
  const covered = new Map();
  const pick = [];
  const left = new Set(sents.map((_, i) => i));
  while (pick.length < k && left.size) {
    let best = null;
    for (const i of left) {
      let sc = 0;
      for (const st of new Set(sentToks[i].map((x) => x.s))) {
        const d = df.get(st) || 0;
        if (d >= 2) sc += d / (1 + 2 * (covered.get(st) || 0));
      }
      sc = sc / Math.sqrt(Math.max(6, sentToks[i].length)) + (i === 0 ? 1 : 0);
      if (!best || sc > best.sc) best = { i, sc };
    }
    if (!best || best.sc <= 0.3) break;
    left.delete(best.i);
    pick.push({ i: best.i, s: sents[best.i] });
    for (const x of sentToks[best.i]) covered.set(x.s, (covered.get(x.s) || 0) + 1);
  }
  pick.sort((a, b) => a.i - b.i);
  const bullets = pick.map(({ i, s }) => {
    // bold the sentence's most frequent concept
    const top = sentToks[i].filter((x) => (df.get(x.s) || 0) >= 2).sort((a, b) => df.get(b.s) - df.get(a.s))[0];
    const line = top ? s.replace(top.w, `**${top.w}**`) : s;
    return `- ${line}`;
  });
  return `## Главное\n\n${bullets.join("\n")}`;
}
