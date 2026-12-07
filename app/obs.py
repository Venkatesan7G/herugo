"""Logs and metrics, shared by the app and the worker.

Logs: one JSON object per line on stdout. Docker keeps them per container, Vector
ships them to VictoriaLogs, Grafana shows them. Every line of one request carries
the same request_id, which Caddy makes up and the worker inherits through the job.

Metrics: Prometheus text format on :9100, a port only the monitoring network scrapes.

What never goes into either: file names, file contents, keys, tokens, IPs.
Labels are fixed sets (route templates, op names, result kinds), never ids.
"""
import contextvars
import datetime
import json
import logging
import os
import re
import sys
import time
import uuid

from prometheus_client import Counter, Gauge, Histogram, disable_created_metrics, start_http_server

disable_created_metrics()          # no *_created series: they double the count for nothing

request_id: contextvars.ContextVar[str] = contextvars.ContextVar("request_id", default="")
_RID_OK = re.compile(r"^[A-Za-z0-9-]{8,64}$")

# Attributes every LogRecord has; anything else was passed with extra={...}.
_STANDARD = set(vars(logging.LogRecord("", 0, "", 0, "", None, None))) | {"message", "asctime", "taskName",
                                                                          "color_message"}   # uvicorn's ANSI copy


class JsonFormatter(logging.Formatter):
    def format(self, rec: logging.LogRecord) -> str:
        out = {
            "ts": datetime.datetime.fromtimestamp(rec.created, datetime.timezone.utc).isoformat(timespec="milliseconds"),
            "level": rec.levelname.lower(),
            "logger": rec.name,
            "msg": rec.getMessage(),
        }
        if rid := request_id.get():
            out["request_id"] = rid
        for k, v in vars(rec).items():
            if k not in _STANDARD and not k.startswith("_"):
                out[k] = v
        if rec.exc_info:
            out["exc"] = self.formatException(rec.exc_info)
        return json.dumps(out, ensure_ascii=False, default=str)


LOG_LINES = Counter("herugo_log_messages_total", "Log lines at warning or above, by level.", ["level"])


class _CountWarnings(logging.Handler):
    """Turns warnings and errors into a metric, so an alert can fire on them."""
    def emit(self, rec: logging.LogRecord) -> None:
        if rec.levelno >= logging.WARNING:
            LOG_LINES.labels(rec.levelname.lower()).inc()


def setup() -> None:
    """JSON logs for our code and for uvicorn; start the metrics endpoint."""
    metrics_port = int(os.environ.get("METRICS_PORT", "9100"))      # 0 = off
    out = logging.StreamHandler(sys.stdout)
    out.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.handlers[:] = [out, _CountWarnings()]
    root.setLevel(os.environ.get("LOG_LEVEL", "INFO").upper())
    # uvicorn configures its own handlers before importing us: route them through ours.
    for name in ("uvicorn", "uvicorn.error"):
        logging.getLogger(name).handlers[:] = []
        logging.getLogger(name).propagate = True
    # Its access log prints raw paths (they contain file ids). We log route templates instead.
    logging.getLogger("uvicorn.access").disabled = True
    for noisy in ("botocore", "boto3", "urllib3", "s3transfer"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
    if metrics_port:
        try:
            start_http_server(metrics_port)
        except OSError as e:                     # tests may start two processes on one host
            logging.getLogger("herugo").warning("metrics port %s not available: %s", metrics_port, e)


def new_request_id(incoming: str | None) -> str:
    return incoming if incoming and _RID_OK.match(incoming) else uuid.uuid4().hex


# ---- the app ----------------------------------------------------------------------
HTTP_REQUESTS = Counter("herugo_http_requests_total", "API requests.", ["method", "route", "status"])
HTTP_LATENCY = Histogram("herugo_http_request_duration_seconds", "API request time.", ["method", "route"],
                         buckets=(.005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10))
FILES_CREATED = Counter("herugo_files_created_total", "Upload slots created.", ["kind"])
DOWNLOADS = Counter("herugo_downloads_total", "Share downloads started (first part fetched).")
REPORTS = Counter("herugo_reports_total", "Abuse reports.", ["reason"])
BLOCKED = Counter("herugo_links_blocked_total", "Links taken down after repeated reports.")
RATE_LIMITED = Counter("herugo_rate_limited_total", "Requests refused by the rate limit.", ["bucket"])
STORAGE_ERRORS = Counter("herugo_storage_errors_total", "Requests that failed because storage did.", ["backend"])

# ---- the worker -------------------------------------------------------------------
JOBS = Counter("herugo_jobs_total", "Finished jobs. result: done, refused (user-facing error), failed (our bug).",
               ["op", "result"])
JOB_SECONDS = Histogram("herugo_job_duration_seconds", "Time from pick-up to result stored.", ["op"],
                        buckets=(.5, 1, 2, 5, 10, 20, 30, 60, 120, 300))
CONVERTER_ERRORS = Counter("herugo_converter_errors_total", "Converter calls that failed.", ["kind"])
PURGED = Counter("herugo_purged_files_total", "Files whose ciphertext and record were deleted.")
PURGE_ERRORS = Counter("herugo_purge_errors_total", "Purge passes that failed and will retry.")
PURGE_LAG = Gauge("herugo_purge_lag_seconds", "How far past its deletion time the oldest not-yet-deleted file is.")
PURGE_LAST_RUN = Gauge("herugo_purge_last_success_timestamp_seconds", "When the last purge pass finished.")
QUEUE_DEPTH = Gauge("herugo_job_queue_depth", "Jobs waiting for this worker.")


# ---- one log line and two metrics per API request ------------------------------------
_quiet = logging.getLogger("herugo.http")


def _route(scope: dict) -> str:
    """The route template ("/api/files/{file_id}"), never the raw path with an id in it."""
    route = scope.get("route")
    path = getattr(route, "path", "")
    if path.startswith("/api"):
        return path
    return "/api/unknown" if scope.get("path", "").startswith("/api") else "site"


class Observe:
    """Plain ASGI middleware (no BaseHTTPMiddleware: that one buffers streaming bodies)."""
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        headers = dict(scope.get("headers") or [])
        rid = new_request_id(headers.get(b"x-request-id", b"").decode("latin-1"))
        token = request_id.set(rid)
        status = 500
        start = time.perf_counter()

        async def send_with_id(msg):
            nonlocal status
            if msg["type"] == "http.response.start":
                status = msg["status"]
                msg["headers"] = list(msg.get("headers", [])) + [(b"x-request-id", rid.encode())]
            await send(msg)

        try:
            await self.app(scope, receive, send_with_id)
        finally:
            took = time.perf_counter() - start
            route, method = _route(scope), scope["method"]
            if route != "site":                  # Caddy logs the static files; we log the API
                HTTP_REQUESTS.labels(method, route, str(status)).inc()
                HTTP_LATENCY.labels(method, route).observe(took)
                level = logging.DEBUG if route in ("/api/health", "/api/tls-ok") else \
                    logging.WARNING if status >= 500 else logging.INFO
                _quiet.log(level, "request", extra={"method": method, "route": route, "status": status,
                                                   "ms": round(took * 1000, 1)})
            request_id.reset(token)
