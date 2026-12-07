"""Serves the repository for the sandbox prototype, with the headers a real
deployment would need: the frame gets a CSP without any network access, and
the modules it imports carry CORS headers (an opaque origin needs them)."""
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
TAIL = "img-src blob: data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'"
CSP = {
    # opaque origin: 'self' matches nothing, so the host is named; no network at all
    "opaque": "default-src 'none'; script-src {origin} 'wasm-unsafe-eval'; worker-src blob:; connect-src 'none'; " + TAIL,
    # own origin: that origin serves static files only, so 'self' can't reach the API
    "origin": f"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; {TAIL}",
}


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".mjs": "text/javascript", ".js": "text/javascript"}

    def end_headers(self):
        if self.path.startswith("/tests/sandbox/frame.html"):
            csp = CSP["origin" if "mode=origin" in self.path else "opaque"]
            self.send_header("Content-Security-Policy", csp.replace("{origin}", "http://" + self.headers.get("Host", "")))
        if self.path.endswith((".js", ".mjs")):
            self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.path == "/api/health" and self.headers.get("Host", "").startswith("localhost"):
            self.send_response(200); self.end_headers(); self.wfile.write(b"ok"); return
        super().do_GET()

    def do_POST(self):                     # sendBeacon lands here if it gets through
        self.send_response(204); self.end_headers()
        print("BEACON RECEIVED", self.path, flush=True)


ThreadingHTTPServer(("127.0.0.1", PORT), partial(Handler, directory=str(ROOT))).serve_forever()
