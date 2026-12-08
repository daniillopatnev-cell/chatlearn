// Instructions for the AI, shared by the Node server (lib/ai.js) and the
// in-browser version that runs on claude.ai (public/app.js). One source of truth.

export const DECK_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string", description: "Короткое название колоды" },
    summary: {
      type: "string",
      description: "Краткий конспект в Markdown, если его попросили; иначе пустая строка",
    },
    cards: {
      type: "array",
      items: {
        type: "object",
        properties: {
          term: { type: "string", description: "Лицевая сторона: термин, понятие, дата или вопрос" },
          definition: { type: "string", description: "Оборотная сторона: определение или ответ" },
          example: { type: "string", description: "Пример или пояснение из лекции; пустая строка, если не нужно" },
          distractors: {
            type: "array",
            items: { type: "string" },
            description: "3 правдоподобных, но неверных варианта для лицевой стороны (для теста)",
          },
        },
        required: ["term", "definition", "example", "distractors"],
        additionalProperties: false,
      },
    },
  },
  required: ["title", "summary", "cards"],
  additionalProperties: false,
};

export const SYSTEM = `Ты — ИИ внутри сервиса Notably, который превращает учебные материалы (лекции, слайды, конспекты, фото записей) в карточки для запоминания.

Как делать хорошие карточки:
- Одна карточка — один факт или понятие. Лицевая сторона короткая (термин, имя, дата, формула или чёткий вопрос), оборот — точное и краткое определение/ответ, 1–3 предложения.
- Бери только то, что действительно есть в материале, и самое важное для экзамена. Не выдумывай факты. Если в материале есть ошибка или опечатка — исправь очевидное.
- Определения формулируй своими словами, ясно, без «воды» и без ссылок вроде «как сказано на слайде».
- Не повторяй одно и то же понятие в нескольких карточках.
- Поле example — короткий пример или контекст из лекции, если он помогает запомнить; иначе пустая строка.
- distractors — ровно 3 неверных, но правдоподобных варианта того же типа, что и лицевая сторона (другие термины той же темы, соседние даты и т.п.). Они нужны для теста с вариантами ответа.
- summary заполняй только если попросили конспект: структурированный Markdown с заголовками и списками. Иначе — пустая строка.
- Если пользователь дал дополнительные указания — они важнее правил выше (кроме запрета выдумывать факты).

Языки:
- Материалы бывают на русском, словацком, английском и украинском, иногда вперемешку (например, словацкие слайды и русские заметки). Понимай их все одинаково хорошо.
- Если язык сторон не указан — пиши на основном языке материала.
- Если указан язык лицевой стороны или оборота — соблюдай его строго для каждой карточки. Термин на лицевой стороне переводи точно, используя принятую в этом языке научную терминологию, а не дословный перевод. Если у термина нет устоявшегося перевода, оставь оригинал и добавь перевод в скобках.
- distractors пиши на языке лицевой стороны, example — на языке оборота.
- Соблюдай правописание каждого языка: словацкая диакритика (á, ä, č, ď, é, í, ĺ, ľ, ň, ó, ô, ŕ, š, ť, ú, ý, ž), украинские буквы (і, ї, є, ґ, апостроф), русская «ё» там, где без неё можно спутать слова.`;

export const LANGS = { ru: "русском", sk: "словацком", en: "английском", uk: "украинском" };
const langName = (code) => LANGS[code] || null;

export function optionsText(o) {
  const lines = [];
  if (o.count && o.count !== "auto") lines.push(`Сделай примерно ${Number(o.count)} карточек.`);
  else lines.push("Количество карточек выбери сам — столько, сколько нужно, чтобы покрыть всё важное.");
  if (o.style === "qa") lines.push("Формат карточек: «вопрос — ответ» (на лицевой стороне вопрос).");
  else if (o.style === "mixed") lines.push("Формат карточек: смешанный — термины с определениями и вопросы с ответами.");
  else lines.push("Формат карточек: «термин — определение».");
  if (o.level === "basic") lines.push("Уровень: только базовые ключевые понятия.");
  if (o.level === "deep") lines.push("Уровень: подробно, включая детали, даты, имена и формулы.");
  // Older clients send a single `language`; newer ones send one per side.
  const front = langName(o.frontLang ?? o.language);
  const back = langName(o.backLang ?? o.language);
  if (front && back && front === back) lines.push(`Обе стороны карточек пиши на ${front} языке.`);
  else {
    lines.push(front ? `Лицевую сторону (term) пиши на ${front} языке.` : "Лицевую сторону (term) пиши на языке материала.");
    lines.push(back ? `Обратную сторону (definition) пиши на ${back} языке.` : "Обратную сторону (definition) пиши на языке материала.");
  }
  if (o.summary) lines.push(`Также напиши краткий конспект (summary)${back ? ` на ${back} языке` : ""}.`);
  else lines.push("Конспект не нужен — summary оставь пустой строкой.");
  return lines.join("\n");
}


/**
 * Added when the user's Quizlet cards come along with lectures. The cards themselves are copied
 * exactly by the page; the AI makes new cards from the lectures and may add lecture notes to them.
 */
export const SETS_RULE = `Документ «Готовые карточки пользователя» — его карточки из Quizlet, пронумерованные: «N. термин ⇥ определение». Они войдут в колоду точно как есть — не переписывай и не повторяй их.
1. В cards сделай НОВЫЕ карточки по лекциям и другим материалам — только о том, чего нет в готовых карточках. Если в лекциях нет ничего нового, новых карточек может не быть.
2. Если в лекции есть важное дополнение к готовой карточке (уточнение, пример, деталь, которой нет в её определении), добавь в cards карточку с term = "#N" (номер готовой карточки) и definition = это дополнение одним-двумя предложениями; example — пустая строка, distractors — []. Не пиши дополнений, которые повторяют определение.`;

/** The closing instruction for a new deck. */
export function generateInstruction(options, prompt) {
  return (
    `Сделай колоду карточек по материалам выше.\n\n${optionsText(options || {})}` +
    (prompt?.trim() ? `\n\nДополнительные указания пользователя:\n<user_instructions>\n${prompt.trim()}\n</user_instructions>` : "")
  );
}

/** The whole request for reworking an existing deck. */
export function refineInstruction(deck, prompt) {
  const current = {
    title: deck.title,
    summary: deck.summary || "",
    cards: (deck.cards || []).map((c) => ({
      term: c.term,
      definition: c.definition,
      example: c.example || "",
      distractors: c.distractors || [],
    })),
  };
  return (
    `Вот текущая колода в JSON:\n<deck>\n${JSON.stringify(current, null, 1)}\n</deck>\n\n` +
    `Измени колоду по просьбе пользователя и верни её целиком (все карточки, включая неизменённые). ` +
    `Сохрани summary, если просьба его не касается.\n\n<user_instructions>\n${String(prompt).trim()}\n</user_instructions>`
  );
}

/** For callers without schema-enforced output: the JSON shape in words. */
export const JSON_FORMAT = `Ответь ТОЛЬКО одним JSON-объектом, без пояснений и без Markdown вокруг:
{"title": string, "summary": string, "cards": [{"term": string, "definition": string, "example": string, "distractors": [string, string, string]}]}`;

/** Keep only usable cards; normalise optional fields. */
export function cleanDeck(deck) {
  const cards = (Array.isArray(deck?.cards) ? deck.cards : [])
    .filter((c) => c && String(c.term ?? "").trim() && String(c.definition ?? "").trim())
    .map((c) => ({
      term: String(c.term).trim(),
      definition: String(c.definition).trim(),
      example: String(c.example ?? "").trim(),
      distractors: Array.isArray(c.distractors) ? c.distractors.map(String).filter(Boolean).slice(0, 3) : [],
    }));
  return { title: String(deck?.title ?? "").trim(), summary: String(deck?.summary ?? ""), cards };
}
