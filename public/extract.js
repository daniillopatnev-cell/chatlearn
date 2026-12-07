// Reads lecture files in the browser, for the version that runs without our
// server (on claude.ai). Libraries are the page's own files in vendor/ and load
// only when a file of that kind is picked.

const loaded = new Map();
function loadScript(src) {
  if (!loaded.has(src)) {
    loaded.set(
      src,
      new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = src;
        s.onload = resolve;
        s.onerror = () => reject(new Error(`Не удалось загрузить ${src}`));
        document.head.append(s);
      }),
    );
  }
  return loaded.get(src);
}

const ext = (name) => (/\.([a-z0-9]+)$/i.exec(name || "")?.[1] || "").toLowerCase();
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "webp", "gif"]);
const TEXT_EXT = new Set(["txt", "md", "markdown", "csv", "tsv", "html", "htm", "json", "srt", "vtt", "rtf"]);

export class ExtractError extends Error {}

async function pdfjs() {
  await loadScript("vendor/pdf.min.js");
  const lib = window.pdfjsLib;
  lib.GlobalWorkerOptions.workerSrc = new URL("vendor/pdf.worker.min.js", document.baseURI).href;
  return lib;
}

/** Text of every page; for a scan (almost no text) pages are rendered to JPEGs instead. */
async function readPdf(file, imageBudget) {
  const lib = await pdfjs();
  const doc = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    let line = "";
    const out = [];
    for (const it of tc.items) {
      line += it.str;
      if (it.hasEOL) { out.push(line); line = ""; }
    }
    if (line) out.push(line);
    pages.push(out.join("\n").replace(/[ \t]+/g, " ").trim());
  }
  const chars = pages.reduce((n, p) => n + p.length, 0);
  if (chars >= 60 * doc.numPages || chars > 4000) {
    return { text: pages.map((p, i) => `--- Страница ${i + 1} ---\n${p}`).join("\n\n"), images: [] };
  }
  // Scanned PDF: show the pages to Claude as pictures.
  if (!imageBudget) throw new ExtractError(`${file.name}: это скан без текста, а отправка картинок здесь недоступна`);
  const images = [];
  const n = Math.min(doc.numPages, imageBudget);
  for (let i = 1; i <= n; i++) {
    const page = await doc.getPage(i);
    const vp0 = page.getViewport({ scale: 1 });
    const scale = Math.min(2, 1600 / Math.max(vp0.width, vp0.height));
    const vp = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(vp.width);
    canvas.height = Math.round(vp.height);
    await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
    images.push(await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.85)));
  }
  const note = doc.numPages > n ? ` (отправлены первые ${n} из ${doc.numPages} страниц — остальные загрузи отдельно)` : "";
  return { text: `[Скан PDF «${file.name}», страницы переданы картинками${note}]`, images, skipped: doc.numPages - n };
}

async function readDocx(file) {
  await loadScript("vendor/mammoth.browser.min.js");
  const r = await window.mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
  return r.value;
}

function decodeXml(s) {
  const t = document.createElement("textarea");
  t.innerHTML = s;
  return t.value;
}

async function readPptx(file) {
  await loadScript("vendor/jszip.min.js");
  const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
  const no = (p) => Number(/(\d+)\.xml$/.exec(p)?.[1] ?? 0);
  const pick = (re) => Object.keys(zip.files).filter((p) => re.test(p)).sort((a, b) => no(a) - no(b));
  const notes = new Map(pick(/^ppt\/notesSlides\/notesSlide\d+\.xml$/).map((p) => [no(p), p]));
  const textOf = async (path) =>
    (await zip.file(path).async("string"))
      .split(/<\/a:p>/)
      .map((para) => [...para.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => decodeXml(m[1])).join("").trim())
      .filter(Boolean)
      .join("\n");
  const parts = [];
  for (const path of pick(/^ppt\/slides\/slide\d+\.xml$/)) {
    let block = `--- Слайд ${no(path)} ---\n${await textOf(path)}`;
    if (notes.has(no(path))) {
      const n = (await textOf(notes.get(no(path)))).replace(/^\d+$/m, "").trim();
      if (n) block += `\n[Заметки докладчика]\n${n}`;
    }
    parts.push(block);
  }
  return parts.join("\n\n");
}

/**
 * @param {File[]} files
 * @param {{maxImages: number}} opts  how many images Claude may receive (0 = none)
 * @returns {Promise<{docs: {name: string, text: string}[], images: Blob[], notes: string[]}>}
 */
export async function extractFiles(files, { maxImages = 0 } = {}) {
  const docs = [], images = [], notes = [];
  for (const f of files) {
    const e = ext(f.name);
    const budget = Math.max(0, maxImages - images.length);
    if (IMAGE_EXT.has(e) || f.type.startsWith("image/")) {
      if (!budget) throw new ExtractError(maxImages ? `Слишком много картинок: за раз можно ${maxImages}` : `${f.name}: отправка фото здесь недоступна`);
      images.push(f);
      docs.push({ name: f.name, text: `[Фото/скан «${f.name}» — передано картинкой]` });
    } else if (e === "pdf" || f.type === "application/pdf") {
      const r = await readPdf(f, budget);
      docs.push({ name: f.name, text: r.text });
      images.push(...r.images);
      if (r.skipped) notes.push(`${f.name}: обработаны первые ${r.images.length} страниц скана`);
    } else if (e === "docx") {
      docs.push({ name: f.name, text: await readDocx(f) });
    } else if (e === "pptx") {
      docs.push({ name: f.name, text: await readPptx(f) });
    } else if (TEXT_EXT.has(e) || f.type.startsWith("text/")) {
      docs.push({ name: f.name, text: await f.text() });
    } else if (e === "doc" || e === "ppt") {
      throw new ExtractError(`${f.name}: старый формат .${e} — пересохрани как .${e}x или PDF`);
    } else {
      throw new ExtractError(`${f.name}: такой формат пока не поддерживается`);
    }
    const last = docs[docs.length - 1];
    if (!last.text.trim()) throw new ExtractError(`${f.name}: в файле не нашлось текста`);
  }
  return { docs, images, notes };
}
