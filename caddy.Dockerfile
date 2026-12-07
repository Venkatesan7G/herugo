# Caddy with the site built in. Caddy serves the static files itself; only /api/
# reaches the Python app.

# ---- the site, every script pinned to its hash (scripts/integrity.py) ----
# No Node and no npm: the libraries are committed in site/vendor/.
FROM python:3.13-alpine@sha256:9ef1a599f863231c3d91e941389bfdc4a2d6070557243d54df1a4e57015b960e AS site
COPY site /site
COPY scripts/integrity.py /integrity.py
RUN python3 /integrity.py /site

FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0

# The official caddy binary carries a Linux "file capability" (permission to use
# ports below 1024). Our compose file drops all capabilities and sets
# no-new-privileges, so Linux refuses to start such a file:
#   exec /usr/bin/caddy: operation not permitted
# We listen on 8080 and don't need it. A plain copy of the file loses the capability.
RUN cp /usr/bin/caddy /usr/bin/caddy.plain && mv /usr/bin/caddy.plain /usr/bin/caddy

# Run as "nobody"; Caddy keeps its local CA in /var/lib/caddy (a Docker volume).
ENV XDG_DATA_HOME=/var/lib/caddy XDG_CONFIG_HOME=/tmp/caddy-config
RUN mkdir -p /var/lib/caddy && chown 65534:65534 /var/lib/caddy
USER 65534:65534

COPY Caddyfile /etc/caddy/Caddyfile
COPY caddy-start.sh /usr/local/bin/caddy-start.sh
COPY --from=site /site /srv
CMD ["sh", "/usr/local/bin/caddy-start.sh"]
