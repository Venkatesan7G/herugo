# Deploying to Hetzner

One server, everything in Docker Compose, files stored encrypted on the server's own
disk (Garage). Prices are Hetzner's list prices after the April 2026 increase, without
VAT (add 19% as a private customer in Germany). Check them when you order.

## 0. Before you order

- [ ] Hetzner account verified (ID or credit-card prepayment). **VPN off** whenever you use
      the console: their fraud check rejects VPN addresses.
- [ ] An SSH key on your laptop: `ssh-keygen -t ed25519` (skip if `~/.ssh/id_ed25519.pub` exists).
- [ ] Domain bought, with email forwarding for the addresses the site names
      (hello@, privacy@, abuse@, security@ → your inbox). Most registrars include it.
- [ ] Billing → **cost alert**, e.g. at €15/month. Hetzner has no hard spending cap: an alert
      only emails you. It still catches mistakes early.

## 1. Firewall first (Hetzner Cloud → Firewalls → Create)

| Direction | Protocol | Port | Source | Why |
|---|---|---|---|---|
| in | TCP | 22 | your home IP(s) only | SSH. Add your VPN's exit IP if you SSH through it |
| in | TCP | 80 | any IPv4 + IPv6 | Let's Encrypt and redirects to HTTPS |
| in | TCP | 443 | any IPv4 + IPv6 | the site |
| in | ICMP | – | any | ping, path MTU (optional) |
| out | all | all | any | updates, image pulls, Let's Encrypt, Slack |

Everything else stays closed. This firewall sits outside the server, so it holds even
if a container publishes a port by mistake. Don't use ufw for this: Docker writes its
own iptables rules and skips ufw for published ports. Grafana, pgAdmin and Postgres
listen on 127.0.0.1 only and are reached through SSH.

## 2. The server (Cloud → Create server)

- **Location:** Nuremberg or Falkenstein (Germany).
- **Image:** Ubuntu 24.04.
- **Type:** **CX33**: 4 vCPU, 8 GB RAM, 80 GB disk, €6.49/month, plus €0.50 for the IPv4.
  CX23 (4 GB) is too tight once the converter and monitoring run together. The ARM CAX21
  works too (every image here is multi-arch), but costs more now.
- **Networking:** IPv4 + IPv6. **Firewall:** the one from step 1.
- **SSH key:** yours. **Cloud config:** paste `deploy/cloud-init.yaml` with your key in it.
- **Backups:** off. The server holds encrypted files and short-lived records; database
  backups go off-server separately (task list).

After 2–3 minutes: `ssh herugo@<server-ip>`. Check the hardening:

```bash
sudo sshd -T | grep -E "permitrootlogin|passwordauthentication|allowtcpforwarding"   # no / no / local
docker version && docker compose version
sudo fail2ban-client status sshd
```

## 3. DNS

At your registrar: `A` → the server's IPv4, `AAAA` → its IPv6, for `herugo.com` and
`www.herugo.com` (and `.de` if you use it). Wait until `dig +short herugo.com` shows the IP.

## 4. Code, settings, secrets

```bash
git clone <your repo> herugo && cd herugo          # or copy the tarball over with scp
cp .env.example .env
nano .env        # TLS=acme, DOMAINS=herugo.com, www.herugo.com, ACME_EMAIL=…, PUBLIC_PORT=443, PUBLIC_HTTP_PORT=80
docker compose --profile tools run --rm init-secrets
sudo nano secrets/slack_webhook_url                # your Slack incoming-webhook URL
```

**Back up `secrets/` now**, off the server: `sudo tar czf - secrets | ssh you@laptop 'cat > herugo-secrets.tgz'`
or copy the values into a password manager. Without them you lose the database superuser
and the app's storage key.

About the secrets: they're files, readable only by root on the host. Each container gets
only the ones it lists, at `/run/secrets/<name>`. No secret is an environment variable, so
`docker inspect` and the monitoring containers don't see them. Don't delete the files
after starting: containers read them again on every restart. `.env` holds no secrets any
more.

## 5. Legal pages

Fill every `[PLACEHOLDER]` in `site/imprint.html` and `site/privacy.html`:
- your name and an address where post reaches you (a PO box isn't enough; an
  impressum/virtual-office service can rent you one);
- email, phone, date.

These are drafts that match what the code does. They aren't legal advice: have them
checked (a generator such as e-recht24, or a lawyer) before you advertise the site. Also
sign Hetzner's data processing agreement (AVV) in the console.

## 6. Start

```bash
docker compose up -d --build          # first build: ~10 min (the converter image is the big one)
docker compose ps                      # db-init "exited (0)", everything else running/healthy
docker compose run --rm doctor         # all PASS
docker compose --profile tools run --rm usage --once
curl -sI https://herugo.com | head -1  # HTTP/2 200 with a real certificate
```

Test the alert path:
```bash
docker compose exec alertmanager amtool alert add DeployTest severity=warning --annotation=summary="Alerts reach Slack" --alertmanager.url=http://localhost:9093
```

Grafana, from your laptop: `ssh -N -L 3000:127.0.0.1:3000 herugo@<server-ip>`, then
http://127.0.0.1:3000 (user admin, password: `sudo cat secrets/grafana_password` on the server).

## 7. Updating

```bash
git pull && docker compose up -d --build && docker compose run --rm doctor
docker image prune -f && docker builder prune -f   # reclaim disk from old builds
```

## What it costs

| Item | €/month (no VAT) | Note |
|---|---|---|
| CX33 server | 6.49 | billed while it exists, **on or off** |
| IPv4 | 0.50 | |
| Traffic | 0 | 20 TB outgoing included; incoming is free; €1 per TB above that |
| Domain(s) | ~1.40 | .com + .de per year, spread over 12 months |
| Object storage | 0 now | €6.49/month (1 TB + 1 TB egress) once you move files there |
| **Total** | **~8.40** | **~€10 with VAT** |

**Powering it off at night saves nothing:** Hetzner bills a server for as long as it exists,
on or off. Only deleting it stops the bill, and deleting and recreating it every night
(from a snapshot) would save at most ~€1.30/month while breaking open links, the purge
schedule and certificates. Leave it running.

**Worst case under attack:** incoming traffic is free and Hetzner filters network floods.
What costs money is *outgoing* traffic above 20 TB. A flood of requests for large files (the
PDF engine is 2.3 MB) could, at full line speed for a whole month, reach a few hundred
euros: one reported case was €188 for 176 TB. The alerts
`TrafficUnusuallyHigh` (>20 GB/hour) and `TrafficBudgetAtRisk` (>500 GB/day) reach Slack
long before that. If it happens: block the sources in the Hetzner firewall, or
`docker compose stop caddy` until it passes.

## Object storage later (not needed to start)

The app and the worker deliberately have no internet access, and Hetzner Object Storage
is on the internet. Moving files there needs one small egress proxy that lets them reach
only `*.your-objectstorage.com:443`. That's a task on the list, not a .env change. Until
then Garage on the server's disk is fine: 80 GB holds a lot of 25 MB shares that live at
most 7 days.
