// Signatures: draw or upload up to three, pick one, paste it on a page.
import { drawPad } from "./draw.js";
import { state, $, el, cur, loadImg, log, status, changed, nextId, MAX_SIGNATURES, turnOf } from "./core.js";
import { rotateRect, unrotateRect } from "./geometry.js";

const pad = drawPad($("sigCanvas"), { color: "#0b2a6f" });
export const clearPad = () => pad.clear();

export function openDrawDialog() {
  if (state.signatures.length >= MAX_SIGNATURES) return status(`You can keep ${MAX_SIGNATURES} signatures. Delete one first.`);
  pad.clear();
  $("sigDialog").showModal();
}
$("sigClear").onclick = () => pad.clear();
$("sigCancel").onclick = () => $("sigDialog").close();
$("sigOk").onclick = async () => {
  if (pad.isEmpty()) return;
  await addSignature(trimTransparent($("sigCanvas")));
  $("sigDialog").close();
};

// A photographed signature is usually dark ink on white paper: make the paper
// transparent so it can sit on top of the page.
export async function addFromImage(file, { removeBackground = true, threshold = 210 } = {}) {
  if (state.signatures.length >= MAX_SIGNATURES) return status(`You can keep ${MAX_SIGNATURES} signatures. Delete one first.`);
  const img = await loadImg(URL.createObjectURL(file));
  const c = el("canvas", { width: img.naturalWidth, height: img.naturalHeight });
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  if (removeBackground) {
    const data = ctx.getImageData(0, 0, c.width, c.height);
    const d = data.data;
    for (let i = 0; i < d.length; i += 4) {
      const light = (d[i] + d[i + 1] + d[i + 2]) / 3;
      if (light > threshold) d[i + 3] = 0;                        // paper → transparent
      else if (light > threshold - 45) d[i + 3] = Math.round(d[i + 3] * (threshold - light) / 45); // soft edge
    }
    ctx.putImageData(data, 0, 0);
  }
  await addSignature(trimTransparent(c));
  log("signature uploaded");
}

async function addSignature(url) {
  const img = await loadImg(url);
  const sig = { id: nextId(), url, w: img.width, h: img.height };
  state.signatures.push(sig);
  state.activeSig = sig.id;         // newly added is selected, ready to paste
  log("signature added", { total: state.signatures.length });
  changed("signatures");
  if (cur()) startPlacing();
}
export function removeSignature(id) {
  state.signatures = state.signatures.filter((s) => s.id !== id);
  for (const p of state.pages) p.sigs = p.sigs.filter((s) => s.sigId !== id);  // also off the pages
  if (state.activeSig === id) state.activeSig = null;
  cancelPlacing();
  changed("signatures");
}
export function toggleSignature(id) {
  state.activeSig = state.activeSig === id ? null : id;
  if (!state.activeSig) cancelPlacing();
  changed("signatures");
}
// Remove empty margins so the box matches the ink.
function trimTransparent(c) {
  const { data, width, height } = c.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, c.width, c.height);
  let x0 = width, y0 = height, x1 = 0, y1 = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (data[(y * width + x) * 4 + 3] > 8) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  }
  if (x1 < x0) { x0 = 0; y0 = 0; x1 = width - 1; y1 = height - 1; }
  const out = el("canvas", { width: x1 - x0 + 1, height: y1 - y0 + 1 });
  out.getContext("2d").drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return out.toDataURL("image/png");
}

// ---- placing on the page ----------------------------------------------------
const box = $("sigBox");
export let placing = false;
export function startPlacing(at) {   // at = {x, y} centre in CSS pixels
  const sig = state.signatures.find((s) => s.id === state.activeSig);
  if (!sig || !cur()) return;
  const cv = $("preview");
  const W = cv.clientWidth, H = cv.clientHeight;
  const w = W * 0.3, h = w * (sig.h / sig.w);
  const cx = at ? at.x : W - w / 2 - W * 0.08, cy = at ? at.y : H - h / 2 - H * 0.08;
  Object.assign(box.style, {
    left: `${Math.max(0, Math.min(cx - w / 2, W - w))}px`,
    top: `${Math.max(0, Math.min(cy - h / 2, H - h))}px`,
    width: `${w}px`, height: `${h}px`,
  });
  $("sigImg").src = sig.url;
  box.hidden = false;
  placing = true;
  changed("placing");
  status("Drag it into place, resize from the corner, then “Place signature”. Esc cancels.");
}
export function cancelPlacing() {
  placing = false;
  box.hidden = true;
  changed("placing");
}
export function applyPlacing() {
  const p = cur(), cv = $("preview");
  const W = cv.clientWidth, H = cv.clientHeight;
  const s = { x: box.offsetLeft / W, y: box.offsetTop / H, w: box.offsetWidth / W, h: box.offsetHeight / H };
  const turn = turnOf(p);
  p.sigs.push({ id: nextId(), sigId: state.activeSig, r: unrotateRect(s, turn), angle: turn });
  cancelPlacing();
  state.activeSig = null;   // one deliberate click per signature: no accidental extras
  log("signature applied", { page: state.pages.indexOf(p) + 1 });
  changed("page", { page: p });
  status("Signature placed. Pick it again to use it on another page.");
}
// Which placed signature is under this point? (used to select and delete one)
export function hitTest(p, x, y, W, H) {
  const turn = turnOf(p);
  for (let i = p.sigs.length - 1; i >= 0; i--) {
    const d = rotateRect(p.sigs[i].r, turn);
    if (x >= d.x * W && x <= (d.x + d.w) * W && y >= d.y * H && y <= (d.y + d.h) * H) return p.sigs[i];
  }
  return null;
}

// Drag and resize with pointer events (mouse, pen and touch).
box.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  box.setPointerCapture(e.pointerId);
  const resize = e.target.id === "sigHandle";
  const start = { x: e.clientX, y: e.clientY, l: box.offsetLeft, t: box.offsetTop, w: box.offsetWidth };
  const aspect = box.offsetHeight / box.offsetWidth;
  const cv = $("preview");
  const move = (ev) => {
    const dx = ev.clientX - start.x, dy = ev.clientY - start.y;
    const W = cv.clientWidth, H = cv.clientHeight;
    if (resize) {
      const w = Math.max(30, Math.min(start.w + dx, W - start.l, (H - start.t) / aspect));
      box.style.width = `${w}px`;
      box.style.height = `${w * aspect}px`;
    } else {
      box.style.left = `${Math.max(0, Math.min(start.l + dx, W - box.offsetWidth))}px`;
      box.style.top = `${Math.max(0, Math.min(start.t + dy, H - box.offsetHeight))}px`;
    }
  };
  const up = () => { box.removeEventListener("pointermove", move); box.removeEventListener("pointerup", up); };
  box.addEventListener("pointermove", move);
  box.addEventListener("pointerup", up);
});
