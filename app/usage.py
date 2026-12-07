"""What the stack uses, live: CPU, memory, network, disk per container, with the min and
max seen since this command started, plus image, volume and host totals.

  docker compose --profile tools run --rm usage                       every 5 s until Ctrl+C
  docker compose --profile tools run --rm usage --once                one snapshot
  docker compose --profile tools run --rm usage --watch 2 --csv /out/loadtest.csv
                                                                       also one CSV row per container
                                                                       per tick (./usage/loadtest.csv)

Numbers come straight from Docker's stats API (through the read-only docker-proxy), so
they're what `docker stats` shows, not a 15-second-old scrape. Host disk comes from the
metrics store if it's running. Standard library only.
"""
import argparse
import csv
import json
import os
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

DOCKER = os.environ.get("DOCKER_API", "http://docker-proxy:2375")
METRICS = os.environ.get("METRICS_URL", "http://victoriametrics:8428")
PROJECT = os.environ.get("PROJECT", "herugo")


def get(path: str, base: str = DOCKER, timeout: float = 30):
    with urllib.request.urlopen(base + path, timeout=timeout) as r:
        return json.load(r)


def mb(n: float) -> str:
    return f"{n / 2**20:,.0f} MB" if n < 10 * 2**30 else f"{n / 2**30:,.1f} GB"


def containers() -> list[dict]:
    """This project's running containers, without one-off runs (like this one)."""
    flt = urllib.parse.quote(json.dumps({"label": [f"com.docker.compose.project={PROJECT}"]}))
    out = []
    for c in get(f"/containers/json?filters={flt}"):
        labels = c.get("Labels", {})
        if labels.get("com.docker.compose.oneoff") == "True":
            continue
        out.append({"id": c["Id"], "service": labels.get("com.docker.compose.service", c["Names"][0].lstrip("/")),
                    "status": c.get("Status", "")})
    return sorted(out, key=lambda c: c["service"])


def stats(c: dict) -> dict:
    """One sample. stream=false gives the previous sample too, so CPU% can be computed."""
    s = get(f"/containers/{c['id']}/stats?stream=false")
    cpu, pre = s.get("cpu_stats", {}), s.get("precpu_stats", {})
    d_cpu = cpu.get("cpu_usage", {}).get("total_usage", 0) - pre.get("cpu_usage", {}).get("total_usage", 0)
    d_sys = cpu.get("system_cpu_usage", 0) - pre.get("system_cpu_usage", 0)
    ncpu = cpu.get("online_cpus") or len(cpu.get("cpu_usage", {}).get("percpu_usage") or []) or 1
    mem = s.get("memory_stats", {})
    detail = mem.get("stats", {})
    # What `docker stats` shows: usage minus page cache that can be dropped.
    used = mem.get("usage", 0) - detail.get("inactive_file", detail.get("total_inactive_file", 0))
    net = s.get("networks") or {}
    blk = (s.get("blkio_stats") or {}).get("io_service_bytes_recursive") or []
    return {
        **c,
        "cores": (d_cpu / d_sys * ncpu) if d_sys > 0 else 0.0,     # 1.0 = one full core
        "mem": max(0, used), "limit": mem.get("limit", 0),
        "rx": sum(n.get("rx_bytes", 0) for n in net.values()), "tx": sum(n.get("tx_bytes", 0) for n in net.values()),
        "read": sum(b.get("value", 0) for b in blk if b.get("op", "").lower() == "read"),
        "write": sum(b.get("value", 0) for b in blk if b.get("op", "").lower() == "write"),
        "pids": (s.get("pids_stats") or {}).get("current", 0),
    }


def host_disk() -> str:
    q = urllib.parse.quote('node_filesystem_avail_bytes{mountpoint="/"} or node_filesystem_size_bytes{mountpoint="/"}')
    try:
        res = get(f"/api/v1/query?query={q}", base=METRICS, timeout=3)["data"]["result"]
        vals = {r["metric"]["__name__"]: float(r["value"][1]) for r in res}
        size, free = vals["node_filesystem_size_bytes"], vals["node_filesystem_avail_bytes"]
        return f"disk / {mb(size - free)} of {mb(size)} used ({100 * (size - free) / size:.0f}%)"
    except Exception:
        return "disk: (start victoriametrics to see it)"


def disk_usage() -> list[str]:
    df = get("/system/df", timeout=120)
    images = sorted(df.get("Images") or [], key=lambda i: -i.get("Size", 0))
    vols = sorted(df.get("Volumes") or [], key=lambda v: -((v.get("UsageData") or {}).get("Size", 0)))
    lines = [f"images: {len(images)}, {mb(sum(i.get('Size', 0) for i in images))} in total"]
    for i in images[:8]:
        name = (i.get("RepoTags") or ["<untagged>"])[0]
        lines.append(f"  {name:48} {mb(i.get('Size', 0)):>10}")
    ours = [v for v in vols if v.get("Name", "").startswith(f"{PROJECT}_")]
    lines.append(f"volumes ({PROJECT}): {mb(sum((v.get('UsageData') or {}).get('Size', 0) for v in ours))} in total")
    for v in ours:
        lines.append(f"  {v['Name'].removeprefix(PROJECT + '_'):48} {mb((v.get('UsageData') or {}).get('Size', 0)):>10}")
    cache = sum(b.get("Size", 0) for b in df.get("BuildCache") or [])
    lines.append(f"build cache: {mb(cache)}  (free it with: docker builder prune)")
    return lines


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--watch", type=float, default=5, help="seconds between samples")
    ap.add_argument("--once", action="store_true", help="one snapshot, then exit")
    ap.add_argument("--csv", help="append one row per container per sample to this file")
    args = ap.parse_args()

    info = get("/info")
    ncpu, mem_total = info.get("NCPU", 1), info.get("MemTotal", 0)
    started = time.time()
    seen: dict[str, dict] = {}                    # service → min/max so far
    writer = None
    if args.csv:
        new = not os.path.exists(args.csv)
        f = open(args.csv, "a", newline="")
        writer = csv.writer(f)
        if new:
            writer.writerow(["time", "service", "cpu_cores", "cpu_pct_of_host", "mem_bytes", "mem_limit",
                             "net_rx_bytes", "net_tx_bytes", "disk_read_bytes", "disk_write_bytes", "pids"])
    disk_lines, disk_at = [], 0.0
    with ThreadPoolExecutor(max_workers=16) as pool:
        while True:
            t0 = time.time()
            rows = list(pool.map(stats, containers()))
            if time.time() - disk_at > 60:                         # sizes change slowly; this call is slow
                disk_lines, disk_at = disk_usage(), time.time()
            now = datetime.now(timezone.utc).astimezone()
            for r in rows:
                m = seen.setdefault(r["service"], {"cpu_min": r["cores"], "cpu_max": r["cores"],
                                                   "mem_min": r["mem"], "mem_max": r["mem"]})
                m["cpu_min"], m["cpu_max"] = min(m["cpu_min"], r["cores"]), max(m["cpu_max"], r["cores"])
                m["mem_min"], m["mem_max"] = min(m["mem_min"], r["mem"]), max(m["mem_max"], r["mem"])
                if writer:
                    writer.writerow([now.isoformat(timespec="seconds"), r["service"], f"{r['cores']:.3f}",
                                     f"{100 * r['cores'] / ncpu:.1f}", r["mem"], r["limit"], r["rx"], r["tx"],
                                     r["read"], r["write"], r["pids"]])
            if writer:
                f.flush()

            out = []
            tot_cpu, tot_mem = sum(r["cores"] for r in rows), sum(r["mem"] for r in rows)
            out.append(f"HERUGO  {now:%Y-%m-%d %H:%M:%S}   min/max since {datetime.fromtimestamp(started):%H:%M:%S}"
                       f"   ({len(rows)} containers{', CSV: ' + args.csv if args.csv else ''})")
            out.append(f"host: {ncpu} cores, {mb(mem_total)} RAM | containers use {tot_cpu:.2f} cores "
                       f"({100 * tot_cpu / ncpu:.0f}%), {mb(tot_mem)} ({100 * tot_mem / mem_total:.0f}%) | {host_disk()}")
            out.append("")
            out.append(f"{'container':18} {'CPU now':>8} {'min':>6} {'max':>6}   {'RAM now':>9} {'min':>9} {'max':>9} "
                       f"{'limit':>9}   {'net in':>9} {'net out':>9} {'pids':>5}  status")
            for r in rows:
                m = seen[r["service"]]
                pct = lambda c: f"{100 * c:.0f}%"                  # % of one core
                limit = mb(r["limit"]) if r["limit"] and r["limit"] < mem_total else "-"
                out.append(f"{r['service'][:18]:18} {pct(r['cores']):>8} {pct(m['cpu_min']):>6} {pct(m['cpu_max']):>6}   "
                           f"{mb(r['mem']):>9} {mb(m['mem_min']):>9} {mb(m['mem_max']):>9} {limit:>9}   "
                           f"{mb(r['rx']):>9} {mb(r['tx']):>9} {r['pids']:>5}  {r['status']}")
            out.append("")
            out.append("CPU % is of one core (200% = two cores busy). RAM as docker stats counts it. Net in/out: totals since the container started. pids: processes now.")
            out.extend([""] + disk_lines)
            if sys.stdout.isatty() and not args.once:
                sys.stdout.write("\033[H\033[2J")                  # redraw in place
            print("\n".join(out), flush=True)
            if args.once:
                return
            time.sleep(max(0.0, args.watch - (time.time() - t0)))


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except OSError as e:
        sys.exit(f"Can't reach Docker through {DOCKER}: {e}. Is docker-proxy running? docker compose up -d docker-proxy")
