// Shared state and small helpers. This module imports nothing, so every other
// module can use it without circular imports.

// The product name lives here alone, so renaming is a one-line change.
export const BRAND = "Herugo";

// ---- the document being edited ----------------------------------------------
// Nothing here is ever sent anywhere. Editing only changes this object; the
// original file bytes are untouched until a download button is pressed.
export const state = {
  view: "home",     // "home" | "editor"
  task: "pages",    // which tool the right-hand panel shows
  sources: [],      // { name, bytes, task, doc, password }  one per opened file
  pages: [],        // { id, src, index, own, rotation, selected, sigs, redactions }
  current: null,    // id of the page shown big
  signatures: [],   // up to 3: { id, url, w, h }
  activeSig: null,  // id of the selected signature, or null
  zoom: "fit",      // "fit" | "width" | a number, where 1 = 100% (72 dpi)
  watermark: { text: "", allPages: true },
  numbering: { on: false, position: "bottom-center", start: 1, format: "n" },
  protect: { password: "", ownerPassword: "", allowPrinting: true, allowCopying: false },
  stripMetadata: false,   // off by default: we change nothing the user did not ask for
  redactDpi: 150,
  report: null,     // what the X-ray found, once it has run
  nextId: 1,
};
// page.own      – rotation stored in the file (0/90/180/270)
// page.rotation – extra rotation the user added
// page.sigs[]   – { id, sigId, r, angle }: r is in raw page space (see geometry.js)
// page.redactions[] – { id, r }: black boxes. A page that has any is turned into a
//                     picture on download, so the covered content is really gone.

export const MAX_BYTES = 100 * 1024 * 1024;
export const MAX_SIGNATURES = 3;

// The tools, in the order they appear in the toolbar. "where" says where the work
// happens: "device" never uploads anything; "server" sends ciphertext only.
export const TASKS = [
  { id: "pages",    icon: "pages",    label: "Organise", where: "device", blurb: "Merge, reorder, rotate, delete pages" },
  { id: "sign",     icon: "sign",     label: "Sign",     where: "device", blurb: "Draw or upload a signature" },
  { id: "stamp",    icon: "stamp",    label: "Stamp",    where: "device", blurb: "Watermark and page numbers" },
  { id: "redact",   icon: "redact",   label: "Redact",   where: "device", blurb: "Cover text so it is really gone" },
  { id: "protect",  icon: "lock",     label: "Protect",  where: "device", blurb: "Add or remove a password" },
  { id: "compress", icon: "compress", label: "Compress", where: "device", blurb: "Reach a size like 200 KB" },
  { id: "clean",    icon: "clean",    label: "Metadata", where: "device", blurb: "See and remove what it reveals" },
  { id: "export",   icon: "export",   label: "Export",   where: "device", blurb: "PDF, images, text, pictures" },
  { id: "convert",  icon: "scan",     label: "Convert",  where: "server", blurb: "Word, searchable PDF, PDF/A" },
  { id: "share",    icon: "link",     label: "Share",    where: "server", blurb: "Encrypted link that expires" },
];

// Text behind every ⓘ button: what it does, what it costs, when not to use it.
export const INFO = {
  sign: "Draws your signature onto the page as a picture. Under EU eIDAS rules this is a simple electronic signature: fine for most business documents, not the same as a qualified signature from a certified provider.",
  stamp: "Watermark and page numbers are added as real text, so the page stays selectable and searchable.",
  redact: "Black boxes alone do not hide anything — the text stays in the file and can be copied out. So when you redact, every page of that file is turned into a picture on download, because pages share content internally. The covered content is then genuinely gone, but the text of that file stops being selectable.",
  protect: "Encrypts the download with AES. Opening needs the password. “Permissions” (printing, copying) are honoured by well-behaved readers but are not a hard guarantee — the file itself is encrypted, the permissions are a request to the reader.",
  compress: "Shrinks the pictures inside the PDF, which is where scan files get their size. Text stays text. A PDF that is already only text cannot get much smaller, and the tool will tell you the smallest it could reach.",
  flatten: "Turns pages into pictures. Removes anything hidden in the page, but makes text unselectable, and makes text-only documents bigger, not smaller. Meant for scans and for documents you want to be certain about.",
  clean: "Shows what the file says about you: author, program, creation and change dates, and the XMP block. Removing it rewrites the document without those fields. Pictures inside the file keep their own EXIF (camera, software, sometimes GPS). Removing that means re-encoding them, which this version does for scanned pages; a photo sitting inside a text page keeps its EXIF for now.",
  inspect: "Looks through the file for things that are easy to miss: links, invisible text, JavaScript, attached files, forms and hidden layers. It reports what is there — it cannot tell you whether something is malicious.",
  export: "Every download is built in this browser from the pages you see. Nothing is uploaded at any point.",
  share: "Your browser encrypts the file, then uploads only the encrypted data. The key is part of the link, after the “#”; browsers never send that part to any server, so we can't open the file. Anyone who has the whole link can, until it expires or runs out of downloads. Add a passphrase and they need both. Then everything is deleted. The manage link is for you: it shows how often the file was downloaded and deletes it, from any device.",
  convert: "Converting needs programs a browser doesn't have, so this runs on our server. Your browser encrypts the file first, with a key only our processing worker can unwrap. The worker decrypts it in memory, converts it, encrypts the result with your key and deletes its copy within minutes. After that, we can't decrypt it.",
  ocr: "Reading text from a picture needs more computing than a browser tab can do well, so this one tool runs on our server. Your browser encrypts the file first, with a key only our processing worker can unwrap. The worker decrypts it in memory, adds the text layer, encrypts the result with your key and deletes its copy within minutes. After that, we can't decrypt it. The code that does this is open for inspection.",
};

// ---- helpers ----------------------------------------------------------------
export const $ = (id) => document.getElementById(id);
export const pageById = (id) => state.pages.find((p) => p.id === id);
export const cur = () => pageById(state.current);
export const selectedPages = () => state.pages.filter((p) => p.selected);
export const workingPages = () => (selectedPages().length ? selectedPages() : state.pages);
export const nextId = () => state.nextId++;
export const turnOf = (p) => (p.own + p.rotation) % 360;
export const kb = (bytes) => `${Math.round(bytes / 1024).toLocaleString("en")} KB`;

const DEBUG = new URLSearchParams(location.search).has("debug");
export const isDebug = DEBUG;
export const log = (...a) => console.info("[Herugo]", ...a);
export const debug = (...a) => DEBUG && console.debug("[Herugo]", ...a);

// ---- messages ---------------------------------------------------------------
// Short messages disappear on their own. A "busy" message stays until the work
// finishes, and can always be dismissed by hand.
let toastTimer;
export function status(msg, { busy = false } = {}) {
  const box = $("toast");
  clearTimeout(toastTimer);
  if (!msg) { box.classList.remove("show"); return; }
  $("toastText").textContent = msg;
  box.classList.add("show");
  box.classList.toggle("busy", busy);
  if (!busy) toastTimer = setTimeout(() => box.classList.remove("show"), 4000);
}
export const clearStatus = () => status("");

// Build DOM without ever turning a string into HTML (Trusted Types safe).
export function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "on") for (const [ev, fn] of Object.entries(v)) n.addEventListener(ev, fn);
    else if (k === "class") n.className = v;
    else if (k === "data") for (const [dk, dv] of Object.entries(v)) n.dataset[dk] = dv;
    else n[k] = v;
  }
  n.append(...kids);
  return n;
}
// An icon from the sprite at the top of index.html.
export function icon(name, size = 20) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("width", size);
  svg.setAttribute("height", size);
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

// Modules announce changes; app.js listens and redraws.
export const bus = new EventTarget();
export const changed = (what = "all", detail = {}) => bus.dispatchEvent(new CustomEvent("changed", { detail: { what, ...detail } }));

export function loadImg(src) {
  return new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = src; });
}

// A file name that came from someone else (a shared link): no path, control or
// text-direction characters, and always .pdf, whatever the sender called it.
export function safePdfName(name) {
  const base = String(name ?? "").replace(/[\p{Cc}\p{Cf}\\/:*?"<>|]/gu, "")
    .replace(/\.pdf$/i, "").replace(/^[.\s]+/, "").slice(0, 100).trim();
  return `${base || "document"}.pdf`;
}

// Hand a finished file to the browser's downloader.
export function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  log("downloaded", kb(blob.size));            // never file names: they can be private
}
