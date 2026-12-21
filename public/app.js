const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const WALK_KMH = 4; // a steady pace with stops, for "will I finish before dark?"
const HOME_KEY = "findahike.home";
const PREFS_KEY = "findahike.prefs";

// ---- map ------------------------------------------------------------------------------------

const map = L.map("map", { zoomControl: true }).setView([51.5, -0.12], 8);
const OSM = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';
const BASEMAPS = {
  // Stadia needs no key for pages served from localhost.
  simple: ["Simple", "https://tiles.stadiamaps.com/tiles/alidade_smooth/{z}/{x}/{y}{r}.png", { maxZoom: 20, attribution: `&copy; <a href="https://stadiamaps.com/">Stadia Maps</a> &copy; <a href="https://openmaptiles.org/">OpenMapTiles</a> ${OSM}` }],
  osm: ["Detailed", "https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: OSM }],
  topo: ["Terrain", "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png", { subdomains: "abc", maxZoom: 17, attribution: `${OSM}, SRTM &copy; <a href="https://opentopomap.org">OpenTopoMap</a>` }],
};
let baseLayer = null;
function setBasemap(id) {
  const [, url, opts] = BASEMAPS[id] ?? BASEMAPS.simple;
  baseLayer?.remove();
  baseLayer = L.tileLayer(url, opts).addTo(map);
}
// Each route is drawn twice: a white casing underneath, so it stands out on any map.
const casingLayer = L.layerGroup().addTo(map);
const routeLayer = L.layerGroup().addTo(map);
const endsLayer = L.layerGroup().addTo(map);
const ONE_COLOUR = "#0d2149"; // Prussian Blue
let homeMarker = null;
let selectedLayer = null;

// ---- state ----------------------------------------------------------------------------------

let routes = [];
let home = JSON.parse(localStorage.getItem(HOME_KEY) || "null");
let results = [];
let lastQuery = null;

fetch("/data/routes.json")
  .then((r) => r.json())
  .then((d) => {
    routes = d.routes;
    if (!routes.length) status("No routes downloaded yet. Run <code>bun routes</code>, then reload.", "warn");
  });
fetch("/api/status")
  .then((r) => r.json())
  .then((s) => {
    if (!s.traveltimeKey) status("No TravelTime key yet. Copy <code>.env.example</code> to <code>.env</code>, fill it in and restart the server.", "warn");
  });

// ---- form -----------------------------------------------------------------------------------

function nextSaturday() {
  const d = new Date();
  d.setDate(d.getDate() + ((6 - d.getDay() + 7) % 7 || 7));
  return d.toISOString().slice(0, 10);
}

// Things a route can pass, from OpenStreetMap (see scripts/extract-features.py).
const FEATURES = {
  beach: ["🏖️", "Beach"], coast: ["🌊", "Coast"], lake: ["🏞️", "Lake"], river: ["🛶", "River"], waterfall: ["💦", "Waterfall"],
  summit: ["⛰️", "Summit"], viewpoint: ["🔭", "Viewpoint"], castle: ["🏰", "Castle"], pub: ["🍺", "Pub"], cafe: ["☕", "Café"],
};
$("passes").innerHTML = Object.entries(FEATURES)
  .map(([k, [e, l]]) => `<label class="chip"><input type="checkbox" value="${k}"> ${e} ${l}</label>`)
  .join("");

const prefs = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
for (const k of prefs.passes ?? []) {
  const box = document.querySelector(`#passes input[value="${k}"]`);
  if (box) box.checked = true;
}
for (const [id, v] of Object.entries(prefs)) {
  const el = $(id);
  if (!el) continue;
  if (el.type === "checkbox") el.checked = v;
  else el.value = v;
}
$("date").value = nextSaturday();
$("date").min = new Date().toISOString().slice(0, 10);

function savePrefs() {
  const p = {};
  for (const id of ["time", "mode", "walk", "max", "minKm", "maxKm", "minUp", "maxUp", "circular", "dry", "daylight", "roundtrip", "tfl", "sort"]) {
    const el = $(id);
    p[id] = el.type === "checkbox" ? el.checked : el.value;
  }
  Object.assign(p, { wx: prefs.wx, basemap: prefs.basemap, oneColour: prefs.oneColour, passes: wantedFeatures() });
  localStorage.setItem(PREFS_KEY, JSON.stringify(p));
}

const fmtMins = (m) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60}` : ""}`);
function syncLabels() {
  $("maxOut").textContent = fmtMins(+$("max").value);
  $("walkField").hidden = !["public_transport", "train"].includes($("mode").value);
}
$("max").addEventListener("input", syncLabels);
$("mode").addEventListener("change", syncLabels);
syncLabels();

function showHome() {
  if (!home) return;
  $("from").value = home.label;
  $("fromSaved").textContent = "Saved in this browser only.";
  homeMarker?.remove();
  homeMarker = L.circleMarker([home.lat, home.lng], { radius: 8, color: "#0d2149", weight: 2.5, fillColor: "#f6ae2d", fillOpacity: 1 })
    .bindTooltip("Home")
    .addTo(map);
}
showHome();

// Address lookup, through the server (TravelTime's geocoder).
let lookupTimer;
$("from").addEventListener("input", () => {
  clearTimeout(lookupTimer);
  home = null;
  $("fromSaved").textContent = "";
  const q = $("from").value.trim();
  if (q.length < 3) return ($("suggestions").hidden = true);
  lookupTimer = setTimeout(async () => {
    const res = await fetch(`/api/geocode?q=${encodeURIComponent(q)}`);
    const list = await res.json();
    if (!res.ok) return status(esc(list.error), "error");
    $("suggestions").innerHTML = list.map((s, i) => `<li data-i="${i}" tabindex="0">${esc(s.label)}</li>`).join("");
    $("suggestions").hidden = !list.length;
    $("suggestions").onclick = (e) => {
      const li = e.target.closest("li");
      if (!li) return;
      home = list[+li.dataset.i];
      localStorage.setItem(HOME_KEY, JSON.stringify(home));
      $("suggestions").hidden = true;
      showHome();
    };
  }, 300);
});

// ---- search ---------------------------------------------------------------------------------

function status(html, kind = "") {
  $("status").innerHTML = html;
  $("status").className = kind;
}

$("search").addEventListener("submit", async (e) => {
  e.preventDefault();
  savePrefs();
  if (!home) return status("Pick your address from the suggestions first.", "warn");
  const departure = new Date(`${$("date").value}T${$("time").value}`);
  const query = {
    home: { lat: home.lat, lng: home.lng },
    mode: $("mode").value,
    departure: departure.toISOString(),
    maxMinutes: +$("max").value,
    walkMinutes: +$("walk").value,
    walkKmh: WALK_KMH,
    minKm: +$("minKm").value || 0,
    maxKm: +$("maxKm").value || 1e9,
    tflOnly: $("tfl").checked,
  };
  $("go").disabled = true;
  status("Working out travel times…");
  try {
    const res = await fetch("/api/travel-times", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(query) });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    lastQuery = { ...query, departureDate: departure };
    results = routes
      .filter((r) => body.times[r.id])
      .map((r) => {
        const t = body.times[r.id];
        // A linear route with a workable trip home: arrive at one end, leave from the other.
        if (!r.circular && t.trip)
          return { ...r, minutes: Math.round(t.trip.out / 60), point: r.access[t.trip.start], end: r.access[t.trip.end], leaveBy: new Date(t.trip.leaveBy), trip: t.trip };
        return { ...r, minutes: Math.round(t.seconds / 60), point: r.access[t.point], noReturn: !r.circular };
      });
    status("Checking the weather…");
    await addWeather(results, $("date").value);
    status(`Checked ${body.checkedPoints.toLocaleString()} access points on ${routes.length.toLocaleString()} routes.`);
    render();
  } catch (err) {
    status(esc(err.message), "error");
  } finally {
    $("go").disabled = false;
  }
});

const wantedFeatures = () => [...document.querySelectorAll("#passes input:checked")].map((b) => b.value);
$("passes").addEventListener("change", () => {
  savePrefs();
  if (lastQuery) render();
});
for (const id of ["sort", "minUp", "maxUp", "circular", "dry", "daylight", "roundtrip"])
  $(id).addEventListener("change", () => {
    savePrefs();
    if (lastQuery) render();
  });
// Trips home are only worked out for routes in the length range, so a new range means asking again
// (the outward times are cached on the server, so this is quick).
for (const id of ["minKm", "maxKm", "tfl"])
  $(id).addEventListener("change", () => {
    savePrefs();
    if (lastQuery) $("search").requestSubmit();
  });

// ---- weather (Open-Meteo, no key) -----------------------------------------------------------

const WEATHER = {
  0: ["☀️", "Clear"], 1: ["🌤️", "Mostly clear"], 2: ["⛅", "Partly cloudy"], 3: ["☁️", "Overcast"],
  45: ["🌫️", "Fog"], 48: ["🌫️", "Freezing fog"],
  51: ["🌦️", "Light drizzle"], 53: ["🌦️", "Drizzle"], 55: ["🌧️", "Heavy drizzle"], 56: ["🌧️", "Freezing drizzle"], 57: ["🌧️", "Freezing drizzle"],
  61: ["🌦️", "Light rain"], 63: ["🌧️", "Rain"], 65: ["🌧️", "Heavy rain"], 66: ["🌧️", "Freezing rain"], 67: ["🌧️", "Freezing rain"],
  71: ["🌨️", "Light snow"], 73: ["🌨️", "Snow"], 75: ["❄️", "Heavy snow"], 77: ["🌨️", "Snow grains"],
  80: ["🌦️", "Showers"], 81: ["🌧️", "Heavy showers"], 82: ["⛈️", "Violent showers"], 85: ["🌨️", "Snow showers"], 86: ["❄️", "Heavy snow showers"],
  95: ["⛈️", "Thunderstorms"], 96: ["⛈️", "Thunderstorms, hail"], 99: ["⛈️", "Thunderstorms, hail"],
};

async function addWeather(list, date) {
  const daysAhead = (new Date(date) - new Date(new Date().toISOString().slice(0, 10))) / 864e5;
  if (daysAhead > 15) {
    for (const r of list) r.weather = null;
    return;
  }
  // Round to ~10 km cells so nearby routes share a forecast, and ask in batches.
  const cells = new Map();
  for (const r of list) {
    const lat = (r.bbox[0] + r.bbox[2]) / 2;
    const lng = (r.bbox[1] + r.bbox[3]) / 2;
    const k = `${lat.toFixed(1)},${lng.toFixed(1)}`;
    if (!cells.has(k)) cells.set(k, []);
    cells.get(k).push(r);
  }
  const keys = [...cells.keys()];
  const points = keys.map((k) => k.split(",").map(Number));
  const days = await forecast(points, date);
  keys.forEach((k, j) => {
    const w = days[j];
    if (w) w.score = Math.round(100 - (w.rainChance ?? 0) * 0.5 - Math.min(w.rainMm * 4, 30) - Math.max(0, w.wind - 15) * 1.2 - Math.max(0, 4 - w.max) * 2);
    for (const r of cells.get(k)) r.weather = w;
  });
}

// One day's forecast for many points. The Met Office's own model (UKV, ~2 km over the UK, via
// Open-Meteo) covers about a week; later days use Open-Meteo's best blend of models. Forecasts are
// kept for an hour, in this browser, since Open-Meteo counts every point against a rate limit.
const FIELDS = { code: "weather_code", max: "temperature_2m_max", min: "temperature_2m_min", rainMm: "precipitation_sum", rainChance: "precipitation_probability_max", wind: "wind_speed_10m_max", sunset: "sunset" };
const FORECAST_KEY = "findahike.forecasts";
const forecastCache = new Map(
  Object.entries(JSON.parse(localStorage.getItem(FORECAST_KEY) || "{}")).filter(([, v]) => Date.now() - v.t < 36e5),
);
async function forecast(points, date) {
  const days = (new Date(date) - new Date(new Date().toISOString().slice(0, 10))) / 864e5;
  const model = days <= 6 ? "ukmo_seamless" : "best_match";
  const key = (p) => `${date}|${model}|${p[0].toFixed(3)},${p[1].toFixed(3)}`;
  const missing = [...new Map(points.filter((p) => !forecastCache.has(key(p))).map((p) => [key(p), p])).values()];
  for (let i = 0; i < missing.length; i += 100) {
    const batch = missing.slice(i, i + 100);
    const params = new URLSearchParams({
      latitude: batch.map((p) => p[0].toFixed(3)).join(","),
      longitude: batch.map((p) => p[1].toFixed(3)).join(","),
      daily: Object.values(FIELDS).join(","),
      models: model,
      timezone: "Europe/London",
      start_date: date,
      end_date: date,
      wind_speed_unit: "mph",
    });
    const res = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`);
    if (res.status === 429) throw Object.assign(new Error("The weather service is busy; trying again in a minute."), { busy: true });
    if (!res.ok) throw new Error(`Open-Meteo: ${res.status}`);
    let data = await res.json();
    if (!Array.isArray(data)) data = [data];
    data.forEach((d, j) => {
      const w = { source: model === "ukmo_seamless" ? "Met Office" : "Open-Meteo" };
      for (const [name, field] of Object.entries(FIELDS)) w[name] = d.daily[field]?.[0] ?? null;
      forecastCache.set(key(batch[j]), { t: Date.now(), w: w.max == null ? null : w });
    });
  }
  try {
    localStorage.setItem(FORECAST_KEY, JSON.stringify(Object.fromEntries([...forecastCache].filter(([, v]) => Date.now() - v.t < 36e5).slice(-3000))));
  } catch {}
  return points.map((p) => forecastCache.get(key(p))?.w ?? null);
}

// Met Office forecast pages are addressed by geohash.
function geohash(lat, lng, len = 9) {
  const chars = "0123456789bcdefghjkmnpqrstuvwxyz";
  let [la, lo] = [[-90, 90], [-180, 180]];
  let out = "";
  let bit = 0;
  let ch = 0;
  let even = true;
  while (out.length < len) {
    const r = even ? lo : la;
    const v = even ? lng : lat;
    const mid = (r[0] + r[1]) / 2;
    ch <<= 1;
    if (v >= mid) {
      ch |= 1;
      r[0] = mid;
    } else r[1] = mid;
    even = !even;
    if (++bit === 5) {
      out += chars[ch];
      bit = ch = 0;
    }
  }
  return out;
}

// ---- results --------------------------------------------------------------------------------

function finishTime(r) {
  const start = new Date(lastQuery.departureDate.getTime() + r.minutes * 60e3);
  return new Date(start.getTime() + (r.lengthKm / WALK_KMH) * 36e5);
}
const clock = (d) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

const routeColour = (r) => (prefs.oneColour ? ONE_COLOUR : colourFor(r.minutes));
// Bondi Blue (close) through purple to red (far): colours that don't appear on the base maps, unlike
// greens (parks, terrain) and yellows (roads).
function colourFor(minutes) {
  const t = Math.min(1, minutes / Math.max(60, lastQuery.maxMinutes));
  return `hsl(${196 + t * 159} 72% ${38 + Math.sin(t * Math.PI) * 6}%)`; // from Bondi Blue
}

function render() {
  const minKm = +$("minKm").value || 0;
  const maxKm = +$("maxKm").value || Infinity;
  const wanted = wantedFeatures();
  const list = results.filter((r) => {
    if (r.lengthKm < minKm || r.lengthKm > maxKm) return false;
    if ($("circular").checked && !r.circular) return false;
    if ($("roundtrip").checked && r.noReturn) return false;
    if ($("minUp").value && (r.ascent ?? 0) < +$("minUp").value) return false;
    if ($("maxUp").value && (r.ascent ?? Infinity) > +$("maxUp").value) return false;
    if (!wanted.every((k) => r.features?.[k])) return false;
    if ($("dry").checked && r.weather && (r.weather.rainChance > 60 || r.weather.rainMm > 2)) return false;
    if ($("daylight").checked && r.weather && finishTime(r) > new Date(r.weather.sunset)) return false;
    return true;
  });
  const sorters = {
    time: (a, b) => a.minutes - b.minutes,
    weather: (a, b) => (b.weather?.score ?? 0) - (a.weather?.score ?? 0) || a.minutes - b.minutes,
    length: (a, b) => a.lengthKm - b.lengthKm,
    lengthDesc: (a, b) => b.lengthKm - a.lengthKm,
    flat: (a, b) => (a.ascent ?? Infinity) - (b.ascent ?? Infinity),
    hilly: (a, b) => (b.ascent ?? -1) - (a.ascent ?? -1),
  };
  list.sort(sorters[$("sort").value]);

  document.querySelector(".results-head").hidden = false;
  $("count").textContent = `${list.length} hike${list.length === 1 ? "" : "s"}${list.length > 200 ? " (showing 200)" : ""}`;
  const shown = list.slice(0, 200);
  $("results").innerHTML = shown.map(card).join("") || `<li class="empty">Nothing matches. Try a longer travel time or a wider length range.</li>`;

  routeLayer.clearLayers();
  casingLayer.clearLayers();
  endsLayer.clearLayers();
  selectedLayer = null;
  for (const r of shown) {
    const casing = L.polyline(r.lines, { color: "#fff", weight: 6, opacity: 0.85, interactive: false });
    casingLayer.addLayer(casing);
    const line = L.polyline(r.lines, { color: routeColour(r), weight: 3.5, opacity: 0.95 })
      .bindTooltip(`${esc(r.name)} · ${fmtMins(r.minutes)}`, { sticky: true })
      .on("click", () => select(r.id, true));
    line.routeId = r.id;
    line.casing = casing;
    routeLayer.addLayer(line);
  }
  const bounds = routeLayer.getLayers().length ? L.featureGroup(routeLayer.getLayers()).getBounds() : null;
  if (bounds?.isValid()) map.fitBounds(bounds.pad(0.05));
}

function card(r) {
  const w = r.weather;
  const weather = w
    ? `<span class="wx" title="${esc(`${WEATHER[w.code]?.[1] ?? ""} (${w.source})`)}">${WEATHER[w.code]?.[0] ?? "?"} ${Math.round(w.max)}° / ${Math.round(w.min)}°</span>
       <span title="Chance of rain, and how much">💧 ${w.rainChance ?? "–"}% · ${(w.rainMm ?? 0).toFixed(1)} mm</span>
       <span title="Strongest wind">💨 ${Math.round(w.wind)} mph</span>`
    : `<span class="muted">No forecast this far ahead</span>`;
  const finish = finishTime(r);
  const late = w && finish > new Date(w.sunset);
  const [s, wst, n, e] = r.bbox;
  const directions = `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(home.label)}&destination=${r.point[0]},${r.point[1]}&travelmode=${lastQuery.mode === "driving" ? "driving" : lastQuery.mode === "cycling" ? "bicycling" : lastQuery.mode === "walking" ? "walking" : "transit"}`;
  return `<li class="card" data-id="${r.id}">
    <button class="title" data-id="${r.id}">
      <span class="name">${esc(r.name)}</span>
      <span class="time" style="background:${colourFor(r.minutes)}">${fmtMins(r.minutes)}</span>
    </button>
    <div class="facts">
      <span>${r.lengthKm} km</span><span>${r.circular ? "Circular" : "Linear"}</span>
      ${r.network === "nwn" || r.network === "iwn" ? "<span>National trail: pick a section</span>" : ""}
      ${r.operator ? `<span class="muted">${esc(r.operator)}</span>` : ""}
    </div>
    ${r.ascent != null ? `<div class="facts elev"><span title="Total climb (the harder direction, for a linear route)">↗ ${r.ascent.toLocaleString()} m climb</span><span class="muted">${r.lowest}–${r.highest} m high</span>${profile(r)}</div>` : ""}
    ${passes(r)}
    <div class="weather">${weather}</div>
    <div class="facts muted">
      <span>About ${fmtMins(Math.round((r.lengthKm / WALK_KMH) * 60))} walking</span>
      <span class="${late ? "late" : ""}">Done ~${clock(finish)}${w ? ` · sunset ${clock(new Date(w.sunset))}` : ""}</span>
    </div>
    ${r.trip ? `<div class="facts muted"><span title="From the far end, any time between finishing and this gets you home within ${fmtMins(lastQuery.maxMinutes)}">↩ Home from the other end: leave by ${clock(r.leaveBy)}</span></div>` : ""}
    ${r.noReturn ? `<div class="facts late"><span>↩ No trip home from the other end within ${fmtMins(lastQuery.maxMinutes)}</span></div>` : ""}
    <div class="journey" id="journey-${r.id}"></div>
    <nav>
      <a href="https://www.alltrails.com/explore?b_tl_lat=${n}&b_tl_lng=${wst}&b_br_lat=${s}&b_br_lng=${e}" target="_blank" rel="noopener">AllTrails nearby</a>
      <a href="https://www.google.com/search?q=${encodeURIComponent(`site:alltrails.com/trail "${r.name}"`)}" target="_blank" rel="noopener">Find on AllTrails</a>
      <a href="https://hiking.waymarkedtrails.org/#route?id=${r.id}" target="_blank" rel="noopener">Waymarked Trails</a>
      <a href="https://weather.metoffice.gov.uk/forecast/${geohash((s + n) / 2, (wst + e) / 2)}" target="_blank" rel="noopener">Met Office</a>
      <a href="${directions}" target="_blank" rel="noopener">Directions</a>
      ${r.website ? `<a href="${esc(r.website)}" target="_blank" rel="noopener">Website</a>` : ""}
    </nav>
  </li>`;
}

// A small elevation profile of the main line.
function profile(r) {
  const p = r.profile;
  if (!p) return "";
  const [lo, hi] = [Math.min(...p), Math.max(...p, Math.min(...p) + 50)];
  const pts = p.map((h, i) => `${(i / (p.length - 1)) * 100},${22 - ((h - lo) / (hi - lo)) * 20}`).join(" ");
  return `<svg class="profile" viewBox="0 0 100 24" preserveAspectRatio="none" aria-label="Elevation profile, ${lo}–${hi} m"><polygon points="0,24 ${pts} 100,24"/><polyline points="${pts}"/></svg>`;
}

function passes(r) {
  if (!r.features) return "";
  const items = Object.entries(FEATURES)
    .filter(([k]) => r.features[k])
    .map(([k, [e, l]]) => {
      const [n, names] = r.features[k];
      const tip = `${l}${n > 1 ? ` ×${n}` : ""}${names.length ? `: ${names.join(", ")}${n > names.length ? "…" : ""}` : ""}`;
      return `<span class="pass" title="${esc(tip)}">${e}${n > 1 ? `<small>${n}</small>` : ""}</span>`;
    });
  return items.length ? `<div class="passes-row">${items.join("")}</div>` : "";
}

$("results").addEventListener("click", (e) => {
  const btn = e.target.closest("button.title");
  if (btn) select(+btn.dataset.id, false);
});

async function select(id, scroll) {
  const r = results.find((x) => x.id === id);
  if (!r) return;
  document.querySelectorAll(".card.selected").forEach((c) => c.classList.remove("selected"));
  const el = document.querySelector(`.card[data-id="${id}"]`);
  el?.classList.add("selected");
  if (scroll) el?.scrollIntoView({ behavior: "smooth", block: "nearest" });

  selectedLayer?.setStyle({ weight: 3.5, opacity: 0.95 });
  selectedLayer?.casing.setStyle({ weight: 6 });
  selectedLayer = routeLayer.getLayers().find((l) => l.routeId === id);
  selectedLayer?.casing.setStyle({ weight: 10 }).bringToFront();
  selectedLayer?.setStyle({ weight: 6, opacity: 1 }).bringToFront();
  map.fitBounds(L.latLngBounds([[r.bbox[0], r.bbox[1]], [r.bbox[2], r.bbox[3]]]).pad(0.2));
  endsLayer.clearLayers();
  const dot = (p, colour, label) =>
    L.circleMarker(p, { radius: 7, color: "#fff", weight: 2, fillColor: colour, fillOpacity: 1 }).bindTooltip(label, { permanent: true, direction: "top", offset: [0, -6], className: "end-label" }).addTo(endsLayer);
  dot(r.point, "#5b733a", r.end ? "Start" : "Join here");
  if (r.end) dot(r.end, "#b23a2a", "Finish");

  // The journey's legs, fetched once per route.
  const box = $(`journey-${id}`);
  if (!box || box.dataset.loaded) return;
  box.dataset.loaded = "1";
  box.textContent = "Loading the journey…";
  const ask = async (extra) => {
    const res = await fetch("/api/journey", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...lastQuery, ...extra }) });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    return legs(body?.route);
  };
  try {
    const there = await ask({ to: { lat: r.point[0], lng: r.point[1] } });
    // For a linear route, the trip home from the far end, leaving when you finish.
    const home = r.trip ? await ask({ from: { lat: r.end[0], lng: r.end[1] }, departure: new Date(r.trip.finish).toISOString() }) : "";
    box.innerHTML = r.trip ? `<strong>There</strong>${there}<strong>Home</strong>${home || '<p class="muted">No details.</p>'}` : there;
  } catch (err) {
    box.textContent = err.message;
  }
}

function legs(route) {
  if (!route?.parts?.length) return "";
  const MOVE = { walk: "🚶 Walk", car: "🚗 Drive", cycle: "🚲 Cycle", bike: "🚲 Cycle" };
  const TRANSIT = { train: "🚆", rail_national: "🚆", rail_overground: "🚆", bus: "🚌", coach: "🚌", tube: "🚇", rail_underground: "🚇", rail_dlr: "🚈", ferry: "⛴️" };
  const parts = [];
  for (const p of route.parts) {
    const mins = Math.round(p.travel_time / 60);
    if (p.type === "public_transport" || p.line) {
      const where = `${p.departure_station ? ` from ${esc(p.departure_station)}` : ""}${p.arrival_station ? ` to ${esc(p.arrival_station)}` : ""}`;
      parts.push({ text: `${TRANSIT[p.mode] ?? "🚉"} ${esc(p.line ?? p.mode)}${where}`, mins });
    } else if (mins >= 1) {
      const text = MOVE[p.mode] ?? `${esc(p.mode)}`;
      const prev = parts.at(-1);
      if (prev?.move === text) prev.mins += mins;
      else parts.push({ move: text, text, mins });
    }
  }
  const start = route.departure_time ? clock(new Date(route.departure_time)) : null;
  const end = route.arrival_time ? clock(new Date(route.arrival_time)) : null;
  return `<ol class="legs">${start ? `<li class="muted">Leave ${start}</li>` : ""}${parts.map((p) => `<li>${p.text} · ${fmtMins(p.mins)}</li>`).join("")}${end ? `<li class="muted">Arrive ${end}</li>` : ""}</ol>`;
}

// ---- weather overlays -----------------------------------------------------------------------
// Live rain radar (RainViewer, no key), or a grid of the Met Office forecast for the chosen day.

map.createPane("weather").style.zIndex = 350; // under the routes
map.getPane("weather").style.pointerEvents = "none";
const wxLayer = L.layerGroup().addTo(map);
let radarTimer = null;

const SCALES = {
  rain: { label: "Rain on the day (mm)", get: (w) => w.rainMm, text: (v) => (v >= 0.5 ? v.toFixed(v < 10 ? 1 : 0) : ""), stops: [0.5, 2, 5, 10, 20] },
  // Temperature colours stretch over the range on screen, so a 12–14° day still shows contrast.
  temp: { label: "Daytime high (°C)", get: (w) => w.max, text: (v) => `${Math.round(v)}°`, relative: 3 },
  wind: { label: "Strongest wind (mph)", get: (w) => w.wind, text: (v) => `${Math.round(v)}`, stops: [5, 15, 25, 35, 45] },
};
// Soft colour ramps as [value, r, g, b, alpha]; values in between are blended.
const RAMPS = {
  rain: [[0.1, 120, 170, 230, 0], [1, 110, 160, 230, 0.35], [4, 70, 120, 220, 0.5], [10, 90, 80, 200, 0.6], [20, 130, 60, 170, 0.68]],
  temp: [[0, 70, 120, 220, 0.5], [0.25, 110, 180, 225, 0.45], [0.5, 170, 215, 170, 0.42], [0.75, 245, 195, 100, 0.48], [1, 230, 100, 60, 0.55]],
  wind: [[5, 170, 210, 190, 0], [12, 160, 205, 180, 0.3], [22, 230, 200, 110, 0.45], [32, 230, 140, 80, 0.55], [45, 190, 70, 90, 0.65]],
};
function rampRGBA(kind, v) {
  const r = RAMPS[kind];
  if (v <= r[0][0]) return r[0].slice(1);
  for (let i = 1; i < r.length; i++)
    if (v <= r[i][0]) {
      const t = (v - r[i - 1][0]) / (r[i][0] - r[i - 1][0]);
      return r[i].slice(1).map((c, k) => r[i - 1][k + 1] + (c - r[i - 1][k + 1]) * t);
    }
  return r.at(-1).slice(1);
}
function wxColour(kind, v) {
  const [r, g, b, a] = rampRGBA(kind, v);
  return `rgb(${r | 0} ${g | 0} ${b | 0} / ${Math.max(a, 0.15) * 1.5})`;
}

const wxControl = L.control({ position: "topright" });
wxControl.onAdd = () => {
  const div = L.DomUtil.create("div", "wx-control leaflet-bar");
  div.innerHTML = `<strong>Map</strong>
    ${Object.entries(BASEMAPS)
      .map(([v, [l]]) => `<label><input type="radio" name="base" value="${v}"${v === (prefs.basemap || "simple") ? " checked" : ""}> ${l}</label>`)
      .join("")}
    <label><input type="checkbox" id="oneColour"${prefs.oneColour ? " checked" : ""}> Routes in one colour</label>
    <strong class="wx-head">Weather</strong>
    ${[["none", "Off"], ["radar", "Rain radar (live)"], ["rain", "Rain on the day"], ["temp", "Temperature"], ["wind", "Wind"]]
      .map(([v, l]) => `<label><input type="radio" name="wx" value="${v}"${v === (prefs.wx || "none") ? " checked" : ""}> ${l}</label>`)
      .join("")}
    <div id="wxLegend"></div>`;
  L.DomEvent.disableClickPropagation(div);
  div.addEventListener("change", (e) => {
    if (e.target.name === "base") {
      prefs.basemap = e.target.value;
      setBasemap(prefs.basemap);
    } else if (e.target.id === "oneColour") {
      prefs.oneColour = e.target.checked;
      for (const l of routeLayer.getLayers()) l.setStyle({ color: routeColour(results.find((r) => r.id === l.routeId)) });
    } else {
      prefs.wx = e.target.value;
      drawWeather();
    }
    const { basemap, oneColour, wx } = prefs;
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...JSON.parse(localStorage.getItem(PREFS_KEY) || "{}"), basemap, oneColour, wx }));
  });
  return div;
};
wxControl.addTo(map);
setBasemap(prefs.basemap);

function legend(html) {
  document.getElementById("wxLegend").innerHTML = html;
}

async function drawRadar() {
  const res = await fetch("https://api.rainviewer.com/public/weather-maps.json");
  const d = await res.json();
  const frame = d.radar.past.at(-1);
  wxLayer.clearLayers();
  L.tileLayer(`${d.host}${frame.path}/256/{z}/{x}/{y}/2/1_1.png`, {
    pane: "weather",
    opacity: 0.7,
    maxNativeZoom: 7,
    maxZoom: 18,
    attribution: '<a href="https://www.rainviewer.com/">RainViewer</a>',
  }).addTo(wxLayer);
  legend(`As of ${clock(new Date(frame.time * 1000))}`);
}

let wxSeq = 0;
async function drawGrid(kind) {
  const seq = ++wxSeq;
  const date = $("date").value;
  const b = map.getBounds();
  // About 20 columns across the view. The grid snaps to fixed steps so panning reuses forecasts
  // already fetched; rows are closer in degrees so cells are roughly square on the ground.
  const span = b.getEast() - b.getWest();
  const step = [0.02, 0.03, 0.05, 0.08, 0.1, 0.15, 0.2, 0.3, 0.5, 1].find((x) => span / x <= 18) ?? 1;
  const latStep = step * 0.625;
  const [i0, i1] = [Math.floor(b.getSouth() / latStep), Math.ceil(b.getNorth() / latStep)];
  const [j0, j1] = [Math.floor(b.getWest() / step), Math.ceil(b.getEast() / step)];
  const rows = i1 - i0 + 1;
  const cols = j1 - j0 + 1;
  const points = [];
  for (let i = i1; i >= i0; i--) for (let j = j0; j <= j1; j++) points.push([i * latStep, j * step]);
  legend("Loading…");
  let days;
  try {
    days = await forecast(points, date);
  } catch (err) {
    if (err.busy) setTimeout(() => seq === wxSeq && drawGrid(kind), 60e3);
    return legend(esc(err.message));
  }
  if (seq !== wxSeq) return;
  const sc = SCALES[kind];
  let scale = (v) => v;
  let stops = sc.stops;
  if (sc.relative) {
    const vals = days.map((w) => w && sc.get(w)).filter((v) => v != null);
    let [lo, hi] = [Math.min(...vals), Math.max(...vals)];
    if (hi - lo < sc.relative) [lo, hi] = [(lo + hi - sc.relative) / 2, (lo + hi + sc.relative) / 2];
    scale = (v) => (v - lo) / (hi - lo);
    stops = [0, 0.25, 0.5, 0.75, 1].map((t) => lo + t * (hi - lo));
  }

  // One pixel per grid point, stretched over the map: the browser's smoothing blends the points
  // into a continuous field. Pixel centres sit on the grid points, hence the half-step margin.
  const canvas = document.createElement("canvas");
  canvas.width = cols;
  canvas.height = rows;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(cols, rows);
  const sources = new Set();
  points.forEach((p, k) => {
    const w = days[k];
    const v = w && sc.get(w);
    if (v == null) return;
    sources.add(w.source);
    const [r, g, bl, a] = rampRGBA(kind, scale(v));
    img.data.set([r, g, bl, a * 255], k * 4);
  });
  ctx.putImageData(img, 0, 0);
  wxLayer.clearLayers();
  const bounds = [[(i0 - 0.5) * latStep, (j0 - 0.5) * step], [(i1 + 0.5) * latStep, (j1 + 0.5) * step]];
  L.imageOverlay(canvas.toDataURL(), bounds, { pane: "weather", className: "wx-field", interactive: false }).addTo(wxLayer);

  // A few labels, every third point.
  points.forEach((p, k) => {
    const row = i1 - Math.floor(k / cols);
    const col = j0 + (k % cols);
    if (row % 3 || col % 3) return;
    const v = days[k] && sc.get(days[k]);
    const text = v == null ? "" : sc.text(v);
    if (text) L.marker(p, { pane: "weather", interactive: false, icon: L.divIcon({ className: "wx-label", html: text, iconSize: [36, 14] }) }).addTo(wxLayer);
  });

  const day = new Date(`${date}T12:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  legend(
    sources.size
      ? `${sc.label}, ${day}<div class="wx-scale">${stops.map((v) => `<span style="background:${wxColour(kind, scale(v))}">${Number.isInteger(v) ? v : v.toFixed(1)}</span>`).join("")}</div><small>${[...sources].join(" + ")}</small>`
      : `No forecast for ${day} yet (up to 16 days ahead)`,
  );
}

function drawWeather() {
  const kind = prefs.wx || "none";
  clearInterval(radarTimer);
  wxLayer.clearLayers();
  wxSeq++;
  legend("");
  if (kind === "radar") {
    drawRadar().catch((err) => legend(esc(err.message)));
    radarTimer = setInterval(() => drawRadar().catch(() => {}), 5 * 60e3);
  } else if (kind !== "none") drawGrid(kind);
}

let wxMoveTimer;
map.on("moveend", () => {
  if (!["rain", "temp", "wind"].includes(prefs.wx)) return;
  clearTimeout(wxMoveTimer);
  wxMoveTimer = setTimeout(() => drawGrid(prefs.wx), 300);
});
$("date").addEventListener("change", () => ["rain", "temp", "wind"].includes(prefs.wx) && drawGrid(prefs.wx));
drawWeather();
