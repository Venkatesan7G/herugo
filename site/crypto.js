// The encryption format, browser side. Pure functions on WebCrypto: no DOM, no
// network, no imports. The worker's half is app/streamcrypto.py — the two must
// agree byte for byte (tests/interop checks that).
//
//   file key     32 random bytes (processing) or derived from the link secret (shares)
//   stream       file padded with zeros to padme(size), cut into 1 MiB chunks
//   chunk i      AES-256-GCM, nonce = prefix(8) ‖ uint32_be(i), aad = [1 if last else 0]
//   meta         {name, size, type} as AES-256-GCM with a random iv, stored iv ‖ ct
//   wrapped key  ECDH P-256 with the worker's public key → HKDF-SHA256 → AES-256-GCM,
//                bound to the upload's id so it can't be replayed against another file
//
// The chunk counter stops parts being reordered, the "last" flag stops the file
// being cut short, and padding hides the exact size from the server.

export const CHUNK = 1024 * 1024;
export const PBKDF2_ROUNDS = 600_000;
const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();
const META_AAD = enc.encode("spdf1-meta");

export function randomBytes(n) {
  const out = new Uint8Array(n);
  // getRandomValues fills at most 64 KB per call
  for (let i = 0; i < n; i += 65536) globalThis.crypto.getRandomValues(out.subarray(i, i + 65536));
  return out;
}

export function b64e(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function b64d(str) {
  const s = atob(str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

// Padmé: rounds the size up so it leaks only its order of magnitude (≤12% extra).
export function padme(n) {
  if (n < 2) return Math.max(n, 1);
  const e = Math.floor(Math.log2(n));
  const s = Math.floor(Math.log2(e)) + 1;
  const step = 2 ** (e - s);
  return Math.ceil(n / step) * step;
}

const aes = (raw) => subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
function nonce(prefix, i) {
  const n = new Uint8Array(12);
  n.set(prefix);
  new DataView(n.buffer).setUint32(8, i);
  return n;
}
export const partCount = (size) => Math.max(1, Math.ceil(padme(size) / CHUNK));

// Encrypt a whole file. onPart(i, count) reports progress as chunks finish.
export async function encryptStream(rawKey, data, onPart = () => {}) {
  const key = await aes(rawKey);
  const prefix = randomBytes(8);
  const total = padme(data.length);
  const count = Math.max(1, Math.ceil(total / CHUNK));
  const parts = [];
  for (let i = 0; i < count; i++) {
    const chunk = new Uint8Array(Math.min(CHUNK, total - i * CHUNK));
    chunk.set(data.subarray(i * CHUNK, Math.min(data.length, (i + 1) * CHUNK)));
    const aad = new Uint8Array([i === count - 1 ? 1 : 0]);
    parts.push(new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: nonce(prefix, i), additionalData: aad }, key, chunk)));
    chunk.fill(0);
    onPart(i + 1, count);
  }
  return { header: b64e(prefix), parts };
}

export async function decryptStream(rawKey, header, parts, size) {
  const key = await aes(rawKey);
  const prefix = b64d(header);
  const out = new Uint8Array(parts.length * CHUNK);
  let at = 0;
  for (const [i, part] of parts.entries()) {
    const aad = new Uint8Array([i === parts.length - 1 ? 1 : 0]);
    const plain = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: nonce(prefix, i), additionalData: aad }, key, part));
    out.set(plain, at);
    at += plain.length;
  }
  if (size > at) throw new Error("The file is incomplete.");
  return out.subarray(0, size);
}

export async function encryptMeta(rawKey, meta) {
  const iv = randomBytes(12);
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: META_AAD }, await aes(rawKey), enc.encode(JSON.stringify(meta))));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  return b64e(out);
}
export async function decryptMeta(rawKey, blob) {
  const raw = b64d(blob);
  const plain = await subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: META_AAD }, await aes(rawKey), raw.subarray(12));
  return JSON.parse(new TextDecoder().decode(plain));
}

async function hkdf(ikm, info) {
  const base = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(info) }, base, 256));
}

// ---- shares -----------------------------------------------------------------
// The link carries a 32-byte secret after "#". With a passphrase, the key needs
// both: someone who only intercepts the link still can't open the file.
export async function shareKey(secret, passphrase = "", salt = null) {
  let ikm = secret;
  if (passphrase) {
    const pw = await subtle.importKey("raw", enc.encode(passphrase.normalize("NFC")), "PBKDF2", false, ["deriveBits"]);
    const stretched = new Uint8Array(await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ROUNDS }, pw, 256));
    ikm = new Uint8Array(64);
    ikm.set(secret); ikm.set(stretched, 32);
  }
  return hkdf(ikm, "spdf1-share");
}

// ---- processing on the server -------------------------------------------------
// Wrap the file key so only the worker holding the matching private key can open it.
export async function wrapForWorker(rawKey, worker, fileId) {
  const theirs = await subtle.importKey("raw", b64d(worker.pub), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const mine = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const shared = new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: theirs }, mine.privateKey, 256));
  const kek = await subtle.importKey("raw", await hkdf(shared, `spdf1-wrap:${worker.kid}`), "AES-GCM", false, ["encrypt"]);
  const iv = randomBytes(12);
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`spdf1-job:${fileId}`) }, kek, rawKey));
  const epk = new Uint8Array(await subtle.exportKey("raw", mine.publicKey));
  return { epk: b64e(epk), iv: b64e(iv), ct: b64e(ct) };
}
