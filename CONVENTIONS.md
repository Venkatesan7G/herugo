# Conventions

Rules for this codebase, so every file looks like it was written by one person.
Agreed after the browser code grew past one file — see "Why several files" below.

## Layout

```
site/          the browser app (plain ES modules, no build step, no framework)
  core.js      state + small helpers. Imports nothing, so anything may import it.
  viewer.js    pdf.js: opening files, drawing pages, overlays, image extraction
  build.js     pdf-lib: making the finished PDF (also encryption)
  tools.js     extra tools: images ↔ PDF, flatten, text, pictures
  compress.js  reaching a target file size
  metadata.js  reading and removing document metadata
  inspect.js   the "look inside this file" report
  signature.js signatures: draw, upload, select, place
  draw.js      the drawing pad for signatures (pointer events on a canvas)
  reorder.js   drag to reorder the page thumbnails
  geometry.js  page coordinate maths (pure functions, no DOM)
  zip.js       minimal ZIP writer (pure functions)
  crypto.js    the encryption format (pure WebCrypto, no imports)
  transfer.js  talking to /api/: encrypted upload, links, proof of work, conversion (imports crypto.js only)
  app.js       the only file that touches buttons; wires everything together
  vendor/      pdf.js, pdf-lib, the font: committed copies, never edited by hand
app/           the Python side
  api.py       /api/ routes (FastAPI)          store.py    file records + bucket helpers
  db.py        Postgres pool and helpers      schema.sql  every table; migrate.py applies it (db-init)
  config.py    limits, and every server operation (OPS)
  obs.py       JSON logs, request ids, metrics
  worker.py    the only place we decrypt on the server; calls the converter; purges
  streamcrypto.py  the worker's half of the format; must match site/crypto.js
  doctor.py    docker compose run --rm doctor
converter/     the converter image and its HTTP server (standard library only)
monitoring/    Vector, scrape targets, alert rules, Grafana, pgAdmin server list
tests/         interop, converter checks, end-to-end, browser and privacy tests, limits check
scripts/       vendor.mjs (developer: refresh site/vendor from npm), integrity.py (image build)
```

**Import direction is one way:** `app.js` → everything; feature modules → `core.js`,
`geometry.js`, `viewer.js`. Nothing imports `app.js`. Modules never call each other's
interface code; they change state and call `changed()`, and `app.js` redraws.

## Why several files, not one

The single `app.js` was right while it was ~300 lines. At ~900, with signatures,
tools, drawing and export in one file, finding anything meant scrolling past
everything else, and a change in one tool could break another. The split follows one
rule: **a file is one job, and files do not reach into each other's internals.**
This is the layout from here on. No further restructuring — new tools go into
`tools.js` (or their own file if they are large, e.g. `zip.js`).

## Style

- Plain modern JavaScript. No framework, no bundler, no TypeScript. Anything the
  browser cannot run directly is a dependency we have to justify.
- Two-space indent, double quotes, semicolons, `const` unless reassigned.
- `camelCase` for values and functions, `UPPER_SNAKE` for constants.
- Functions are short and named for what they produce (`buildPdf`, `imagesOnPage`).
- DOM is built with the `el()` helper in `core.js`. **Never** `innerHTML`: the page
  runs with Trusted Types, which blocks it, and that blocking is a security feature.
- Comments explain *why*, not *what*. A comment above a block, not at the end of a line.
- User-facing text is plain English, and honest about limits ("the covered text is
  really gone", "pictures of text take more room than text").
- Errors are caught where they can be explained to the user; never a silent `catch {}`
  unless the failure genuinely does not matter (say, a cancelled page render).

## Dependencies

- Every library is pinned to an exact version in `package.json` and committed in
  `site/vendor/` by `scripts/vendor.mjs`. Nothing is ever loaded from a CDN at runtime,
  and the images build without npm.
- Current: pdf.js (viewing), @cantoo/pdf-lib (writing, encryption), Instrument Sans.
  Each one must earn its place; prefer 60 lines of our own (`zip.js`, `draw.js`,
  `reorder.js`) over a library.
- Every script is hash-pinned at image build (`scripts/integrity.py`). A new module
  file in `site/` is picked up automatically; a new library file the page imports needs
  adding to the list in that script (the build stops if index.html has a script
  tag without integrity, or a module in site/ is left out).

## Security rules that code must not break

- Editing makes no network call carrying user data. The only code that sends
  anything is `transfer.js`, and it sends ciphertext only. A key never goes into a
  request: share keys live after "#", job keys are wrapped to the worker.
- Any change to the format in `crypto.js` must be made in `streamcrypto.py` too;
  `tests/test_interop.py` fails otherwise.
- Nothing is logged that identifies a file's content or name. Worker logs say
  what kind of error happened, never what was in the file. Don't put ids or tokens
  in log messages either; `app/obs.py` adds the request id, and Vector's scrubbing
  is a backstop, not the plan.
- Log with `logging` and pass fields as `extra={...}`: they become JSON fields you
  can search (`op:ocr result:failed`). Metric labels are fixed small sets (route
  templates, op names, result kinds), never ids or user input.
- A new failure mode gets a counter in `app/obs.py`, and if someone must act on it,
  a rule in `monitoring/alerts.yml`.
- The Content-Security-Policy and Trusted Types settings in the `Caddyfile` stay.
- New server endpoints go under `/api/` and must work when the container has no
  internet access. Caddy only lets writes through to `/api/files…` and `/api/jobs`;
  a new write endpoint needs a line in the `Caddyfile` too.

## Infrastructure rules

- Everything runs through `docker compose`. No shell scripts to set up or run the system.
- Secrets are files in `./secrets` (made by `init-secrets`), passed to a container with
  compose `secrets:` and read by the code from `NAME_FILE` (`config.secret()`). Never an
  environment variable, never in `.env`, never in an image (`.dockerignore`) or in git.
- Every long-running service uses the `x-hardened` anchor, so its logs are rotated
  and carry the service name Vector needs. Monitoring UIs bind to 127.0.0.1 only.
- A new Python dependency needs a reason in the header of `requirements.txt`, and
  the file is regenerated with hashes (`pip-compile --generate-hashes`).
- Conversions run existing tools (LibreOffice, OCRmyPDF, Ghostscript, pdf2docx) from
  `converter/server.py`; we don't write converters.
- Database changes go into `app/schema.sql` as statements that are safe to run again
  (`CREATE … IF NOT EXISTS`, `ALTER TABLE … ADD COLUMN IF NOT EXISTS`). db-init runs it
  on every `up`. SQL always uses bound parameters (`%s`), never string formatting of values.
- JS libraries are updated with `node scripts/vendor.mjs` on a developer machine and
  committed; the diff of `site/vendor/SOURCES.txt` shows exactly what changed.
