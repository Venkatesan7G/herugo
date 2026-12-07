#!/bin/sh
# Starts Caddy. With ACCESS=invite (the default) the site asks for a user name and
# password: the password is the secret file, hashed here at every start.
set -eu
if [ "${ACCESS:-invite}" = "invite" ]; then
  if [ ! -s /run/secrets/alpha_password ]; then
    echo "secrets/alpha_password is missing: docker compose --profile tools run --rm init-secrets" >&2
    exit 1
  fi
  # bcrypt at cost 10: the password is long and random, and checking a wrong one must
  # stay cheap enough that strangers can't tie up the server by guessing.
  hash=$(caddy hash-password --algorithm bcrypt --bcrypt-cost 10 < /run/secrets/alpha_password)
  printf '%s %s\n' "${ALPHA_USER:-herugo}" "$hash" > /tmp/alpha_users
fi
exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
