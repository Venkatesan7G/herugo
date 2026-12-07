"""The converter: turns one file into another, and keeps nothing.

Reachable only by the worker, on a network with no internet. It gets the bytes and
the extension (never a name), runs one tool in a fresh directory in RAM (/tmp is a
tmpfs), sends the result back and deletes the directory. One conversion at a time;
each tool is killed after TOOL_TIMEOUT seconds.

  POST /convert/<op>?ext=pdf&lang=eng   body: the file   →  200 result bytes
                                                           422 the tool couldn't read it
                                                           504 took too long
  GET  /health                                          →  tool versions

Standard library only; the tools are separate programs (see Dockerfile).
"""
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

TOOL_TIMEOUT = int(os.environ.get("TOOL_TIMEOUT", "240"))
# A tool's error output can quote text from the document, so it's only logged when
# you switch this on while debugging a specific failure.
DEBUG = os.environ.get("CONVERTER_DEBUG") == "1"
MAX_INPUT = 110 * 1024 * 1024
VENV_PY = os.environ.get("VENV_PY", "/opt/venv/bin/python")
TOOL_PATH = os.environ.get("TOOL_PATH", "/opt/venv/bin:/usr/bin:/bin")
OCR_LANGS = {"eng", "deu", "eng+deu"}
OFFICE = {"docx", "doc", "odt", "rtf", "txt", "xlsx", "xls", "ods", "pptx", "ppt", "odp"}
one_at_a_time = threading.Lock()

# What each kind of file really starts with. The extension comes from the sender, and
# the tools guess the format from the content: Ghostscript runs PostScript named
# ".pdf" as a program, LibreOffice opens whatever it recognises. So the content has
# to be what the extension says before any tool sees it.
ZIP = (b"PK\x03\x04",)                                  # docx, xlsx, pptx, odt, ods, odp
OLE = (b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1",)            # doc, xls, ppt
RTF = (b"{\\rtf",)
STARTS = {
    "pdf": (b"%PDF-",),
    "docx": ZIP, "xlsx": ZIP, "pptx": ZIP, "odt": ZIP, "ods": ZIP, "odp": ZIP,
    # Old extensions are often put on newer files; those are still office documents.
    "doc": OLE + ZIP + RTF, "xls": OLE + ZIP, "ppt": OLE + ZIP, "rtf": RTF,
}


def is_what_it_says(ext: str, data: bytes) -> bool:
    if ext == "txt":
        # Plain text has no signature: refuse anything binary, or that starts like
        # markup or a program, which LibreOffice or Ghostscript would interpret.
        head = data[:1024].removeprefix(b"\xef\xbb\xbf").lstrip()
        return b"\0" not in data and not head.startswith((b"<", b"%!", b"%PDF", b"{\\rtf", b"PK\x03\x04"))
    return data.startswith(STARTS.get(ext, ()))


class Refused(Exception):
    """The tool ran and said no (damaged, encrypted, not what it claims to be)."""


def log(level: str, msg: str, **fields) -> None:
    print(json.dumps({"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "level": level,
                      "logger": "converter", "msg": msg, **fields}), flush=True)


def run(cmd: list[str], work: Path) -> None:
    """Run one tool in its own process group, so a timeout kills its children too."""
    env = {"PATH": TOOL_PATH, "HOME": str(work), "TMPDIR": str(work), "LANG": "C.UTF-8",
           "OMP_THREAD_LIMIT": "2"}
    p = subprocess.Popen(cmd, cwd=work, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         start_new_session=True)
    try:
        _, err = p.communicate(timeout=TOOL_TIMEOUT)
    except subprocess.TimeoutExpired:
        os.killpg(p.pid, signal.SIGKILL)
        p.communicate()
        raise
    if p.returncode != 0:
        detail = f"{Path(cmd[0]).name} exit {p.returncode}"
        raise Refused(detail + (f": {err.decode(errors='replace')[-300:].strip()}" if DEBUG else ""))


# ---- the tools ------------------------------------------------------------------------
def ocr(src: Path, work: Path, lang: str) -> Path:
    """Searchable PDF: pages that already have text are left alone."""
    out = work / "out.pdf"
    run(["ocrmypdf", "--skip-text", "-l", lang, "--output-type", "pdf", "--optimize", "1", "--jobs", "2",
         str(src), str(out)], work)
    return out


def to_pdfa(src: Path, work: Path, lang: str) -> Path:
    """PDF/A-2b for archiving. --tesseract-timeout 0 = convert only, no OCR."""
    out = work / "out.pdf"
    run(["ocrmypdf", "--skip-text", "--tesseract-timeout", "0", "--output-type", "pdfa-2", "--optimize", "0",
         str(src), str(out)], work)
    return out


def compress(src: Path, work: Path, lang: str) -> Path:
    """Ghostscript at /ebook: images to ~150 dpi, duplicates merged. If that doesn't
    make the file smaller, the original comes back unchanged."""
    out = work / "out.pdf"
    run(["gs", "-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=pdfwrite", "-dCompatibilityLevel=1.7",
         "-dPDFSETTINGS=/ebook", "-dDetectDuplicateImages=true", f"-sOutputFile={out}", str(src)], work)
    return out if out.stat().st_size < src.stat().st_size else src


def to_word(src: Path, work: Path, lang: str) -> Path:
    """pdf2docx rebuilds paragraphs and tables (LibreOffice's PDF import gives text boxes)."""
    out = work / "out.docx"
    run([VENV_PY, "-c", "import sys; from pdf2docx import Converter as C; c = C(sys.argv[1]); "
                        "c.convert(sys.argv[2]); c.close()", str(src), str(out)], work)
    return out


def to_pdf(src: Path, work: Path, lang: str) -> Path:
    """LibreOffice, headless, with a profile of its own that is deleted with the job."""
    run(["soffice", f"-env:UserInstallation=file://{work}/profile", "--headless", "--norestore", "--nologo",
         "--nodefault", "--nolockcheck", "--convert-to", "pdf", "--outdir", str(work / "out"), str(src)], work)
    out = work / "out" / (src.stem + ".pdf")
    if not out.exists():                             # soffice can exit 0 without output
        raise Refused("soffice produced no PDF")
    return out


OPS = {
    "ocr": (ocr, {"pdf"}), "to-pdfa": (to_pdfa, {"pdf"}), "compress": (compress, {"pdf"}),
    "to-word": (to_word, {"pdf"}), "to-pdf": (to_pdf, OFFICE),
}


def versions() -> dict:
    def first_line(cmd):
        try:
            return subprocess.run(cmd, capture_output=True, text=True, timeout=30, env={"PATH": TOOL_PATH, "HOME": "/tmp"}).stdout.strip().splitlines()[0]
        except Exception as e:
            return f"missing ({type(e).__name__})"
    return {
        "ocrmypdf": first_line(["ocrmypdf", "--version"]),
        "tesseract": first_line(["tesseract", "--version"]).replace("tesseract ", ""),
        "ghostscript": first_line(["gs", "--version"]),
        "libreoffice": first_line(["soffice", "--version"]).replace("LibreOffice ", "").split(" ")[0],
        "pdf2docx": first_line([VENV_PY, "-c", "import importlib.metadata as m; print(m.version('pdf2docx'))"]),
    }


# ---- HTTP -----------------------------------------------------------------------------
class Handler(BaseHTTPRequestHandler):
    server_version = "converter"
    sys_version = ""

    def log_message(self, *args):                    # our own JSON line per job instead
        pass

    def reply(self, status: int, body: bytes, ctype: str = "application/json") -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            return self.reply(200, json.dumps({"status": "ok", "tools": TOOLS}).encode())
        self.reply(404, b'{"error": "not found"}')

    def do_POST(self):
        url = urllib.parse.urlsplit(self.path)
        q = dict(urllib.parse.parse_qsl(url.query))
        op, ext, lang = url.path.removeprefix("/convert/"), q.get("ext", "").lower(), q.get("lang", "eng")
        size = int(self.headers.get("Content-Length") or 0)
        if op not in OPS or ext not in OPS[op][1] or lang not in OCR_LANGS or not 0 < size <= MAX_INPUT:
            return self.reply(400, b'{"error": "bad request"}')
        data = self.rfile.read(size)
        if not is_what_it_says(ext, data):
            log("warning", f"{op} refused", op=op, ext=ext, result="refused", detail="content doesn't match extension")
            return self.reply(422, b'{"error": "could not convert"}')
        started = time.perf_counter()
        with one_at_a_time:
            work = Path(tempfile.mkdtemp(prefix="job-", dir="/tmp"))
            try:
                src = work / f"in.{ext}"
                src.write_bytes(data)
                del data
                out = OPS[op][0](src, work, lang).read_bytes()
                status, result, detail = 200, "done", ""
            except subprocess.TimeoutExpired:
                status, result, detail, out = 504, "timeout", f"over {TOOL_TIMEOUT}s", b'{"error": "timeout"}'
            except Refused as e:
                status, result, detail, out = 422, "refused", str(e), b'{"error": "could not convert"}'
            except Exception as e:
                status, result, detail, out = 500, "failed", type(e).__name__, b'{"error": "failed"}'
            finally:
                shutil.rmtree(work, ignore_errors=True)
        ms = round((time.perf_counter() - started) * 1000)
        log("info" if status == 200 else "warning", f"{op} {result}", op=op, ext=ext, result=result, ms=ms,
            bytes_in=size, bytes_out=len(out) if status == 200 else 0, **({"detail": detail} if detail else {}))
        self.reply(status, out, "application/octet-stream" if status == 200 else "application/json")


if __name__ == "__main__":
    TOOLS = versions()
    log("info", "converter ready", tools=TOOLS)
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
