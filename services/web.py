"""
web -- the public face of the detector: one HTML page (map + table) and a small
read-only JSON API over the events the associator writes to Postgres.

Endpoints
  /                  the events page (services/static/index.html)
  /api/events?days=N detected events from the last N days (1-90, default 7), GeoJSON
  /api/status        feed health and counts, plus the monitoring box
  /healthz           200 if the database answers and a pick arrived in the last
                     STALE_S seconds, else 503 (point an uptime monitor here)

Connects with WEB_PG_DSN, which should be a role that can only SELECT (see
deploy/initdb/). Standard library HTTP server: traffic is light, and Caddy in front
handles TLS and slow clients. Responses are cached for CACHE_S seconds so that a burst
of visitors costs one query.
"""
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import psycopg

from services.common import cfg

STATIC = Path(__file__).parent / "static"
PORT = int(os.environ.get("WEB_PORT", 8080))
DSN = os.environ.get("WEB_PG_DSN") or cfg().pg_dsn
CACHE_S = float(os.environ.get("CACHE_S", 30))
STALE_S = float(os.environ.get("STALE_S", 900))
MAX_EVENTS = 5000
STATIC_TYPES = {                        # the only files served; no path is taken from the URL
    "index.html": "text/html; charset=utf-8",
    "app.js": "text/javascript; charset=utf-8",
    "style.css": "text/css; charset=utf-8",
}

HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": (
        "default-src 'self'; script-src 'self' https://unpkg.com; "
        "style-src 'self' https://unpkg.com; "
        "img-src 'self' data: https://*.tile.openstreetmap.org; "
        "connect-src 'self' https://earthquake.usgs.gov; frame-ancestors 'none'"),
}

_local = threading.local()
_cache, _cache_lock = {}, threading.Lock()


def db():
    """One connection per server thread, reopened if it dropped."""
    con = getattr(_local, "con", None)
    if con is None or con.closed or con.broken:
        con = psycopg.connect(DSN, autocommit=True, connect_timeout=5)
        con.execute("set default_transaction_read_only = on")
        con.execute("set statement_timeout = 5000")
        _local.con = con
    return con


def cached(key, fn):
    now = time.time()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and now - hit[0] < CACHE_S:
            return hit[1]
    val = fn()
    with _cache_lock:
        _cache[key] = (now, val)
    return val


def table_exists(con, name):
    return con.execute("select to_regclass(%s)", (name,)).fetchone()[0] is not None


def events(days):
    con = db()
    feats = []
    if table_exists(con, "events"):
        rows = con.execute(
            "select extract(epoch from origin_utc), lat, lon, n_sta, n_picks, latency_s "
            "from events where origin_utc > now() - make_interval(days => %s) "
            "order by origin_utc desc limit %s", (days, MAX_EVENTS)).fetchall()
        for t, lat, lon, n_sta, n_picks, lat_s in rows:
            feats.append({
                "type": "Feature",
                "geometry": {"type": "Point",
                             "coordinates": [round(lon, 4), round(lat, 4)]},
                "properties": {"origin": float(t), "n_sta": n_sta, "n_picks": n_picks,
                               "latency_s": None if lat_s is None else round(lat_s, 1)},
            })
    return {"type": "FeatureCollection", "days": days, "features": feats}


def status():
    con = db()
    out = {"box": cfg().box, "first_pick_utc": None, "last_pick_utc": None,
           "last_event_utc": None,
           "picks_24h": 0, "events_24h": 0, "events_total": 0}
    if table_exists(con, "picks"):
        out["first_pick_utc"], out["last_pick_utc"], out["picks_24h"] = con.execute(
            "select extract(epoch from min(found_utc)), extract(epoch from max(found_utc)), "
            "count(*) filter (where found_utc > now() - interval '1 day') from picks"
        ).fetchone()
    if table_exists(con, "events"):
        out["last_event_utc"], out["events_24h"], out["events_total"] = con.execute(
            "select extract(epoch from max(origin_utc)), "
            "count(*) filter (where origin_utc > now() - interval '1 day'), count(*) "
            "from events").fetchone()
    for k in ("first_pick_utc", "last_pick_utc", "last_event_utc"):
        out[k] = None if out[k] is None else float(out[k])
    age = None if out["last_pick_utc"] is None else time.time() - out["last_pick_utc"]
    out["feed_ok"] = age is not None and age < STALE_S
    out["stale_after_s"] = STALE_S
    return out


class Handler(BaseHTTPRequestHandler):
    server_version = "quake-detector"
    sys_version = ""

    def send(self, code, body, ctype, cache_s=0):
        if isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", f"public, max-age={int(cache_s)}" if cache_s
                         else "no-store")
        for k, v in HEADERS.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, obj, code=200):
        self.send(code, json.dumps(obj, separators=(",", ":")), "application/json",
                  cache_s=CACHE_S if code == 200 else 0)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        url = urlparse(self.path)
        try:
            name = "index.html" if url.path == "/" else url.path.lstrip("/")
            if name in STATIC_TYPES:
                self.send(200, (STATIC / name).read_bytes(), STATIC_TYPES[name],
                          cache_s=300)
            elif url.path == "/api/events":
                try:
                    days = int(parse_qs(url.query).get("days", ["7"])[0])
                except ValueError:
                    days = 7
                days = min(max(days, 1), 90)
                self.send_json(cached(("events", days), lambda: events(days)))
            elif url.path == "/api/status":
                self.send_json(cached("status", status))
            elif url.path == "/healthz":
                s = status()
                ok = s["feed_ok"]
                self.send(200 if ok else 503, "ok\n" if ok else "feed stale\n",
                          "text/plain")
            else:
                self.send(404, "not found\n", "text/plain")
        except psycopg.Error as e:
            print(f"db error: {e}", flush=True)
            _local.con = None
            self.send_json({"error": "database unavailable"}, code=503)

    def log_message(self, fmt, *args):
        pass                            # Caddy keeps the access log


def main():
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    srv.daemon_threads = True
    print(f"web: listening on :{PORT}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
