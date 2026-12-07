// Turns uploaded files into content blocks Claude can read.
// PDF and images go to Claude as-is (it reads them natively, including scans
// and photos of notes). DOCX, PPTX and plain text are converted to text here.
import mammoth from "mammoth";
import JSZip from "jszip";

const IMAGE_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const TEXT_EXT = new Set(["txt", "md", "markdown", "csv", "tsv", "rtf", "html", "htm", "json", "srt", "vtt"]);

export class UnsupportedFileError extends Error {}

function ext(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || "");
  return m ? m[1].toLowerCase() : "";
}

function decodeXmlEntities(s) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&");
}

// Text of every slide, plus the speaker notes, in slide order.
async function pptxToText(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const slideNo = (p) => Number(/(\d+)\.xml$/.exec(p)?.[1] ?? 0);
  const pick = (re) => Object.keys(zip.files).filter((p) => re.test(p)).sort((a, b) => slideNo(a) - slideNo(b));
  const slides = pick(/^ppt\/slides\/slide\d+\.xml$/);
  const notes = new Map(pick(/^ppt\/notesSlides\/notesSlide\d+\.xml$/).map((p) => [slideNo(p), p]));

  const textOf = async (path) => {
    const xml = await zip.file(path).async("string");
    return xml
      .split(/<\/a:p>/)
      .map((para) => [...para.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => decodeXmlEntities(m[1])).join(""))
      .map((s) => s.trim())
      .filter(Boolean)
      .join("\n");
  };

  const parts = [];
  for (const path of slides) {
    const n = slideNo(path);
    let block = `--- Слайд ${n} ---\n${await textOf(path)}`;
    if (notes.has(n)) {
      const note = (await textOf(notes.get(n))).replace(/^\d+$/m, "").trim();
      if (note) block += `\n[Заметки докладчика]\n${note}`;
    }
    parts.push(block);
  }
  return parts.join("\n\n");
}

/**
 * @param {{originalname: string, mimetype: string, buffer: Buffer}} file
 * @returns {Promise<Array<object>>} content blocks for the Messages API
 */
export async function fileToBlocks(file) {
  const name = file.originalname || "file";
  const e = ext(name);

  if (e === "pdf" || file.mimetype === "application/pdf") {
    return [
      {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: file.buffer.toString("base64") },
        title: name,
      },
    ];
  }

  if (IMAGE_TYPES[e] || file.mimetype?.startsWith("image/")) {
    const media_type = IMAGE_TYPES[e] || file.mimetype;
    if (!Object.values(IMAGE_TYPES).includes(media_type)) {
      throw new UnsupportedFileError(`${name}: формат изображения не поддерживается (нужен PNG, JPG, WEBP или GIF)`);
    }
    return [
      { type: "text", text: `Фото/скан из файла «${name}»:` },
      { type: "image", source: { type: "base64", media_type, data: file.buffer.toString("base64") } },
    ];
  }

  let text;
  if (e === "docx") {
    text = (await mammoth.extractRawText({ buffer: file.buffer })).value;
  } else if (e === "pptx") {
    text = await pptxToText(file.buffer);
  } else if (TEXT_EXT.has(e) || file.mimetype?.startsWith("text/")) {
    text = file.buffer.toString("utf8");
  } else if (e === "doc" || e === "ppt") {
    throw new UnsupportedFileError(`${name}: старый формат .${e} — пересохрани файл как .${e}x или PDF`);
  } else {
    throw new UnsupportedFileError(`${name}: такой формат пока не поддерживается`);
  }

  text = text.trim();
  if (!text) throw new UnsupportedFileError(`${name}: в файле не нашлось текста`);
  return [
    {
      type: "document",
      source: { type: "text", media_type: "text/plain", data: text },
      title: name,
    },
  ];
}
