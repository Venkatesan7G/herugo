"""Checks Postgres, Garage and the converter the way the app will use them, and says
what to fix. Run: docker compose run --rm doctor"""
import json
import sys
import time
import urllib.request
import uuid

import psycopg
from botocore.exceptions import ClientError, EndpointConnectionError

from . import config, db, store

FIXES = {
    "InvalidAccessKeyId": "Garage doesn't know S3_KEY_ID. The key is created from .env on Garage's first start; "
                          "if .env changed afterwards, reset storage: docker compose down -v (deletes test data).",
    "AccessDenied": "The key exists but has no rights on the bucket. Same fix: docker compose down -v, then up again.",
    "Forbidden": "Garage refused the key (\"No such key\" = unknown access key id). See InvalidAccessKeyId.",
    "SignatureDoesNotMatch": "S3_SECRET doesn't match the key Garage has. Reset storage as above.",
    "403": "Garage refused the key. See InvalidAccessKeyId.",
    "404": "The bucket 'herugo' doesn't exist. Is GARAGE_DEFAULT_BUCKET set in compose.yaml?",
    "NoSuchBucket": "The bucket 'herugo' doesn't exist. Is GARAGE_DEFAULT_BUCKET set in compose.yaml?",
}
ok = True


def check(name, fn):
    global ok
    try:
        detail = fn()
        print(f"  PASS  {name}" + (f" — {detail}" if detail else ""))
    except ClientError as e:
        ok = False
        code = e.response.get("Error", {}).get("Code", "?")
        msg = e.response.get("Error", {}).get("Message", "")
        print(f"  FAIL  {name} — S3 {code}: {msg}")
        print(f"        fix: {FIXES.get(code, 'see docker compose logs garage')}")
    except EndpointConnectionError:
        ok = False
        print(f"  FAIL  {name} — can't reach {config.S3_ENDPOINT}. Is garage running and healthy? docker compose ps")
    except Exception as e:
        ok = False
        print(f"  FAIL  {name} — {type(e).__name__}: {e}")


def postgres_checks():
    check("postgres: login as the app", lambda: db.one("SELECT current_user AS u")["u"])
    need = {"files", "file_parts", "jobs", "job_keys", "workers", "counters", "salts", "reports", "pow_used", "settings"}

    def tables():
        have = {r["relname"] for r in db.rows("SELECT relname FROM pg_class WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace")}
        if need - have:
            raise RuntimeError(f"missing tables {sorted(need - have)}: did db-init run? docker compose run --rm db-init")
        return f"{len(need)} tables"
    check("postgres: schema in place", tables)

    def unlogged():
        rows = db.rows("SELECT relname FROM pg_class WHERE relname = 'job_keys' AND relpersistence = 'u'")
        if not rows:
            raise RuntimeError("job_keys is a logged table; wrapped keys would reach the write-ahead log")
        return "wrapped job keys skip the write-ahead log"
    check("postgres: job_keys unlogged", unlogged)
    check("postgres: can't touch the proof-of-work secret", lambda: _denied("UPDATE settings SET value = value"))


def _denied(stmt: str) -> str:
    try:
        db.run(stmt)
    except psycopg.errors.InsufficientPrivilege:
        return "denied, as it should be"
    raise RuntimeError("the app role may write settings; re-run db-init")


def s3_checks():
    s3, bucket = store.s3(), config.S3_BUCKET
    check(f"garage: bucket '{bucket}' reachable with the app's key", lambda: s3.head_bucket(Bucket=bucket) and "")
    key = f"doctor/{uuid.uuid4().hex}"

    def roundtrip():
        t = time.time()
        s3.put_object(Bucket=bucket, Key=key, Body=b"x" * 1024)
        if s3.get_object(Bucket=bucket, Key=key)["Body"].read() != b"x" * 1024:
            raise RuntimeError("read back different bytes")
        s3.delete_object(Bucket=bucket, Key=key)
        return f"{(time.time() - t) * 1000:.0f} ms"
    check("garage: write, read, delete", roundtrip)


def converter_check():
    def status():
        with urllib.request.urlopen(config.CONVERTER_URL + "/health", timeout=5) as res:
            info = json.load(res)
        tools = info.get("tools", {})
        missing = [k for k, v in tools.items() if v.startswith("missing")]
        if missing:
            raise RuntimeError(f"tools missing in the converter image: {', '.join(missing)}. Rebuild: docker compose build converter")
        return ", ".join(f"{k} {v}" for k, v in tools.items())
    check("converter: answering", status)


if __name__ == "__main__":
    print(f"postgres {config.DATABASE_URL.split('@')[-1]}")
    postgres_checks()
    print(f"garage {config.S3_ENDPOINT}  key {config.S3_KEY_ID[:6]}…")
    s3_checks()
    print(f"converter {config.CONVERTER_URL}")
    converter_check()
    workers = db.rows("SELECT kid FROM workers WHERE seen > now() - interval '2 minutes'") if ok else []
    print(f"  {'PASS' if workers else 'INFO'}  worker: {len(workers)} online" + ("" if workers else " (fine if you haven't started it yet)"))
    print("ALL GOOD" if ok else "PROBLEMS FOUND — fix the first FAIL, then run again")
    sys.exit(0 if ok else 1)
