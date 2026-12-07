"""The worker: the only process that ever decrypts a file on the server.

For each job: unwrap the one-time key (only this process holds the private key),
decrypt in memory, hand the file to the converter over a private network, encrypt
the answer with the same key, delete the input. A second thread deletes whatever
has expired, so deletion never waits for a request.

Run: python -m app.worker
"""
import json
import logging
import re
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from . import config, db, obs, store
from .streamcrypto import b64d, b64e, decrypt_meta, decrypt_stream, encrypt_meta, encrypt_stream, new_worker_key, public_raw, unwrap_key

log = logging.getLogger("worker")
KEY = new_worker_key()
KID = secrets.token_hex(8)
PUB = b64e(public_raw(KEY))


class JobError(Exception):
    """A failure the user should read as-is."""


def convert(op: str, ext: str, data: bytes, lang: str) -> bytes:
    """Send the file to the converter; get the result back. The converter never sees
    a name, only the extension, and keeps nothing after answering."""
    query = urllib.parse.urlencode({"ext": ext, "lang": lang})
    # data as it is (a bytearray): a copy would hold the file in memory twice.
    req = urllib.request.Request(f"{config.CONVERTER_URL}/convert/{op}?{query}", data=data, method="POST",
                                 headers={"Content-Type": "application/octet-stream"})
    try:
        with urllib.request.urlopen(req, timeout=config.JOB_TIMEOUT) as res:
            result = res.read(config.MAX_RESULT + 1)
        if len(result) > config.MAX_RESULT:
            raise JobError("The converted file is too large to open in the browser.")
        return result
    except urllib.error.HTTPError as e:
        kind = "timeout" if e.code == 504 else "refused" if e.code == 422 else "error"
        obs.CONVERTER_ERRORS.labels(kind).inc()
        log.warning("converter answered %s", e.code, extra={"op": op, "http_status": e.code})
        if e.code == 504:
            raise JobError("This file took too long to convert.") from None
        raise JobError("The converter couldn't process this file.") from None
    except (urllib.error.URLError, TimeoutError) as e:
        obs.CONVERTER_ERRORS.labels("timeout" if isinstance(e, TimeoutError) else "unreachable").inc()
        log.warning("converter unreachable: %s", type(e).__name__, extra={"op": op})
        raise JobError("The converter isn't available right now. Try again in a minute.") from None


def set_job(job_id: str, **fields) -> None:
    cols = ", ".join(f"{k} = %s" for k in fields)
    db.run(f"UPDATE jobs SET {cols} WHERE id = %s", (*fields.values(), job_id))


def handle(job: dict) -> None:
    job_id, file_id, op = job["id"], job["file_id"], job["op"]
    token = obs.request_id.set(job["rid"])                       # same id as the API request that queued it
    started, result_kind, reason = time.perf_counter(), "failed", ""
    row = db.one("DELETE FROM job_keys WHERE job_id = %s RETURNING wrapped, expires > now() AS fresh", (job_id,))
    key = plain = None
    try:
        if not row or not row["fresh"]:
            raise JobError("The job waited too long. Start it again.")
        key = unwrap_key(KEY, KID, file_id, json.loads(row["wrapped"]))
        rec = store.load_file(file_id)
        if not rec or rec["state"] != "ready":
            raise JobError("The upload is gone.")
        meta = decrypt_meta(key, rec["meta"])
        name = str(meta.get("name", "document.pdf"))
        ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
        spec = config.OPS[op]
        if ext not in spec["takes"]:
            # Only a known extension goes into the message (it's stored and logged).
            raise JobError(f"This tool doesn't take .{ext} files." if re.fullmatch(r"[a-z0-9]{1,5}", ext)
                           else "This tool doesn't take this kind of file.")
        # Buffers are dropped as soon as they're used: a 100 MB file would otherwise be
        # held five times over (parts, plaintext, result, padded copy, result parts).
        parts = [store.get_part(file_id, i) for i in range(rec["parts"])]
        plain = decrypt_stream(key, b64d(rec["header"]), parts, int(meta["size"]))
        del parts
        result = convert(op, ext, plain, job["lang"])
        plain[:] = bytes(len(plain))
        plain = None
        out_name = f"{name.rsplit('.', 1)[0]}{'-' + op if spec['ext'] == ext else ''}.{spec['ext']}"
        size = len(result)
        prefix, out_parts = encrypt_stream(key, result)
        del result
        result_id = store.new_id()
        for i, part in enumerate(out_parts):
            store.put_part(result_id, i, part)
        store.save_file(result_id, {
            "kind": "result", "state": "ready", "parts": len(out_parts), "header": b64e(prefix),
            "meta": encrypt_meta(key, {"name": out_name, "size": size, "type": spec["type"]}),
            # Only the browser that uploaded the input can fetch the result: same token.
            "lifetime": config.RESULT_TTL, "max_dl": 3, "up_hash": rec["up_hash"],
        }, time.time() + config.RESULT_TTL)
        set_job(job_id, status="done", result=result_id)
        result_kind = "done"
    except JobError as e:
        result_kind, reason = "refused", str(e)                 # our own fixed wording, no content
        set_job(job_id, status="failed", error=str(e))
    except Exception as e:                                        # never log content or names
        log.exception("job %s failed: %s", op, type(e).__name__, extra={"op": op})
        set_job(job_id, status="failed", error="Processing failed.")
    finally:
        took = time.perf_counter() - started
        obs.JOBS.labels(op, result_kind).inc()
        obs.JOB_SECONDS.labels(op).observe(took)
        # "refused" = the user sees why (wrong type, too slow, converter said no); not our bug.
        fields = {"op": op, "result": result_kind, "ms": round(took * 1000)} | ({"reason": reason} if reason else {})
        log.info("job %s %s", op, result_kind, extra=fields)
        if isinstance(plain, bytearray):
            plain[:] = bytes(len(plain))
        del key, plain
        try:
            store.purge_file(file_id)                             # the input goes, whatever happened
        finally:
            obs.request_id.reset(token)


def next_job() -> dict | None:
    """Take the oldest job for this worker's key. SKIP LOCKED: two workers never get
    the same job, and neither waits for the other."""
    return db.one("UPDATE jobs SET status = 'working' WHERE id = ("
                  "  SELECT id FROM jobs WHERE status = 'queued' AND kid = %s"
                  "  ORDER BY created LIMIT 1 FOR UPDATE SKIP LOCKED) "
                  "RETURNING id, file_id, op, lang, rid", (KID,))


def publish_key_forever() -> None:
    while True:
        try:
            db.run("INSERT INTO workers (kid, pub, seen) VALUES (%s, %s, now()) "
                   "ON CONFLICT (kid) DO UPDATE SET seen = now()", (KID, PUB))
        except Exception as e:
            log.warning("could not publish key: %s", type(e).__name__)
        time.sleep(30)


HOUSEKEEPING = [
    # Jobs whose worker is gone (restarted: its private key is gone too) can never finish.
    "UPDATE jobs SET status = 'failed', error = 'The processing worker restarted. Start the job again.' "
    "WHERE status IN ('queued', 'working') AND kid NOT IN "
    "(SELECT kid FROM workers WHERE seen > now() - interval '2 minutes')",
    "DELETE FROM job_keys WHERE expires < now()",
    # A job that is still open after this long is stuck (say, the database failed
    # while its result was recorded): tell the browser instead of leaving it waiting.
    "UPDATE jobs SET status = 'failed', error = 'Processing failed. Start the job again.' "
    f"WHERE status IN ('queued', 'working') AND created < now() - interval '{config.JOB_STALE} seconds'",
    f"DELETE FROM jobs WHERE created < now() - interval '{config.JOB_RECORD_TTL} seconds'",
    "DELETE FROM counters WHERE expires < now()",
    "DELETE FROM salts WHERE day < (now() AT TIME ZONE 'utc')::date",
    "DELETE FROM pow_used WHERE expires < now()",
    "DELETE FROM workers WHERE seen < now() - interval '1 hour'",
    f"DELETE FROM reports WHERE at < now() - interval '{config.REPORT_RECORD_DAYS} days'",
]


def purge_expired() -> None:
    """Delete everything that is due. One file that won't delete doesn't hold up the rest."""
    for file_id in store.due_for_purge():
        try:
            store.purge_file(file_id)
            obs.PURGED.inc()
        except Exception as e:
            obs.PURGE_ERRORS.inc()
            log.warning("could not delete a file, will retry: %s", type(e).__name__)


def purge_forever() -> None:
    """Deletes expired files every 5 s, and old rows once a minute. Also sets the
    bucket lifecycle rule once an hour, as a backstop in case this process is ever
    down for days."""
    last_rule = last_rows = 0.0
    while True:
        try:
            if time.time() - last_rule > 3600:
                store.set_bucket_backstop()
                last_rule = time.time()
            purge_expired()
            if time.time() - last_rows > 60:
                for stmt in HOUSEKEEPING:
                    db.run(stmt)
                last_rows = time.time()
            # Anything still due now is late: this is what the purge-lag alert watches.
            obs.PURGE_LAG.set(store.purge_lag())
            obs.QUEUE_DEPTH.set(db.one("SELECT count(*) AS n FROM jobs WHERE status = 'queued' AND kid = %s",
                                       (KID,))["n"])
            obs.PURGE_LAST_RUN.set_to_current_time()
        except Exception as e:
            obs.PURGE_ERRORS.inc()
            log.warning("purge will retry: %s", type(e).__name__)
        time.sleep(5)


def main() -> None:
    obs.setup()
    threading.Thread(target=publish_key_forever, daemon=True).start()
    threading.Thread(target=purge_forever, daemon=True).start()
    log.info("worker %s ready, converter at %s", KID, config.CONVERTER_URL)
    listener = None
    while True:
        try:
            if listener is None:
                listener = db.listener()
            job = next_job()
            if job:
                handle(job)
                continue
            # Nothing queued: sleep until the API says NOTIFY jobs, or 5 s at most.
            for _ in listener.notifies(timeout=5, stop_after=1):
                pass
        except db.ERRORS as e:
            log.warning("database: %s", type(e).__name__)
            if listener is not None:
                listener.close()
            listener = None
            time.sleep(2)
        except Exception as e:                                  # storage hiccup: the purge loop retries
            log.warning("job loop will retry: %s", type(e).__name__)
            time.sleep(1)


if __name__ == "__main__":
    main()
