// End-to-end against a running stack: node tests/e2e.mjs https://127.0.0.1:8443 scan.pdf
// DIRECT=http://127.0.0.1:10007 (the app without Caddy) enables the tests that need a
// different client address per request. SKIP_OPS=compress,to-pdfa skips conversions
// whose tools aren't installed on a developer machine.
import * as t from "../site/transfer.js";
import { readFileSync } from "node:fs";
const [base, scanPath] = process.argv.slice(2);
const DIRECT = process.env.DIRECT, SKIP = new Set((process.env.SKIP_OPS || "").split(",").filter(Boolean));
t.setBase(base);
// AUTH=user:password when the site is behind the invite gate. A browser adds this
// itself; Node's fetch has to be told.
const plain = globalThis.fetch;
const AUTH = process.env.AUTH ? "Basic " + Buffer.from(process.env.AUTH).toString("base64") : "";
if (AUTH) globalThis.fetch = (url, opts = {}) => plain(url, String(url).startsWith(base)
  ? { ...opts, headers: { ...opts.headers, Authorization: AUTH } } : opts);
const assert = (ok, msg) => { if (!ok) throw new Error("FAIL: " + msg); console.log("ok -", msg); };
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const expectErr = async (p, status, msg) => { try { await p; assert(false, msg); } catch (e) { if (e.message.startsWith("FAIL")) throw e; assert(e.status === status || (status === undefined && e.message), `${msg} (${e.status ?? ""} ${e.message})`); } };
const visitor = (c) => c.repeat(32);

const data = new Uint8Array(2_500_123).map((_, i) => (i * 31) & 255);
const meta = { name: "contract.pdf", size: data.length, type: "application/pdf" };
t.setVisitor(visitor("a"));

// 0. the edge: the invite gate and what is never public
if (AUTH) {
  for (const path of ["/", "/app.js", "/api/pow", "/api/health"]) assert((await plain(base + path)).status === 401, `${path} needs the invite password`);
  assert((await plain(base + "/api/files", { method: "POST" })).status === 401, "uploading needs the invite password");
  for (const path of ["/imprint.html", "/privacy.html", "/.well-known/security.txt"]) assert((await plain(base + path)).status === 200, `${path} is public`);
  assert((await plain(base + "/", { headers: { Authorization: "Basic " + Buffer.from("herugo:wrong").toString("base64") } })).status === 401, "a wrong password is refused");
}
assert((await fetch(base + "/api/tls-ok?domain=example.com")).status === 404, "the certificate check is not public");

// 1. share, open, compare
let stages = new Set();
const s = await t.createShare(data, meta, { expires: "1h", maxDownloads: 2 }, (f, st) => stages.add(st));
assert(stages.has("encrypting") && stages.has("uploading"), "progress reported for both stages (proof of work solved)");
const { link } = t.shareLink("https://x", s.id, s.secret);
const parsed = t.parseShareHash(new URL(link).hash);
assert(parsed.id === s.id && parsed.secret === s.secret, "link round-trips through parseShareHash");
let info = await t.shareInfo(s.id);
assert(info.downloads_left === 2 && info.parts === 3, "info: 2 downloads left, 3 parts (padded)");
let un = await t.unlockShare(info, s.secret);
assert(un.meta.name === "contract.pdf", "file name decrypted in the browser");
let got = await t.openShare(s.id, info, un);
assert(same(got, data), "downloaded bytes identical");

// 2. wrong key never uses a download
await expectErr(t.unlockShare(info, "A".repeat(43)), undefined, "wrong key rejected before downloading");
info = await t.shareInfo(s.id);
assert(info.downloads_left === 1, "failed unlock did not count as a download");

// 3. manage link: the sender sees the count; a wrong token sees nothing
const ml = t.parseManageHash(new URL(t.manageLink("https://x", s.id, s.manageToken, s.secret)).hash);
assert(ml.id === s.id && ml.token === s.manageToken && ml.secret === s.secret, "manage link round-trips");
await expectErr(t.manageInfo(s.id, "x".repeat(32)), 403, "manage info with a wrong token refused");
let mi = await t.manageInfo(s.id, s.manageToken);
assert(mi.state === "ready" && mi.downloads === 1 && mi.max_downloads === 2, `manage info: ${mi.downloads}/${mi.max_downloads} downloads`);

// 4. last download, then the link is spent
un = await t.unlockShare(info, s.secret);
got = await t.openShare(s.id, info, un);
assert(same(got, data), "second (last) download identical");
await expectErr(t.openShare(s.id, info, await t.unlockShare(info, s.secret)), 410, "third download refused");

// 5. passphrase (second share of this browser today)
const p = await t.createShare(data.subarray(0, 1000), { ...meta, size: 1000 }, { passphrase: "correct horse" });
const pinfo = await t.shareInfo(p.id);
await expectErr(t.unlockShare(pinfo, p.secret), undefined, "passphrase required");
await expectErr(t.unlockShare(pinfo, p.secret, "wrong"), undefined, "wrong passphrase rejected");
const pu = await t.unlockShare(pinfo, p.secret, "correct horse");
assert(same(await t.openShare(p.id, pinfo, pu), data.subarray(0, 1000)), "passphrase share opens");

// 6. limits without an account
await expectErr(t.createShare(data.subarray(0, 10), { ...meta, size: 10 }, {}), 429, "third share from one browser in a day refused");
t.setVisitor(visitor("b"));
await expectErr(t.createShare(data.subarray(0, 10), { ...meta, size: 10 }, { expires: "30d" }), 422, "30-day expiry refused");
await expectErr(t.createShare(data.subarray(0, 10), { ...meta, size: 10 }, { maxDownloads: 50 }), 422, "50 downloads refused");
const big = new Uint8Array(26 * 1024 * 1024);
await expectErr(t.createShare(big, { ...meta, size: big.length }, {}), 413, "26 MB share refused");
const noPow = await fetch(base + "/api/files", { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ kind: "share", parts: 1, header: "AAAAAAAAAAA", meta: "x".repeat(20) }) });
assert(noPow.status === 422, `upload without proof of work refused (${noPow.status})`);

// 7. delete: wrong token refused, right token deletes, link then 404
await expectErr(t.deleteShare(p.id, "nope"), 403, "delete with wrong token refused");
const del = await t.deleteShare(p.id, p.manageToken);
assert(del.deleted, "deleted with the manage token");
await expectErr(t.shareInfo(p.id), 404, "deleted link is gone");
await expectErr(t.manageInfo(p.id, p.manageToken), 404, "manage link says it's gone");

// 8. reports: one person three times doesn't take a link down; three people do
const r = await t.createShare(data.subarray(0, 10), { ...meta, size: 10 }, {});
for (let i = 0; i < 3; i++) await t.reportShare(r.id, "malware");
assert((await t.shareInfo(r.id)).parts === 1, "three reports from one visitor: link still up");
if (DIRECT) {
  for (const ip of ["198.51.100.7", "203.0.113.9"]) {
    await fetch(`${DIRECT}/api/files/${r.id}/report`, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": ip },
      body: JSON.stringify({ reason: "phishing" }) });
  }
  await expectErr(t.shareInfo(r.id), 410, "reports from three visitors take it down");
  mi = await t.manageInfo(r.id, r.manageToken);
  assert(mi.state === "blocked" && mi.reports === 3, "manage link shows the takedown");
}

// 9. processing on the server: OCR, then convert the result
const scan = new Uint8Array(readFileSync(scanPath));
stages = new Set();
const out = await t.processOnServer(scan, { name: "scan.pdf", size: scan.length, type: "application/pdf" }, { lang: "eng" }, (f, st) => stages.add(st));
assert(out.meta.name === "scan-ocr.pdf", `result named by the worker: ${out.meta.name}`);
await expectErr(t.shareInfo(out.resultId), 403, "a conversion result can't be fetched without the upload token");
const text = new TextDecoder("latin1").decode(out.bytes);
assert(text.startsWith("%PDF-"), `OCR result is a PDF (${out.bytes.length} bytes); stages: ${[...stages].join(",")}`);
const docx = await t.processOnServer(out.bytes, { name: "scan.pdf", size: out.bytes.length, type: "application/pdf" }, { op: "to-word" });
assert(docx.meta.name === "scan.docx" && docx.bytes[0] === 0x50 && docx.bytes[1] === 0x4b, `PDF → Word: ${docx.meta.name}, ${docx.bytes.length} bytes, is a zip (docx)`);
const back = await t.processOnServer(docx.bytes, { name: "scan.docx", size: docx.bytes.length, type: docx.meta.type }, { op: "to-pdf" });
assert(back.meta.name === "scan.pdf" && new TextDecoder().decode(back.bytes.subarray(0, 5)) === "%PDF-", "Word → PDF");
for (const op of ["compress", "to-pdfa"]) {
  if (SKIP.has(op)) { console.log(`skip - ${op} (SKIP_OPS)`); continue; }
  const res = await t.processOnServer(out.bytes, { name: "scan.pdf", size: out.bytes.length, type: "application/pdf" }, { op });
  assert(res.meta.name === `scan-${op}.pdf`, `${op}: ${out.bytes.length} → ${res.bytes.length} bytes`);
}
await expectErr(t.processOnServer(docx.bytes, { name: "scan.docx", size: docx.bytes.length, type: "x" }, { op: "ocr" }), undefined, "wrong input type refused by the worker");
import("node:fs").then((fs) => fs.writeFileSync("/tmp/ocr-out.pdf", out.bytes));
console.log("ALL PASSED");
