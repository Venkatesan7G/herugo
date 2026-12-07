// What a PDF says about you, and how to remove it.
import { PDFDocument, PDFName, PDFRawStream } from "./vendor/pdf-lib.esm.min.js";
import { state, log } from "./core.js";

// pdf.js opens a file that only restricts printing or copying without asking for a
// password; pdf-lib needs to be told the (empty) password, or it refuses the file.
export const loadPdf = (src, options = {}) =>
  PDFDocument.load(src.bytes, { password: src.password ?? "", ...options });

// Read the document information, the XMP block, and whether pictures inside the
// file carry their own EXIF (which document-level cleaning does NOT remove).
export async function readMetadata(src) {
  const doc = await loadPdf(src, { updateMetadata: false });
  const fields = {
    Title: doc.getTitle(), Author: doc.getAuthor(), Subject: doc.getSubject(),
    Keywords: (doc.getKeywords() || "") || undefined,
    Creator: doc.getCreator(), Producer: doc.getProducer(),
    Created: fmt(doc.getCreationDate()), Modified: fmt(doc.getModificationDate()),
  };
  const present = Object.entries(fields).filter(([, v]) => v);
  const xmp = !!doc.catalog.get(PDFName.of("Metadata"));
  const exif = countExifImages(doc);
  log("metadata read", { fields: present.length, xmp, exif });
  return { fields: Object.fromEntries(present), xmp, exif };
}
const fmt = (d) => (d instanceof Date && !isNaN(d) ? d.toISOString().replace("T", " ").slice(0, 19) : undefined);

// JPEGs keep their own metadata (camera, software, sometimes GPS) inside the PDF.
function countExifImages(doc) {
  let n = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const dict = obj.dict;
    if (String(dict.get(PDFName.of("Subtype"))) !== "/Image") continue;
    const head = obj.contents.subarray(0, 512);
    const text = new TextDecoder("latin1").decode(head);
    if (text.includes("Exif") || text.includes("http://ns.adobe.com/xap")) n++;
  }
  return n;
}

// Called by build.js when the user asked for metadata to be removed.
export function stripDocumentMetadata(doc) {
  for (const set of ["setTitle", "setAuthor", "setSubject", "setProducer", "setCreator"]) doc[set]("");
  doc.setKeywords([]);
  const fixed = new Date("2000-01-01T00:00:00Z");   // same for every file: identifies nobody
  doc.setCreationDate(fixed);
  doc.setModificationDate(fixed);
  doc.catalog.delete(PDFName.of("Metadata"));       // the XMP block
}
