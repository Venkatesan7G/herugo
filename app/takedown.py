"""Take a shared file down: for abuse mail and legal requests.

  docker compose exec app python -m app.takedown "<link or file id>"           look only
  docker compose exec app python -m app.takedown "<link or file id>" --yes     take it down

Takes the whole share link, a manage link or just the id (after #s=). The link stops
working at once and the worker deletes the stored data within seconds. The file is
encrypted: nobody here can look inside it. Keep the printed lines with the request,
as your record of what was done and when.
"""
import datetime
import re
import sys

from . import db, store

LINK = re.compile(r"#[sm]=([A-Za-z0-9_-]{8,64})")


def file_id(text: str) -> str:
    found = LINK.search(text)
    return found.group(1) if found else text.strip()


def describe(fid: str) -> dict | None:
    rec = store.load_file(fid)
    if rec:
        rec["reports"] = db.rows("SELECT reason, count(*) AS n FROM reports WHERE file_id = %s GROUP BY reason", (fid,))
    return rec


def take_down(fid: str) -> bool:
    return bool(db.run("UPDATE files SET state = 'blocked', expires = now() WHERE id = %s", (fid,)))


def main(argv: list[str]) -> int:
    args = [a for a in argv if a != "--yes"]
    if len(args) != 1:
        print(__doc__)
        return 2
    fid = file_id(args[0])
    now = datetime.datetime.now(datetime.timezone.utc)
    rec = describe(fid)
    if not rec:
        print(f"{now:%Y-%m-%d %H:%M:%SZ}  {fid}: no such file (expired, deleted, or never existed)")
        return 1
    when = lambda t: f"{datetime.datetime.fromtimestamp(t, datetime.timezone.utc):%Y-%m-%d %H:%M:%SZ}"
    reports = ", ".join(f"{r['reason']} x{r['n']}" for r in rec["reports"]) or "none"
    print(f"{now:%Y-%m-%d %H:%M:%SZ}  {fid}: {rec['kind']}, {rec['state']}, about {rec['parts']} MB, "
          f"created {when(rec['created'])}, expires {when(rec['expires'])}, "
          f"downloads {rec['opened']}/{rec['max_dl']}, reports: {reports}")
    if "--yes" not in argv:
        print("Nothing changed. Add --yes to take it down.")
        return 0
    take_down(fid)
    print(f"{now:%Y-%m-%d %H:%M:%SZ}  {fid}: TAKEN DOWN; the stored data is deleted within seconds")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
