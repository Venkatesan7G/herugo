# Herugo

A PDF editor that works in the browser, plus conversion and share links that are
end-to-end encrypted. Editing never uploads anything. Converting and sharing send
only data the browser has already encrypted; the key never reaches the server.

> **Status: invite-only alpha.** Not yet recommended for highly sensitive files; see
> [Known limits](#known-limits).

## Project status

This is a private working project that is now public, not a one-off code drop.

- **Where development happens:** on a live test server and on a local machine. This repo
  is a snapshot of that work, so commits arrive in batches, not continuously.
- **Updates will be slow and uneven.** Server testing, fixes and new work run in parallel,
  and a quiet repo doesn't mean the project is abandoned.
- **Current stage:** alpha, deployed and being tested on a server. The service URL will be
  added here once access opens up.
- **Target:** full functionality by Q1 2027. That is a goal, not a promise.
- **Issues and pull requests** are welcome, but replies may be slow.

## Run it

Needs Docker Engine with the Compose plugin. Nothing else is installed on the host.
On a Hetzner server, follow [deploy/DEPLOY.md](deploy/DEPLOY.md) (firewall, hardening,
domain with Let's Encrypt, costs).

```bash
cp .env.example .env                                  # settings only; no secrets in it
docker compose --profile tools run --rm init-secrets  # makes ./secrets once (kept on re-runs)
docker compose up -d --build      # postgres → db-init → app, worker, converter → Caddy; monitoring alongside
docker compose run --rm doctor    # checks Postgres, Garage and the converter with the app's credentials
docker compose --profile tools run --rm usage         # CPU, RAM, network, disk per container, live
```

The site starts **invite-only**: the browser asks for the user name `herugo` and the
password in `secrets/alpha_password`. `ACCESS=open` in `.env` removes that. The imprint,
privacy page and `security.txt` are always public.

To take a shared file down (abuse mail, legal request):
`docker compose exec app python -m app.takedown "<link>"` shows it, `--yes` removes it.

Open `https://<server-ip>:8080` and accept the certificate warning once (Caddy's local
certificate authority). With a domain, `TLS=acme` in `.env` gets a real certificate.

**Secrets** are files in `./secrets`, one per secret, readable only by root on the host.
Each container gets only the ones it needs, at `/run/secrets/<name>`; none is an
environment variable. Back the folder up offline. Changing a file: the role passwords
(`pg_app_password`, `pg_monitor_password`) are applied again on every `up`;
`postgres_password` is fixed when the database is first created; `s3_key_id`/`s3_secret`
are fixed when Garage first starts (`docker compose down -v` resets storage).

To look inside the database: `docker compose --profile tools up -d pgadmin`, then
`http://127.0.0.1:5050` (password: `secrets/postgres_password`; the server entry is already there).

## Logs and metrics

Grafana on `http://127.0.0.1:3000` (user `admin`, password in `secrets/grafana_password`).
On a server it isn't public; open it through SSH: `ssh -L 3000:127.0.0.1:3000 you@server`.

The **Herugo** dashboard opens first: requests and errors, conversions, deletion lag,
CPU and memory per container, the server's disk, firing alerts, and the logs of every
container with a filter at the top.

- **Every container's logs**, searchable for 14 days: Vector reads Docker's log files,
  drops tokens, ids and the end of IP addresses, and ships them to VictoriaLogs.
  In Grafana: Explore → VictoriaLogs, e.g. `service:worker level:error`.
- **One request, end to end:** Caddy gives every request an id and passes it on; the
  app and the worker log it too. Paste it into "Request id" on the dashboard.
  The browser sees it as the `X-Request-ID` response header.
- **Metrics** every 15 s, kept 30 days: our own (`herugo_*`), Caddy, every container
  (cAdvisor), the server (node-exporter).
- **Alerts** in `monitoring/alerts.yml`: files overdue for deletion, a service down,
  restarts, 5xx, storage errors, failing conversions, disk > 80 %, unusual outgoing
  traffic (the part of the bill that can grow). They show in Grafana and go to Slack
  through Alertmanager (put the webhook URL in `secrets/slack_webhook_url`).

Without Grafana: `docker compose logs -f app worker`. Our logs are one JSON object per
line. Storage failures log a line starting with `STORAGE ERROR` naming the S3 error code.

## What runs where

| Tools | Where | What leaves the device |
|---|---|---|
| Organise, Sign, Stamp, Redact, Protect, Compress, Metadata, Export, Inspect | browser | nothing |
| Convert: searchable PDF (OCR), Word, PDF/A, strong compression; opening Word/Excel/PowerPoint files | server (the converter, via the worker) | ciphertext; decrypted only in the worker's and converter's memory for the job |
| Share: link with expiry (1 h – 7 days), up to 10 downloads, passphrase; manage link to check or delete | server (storage only) | ciphertext; the key is in the link after `#` |

Without an account (there are none yet): shared files up to 25 MB (conversions up to
100 MB), 2 share links a day per browser (6 per IP), a proof of work of about half a
second per upload, and, per IP, about 600 MB of uploads and 40 conversions a day. Overall,
all stored files together are capped at 20 GB (`STORAGE_CAP_GB`) and at most 8 conversions
wait or run at once. Details and reasons: [ARCHITECTURE.md](ARCHITECTURE.md#limits-without-an-account).

Services, networks, flows and a symptom → cause table: [ARCHITECTURE.md](ARCHITECTURE.md).

## Files

| File | What it does |
|---|---|
| `compose.yaml` | Seven services on four networks, plus ten for monitoring on three more. Only Caddy publishes a public port; Grafana listens on 127.0.0.1. `doctor` and `pgadmin` are on demand. |
| `.env.example` | Settings: TLS mode and domains, invite or open access, storage cap, ports. No secrets. |
| `app/secrets_init.py` | `init-secrets`: makes the secret files. |
| `app/usage.py` | `usage`: live resource table, min/max, CSV for graphs. |
| `deploy/` | Hetzner runbook (`DEPLOY.md`), first-boot hardening (`cloud-init.yaml`). |
| `site/imprint.html`, `site/privacy.html` | Imprint and privacy policy (drafts with placeholders to fill). |
| `Caddyfile`, `caddy.Dockerfile`, `caddy-start.sh` | TLS, the invite gate, security headers, the static site, which paths may write, body size cap and slow-client timeouts. |
| `scripts/integrity.py` | Image build step: pins every script to its hash. |
| `Dockerfile`, `requirements.txt` | One Python image for `app` and `worker`; every package pinned by sha256. |
| `app/schema.sql`, `app/migrate.py`, `app/db.py` | The database: tables, roles and grants (run by db-init), connection pool. |
| `converter/` | The converter image: Debian tools, hash-pinned Python tools, `server.py`. |
| `app/obs.py` | JSON logs with request ids, and the `herugo_*` metrics on :9100. |
| `monitoring/` | Vector (log cleaning), scrape targets, alert rules, Grafana image, datasources and dashboard. |
| `garage.toml`, `storage/` | Single-node Garage; its keys come from the secret files. |
| `app/api.py` | `/api/`: upload parts, share info and parts, delete, report, jobs. |
| `app/takedown.py` | `takedown`: look up and remove a shared file from its link (abuse and legal requests). |
| `app/worker.py` | Unwraps a job key, decrypts, calls the converter, re-encrypts, deletes; also purges expired files. |
| `app/config.py` | All limits, and every server operation in one table (`OPS`). |
| `app/doctor.py` | What `docker compose run --rm doctor` checks. |
| `site/crypto.js`, `app/streamcrypto.py` | The encryption format, browser and worker halves. |
| `site/transfer.js` | Encrypted upload, share links, server conversions. |
| `site/app.js` | Wires the interface; the only file that touches buttons. |
| `site/draw.js`, `site/reorder.js` | Signature pad and drag-to-reorder (replaced signature_pad and SortableJS). |
| `site/vendor/` | pdf.js, pdf-lib and the font, committed; `SOURCES.txt` lists versions and hashes. Update with `node scripts/vendor.mjs`. |
| `tests/` | Developer tests: crypto interop, API end-to-end, browser test, the editor-sandbox prototype. Not needed to run the system. |

## Adding a server tool

A function in `converter/server.py` (the command to run) and a line in its `OPS`; a
line in `OPS` in `app/config.py` (accepted input, output type); and a choice in the
Convert panel in `site/index.html`.

## How the encryption works

| | |
|---|---|
| File key | 32 random bytes (conversions), or HKDF of a 32-byte link secret (shares) |
| Passphrase | optional; PBKDF2-SHA256, 600k rounds, combined with the link secret |
| Stream | padded to hide the exact size, 1 MiB chunks, AES-256-GCM; chunk number in the nonce, last chunk flagged: no reordering, dropping or truncation |
| Name, size, type | encrypted as well |
| Conversion key | ECDH P-256 with the worker's key → HKDF → AES-GCM, bound to the upload id; the worker's private key lives only in its memory and changes on restart |

## Security choices

- Only Caddy is reachable from outside. The invite password is checked by Caddy and never forwarded to the app. Slow clients are cut off (10 s for headers, 60 s for a body). Writes are allowed only on `/api/files…` and `/api/jobs`, bodies capped at 1.1 MB.
- CSP `default-src 'none'`, Trusted Types, COOP/COEP/CORP, `no-referrer`, TLS 1.3 only.
- Containers drop all capabilities and set `no-new-privileges`; ours run read-only as `nobody`.
- Wrapped job keys are read once or expire in 10 minutes, in an unlogged table; they're wrapped to a key that lives only in the worker's memory.
- The app's database role reads and writes rows; it can't change the schema, roles or the proof-of-work secret.
- The converter has no internet, gets bytes and an extension (never a name), works in RAM, runs as nobody, one job at a time, each tool killed after 240 s.
- Every script the page runs is pinned to its hash at build; a changed file is refused by the browser.
- Python packages are installed with `--require-hashes`. Dependabot proposes updates as pull requests (`.github/dependabot.yml`).
- Rate limits per visitor use a daily-salted hash of the IP, never the IP.
- Logs never contain file names, contents, keys or tokens. Caddy drops all headers and masks IPs to /24 (/48 for IPv6) before writing; paths show `:id` instead of file ids. The converter gets `document.<ext>`, never the real name.
- Monitoring has no public port. App, worker and Caddy share a network only with the metrics store (which won't delete data), not with the logs. Caddy's error log is filtered like its access log, and Vector scrubs ids, tokens and IP endings from every field.
- Secrets are files mounted per container, not environment variables, so `docker inspect`, Vector (which can read Docker's container directory) and cAdvisor (which can inspect containers through the read-only proxy) don't see them.
- Grafana is on a network with internet access (needed to publish its port on 127.0.0.1) and can read the logs. It needs its password and is only reachable through SSH.

## Known limits

- Invite-only access is one shared password. Changing it: edit `secrets/alpha_password`,
  then `docker compose up -d --force-recreate caddy`. Wrong guesses are not blocked, so
  keep the generated random password.
- Only fetching a share's first part counts as a download. Someone with the link could
  fetch the other parts again until the link expires (ciphertext, rate limited).
- The converter is one long-running container: a document that broke into it could see
  files converted afterwards, until it restarts. It has no network.
- One address can fill the conversion queue until its daily allowance is used up.
- The server sees that a file exists, its padded size, upload/download times, and whether it has a passphrase.
- Whoever serves the page could serve different JavaScript. Verifiable builds are planned, not done.
- Conversions decrypt on the server, in memory, for one job.
- Saved links (“Your links in this browser”) live in this browser only; there are no accounts yet.
- Passphrases use PBKDF2; Argon2id is planned.
- Every image is pinned by digest except cAdvisor (`ghcr.io/google/cadvisor`), which is still pinned by version tag only. Dependabot keeps digests current.
- WebRTC can't be switched off by a web page, so a compromised library could still use it to send data out. See [tests/sandbox/README.md](tests/sandbox/README.md).
