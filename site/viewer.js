// Everything that draws a PDF page on screen, using pdf.js.
import * as pdfjs from "./vendor/pdfjs/pdf.mjs";
import { state, isDebug, debug, loadImg, turnOf } from "./core.js";
import { rotateRect } from "./geometry.js";

// The pdf.js worker parses every PDF, so everything it runs is checked first. The
// image build (scripts/integrity.py) writes SHA-384 values below:
//  - the worker itself: the page fetches it, compares, and starts the worker from
//    exactly those bytes;
//  - the WebAssembly image decoders (JPEG 2000, JBIG2): the worker doesn't fetch them
//    itself (useWorkerFetch: false); it asks the page, and the page hands over only
//    bytes that match. If one doesn't match, pdf.js would try a JavaScript fallback
//    from wasmUrl; that URL is a blob: address this page's CSP refuses to load
//    scripts from, so the fallback can't run either, and those images stay blank.
// index.html pins this file and every other module through modulepreload integrity.
const WORKER_URL = new URL("./vendor/pdfjs/pdf.worker.mjs", import.meta.url).href;
const WASM_DIR = new URL("./vendor/pdfjs/wasm/", import.meta.url).href;
const WORKER_SHA384 = "%%WORKER_SHA384%%";
const WASM_SHA384 = "%%WASM_SHA384%%";               // becomes { "openjpeg.wasm": "…", … }
const BUILT = !WORKER_SHA384.startsWith("%%");        // false only in an unbuilt development copy
let workerBlobUrl = null;

// Trusted Types: the only script URL this page accepts is that worker.
if (window.trustedTypes?.createPolicy) {
  trustedTypes.createPolicy("default", {
    createScriptURL(u) {
      if (u === workerBlobUrl || new URL(u, location.href).href === WORKER_URL) return u;
      throw new TypeError("Blocked script URL: " + u);
    },
  });
}
pdfjs.GlobalWorkerOptions.workerSrc = WORKER_URL;
export const pdfjsVersion = pdfjs.version;

const mismatch = () => Object.assign(new Error("the PDF engine on the server doesn't match this page. "
  + "Reload; if it persists, don't use the site."), { integrity: true });
async function sha384(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-384", bytes))));
}

let workerReady = null;
function startWorker() {
  if (!BUILT) return Promise.resolve();
  return (async () => {
    const bytes = await (await fetch(WORKER_URL, { cache: "no-cache" })).arrayBuffer();
    if (await sha384(bytes) !== WORKER_SHA384) throw mismatch();
    workerBlobUrl = URL.createObjectURL(new Blob([bytes], { type: "text/javascript" }));
    pdfjs.GlobalWorkerOptions.workerPort = new Worker(workerBlobUrl, { type: "module" });
  })();
}

// What the worker asks the page for: font and CMap data (plain data), and the
// decoders (code, so checked against WASM_SHA384).
const DATA_DIRS = {
  cMapUrl: new URL("./vendor/pdfjs/cmaps/", import.meta.url).href,
  standardFontDataUrl: new URL("./vendor/pdfjs/standard_fonts/", import.meta.url).href,
  wasmUrl: WASM_DIR,
};
class PinnedData {
  async fetch({ kind, filename }) {
    if (!DATA_DIRS[kind] || !/^[\w.-]+$/.test(filename)) throw new Error(`pdf.js asked for ${kind} ${filename}`);
    const bytes = new Uint8Array(await (await fetch(DATA_DIRS[kind] + filename)).arrayBuffer());
    if (kind === "wasmUrl" && BUILT && WASM_SHA384[filename] !== await sha384(bytes)) throw mismatch();
    return bytes;
  }
}

export const PDFJS_OPTS = {
  verbosity: isDebug ? pdfjs.VerbosityLevel.INFOS : pdfjs.VerbosityLevel.WARNINGS,
  isEvalSupported: false,   // never run code found inside a PDF
  enableXfa: false,
  useWorkerFetch: false,
  BinaryDataFactory: PinnedData,
  cMapUrl: DATA_DIRS.cMapUrl,
  cMapPacked: true,
  standardFontDataUrl: DATA_DIRS.standardFontDataUrl,
  // Only the (refused) JavaScript fallback would use this address; see above.
  wasmUrl: BUILT ? "blob:herugo-no-script-fallback/" : WASM_DIR,
};
export async function openPdf(bytes, password) {
  await (workerReady ??= startWorker());
  // The copy matters: pdf.js moves the buffer into its worker and we keep ours.
  return pdfjs.getDocument({ ...PDFJS_OPTS, data: bytes.slice(), password });
}

// Render one page into a fresh canvas at `scale` (1 = 72 dpi).
export async function renderToCanvas(p, scale, { overlays = true, index = 0 } = {}) {
  const page = await state.sources[p.src].doc.getPage(p.index + 1);
  const turn = turnOf(p);
  const vp = page.getViewport({ scale, rotation: turn });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(vp.width));
  canvas.height = Math.max(1, Math.floor(vp.height));
  await page.render({ canvas, viewport: vp }).promise;
  if (overlays) await drawOverlays(canvas.getContext("2d"), canvas.width, canvas.height, p, turn, index);
  return canvas;
}

// Draw a page into an on-screen canvas.
//   sizing = { mode:"fit", w, h } | { mode:"width", w } | { mode:"scale", scale }
// "scale" is the honest one: 1 means 100%, i.e. the page at its real size (72 dpi).
// pdf.js cannot render twice into one canvas at once, so cancel any older job.
const jobs = new WeakMap();
export async function drawPage(canvas, p, sizing, { overlays = true } = {}) {
  if (!canvas) return null;
  jobs.get(canvas)?.cancel();
  const page = await state.sources[p.src].doc.getPage(p.index + 1);
  const turn = turnOf(p);
  const base = page.getViewport({ scale: 1, rotation: turn });
  const scale = sizing.mode === "scale" ? sizing.scale
    : sizing.mode === "width" ? sizing.w / base.width
    : Math.min(sizing.w / base.width, sizing.h / base.height);
  const dpr = window.devicePixelRatio || 1;
  const vp = page.getViewport({ scale: scale * dpr, rotation: turn });
  const tmp = document.createElement("canvas");
  tmp.width = Math.max(1, Math.round(vp.width));
  tmp.height = Math.max(1, Math.round(vp.height));
  const job = page.render({ canvas: tmp, viewport: vp });
  jobs.set(canvas, job);
  try { await job.promise; } catch { return null; }   // a newer render took over
  if (overlays) await drawOverlays(tmp.getContext("2d"), tmp.width, tmp.height, p, turn, state.pages.indexOf(p));
  canvas.width = tmp.width;
  canvas.height = tmp.height;
  canvas.style.width = `${Math.round(base.width * scale)}px`;
  canvas.style.height = `${Math.round(base.height * scale)}px`;
  canvas.getContext("2d").drawImage(tmp, 0, 0);
  return { scale, cssWidth: base.width * scale, cssHeight: base.height * scale };
}
// The scale at which a page would fit a box — needed so zoom can start from "fit".
export async function fitScale(p, w, h) {
  const page = await state.sources[p.src].doc.getPage(p.index + 1);
  const base = page.getViewport({ scale: 1, rotation: turnOf(p) });
  return Math.min(w / base.width, h / base.height);
}

// Signatures, watermark and page numbers — drawn exactly as the export will place them.
async function drawOverlays(ctx, W, H, p, turn, index) {
  for (const s of p.sigs) {
    const sig = state.signatures.find((x) => x.id === s.sigId);
    if (!sig) continue;
    const img = await loadImg(sig.url);
    const d = rotateRect(s.r, turn);
    const spin = (((turn - s.angle) % 360) + 360) % 360;
    const w = d.w * W, h = d.h * H;
    const [iw, ih] = spin % 180 ? [h, w] : [w, h];
    ctx.save();
    ctx.translate(d.x * W + w / 2, d.y * H + h / 2);
    ctx.rotate((spin * Math.PI) / 180);
    ctx.drawImage(img, -iw / 2, -ih / 2, iw, ih);
    ctx.restore();
  }
  for (const box of p.redactions ?? []) {   // solid black, drawn over everything
    const d = rotateRect(box.r, turn);
    ctx.fillStyle = "#000";
    ctx.fillRect(d.x * W, d.y * H, d.w * W, d.h * H);
  }
  const wm = state.watermark;
  if (wm.text && (wm.allPages || p.selected)) {
    ctx.save();
    ctx.font = `bold ${Math.min(W, H) / 9}px Helvetica, Arial, sans-serif`;
    ctx.fillStyle = "rgba(153, 26, 26, 0.22)";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.translate(W / 2, H / 2);
    ctx.rotate(-Math.PI / 4);   // canvas y points down, so negative turns anti-clockwise
    ctx.fillText(wm.text, 0, 0);
    ctx.restore();
  }
  const nm = state.numbering;
  if (nm.on) {
    const size = Math.min(W, H) / 40;
    const text = numberText(nm, index);
    ctx.save();
    ctx.font = `${size}px Helvetica, Arial, sans-serif`;
    ctx.fillStyle = "rgba(0,0,0,0.75)";
    ctx.textBaseline = "middle";
    const m = ctx.measureText(text);
    const pad = size * 1.6;
    const x = nm.position.endsWith("right") ? W - pad - m.width : nm.position.endsWith("left") ? pad : (W - m.width) / 2;
    const y = nm.position.startsWith("top") ? pad : H - pad;
    ctx.fillText(text, x, y);
    ctx.restore();
  }
}
// Is this page really a picture (a scan) rather than text? Used by Compress to
// decide what may be re-encoded and what must be left alone.
export async function isPicturePage(p) {
  const page = await state.sources[p.src].doc.getPage(p.index + 1);
  const [content, ops] = await Promise.all([page.getTextContent(), page.getOperatorList()]);
  const chars = content.items.reduce((n, i) => n + (i.str?.length || 0), 0);
  const images = ops.fnArray.filter((fn) => fn === pdfjs.OPS.paintImageXObject || fn === pdfjs.OPS.paintInlineImageXObject).length;
  return images > 0 && chars < 200;
}

// ---- pictures embedded in a page (the "extract images" tool) ----------------
// pdf.js hands over decoded images while it draws, so the page is rendered small
// first and the drawing instructions are then scanned for image operations.
export async function imagesOnPage(p) {
  const page = await state.sources[p.src].doc.getPage(p.index + 1);
  const warm = document.createElement("canvas");
  const vp = page.getViewport({ scale: 0.4 });
  warm.width = Math.max(1, Math.floor(vp.width));
  warm.height = Math.max(1, Math.floor(vp.height));
  try { await page.render({ canvas: warm, viewport: vp }).promise; } catch {}
  const ops = await page.getOperatorList();
  const found = [], seen = new Set();
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const inline = fn === pdfjs.OPS.paintInlineImageXObject;
    if (fn !== pdfjs.OPS.paintImageXObject && !inline) continue;
    const arg = ops.argsArray[i][0];
    try {
      let obj = arg;
      if (!inline) {
        if (seen.has(arg)) continue;
        seen.add(arg);
        // pdf.js hands the decoded image to a callback once its worker has it.
        obj = await Promise.race([
          new Promise((res) => page.objs.get(arg, res)),
          new Promise((res) => setTimeout(() => res(null), 8000)),
        ]);
      }
      const canvas = imageToCanvas(obj);
      if (canvas) found.push(canvas);
    } catch (e) { debug("image skipped", e?.message); }
  }
  return found;
}
function imageToCanvas(obj) {
  if (!obj?.width || !obj?.height) return null;
  const c = document.createElement("canvas");
  c.width = obj.width; c.height = obj.height;
  const ctx = c.getContext("2d");
  if (obj.bitmap) { ctx.drawImage(obj.bitmap, 0, 0); return c; }
  if (!obj.data) return null;
  const out = ctx.createImageData(obj.width, obj.height);
  const src = obj.data, dst = out.data;
  if (src.length === obj.width * obj.height * 4) dst.set(src);              // RGBA
  else if (src.length === obj.width * obj.height * 3) {                     // RGB
    for (let i = 0, j = 0; i < src.length; i += 3, j += 4) {
      dst[j] = src[i]; dst[j + 1] = src[i + 1]; dst[j + 2] = src[i + 2]; dst[j + 3] = 255;
    }
  } else if (src.length === obj.width * obj.height) {                       // grey
    for (let i = 0, j = 0; i < src.length; i++, j += 4) {
      dst[j] = dst[j + 1] = dst[j + 2] = src[i]; dst[j + 3] = 255;
    }
  } else return null;
  ctx.putImageData(out, 0, 0);
  return c;
}

export function numberText(nm, index) {
  const n = nm.start + index;
  if (nm.format === "n_of_total") return `${n} / ${nm.start + state.pages.length - 1}`;
  if (nm.format === "page_n") return `Page ${n}`;
  return String(n);
}
