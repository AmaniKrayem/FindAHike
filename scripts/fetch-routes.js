// Builds data/routes.json from OpenStreetMap's walking and hiking routes, boiling each one down to
// what the page needs: name, length, start/end, a few access points and a simplified line.
//
//   bun routes --osm            # from data/.osm-routes.json, made by scripts/extract-routes.py
//                               # from a Geofabrik extract (the reliable way; see the README)
//   bun routes                  # from the Overpass API instead, for the AREA below
//   --no-elevation              # skip climb/height (otherwise SRTM tiles go in data/.dem/)
//   bun routes --tile 1         # smaller Overpass queries, if the server keeps timing out
//   bun routes --offline        # build routes.json from the tiles already downloaded
//
// Overpass is a shared, free service: this runs one query at a time and backs off when busy.

import { fetchTiles, height } from "./elevation.js";

const AREA = { south: 50.5, west: -3.5, north: 53.6, east: 1.9 };
const SERVERS = [
  "https://overpass-api.de/api/interpreter",
];
const OUT = new URL("../data/routes.json", import.meta.url);
const CACHE_DIR = new URL("../data/.overpass-cache/", import.meta.url);

const args = process.argv.slice(2);
const tileArg = args.indexOf("--tile");
const TILE = tileArg >= 0 ? Number(args[tileArg + 1]) : 1;
const FRESH = args.includes("--force");
const OFFLINE = args.includes("--offline");
const FROM_OSM = args.includes("--osm");
const OSM_FILE = new URL("../data/.osm-routes.json", import.meta.url);
// Tiles are fetched nearest-first from here (central London), so the useful ones arrive first.
const CENTRE = [51.51, -0.13];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function overpass(query, attempts) {
  let wait = 15_000;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const server = SERVERS[(attempt - 1) % SERVERS.length];
    try {
      const res = await fetch(server, {
        method: "POST",
        headers: { "User-Agent": "FindAHike (personal, non-commercial)" },
        body: new URLSearchParams({ data: query }),
      });
      const text = await res.text();
      if (res.ok && text.startsWith("{")) {
        const json = JSON.parse(text);
        if (json.remark && /runtime error|timed out/i.test(json.remark)) throw new Error(json.remark);
        return json;
      }
      throw new Error(`${res.status} ${text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 160)}`);
    } catch (err) {
      console.warn(`  attempt ${attempt} on ${new URL(server).host} failed: ${err.message}`);
      if (attempt === attempts) break;
      await sleep(wait);
      wait = Math.min(wait * 2, 120_000);
    }
  }
  throw new Error("Overpass kept failing");
}

function tiles() {
  const out = [];
  for (let s = AREA.south; s < AREA.north; s += TILE)
    for (let w = AREA.west; w < AREA.east; w += TILE)
      out.push([s, w, Math.min(s + TILE, AREA.north), Math.min(w + TILE, AREA.east)].map((n) => +n.toFixed(3)));
  const d = ([s, w, n, e]) => ((s + n) / 2 - CENTRE[0]) ** 2 + (((w + e) / 2 - CENTRE[1]) * 0.62) ** 2;
  return out.sort((a, b) => d(a) - d(b));
}

// --- geometry helpers -------------------------------------------------------------------------

const R = 6371;
const rad = (d) => (d * Math.PI) / 180;
function km(a, b) {
  const dLat = rad(b[0] - a[0]);
  const dLng = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const key = (p) => `${p[0].toFixed(5)},${p[1].toFixed(5)}`;
const round = (p) => [+p[0].toFixed(5), +p[1].toFixed(5)];

// Douglas-Peucker on lat/lng, tolerance in degrees (~0.0003 ≈ 30 m).
function simplify(points, tol) {
  if (points.length < 3) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop();
    const [ay, ax] = points[i];
    const [by, bx] = points[j];
    let max = 0;
    let idx = -1;
    for (let k = i + 1; k < j; k++) {
      const [py, px] = points[k];
      const dx = bx - ax;
      const dy = by - ay;
      const len = dx * dx + dy * dy;
      let t = len ? ((px - ax) * dx + (py - ay) * dy) / len : 0;
      t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
      if (d > max) [max, idx] = [d, k];
    }
    if (max > tol) {
      keep[idx] = 1;
      stack.push([i, idx], [idx, j]);
    }
  }
  return points.filter((_, k) => keep[k]);
}

// Joins a relation's ways into as few lines as possible, end to end.
function chain(ways) {
  const lines = ways.map((w) => w.slice());
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < lines.length && !merged; i++) {
      for (let j = i + 1; j < lines.length && !merged; j++) {
        const a = lines[i];
        const b = lines[j];
        const [a0, a1, b0, b1] = [key(a[0]), key(a.at(-1)), key(b[0]), key(b.at(-1))];
        let joined = null;
        if (a1 === b0) joined = a.concat(b.slice(1));
        else if (a1 === b1) joined = a.concat(b.slice(0, -1).reverse());
        else if (a0 === b1) joined = b.concat(a.slice(1));
        else if (a0 === b0) joined = a.slice().reverse().concat(b.slice(1));
        if (joined) {
          lines[i] = joined;
          lines.splice(j, 1);
          merged = true;
        }
      }
    }
  }
  return lines.sort((x, y) => y.length - x.length);
}

function parseDistance(tag) {
  if (!tag) return null;
  const m = String(tag).replace(",", ".").match(/([\d.]+)\s*(km|mi|miles?|m)?/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const unit = (m[2] || "km").toLowerCase();
  if (unit.startsWith("mi")) return n * 1.609;
  if (unit === "m") return n / 1000;
  return n;
}

// The distance tag is often better than the mapped line (which may be incomplete or include
// spurs), but it's sometimes in the wrong units or just wrong, so only trust it when it's close.
const tagged = (tag, measured) => (tag && tag / measured < 2 && tag / measured > 0.5 ? tag : measured);

function summarise(rel) {
  const ways = rel.members
    .filter((m) => m.type === "way" && m.geometry?.length > 1 && !/^(alternative|excursion|approach|connection)$/.test(m.role))
    .map((m) => m.geometry.map((g) => [g.lat, g.lon]));
  if (!ways.length) return null;

  let lengthKm = 0;
  for (const w of ways) for (let i = 1; i < w.length; i++) lengthKm += km(w[i - 1], w[i]);

  const lines = chain(ways);
  const main = lines[0];
  const start = main[0];
  const end = main.at(-1);
  const circular = km(start, end) < 0.5;

  // Points to measure travel time to: both ends, plus evenly spaced points along the main line,
  // since you can often join a long route part-way along.
  const access = [start];
  if (!circular) access.push(end);
  const n = lengthKm > 40 ? 6 : lengthKm > 12 ? 3 : 1;
  for (let i = 1; i <= n; i++) access.push(main[Math.floor((i * (main.length - 1)) / (n + 1))]);

  let [s, w, nn, e] = [90, 180, -90, -180];
  for (const l of ways) for (const [la, lo] of l) [s, w, nn, e] = [Math.min(s, la), Math.min(w, lo), Math.max(nn, la), Math.max(e, lo)];

  const t = rel.tags;
  const tol = lengthKm > 60 ? 0.002 : lengthKm > 15 ? 0.0006 : 0.0002;
  return {
    id: rel.id,
    name: t.name || t["name:en"] || t.ref || `Route ${rel.id}`,
    ref: t.ref || null,
    network: t.network || null,
    operator: t.operator || null,
    website: t.website || t.url || null,
    description: t.description || null,
    lengthKm: +tagged(parseDistance(t.distance), lengthKm).toFixed(1),
    circular: circular || t.roundtrip === "yes",
    bbox: [s, w, nn, e].map((x) => +x.toFixed(5)),
    access: access.map(round),
    lines: lines.slice(0, 20).map((l) => simplify(l, tol).map(round)),
    full: lines, // full-resolution, for elevation; dropped before writing
  };
}

// --- elevation ---------------------------------------------------------------------------------

// Heights every ~50 m along a line.
function sample(line, stepKm = 0.05) {
  const out = [];
  let carry = 0;
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]];
    const d = km(a, b);
    for (let t = carry; t < d; t += stepKm) {
      const f = d ? t / d : 0;
      out.push(height(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f));
    }
    carry = (carry - d) % stepKm;
    if (carry < 0) carry += stepKm;
  }
  out.push(height(...line.at(-1)));
  return out.filter((h) => h != null);
}

// Climb and descent, smoothed over three samples and counting only rises of more than 5 m, which
// keeps radar noise in the terrain data from adding up.
function climb(hs) {
  const sm = hs.map((_, i) => (hs[Math.max(0, i - 1)] + hs[i] + hs[Math.min(hs.length - 1, i + 1)]) / 3);
  let [up, down, ref] = [0, 0, sm[0]];
  for (const h of sm) {
    if (h - ref > 5) [up, ref] = [up + h - ref, h];
    else if (ref - h > 5) [down, ref] = [down + ref - h, h];
  }
  return [up, down];
}

function addElevation(r) {
  let [up, down, hi, lo] = [0, 0, -Infinity, Infinity];
  for (const line of r.full.slice(0, 20)) {
    const hs = sample(line);
    if (hs.length < 2) continue;
    const [u, d] = climb(hs);
    up += u;
    down += d;
    for (const h of hs) [hi, lo] = [Math.max(hi, h), Math.min(lo, h)];
  }
  if (hi === -Infinity) return;
  // A linear route's climb depends on which way you walk it, so take the harder direction.
  r.ascent = Math.round(r.circular ? up : Math.max(up, down));
  r.highest = Math.round(hi);
  r.lowest = Math.round(lo);
  // A 40-point profile of the main line, for the little chart on each card.
  const hs = sample(r.full[0]);
  if (hs.length > 1) r.profile = Array.from({ length: 40 }, (_, i) => Math.round(hs[Math.round((i * (hs.length - 1)) / 39)]));
}

// --- main -------------------------------------------------------------------------------------

if (!FROM_OSM) await Bun.$`mkdir -p ${CACHE_DIR.pathname}`;
const byId = new Map();
let skipped = 0;

// International E-paths are left out: they cross the continent, so each one would come back in
// full with every tile, and in Britain they follow national trails that are already included.
const query = (s, w, n, e) =>
  `[out:json][timeout:300][maxsize:1073741824];relation["type"="route"]["route"~"^(hiking|foot|walking)$"]["network"!="iwn"](${s},${w},${n},${e});out geom;`;

// Fetches one box, splitting it into quarters if Overpass keeps failing on it.
async function fetchBox([s, w, n, e], label) {
  const size = +(n - s).toFixed(3);
  const cacheFile = Bun.file(new URL(`${s}_${w}_${size}.json`, CACHE_DIR));
  if (!FRESH && (await cacheFile.exists())) {
    console.log(`tile ${label} (${s},${w}) cached`);
    return (await cacheFile.json()).elements;
  }
  if (OFFLINE) {
    console.log(`tile ${label} (${s},${w}) not downloaded yet, skipped`);
    return [];
  }
  console.log(`tile ${label} (${s},${w}) fetching…`);
  try {
    const json = await overpass(query(s, w, n, e), size > 0.25 ? 4 : 20);
    await Bun.write(cacheFile, JSON.stringify(json));
    await sleep(5000);
    return json.elements;
  } catch {
    if (size <= 0.25) {
      console.log(`tile ${label} (${s},${w}) kept failing, skipped (run bun routes again later)`);
      skipped++;
      return [];
    }
    const ms = +((s + n) / 2).toFixed(3);
    const mw = +((w + e) / 2).toFixed(3);
    console.log(`tile ${label} splitting into quarters`);
    const out = [];
    for (const [q, box] of [[s, w, ms, mw], [s, mw, ms, e], [ms, w, n, mw], [ms, mw, n, e]].entries())
      out.push(...(await fetchBox(box, `${label}.${q + 1}`)));
    return out;
  }
}

if (FROM_OSM) {
  // The extract's ways are stored once, by id; give each relation its members' geometry as
  // Overpass would, one relation at a time to keep memory down.
  const { relations, ways } = await Bun.file(OSM_FILE).json();
  for (const rel of relations) {
    rel.members = rel.members
      .filter(([ref]) => ways[ref])
      .map(([ref, role]) => ({ type: "way", ref, role, geometry: ways[ref].map(([lat, lon]) => ({ lat, lon })) }));
    byId.set(rel.id, rel);
  }
} else {
  const list = tiles();
  for (const [i, box] of list.entries())
    for (const rel of await fetchBox(box, `${i + 1}/${list.length}`))
      if (rel.tags?.network !== "iwn" && !byId.has(rel.id)) byId.set(rel.id, rel);
}

const routes = [];
for (const rel of byId.values()) {
  const r = summarise(rel);
  rel.members = null; // free the geometry as we go
  if (r && r.lengthKm >= 1) routes.push(r);
}
if (!args.includes("--no-elevation")) {
  await fetchTiles(routes.map((r) => r.bbox));
  // Work through the routes tile by tile, so few tiles need to be in memory at once.
  const tileOf = (r) => `${Math.floor(r.full[0][0][0])},${Math.floor(r.full[0][0][1])}`;
  routes.sort((a, b) => tileOf(a).localeCompare(tileOf(b)));
  routes.forEach((r, i) => {
    addElevation(r);
    if ((i + 1) % 500 === 0) console.log(`  elevation: ${i + 1}/${routes.length}`);
  });
}
for (const r of routes) delete r.full;

// What each route passes (beaches, lakes, pubs…), from scripts/extract-features.py.
const FEATURES_FILE = Bun.file(new URL("../data/.osm-features.json", import.meta.url));
if (FROM_OSM && (await FEATURES_FILE.exists())) {
  const features = await FEATURES_FILE.json();
  for (const r of routes) if (features[r.id]) r.features = features[r.id];
} else if (FROM_OSM) console.log("No data/.osm-features.json: run scripts/extract-features.py for beaches, lakes, pubs and so on.");
routes.sort((a, b) => a.id - b.id);
await Bun.write(
  OUT,
  JSON.stringify({
    fetched: new Date().toISOString(),
    attribution: "© OpenStreetMap contributors, ODbL",
    source: FROM_OSM ? "Geofabrik extract" : "Overpass API",
    routes,
  }),
);
if (skipped) console.log(`${skipped} small tiles were skipped; run bun routes again to fill them in.`);
console.log(`Wrote ${routes.length} routes to data/routes.json (${(Bun.file(OUT).size / 1e6).toFixed(1)} MB)`);
