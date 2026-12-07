// Extra tools, all running in the browser: images → PDF, PDF → images,
// extract text, and "flatten" (turn pages into pictures, which also shrinks most files).
import { PDFDocument } from "./vendor/pdf-lib.esm.min.js";
import { state, loadImg, status, log } from "./core.js";
import { renderToCanvas, imagesOnPage } from "./viewer.js";
import { applyMetadata, buildPdf } from "./build.js";
import { makeZip } from "./zip.js";

const A4 = { w: 595.28, h: 841.89 };  // points

// ---- images → PDF -----------------------------------------------------------
// One image becomes one page, fitted onto A4 with a small margin.
export async function imageToPdfBytes(bytes, type, name) {
  const doc = await PDFDocument.create();
  const img = type === "image/png" ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  const landscape = img.width > img.height;
  const page = doc.addPage(landscape ? [A4.h, A4.w] : [A4.w, A4.h]);
  const margin = 24;
  const scale = Math.min((page.getWidth() - margin * 2) / img.width, (page.getHeight() - margin * 2) / img.height);
  const w = img.width * scale, h = img.height * scale;
  page.drawImage(img, { x: (page.getWidth() - w) / 2, y: (page.getHeight() - h) / 2, width: w, height: h });
  applyMetadata(doc);
  log("image converted to a PDF page", name);
  return doc.save();
}
// Browsers can't embed every image type, so convert anything unusual via a canvas.
export async function normalizeImage(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (file.type === "image/png" || file.type === "image/jpeg") return { bytes, type: file.type };
  const img = await loadImg(URL.createObjectURL(file));
  const c = document.createElement("canvas");
  c.width = img.naturalWidth; c.height = img.naturalHeight;
  c.getContext("2d").drawImage(img, 0, 0);
  const blob = await new Promise((ok) => c.toBlob(ok, "image/png"));
  return { bytes: new Uint8Array(await blob.arrayBuffer()), type: "image/png" };
}

// ---- PDF → images -----------------------------------------------------------
export async function pagesToImages(pages, { dpi = 150, type = "image/jpeg", quality = 0.85 } = {}) {
  const ext = type === "image/png" ? "png" : "jpg";
  const files = [];
  for (const [i, p] of pages.entries()) {
    status(`Rendering page ${i + 1} of ${pages.length}…`);
    const canvas = await renderToCanvas(p, dpi / 72, { index: state.pages.indexOf(p) });
    const blob = await new Promise((ok) => canvas.toBlob(ok, type, quality));
    files.push({ name: `page-${String(i + 1).padStart(3, "0")}.${ext}`, data: new Uint8Array(await blob.arrayBuffer()) });
  }
  return files.length === 1
    ? { blob: new Blob([files[0].data], { type }), name: files[0].name }
    : { blob: makeZip(files), name: "pages.zip" };
}

// ---- flatten / compress -----------------------------------------------------
// Every page is rendered to a JPEG and put back into a PDF. The result is usually
// much smaller and always safe to share, because text, layers, form fields and
// hidden content are gone — but the text is no longer selectable or searchable.
export async function flattenPdf(pages, { dpi = 110, quality = 0.7 } = {}) {
  return buildPdf(pages, { raster: () => ({ dpi, quality }) });
}

// ---- extract the pictures inside a PDF --------------------------------------
export async function extractImages(pages) {
  const files = [];
  let skipped = 0;
  for (const [i, p] of pages.entries()) {
    // A redacted page's pictures are the originals, without the black boxes.
    if (p.redactions?.length) { skipped++; continue; }
    status(`Looking for pictures on page ${i + 1} of ${pages.length}…`);
    const canvases = await imagesOnPage(p);
    for (const [n, canvas] of canvases.entries()) {
      const blob = await new Promise((ok) => canvas.toBlob(ok, "image/png"));
      files.push({ name: `page-${String(i + 1).padStart(3, "0")}-img-${n + 1}.png`, data: new Uint8Array(await blob.arrayBuffer()) });
    }
  }
  log("images extracted", files.length);
  if (!files.length) return { blob: null, skipped };
  return files.length === 1
    ? { blob: new Blob([files[0].data], { type: "image/png" }), name: files[0].name, skipped }
    : { blob: makeZip(files), name: "images.zip", skipped };
}

// ---- extract text -----------------------------------------------------------
// pdf.js hands back text in fragments with their position on the page. Lines are
// rebuilt from those positions (relying on the "end of line" hint alone drops
// line breaks in many real documents), and gaps wide enough to be a space
// between two fragments become a space.
export async function extractText(pages) {
  const parts = [];
  let empty = 0, skipped = 0;
  for (const [i, p] of pages.entries()) {
    if (p.redactions?.length) { skipped++; parts.push(`--- page ${i + 1} --- (redacted: its text is left out)`); continue; }
    const page = await state.sources[p.src].doc.getPage(p.index + 1);
    const content = await page.getTextContent();
    if (!content.items.length) { empty++; parts.push(`--- page ${i + 1} --- (no text: this page is a picture or a scan)`); continue; }
    const lines = [];
    for (const item of content.items) {
      if (!item.str) continue;
      const [, , , , x, y] = item.transform;
      const size = Math.abs(item.transform[3]) || 10;
      const line = lines.find((l) => Math.abs(l.y - y) < size * 0.5);
      if (line) line.parts.push({ x, str: item.str, w: item.width || 0 });
      else lines.push({ y, size, parts: [{ x, str: item.str, w: item.width || 0 }] });
    }
    lines.sort((a, b) => b.y - a.y);              // top of the page first
    const text = lines.map((l) => {
      l.parts.sort((a, b) => a.x - b.x);
      let out = "";
      let end = null;
      for (const part of l.parts) {
        if (end !== null && part.x - end > l.size * 0.25 && !out.endsWith(" ")) out += " ";
        out += part.str;
        end = part.x + part.w;
      }
      return out.trimEnd();
    }).join("\n");
    parts.push(`--- page ${i + 1} ---\n${text}`);
  }
  log("text extracted", { pages: pages.length, withoutText: empty });
  return { blob: new Blob([parts.join("\n\n")], { type: "text/plain" }), empty, skipped };
}
