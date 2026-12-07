"""Limits, takedown and the worker's housekeeping, against the running stack's database
and storage (test stack only: it creates and deletes records):

  docker compose exec -T app python -B - < tests/limits_check.py
"""
import secrets
import time

from fastapi import HTTPException
from starlette.requests import Request

from app import api, config, db, store, takedown, worker


def request(ip):
    return Request({"type": "http", "headers": [(b"x-forwarded-for", ip.encode())], "client": (ip, 1)})


def refused(status, fn, *args):
    try:
        fn(*args)
    except HTTPException as e:
        assert e.status_code == status, (e.status_code, e.detail)
        return e.detail
    raise AssertionError(f"{fn.__name__} was not refused")


def new_file(expires_in=600, kind="share", parts=1):
    fid = store.new_id()
    store.save_file(fid, {"kind": kind, "state": "ready", "parts": parts, "header": "AAAAAAAAAAA", "meta": "x" * 20,
                          "lifetime": 600, "max_dl": 1}, time.time() + expires_in)
    return fid


who = request(f"203.0.113.{secrets.randbelow(200) + 1}")
made = []
try:
    cap, config.STORAGE_CAP_PARTS = config.STORAGE_CAP_PARTS, 0
    print("ok - storage cap:", refused(503, api.room_for, 1))
    config.STORAGE_CAP_PARTS = cap
    api.room_for(1)

    api.daily(who, "upload-test", 10, 10, "no")
    refused(429, api.daily, who, "upload-test", 10, 1, "no")
    print("ok - daily allowance counts by size")

    # the job queue is capped: a ready job upload, a live worker, and no room
    fid = new_file(kind="job")
    made.append(fid)
    token = secrets.token_urlsafe(24)
    db.run("UPDATE files SET up_hash = %s WHERE id = %s", (api.token_hash(token), fid))
    kid = db.one("SELECT kid FROM workers WHERE seen > now() - interval '2 minutes' LIMIT 1")["kid"]
    r = Request({"type": "http", "client": ("203.0.113.250", 1),
                 "headers": [(b"x-upload-token", token.encode())]})
    body = api.NewJob(file_id=fid, op="ocr", kid=kid, wrapped=api.Wrapped(epk="a", iv="b", ct="c"))
    most, config.MAX_OPEN_JOBS = config.MAX_OPEN_JOBS, 0
    print("ok - job queue cap:", refused(429, api.create_job, body, r))
    config.MAX_OPEN_JOBS = most

    # a stuck job is failed by housekeeping
    job = store.new_id()
    db.run("INSERT INTO jobs (id, file_id, op, kid, status, created) VALUES (%s, %s, 'ocr', %s, 'working', "
           "now() - make_interval(secs => %s))", (job, fid, kid, config.JOB_STALE + 5))
    for stmt in [s for s in worker.HOUSEKEEPING if s.startswith("UPDATE jobs")]:
        db.run(stmt)
    assert db.one("SELECT status FROM jobs WHERE id = %s", (job,))["status"] == "failed"
    db.run("DELETE FROM jobs WHERE id = %s", (job,))
    print("ok - a stuck job is marked failed")

    # one file that won't delete doesn't hold up the others
    bad, good = new_file(expires_in=-60), new_file(expires_in=-30)
    made += [bad, good]
    real = store.purge_file
    def flaky(f):
        if f == bad:
            raise RuntimeError("storage said no")
        return real(f)
    store.purge_file = flaky
    try:
        worker.purge_expired()
    finally:
        store.purge_file = real
    assert store.load_file(good) is None
    print("ok - purge carries on past a failing file")

    # takedown: link and id are both understood; looking changes nothing
    shared = new_file()
    made.append(shared)
    link = f"https://example.org/#s={shared}.{'k' * 43}"
    assert takedown.file_id(link) == shared == takedown.file_id(shared)
    assert takedown.main([link]) == 0 and store.load_file(shared)["state"] == "ready"
    assert takedown.main([link, "--yes"]) == 0
    left = store.load_file(shared)
    assert left is None or left["state"] == "blocked"
    if left:
        refused(410, api.live_file, shared)
    print("ok - takedown blocks the link at once")
finally:
    for f in made:
        store.purge_file(f)
    db.run("DELETE FROM counters WHERE key LIKE 'upload-test:%%'")
print("LIMITS PASSED")
