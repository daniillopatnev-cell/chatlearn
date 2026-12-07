import "./lib/env.js";
import express from "express";
import multer from "multer";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fileToBlocks, UnsupportedFileError } from "./lib/extract.js";
import { generateDeck, refineDeck, explainError, aiConfigured, MODEL } from "./lib/ai.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
// Optional shared password so a public deployment doesn't spend your API budget
// on strangers. Leave empty to keep the site open.
const ACCESS_CODE = process.env.ACCESS_CODE || "";
const MAX_FILE_MB = Number(process.env.MAX_FILE_MB) || 25;
const MAX_FILES = 10;

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(here, "public"), { extensions: ["html"] }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: MAX_FILES },
});

// --- tiny in-memory rate limit: N AI requests per IP per hour ---
const RATE = Number(process.env.RATE_LIMIT_PER_HOUR) || 30;
const hits = new Map();
function rateLimit(req, res, next) {
  const now = Date.now();
  const key = req.ip;
  const list = (hits.get(key) || []).filter((t) => now - t < 3600_000);
  if (list.length >= RATE) {
    return res.status(429).json({ error: "Лимит запросов к ИИ на этот час исчерпан. Попробуй позже." });
  }
  list.push(now);
  hits.set(key, list);
  next();
}

function checkAccess(req, res, next) {
  if (ACCESS_CODE && req.get("x-access-code") !== ACCESS_CODE) {
    return res.status(401).json({ error: "Нужен код доступа.", needCode: true });
  }
  if (!aiConfigured()) {
    return res.status(503).json({ error: "ИИ не подключён: на сервере не задан ANTHROPIC_API_KEY. См. README." });
  }
  next();
}

app.get("/api/status", (_req, res) => {
  res.json({ ai: aiConfigured(), model: MODEL, needCode: Boolean(ACCESS_CODE), maxFileMb: MAX_FILE_MB, maxFiles: MAX_FILES });
});

app.post("/api/generate", checkAccess, rateLimit, upload.array("files", MAX_FILES), async (req, res) => {
  try {
    const body = req.body || {};
    const text = (body.text || "").trim();
    const files = req.files || [];
    if (!files.length && !text) {
      return res.status(400).json({ error: "Добавь файл лекции или вставь текст." });
    }
    let options = {};
    try {
      options = JSON.parse(body.options || "{}");
    } catch {
      /* keep defaults */
    }

    const blocks = [];
    for (const f of files) {
      // multer gives latin1-decoded names; restore UTF-8 (Cyrillic file names).
      f.originalname = Buffer.from(f.originalname, "latin1").toString("utf8");
      blocks.push(...(await fileToBlocks(f)));
    }
    if (text) {
      blocks.push({ type: "document", source: { type: "text", media_type: "text/plain", data: text }, title: "Вставленный текст" });
    }

    const deck = await generateDeck({ blocks, prompt: body.prompt || "", options });
    res.json({ deck });
  } catch (err) {
    if (err instanceof UnsupportedFileError) return res.status(415).json({ error: err.message });
    console.error(err);
    const { status, message } = explainError(err);
    res.status(status).json({ error: message });
  }
});

app.post("/api/refine", checkAccess, rateLimit, async (req, res) => {
  try {
    const { deck, prompt } = req.body || {};
    if (!deck?.cards?.length) return res.status(400).json({ error: "Колода пустая." });
    if (!prompt?.trim()) return res.status(400).json({ error: "Напиши, что изменить." });
    if (deck.cards.length > 500) return res.status(400).json({ error: "Слишком большая колода для правки за раз." });
    res.json({ deck: await refineDeck({ deck, prompt }) });
  } catch (err) {
    console.error(err);
    const { status, message } = explainError(err);
    res.status(status).json({ error: message });
  }
});

// Upload errors (too big, too many files)
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    const msg =
      err.code === "LIMIT_FILE_SIZE"
        ? `Файл больше ${MAX_FILE_MB} МБ.`
        : err.code === "LIMIT_FILE_COUNT"
          ? `Не больше ${MAX_FILES} файлов за раз.`
          : `Ошибка загрузки: ${err.message}`;
    return res.status(413).json({ error: msg });
  }
  console.error(err);
  res.status(500).json({ error: "Ошибка сервера." });
});

app.listen(PORT, () => {
  console.log(`Notably: http://localhost:${PORT}  (модель ${MODEL}, ИИ ${aiConfigured() ? "подключён" : "НЕ подключён — задай ANTHROPIC_API_KEY"})`);
});
