"""Image build step (caddy.Dockerfile), not run on the server by hand.

Pins every script the page runs to its hash, so the browser refuses a file that
changed after the build:

  1. writes the SHA-384 of the pdf.js worker and of its WebAssembly decoders into
     site/viewer.js (the page checks those bytes before the worker runs them)
  2. adds <link rel="modulepreload" integrity="sha384-…"> for every module and an
     integrity attribute on the entry script and the stylesheet in index.html.
     Modules load once per URL, so later imports get the verified copy.

After this, the hash of index.html alone stands for the whole front end; the build
prints it, and a future verifier only has to compare that one value.

  python3 scripts/integrity.py <site dir>
"""
import base64
import hashlib
import json
import re
import sys
from pathlib import Path


def sri(path: Path) -> str:
    return "sha384-" + base64.b64encode(hashlib.sha384(path.read_bytes()).digest()).decode()


def main(site: Path) -> None:
    worker = site / "vendor/pdfjs/pdf.worker.mjs"
    viewer = site / "viewer.js"
    text = viewer.read_text()
    if "%%WORKER_SHA384%%" not in text:
        sys.exit("viewer.js has no %%WORKER_SHA384%% placeholder: already built?")
    wasm = {p.name: sri(p).removeprefix("sha384-") for p in sorted((site / "vendor/pdfjs/wasm").glob("*.wasm"))}
    text = text.replace('"%%WASM_SHA384%%"', json.dumps(wasm))
    viewer.write_text(text.replace("%%WORKER_SHA384%%", sri(worker).removeprefix("sha384-")))

    # The page's module graph: our modules plus the two libraries they import.
    modules = sorted(p for p in site.glob("*.js") if p.name != "app.js")
    modules += [site / "vendor/pdf-lib.esm.min.js", site / "vendor/pdfjs/pdf.mjs"]
    html = (site / "index.html").read_text()
    entry = '<script type="module" src="app.js"></script>'
    style = '<link rel="stylesheet" href="style.css">'
    if entry not in html or style not in html:
        sys.exit("index.html: entry script or stylesheet tag not found")
    preload = "\n  ".join(f'<link rel="modulepreload" href="{m.relative_to(site).as_posix()}" integrity="{sri(m)}">'
                          for m in modules)
    html = html.replace(style, f'<link rel="stylesheet" href="style.css" integrity="{sri(site / "style.css")}">')
    html = html.replace(entry, f'{preload}\n  <script type="module" src="app.js" integrity="{sri(site / "app.js")}"></script>')
    (site / "index.html").write_text(html)
    # The text pages (imprint, privacy) run no script; their stylesheet is pinned too.
    for page in site.glob("*.html"):
        if page.name != "index.html":
            page.write_text(page.read_text().replace(style, f'<link rel="stylesheet" href="style.css" integrity="{sri(site / "style.css")}">'))

    unpinned = {p.name for p in site.glob("*.js")} - {m.name for m in modules} - {"app.js"}
    if unpinned or re.search(r'<script(?![^>]*integrity)[^>]*src=', html):
        sys.exit(f"unpinned scripts: {unpinned or 'a <script src> without integrity'}")
    print(f"pinned {len(modules) + 2} files, the worker and {len(wasm)} decoders; index.html {sri(site / 'index.html')}")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
