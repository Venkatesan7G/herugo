// Developer tool, run on your machine when updating a library (never on the server):
//   npm ci --ignore-scripts && node scripts/vendor.mjs
// Copies the exact library files the site needs from node_modules into site/vendor/,
// which is committed. The images are then built from the repository alone: no npm,
// no Node, and every byte the browser runs can be read in git and diffed on update.
// site/vendor/SOURCES.txt records where each file came from and its sha256.
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative } from "node:path";

const out = "site/vendor";
rmSync(out, { recursive: true, force: true });

// pdf-lib here is @cantoo/pdf-lib, a maintained fork with the same API plus
// password encryption/decryption, which plain pdf-lib does not have.
// pdf.js "legacy" build: same code, transpiled so it runs on browsers from the last
// ~2 years, not only the newest ones. It isn't minified, so it reads fine in DevTools
// without its source maps (7 MB we'd otherwise commit on every update). pdf-lib is
// minified, so its map comes along.
const files = {
  "node_modules/@cantoo/pdf-lib/dist/pdf-lib.esm.min.js": "pdf-lib.esm.min.js",
  "node_modules/@cantoo/pdf-lib/dist/pdf-lib.esm.min.js.map": "pdf-lib.esm.min.js.map",
  "node_modules/pdfjs-dist/legacy/build/pdf.mjs": "pdfjs/pdf.mjs",
  "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs": "pdfjs/pdf.worker.mjs",
  // Instrument Sans, self-hosted: no Google Fonts, no third party at runtime.
  "node_modules/@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2": "sans.woff2",
};
const dirs = {
  "node_modules/pdfjs-dist/wasm": "pdfjs/wasm",
  "node_modules/pdfjs-dist/cmaps": "pdfjs/cmaps",
  "node_modules/pdfjs-dist/standard_fonts": "pdfjs/standard_fonts",
};
mkdirSync(`${out}/pdfjs`, { recursive: true });
for (const [src, dst] of Object.entries(files)) cpSync(src, `${out}/${dst}`);
for (const [src, dst] of Object.entries(dirs)) cpSync(src, `${out}/${dst}`, { recursive: true });
// Not shipped: the JavaScript fallbacks for the image decoders (the page only lets
// the hash-checked WebAssembly run, site/viewer.js) and pdf.js's sandbox for
// JavaScript inside PDFs (we never run it).
for (const f of readdirSync(`${out}/pdfjs/wasm`)) {
  if (/_nowasm_fallback\.js$|^quickjs-eval\./.test(f)) rmSync(`${out}/pdfjs/wasm/${f}`);
}

const pkg = (name) => JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8")).version;
const walk = (d) => readdirSync(d).flatMap((f) => statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]);
const sums = walk(out).sort().map((f) => `${createHash("sha256").update(readFileSync(f)).digest("hex")}  ${relative(out, f)}`);
writeFileSync(`${out}/SOURCES.txt`, [
  "# Copied by scripts/vendor.mjs from these npm packages (package-lock.json has their integrity hashes):",
  `#   pdfjs-dist ${pkg("pdfjs-dist")}, @cantoo/pdf-lib ${pkg("@cantoo/pdf-lib")}, @fontsource-variable/instrument-sans ${pkg("@fontsource-variable/instrument-sans")}`,
  "# sha256 of every file, so a review can confirm nothing changed by hand:",
  ...sums, "",
].join("\n"));
console.log(`site/vendor/ ready: ${sums.length} files`);
