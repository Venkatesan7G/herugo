// Node side of the interop test: run by tests/test_interop.py.
import * as c from "../site/crypto.js";
import { readFileSync, writeFileSync } from "node:fs";
const [mode, path] = process.argv.slice(2);
if (mode === "make") {
  const w = JSON.parse(readFileSync(path + ".worker.json"));
  const out = {};
  for (const size of [0, 1, 5, 1048576, 1048577, 3 * 1048576 + 123]) {
    const key = c.randomBytes(32);
    const data = c.randomBytes(size);
    const { header, parts } = await c.encryptStream(key, data);
    out[size] = { key: c.b64e(key), header, parts: parts.map(c.b64e), data: c.b64e(data),
      meta: await c.encryptMeta(key, { name: "ä.pdf", size, type: "application/pdf" }),
      wrapped: await c.wrapForWorker(key, w, "FILE" + size) };
  }
  writeFileSync(path, JSON.stringify(out));
} else {
  const cases = JSON.parse(readFileSync(path));
  for (const k of cases) {
    const key = c.b64d(k.key);
    const bytes = await c.decryptStream(key, k.header, k.parts.map(c.b64d), k.size);
    if (c.b64e(bytes) !== k.data) throw new Error("stream mismatch " + k.size);
    const m = await c.decryptMeta(key, k.meta);
    if (m.size !== k.size) throw new Error("meta mismatch");
    if (c.padme(k.size) !== k.padme) throw new Error("padme mismatch " + k.size);
    // Tampering must fail: drop the last part, swap two parts.
    if (k.parts.length > 1) {
      for (const bad of [k.parts.slice(0, -1), [k.parts[1], k.parts[0], ...k.parts.slice(2)]]) {
        let ok = false;
        try { await c.decryptStream(key, k.header, bad.map(c.b64d), 0); ok = true; } catch {}
        if (ok) throw new Error("tampering was not detected");
      }
    }
  }
  console.log("node decrypted", cases.length, "python streams");
}
