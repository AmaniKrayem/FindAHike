// Ground height from SRTM 1-arc-second (~30 m) tiles, the "skadi" set on AWS Open Data
// (https://registry.opendata.aws/terrain-tiles/). Tiles are downloaded once into data/.dem/.

import { gunzipSync } from "bun";

const DIR = new URL("../data/.dem/", import.meta.url);
const URL_FOR = (name) => `https://s3.amazonaws.com/elevation-tiles-prod/skadi/${name.slice(0, 3)}/${name}.hgt.gz`;

const tileName = (lat, lng) => {
  const la = Math.floor(lat);
  const lo = Math.floor(lng);
  return `${la >= 0 ? "N" : "S"}${String(Math.abs(la)).padStart(2, "0")}${lo >= 0 ? "E" : "W"}${String(Math.abs(lo)).padStart(3, "0")}`;
};

/** Downloads every tile that the given [south, west, north, east] boxes touch. */
export async function fetchTiles(boxes) {
  await Bun.$`mkdir -p ${DIR.pathname}`;
  const names = new Set();
  for (const [s, w, n, e] of boxes)
    for (let la = Math.floor(s); la <= Math.floor(n); la++) for (let lo = Math.floor(w); lo <= Math.floor(e); lo++) names.add(tileName(la, lo));
  const missing = [];
  for (const name of names) if (!(await Bun.file(new URL(`${name}.hgt.gz`, DIR)).exists())) missing.push(name);
  console.log(`Elevation: ${names.size} tiles, ${missing.length} to download`);
  let done = 0;
  const worker = async () => {
    while (missing.length) {
      const name = missing.pop();
      const res = await fetch(URL_FOR(name));
      if (res.ok) await Bun.write(new URL(`${name}.hgt.gz`, DIR), await res.arrayBuffer());
      else if (res.status !== 404 && res.status !== 403) throw new Error(`${name}: ${res.status}`);
      if (++done % 10 === 0) console.log(`  ${done} downloaded`);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

// A few tiles at a time in memory (each is 26 MB once unpacked).
const cache = new Map();
function tile(name) {
  if (cache.has(name)) {
    const t = cache.get(name);
    cache.delete(name);
    cache.set(name, t);
    return t;
  }
  const path = new URL(`${name}.hgt.gz`, DIR).pathname;
  let t = null;
  try {
    const raw = gunzipSync(require("fs").readFileSync(path));
    const size = Math.round(Math.sqrt(raw.length / 2));
    t = { size, view: new DataView(raw.buffer, raw.byteOffset, raw.byteLength) };
  } catch {}
  cache.set(name, t);
  if (cache.size > 12) cache.delete(cache.keys().next().value);
  return t;
}

/** Height in metres at a point (bilinear), or null where there's no data. */
export function height(lat, lng) {
  const t = tile(tileName(lat, lng));
  if (!t) return null;
  const n = t.size - 1;
  const x = (lng - Math.floor(lng)) * n;
  const y = (Math.floor(lat) + 1 - lat) * n;
  const x0 = Math.min(Math.floor(x), n - 1);
  const y0 = Math.min(Math.floor(y), n - 1);
  const at = (xx, yy) => {
    const v = t.view.getInt16((yy * t.size + xx) * 2, false);
    return v === -32768 ? null : v;
  };
  const v = [at(x0, y0), at(x0 + 1, y0), at(x0, y0 + 1), at(x0 + 1, y0 + 1)];
  if (v.includes(null)) return v.find((h) => h != null) ?? null;
  const fx = x - x0;
  const fy = y - y0;
  return (v[0] * (1 - fx) + v[1] * fx) * (1 - fy) + (v[2] * (1 - fx) + v[3] * fx) * fy;
}
