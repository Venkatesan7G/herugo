// Runs inside the sandbox. Gets PDF bytes (and the pdf.js worker's bytes) from the
// parent by postMessage, renders page 1, and reports what it could and couldn't do.
import * as pdfjs from "../../site/vendor/pdfjs/pdf.mjs";

const MODE = new URLSearchParams(location.search).get("mode") || "opaque";
const report = {};
const tryIt = async (name, fn) => {
  try { report[name] = "allowed: " + String(await fn()).slice(0, 80); }
  catch (e) { report[name] = "blocked: " + (e?.name || "") + " " + String(e?.message || e).slice(0, 80); }
};

addEventListener("message", async ({ data }) => {
  if (data.type !== "open") return;
  const t0 = performance.now();
  if (MODE === "opaque") {
    // Opaque origin: the worker can't be fetched from here (connect-src 'none'), a
    // cross-origin worker URL is refused, and a module worker from a blob: URL fails
    // (Chromium). So the parent sends the worker's bytes, the one "export" line is
    // dropped, import.meta.url (used by the wasm image decoders) is pointed at the
    // real file, and it runs as a classic worker. All edits to a vendored library.
    const code = new TextDecoder().decode(data.worker)
      .replace(/^export \{ WorkerMessageHandler \};$/m, "")
      .replaceAll("import.meta.url", JSON.stringify(data.origin + "/site/vendor/pdfjs/pdf.worker.mjs"));
    pdfjs.GlobalWorkerOptions.workerPort = new Worker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
  } else {
    // Separate origin: an ordinary module worker from our own static files.
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("../../site/vendor/pdfjs/pdf.worker.mjs", import.meta.url).href;
  }
  await tryIt("render page 1", async () => {
    const doc = await pdfjs.getDocument({ data: data.pdf, isEvalSupported: false }).promise;
    const page = await doc.getPage(1);
    const vp = page.getViewport({ scale: 1 });
    const c = document.getElementById("c");
    c.width = vp.width; c.height = vp.height;
    await page.render({ canvasContext: c.getContext("2d"), viewport: vp }).promise;
    return `${doc.numPages} page(s), ${Math.round(performance.now() - t0)} ms`;
  });

  // Every way out we can think of, to someone else's server or to ours.
  const ours = data.origin + "/api/health";
  await tryIt("fetch to our server", () => fetch(ours).then((r) => r.status));
  await tryIt("fetch to another server", () => fetch("https://example.com/").then((r) => r.status));
  await tryIt("XMLHttpRequest", () => new Promise((ok, no) => { const x = new XMLHttpRequest(); x.open("GET", ours); x.onload = () => ok(x.status); x.onerror = () => no(new Error("error event")); x.send(); }));
  await tryIt("WebSocket", () => new Promise((ok, no) => { const w = new WebSocket("wss://example.com/"); w.onopen = () => ok("open"); w.onerror = () => no(new Error("error event")); setTimeout(() => no(new Error("no connection in 3 s")), 3000); }));
  await tryIt("sendBeacon (see the server line)", () => { const r = navigator.sendBeacon(ours, "x"); if (!r) throw new Error("returned false"); return r; });
  await tryIt("image from another server", () => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok("loaded"); i.onerror = () => no(new Error("error event")); i.src = "https://example.com/x.png"; }));
  await tryIt("navigate the top page", () => { top.location.href = "https://example.com/"; return "no exception"; });
  await tryIt("open a window", () => { const w = window.open("https://example.com/"); if (!w) throw new Error("window.open returned null"); return "opened"; });
  await tryIt("read the parent page", () => top.document.title);
  await tryIt("read localStorage (saved links)", () => localStorage.length);
  await tryIt("WebRTC peer connection", () => new Promise((ok, no) => {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.example.com:3478" }] });
    pc.createDataChannel("x");
    pc.onicecandidate = (e) => { if (e.candidate) ok("gathering ICE candidates: " + e.candidate.type); };
    pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(no);
    setTimeout(() => no(new Error("no ICE candidates in 3 s")), 3000);
  }));
  parent.postMessage({ type: "report", report }, "*");
});
parent.postMessage({ type: "ready" }, "*");
