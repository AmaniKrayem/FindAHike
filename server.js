// Local server: serves the page and proxies TravelTime, so the API key stays in .env and never
// reaches the browser or the repo. Listens on localhost only.

const PORT = Number(process.env.PORT || 3000);
const { TRAVELTIME_APP_ID: APP_ID, TRAVELTIME_API_KEY: API_KEY } = process.env;
const TT = "https://api.traveltimeapp.com/v4";
const MODES = new Set(["public_transport", "train", "bus", "coach", "driving", "driving+train", "cycling", "walking"]);
const PT_MODES = new Set(["public_transport", "train", "bus", "coach"]);

const routesFile = Bun.file(new URL("./data/routes.json", import.meta.url));
let routes = null;
async function loadRoutes() {
  if (!routes && (await routesFile.exists())) routes = (await routesFile.json()).routes;
  return routes;
}

const json = (body, status = 200) => Response.json(body, { status });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function traveltime(path, init = {}) {
  if (!APP_ID || !API_KEY) throw Object.assign(new Error("Add TRAVELTIME_APP_ID and TRAVELTIME_API_KEY to .env, then restart."), { status: 500 });
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(TT + path, {
      ...init,
      headers: { "X-Application-Id": APP_ID, "X-Api-Key": API_KEY, "Content-Type": "application/json", ...init.headers },
    });
    if (res.status === 429 && attempt < 3) {
      await sleep(5000 * 2 ** attempt);
      continue;
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = body.description || body.additional_info ? `${body.description ?? ""} ${JSON.stringify(body.additional_info ?? "")}` : res.statusText;
      throw Object.assign(new Error(`TravelTime ${res.status}: ${detail}`), { status: 502 });
    }
    return body;
  }
}

const R = 6371;
const rad = (d) => (d * Math.PI) / 180;
function km(a, b) {
  const h = Math.sin(rad(b[0] - a[0]) / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(rad(b[1] - a[1]) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// The fastest anything gets you, as the crow flies, so we skip points that can't be in range.
const MAX_KMH = { walking: 6, cycling: 25, driving: 110, "driving+train": 160 };

const cache = new Map();

async function travelTimes({ home, mode, departure, maxMinutes, walkMinutes }) {
  if (!MODES.has(mode)) throw Object.assign(new Error(`Unknown mode ${mode}`), { status: 400 });
  const travelTime = Math.min(14400, Math.max(600, Math.round(maxMinutes * 60)));
  const cacheKey = JSON.stringify([home.lat.toFixed(4), home.lng.toFixed(4), mode, departure, travelTime, walkMinutes]);
  if (cache.has(cacheKey)) return cache.get(cacheKey);

  const all = await loadRoutes();
  if (!all) throw Object.assign(new Error("No data/routes.json yet: run `bun routes` first."), { status: 500 });

  const origin = [home.lat, home.lng];
  const reach = (MAX_KMH[mode] ?? 160) * (travelTime / 3600);
  const locations = [{ id: "home", coords: { lat: home.lat, lng: home.lng } }];
  for (const r of all)
    r.access.forEach((p, i) => {
      if (km(origin, p) <= reach) locations.push({ id: `${r.id}:${i}`, coords: { lat: p[0], lng: p[1] } });
    });
  const targets = locations.slice(1).map((l) => l.id);

  const transportation = { type: mode };
  if (PT_MODES.has(mode) && walkMinutes) transportation.walking_time = Math.round(walkMinutes * 60);

  // Up to 2,000 destinations per search and 10 searches per request; each search is one "hit".
  const best = {};
  let hits = 0;
  for (let i = 0; i < targets.length; i += 20000) {
    const chunk = targets.slice(i, i + 20000);
    const searches = [];
    for (let j = 0; j < chunk.length; j += 2000)
      searches.push({
        id: `s${i + j}`,
        departure_location_id: "home",
        arrival_location_ids: chunk.slice(j, j + 2000),
        departure_time: departure,
        travel_time: travelTime,
        properties: ["travel_time"],
        transportation,
      });
    const ids = new Set(["home", ...chunk]);
    const body = await traveltime("/time-filter", {
      method: "POST",
      body: JSON.stringify({ locations: locations.filter((l) => ids.has(l.id)), departure_searches: searches }),
    });
    hits += searches.length;
    for (const result of body.results ?? [])
      for (const loc of result.locations ?? []) {
        const [routeId, point] = loc.id.split(":");
        const seconds = loc.properties?.[0]?.travel_time;
        if (seconds != null && (!best[routeId] || seconds < best[routeId].seconds)) best[routeId] = { seconds, point: Number(point) };
      }
  }

  const out = { checkedPoints: targets.length, hits, times: best };
  cache.set(cacheKey, out);
  return out;
}

// The journey to one point, with its legs, for a route's detail view.
async function journey({ home, to, mode, departure, maxMinutes, walkMinutes }) {
  const transportation = { type: mode };
  if (PT_MODES.has(mode) && walkMinutes) transportation.walking_time = Math.round(walkMinutes * 60);
  const body = await traveltime("/time-filter", {
    method: "POST",
    body: JSON.stringify({
      locations: [
        { id: "home", coords: home },
        { id: "to", coords: to },
      ],
      departure_searches: [
        {
          id: "j",
          departure_location_id: "home",
          arrival_location_ids: ["to"],
          departure_time: departure,
          travel_time: Math.min(14400, Math.round(maxMinutes * 60)),
          properties: ["travel_time", "route"],
          transportation,
        },
      ],
    }),
  });
  return body.results?.[0]?.locations?.[0]?.properties?.[0] ?? null;
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/api/geocode") {
        const q = url.searchParams.get("q") || "";
        const params = new URLSearchParams({ query: q, "within.country": "GB", limit: "5" });
        const body = await traveltime(`/geocoding/search?${params}`, { method: "GET" });
        return json(
          (body.features ?? []).map((f) => ({ label: f.properties?.label ?? f.properties?.name, lng: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] })),
        );
      }
      if (url.pathname === "/api/travel-times" && req.method === "POST") return json(await travelTimes(await req.json()));
      if (url.pathname === "/api/journey" && req.method === "POST") return json(await journey(await req.json()));
      if (url.pathname === "/api/status") return json({ traveltimeKey: Boolean(APP_ID && API_KEY), routes: (await loadRoutes())?.length ?? 0 });

      if (url.pathname === "/data/routes.json") return (await routesFile.exists()) ? new Response(routesFile) : json({ routes: [] });
      const path = url.pathname === "/" ? "/index.html" : url.pathname;
      if (path.includes("..")) return new Response("Not found", { status: 404 });
      const file = Bun.file(new URL(`./public${path}`, import.meta.url));
      return (await file.exists()) ? new Response(file) : new Response("Not found", { status: 404 });
    } catch (err) {
      console.error(err.message);
      return json({ error: err.message }, err.status || 500);
    }
  },
});

console.log(`FindAHike on http://localhost:${server.port}`);
if (!APP_ID || !API_KEY) console.warn("No TravelTime key yet: copy .env.example to .env and fill it in.");
