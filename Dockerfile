# One image for the API (app) and the worker. The site is served by Caddy, not here.
FROM python:3.15-slim@sha256:08a4c22c92b79ec821a7ad49768480039ee5b7accac3955228e75366e30abc8e
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt .
# --require-hashes: every package must match the sha256 in requirements.txt.
RUN pip install --no-cache-dir --require-hashes --only-binary=:all: -r requirements.txt
COPY app ./app
# Run as "nobody": a bug in the app can't modify its own code or the OS.
USER 65534:65534
EXPOSE 10007 9100
HEALTHCHECK --interval=30s --timeout=3s --retries=3 \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:10007/api/health', timeout=2)"]
# JSON logs on stdout (app/obs.py); metrics on :9100 for the monitoring network only.
# uvicorn's own access log is off: it prints raw paths, which contain file ids.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "10007", "--no-server-header", "--no-access-log", "--limit-concurrency", "64"]
