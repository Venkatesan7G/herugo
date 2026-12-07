// "Look inside this file": the things that are easy to miss in a PDF — links,
// invisible text, JavaScript, attached files, forms, hidden layers.
//
// It reports what is *there*. It cannot tell you whether something is malicious,
// and it never says so: "contains JavaScript" is a fact, "virus" would be a guess.
import { PDFName, PDFDict } from "./vendor/pdf-lib.esm.min.js";
import { state, log } from "./core.js";
import { loadPdf } from "./metadata.js";

const RISKY_EXT = /\.(exe|scr|bat|cmd|com|pif|vbs|js|jar|ps1|msi|dll|docm|xlsm|pptm|lnk|iso|html?)$/i;

export async function inspectFile(src) {
  const doc = src.doc;                       // the pdf.js document (already open)
  const findings = [];
  const badges = new Set();
  const add = (icon, label, detail, flag = false) => findings.push({ icon, label, detail, flag });

  // --- what the pages are made of
  let chars = 0, images = 0, invisible = 0, pagesWithText = 0;
  const links = new Set();
  const pdfjs = await import("./vendor/pdfjs/pdf.mjs");
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const [text, ops, annots] = await Promise.all([page.getTextContent(), page.getOperatorList(), page.getAnnotations()]);
    const pageChars = text.items.reduce((t, i) => t + (i.str?.length || 0), 0);
    chars += pageChars;
    if (pageChars) pagesWithText++;
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      if (fn === pdfjs.OPS.paintImageXObject || fn === pdfjs.OPS.paintInlineImageXObject) images++;
      if (fn === pdfjs.OPS.setTextRenderingMode && [3, 7].includes(ops.argsArray[i][0])) invisible++;
    }
    for (const a of annots) {
      const url = a.url || a.unsafeUrl;
      if (url) links.add(url);
    }
  }
  if (chars) { badges.add("text"); add("text", `Text on ${pagesWithText} of ${doc.numPages} page(s)`, `About ${chars.toLocaleString("en")} characters that can be selected and copied.`); }
  else add("text", "No text at all", "Every page is a picture. This is what a scan looks like; searching or copying text will not work until it is run through OCR.");
  if (images) { badges.add("image"); add("image", `${images} picture(s)`, "Embedded images. They can carry their own EXIF data — see the Metadata tool."); }
  if (invisible) {
    badges.add("hidden");
    add("hidden", "Invisible text", "Text that is drawn but not shown. Normal for scans that have been through OCR, and also the way text can be hidden behind a black box.", true);
  }
  if (links.size) {
    badges.add("link");
    add("link", `${links.size} link(s)`, [...links].slice(0, 12).join("\n"), [...links].some((u) => !/^https:/i.test(u)));
  }

  // --- document level
  // pdf.js answers with a Map in current versions and a plain object in older ones.
  const entries = (m) => (m instanceof Map ? [...m] : Object.entries(m ?? {}));
  const js = entries(await safe(() => doc.getJSActions()));
  if (js.length) { badges.add("script"); add("script", "JavaScript in the document", "The file asks the reader to run code when it opens. Legitimate in forms; also the classic way a PDF attacks a reader.", true); }

  const attachments = entries(await safe(() => doc.getAttachments()))
    .map(([key, a]) => ({ name: String(a?.filename || key), size: a?.content?.length }));
  if (attachments.length) {
    badges.add("attach");
    const list = attachments.map((a) => (a.size ? `${a.name} (${Math.ceil(a.size / 1024)} KB)` : a.name));
    add("attach", `${list.length} attached file(s)`, list.join("\n"), attachments.some((a) => RISKY_EXT.test(a.name)));
  }

  const fields = entries(await safe(() => doc.getFieldObjects()));
  const xfa = await safe(() => doc.isPureXfa);
  if (fields.length || xfa) { badges.add("form"); add("form", "Form fields", xfa ? "An XFA form — an old Adobe format many readers no longer support." : `${fields.length} fillable field(s). Values you type may be stored in the file.`); }

  const perms = await safe(() => doc.getPermissions());
  if (perms) add("lock", "Permissions set", "The file asks readers to restrict printing or copying. Readers are free to ignore that; it is not encryption.");
  if (src.password) add("lock", "Password protected", "It was opened with the password you typed. Downloads are unlocked unless you set a password under Protect.");

  // --- structure-level things pdf.js does not expose
  const raw = await rawScan(src);
  if (raw.launch) { badges.add("script"); add("script", "Runs or opens something", "The file contains an action that starts a program or opens another document.", true); }
  if (raw.submit) { badges.add("link"); add("link", "Can send data out", "A form action that submits the filled-in values to a web address.", true); }
  if (raw.media) { badges.add("attach"); add("attach", "Embedded media", "Video, sound or 3D content inside the PDF."); }
  if (raw.hiddenLayers) { badges.add("hidden"); add("hidden", "Hidden layers", "Optional content that is switched off. It is still in the file and can be switched back on.", true); }

  const report = { findings, badges: [...badges], flags: findings.filter((f) => f.flag).length, pages: doc.numPages };
  log("inspected", { findings: findings.length, flags: report.flags });
  return report;
}
const safe = async (fn) => { try { return await fn(); } catch { return null; } };

// Walk the raw objects for things with no pdf.js equivalent.
async function rawScan(src) {
  const out = { launch: 0, submit: 0, media: 0, hiddenLayers: false };
  try {
    const doc = await loadPdf(src, { updateMetadata: false });
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      const dict = obj instanceof PDFDict ? obj : obj?.dict instanceof PDFDict ? obj.dict : null;
      if (!dict) continue;
      const kind = String(dict.get(PDFName.of("S")) ?? "");
      if (kind === "/Launch") out.launch++;
      if (kind === "/SubmitForm") out.submit++;
      if (dict.get(PDFName.of("RichMedia")) || dict.get(PDFName.of("Movie")) || dict.get(PDFName.of("Sound"))) out.media++;
      const subtype = String(dict.get(PDFName.of("Subtype")) ?? "");
      if (["/RichMedia", "/Movie", "/Screen", "/Sound"].includes(subtype)) out.media++;
    }
    const ocp = doc.catalog.get(PDFName.of("OCProperties"));
    const off = ocp?.get?.(PDFName.of("D"))?.get?.(PDFName.of("OFF"));
    out.hiddenLayers = !!off && (off.size?.() ?? 0) > 0;
  } catch (e) { log("raw scan skipped", e?.message); }
  return out;
}
