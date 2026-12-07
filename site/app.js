// Wiring: connects the interface to the modules. See CONVENTIONS.md for the layout.
//   core.js   state + helpers      viewer.js    drawing with pdf.js
//   build.js  making the PDF       tools.js     images, flatten, text
//   compress.js  size targets      metadata.js  what the file reveals
//   inspect.js   what is inside    signature.js signatures
//   crypto.js    encryption format transfer.js  encrypted upload, links, conversion
// Editing never sends anything. Share and Convert send ciphertext only (transfer.js).
import { reorderable } from "./reorder.js";
import {
  BRAND, TASKS, INFO, state, $, el, icon, cur, pageById, selectedPages, workingPages,
  status, clearStatus, log, bus, download, kb, nextId, turnOf, safePdfName, MAX_BYTES, MAX_SIGNATURES,
} from "./core.js";
import { openPdf, drawPage, fitScale, pdfjsVersion } from "./viewer.js";
import { unrotateRect } from "./geometry.js";
import { buildPdf } from "./build.js";
import { imageToPdfBytes, normalizeImage, pagesToImages, flattenPdf, extractText, extractImages } from "./tools.js";
import { compressToTarget, withoutPictureExif, describe } from "./compress.js";
import { readMetadata } from "./metadata.js";
import { inspectFile } from "./inspect.js";
import * as sig from "./signature.js";
import {
  createShare, shareLink, parseShareHash, shareInfo, unlockShare, openShare,
  deleteShare, reportShare, processOnServer, setVisitor, manageInfo, manageLink, parseManageHash,
} from "./transfer.js";

log("started", { pdfjs: pdfjsVersion });
document.title = `${BRAND} — edit, convert and share documents privately`;
$("brandName").textContent = BRAND;
$("footBrand").textContent = BRAND;

// ---------- account (not built yet: says so) ----------
$("accountBtn").onclick = () => $("accountDialog").showModal();
$("accountOk").onclick = () => $("accountDialog").close();

// ---------- theme ----------
const savedTheme = safeGet("theme") || "system";
document.documentElement.dataset.theme = savedTheme;
$("theme").value = savedTheme;
$("theme").onchange = (e) => {
  document.documentElement.dataset.theme = e.target.value;
  safeSet("theme", e.target.value);
};
function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function safeSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

// ---------- home page ----------
// Two groups, because where the work happens is the thing people want to know.
const GROUPS = [
  { where: "device", title: "On your device", text: "Nothing is uploaded. Close the tab and it's gone." },
  { where: "server", title: "With our server, end-to-end encrypted", text: "Only encrypted data is sent. The key stays with you." },
];
for (const g of GROUPS) {
  const grid = el("div", { class: "tileGrid" });
  for (const t of TASKS.filter((x) => x.where === g.where)) {
    grid.append(el("button", {
      class: "tile", type: "button", data: { where: t.where },
      on: { click: () => { pendingTask = t.id; $("file").click(); } },
    }, el("span", { class: "tileIcon" }, icon(t.icon, 20)), el("b", { textContent: t.label }), el("span", { class: "tileText", textContent: t.blurb })));
  }
  $("tiles").append(el("section", { class: "toolGroup", data: { where: g.where } },
    el("div", { class: "groupHead" }, el("h2", { textContent: g.title }), el("p", { textContent: g.text })), grid));
}
let pendingTask = null;           // tool chosen on the home page, opened once a file is in
function showView(view) {
  state.view = view;
  document.body.dataset.view = view;
  $("home").hidden = view !== "home";
  $("receive").hidden = view !== "receive";
  $("manage").hidden = view !== "manage";
  $("editor").hidden = view !== "editor";
  $("fileBar").hidden = view !== "editor";
  $("download").hidden = view !== "editor";
}
$("goHome").onclick = () => {
  if (state.view === "receive" || state.view === "manage") history.replaceState(null, "", location.pathname);
  showView(state.pages.length ? "editor" : "home");
};

// ---------- tool rail ----------
for (const [i, t] of TASKS.entries()) {
  if (i && t.where !== TASKS[i - 1].where) $("rail").append(el("span", { class: "railSep", ariaHidden: "true" }));
  $("rail").append(el("button", {
    class: "railBtn", type: "button", id: `rail-${t.id}`, title: t.blurb, data: { where: t.where },
    on: { click: () => openTool(t.id) },
  }, icon(t.icon, 20), el("span", { textContent: t.label })));
}
// On tablets and phones the options live in a bottom sheet over the page.
const narrow = matchMedia("(max-width: 1099px)");
function openTool(id) {
  const again = state.task === id && document.body.classList.contains("sheet-open");
  setTask(id);
  document.body.classList.toggle("sheet-open", !again);
}
$("panelClose").onclick = () => document.body.classList.remove("sheet-open");
narrow.addEventListener("change", () => document.body.classList.remove("sheet-open"));
function setTask(id) {
  state.task = id;
  for (const t of TASKS) {
    $(`rail-${t.id}`).classList.toggle("on", t.id === id);
    document.querySelector(`.task[data-task="${t.id}"]`).hidden = t.id !== id;
  }
  if (id !== "redact" && redacting) toggleRedact(false);
  if (id === "clean" && !$("metaList").children.length) showMetadata().catch(() => {});
  if (id === "share") renderSaved();
}
for (const b of document.querySelectorAll(".info")) {
  b.onclick = () => {
    const key = b.dataset.info;
    $("infoTitle").textContent = TASKS.find((t) => t.id === key)?.label ?? "About this tool";
    $("infoText").textContent = INFO[key];
    $("infoDialog").showModal();
  };
}
$("infoOk").onclick = () => $("infoDialog").close();
$("toastX").onclick = () => clearStatus();

// ---------- opening files ----------
async function addFiles(fileList) {
  const files = [...fileList];
  if (!state.pages.length) await resetWorkspace();
  for (const f of files) {
    if (f.size > MAX_BYTES) { status(`${f.name}: larger than 100 MB, skipped`); continue; }
    try {
      let bytes = new Uint8Array(await f.arrayBuffer());
      let name = f.name;
      if (OFFICE.test(f.name)) {
        if (!(await askUpload(f.name))) { status(`${f.name}: not uploaded`); continue; }
        const out = await convertOnServer(bytes, f.name, "to-pdf");
        bytes = out.bytes;
        name = out.meta.name;
      } else if (f.type.startsWith("image/")) {
        const norm = await normalizeImage(f);
        bytes = await imageToPdfBytes(norm.bytes, norm.type, f.name);
      } else if (!looksLikePdf(bytes)) { status(`${f.name}: not a PDF or image, skipped`); continue; }
      const opened = await openMaybeProtected(bytes, name);
      if (!opened) { status(`${f.name}: skipped`); continue; }
      const { task, doc, password } = opened;
      const src = state.sources.push({ name, bytes, task, doc, password }) - 1;
      for (let i = 0; i < doc.numPages; i++) {
        const own = (await doc.getPage(i + 1)).rotate;
        state.pages.push({ id: nextId(), src, index: i, own, rotation: 0, selected: false, sigs: [], redactions: [] });
      }
      state.current ??= state.pages[0]?.id ?? null;
      status(`${f.name} — ${doc.numPages} page${doc.numPages > 1 ? "s" : ""}`);
      log("loaded", { pages: doc.numPages, size: kb(f.size) });
    } catch (e) {
      console.warn("[Herugo] open failed", e?.name ?? e);
      status(`${f.name}: ${e.fromServer || e.integrity ? e.message : "could not be opened (damaged or an unsupported format)"}`);
    }
  }
  if (!state.pages.length) return;
  showView("editor");
  setTask(pendingTask ?? state.task);
  pendingTask = null;
  $("fileName").textContent = state.sources.map((s) => s.name).join(", ");
  refreshAll();
  protectChanged();
  runInspection();                       // fills the badges in the top bar
}
const OFFICE = /\.(docx?|odt|rtf|xlsx?|ods|pptx?|odp)$/i;
const looksLikePdf = (b) => new TextDecoder("latin1").decode(b.subarray(0, 1024)).includes("%PDF-");

// Protected files: ask for the password, up to three tries. It stays in this tab.
async function openMaybeProtected(bytes, name) {
  let password;
  for (let tries = 0; ; tries++) {
    const task = await openPdf(bytes, password);
    try { return { task, doc: await task.promise, password }; }
    catch (e) {
      await task.destroy().catch(() => {});
      if (e?.name !== "PasswordException") throw e;
      if (tries === 3) break;
      password = await askPassword(name, tries > 0);
      if (password == null) return null;
    }
  }
  status(`${name}: wrong password three times, skipped`);
  return null;
}
// Both dialogs answer when they close, however they close (button, Enter or Escape).
function askPassword(name, retry) {
  const dlg = $("pwDialog"), input = $("pwInput");
  $("pwTitle").textContent = `“${name}” is password protected`;
  $("pwMsg").textContent = retry ? "That password did not work. Try again." : "The password is used here in your browser only.";
  input.value = "";
  return new Promise((resolve) => {
    let answer = null;
    const submit = () => { answer = input.value; dlg.close(); };
    $("pwOk").onclick = submit;
    $("pwCancel").onclick = () => dlg.close();
    input.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); submit(); } };
    dlg.addEventListener("close", () => { input.value = ""; resolve(answer); }, { once: true });
    dlg.showModal();
    input.focus();
  });
}
// Office files can only be converted on the server, so nothing is sent without a yes.
function askUpload(name) {
  const dlg = $("uploadDialog");
  $("uploadTitle").textContent = `Convert “${name}” on our server?`;
  return new Promise((resolve) => {
    let answer = false;
    $("uploadOk").onclick = () => { answer = true; dlg.close(); };
    $("uploadCancel").onclick = () => dlg.close();
    dlg.addEventListener("close", () => resolve(answer), { once: true });
    dlg.showModal();
  });
}

async function resetWorkspace() {
  for (const src of state.sources) {
    src.bytes.fill(0);
    try { await src.task.destroy(); } catch {}
  }
  Object.assign(state, {
    sources: [], pages: [], current: null, signatures: [], activeSig: null,
    watermark: { text: "", allPages: true },
    numbering: { on: false, position: "bottom-center", start: 1, format: "n" },
    protect: { password: "", ownerPassword: "", allowPrinting: true, allowCopying: false },
    stripMetadata: false, report: null, zoom: "fit",
  });
  for (const li of thumbEls.values()) li.remove();
  thumbEls.clear();
  $("wmText").value = ""; $("numOn").checked = false;
  $("pwUser").value = ""; $("pwOwner").value = "";
  $("stripMeta").checked = false; $("stripExif").checked = false;
  $("metaList").replaceChildren(); $("findings").replaceChildren(); $("badges").replaceChildren();
  $("compressOut").textContent = "Shrinks the pictures inside the file. Text stays text.";
  $("zoom").value = "fit";
  toggleRedact(false);
  sig.cancelPlacing(); sig.clearPad();
}

// ---------- thumbnails ----------
const THUMB_W = 132;
const thumbEls = new Map();
function thumbFor(p) {
  if (thumbEls.has(p.id)) return thumbEls.get(p.id);
  const canvas = el("canvas");
  const tick = el("input", {
    type: "checkbox", title: "Use this page only",
    on: { click: (e) => e.stopPropagation(), change: (e) => { p.selected = e.target.checked; onSelectionChange(); } },
  });
  const li = el("li", { class: "thumb", on: { click: () => setCurrent(p.id) } },
    tick, canvas, el("div", { class: "label" }, el("span"), el("span")));
  li.dataset.id = p.id;
  thumbEls.set(p.id, li);
  redrawThumb(p);
  return li;
}
const redrawThumb = (p) => drawPage(thumbEls.get(p.id)?.querySelector("canvas"), p, { mode: "width", w: THUMB_W }).catch(() => {});
function renderThumbs() {
  const list = $("thumbList");
  for (const [id, li] of thumbEls) if (!pageById(id)) { li.remove(); thumbEls.delete(id); }
  state.pages.forEach((p, i) => {
    const li = thumbFor(p);
    list.append(li);
    li.classList.toggle("current", p.id === state.current);
    li.querySelector("input").checked = p.selected;
    const [num, name] = li.querySelectorAll(".label span");
    num.textContent = `${i + 1}`;
    name.textContent = `${p.sigs.length ? "✎ " : ""}${p.redactions.length ? "■ " : ""}${state.sources[p.src].name}`;
  });
}
reorderable($("thumbList"), {
  ignore: "input",
  onMove(from, to) {
    const [p] = state.pages.splice(from, 1);
    state.pages.splice(to, 0, p);
    log("reordered", { from: from + 1, to: to + 1 });
    renderThumbs(); updatePanel(); renderPreview();
  },
});

// ---------- preview and zoom ----------
function setCurrent(id) {
  if (id == null || id === state.current) return;
  sig.cancelPlacing();
  selectedSig = null;
  state.current = id;
  refreshAll();
  thumbEls.get(id)?.scrollIntoView({ block: "nearest" });
}
function step(d) {
  const next = state.pages[state.pages.indexOf(cur()) + d];
  if (next) { setCurrent(next.id); $("scroller").scrollTop = d > 0 ? 0 : $("scroller").scrollHeight; }
}
function sizingFor() {
  const box = $("scroller"), padX = 48, padY = 88;
  const w = Math.max(160, box.clientWidth - padX), h = Math.max(160, box.clientHeight - padY);
  if (state.zoom === "fit") return { mode: "fit", w, h };
  if (state.zoom === "width") return { mode: "width", w };
  return { mode: "scale", scale: state.zoom };
}
let renderSeq = 0, lastScale = 1;
async function renderPreview() {
  const p = cur();
  $("previewWrap").hidden = !p;
  if (!p) return;
  const mine = ++renderSeq;
  const out = await drawPage($("preview"), p, sizingFor());
  if (mine !== renderSeq || !out) return;
  lastScale = out.scale;
  $("zoom").value = typeof state.zoom === "number" ? String(state.zoom) : state.zoom;
  drawSelectionRing();
}
function setZoom(v) {
  state.zoom = v === "fit" || v === "width" ? v : Math.min(8, Math.max(0.1, Number(v)));
  renderPreview();
}
$("zoom").onchange = (e) => setZoom(e.target.value);
const ZOOMS = [0.5, 0.75, 1, 1.5, 2, 3, 4];
function zoomStep(d) {
  const now = typeof state.zoom === "number" ? state.zoom : lastScale;
  const next = d > 0 ? ZOOMS.find((z) => z > now + 0.01) : [...ZOOMS].reverse().find((z) => z < now - 0.01);
  setZoom(next ?? (d > 0 ? ZOOMS.at(-1) : ZOOMS[0]));
}
$("zoomIn").onclick = () => zoomStep(1);
$("zoomOut").onclick = () => zoomStep(-1);
$("prev").onclick = () => step(-1);
$("next").onclick = () => step(1);

// Wheel: Ctrl/⌘ zooms. Otherwise the page scrolls, and once it is at the very top
// or bottom the next wheel step moves to the previous or next page.
let wheelLock = 0;
$("scroller").addEventListener("wheel", (e) => {
  if (!cur()) return;
  if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoomStep(e.deltaY > 0 ? -1 : 1); return; }
  if (sig.placing || redacting || Math.abs(e.deltaY) < 4) return;
  const box = $("scroller");
  const atTop = box.scrollTop <= 1, atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 1;
  if ((e.deltaY > 0 && !atBottom) || (e.deltaY < 0 && !atTop)) return;   // let it scroll first
  e.preventDefault();
  if (Date.now() < wheelLock) return;
  wheelLock = Date.now() + 300;
  step(e.deltaY > 0 ? 1 : -1);
}, { passive: false });

// Pinch to zoom, both ways, on touch screens and trackpads that send pointers.
const pinch = new Map();
let pinchStart = null;
$("scroller").addEventListener("pointerdown", (e) => {
  if (e.pointerType !== "touch") return;
  pinch.set(e.pointerId, e);
  if (pinch.size === 2) pinchStart = { dist: pinchDistance(), zoom: typeof state.zoom === "number" ? state.zoom : lastScale };
});
$("scroller").addEventListener("pointermove", (e) => {
  if (!pinch.has(e.pointerId)) return;
  pinch.set(e.pointerId, e);
  if (pinch.size !== 2 || !pinchStart) return;
  e.preventDefault();
  const ratio = pinchDistance() / pinchStart.dist;
  if (Math.abs(ratio - 1) > 0.02) setZoom(pinchStart.zoom * ratio);
}, { passive: false });
for (const ev of ["pointerup", "pointercancel", "pointerleave"]) {
  $("scroller").addEventListener(ev, (e) => { pinch.delete(e.pointerId); if (pinch.size < 2) pinchStart = null; });
}
function pinchDistance() {
  const [a, b] = [...pinch.values()];
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

// ---------- panel state ----------
let selectedSig = null;
function drawSelectionRing() {
  const p = cur();
  if (selectedSig && !p?.sigs.includes(selectedSig)) selectedSig = null;
  $("unsign").textContent = selectedSig ? "Remove the selected signature" : "Remove signatures on this page";
}
function onSelectionChange() {
  renderThumbs(); updateCounts();
  if (state.watermark.text && !state.watermark.allPages) { state.pages.forEach(redrawThumb); renderPreview(); }
}
function updateCounts() {
  const sel = selectedPages().length;
  $("exportSel").textContent = `PDF — ticked pages (${sel})`;
  const scope = sel ? `${sel} ticked` : `all ${state.pages.length}`;
  $("toImages").textContent = `Pages → images (${scope})`;
  $("toPics").textContent = `Extract pictures (${scope})`;
  $("toText").textContent = `Extract text (${scope})`;
  $("flatten").textContent = `Flatten pages (${scope})`;
}
function updatePanel() {
  const p = cur(), i = state.pages.indexOf(p), none = !p;
  $("pageTag").textContent = p ? `page ${i + 1} of ${state.pages.length}` : "";
  $("pageNo").textContent = p ? `${i + 1} / ${state.pages.length}` : "—";
  for (const id of ["rotL", "rotR", "delPage", "prev", "next", "redact", "redactClear", "unsign"]) $(id).disabled = none;
  $("moveUp").disabled = none || i === 0;
  $("moveDown").disabled = none || i === state.pages.length - 1;
  updateCounts();
  renderSigList();
  drawSelectionRing();
}
function renderSigList() {
  const list = $("sigList");
  list.replaceChildren();
  for (const s of state.signatures) {
    const card = el("button", {
      type: "button", class: "sigCard" + (state.activeSig === s.id ? " armed" : ""),
      title: "Select this signature", on: { click: () => sig.toggleSignature(s.id) },
    }, el("img", { src: s.url, alt: "Signature" }));
    const del = el("button", { type: "button", class: "x", title: "Delete this signature", textContent: "✕",
      on: { click: (e) => { e.stopPropagation(); sig.removeSignature(s.id); } } });
    list.append(el("div", { class: "sigRow" }, card, del));
  }
  $("drawSig").disabled = state.signatures.length >= MAX_SIGNATURES;
  $("sigHint").textContent = !state.signatures.length ? "Draw or upload a signature — up to three."
    : state.activeSig ? "Selected. Click on the page where it should go."
    : "Click a signature to select it, then click the page.";
}
function refreshAll() { renderThumbs(); updatePanel(); renderPreview(); }
function pageChanged(p) { redrawThumb(p); renderThumbs(); updatePanel(); renderPreview(); }

bus.addEventListener("changed", (e) => {
  const { what, page } = e.detail;
  $("placeBar").hidden = !sig.placing;
  if (what === "signatures" || what === "placing") { updatePanel(); renderPreview(); }
  else if (page) pageChanged(page);
  else refreshAll();
});

// ---------- organise ----------
$("file").onchange = (e) => { addFiles(e.target.files); e.target.value = ""; };
const rotate = (d) => { const p = cur(); sig.cancelPlacing(); p.rotation = (p.rotation + d + 360) % 360; pageChanged(p); };
$("rotL").onclick = () => rotate(-90);
$("rotR").onclick = () => rotate(90);
const movePage = (d) => {
  const i = state.pages.indexOf(cur());
  const [p] = state.pages.splice(i, 1);
  state.pages.splice(i + d, 0, p);
  renderThumbs(); updatePanel();
};
$("moveUp").onclick = () => movePage(-1);
$("moveDown").onclick = () => movePage(1);
$("delPage").onclick = () => {
  const i = state.pages.indexOf(cur());
  state.pages.splice(i, 1);
  state.current = state.pages[Math.min(i, state.pages.length - 1)]?.id ?? null;
  sig.cancelPlacing();
  if (!state.pages.length) { showView("home"); status("All pages removed."); }
  refreshAll();
};
$("selAll").onclick = () => { state.pages.forEach((p) => (p.selected = true)); onSelectionChange(); };
$("selNone").onclick = () => { state.pages.forEach((p) => (p.selected = false)); onSelectionChange(); };

// ---------- sign ----------
$("drawSig").onclick = () => sig.openDrawDialog();
$("sigFile").onchange = async (e) => {
  const f = e.target.files[0];
  if (f) await sig.addFromImage(f, { removeBackground: $("sigNoBg").checked });
  e.target.value = "";
};
$("placeOk").onclick = () => sig.applyPlacing();
$("placeCancel").onclick = () => sig.cancelPlacing();
$("unsign").onclick = () => {
  const p = cur();
  if (!p?.sigs.length) return;
  p.sigs = selectedSig ? p.sigs.filter((s) => s !== selectedSig) : [];
  selectedSig = null;
  pageChanged(p);
  status("Signature removed.");
};

// ---------- stamp ----------
$("wmText").addEventListener("input", debounce((e) => {
  state.watermark.text = e.target.value.trim();
  state.pages.forEach(redrawThumb); renderPreview();
}, 250));
for (const r of document.querySelectorAll("input[name=wmScope]")) {
  r.onchange = () => { state.watermark.allPages = r.value === "all"; state.pages.forEach(redrawThumb); renderPreview(); };
}
const numChanged = () => {
  state.numbering = {
    on: $("numOn").checked, position: $("numPos").value,
    start: Number($("numStart").value) || 0, format: $("numFormat").value,
  };
  state.pages.forEach(redrawThumb); renderPreview();
};
for (const id of ["numOn", "numPos", "numStart", "numFormat"]) $(id).onchange = numChanged;

// ---------- redact ----------
let redacting = false;
function toggleRedact(on = !redacting) {
  redacting = on && !!cur();
  if (redacting && narrow.matches) document.body.classList.remove("sheet-open");   // show the page
  sig.cancelPlacing();
  $("redact").classList.toggle("on", redacting);
  $("preview").classList.toggle("redacting", redacting);
  status(redacting ? "Drag across anything that should be covered." : "");
}
$("redact").onclick = () => toggleRedact();
$("redactDpi").onchange = (e) => { state.redactDpi = Number(e.target.value); };
$("redactClear").onclick = () => {
  const p = cur();
  if (!p?.redactions.length) return;
  p.redactions = [];
  pageChanged(p);
  status("Boxes removed from this page.");
};
$("preview").addEventListener("pointerdown", (e) => {
  const p = cur();
  if (!redacting || !p || !e.isPrimary) return;
  e.preventDefault();
  const cv = e.target, box = $("redBox");
  const rect = cv.getBoundingClientRect();
  const start = { x: e.offsetX, y: e.offsetY };
  const put = (x, y, w, h) => Object.assign(box.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
  put(start.x, start.y, 0, 0);
  box.hidden = false;
  const move = (ev) => {
    if (ev.pointerId !== e.pointerId) return;
    const x = Math.max(0, Math.min(ev.clientX - rect.left, rect.width));
    const y = Math.max(0, Math.min(ev.clientY - rect.top, rect.height));
    put(Math.min(x, start.x), Math.min(y, start.y), Math.abs(x - start.x), Math.abs(y - start.y));
  };
  const up = (ev) => {
    if (ev.pointerId !== e.pointerId) return;
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", up);
    if (ev.type === "pointercancel") { box.hidden = true; return; }
    const W = cv.clientWidth, H = cv.clientHeight;
    const s = { x: box.offsetLeft / W, y: box.offsetTop / H, w: box.offsetWidth / W, h: box.offsetHeight / H };
    box.hidden = true;                        // measure first: a hidden box has no size
    if (s.w < 0.01 || s.h < 0.005) return;
    p.redactions.push({ id: nextId(), r: unrotateRect(s, turnOf(p)) });
    pageChanged(p);
    status(`${p.redactions.length} box(es) here. This file's pages become pictures on download.`);
  };
  addEventListener("pointermove", move);
  addEventListener("pointerup", up);
  addEventListener("pointercancel", up);
});

// clicking the page: place a signature, or pick a placed one
$("preview").addEventListener("click", (e) => {
  const p = cur();
  if (!p || redacting) return;
  const at = { x: e.offsetX, y: e.offsetY };
  if (sig.placing) {
    const b = $("sigBox"), W = e.target.clientWidth, H = e.target.clientHeight;
    b.style.left = `${Math.max(0, Math.min(at.x - b.offsetWidth / 2, W - b.offsetWidth))}px`;
    b.style.top = `${Math.max(0, Math.min(at.y - b.offsetHeight / 2, H - b.offsetHeight))}px`;
    return;
  }
  if (state.activeSig) return sig.startPlacing(at);
  selectedSig = sig.hitTest(p, at.x, at.y, e.target.clientWidth, e.target.clientHeight);
  drawSelectionRing();
  if (selectedSig) status("Signature selected — “Remove the selected signature” deletes it.");
});

// ---------- protect ----------
function protectChanged() {
  state.protect = {
    password: $("pwUser").value, ownerPassword: $("pwOwner").value,
    allowPrinting: $("pwPrint").checked, allowCopying: $("pwCopy").checked,
  };
  $("pwState").textContent = state.protect.password
    ? "Downloads will be encrypted with this password (AES)."
    : state.sources.some((s) => s.password)
      ? "Opened with a password — downloads come out unlocked."
      : "Downloads are unprotected.";
}
for (const id of ["pwUser", "pwOwner", "pwPrint", "pwCopy"]) $(id).oninput = $(id).onchange = protectChanged;

// ---------- metadata ----------
async function showMetadata() {
  const list = $("metaList");
  list.replaceChildren();
  const row = (k, v) => list.append(el("dt", { textContent: k }), el("dd", { textContent: v }));
  for (const src of [...state.sources]) {
    const m = await readMetadata(src);
    if (state.sources.length > 1) row("File", src.name);
    const rows = Object.entries(m.fields);
    if (!rows.length) row("Document", "nothing recorded");
    for (const [k, v] of rows) row(k, String(v));
    if (m.xmp) row("XMP", "present (editing history, program details)");
    if (m.exif) row("Pictures", `${m.exif} with their own EXIF (can include GPS)`);
    log("metadata shown", { fields: rows.length });
  }
}
$("scanMeta").onclick = () => showMetadata().catch((e) => status("Could not read metadata: " + e.message));
$("stripMeta").onchange = (e) => {
  state.stripMetadata = e.target.checked;
  status(e.target.checked ? "Metadata will be removed from downloads." : "Metadata will be left as it is.");
};
$("stripExif").onchange = (e) => {
  if (e.target.checked) status("Scanned pages will be re-encoded on download, which drops the EXIF inside them.");
};

// ---------- inspect ----------
async function runInspection() {
  if (!state.sources.length) return;
  try {
    const sources = [...state.sources], findings = [], badges = new Set();
    for (const src of sources) {
      const one = await inspectFile(src);
      one.badges.forEach((b) => badges.add(b));
      findings.push(...one.findings.map((f) => (sources.length > 1 ? { ...f, label: `${f.label} — ${src.name}` } : f)));
    }
    const report = { findings, badges: [...badges], flags: findings.filter((f) => f.flag).length };
    state.report = report;
    renderBadges(report);
    renderFindings(report);
  } catch (e) { log("inspection failed", e?.message); }
}
// Inspect is not a tool you use but a report we show: coloured badges in the top
// bar, one per kind of content, and a dialog with the details on click.
const BADGE_LABEL = { text: "Text", image: "Images", link: "Links", script: "Script", attach: "Attachments", form: "Form", hidden: "Hidden content", lock: "Locked" };
function openInspect() { $("inspectDialog").showModal(); }
$("inspectClose").onclick = () => $("inspectDialog").close();
function renderBadges(report) {
  const bar = $("badges");
  bar.replaceChildren();
  for (const name of report.badges) {
    const flagged = report.findings.some((f) => f.icon === name && f.flag);
    bar.append(el("button", {
      type: "button", class: "badge", data: { kind: name }, title: `${BADGE_LABEL[name] ?? name}: click for details`,
      on: { click: openInspect },
    }, icon(name, 14), el("span", { textContent: BADGE_LABEL[name] ?? name }), ...(flagged ? [el("i", { class: "dot", title: "Worth checking" })] : [])));
  }
  if (report.flags) bar.append(el("button", {
    type: "button", class: "badge flag", on: { click: openInspect },
    title: "Click for details",
  }, el("span", { textContent: `${report.flags} to check` })));
}
function renderFindings(report) {
  const box = $("findings");
  box.replaceChildren();
  for (const f of report.findings) {
    box.append(el("div", { class: "finding" + (f.flag ? " flag" : ""), data: { kind: f.icon } },
      el("b", {}, icon(f.icon, 16), el("span", { textContent: f.label })),
      el("p", { textContent: f.detail })));
  }
  if (!report.findings.length) box.append(el("p", { class: "note", textContent: "Nothing unusual found." }));
}
$("runScan").onclick = () => { status("Looking inside…", { busy: true }); runInspection().then(() => status("Inspection finished.")); };

// ---------- downloads ----------
const run = (fn) => () => fn().catch((e) => { console.error(e); status("Failed: " + e.message); });
async function exportPdf(onlySelected) {
  const pages = onlySelected ? selectedPages() : state.pages;
  if (!pages.length) return status(onlySelected ? "Tick at least one page first." : "Nothing to export.");
  status("Building the PDF…", { busy: true });
  const bytes = $("stripExif").checked
    ? await withoutPictureExif(pages)                    // re-encoding pictures drops their EXIF
    : await buildPdf(pages);
  download(new Blob([bytes], { type: "application/pdf" }), onlySelected ? "selected-pages.pdf" : "document.pdf");
  status(`Done — ${pages.length} page(s), ${kb(bytes.length)}. Nothing left this device.`);
}
$("download").onclick = run(() => exportPdf(false));
$("exportAll").onclick = run(() => exportPdf(false));
$("exportSel").onclick = run(() => exportPdf(true));
$("doCompress").onclick = run(async () => {
  const pages = workingPages();
  const target = Number($("target").value);
  status("Compressing…", { busy: true });
  const result = await compressToTarget(pages, target);
  download(new Blob([result.bytes], { type: "application/pdf" }), "compressed.pdf");
  const line = describe(result);
  $("compressOut").textContent = target && !result.reached
    ? `${line}. That is the smallest I can reach without making it unreadable — the target of ${kb(target)} was not possible.`
    : line + ".";
  status(target && !result.reached ? `Could not reach ${kb(target)} — see the panel.` : `Compressed to ${kb(result.bytes.length)}.`);
});
$("flatten").onclick = run(async () => {
  const pages = workingPages();
  status("Flattening…", { busy: true });
  const before = pages.reduce((n, p) => n + state.sources[p.src].bytes.length, 0);
  const bytes = await flattenPdf(pages, { dpi: Number($("flatDpi").value), quality: Number($("flatQ").value) });
  download(new Blob([bytes], { type: "application/pdf" }), "flattened.pdf");
  status(bytes.length < before
    ? `Flattened to ${kb(bytes.length)}, down from ${kb(before)}.`
    : `Flattened to ${kb(bytes.length)} — bigger than the ${kb(before)} original, because a picture of text needs more room than text. Use Compress for scans.`);
});
$("toImages").onclick = run(async () => {
  const pages = workingPages();
  const { blob, name } = await pagesToImages(pages, { dpi: Number($("imgDpi").value), type: $("imgFormat").value });
  download(blob, name);
  status(`${pages.length} page(s) exported as images.`);
});
$("toPics").onclick = run(async () => {
  status("Looking for pictures…", { busy: true });
  const { blob, name, skipped } = await extractImages(workingPages());
  const note = skipped ? ` ${skipped} redacted page(s) were left out.` : "";
  if (!blob) return status(`No embedded pictures on those pages.${note}`);
  download(blob, name);
  status(`Pictures extracted.${note}`);
});
$("toText").onclick = run(async () => {
  const pages = workingPages();
  const { blob, empty, skipped } = await extractText(pages);
  download(blob, "text.txt");
  const note = skipped ? ` ${skipped} redacted page(s) were left out.` : "";
  status((empty && empty === pages.length - skipped
    ? "No text at all: these pages are pictures. Use Convert → Searchable PDF first."
    : empty ? `Text extracted. ${empty} page(s) had none — they are scans.` : "Text extracted.") + note);
});
// ---------- progress for uploads, downloads and processing ----------
const STAGE_TEXT = {
  encrypting: "Encrypting in your browser",
  uploading: "Uploading encrypted data",
  queued: "Waiting for the processing worker",
  working: "Reading the text, on the server",
  downloading: "Downloading and decrypting",
};
function progress(id, fraction, text) {
  const box = $(id);
  box.hidden = fraction == null;
  if (fraction == null) return;
  box.querySelector(".meter span").style.width = `${Math.round(fraction * 100)}%`;
  box.querySelector(".note").textContent = text;
}
const stageLine = (stage, f) => `${STAGE_TEXT[stage] ?? stage}… ${Math.round(f * 100)}%`;
const when = (unix) => new Date(unix * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const docName = () => (state.sources[0]?.name ?? "document.pdf").replace(/\.[^.]+$/, "") + ".pdf";
async function copyText(input) {
  try { await navigator.clipboard.writeText(input.value); status("Copied."); }
  catch { input.select(); status("Selected — press Ctrl+C (⌘C) to copy."); }
}

// ---------- share ----------
// Limits without an account. The server enforces them (app/config.py); these are
// here to say so before anything is uploaded.
const ANON = { maxBytes: 25 * 1024 * 1024 };
// The per-browser id for the daily share count: random, kept in this browser only,
// made the first time someone creates a share (privacy.html says so).
try { const v = localStorage.getItem("herugo.visitor"); if (v) setVisitor(v); } catch {}
function ensureVisitor() {
  try {
    let v = localStorage.getItem("herugo.visitor");
    if (!v) { v = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join(""); localStorage.setItem("herugo.visitor", v); }
    setVisitor(v);
  } catch {}
}
let lastShare = null;             // { id, manageToken } of the link made in this tab
$("shareGo").onclick = async () => {
  if (!state.pages.length) return status("Open a file first.");
  const go = $("shareGo");
  go.disabled = true;
  $("shareResult").hidden = true;
  try {
    progress("shareProgress", 0, "Building the PDF…");
    const bytes = await buildPdf(state.pages);
    if (bytes.length > ANON.maxBytes) {
      progress("shareProgress", null);
      return status(`This PDF is ${kb(bytes.length)}. Without an account, shared files can be up to 25 MB: try Compress first.`);
    }
    const max = Number($("shareMax").value);
    ensureVisitor();
    const made = await createShare(bytes, { name: docName(), size: bytes.length, type: "application/pdf" }, {
      expires: $("shareExpiry").value, maxDownloads: max, passphrase: $("sharePass").value,
    }, (f, stage) => progress("shareProgress", f, stageLine(stage, f)));
    lastShare = { id: made.id, manageToken: made.manageToken };
    const { link, key } = shareLink(location.origin, made.id, made.secret, $("shareSplit").checked);
    $("shareLink").value = link;
    $("shareKey").value = key ?? "";
    $("shareKeyRow").hidden = !key;
    $("shareManage").value = manageLink(location.origin, made.id, made.manageToken, made.secret);
    $("shareWhen").textContent = `Works until ${when(made.expires)}, or until it has been downloaded ${max === 1 ? "once" : `${max} times`}. Then it is deleted.`
      + ($("sharePass").value ? " They will also need your passphrase." : "");
    $("shareDelete").disabled = false;
    $("shareResult").hidden = false;
    seal(docName());
    if ($("shareRemember").checked) {
      storeLinks([{ id: made.id, name: docName(), link: $("shareSplit").checked ? `${link}.${key}` : link,
        manageToken: made.manageToken, expires: made.expires }, ...savedLinks()].slice(0, 50));
      renderSaved();
    }
    progress("shareProgress", null);
    status("Encrypted link ready.");
    log("shared", { parts: Math.ceil(bytes.length / 1048576), expires: $("shareExpiry").value, max });
  } catch (e) {
    progress("shareProgress", null);
    status("Sharing failed: " + e.message);
  } finally { go.disabled = false; }
};
$("shareCopy").onclick = () => copyText($("shareLink"));
$("shareCopyKey").onclick = () => copyText($("shareKey"));
$("shareCopyManage").onclick = () => copyText($("shareManage"));
$("shareDelete").onclick = run(async () => {
  if (!lastShare) return;
  const res = { ...(await deleteShare(lastShare.id, lastShare.manageToken)), id: lastShare.id };
  lastShare = null;
  $("shareDelete").disabled = true;
  $("shareLink").value = $("shareKey").value = $("shareManage").value = "";
  $("shareWhen").textContent = `Deleted at ${when(res.at)}. The encrypted copy is gone from our servers and the link no longer works.`;
  storeLinks(savedLinks().filter((x) => x.id !== res.id));
  renderSaved();
  status("Deleted.");
});

// ---------- convert (runs on the server, encrypted) ----------
const MIME_EXT = { pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation" };
// Toast progress for work started from outside the Convert panel (e.g. opening a .docx).
async function convertOnServer(bytes, name, op, lang = "eng", progressId = null) {
  const show = (f, stage) => progressId ? progress(progressId, f, stageLine(stage, f)) : status(stageLine(stage, f), { busy: true });
  try {
    return await processOnServer(bytes, { name, size: bytes.length, type: MIME_EXT[name.split(".").pop()] ?? "application/octet-stream" }, { op, lang }, show);
  } catch (e) { e.fromServer = true; throw e; }
  finally { if (progressId) progress(progressId, null); }
}
const convertOp = () => document.querySelector("input[name=convertOp]:checked").value;
for (const r of document.querySelectorAll("input[name=convertOp]")) r.onchange = () => { $("ocrLangRow").hidden = convertOp() !== "ocr"; };
$("convertGo").onclick = async () => {
  if (!state.pages.length) return status("Open a file first.");
  const go = $("convertGo"), op = convertOp();
  go.disabled = true;
  try {
    progress("convertProgress", 0, "Building the PDF…");
    // The converter can't read a password-protected PDF: send it unlocked (it is
    // encrypted in transit and at rest anyway) and protect the result afterwards.
    const saved = state.protect;
    state.protect = { ...saved, password: "" };
    let bytes;
    try { bytes = await buildPdf(state.pages); } finally { state.protect = saved; }
    const out = await convertOnServer(bytes, docName(), op, $("ocrLang").value, "convertProgress");
    if (out.meta.type === "application/pdf" && await canOpen(out.bytes)) {
      await replaceDocument(out.bytes, out.meta.name);
      status(op === "ocr" ? "Text added: the pages are now searchable. Download to keep it." : `Converted: ${out.meta.name}, ${kb(out.bytes.length)}.`);
    } else {
      download(new Blob([out.bytes], { type: out.meta.type }), out.meta.name);
      status(`${out.meta.name} is downloading. The server deletes its encrypted copy within 15 minutes.`);
    }
  } catch (e) {
    progress("convertProgress", null);
    status("Converting failed: " + e.message);
  } finally { go.disabled = false; }
};

async function canOpen(bytes) {
  if (bytes.length > MAX_BYTES) return false;
  const task = await openPdf(bytes);
  try { await task.promise; return true; }
  catch { return false; }
  finally { await task.destroy().catch(() => {}); }
}
// Swap in a converted document. What the user chose about the download (password,
// permissions, removing metadata) still applies to it.
async function replaceDocument(bytes, name) {
  const texts = ["pwUser", "pwOwner"], ticks = ["pwPrint", "pwCopy", "stripMeta", "stripExif"];
  const kept = [...texts.map((id) => [id, "value", $(id).value]), ...ticks.map((id) => [id, "checked", $(id).checked])];
  await resetWorkspace();
  await addFiles([new File([bytes], name, { type: "application/pdf" })]);
  for (const [id, prop, value] of kept) $(id)[prop] = value;
  state.stripMetadata = $("stripMeta").checked;
  protectChanged();
}

// ---------- links kept in this browser ("secure save" without an account) ----------
const SAVED_KEY = "herugo.links";
function savedLinks() {
  try { return JSON.parse(localStorage.getItem(SAVED_KEY) || "[]").filter((l) => l.expires * 1000 > Date.now()); }
  catch { return []; }
}
function storeLinks(list) { try { localStorage.setItem(SAVED_KEY, JSON.stringify(list)); } catch {} }
function timeLeft(unix) {
  const s = unix - Date.now() / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min left`;
  if (s < 86400) return `${Math.round(s / 3600)} h left`;
  return `${Math.round(s / 86400)} days left`;
}
function renderSaved() {
  const list = savedLinks();
  storeLinks(list);                                   // drops the expired ones
  $("savedBox").hidden = !list.length;
  $("savedList").replaceChildren(...list.map((l) => el("li", { class: "savedItem" },
    el("div", { class: "savedMain" }, el("b", { textContent: l.name }), el("span", { class: "micro", textContent: timeLeft(l.expires) })),
    el("button", { class: "btn small", type: "button", textContent: "Copy", on: { click: async () => {
      try { await navigator.clipboard.writeText(l.link); status("Link copied."); } catch { status("Could not copy."); }
    } } }),
    el("button", { class: "btn small danger", type: "button", textContent: "Delete", on: { click: run(async () => {
      await deleteShare(l.id, l.manageToken ?? l.deleteToken);
      storeLinks(savedLinks().filter((x) => x.id !== l.id));
      renderSaved();
      status(`Deleted “${l.name}”. The link no longer works.`);
    }) } }))));
}
setInterval(() => { if (state.task === "share") renderSaved(); }, 60_000);

// The one moment of motion: the file name scrambles into ciphertext, then locks.
function seal(name) {
  const box = $("sealed");
  const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const glyphs = "abcdef0123456789";
  let frame = 0;
  const frames = still ? 0 : 18;
  const tick = () => {
    const done = frame >= frames;
    const shown = done ? "Encrypted and uploaded" : [...name].map((c, i) =>
      i < (frame / frames) * name.length || c === " " ? glyphs[(i * 7 + frame) % 16] : c).join("");
    box.replaceChildren(icon(done ? "lock" : "scan", 16), el("span", { textContent: shown }));
    box.classList.toggle("done", done);
    if (!done) { frame++; setTimeout(tick, 45); }
  };
  tick();
}

// ---------- receiving a shared link ----------
let rx = null;                    // { id, secret, info, unlocked, bytes }
function rxFail(msg) { $("rxError").textContent = msg; $("rxError").hidden = false; }
async function startReceive(link) {
  showView("receive");
  rx = { ...link };
  $("rxKey").value = $("rxPass").value = "";
  for (const id of ["rxKeyRow", "rxPassRow", "rxOpen", "rxDone", "rxError", "rxReport"]) $(id).hidden = true;
  progress("rxProgress", null);
  $("rxName").textContent = "Checking the link…";
  $("rxFacts").textContent = "";
  try { rx.info = await shareInfo(rx.id); }
  catch (e) { $("rxName").textContent = "This link doesn't work any more"; return rxFail(e.message); }
  const left = rx.info.downloads_left;
  $("rxFacts").textContent = `${left} download${left === 1 ? "" : "s"} left. The link expires ${when(rx.info.expires)}.`;
  $("rxReport").hidden = false;
  $("rxKeyRow").hidden = !!rx.secret;
  $("rxPassRow").hidden = !rx.info.salt;
  if (rx.secret && !rx.info.salt) return rxUnlock();
  $("rxName").textContent = "Encrypted file";
  $("rxOpen").textContent = "Unlock";
  $("rxOpen").hidden = false;
}
// Unlocking only decrypts the name: a wrong key or passphrase costs no download.
async function rxUnlock() {
  $("rxError").hidden = true;
  const typed = $("rxKey").value.trim();
  const secret = rx.secret ?? (parseShareHash(typed.slice(typed.indexOf("#")))?.secret || typed);
  try { rx.unlocked = await unlockShare(rx.info, secret, $("rxPass").value); }
  catch (e) { $("rxOpen").hidden = false; return rxFail(e.message); }
  const m = rx.unlocked.meta;
  rx.name = safePdfName(m.name);
  $("rxName").textContent = `${rx.name} (${kb(Number(m.size) || 0)})`;
  $("rxKeyRow").hidden = $("rxPassRow").hidden = true;
  $("rxOpen").textContent = "Download and decrypt";
  $("rxOpen").hidden = false;
}
$("rxOpen").onclick = async () => {
  if (!rx?.unlocked) return rxUnlock();
  $("rxOpen").hidden = true;
  $("rxError").hidden = true;
  try {
    const bytes = await openShare(rx.id, rx.info, rx.unlocked, (f) => progress("rxProgress", f, stageLine("downloading", f)));
    progress("rxProgress", null);
    if (!looksLikePdf(bytes)) return rxFail("This file is not a PDF, so it isn't offered for saving. Don't trust the link it came from.");
    rx.bytes = bytes;
    $("rxFacts").textContent = "Decrypted on this device.";
    $("rxDone").hidden = false;
    history.replaceState(null, "", location.pathname);   // the key leaves the address bar
    log("share opened", kb(rx.bytes.length));
  } catch (e) {
    progress("rxProgress", null);
    $("rxOpen").hidden = false;                          // the key is still here: try again
    rxFail(e.message);
  }
};
$("rxSave").onclick = () => download(new Blob([rx.bytes], { type: "application/pdf" }), rx.name);
$("rxEdit").onclick = () => addFiles([new File([rx.bytes], rx.name, { type: "application/pdf" })]);
$("rxReport").onclick = () => $("reportDialog").showModal();
$("reportCancel").onclick = () => $("reportDialog").close();
$("reportOk").onclick = run(async () => {
  $("reportDialog").close();
  await reportShare(rx.id, $("reportReason").value);
  status("Report sent. Thank you.");
});
addEventListener("hashchange", () => {
  const link = parseShareHash(location.hash), mine = parseManageHash(location.hash);
  if (link) startReceive(link); else if (mine) startManage(mine);
});

// ---------- the sender's manage link ----------
let mg = null;                    // { id, token, secret }
async function startManage(link) {
  showView("manage");
  mg = link;
  history.replaceState(null, "", location.pathname);   // the token leaves the address bar
  for (const id of ["mgLinkRow", "mgDelete", "mgError"]) $(id).hidden = true;
  $("mgName").textContent = "Checking…";
  $("mgFacts").textContent = "";
  let info;
  try { info = await manageInfo(mg.id, mg.token); }
  catch (e) { $("mgName").textContent = "This share is gone"; $("mgError").textContent = e.message; $("mgError").hidden = false; return; }
  try {
    const un = await unlockShare(info, mg.secret);
    un.key.fill(0);
    $("mgName").textContent = `${safePdfName(un.meta.name)} (${kb(Number(un.meta.size) || 0)})`;
  } catch { $("mgName").textContent = info.salt ? "Encrypted file (protected with a passphrase)" : "Encrypted file"; }
  const label = { ready: "Active", uploading: "Upload not finished", expired: "Expired, waiting to be deleted",
    blocked: "Taken down after abuse reports" }[info.state] ?? info.state;
  $("mgFacts").textContent = `${label}. Downloaded ${info.downloads} of ${info.max_downloads} times. `
    + `Created ${when(info.created)}, expires ${when(info.expires)}.` + (info.reports ? ` Reported ${info.reports}×.` : "");
  if (info.state === "ready") {
    $("mgLink").value = shareLink(location.origin, mg.id, mg.secret).link;
    $("mgLinkRow").hidden = false;
  }
  $("mgDelete").hidden = false;
}
$("mgCopy").onclick = () => copyText($("mgLink"));
$("mgDelete").onclick = run(async () => {
  const res = await deleteShare(mg.id, mg.token);
  storeLinks(savedLinks().filter((x) => x.id !== mg.id));
  $("mgDelete").hidden = $("mgLinkRow").hidden = true;
  $("mgFacts").textContent = `Deleted at ${when(res.at)}. The encrypted copy is gone from our servers and the link no longer works.`;
  status("Deleted.");
});

$("clear").onclick = async () => {
  await resetWorkspace();
  lastShare = null;
  for (const id of ["shareLink", "shareKey", "shareManage", "sharePass"]) $(id).value = "";
  $("shareResult").hidden = true;
  document.querySelector("input[name=wmScope][value=all]").checked = true;
  $("fileName").textContent = "";
  showView("home");
  refreshAll();
  status("Everything cleared.");
  log("cleared");
};

// ---------- keyboard and drag & drop ----------
addEventListener("keydown", (e) => {
  if (e.target.closest?.("input, textarea, select, dialog")) return;
  if (e.key === "Escape") { if (sig.placing) return sig.cancelPlacing(); if (redacting) return toggleRedact(false); }
  if (state.view !== "editor") return;
  if (["ArrowDown", "ArrowRight", "PageDown"].includes(e.key)) { e.preventDefault(); step(1); }
  if (["ArrowUp", "ArrowLeft", "PageUp"].includes(e.key)) { e.preventDefault(); step(-1); }
  if (e.key === "Delete" && selectedSig) $("unsign").click();
  if ((e.ctrlKey || e.metaKey) && (e.key === "+" || e.key === "=")) { e.preventDefault(); zoomStep(1); }
  if ((e.ctrlKey || e.metaKey) && e.key === "-") { e.preventDefault(); zoomStep(-1); }
});
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
addEventListener("dragenter", (e) => { if (hasFiles(e)) { dragDepth++; document.body.classList.add("dragover"); } });
addEventListener("dragleave", (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; document.body.classList.remove("dragover"); } });
addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; document.body.classList.remove("dragover");
  addFiles(e.dataTransfer.files);
});
addEventListener("resize", debounce(() => { if (!sig.placing) renderPreview(); }, 150));
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

setTask("pages");
updatePanel();
const opened = parseShareHash(location.hash), managed = parseManageHash(location.hash);
if (opened) startReceive(opened); else if (managed) startManage(managed); else showView("home");
