"""File records (PostgreSQL) and encrypted parts (object storage), shared by the API
and the worker. Object layout: f/<file id>/<part number>. Everything in the bucket is
ciphertext; the records hold nothing that decrypts it.
"""
import secrets

import boto3
from botocore.config import Config

from . import config, db

_s3 = None


def s3():
    global _s3
    if _s3 is None:
        _s3 = boto3.client(
            "s3", endpoint_url=config.S3_ENDPOINT, region_name=config.S3_REGION,
            aws_access_key_id=config.S3_KEY_ID, aws_secret_access_key=config.S3_SECRET,
            config=Config(s3={"addressing_style": "path"}, retries={"max_attempts": 3}),
        )
    return _s3


def new_id() -> str:
    """128 random bits. Knowing an id is what lets someone fetch the ciphertext."""
    return secrets.token_urlsafe(16)


def part_key(file_id: str, n: int) -> str:
    return f"f/{file_id}/{n}"


def put_part(file_id: str, n: int, data: bytes) -> None:
    s3().put_object(Bucket=config.S3_BUCKET, Key=part_key(file_id, n), Body=data)


def get_part(file_id: str, n: int) -> bytes:
    return s3().get_object(Bucket=config.S3_BUCKET, Key=part_key(file_id, n))["Body"].read()


def delete_objects(file_id: str) -> int:
    """Delete every stored part of a file. Listing, not trusting the record, so
    parts from an interrupted upload are found too."""
    n = 0
    paginator = s3().get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=config.S3_BUCKET, Prefix=f"f/{file_id}/"):
        keys = [{"Key": o["Key"]} for o in page.get("Contents", [])]
        if keys:
            s3().delete_objects(Bucket=config.S3_BUCKET, Delete={"Objects": keys, "Quiet": True})
            n += len(keys)
    return n


# ---- file records ---------------------------------------------------------------
# "expires" is both when the link stops working and when the purge deletes it.
# Expiry, the last download (+ grace), "delete now" and abuse reports all just move it.
FIELDS = ("kind", "state", "parts", "header", "meta", "salt", "lifetime", "max_dl", "up_hash", "manage_hash")


def save_file(file_id: str, rec: dict, expires_at: float) -> None:
    db.run(f"INSERT INTO files (id, {', '.join(FIELDS)}, expires) "
           f"VALUES (%s, {', '.join(['%s'] * len(FIELDS))}, to_timestamp(%s))",
           (file_id, *[rec.get(k, "" if k in ("salt", "up_hash", "manage_hash") else 0) for k in FIELDS], expires_at))


def load_file(file_id: str) -> dict | None:
    """The record, with times as Unix seconds."""
    return db.one("SELECT *, extract(epoch FROM expires)::float8 AS expires, "
                  "extract(epoch FROM created)::float8 AS created FROM files WHERE id = %s", (file_id,))


def set_expiry(file_id: str, at: float) -> None:
    db.run("UPDATE files SET expires = to_timestamp(%s) WHERE id = %s", (at, file_id))


def purge_file(file_id: str) -> int:
    """Delete the ciphertext, then the record. Safe to call twice."""
    n = delete_objects(file_id)
    db.run("DELETE FROM files WHERE id = %s", (file_id,))
    return n


def due_for_purge(limit: int = 200) -> list[str]:
    return [r["id"] for r in db.rows("SELECT id FROM files WHERE expires <= now() ORDER BY expires LIMIT %s", (limit,))]


def purge_lag() -> float:
    """Seconds the oldest overdue file is past its time (0 when nothing is overdue)."""
    row = db.one("SELECT coalesce(extract(epoch FROM now() - min(expires)), 0)::float8 AS lag "
                 "FROM files WHERE expires <= now()")
    return max(0.0, row["lag"]) if row else 0.0


def set_bucket_backstop() -> None:
    """Bucket rule: anything under f/ older than 31 days goes, whatever happened."""
    s3().put_bucket_lifecycle_configuration(Bucket=config.S3_BUCKET, LifecycleConfiguration={"Rules": [
        {"ID": "backstop", "Status": "Enabled", "Filter": {"Prefix": "f/"}, "Expiration": {"Days": 31}},
    ]})
