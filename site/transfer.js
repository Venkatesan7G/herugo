// Talking to /api/: encrypted upload, share links, processing on the server.
// No DOM here and nothing but crypto.js imported, so it also runs in Node (tests/e2e.mjs).
// Everything that leaves this module is ciphertext; keys never go in a request.
import * as c from "./crypto.js";

let BASE = "", VISITOR = "";
export const setBase = (url) => { BASE = url; };
// A random id this browser keeps (app.js stores it), sent only so the server can
// count shares per browser per day. Not tied to anything else.
export const setVisitor = (id) => { VISITOR = id; };
const PARALLEL = 3;

async function api(path, { method = "GET", json, body, headers = {} } = {}) {
  if (VISITOR && method === "POST" && path === "/api/files") headers = { ...headers, "X-Visitor": VISITOR };
  const res = await fetch(BASE + path, {
    method, headers: json ? { "Content-Type": "application/json", ...headers } : headers,
    // "same-origin": the browser adds the invite password if the site asks for one.
    // There are no cookies.
    body: json ? JSON.stringify(json) : body, cache: "no-store", credentials: "same-origin",
  });
  if (!res.ok) {
    let msg = `The server said ${res.status}.`;
    try { msg = (await res.json()).detail ?? msg; } catch {}
    const err = new Error(typeof msg === "string" ? msg : "The request was refused.");
    err.status = res.status;
    throw err;
  }
  return res.headers.get("content-type")?.includes("json") ? res.json() : new Uint8Array(await res.arrayBuffer());
}

// Run fn(i) for i in 0..n-1, a few at a time.
async function pool(n, fn) {
  let next = 0;
  const runner = async () => { while (next < n) { const i = next++; await fn(i); } };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, n) }, runner));
}

// ---- proof of work ------------------------------------------------------------
// The server sends sha256(salt + n) for a secret n below max; we find n by trying.
// About half a second of this device's time per upload, which is what makes
// creating thousands of uploads expensive for a bot.
export async function solvePow() {
  const ch = await api("/api/pow");
  const enc = new TextEncoder(), BATCH = 1000;
  const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
  for (let n = 0; n <= ch.max; n += BATCH) {
    const hashes = await Promise.all(Array.from({ length: BATCH }, (_, i) =>
      globalThis.crypto.subtle.digest("SHA-256", enc.encode(ch.salt + (n + i)))));
    const i = hashes.findIndex((h) => hex(h) === ch.challenge);
    if (i >= 0) return { salt: ch.salt, number: n + i, sig: ch.sig };
  }
  throw new Error("The browser check could not be solved. Reload the page and try again.");
}

// ---- upload -----------------------------------------------------------------
// onProgress(fraction, stage) — stage is "encrypting" or "uploading".
async function upload(bytes, meta, rawKey, fields, onProgress) {
  const [{ header, parts }, pow] = await Promise.all([
    c.encryptStream(rawKey, bytes, (i, n) => onProgress(0.25 * (i / n), "encrypting")),
    solvePow(),
  ]);
  const made = await api("/api/files", {
    method: "POST",
    json: { ...fields, parts: parts.length, header, meta: await c.encryptMeta(rawKey, meta), pow },
  });
  const auth = { "X-Upload-Token": made.upload_token };
  let sent = 0;
  await pool(parts.length, async (i) => {
    await api(`/api/files/${made.id}/parts/${i}`, { method: "PUT", body: parts[i], headers: auth });
    parts[i] = null;                                   // let the memory go as we go
    onProgress(0.25 + 0.75 * (++sent / parts.length), "uploading");
  });
  const done = await api(`/api/files/${made.id}/complete`, { method: "POST", headers: auth });
  return { id: made.id, uploadToken: made.upload_token, manageToken: made.manage_token, expires: done.expires };
}

// Later parts don't count as downloads, so a dropped connection is worth retrying.
async function retry(fn, tries = 3) {
  for (let n = 1; ; n++) {
    try { return await fn(); }
    catch (e) {
      if (n >= tries || (e.status && e.status < 500)) throw e;
      await new Promise((ok) => setTimeout(ok, 1000 * n));
    }
  }
}

async function fetchParts(id, count, onProgress, headers = {}) {
  const parts = new Array(count);
  parts[0] = await api(`/api/files/${id}/parts/0`, { headers });   // the first part counts as the download
  let got = 1;
  onProgress(got / count);
  await pool(count - 1, async (i) => {
    parts[i + 1] = await retry(() => api(`/api/files/${id}/parts/${i + 1}`, { headers }));
    onProgress(++got / count);
  });
  return parts;
}

// ---- shares -----------------------------------------------------------------
export async function createShare(bytes, meta, { expires = "1d", maxDownloads = 10, passphrase = "" }, onProgress = () => {}) {
  const secret = c.randomBytes(32);
  const salt = passphrase ? c.randomBytes(16) : null;
  const key = await c.shareKey(secret, passphrase, salt);
  try {
    const up = await upload(bytes, meta, key, {
      kind: "share", expires, max_downloads: maxDownloads, salt: salt ? c.b64e(salt) : "",
    }, onProgress);
    return { ...up, secret: c.b64e(secret) };
  } finally { key.fill(0); }
}

export const shareInfo = (id) => api(`/api/files/${encodeURIComponent(id)}`);

// Decrypting the name first means a wrong passphrase fails before any download is used up.
export async function unlockShare(info, secret, passphrase = "") {
  if (info.salt && !passphrase) throw Object.assign(new Error("This file needs its passphrase."), { needsPassphrase: true });
  const key = await c.shareKey(c.b64d(secret), passphrase, info.salt ? c.b64d(info.salt) : null);
  try { return { key, meta: await c.decryptMeta(key, info.meta) }; }
  catch { key.fill(0); throw new Error(info.salt ? "Wrong passphrase, or the link is damaged." : "The key in this link doesn't fit. Check that the whole link was copied."); }
}

// The key is wiped only after success, so a failed download can be tried again.
export async function openShare(id, info, unlocked, onProgress = () => {}) {
  const parts = await fetchParts(id, info.parts, onProgress);
  const bytes = await c.decryptStream(unlocked.key, info.header, parts, unlocked.meta.size);
  unlocked.key.fill(0);
  return bytes;
}

// ---- the sender's side --------------------------------------------------------
// The manage token proves you made the share: see its downloads, delete it. It is
// in the manage link after "#" (never sent as part of the address), and the server
// keeps only its hash.
export const deleteShare = (id, manageToken) =>
  api(`/api/files/${encodeURIComponent(id)}`, { method: "DELETE", headers: { "X-Manage-Token": manageToken } });
export const manageInfo = (id, manageToken) =>
  api(`/api/files/${encodeURIComponent(id)}/manage`, { headers: { "X-Manage-Token": manageToken } });
export const reportShare = (id, reason) =>
  api(`/api/files/${encodeURIComponent(id)}/report`, { method: "POST", json: { reason } });

// The key goes after "#": browsers never send that part of a link to any server.
// "Split" gives the link and the key separately, to send over two different channels.
export function shareLink(origin, id, secret, split = false) {
  return split ? { link: `${origin}/#s=${id}`, key: secret } : { link: `${origin}/#s=${id}.${secret}` };
}
export function parseShareHash(hash) {
  const m = /^#s=([A-Za-z0-9_-]{8,64})(?:\.([A-Za-z0-9_-]{43}))?$/.exec(hash || "");
  return m ? { id: m[1], secret: m[2] ?? null } : null;
}
// Manage link: id, manage token, and the share key so the page can show the file
// name and hand out the share link again. For the sender only.
export const manageLink = (origin, id, token, secret) => `${origin}/#m=${id}.${token}.${secret}`;
export function parseManageHash(hash) {
  const m = /^#m=([A-Za-z0-9_-]{8,64})\.([A-Za-z0-9_-]{22,64})\.([A-Za-z0-9_-]{43})$/.exec(hash || "");
  return m ? { id: m[1], token: m[2], secret: m[3] } : null;
}

// ---- processing on the server ---------------------------------------------------
// A fresh key for this one job, wrapped so only the worker can open it.
// onProgress(fraction, stage): "encrypting" | "uploading" | "queued" | "working" | "downloading"
export async function processOnServer(bytes, meta, { op = "ocr", lang = "eng" }, onProgress = () => {}) {
  const worker = await api("/api/process/key");
  const key = c.randomBytes(32);
  try {
    const up = await upload(bytes, meta, key, { kind: "job" }, (f, s) => onProgress(f * 0.4, s));
    const wrapped = await c.wrapForWorker(key, worker, up.id);
    const job = await api("/api/jobs", {
      method: "POST", headers: { "X-Upload-Token": up.uploadToken },
      json: { file_id: up.id, op, lang, kid: worker.kid, wrapped },
    });
    const started = Date.now();
    let st;
    for (;;) {
      st = await api(`/api/jobs/${job.id}`);
      if (st.status === "done" || st.status === "failed") break;
      onProgress(st.status === "working" ? 0.6 : 0.45, st.status);
      if (Date.now() - started > 7 * 60_000) throw new Error("Processing is taking too long. Try again later.");
      await new Promise((ok) => setTimeout(ok, 1500));
    }
    if (st.status === "failed") throw new Error(st.error || "Processing failed.");
    // The result is only handed out with the same upload token.
    const auth = { "X-Upload-Token": up.uploadToken };
    const info = await api(`/api/files/${st.result}`, { headers: auth });
    const outMeta = await c.decryptMeta(key, info.meta);
    const parts = await fetchParts(st.result, info.parts, (f) => onProgress(0.8 + 0.2 * f, "downloading"), auth);
    return { bytes: await c.decryptStream(key, info.header, parts, outMeta.size), meta: outMeta, resultId: st.result };
  } finally { key.fill(0); }
}
