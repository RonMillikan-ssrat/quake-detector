// Events page: load detections from /api/events, the USGS ComCat catalog for the same
// box and window, match them, and draw a map and a table. No framework, no build step.
"use strict";

const MATCH_DT_S = 10;      // a detection and a catalog event match if their origins are
const MATCH_KM = 30;        // within 10 s and 30 km (detector locations are off by ~5 km)

const $ = (id) => document.getElementById(id);
const map = L.map("map", { scrollWheelZoom: false });
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 13,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);
const layer = L.layerGroup().addTo(map);
let boxDrawn = false;

function km(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180, a = Math.sin((lat2 - lat1) * r / 2) ** 2 +
    Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lon2 - lon1) * r / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}
const link = (c) => c.url ? `, <a href="${c.url}" target="_blank" rel="noopener">USGS page</a>` : "";
const mag = (c) => c.mag == null ? "?" : c.mag.toFixed(1);
const fmtTime = (t) => new Date(t * 1000).toISOString().replace("T", " ").slice(0, 19);
const ago = (t) => {
  const s = Date.now() / 1000 - t;
  return s < 120 ? `${Math.round(s)} s ago` : s < 7200 ? `${Math.round(s / 60)} min ago`
    : s < 172800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`;
};

function td(text) { const c = document.createElement("td"); c.textContent = text; return c; }

async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

async function catalog(box, start) {
  const q = new URLSearchParams({
    format: "geojson", orderby: "time", limit: "2000",
    starttime: new Date(start * 1000).toISOString().slice(0, 19),
    minlatitude: box.minlatitude, maxlatitude: box.maxlatitude,
    minlongitude: box.minlongitude, maxlongitude: box.maxlongitude,
  });
  const g = await getJSON(`https://earthquake.usgs.gov/fdsnws/event/1/query?${q}`);
  return g.features.map((f) => ({
    t: f.properties.time / 1000,
    lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1],
    // only USGS event pages are linked; anything else is dropped
    url: /^https:\/\/earthquake\.usgs\.gov\/[\w\/.-]*$/.test(f.properties.url) ? f.properties.url : null,
    mag: Number.isFinite(f.properties.mag) ? f.properties.mag : null,
    magType: /^\w{1,6}$/.test(f.properties.magType || "") ? f.properties.magType : "",
    used: false,
  }));
}

async function load() {
  const days = Number($("days").value);
  const [st, ev] = await Promise.all([getJSON("/api/status"), getJSON(`/api/events?days=${days}`)]);

  const feed = $("s-feed");
  if (st.feed_ok) { feed.textContent = "online"; feed.className = "value ok"; }
  else {
    feed.textContent = st.last_pick_utc ? `stale (${ago(st.last_pick_utc)})` : "starting";
    feed.className = "value bad";
  }
  $("s-24h").textContent = st.events_24h;
  $("s-win").textContent = ev.features.length;

  const box = st.box;
  if (!boxDrawn) {
    const b = [[box.minlatitude, box.minlongitude], [box.maxlatitude, box.maxlongitude]];
    L.rectangle(b, { color: "#5b6670", weight: 1, fill: false, dashArray: "4 4" }).addTo(map);
    map.fitBounds(b, { padding: [20, 20] });
    boxDrawn = true;
  }

  // Compare only over the time the detector has been running, or catalog events from
  // before it started would all show as "not detected".
  const now = Date.now() / 1000;
  const start = Math.max(now - days * 86400, st.first_pick_utc || now);
  let cat = [], catOk = true;
  try { cat = await catalog(box, start); } catch (e) { catOk = false; console.warn(e); }
  $("cat-note").textContent = catOk ? `${cat.length} catalog events since ${fmtTime(start)} UTC`
    : "Catalog unavailable, so matches are not shown";

  const dets = ev.features.map((f) => {
    const [lon, lat] = f.geometry.coordinates, p = f.properties;
    let best = null, bestDt = Infinity;
    for (const c of cat) {
      const dt = Math.abs(c.t - p.origin);
      if (!c.used && dt < MATCH_DT_S && dt < bestDt && km(lat, lon, c.lat, c.lon) < MATCH_KM) {
        best = c; bestDt = dt;
      }
    }
    if (best) best.used = true;
    return { lat, lon, ...p, match: best };
  });
  $("s-new").textContent = catOk ? dets.filter((d) => !d.match).length : "–";

  layer.clearLayers();
  for (const c of cat.filter((c) => !c.used)) {
    L.circleMarker([c.lat, c.lon], { radius: 6, color: "#8a939b", weight: 2, fill: false })
      .bindPopup(`<b>In catalog, not detected</b><br>${fmtTime(c.t)} UTC<br>` +
        `M${mag(c)} ${c.magType}${link(c)}`)
      .addTo(layer);
  }
  for (const d of [...dets].reverse()) {
    const color = !catOk ? "#5b6670" : d.match ? "#2a6fdb" : "#d6462f";
    L.circleMarker([d.lat, d.lon], { radius: 6, color, weight: 1, fillColor: color, fillOpacity: .8 })
      .bindPopup(`<b>Detection</b><br>${fmtTime(d.origin)} UTC<br>${d.n_sta} stations, ${d.n_picks} picks` +
        (d.match ? `<br>Catalog: M${mag(d.match)}${link(d.match)}`
          : catOk ? "<br>Not in catalog" : ""))
      .addTo(layer);
  }

  const rows = $("rows");
  rows.replaceChildren();
  if (!dets.length) {
    const r = document.createElement("tr"), c = td("No detections in this window yet.");
    c.colSpan = 7; r.append(c); rows.append(r);
  }
  for (const d of dets) {
    const r = document.createElement("tr");
    r.className = !catOk ? "" : d.match ? "match" : "new";
    r.append(td(fmtTime(d.origin)), td(d.lat.toFixed(3)), td(d.lon.toFixed(3)), td(d.n_sta),
      td(d.n_picks), td(d.latency_s == null ? "–" : `${Math.round(d.latency_s)} s`));
    const m = td("");
    if (d.match) {
      const a = document.createElement(d.match.url ? "a" : "span");
      if (d.match.url) { a.href = d.match.url; a.target = "_blank"; a.rel = "noopener"; }
      a.textContent = `M${mag(d.match)} ${d.match.magType}`.trim();
      m.append(a);
    } else m.textContent = catOk ? "not in catalog" : "–";
    r.append(m);
    rows.append(r);
  }
}

function refresh() {
  load().catch((e) => {
    console.error(e);
    $("s-feed").textContent = "unavailable"; $("s-feed").className = "value bad";
  });
}
$("days").addEventListener("change", refresh);
refresh();
setInterval(refresh, 60000);
