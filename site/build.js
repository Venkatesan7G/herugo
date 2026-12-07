// Builds the finished PDF with pdf-lib. Everything the preview showed is applied
// here in the same order, so what you see is what you download.
import { PDFDocument, PDFDict, PDFName, PDFNull, StandardFonts, degrees, rgb } from "./vendor/pdf-lib.esm.min.js";
import { state } from "./core.js";
import { loadPdf, stripDocumentMetadata } from "./metadata.js";
import { imagePlacement } from "./geometry.js";
import { numberText, renderToCanvas } from "./viewer.js";

// Files that have a redaction anywhere. All their pages become pictures: pages of one
// file share pictures, fonts and form data internally, so copying any of them as it
// is could carry covered content into the new file.
export const redactedSources = (pages) =>
  new Set([...state.pages, ...pages].filter((p) => p.redactions?.length).map((p) => p.src));

// copyPages follows every reference a page holds, so a link, a comment or a form
// field on a kept page would drag a left-out page's content into the new file.
// Cut those paths before copying.
function dropOtherPages(doc, keep) {
  const all = doc.getPages();
  if (keep.size === all.length) return;
  all.forEach((page, i) => { if (!keep.has(i)) doc.context.assign(page.ref, PDFNull); });
  for (const i of keep) {
    const node = all[i].node;
    node.delete(PDFName.of("B"));                    // article threads run across pages
    node.delete(PDFName.of("PieceInfo"));            // an editing program's private copy
    const annots = node.Annots();
    for (let n = 0; n < (annots?.size() ?? 0); n++) {
      const note = doc.context.lookup(annots.get(n));
      if (!(note instanceof PDFDict)) continue;
      note.delete(PDFName.of("IRT"));                // "in reply to" a comment elsewhere
      // A form field's parent lists its widgets and values on every page.
      if (String(note.get(PDFName.of("Subtype"))) === "/Widget") note.delete(PDFName.of("Parent"));
    }
  }
}

// The one way a finished PDF is made. Download, Share, Convert, Compress and Flatten
// all come through here, so overlays, metadata and the password always apply.
//   raster(page) → { dpi, quality } turns that page into a picture; null leaves it.
export async function buildPdf(pages, { raster = () => null } = {}) {
  const out = await PDFDocument.create();
  const sigImages = new Map();  // signature id → embedded image
  const font = await out.embedFont(StandardFonts.Helvetica);
  const bold = await out.embedFont(StandardFonts.HelveticaBold);

  const redacted = redactedSources(pages);
  const pictures = new Map();   // page id → how to draw it
  for (const p of pages) {
    const how = raster(p) ?? (redacted.has(p.src) ? { dpi: state.redactDpi, quality: 0.85 } : null);
    if (how) pictures.set(p.id, how);
  }

  // Copy every page of one file in a SINGLE copyPages call. Copying page by page
  // duplicates anything the pages share — a scan's logo, or one image used on
  // three pages — and triples the file size.
  const copies = new Map();     // page id → copied pdf-lib page
  for (const [srcIndex, src] of state.sources.entries()) {
    const mine = pages.filter((p) => p.src === srcIndex && !pictures.has(p.id));
    if (!mine.length) continue;
    const doc = await loadPdf(src);
    dropOtherPages(doc, new Set(mine.map((p) => p.index)));
    const copied = await out.copyPages(doc, mine.map((p) => p.index));
    mine.forEach((p, i) => copies.set(p.id, copied[i]));
  }

  for (const [i, p] of pages.entries()) {
    // A picture page has its signatures, stamps and black boxes burned in.
    if (pictures.has(p.id)) { await addPicturePage(out, p, i, pictures.get(p.id)); continue; }
    const pg = copies.get(p.id);
    const box = pg.getCropBox();

    for (const s of p.sigs) {
      const sig = state.signatures.find((x) => x.id === s.sigId);
      if (!sig) continue;
      if (!sigImages.has(sig.id)) sigImages.set(sig.id, await out.embedPng(sig.url));
      pg.drawImage(sigImages.get(sig.id), { ...imagePlacement(s.r, s.angle, box), rotate: degrees(s.angle) });
    }

    const turn = (p.own + p.rotation) % 360;
    const wm = state.watermark;
    if (wm.text && (wm.allPages || p.selected)) drawWatermark(pg, wm.text, bold, box, turn);
    if (state.numbering.on) drawPageNumber(pg, font, box, turn, i);

    pg.setRotation(degrees(turn));
    out.addPage(pg);
  }
  applyMetadata(out);
  if (state.protect.password) {
    out.encrypt({
      userPassword: state.protect.password,
      ownerPassword: state.protect.ownerPassword || state.protect.password,
      permissions: {
        printing: state.protect.allowPrinting ? "highResolution" : undefined,
        copying: state.protect.allowCopying,
        modifying: false, annotating: false, fillingForms: false,
        contentAccessibility: true, documentAssembly: false,
      },
    });
  }
  return out.save();
}

// One page, rendered at the chosen resolution and put back as a JPEG picture.
async function addPicturePage(out, p, index, { dpi, quality }) {
  const canvas = await renderToCanvas(p, dpi / 72, { index });
  const blob = await new Promise((ok) => canvas.toBlob(ok, "image/jpeg", quality));
  if (!blob) throw new Error("A page is too large to draw at this resolution. Choose a lower dpi.");
  const img = await out.embedJpg(new Uint8Array(await blob.arrayBuffer()));
  const size = { w: (canvas.width * 72) / dpi, h: (canvas.height * 72) / dpi };
  const pg = out.addPage([size.w, size.h]);
  pg.drawImage(img, { x: 0, y: 0, width: size.w, height: size.h });
}

// A diagonal stamp across the middle. 45° plus the page's own turn keeps it
// diagonal in the reader, whichever way the page is rotated.
function drawWatermark(pg, text, font, box, turn) {
  try { font.encodeText(text); }
  catch { throw new Error("The watermark can only use Latin letters, digits and common signs."); }
  const size = Math.min(box.width, box.height) / 9;
  const tw = font.widthOfTextAtSize(text, size);
  const a = ((45 + turn) * Math.PI) / 180;
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  pg.drawText(text, {
    x: cx - (tw / 2) * Math.cos(a) + (size / 3) * Math.sin(a),
    y: cy - (tw / 2) * Math.sin(a) - (size / 3) * Math.cos(a),
    size, font, color: rgb(0.6, 0.1, 0.1), opacity: 0.22, rotate: degrees(45 + turn),
  });
}

// Page numbers sit where the reader sees them, so the corner is computed in the
// turned view and mapped back to the raw page.
function drawPageNumber(pg, font, box, turn, index) {
  const nm = state.numbering;
  const view = turn % 180 ? { w: box.height, h: box.width } : { w: box.width, h: box.height };
  const size = Math.min(view.w, view.h) / 40;
  const text = numberText(nm, index);
  const tw = font.widthOfTextAtSize(text, size);
  const pad = size * 1.6;
  // position in the turned view, as fractions (top-left origin)
  const fx = nm.position.endsWith("right") ? (view.w - pad - tw) / view.w
    : nm.position.endsWith("left") ? pad / view.w : (view.w - tw) / 2 / view.w;
  const fy = nm.position.startsWith("top") ? (pad - size / 2) / view.h : (view.h - pad - size / 2) / view.h;
  const r = { x: fx, y: fy, w: tw / view.w, h: size / view.h };
  const raw = imagePlacement(rawRect(r, turn), turn, box);
  pg.drawText(text, { x: raw.x, y: raw.y, size, font, color: rgb(0, 0, 0), opacity: 0.75, rotate: degrees(turn) });
}
// same mapping as geometry.unrotateRect, kept local to avoid an extra import cycle
function rawRect(r, turn) {
  switch (turn) {
    case 90:  return { x: r.y, y: 1 - r.x - r.w, w: r.h, h: r.w };
    case 180: return { x: 1 - r.x - r.w, y: 1 - r.y - r.h, w: r.w, h: r.h };
    case 270: return { x: 1 - r.y - r.h, y: r.x, w: r.h, h: r.w };
    default:  return { ...r };
  }
}

// Metadata is only touched when the user asked for it under the Metadata tool.
export function applyMetadata(doc) {
  if (state.stripMetadata) stripDocumentMetadata(doc);
}
export { PDFDocument, degrees };
