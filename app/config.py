"""Settings from the environment (see .env.example); secrets from files in secrets/
(see secret() below). Nothing secret has a default."""
import os



def secret(name: str, default: str = "") -> str:
    """A secret from the file named in NAME_FILE (how compose hands them over:
    /run/secrets/…, never an environment variable), else from NAME itself (tests)."""
    path = os.environ.get(f"{name}_FILE", "")
    if path:
        with open(path, encoding="utf-8") as f:
            return f.read().strip()
    return os.environ.get(name, default)


# The URL carries no password; it comes from DB_PASSWORD(_FILE).
DATABASE_URL = os.environ.get("DATABASE_URL", "postgresql://herugo_app@localhost:5432/herugo")
DB_PASSWORD = secret("DB_PASSWORD")
DB_POOL_SIZE = int(os.environ.get("DB_POOL_SIZE", "10"))
S3_ENDPOINT = os.environ.get("S3_ENDPOINT", "http://localhost:3900")
S3_REGION = os.environ.get("S3_REGION", "garage")
S3_BUCKET = os.environ.get("S3_BUCKET", "herugo")
S3_KEY_ID = secret("S3_KEY_ID")
S3_SECRET = secret("S3_SECRET")
# Names Caddy may make certificates for. Empty = any (LAN / bare IP only).
PUBLIC_HOSTS = {h.strip().lower() for h in os.environ.get("PUBLIC_HOSTS", "").split(",") if h.strip()}

# The browser encrypts in chunks of this many bytes; each stored part is one chunk
# plus the 16-byte AES-GCM tag. Must match CHUNK in site/crypto.js.
CHUNK = 1024 * 1024
PART_MAX = CHUNK + 16
MAX_PARTS = 110                       # conversions: 100 MB after padding, with room to spare
META_MAX = 4096                       # encrypted name/size/type, base64

# ---- limits without an account (there are no accounts yet, so: everyone) ----------
# Must match ANON in site/app.js, which says them to the user before uploading.
SHARE_MAX_PARTS = 25                  # 25 MiB file = 25 parts after padding
EXPIRY_CHOICES = {"1h": 3600, "1d": 86400, "7d": 7 * 86400}
MAX_DOWNLOADS = 10
SHARES_PER_DAY_BROWSER = 2            # per first-party browser token
SHARES_PER_DAY_IP = int(os.environ.get("SHARES_PER_DAY_IP", "6"))   # per IP (IPv6: /64): a shared office still works
REPORTS_TO_BLOCK = 3                  # different visitors

# Caps that hold whatever the number of visitors. One part is about 1 MiB.
STORAGE_CAP_PARTS = int(os.environ.get("STORAGE_CAP_GB", "20")) * 1024   # everything stored at once
UPLOAD_PARTS_PER_DAY_IP = 600         # about 600 MB a day per address, shares and conversions together
JOBS_PER_DAY_IP = 40
MAX_OPEN_JOBS = 8                     # queued or running; conversions run one at a time

# Proof of work before creating an upload: the browser tries up to POW_MAX hashes
# (about half a second on a laptop). Costs a bot the same for every attempt.
POW_MAX = int(os.environ.get("POW_MAX", "100000"))
POW_TTL = 300

# How long things live.
UPLOAD_WINDOW = 30 * 60               # unfinished uploads are purged after this
LAST_DOWNLOAD_GRACE = 10 * 60         # time to finish the last allowed download
JOB_INPUT_TTL = 15 * 60               # job input is deleted after processing anyway
RESULT_TTL = 15 * 60                  # processed result waits this long for the browser
WRAPPED_KEY_TTL = 10 * 60             # a job not picked up by then cannot be decrypted
JOB_RECORD_TTL = 60 * 60
REPORT_RECORD_DAYS = 90

# Conversions run in the `converter` container (converter/), reachable only by the worker.
CONVERTER_URL = os.environ.get("CONVERTER_URL", "http://converter:8080")
JOB_TIMEOUT = 300                     # the converter stops a tool after 240 s
MAX_RESULT = 100 * 1024 * 1024        # what the browser can open
# After this a job can't still be running: its key expired or its time ran out.
JOB_STALE = WRAPPED_KEY_TTL + JOB_TIMEOUT + 120
OCR_LANGS = {"eng", "deu", "eng+deu"}
OFFICE_TYPES = ("docx", "doc", "odt", "rtf", "txt", "xlsx", "xls", "ods", "pptx", "ppt", "odp")

# Every server operation: what it takes, what comes out. The converter knows how to
# run each one (converter/server.py). Adding a tool = a line here, a function there,
# and a choice in the Convert panel.
OPS = {
    "ocr":      {"takes": ("pdf",), "ext": "pdf", "type": "application/pdf"},
    "to-word":  {"takes": ("pdf",), "ext": "docx",
                 "type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document"},
    "to-pdfa":  {"takes": ("pdf",), "ext": "pdf", "type": "application/pdf"},
    "compress": {"takes": ("pdf",), "ext": "pdf", "type": "application/pdf"},
    "to-pdf":   {"takes": OFFICE_TYPES, "ext": "pdf", "type": "application/pdf"},
}

# Requests per hour per visitor (visitor = daily-salted hash of the IP, never the IP).
RATE = {"create": 30, "part": 4000, "job": 20, "report": 10, "read": 2000, "pow": 60, "manage": 300,
        "complete": 60, "status": 3000, "key": 120}
