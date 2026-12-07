// Everything that talks to Claude lives here.
import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM, DECK_SCHEMA, generateInstruction, refineInstruction, cleanDeck } from "../public/prompt.js";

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
  deck = cleanDeck(deck);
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
  return ask([...blocks, { type: "text", text: generateInstruction(options, prompt) }]);
}

/** Rework an existing deck according to the user's instruction. */
export function refineDeck({ deck, prompt }) {
  return ask([{ type: "text", text: refineInstruction(deck, prompt) }]);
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
