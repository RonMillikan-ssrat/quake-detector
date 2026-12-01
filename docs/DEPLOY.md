# Deploying quake-detector as a public site

Goal: the live detector running 24/7 on one small rented server, with a public page that
shows each detection on a map and says whether the official catalog has it.

```
TexNet SeedLink ──▶ ingest ──▶ Redis ──▶ picker (PhaseNet) ──▶ associator ──▶ Postgres
                                                                               │ read-only
                          browser ◀── HTTPS ── Caddy ◀── web (page + JSON) ◀───┘
                             └──▶ USGS ComCat (catalog comparison, done in the browser)
```

Everything lives in `deploy/`. The development `docker-compose.yml` and `k8s/` are unchanged.

## What a visitor sees

`services/web.py` serves one page (`services/static/`) and a small JSON API:

| URL | Content |
|---|---|
| `/` | Map and table of detections (1, 7, 30 or 90 days), detector status, and a warning that this is not an official catalog |
| `/api/events?days=N` | Detections as GeoJSON |
| `/api/status` | Last pick, last event, 24 h counts, monitoring box |
| `/healthz` | 200 if a pick arrived in the last 15 min, else 503. Point an uptime monitor here |

The page asks USGS ComCat for the same box and time window and marks each detection as
**also in catalog** (origin within 10 s and 30 km) or **not in catalog**. Catalog events the
detector missed show as hollow circles. It compares only from the detector's first pick
onward, so the time before the server started does not count as misses. If USGS is down,
the page still shows detections and says matches are unavailable.

Depth is not shown, because the README says depths are not meaningful.

## Cost

Prices are per month, before VAT, as of December 2026. Hetzner raised prices in April
2026, so check its pricing page before ordering.

| Item | Choice | Cost |
|---|---|---|
| Server | Hetzner Cloud CX23 (2 vCPU, 4 GB RAM, 40 GB disk), US location | about €5.50 |
| …or more RAM headroom | Hetzner CX33 (4 vCPU, 8 GB) | about twice that; check the pricing page |
| …or a US-only provider | DigitalOcean Basic 2 vCPU / 4 GB | about $24 |
| Server backups (optional) | provider snapshots, 20% of the server price | about €1.10 |
| Domain | any registrar, e.g. `.org` or `.net` | about $1 (≈ $10–15 a year) |
| HTTPS certificate | Let's Encrypt, automatic through Caddy | $0 |
| Seismic data and catalog | TexNet SeedLink, USGS ComCat | $0 |
| Map tiles | OpenStreetMap | $0 at low traffic (see below) |
| Uptime alerts | free tier of UptimeRobot, Better Stack or Healthchecks.io | $0 |
| **Total** | | **about $7–9 a month on Hetzner, about $30 on DigitalOcean** |

Why it is this cheap:
- **CPU is not the constraint.** The Phase 3 live run logged 0.31–0.43 s of PhaseNet
  inference per 10 s cycle for all 33–36 stations, about 4% of one core, so one picker is
  enough (`SHARDS=1`).
- **RAM is the constraint.** The k8s manifests request 1 GB per picker, and PyTorch,
  ObsPy and PyOcto are each loaded in their own container. My estimate is 2.5–3 GB in
  total, but **I have not measured it under compose**. On a 4 GB server, add 2 GB of swap
  (step 3), check `docker stats` on the first day, and move to 8 GB if the picker is near
  its 2 GB limit.
- **Traffic is tiny.** The page is about 12 KB plus Leaflet from a CDN, and API answers
  are cached for 30 s, so a burst of visitors costs one database query. Hetzner includes
  20 TB of traffic a month.
- **Storage grows slowly.** Picks are the largest table, roughly tens of thousands of rows
  a day at about 100 bytes each, or a few hundred MB a year.

Costs that would appear later, not now:
- **Map tiles.** OpenStreetMap's tile servers are free for light use only, under their tile
  usage policy. If the site gets real traffic, switch to a tile provider's free tier
  (MapTiler, Stadia, or Protomaps hosted on the server). This is a one-line change in `app.js`.
- **Alerts by email or text.** Email can be free at low volume; text messages cost per message.

## Before going public: ask TexNet

The detector reads TexNet's public real-time SeedLink server around the clock, and the page
republishes results derived from TexNet data. Email TexNet / the UT Bureau of Economic
Geology first: describe the project, ask whether continuous use of
`rtserve.beg.utexas.edu` for a public site is acceptable, and ask how they want to be
credited. The footer already credits them. This costs nothing, and their answer matters
more than any other item in this plan.

## Step by step

### 1. Create the server
- Ubuntu 24.04 LTS, the size from the table, in a US location (Ashburn or Hillsboro).
- Add your SSH key when creating it, and turn off password login.
- Cloud firewall: allow inbound TCP 22, 80 and 443 (and UDP 443 for HTTP/3) only. Redis and
  Postgres are not published by the compose file, so they are reachable only inside Docker.

### 2. Install Docker
```bash
curl -fsSL https://get.docker.com | sh
```

### 3. Add swap (4 GB servers)
```bash
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
echo '/swapfile none swap sw 0 0' >> /etc/fstab
```

### 4. Get the code and set secrets
```bash
git clone https://github.com/RonMillikan-ssrat/quake-detector /opt/quake-detector
cd /opt/quake-detector/deploy
cp .env.example .env
sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$(openssl rand -hex 24)/; s/^WEB_DB_PASSWORD=.*/WEB_DB_PASSWORD=$(openssl rand -hex 24)/" .env
chmod 600 .env
```
Compose refuses to start if either password is missing. The passwords take effect when
the database volume is first created; changing them later in `.env` does not change them
in Postgres.

### 5. Start it
```bash
docker compose up -d --build
docker compose logs -f ingest picker associator
```
The first build downloads CPU-only PyTorch and bakes in the PhaseNet weights (several
minutes). Within about two minutes the picker should log `33 sta` or so. Open
`http://SERVER_IP/`; **Detector** should read *online* once the first pick is stored.

### 6. Add the domain
Point an `A` record (for example `quakes.yourdomain.org`) at the server IP. Then:
```bash
sed -i 's/^SITE_ADDRESS=.*/SITE_ADDRESS=quakes.yourdomain.org/' .env
docker compose up -d caddy
```
Caddy gets and renews the certificate by itself.

### 7. Monitoring
- Create a free HTTP monitor on `https://quakes.yourdomain.org/healthz`, checked every 5
  minutes, that emails you on anything other than 200. A 503 means no pick for 15 minutes:
  the feed or a service is down.
- Containers restart themselves on crash (`restart: unless-stopped`). Ingest also exits
  after 120 s without data (`STALL_EXIT_S`), which stands in for the Kubernetes liveness
  probe, and is then restarted.
- `docker stats` shows memory per service; `docker compose ps` shows restarts.

### 8. Backups
```bash
crontab -e
# add:
15 9 * * *  /opt/quake-detector/deploy/backup.sh >> /var/log/qd-backup.log 2>&1
```
This keeps 14 nightly dumps in `deploy/backups/`. Copy them off the server now and then, or
turn on the provider's snapshots. The event history is the only thing on the server that
cannot be rebuilt from git.

### 9. Updates
```bash
cd /opt/quake-detector && git pull && cd deploy && docker compose up -d --build
```
Turn on Ubuntu's automatic security updates: `apt install unattended-upgrades`.

Optional pick retention, if the table ever gets large:
```bash
docker compose exec postgres psql -U quake -c "delete from picks where found_utc < now() - interval '180 days'"
```

## What was tested, and what was not

Tested in a sandbox while writing this:
- The web service against `postgres:16-alpine` with the real init script: endpoints, empty
  database (no tables yet), bad query parameters, unknown paths, security headers.
- The read-only role: it can `SELECT` from tables the owner creates later, and is refused on
  `DELETE` and `CREATE`.
- The page in headless Chromium at desktop and phone width, with a synthetic catalog:
  matching, the "not detected" markers, the 1-day window, the catalog-down fallback,
  rejection of non-USGS links in catalog data, and no console errors.
- `docker compose config` on `deploy/docker-compose.yml`, including the refusal to start
  without passwords.

Not tested:
- **The full stack end to end.** The sandbox could not reach TexNet's SeedLink port or
  download PyTorch during `docker build`. The detection services themselves are unchanged
  apart from two indexes and the optional ingest watchdog, but the first run on the server
  is the real test.
- **Memory use under compose** (see Cost).

## Later, if people use it

| Idea | Effort | Cost |
|---|---|---|
| Email alert for each detection above N stations | small: a fourth reader of the `events` stream | free at low volume |
| Per-event page with the record section image (`phase2_review.py` already draws them) | medium | disk only |
| Estimated magnitude (needs amplitude measurements) | medium | none |
| Better locations with a layered velocity model (fixes the ~5 km offset) | medium | none |
| Other basins (Midland, Fort Worth): set a new box in `.env` | small | a second server or a second ingest |
