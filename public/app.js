const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const WALK_KMH = 4; // a steady pace with stops, for "will I finish before dark?"
const HOME_KEY = "findahike.home";
const PREFS_KEY = "findahike.prefs";

// ---- map ------------------------------------------------------------------------------------

const map = L.map("map", { zoomControl: true }).setView([51.5, -0.12], 8);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 18,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map);
const routeLayer = L.layerGroup().addTo(map);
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

const prefs = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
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
  for (const id of ["time", "mode", "walk", "max", "minKm", "maxKm", "circular", "dry", "daylight", "sort"]) {
    const el = $(id);
    p[id] = el.type === "checkbox" ? el.checked : el.value;
  }
  p.wx = prefs.wx;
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
  homeMarker = L.circleMarker([home.lat, home.lng], { radius: 7, color: "#fff", weight: 2, fillColor: "#1f2937", fillOpacity: 1 })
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
      .map((r) => ({ ...r, minutes: Math.round(body.times[r.id].seconds / 60), point: r.access[body.times[r.id].point] }));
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

for (const id of ["sort", "minKm", "maxKm", "circular", "dry", "daylight"])
  $(id).addEventListener("change", () => {
    savePrefs();
    if (lastQuery) render();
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

// One day's forecast for many points. The Met Office's own model (UKV, ~2 km over the UK) goes
// about a week ahead; after that each value falls back to Open-Meteo's best blend of models.
const FIELDS = { code: "weather_code", max: "temperature_2m_max", min: "temperature_2m_min", rainMm: "precipitation_sum", rainChance: "precipitation_probability_max", wind: "wind_speed_10m_max", sunset: "sunset" };
const forecastCache = new Map();
async function forecast(points, date) {
  const key = (p) => `${date}|${p[0].toFixed(3)},${p[1].toFixed(3)}`;
  const missing = [...new Map(points.filter((p) => !forecastCache.has(key(p))).map((p) => [key(p), p])).values()];
  for (let i = 0; i < missing.length; i += 100) {
    const batch = missing.slice(i, i + 100);
    const params = new URLSearchParams({
      latitude: batch.map((p) => p[0].toFixed(3)).join(","),
      longitude: batch.map((p) => p[1].toFixed(3)).join(","),
      daily: Object.values(FIELDS).join(","),
      models: "ukmo_seamless,best_match",
      timezone: "Europe/London",
      start_date: date,
      end_date: date,
      wind_speed_unit: "mph",
    });
    const res = await fetch(`https://api.open-meteo.com/v1/forecast?${params}`);
    if (!res.ok) throw new Error(`Open-Meteo: ${res.status}`);
    let data = await res.json();
    if (!Array.isArray(data)) data = [data];
    data.forEach((d, j) => {
      const day = d.daily;
      const w = { source: day.temperature_2m_max_ukmo_seamless?.[0] != null ? "Met Office" : "Open-Meteo" };
      for (const [name, field] of Object.entries(FIELDS)) w[name] = day[`${field}_ukmo_seamless`]?.[0] ?? day[`${field}_best_match`]?.[0] ?? null;
      forecastCache.set(key(batch[j]), w.max == null ? null : w);
    });
  }
  return points.map((p) => forecastCache.get(key(p)) ?? null);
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

function colourFor(minutes) {
  const t = Math.min(1, minutes / Math.max(60, lastQuery.maxMinutes));
  return `hsl(${145 - t * 120} 70% 38%)`;
}

function render() {
  const minKm = +$("minKm").value || 0;
  const maxKm = +$("maxKm").value || Infinity;
  const list = results.filter((r) => {
    if (r.lengthKm < minKm || r.lengthKm > maxKm) return false;
    if ($("circular").checked && !r.circular) return false;
    if ($("dry").checked && r.weather && (r.weather.rainChance > 60 || r.weather.rainMm > 2)) return false;
    if ($("daylight").checked && r.weather && finishTime(r) > new Date(r.weather.sunset)) return false;
    return true;
  });
  const sorters = {
    time: (a, b) => a.minutes - b.minutes,
    weather: (a, b) => (b.weather?.score ?? 0) - (a.weather?.score ?? 0) || a.minutes - b.minutes,
    length: (a, b) => a.lengthKm - b.lengthKm,
    lengthDesc: (a, b) => b.lengthKm - a.lengthKm,
  };
  list.sort(sorters[$("sort").value]);

  document.querySelector(".results-head").hidden = false;
  $("count").textContent = `${list.length} hike${list.length === 1 ? "" : "s"}${list.length > 200 ? " (showing 200)" : ""}`;
  const shown = list.slice(0, 200);
  $("results").innerHTML = shown.map(card).join("") || `<li class="empty">Nothing matches. Try a longer travel time or a wider length range.</li>`;

  routeLayer.clearLayers();
  selectedLayer = null;
  for (const r of shown) {
    const line = L.polyline(r.lines, { color: colourFor(r.minutes), weight: 3, opacity: 0.8 })
      .bindTooltip(`${esc(r.name)} · ${fmtMins(r.minutes)}`, { sticky: true })
      .on("click", () => select(r.id, true));
    line.routeId = r.id;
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
    <div class="weather">${weather}</div>
    <div class="facts muted">
      <span>About ${fmtMins(Math.round((r.lengthKm / WALK_KMH) * 60))} walking</span>
      <span class="${late ? "late" : ""}">Done ~${clock(finish)}${w ? ` · sunset ${clock(new Date(w.sunset))}` : ""}</span>
    </div>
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

  selectedLayer?.setStyle({ weight: 3, opacity: 0.8 });
  selectedLayer = routeLayer.getLayers().find((l) => l.routeId === id);
  selectedLayer?.setStyle({ weight: 6, opacity: 1 }).bringToFront();
  map.fitBounds(L.latLngBounds([[r.bbox[0], r.bbox[1]], [r.bbox[2], r.bbox[3]]]).pad(0.2));

  // The journey's legs, fetched once per route.
  const box = $(`journey-${id}`);
  if (!box || box.dataset.loaded) return;
  box.dataset.loaded = "1";
  box.textContent = "Loading the journey…";
  try {
    const res = await fetch("/api/journey", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...lastQuery, to: { lat: r.point[0], lng: r.point[1] } }),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    box.innerHTML = legs(body?.route);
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
  rain: { label: "Rain on the day (mm)", get: (w) => w.rainMm, text: (v) => (v >= 0.1 ? v.toFixed(v < 10 ? 1 : 0) : ""), stops: [0, 0.5, 2, 5, 10, 20] },
  temp: { label: "Daytime high (°C)", get: (w) => w.max, text: (v) => `${Math.round(v)}°`, stops: [-5, 0, 5, 10, 15, 20, 25] },
  wind: { label: "Strongest wind (mph)", get: (w) => w.wind, text: (v) => `${Math.round(v)}`, stops: [0, 10, 20, 30, 40, 50] },
};
function wxColour(kind, v) {
  const t = (x, a, b) => Math.max(0, Math.min(1, (x - a) / (b - a)));
  if (kind === "rain") return v < 0.1 ? "transparent" : `hsl(${205 + t(v, 0, 20) * 75} 80% ${65 - t(v, 0, 20) * 30}%)`;
  if (kind === "temp") return `hsl(${250 - t(v, -5, 25) * 250} 75% 52%)`;
  return `hsl(${170 - t(v, 0, 50) * 170} 70% ${50 - t(v, 30, 60) * 15}%)`;
}

const wxControl = L.control({ position: "topright" });
wxControl.onAdd = () => {
  const div = L.DomUtil.create("div", "wx-control leaflet-bar");
  div.innerHTML = `<strong>Weather</strong>
    ${[["none", "Off"], ["radar", "Rain radar (live)"], ["rain", "Rain on the day"], ["temp", "Temperature"], ["wind", "Wind"]]
      .map(([v, l]) => `<label><input type="radio" name="wx" value="${v}"${v === (prefs.wx || "none") ? " checked" : ""}> ${l}</label>`)
      .join("")}
    <div id="wxLegend"></div>`;
  L.DomEvent.disableClickPropagation(div);
  div.addEventListener("change", () => {
    prefs.wx = div.querySelector("input:checked").value;
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...JSON.parse(localStorage.getItem(PREFS_KEY) || "{}"), wx: prefs.wx }));
    drawWeather();
  });
  return div;
};
wxControl.addTo(map);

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
  const span = b.getEast() - b.getWest();
  const step = [0.05, 0.1, 0.2, 0.25, 0.5, 1, 2].find((x) => span / x <= 16) ?? 2;
  const points = [];
  for (let lat = Math.floor(b.getSouth() / step) * step; lat < b.getNorth(); lat += step)
    for (let lng = Math.floor(b.getWest() / step) * step; lng < b.getEast(); lng += step) points.push([lat + step / 2, lng + step / 2]);
  legend("Loading…");
  let days;
  try {
    days = await forecast(points, date);
  } catch (err) {
    return legend(esc(err.message));
  }
  if (seq !== wxSeq) return;
  const sc = SCALES[kind];
  wxLayer.clearLayers();
  const sources = new Set();
  points.forEach((p, i) => {
    const w = days[i];
    const v = w && sc.get(w);
    if (v == null) return;
    sources.add(w.source);
    const bounds = [[p[0] - step / 2, p[1] - step / 2], [p[0] + step / 2, p[1] + step / 2]];
    L.rectangle(bounds, { pane: "weather", stroke: false, fillColor: wxColour(kind, v), fillOpacity: 0.45, interactive: false }).addTo(wxLayer);
    const text = sc.text(v);
    if (text) L.marker(p, { pane: "weather", interactive: false, icon: L.divIcon({ className: "wx-label", html: text, iconSize: [36, 14] }) }).addTo(wxLayer);
  });
  const day = new Date(`${date}T12:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  legend(
    sources.size
      ? `${sc.label}, ${day}<div class="wx-scale">${sc.stops.map((v) => `<span style="background:${wxColour(kind, v)}">${v}</span>`).join("")}</div><small>${[...sources].join(" + ")}</small>`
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
