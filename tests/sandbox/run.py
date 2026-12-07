"""Sandbox prototype: can the editor run in <iframe sandbox="allow-scripts"> with no
network, and what can code inside it still reach? Prints one line per check.
  python3 tests/sandbox/run.py some.pdf"""
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

here = Path(__file__).parent
pdf = Path(sys.argv[1]).resolve()
server = subprocess.Popen([sys.executable, str(here / "serve.py"), "8765"], stdout=subprocess.PIPE, text=True)
time.sleep(1)
try:
    rel = "/" + str(pdf.relative_to(here.parents[1])) if pdf.is_relative_to(here.parents[1]) else None
    if not rel:
        sys.exit("put the PDF inside the repository (e.g. tests/sandbox/sample.pdf)")
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for mode in ("opaque", "origin"):
            page = browser.new_page()
            page.goto(f"http://localhost:8765/tests/sandbox/shell.html?mode={mode}&pdf={rel}")
            page.wait_for_function("window.sandboxReport", timeout=30_000)
            print(f"--- chromium {browser.version}, editor frame: {'opaque origin' if mode == 'opaque' else 'separate origin'}")
            for check, result in page.evaluate("window.sandboxReport").items():
                print(f"  {check:34} {result}")
            page.close()
        browser.close()
finally:
    server.terminate()
    out = server.communicate(timeout=5)[0]
    print("sendBeacon reached the server:", "yes" if "BEACON" in out else "no (CSP dropped it; the call still returns true)")
