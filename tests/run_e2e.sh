#!/usr/bin/env bash
# Developer test only (not part of running the system): a throwaway Postgres, a
# stand-in S3 (moto), the converter, the API and the worker, and Caddy with the real
# Caddyfile in front, serving the site built exactly as the image builds it.
# Needs: postgres (initdb/pg_ctl), moto_server, caddy, node, and the converter's tools.
#   CADDY=/path/to/caddy tests/run_e2e.sh        UI=1 adds the browser test
set -euo pipefail
cd "$(dirname "$0")/.."
W=$(mktemp -d); trap 'pg_ctl -D "$W/pg" stop -m fast >/dev/null 2>&1 || true; kill $(jobs -p) 2>/dev/null; rm -rf "$W"' EXIT
PGBIN=${PGBIN:-$(dirname "$(ls /usr/lib/postgresql/*/bin/initdb 2>/dev/null | tail -1)")}
export PATH="$PGBIN:$PATH"

initdb -D "$W/pg" -U postgres --auth=trust -E UTF8 --locale=C.UTF-8 >/dev/null
pg_ctl -D "$W/pg" -o "-p 5439 -k $W" -l "$W/pg.log" start >/dev/null
createdb -h 127.0.0.1 -p 5439 -U postgres herugo
POSTGRES_ADMIN_URL=postgresql://postgres@127.0.0.1:5439/herugo PG_APP_PASSWORD=app PG_MONITOR_PASSWORD=mon python3 -m app.migrate

echo app > "$W/pg_app_password"                     # passwords from files, as in compose
export DATABASE_URL=postgresql://herugo_app@127.0.0.1:5439/herugo DB_PASSWORD_FILE="$W/pg_app_password" \
  S3_ENDPOINT=http://127.0.0.1:5055 S3_KEY_ID=test S3_SECRET=test S3_BUCKET=herugo \
  CONVERTER_URL=http://127.0.0.1:8090 POW_MAX=${POW_MAX:-20000} SHARES_PER_DAY_IP=50
moto_server -p 5055 >"$W/moto.log" 2>&1 &
python3 converter/server.py 8090 >"$W/converter.log" 2>&1 &
sleep 2
python3 -c "import boto3; boto3.client('s3',endpoint_url='$S3_ENDPOINT',aws_access_key_id='test',aws_secret_access_key='test',region_name='us-east-1').create_bucket(Bucket='herugo')"
uvicorn app.main:app --port 10007 --no-server-header --no-access-log >"$W/api.log" 2>&1 &
METRICS_PORT=9101 python3 -m app.worker >"$W/worker.log" 2>&1 &

cp -r site "$W/site" && python3 scripts/integrity.py "$W/site"
ACCESS=open APP=127.0.0.1:10007 PORT=8443 SITE="$W/site" METRICS_PORT=9181 XDG_DATA_HOME=$W XDG_CONFIG_HOME=$W \
  "${CADDY:-caddy}" run --config Caddyfile --adapter caddyfile >"$W/caddy.log" 2>&1 &
sleep 4
BASE=https://127.0.0.1:8443; export NODE_TLS_REJECT_UNAUTHORIZED=0
curl -sk -o /dev/null -w "POST / -> %{http_code}\n" -X POST $BASE/
head -c 1200000 /dev/zero | curl -sk -o /dev/null -w "1.2 MB body -> %{http_code}\n" -X PUT --data-binary @- $BASE/api/files/x/parts/0
curl -skI $BASE/app.js | grep -iE "^(cache-control|content-type|content-security)" || true

python3 tests/make_scan.py "$W/scan.pdf"
DIRECT=http://127.0.0.1:10007 node tests/e2e.mjs $BASE "$W/scan.pdf" || { tail -30 "$W"/worker.log "$W"/converter.log; exit 1; }
if [ -n "${UI:-}" ]; then PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers python3 tests/ui_test.py "$BASE" "$W/scan.pdf" || { tail -20 "$W"/api.log "$W"/worker.log; exit 1; }; fi
echo "--- worker log"; cat "$W/worker.log"
echo "--- rows left:"; psql -h 127.0.0.1 -p 5439 -U postgres herugo -Atc \
  "SELECT 'files', count(*) FROM files UNION ALL SELECT 'job_keys', count(*) FROM job_keys UNION ALL SELECT 'jobs', count(*) FROM jobs"
