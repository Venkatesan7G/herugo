"""Creates the secrets in ./secrets, once: docker compose --profile tools run --rm init-secrets

Each secret is a file. Compose mounts a file only into the containers that list it,
at /run/secrets/<name>, so secrets never sit in environment variables (where
`docker inspect`, child processes and crash reports would see them).

  - a file that exists is never changed (re-running is safe);
  - a missing one is taken from the old .env variable if that's still set (moving an
    existing install over), otherwise generated at random;
  - the directory is made readable by root only; the files inside are readable by
    any user *in a container that mounts them*, because each container runs as its own
    non-root user. On the host, only root can get to them.

It prints the names it wrote, never the values. Keep a copy of the folder somewhere
safe and offline (a password manager): losing postgres_password locks you out of the
database's superuser, losing s3_secret locks the app out of its files.
"""
import os
import secrets
from pathlib import Path

DIR = Path(os.environ.get("SECRETS_DIR", "/secrets"))


def hex32() -> str:
    return secrets.token_hex(32)


# name → (old .env variable, how to make a new one)
SECRETS = {
    "postgres_password":   ("POSTGRES_PASSWORD", hex32),
    "pg_app_password":     ("PG_APP_PASSWORD", hex32),
    "pg_monitor_password": ("PG_MONITOR_PASSWORD", hex32),
    # On Hetzner Object Storage: replace these two files with the keys from the console.
    "s3_key_id":           ("S3_KEY_ID", lambda: "GK" + secrets.token_hex(12)),
    "s3_secret":           ("S3_SECRET", hex32),
    "garage_rpc_secret":   ("GARAGE_RPC_SECRET", hex32),          # Garage wants 32 bytes, hex
    "garage_admin_token":  ("GARAGE_ADMIN_TOKEN", hex32),
    "grafana_password":    ("GRAFANA_PASSWORD", lambda: secrets.token_urlsafe(18)),
    # What invited testers type into the browser (ACCESS=invite).
    "alpha_password":      ("ALPHA_PASSWORD", lambda: secrets.token_urlsafe(18)),
    # Not random: paste your Slack incoming-webhook URL here. Until then alerts fail to send.
    "slack_webhook_url":   ("SLACK_WEBHOOK_URL", lambda: "https://hooks.slack.com/services/REPLACE/WITH/YOURS"),
}


def main() -> None:
    DIR.mkdir(exist_ok=True)
    os.chmod(DIR, 0o700)
    for name, (old_env, make) in SECRETS.items():
        path = DIR / name
        if path.exists() and path.read_text().strip():
            how = "kept"
        else:
            value = os.environ.get(old_env, "").strip()
            how = f"moved from {old_env}" if value else "generated"
            path.write_text((value or make()) + "\n")
        os.chmod(path, 0o644)
        print(f"  {name:22} {how}")
    print(f"done: {DIR} (host: ./secrets). Back it up offline; remove the old values from .env.")


if __name__ == "__main__":
    main()
