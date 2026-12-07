# Editor sandbox: prototype and result

**Question.** Can the editor (pdf.js, pdf-lib, our tools, i.e. all the code that
sees decrypted documents) run in a sandboxed frame with no network, so that a
compromised library can't send a document anywhere?

**Run it.** `python3 tests/make_scan.py tests/sandbox/sample.pdf && python3 tests/sandbox/run.py tests/sandbox/sample.pdf` (Playwright,
Chromium). `shell.html` plays the page that holds keys and talks to the API;
`frame.html` plays the editor. It renders a PDF, then tries every way out it can.

## Result (Chromium 141)

| | today (one page) | sandbox, opaque origin | sandbox, separate origin |
|---|---|---|---|
| pdf.js renders | yes | yes, **with a patched worker** | yes, unmodified |
| fetch / XHR / WebSocket / beacon to other sites | blocked (CSP) | blocked | blocked |
| fetch to our own API (could upload plaintext) | **allowed** | blocked | blocked |
| navigate the top page (`location = "https://evil/?d=…"`) | **allowed** | blocked | blocked |
| open a window | **allowed** | blocked | blocked |
| read the share keys, saved links, manage tokens | **allowed** | blocked | blocked (own, empty storage) |
| WebRTC (ICE to an attacker's STUN server) | **allowed** | **allowed** | **allowed** |

"Today" is the current single page with `connect-src 'self'`; the checks in the
last two columns are what `run.py` prints.

## What it means

- The sandbox closes the channels today's CSP can't: **navigation** (CSP has no
  `navigate-to` any more, so any script on our page can send data out in a URL),
  popups, reaching our own API, and reading keys and tokens in the page.
- **WebRTC stays open in every variant.** Browsers don't let a page or a frame turn
  it off (the CSP `webrtc` directive isn't implemented in Chromium). Deleting
  `RTCPeerConnection` before any library loads makes it harder, not impossible.
- **Opaque origin** (`sandbox="allow-scripts"`) needs the pdf.js worker edited on the
  fly: a module worker from a `blob:` URL fails there, so the worker's `export` line
  is removed and `import.meta.url` replaced. That's an edit to a vendored library on
  every update, and it'll break silently when pdf.js changes.
- **A separate origin** (e.g. `edit.herugo.com`, `sandbox="allow-scripts allow-same-origin"`)
  avoids that: normal module workers, no patching, same protections. `allow-same-origin`
  is safe there because the frame's origin isn't the page's. The editor origin serves
  static files only, so `connect-src 'self'` reaches nothing that stores data. Cost:
  one more hostname and certificate, and one more Caddy site block.

## Recommendation

Do it, with the **separate-origin** variant, as its own piece of work: it means
splitting `site/app.js` into a shell (keys, network, links) and an editor (everything
that touches pages), talking over `postMessage` with transferred buffers (no copies).
Expect about a week, most of it moving UI code. Until then, what protects the
document is what exists now: no third-party scripts, every script hash-pinned,
`connect-src 'self'`, and two libraries fewer than before (signature_pad and
SortableJS were replaced by `draw.js` and `reorder.js`).
