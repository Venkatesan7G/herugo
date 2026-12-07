# Architecture

One rule shapes everything: **the server never holds a key it can use.** The browser
does the editing and the encryption; the server stores and moves ciphertext, runs the
few jobs a browser can't, and deletes things on time.

```mermaid
flowchart LR
  subgraph B[Browser]
    ED[Editor tools<br/>pdf.js + pdf-lib]
    CR[crypto.js + transfer.js<br/>encrypt, keys, links]
    ED --> CR
  end
  CR -- HTTPS, ciphertext only --> CA
  subgraph S[Server - docker compose]
    CA[caddy<br/>TLS, headers, the site]
    AP[app<br/>FastAPI /api/]
    WK[worker<br/>decrypt, convert, purge]
    CV[converter<br/>LibreOffice, OCRmyPDF,<br/>Ghostscript, pdf2docx]
    PG[(postgres<br/>records, queue)]
    GA[(garage<br/>ciphertext only)]
    CA -- internal --> AP
    AP -- data --> PG & GA
    WK -- data --> PG & GA
    WK -- process --> CV
  end
```

## Services, and why each one exists

| Service | Job | Why this choice |
|---|---|---|
| **postgres** 18 | file records, the job queue, wrapped job keys, counters, reports | survives restarts (with Redis, a restart lost every share record and every deletion time); `SKIP LOCKED` queue and `LISTEN/NOTIFY` wake-ups, so no separate broker |
| **db-init** (runs once per `up`) | creates the roles, applies `app/schema.sql`, sets grants | the only user of the superuser password; the app gets a role that can read and write rows, nothing else |
| **garage** v2.6 | the bucket, encrypted parts only | S3 API, so Hetzner Object Storage later is 4 variables; creates its own bucket and key from `.env` |
| **converter** (`converter/`) | OCR, PDF → Word, Office → PDF, PDF/A, compression | the same engines Stirling-PDF wraps (LibreOffice, Tesseract via OCRmyPDF, Ghostscript) plus pdf2docx, behind ~180 lines of standard-library Python instead of a large Java app; one job at a time, each tool killed after 240 s |
| **app** | `/api/`: accept parts, hand them out, enforce limits, queue jobs | thin and stateless; all state lives in postgres and garage |
| **worker** | unwrap key → decrypt in memory → converter → re-encrypt → delete input; deletes expired files every 5 s | the only process of ours that sees plaintext, so it is the only one that can reach the converter |
| **caddy** | TLS (Let's Encrypt with a domain, its own CA on a LAN), headers, the static site, which paths may write, body cap, `/api/` to the app | the only published ports (443, and 80 for Let's Encrypt); serving the site itself keeps Python off the page path |
| **doctor** (on demand) | checks postgres, garage and the converter with the app's credentials | `docker compose run --rm doctor` |
| **pgadmin** (on demand) | look at the database | `docker compose --profile tools up -d pgadmin`, then 127.0.0.1:5050 |
| **init-secrets** (on demand) | makes the secret files in `./secrets` | no network; never overwrites an existing file |
| **usage** (on demand) | live CPU, RAM, network, disk per container, min/max, CSV | reads Docker's stats through the read-only proxy |

Compose starts them in order with health checks: postgres healthy → db-init done →
app and worker (garage healthy too) → caddy once the app is healthy.

**No PgBouncer.** Each process keeps a pool of at most 10 connections (`DB_POOL_SIZE`);
Postgres allows 60. Add it only if the PostgresConnectionsHigh alert keeps firing, and
then keep the worker's `LISTEN` connection direct: transaction pooling breaks `LISTEN`.

**Monitoring** runs alongside and nothing above depends on it:

| Service | Job | Why this choice |
|---|---|---|
| **vector** | reads every container's Docker log file, parses JSON, drops ids/tokens/IP endings in every field, ships to victorialogs | reads files, not the Docker socket (which could also start and stop containers); one small binary. The mounted directory also holds each container's configuration with its environment, so Vector could read secrets passed that way |
| **victorialogs** | stores logs 14 days, 5 GB cap; LogsQL search | one binary, little RAM, no index tuning; same vendor as the metrics store |
| **victoriametrics** | scrapes metrics every 15 s, keeps 30 days | Prometheus-compatible, less RAM and disk than Prometheus |
| **vmalert** | evaluates `monitoring/alerts.yml` every 30 s | plain Prometheus rule format; notifications added when a channel is chosen |
| **cadvisor** | CPU, memory, network, restarts per container | the standard; reads only /sys (cgroups), no capabilities; names come through docker-proxy |
| **docker-proxy** | lets cadvisor list and inspect containers, nothing else | no writes (POST=0), so cadvisor can't start, stop or exec anything; inspect does show environment variables |
| **node-exporter** | the server's CPU, memory, disk space | the standard; read-only view of the host filesystem |
| **postgres-exporter** | connections, database size, rows per table | reads statistics with the `herugo_monitor` role, which can't read data |
| **grafana** | dashboards, log search, alert list | bound to 127.0.0.1; datasources and dashboard come from files in the image |
| **alertmanager** | sends firing alerts to Slack | the only monitoring container with a way out (`alerts-out` network); the webhook URL is a secret file |

## Networks

| Network | On it | Internet |
|---|---|---|
| `edge` | caddy | yes (8080 published) |
| `internal` | caddy, app | no |
| `data` | app, worker, postgres, db-init, garage, postgres-exporter, (pgadmin) | no |
| `process` | worker, converter | no |
| `scrape` | victoriametrics + the metrics ports of app, worker, caddy, postgres-exporter | no |
| `monitoring` | the monitoring services (vector, victorialogs, victoriametrics, vmalert, grafana, cadvisor, node-exporter) | no |
| `dockerapi` | cadvisor, docker-proxy | no |
| `ops` | grafana, (pgadmin) | yes, only so their ports can be published on 127.0.0.1 |
| `alerts-out` | alertmanager | yes, to reach Slack |

Caddy can't reach storage or the converter. The app can't reach the converter. Only
the worker, holding a key for one job, can hand the converter a file, and the
converter can't send it anywhere.

## Who does what

**The browser:** open, view, organise, sign, stamp, redact, password-protect, compress to
a target size, metadata, inspect, export. Also, for anything that leaves the device:
encrypt it, make the key, put the key in the link, decrypt downloads.

**The backend:**

1. **Serve the site** over TLS with strict headers. Every script is pinned to its hash
   at image build (`scripts/integrity.py`): modules through `modulepreload integrity`,
   the pdf.js worker by a SHA-384 the page checks before starting it.
2. **Encrypted file store for sharing:** accept parts, hand them to link holders, count
   downloads, enforce expiry, delete on request, take down after reports.
3. **Conversions** in the converter: searchable PDF, Word, PDF/A, strong compression,
   and Word/Excel/PowerPoint → PDF.
4. **Deletion guarantees:** the worker's purge loop, plus a bucket lifecycle rule (31 days).
5. **Abuse control:** see below.
6. **Later:** passkey accounts and saved files across devices, deletion e-mails, billing.

## Limits without an account

There are no accounts yet, so these apply to everyone (`app/config.py`, and said in the
Share panel before anything is uploaded):

| Limit | Value | How it's counted |
|---|---|---|
| file size | 25 MB | parts per upload (25 MiB after padding) |
| expiry | 1 hour, 1 day or 7 days | |
| downloads | up to 10 | first part fetched = one download |
| new share links | 2 a day per browser, 6 a day per IP | browser: a random id in localStorage (`X-Visitor`); IP: IPv6 counted per /64. Both hashed with a salt that changes daily and is then deleted |
| proof of work | ~0.5 s of the browser's time per upload | Altcha-style: find n with sha256(salt + n) = challenge; signed, single use |
| takedown | 3 reports from 3 different visitors | one visitor reporting three times doesn't count three times |
| upload volume | 600 MB a day per IP | shares and conversion inputs together |
| conversions | 40 a day per IP, 8 open at once overall | the queue cap holds whatever the number of addresses |
| stored data | `STORAGE_CAP_GB` (20) in total | new uploads are refused above it; alert StorageCapReached |

In front of all of this, `ACCESS=invite` (the default) puts one shared password on the
site and the API (`Caddyfile`, `caddy-start.sh`).

No fingerprinting: the only things counted are the IP (hashed) and the random id the
browser keeps for this purpose. The id is needed for the service the user asked for,
which is what TDDDG § 25 allows without consent.

**Why no download-velocity pause yet:** with at most 10 downloads per link, a "too many
downloads in 10 minutes" rule would never trigger. It belongs with accounts, when limits
go up.

## Manage links

Creating a share returns an upload token and a **manage token**; the server stores only
their SHA-256. The sender gets a manage link, `https://site/#m=<id>.<manage token>.<share key>`
(all after `#`, so never sent as part of an address). Opening it shows the file name
(decrypted in the browser), downloads used, expiry, reports, and **Delete now**, from any
device, without an account. `GET /api/files/<id>/manage` and `DELETE /api/files/<id>`
need `X-Manage-Token`.

## The three flows

```mermaid
sequenceDiagram
  participant S as Sender browser
  participant A as app
  participant P as Postgres
  participant G as Garage
  participant V as Receiver browser
  S->>S: key = HKDF(random secret [+ passphrase])
  S->>S: encrypt name + 1 MiB chunks (AES-256-GCM); solve proof of work
  S->>A: POST /api/files (sizes, encrypted name, proof of work)
  A->>P: file row (expires = upload window)
  S->>A: PUT parts (ciphertext)
  A->>G: store f/<id>/<n>
  S->>A: POST complete
  A->>P: state ready, expires = now + lifetime
  Note over S: share link #s=<id>.<secret>, manage link #m=<id>.<token>.<secret>
  V->>A: GET /api/files/<id>
  V->>V: decrypt name (wrong key costs no download)
  V->>A: GET parts (part 0 counts as a download)
  V->>V: decrypt, then save or edit
```

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as app
  participant P as Postgres
  participant W as worker
  participant C as converter
  participant G as Garage
  W->>P: publish public key (every 30 s)
  B->>A: GET /api/process/key
  B->>B: one-time key K; encrypt file with K
  B->>A: upload parts (as for sharing)
  B->>B: wrap K to the worker's key, bound to the upload id
  B->>A: POST /api/jobs (wrapped K)
  A->>P: job row + job_keys row (10 min) + NOTIFY jobs
  W->>P: take job (FOR UPDATE SKIP LOCKED); DELETE job key RETURNING it
  W->>G: fetch parts
  W->>W: unwrap K, decrypt in RAM
  W->>C: POST bytes + extension (no name) over the process network
  C-->>W: converted file (its scratch dir in RAM is deleted)
  W->>W: re-encrypt with K
  W->>G: store result; delete input
  B->>A: poll job, then fetch result
  B->>B: decrypt with K
```

**Purge:** every file row has `expires`. The worker's purge loop deletes the parts and
the row when that time passes. Expiry, the last allowed download (+10 min grace),
"delete now" and a takedown all just move that time. Once a minute it also clears old
rows: spent job keys, jobs older than an hour, counters, yesterday's salt, used
proof-of-work challenges, reports older than 90 days. Jobs whose worker restarted are
marked failed (its private key is gone, so they could never finish).

## What is stored where, and for how long

| Where | What | Lifetime |
|---|---|---|
| garage `f/<id>/<n>` | encrypted parts | until expiry / limit / delete; job input minutes; results 15 min |
| postgres `files` | parts count, nonce prefix, encrypted name, limits, token hashes | until the purge deletes it |
| postgres `job_keys` (unlogged) | the wrapped job key | read once, or 10 min |
| postgres `jobs` | status, result id, request id | 1 h |
| postgres `counters`, `salts` (unlogged) | counts per salted visitor hash; the day's salt | hour or day; salt deleted the next day |
| postgres `reports` | file id, salted visitor hash, reason | 90 days |
| postgres `workers`, `pow_used` (unlogged) | worker public keys; used challenges | minutes |
| worker and converter memory, converter `/tmp` (RAM) | plaintext during one job | the job |
| browser | decrypted files; saved links and the visitor id if kept | the tab; links until they expire |

Unlogged tables skip the write-ahead log and are emptied if Postgres crashes. A wrapped
job key can still reach the data files at a checkpoint; it's wrapped to a key that
exists only in the worker's memory, so a copy is useless once read or once the worker
restarts.

## Front-end integrity

- The libraries are committed in `site/vendor/` (`scripts/vendor.mjs` copies them from
  npm on a developer machine and writes `SOURCES.txt` with every file's sha256). Images
  build without Node or npm.
- The Caddy image build runs `scripts/integrity.py`: every module gets a
  `modulepreload` with `integrity="sha384-…"`, the entry script and stylesheet too, and
  the pdf.js worker's hash is written into `viewer.js`, which checks the worker's bytes
  before starting it (from a `blob:` URL of exactly those bytes). The build prints the
  hash of `index.html`: that one value now stands for the whole front end.
- signature_pad and SortableJS are gone; `draw.js` and `reorder.js` (under 70 lines each)
  do what we used.

## Editor sandbox

Prototype and measurements: [tests/sandbox/README.md](tests/sandbox/README.md). In short:
a sandboxed frame on a separate origin closes navigation, popups and access to keys,
which the current CSP can't; WebRTC stays open in every variant. Recommended as its own
piece of work.

## Debugging map

First: `docker compose run --rm doctor`. Then Grafana (`ssh -L 3000:127.0.0.1:3000`), dashboard
**Herugo**, or Explore → VictoriaLogs. Queries below are LogsQL.

| Symptom | Cause | Look at |
|---|---|---|
| Garage `403 Forbidden: No such key` | Garage made its key from different `.env` values | doctor; then `docker compose down -v` once |
| "Storage isn't answering" in the browser | app → postgres or garage failed | `service:app "STORAGE ERROR"` (names the backend and error); alerts StorageErrors, PostgresDown |
| Convert stays on "Waiting for the processing worker" | worker not running | `docker compose ps`; `service:worker`; alert ServiceDown |
| "The converter isn't available right now" | converter down or still starting | doctor; `service:converter`; alert ConverterUnavailable |
| "The converter couldn't process this file" | the tool refused the file | `service:converter result:refused` (the tool's own last words), then `service:worker op:*` |
| "Without an account you can create 2 share links a day" | the daily share limit | expected; `service:app route:"/api/files" status:429` |
| "The browser check failed" | proof of work expired or reused | reload; `herugo_rate_limited_total` and 400s on `/api/files` |
| App or worker won't start: "db-init" didn't complete | wrong `POSTGRES_PASSWORD` / role passwords | `docker compose logs db-init` |
| One user's request went wrong | anything | their `X-Request-ID` → "Request id" on the dashboard: Caddy, app and worker lines in order |
| 405 / 413 on an API call | Caddy's write rule / body cap | `Caddyfile`; `service:caddy status:405` |
| Link says expired at once | purge time or server clock | pgAdmin, or `docker compose exec postgres psql -U postgres herugo -c "SELECT id, expires FROM files ORDER BY created DESC LIMIT 5"` |
| Files not deleted on time | purge loop stuck or storage down | "Purge lag" on the dashboard; alerts PurgeLagging, PurgeStalled |
| A panel is empty | its scrape target is down | Explore → VictoriaMetrics: `up == 0` |
| No logs in Grafana | vector can't read Docker's files (different data root?) | `docker compose logs vector`; set `DOCKER_DATA_ROOT` in `.env` |

## Moving to Hetzner later

Replace `garage` with Hetzner Object Storage: set `S3_ENDPOINT`, `S3_REGION`, `S3_KEY_ID`,
`S3_SECRET`, `S3_BUCKET`, remove the `garage` service. Nothing else changes, because every
component talks plain S3 and every object is already ciphertext.
