"""Sets up the database; run by the one-shot `db-init` service before app and worker.

  1. roles: herugo_app (the app and worker: read/write rows, nothing else) and
     herugo_monitor (postgres-exporter: statistics only). Passwords come from
     secrets/ and are re-applied every run, so changing those files is enough.
  2. schema.sql (safe to run again), then the grants.
  3. secrets the app needs once, e.g. the key that signs proof-of-work challenges.

Only this step uses the Postgres superuser password; the app never sees it.
Run: docker compose run --rm db-init   (compose also runs it on every `up`)
"""
import os
import secrets
import sys
from pathlib import Path

import psycopg
from psycopg import sql

from .config import secret

ROLES = {
    "herugo_app": ("PG_APP_PASSWORD", []),
    "herugo_monitor": ("PG_MONITOR_PASSWORD", ["pg_monitor"]),
}


def main() -> None:
    url = os.environ.get("POSTGRES_ADMIN_URL", "")
    if not url:
        sys.exit("POSTGRES_ADMIN_URL is not set")
    admin_password = secret("POSTGRES_PASSWORD")
    with psycopg.connect(url, autocommit=True, connect_timeout=10,
                         **({"password": admin_password} if admin_password else {})) as conn:
        conn.execute("SELECT pg_advisory_lock(7461)")              # two runs at once: one waits
        for role, (env, member_of) in ROLES.items():
            password = secret(env)
            if not password:
                sys.exit(f"{env} is not set")
            exists = conn.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,)).fetchone()
            verb = "ALTER" if exists else "CREATE"
            conn.execute(sql.SQL(verb + " ROLE {} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD {}")
                         .format(sql.Identifier(role), sql.Literal(password)))
            for group in member_of:
                conn.execute(sql.SQL("GRANT {} TO {}").format(sql.Identifier(group), sql.Identifier(role)))
            print(f"role {role}: {'updated' if exists else 'created'}")

        conn.execute(Path(__file__).with_name("schema.sql").read_text())
        conn.execute("REVOKE ALL ON SCHEMA public FROM PUBLIC")
        conn.execute("GRANT USAGE ON SCHEMA public TO herugo_app")
        conn.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO herugo_app")
        conn.execute("REVOKE ALL ON settings FROM herugo_app")
        conn.execute("GRANT SELECT ON settings TO herugo_app")
        conn.execute("INSERT INTO settings (name, value) VALUES ('pow_secret', %s) ON CONFLICT DO NOTHING",
                     (secrets.token_hex(32),))
        tables = conn.execute("SELECT count(*) AS n FROM pg_tables WHERE schemaname = 'public'").fetchone()[0]
        print(f"schema: {tables} tables, grants applied")
        conn.execute("SELECT pg_advisory_unlock(7461)")
    print("db-init done")


if __name__ == "__main__":
    main()
