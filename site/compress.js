// Compress: shrink the pictures inside a PDF until the file fits a target size,
// while pages that are really text stay text.
//
// A page counts as a "picture page" when one image covers most of it (a scan).
// Those get rendered at a lower resolution and re-encoded as JPEG. Text pages are
// copied through untouched, so they stay selectable and searchable.
import { state, status, log, kb } from "./core.js";
import { isPicturePage } from "./viewer.js";
import { buildPdf, redactedSources } from "./build.js";

// Tried in order until the file fits. Stops at the first one that does.
const LADDER = [
  { dpi: 200, quality: 0.82 },
  { dpi: 150, quality: 0.75 },
  { dpi: 120, quality: 0.65 },
  { dpi: 100, quality: 0.55 },
  { dpi: 85,  quality: 0.48 },
  { dpi: 72,  quality: 0.4 },
  { dpi: 60,  quality: 0.32 },
];

async function picturePages(pages) {
  const ids = new Set();
  for (const p of pages) if (await isPicturePage(p)) ids.add(p.id);
  return ids;
}

export async function compressToTarget(pages, targetBytes) {
  const pictures = await picturePages(pages);
  const pictureCount = pictures.size;
  // Compare against the file the user actually has, not against our rebuild.
  const originalSize = [...new Set(pages.map((p) => p.src))].reduce((n, i) => n + state.sources[i].bytes.length, 0);
  const original = await buildPdf(pages);

  if (!pictureCount) {
    return { bytes: original, best: null, pictureCount: 0, original: originalSize,
      reached: targetBytes ? original.length <= targetBytes : true };
  }

  const redacted = redactedSources(pages);
  let best = null;
  for (const step of LADDER) {
    status(`Trying ${step.dpi} dpi…`, { busy: true });
    // Picture pages are re-rendered at this resolution; text pages are copied.
    const bytes = await buildPdf(pages, { raster: (p) => (pictures.has(p.id) || redacted.has(p.src) ? step : null) });
    log("compress step", { ...step, size: bytes.length });
    if (!best || bytes.length < best.bytes.length) best = { bytes, step };
    if (targetBytes && bytes.length <= targetBytes) return finish(best, original, originalSize, pictureCount, true);
  }
  return finish(best, original, originalSize, pictureCount, !targetBytes);
}
// Never hand out an attempt that misses the target and is no smaller than the plain build.
const finish = (best, original, originalSize, pictureCount, reached) =>
  best.bytes.length < original.length
    ? { bytes: best.bytes, best: best.step, pictureCount, original: originalSize, reached }
    : { bytes: original, best: null, pictureCount, original: originalSize, reached };

// "Drop the EXIF inside scans": re-encode every picture page at high quality, whether
// or not that makes the file smaller.
export async function withoutPictureExif(pages) {
  const pictures = await picturePages(pages);
  return buildPdf(pages, { raster: (p) => (pictures.has(p.id) ? { dpi: 200, quality: 0.9 } : null) });
}

export const describe = (r) =>
  r.best
    ? `${kb(r.bytes.length)} (was ${kb(r.original)}), pictures at ${r.best.dpi} dpi`
    : r.pictureCount === 0
      ? `${kb(r.bytes.length)} — this file is text, so there are no pictures to shrink`
      : `${kb(r.bytes.length)} — already as small as it sensibly gets`;
