"""/api/ — everything the browser can ask the server.

The server only ever receives ciphertext and never a key it can use: share keys
live in the link after "#", which browsers never send; job keys arrive wrapped to
the worker's public key, which only the worker process can open.
"""
import datetime
import hashlib
import hmac
import ipaddress
import logging
import re
import secrets
import time

import psycopg
from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from . import config, db, obs, store

router = APIRouter(prefix="/api")
log = logging.getLogger("herugo.api")
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{22,64}$")


# ---- who is asking (without storing who) ---------------------------------------------
_salt: tuple[datetime.date, str] | None = None


def daily_salt() -> str:
    """Replaced every day (UTC) and yesterday's is deleted, so today's counters can't
    be linked to yesterday's. Shared by every app process through the database."""
    global _salt
    today = datetime.datetime.now(datetime.timezone.utc).date()
    if not _salt or _salt[0] != today:
        db.run("INSERT INTO salts (day, salt) VALUES (%s, %s) ON CONFLICT DO NOTHING", (today, secrets.token_hex(16)))
        _salt = (today, db.one("SELECT salt FROM salts WHERE day = %s", (today,))["salt"])
    return _salt[1]


def client_ip(request: Request) -> str:
    """Caddy puts the real address in X-Forwarded-For. An IPv6 /64 counts as one
    address: that's what one household or phone gets."""
    ip = (request.headers.get("x-forwarded-for") or "").split(",")[0].strip() or (request.client.host if request.client else "?")
    try:
        addr = ipaddress.ip_address(ip)
        return str(ipaddress.ip_network(f"{addr}/64", strict=False).network_address) if addr.version == 6 else str(addr)
    except ValueError:
        return ip


def _hash(kind: str, value: str) -> str:
    return hashlib.sha256(f"{daily_salt()}:{kind}:{value}".encode()).hexdigest()[:24]


def visitor(request: Request) -> str:
    """A daily-salted hash of the IP; only ever a counter key, never stored with a file."""
    return _hash("ip", client_ip(request))


def browser(request: Request) -> str | None:
    """A random id the browser keeps in localStorage and sends as X-Visitor, used only
    to count shares per day. Clearing it gives a few more shares, until the IP limit."""
    token = request.headers.get("x-visitor", "")
    return _hash("browser", token) if TOKEN_RE.match(token) else None


def bump(key: str, window: int, ttl: int, by: int = 1) -> int:
    row = db.one("INSERT INTO counters (key, window_, count, expires) VALUES (%s, %s, %s, now() + make_interval(secs => %s)) "
                 "ON CONFLICT (key, window_) DO UPDATE SET count = counters.count + excluded.count RETURNING count",
                 (key, window, by, ttl))
    return row["count"]


def limit(request: Request, bucket: str) -> None:
    hour = int(time.time() // 3600)
    if bump(f"{bucket}:{visitor(request)}", hour, 3700) > config.RATE[bucket]:
        obs.RATE_LIMITED.labels(bucket).inc()
        raise HTTPException(429, "Too many requests. Try again later.")


def share_quota(request: Request) -> None:
    day = int(time.time() // 86400)
    who = browser(request)
    if who and bump(f"share-b:{who}", day, 90000) > config.SHARES_PER_DAY_BROWSER or \
            bump(f"share-ip:{visitor(request)}", day, 90000) > config.SHARES_PER_DAY_IP:
        obs.RATE_LIMITED.labels("share-day").inc()
        raise HTTPException(429, f"Without an account you can create {config.SHARES_PER_DAY_BROWSER} share links a day. "
                                 "Try again tomorrow.")


def daily(request: Request, bucket: str, most: int, by: int, message: str) -> None:
    """A per-address allowance for the day."""
    if bump(f"{bucket}:{visitor(request)}", int(time.time() // 86400), 90000, by) > most:
        obs.RATE_LIMITED.labels(bucket).inc()
        raise HTTPException(429, message)


def room_for(parts: int) -> None:
    """Stop before the disk fills, however many addresses the uploads come from."""
    stored = db.one("SELECT coalesce(sum(parts), 0)::bigint AS n FROM files")["n"]
    if stored + parts > config.STORAGE_CAP_PARTS:
        obs.RATE_LIMITED.labels("storage-full").inc()
        raise HTTPException(503, "The server is full right now. Try again later.")


# ---- proof of work ------------------------------------------------------------------
# Same idea as Altcha: the server picks a secret number, sends its hash; the browser
# finds the number by trying them all. Signed, so the server keeps no state until
# a solution is used (then it's recorded, so it works once).
_pow_secret: bytes | None = None


def pow_secret() -> bytes:
    global _pow_secret
    if _pow_secret is None:
        _pow_secret = db.one("SELECT value FROM settings WHERE name = 'pow_secret'")["value"].encode()
    return _pow_secret


def _pow_sig(challenge: str) -> str:
    return hmac.new(pow_secret(), challenge.encode(), "sha256").hexdigest()


@router.get("/pow")
def pow_challenge(request: Request) -> dict:
    limit(request, "pow")
    salt = f"{secrets.token_hex(12)}.{int(time.time()) + config.POW_TTL}"
    challenge = hashlib.sha256(f"{salt}{secrets.randbelow(config.POW_MAX)}".encode()).hexdigest()
    return {"salt": salt, "challenge": challenge, "max": config.POW_MAX, "sig": _pow_sig(challenge)}


class Pow(BaseModel):
    salt: str = Field(max_length=64)
    number: int = Field(ge=0, le=10_000_000)
    sig: str = Field(max_length=64)


def check_pow(p: Pow) -> None:
    try:
        expires = int(p.salt.rsplit(".", 1)[1])
    except (IndexError, ValueError):
        expires = 0
    challenge = hashlib.sha256(f"{p.salt}{p.number}".encode()).hexdigest()
    if expires < time.time() or not hmac.compare_digest(_pow_sig(challenge), p.sig):
        raise HTTPException(400, "The browser check failed. Reload the page and try again.")
    if not db.run("INSERT INTO pow_used (sig, expires) VALUES (%s, to_timestamp(%s)) ON CONFLICT DO NOTHING",
                  (p.sig, expires)):
        raise HTTPException(400, "The browser check was already used. Try again.")


# ---- records --------------------------------------------------------------------------
def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def check_token(rec: dict, field: str, token: str | None) -> None:
    if not token or not rec.get(field) or not hmac.compare_digest(rec[field], token_hash(token)):
        raise HTTPException(403, "Not allowed.")


def live_file(file_id: str) -> dict:
    """The record, or the right error: 404 never existed / purged, 410 gone or blocked."""
    if len(file_id) > 64:
        raise HTTPException(404, "Not found.")
    rec = store.load_file(file_id)
    if not rec:
        raise HTTPException(404, "This link has expired or was deleted.")
    if rec["state"] == "blocked":
        raise HTTPException(410, "This file was removed after abuse reports.")
    if rec["expires"] < time.time():
        raise HTTPException(410, "This link has expired.")
    return rec


# ---- creating and uploading -------------------------------------------------------
class NewFile(BaseModel):
    kind: str = Field(pattern="^(share|job)$")
    parts: int = Field(ge=1, le=config.MAX_PARTS)
    header: str = Field(min_length=8, max_length=16)       # nonce prefix, base64url
    meta: str = Field(min_length=16, max_length=config.META_MAX)
    salt: str = Field(default="", max_length=64)           # only when a passphrase is set
    expires: str = Field(default="1d", pattern="^(1h|1d|7d)$")
    max_downloads: int = Field(default=config.MAX_DOWNLOADS, ge=1, le=config.MAX_DOWNLOADS)
    pow: Pow


@router.post("/files")
def create_file(body: NewFile, request: Request) -> dict:
    limit(request, "create")
    check_pow(body.pow)
    if body.kind == "share" and body.parts > config.SHARE_MAX_PARTS:
        raise HTTPException(413, "Without an account, shared files can be up to 25 MB.")
    room_for(body.parts)
    if body.kind == "share":
        share_quota(request)
    daily(request, "upload", config.UPLOAD_PARTS_PER_DAY_IP, body.parts,
          "You've reached today's upload limit. Try again tomorrow.")
    file_id, up, manage = store.new_id(), secrets.token_urlsafe(24), secrets.token_urlsafe(24)
    lifetime = config.EXPIRY_CHOICES[body.expires] if body.kind == "share" else config.JOB_INPUT_TTL
    # Until the upload completes, only the short upload window counts.
    store.save_file(file_id, {
        "kind": body.kind, "state": "uploading", "parts": body.parts, "header": body.header,
        "meta": body.meta, "salt": body.salt, "lifetime": lifetime,
        "max_dl": body.max_downloads if body.kind == "share" else 0,
        "up_hash": token_hash(up), "manage_hash": token_hash(manage) if body.kind == "share" else "",
    }, time.time() + config.UPLOAD_WINDOW)
    obs.FILES_CREATED.labels(body.kind).inc()
    return {"id": file_id, "upload_token": up, "manage_token": manage if body.kind == "share" else ""}


@router.put("/files/{file_id}/parts/{n}")
async def upload_part(file_id: str, n: int, request: Request) -> dict:
    await run_in_threadpool(limit, request, "part")
    rec = await run_in_threadpool(live_file, file_id)
    check_token(rec, "up_hash", request.headers.get("x-upload-token"))
    if rec["state"] != "uploading":
        raise HTTPException(409, "This upload is already finished.")
    if not 0 <= n < rec["parts"]:
        raise HTTPException(400, "No such part.")
    if int(request.headers.get("content-length") or 0) > config.PART_MAX:
        raise HTTPException(413, "Part too large.")
    data = await request.body()
    last = n == rec["parts"] - 1
    # Every part but the last is exactly one full chunk; anything else is not ours.
    if len(data) > config.PART_MAX or (not last and len(data) != config.PART_MAX) or len(data) < 17:
        raise HTTPException(400, "Part has the wrong size.")
    # Row first, bytes second: if the purge deleted the file meanwhile, the insert
    # fails and nothing is left behind in the bucket.
    try:
        await run_in_threadpool(db.run, "INSERT INTO file_parts (file_id, n) VALUES (%s, %s) ON CONFLICT DO NOTHING",
                                (file_id, n))
    except psycopg.errors.ForeignKeyViolation:
        raise HTTPException(410, "This upload has expired.") from None
    await run_in_threadpool(store.put_part, file_id, n, data)
    return {"ok": True}


@router.post("/files/{file_id}/complete")
def complete_upload(file_id: str, request: Request) -> dict:
    limit(request, "complete")
    rec = live_file(file_id)
    check_token(rec, "up_hash", request.headers.get("x-upload-token"))
    if rec["state"] != "uploading":
        raise HTTPException(409, "Already finished.")
    have = db.one("SELECT count(*) AS n FROM file_parts WHERE file_id = %s", (file_id,))["n"]
    if have != rec["parts"]:
        raise HTTPException(400, f"{rec['parts'] - have} part(s) missing.")
    row = db.one("UPDATE files SET state = 'ready', expires = now() + make_interval(secs => lifetime) "
                 "WHERE id = %s AND state = 'uploading' RETURNING extract(epoch FROM expires)::float8 AS expires",
                 (file_id,))
    if not row:
        raise HTTPException(409, "Already finished.")
    db.run("DELETE FROM file_parts WHERE file_id = %s", (file_id,))
    return {"ok": True, "expires": int(row["expires"])}


# ---- reading ----------------------------------------------------------------------
def readable(rec: dict, request: Request) -> None:
    """Shares: anyone with the id (the key is in their link). Conversion results: only
    the browser that uploaded the input (same upload token). Job inputs: nobody."""
    if rec["state"] != "ready" or rec["kind"] == "job":
        raise HTTPException(404, "Not found.")
    if rec["kind"] == "result":
        check_token(rec, "up_hash", request.headers.get("x-upload-token"))


@router.get("/files/{file_id}")
def file_info(file_id: str, request: Request) -> dict:
    limit(request, "read")
    rec = live_file(file_id)
    readable(rec, request)
    return {
        "parts": rec["parts"], "header": rec["header"], "meta": rec["meta"],
        "salt": rec["salt"], "expires": int(rec["expires"]), "downloads_left": max(0, rec["max_dl"] - rec["opened"]),
    }


@router.get("/files/{file_id}/parts/{n}")
async def download_part(file_id: str, n: int, request: Request) -> Response:
    await run_in_threadpool(limit, request, "read")
    rec = await run_in_threadpool(live_file, file_id)
    readable(rec, request)
    if not 0 <= n < rec["parts"]:
        raise HTTPException(404, "Not found.")
    if n == 0:
        # Fetching the first part is what counts as a download.
        row = await run_in_threadpool(db.one, "UPDATE files SET opened = opened + 1 WHERE id = %s AND opened < max_dl "
                                              "RETURNING opened, max_dl", (file_id,))
        if not row:
            raise HTTPException(410, "This link has reached its download limit.")
        obs.DOWNLOADS.inc()
        if row["opened"] == row["max_dl"]:
            # Last allowed download: give it time to finish, then delete everything.
            await run_in_threadpool(store.set_expiry, file_id, min(rec["expires"], time.time() + config.LAST_DOWNLOAD_GRACE))
    data = await run_in_threadpool(store.get_part, file_id, n)
    return Response(data, media_type="application/octet-stream", headers={"Cache-Control": "no-store"})


# ---- the sender's side: manage link, delete, and reports from anyone -----------------------
@router.get("/files/{file_id}/manage")
def manage_info(file_id: str, request: Request) -> dict:
    """What the sender sees on their manage link. Everything here is already known to
    the server; the file name stays encrypted until the browser decrypts it."""
    limit(request, "manage")
    rec = store.load_file(file_id) if len(file_id) <= 64 else None
    if not rec:
        raise HTTPException(404, "This share no longer exists: it expired, reached its limit or was deleted.")
    check_token(rec, "manage_hash", request.headers.get("x-manage-token"))
    reports = db.one("SELECT count(*) AS n FROM reports WHERE file_id = %s", (file_id,))["n"]
    state = "blocked" if rec["state"] == "blocked" else "expired" if rec["expires"] < time.time() else rec["state"]
    return {
        "state": state, "created": int(rec["created"]), "expires": int(rec["expires"]),
        "downloads": rec["opened"], "max_downloads": rec["max_dl"], "reports": reports,
        "salt": rec["salt"], "meta": rec["meta"],
    }


@router.delete("/files/{file_id}")
def delete_file(file_id: str, request: Request) -> dict:
    limit(request, "manage")
    rec = store.load_file(file_id) if len(file_id) <= 64 else None
    if not rec:
        return {"deleted": True, "at": int(time.time())}      # already gone: same answer
    check_token(rec, "manage_hash", request.headers.get("x-manage-token"))
    store.purge_file(file_id)
    return {"deleted": True, "at": int(time.time())}


class Report(BaseModel):
    reason: str = Field(pattern="^(malware|phishing|illegal|other)$")


@router.post("/files/{file_id}/report")
def report_file(file_id: str, body: Report, request: Request) -> dict:
    limit(request, "report")
    rec = store.load_file(file_id) if len(file_id) <= 64 else None
    if not rec or rec["kind"] != "share":
        return {"ok": True}
    # One per visitor: the same person reporting three times doesn't take a link down.
    if db.run("INSERT INTO reports (file_id, visitor, reason) VALUES (%s, %s, %s) ON CONFLICT DO NOTHING",
              (file_id, visitor(request), body.reason)):
        obs.REPORTS.labels(body.reason).inc()
    n = db.one("SELECT count(*) AS n FROM reports WHERE file_id = %s", (file_id,))["n"]
    # We can't look inside (that's the point), so reports from several people take it down.
    if n >= config.REPORTS_TO_BLOCK and rec["state"] != "blocked":
        db.run("UPDATE files SET state = 'blocked', expires = least(expires, now() + interval '60 seconds') "
               "WHERE id = %s", (file_id,))
        obs.BLOCKED.inc()
        log.warning("link blocked after %d reports", n)
    return {"ok": True}


# ---- processing on the server -------------------------------------------------------
LIVE_WORKER = "seen > now() - interval '2 minutes'"


@router.get("/process/key")
def worker_key(request: Request) -> dict:
    """A worker's public key. The browser wraps the file key to it, so only that
    worker process — not the API, not the database, not us — can open it."""
    limit(request, "key")
    # Freshest first: right after a restart the old worker's row is still there.
    row = db.one(f"SELECT kid, pub FROM workers WHERE {LIVE_WORKER} ORDER BY seen DESC LIMIT 1")
    if not row:
        raise HTTPException(503, "Processing is not available right now.")
    return {"kid": row["kid"], "pub": row["pub"]}


class Wrapped(BaseModel):
    epk: str = Field(max_length=128)
    iv: str = Field(max_length=32)
    ct: str = Field(max_length=128)


class NewJob(BaseModel):
    file_id: str = Field(max_length=64)
    op: str = Field(max_length=16)
    lang: str = "eng"
    kid: str = Field(max_length=32)
    wrapped: Wrapped


@router.post("/jobs")
def create_job(body: NewJob, request: Request) -> dict:
    limit(request, "job")
    if body.op not in config.OPS:
        raise HTTPException(400, "Unknown operation.")
    if body.op == "ocr" and body.lang not in config.OCR_LANGS:
        raise HTTPException(400, "Unsupported language.")
    rec = live_file(body.file_id)
    check_token(rec, "up_hash", request.headers.get("x-upload-token"))
    if rec["kind"] != "job" or rec["state"] != "ready":
        raise HTTPException(409, "Upload the file first.")
    if not db.one(f"SELECT 1 FROM workers WHERE kid = %s AND {LIVE_WORKER}", (body.kid,)):
        raise HTTPException(409, "That processing key has been replaced. Try again.")
    if db.one("SELECT count(*) AS n FROM jobs WHERE status IN ('queued', 'working')")["n"] >= config.MAX_OPEN_JOBS:
        obs.RATE_LIMITED.labels("converter-busy").inc()
        raise HTTPException(429, "The converter is busy. Try again in a few minutes.")
    daily(request, "jobs", config.JOBS_PER_DAY_IP, 1, "You've reached today's conversion limit. Try again tomorrow.")
    job_id = store.new_id()
    with db.pool().connection() as conn, conn.transaction():
        conn.execute("INSERT INTO jobs (id, file_id, op, lang, kid, rid) VALUES (%s, %s, %s, %s, %s, %s)",
                     (job_id, body.file_id, body.op, body.lang, body.kid, obs.request_id.get()))
        # Wrapped to the worker's in-memory key; deleted when read, or after 10 minutes.
        conn.execute("INSERT INTO job_keys (job_id, wrapped, expires) VALUES (%s, %s, now() + make_interval(secs => %s))",
                     (job_id, body.wrapped.model_dump_json(), config.WRAPPED_KEY_TTL))
        conn.execute("SELECT pg_notify('jobs', %s)", (body.kid,))
    return {"id": job_id}


@router.get("/jobs/{job_id}")
def job_status(job_id: str, request: Request) -> dict:
    limit(request, "status")
    job = db.one("SELECT status, result, error FROM jobs WHERE id = %s", (job_id,)) if len(job_id) <= 64 else None
    if not job:
        raise HTTPException(404, "No such job, or it has expired.")
    return job
