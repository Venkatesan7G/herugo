"""Herugo API server (listens on 10007, reached only through Caddy at /api/).

The encrypted upload, share, and processing endpoints (app/api.py). The server
handles ciphertext only. Caddy serves the site itself; this process only answers /api/.
"""
import logging

from botocore.exceptions import BotoCoreError, ClientError
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from . import config, db, obs
from .api import router

obs.setup()

# No auto-generated /docs, /redoc or /openapi.json on a public server.
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(obs.Observe)
log = logging.getLogger("herugo")


# Storage failures become one clear log line (what failed, and the error code) and a
# plain 503 for the browser, instead of a bare 500 with a stack trace nobody reads.
@app.exception_handler(ClientError)
@app.exception_handler(BotoCoreError)
async def s3_down(request: Request, exc: Exception) -> JSONResponse:
    code = getattr(exc, "response", {}).get("Error", {}).get("Code", type(exc).__name__)
    return storage_down(request, "s3", code)


for _err in db.ERRORS:
    @app.exception_handler(_err)
    async def db_down(request: Request, exc: Exception) -> JSONResponse:
        return storage_down(request, "postgres", type(exc).__name__)


def storage_down(request: Request, backend: str, code: str) -> JSONResponse:
    obs.STORAGE_ERRORS.labels(backend).inc()
    route = getattr(request.scope.get("route"), "path", "?")
    log.error("STORAGE ERROR %s %s on %s %s — run: docker compose run --rm doctor", backend, code,
              request.method, route, extra={"backend": backend, "code": code, "route": route})
    return JSONResponse({"detail": "Storage isn't answering right now. Try again in a minute."}, status_code=503)


@app.get("/api/tls-ok")
def tls_ok(domain: str = "") -> JSONResponse:
    """Caddy asks here before making a certificate for the address a visitor used.

    With PUBLIC_HOSTS set (e.g. "herugo.com,herugo.de"), only those names get one;
    otherwise any name does, which is fine on a LAN or a bare IP but would let anyone
    make Caddy create certificates for made-up names on a public server.
    """
    allowed = not config.PUBLIC_HOSTS or domain.lower() in config.PUBLIC_HOSTS
    return JSONResponse({"ok": allowed}, status_code=200 if allowed else 403)


@app.get("/api/health")
def health() -> dict:
    """Used by the Docker healthcheck; reveals nothing about the server."""
    return {"status": "ok"}


app.include_router(router)
