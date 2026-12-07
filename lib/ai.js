// Everything that talks to Claude lives here.
import Anthropic from "@anthropic-ai/sdk";

export const MODEL = process.env.AI_MODEL || "claude-opus-5-5";
const EFFORT = process.env.AI_EFFORT || "medium"; // low | medium | high | xhigh | max
// Server-side fallback: if the main model declines a request, the API re-runs
// it on a suitable fallback model inside the same call. Set AI_FALLBACKS=off
// to disable (also needed on platforms that don't support it).
const USE_FALLBACKS = (process.env.AI_FALLBACKS || "on") !== "off";

let client;
function getClient() {
  // Reads ANTHROPIC_API_KEY (or another configured credential) from the environment.
  client ??= new Anthropic();
  return client;
}

export function aiConfigured() {
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

const DECK_SCHEMA = {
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

const SYSTEM = `Ты — ИИ внутри сервиса Notably, который превращает учебные материалы (лекции, слайды, конспекты, фото записей) в карточки для запоминания.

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

const LANGS = { ru: "русском", sk: "словацком", en: "английском", uk: "украинском" };
const langName = (code) => LANGS[code] || null;

function optionsText(o) {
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

async function ask(content) {
  const params = {
    model: MODEL,
    max_tokens: 64000,
    system: SYSTEM,
    output_config: { effort: EFFORT, format: { type: "json_schema", schema: DECK_SCHEMA } },
    messages: [{ role: "user", content }],
  };
  if (USE_FALLBACKS) {
    params.betas = ["server-side-fallback-2026-07-01"];
    params.fallbacks = "default";
  }

  // Streaming keeps long generations (big PDFs, many cards) clear of HTTP timeouts.
  const message = await getClient().beta.messages.stream(params).finalMessage();

  if (message.stop_reason === "refusal") {
    throw new AiError("ИИ отказался обрабатывать этот материал. Попробуй другой файл или измени указания.", 422);
  }
  if (message.stop_reason === "max_tokens") {
    throw new AiError("Материал слишком большой для одного запроса. Раздели его на части или попроси меньше карточек.", 413);
  }
  const text = message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  let deck;
  try {
    deck = JSON.parse(text);
  } catch {
    throw new AiError("ИИ вернул ответ в неожиданном формате. Попробуй ещё раз.", 502);
  }
  deck.cards = (deck.cards || []).filter((c) => c.term?.trim() && c.definition?.trim());
  if (!deck.cards.length) throw new AiError("ИИ не нашёл в материале, из чего сделать карточки.", 422);
  return { ...deck, model: message.model };
}

export class AiError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.status = status;
  }
}

/** Build a new deck from source blocks (documents, images, pasted text). */
export function generateDeck({ blocks, prompt, options }) {
  const content = [
    ...blocks,
    {
      type: "text",
      text:
        `Сделай колоду карточек по материалам выше.\n\n${optionsText(options || {})}` +
        (prompt?.trim() ? `\n\nДополнительные указания пользователя:\n<user_instructions>\n${prompt.trim()}\n</user_instructions>` : ""),
    },
  ];
  return ask(content);
}

/** Rework an existing deck according to the user's instruction. */
export function refineDeck({ deck, prompt }) {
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
  const content = [
    {
      type: "text",
      text:
        `Вот текущая колода в JSON:\n<deck>\n${JSON.stringify(current, null, 1)}\n</deck>\n\n` +
        `Измени колоду по просьбе пользователя и верни её целиком (все карточки, включая неизменённые). ` +
        `Сохрани summary, если просьба его не касается.\n\n<user_instructions>\n${prompt.trim()}\n</user_instructions>`,
    },
  ];
  return ask(content);
}

/** Map SDK errors to a message a student can act on. */
export function explainError(err) {
  if (err instanceof AiError) return { status: err.status, message: err.message };
  if (err instanceof Anthropic.AuthenticationError) {
    return { status: 500, message: "На сервере не настроен или неверен ключ ANTHROPIC_API_KEY." };
  }
  if (err instanceof Anthropic.RateLimitError) {
    return { status: 429, message: "Слишком много запросов к ИИ. Подожди минуту и попробуй снова." };
  }
  if (err instanceof Anthropic.BadRequestError) {
    return { status: 400, message: `ИИ не принял запрос: ${err.message}` };
  }
  if (err instanceof Anthropic.APIError) {
    return { status: 502, message: `Ошибка сервиса ИИ (${err.status ?? "сеть"}). Попробуй ещё раз.` };
  }
  return { status: 500, message: "Что-то пошло не так на сервере." };
}
