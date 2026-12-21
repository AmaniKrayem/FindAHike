# Find a hike

A page that runs on your own computer and finds walking routes you can reach from home. It shows
how long each one takes to get to (by public transport, train, car, bike or on foot) and what the
weather will be on the day.

- **Routes** are OpenStreetMap's walking and hiking routes (`route=hiking|foot|walking` relations)
  across Great Britain: England, Wales and Scotland.
- **Travel times** come from [TravelTime](https://traveltime.com/). Each route has a few access
  points (both ends, plus points along longer routes). A route counts as reachable if any of
  them is in range, and its time is the quickest one.
- **Weather** comes from [Open-Meteo](https://open-meteo.com/) (no key needed). Forecasts go 16
  days ahead.
- **Climb and height** come from SRTM 30 m terrain data
  ([AWS Open Data](https://registry.opendata.aws/terrain-tiles/)), sampled every 50 m along each
  route. Climbs come out a little under published figures (the data smooths small ups and downs).
- **What a route passes** (beaches, coast, lakes, rivers, waterfalls, summits, viewpoints,
  castles, pubs, cafés) is matched from OpenStreetMap: anything within 100–300 m of the route.
- **AllTrails** has no public API, so each route links to AllTrails instead: "AllTrails nearby"
  opens its map over the route's area, and "Find on AllTrails" searches for the route by name.
  Both open in your normal browser, where you're signed in to AllTrails+.

Your address never goes in the repo. You type it into the page, which keeps it in your browser's
local storage, and the local server sends it only to TravelTime.

## Setup

You need [Bun](https://bun.sh) and a TravelTime API key. The free key allows 120 searches a
minute; one hike search uses a few.

1. Get an app ID and key from <https://account.traveltime.com/>.
2. `cp .env.example .env` and fill both in. `.env` is gitignored.
3. `bun start` and open <http://localhost:3000>.

`data/routes.json` comes with the repo. To refresh it, download Great Britain from
[Geofabrik](https://download.geofabrik.de/europe/great-britain.html) (about 2.2 GB) and extract
the routes with [pyosmium](https://osmcode.org/pyosmium/):

```sh
python3 -m venv .venv && .venv/bin/pip install osmium   # once
bun run download      # data/great-britain-latest.osm.pbf (gitignored; delete it afterwards if you like)
bun run extract       # routes, what they pass, climb (downloads ~70 terrain tiles once) → data/routes.json
```

`bun routes` can also fetch them from the public Overpass API instead, for the area at the top of
`scripts/fetch-routes.js`, but that server is often too busy to finish.

## Using it

1. Type your address and pick it from the suggestions.
2. Choose the day, when you're leaving, how you're getting there and your longest travel time.
   TravelTime allows up to 4 hours, and has public transport timetables for about the next two
   weeks.
3. Filter by length, circular routes, dry weather, or whether you'll finish before sunset
   (assuming you walk 4 km/h). Click a route to see it on the map and get the journey there.

"Get home in the same time" (on by default) applies to routes that start and finish in different
places: the trip home from the far end, leaving after you finish, has to fit your travel time too.
Each card shows the latest you can leave; clicking a route shows both journeys.

"Stay within TfL zones" only uses trail starts and finishes that are inside Greater London, or
within walking distance ("Walk to the trail") of a zone 1–9 station outside it: Epping, Watford,
Cheshunt, Dartford, Amersham and so on (`data/london.json`, from OpenStreetMap's `fare_zone` tags).
TravelTime still picks the fastest way there, which outside London could occasionally be a
non-TfL bus.

"Walk to the trail" sets how far TravelTime lets you walk from the last stop. Without it, it
treats anything more than 15 minutes from a stop as unreachable.

## Files

```
server.js                 Serves the page, proxies TravelTime with the key from .env (localhost only)
public/                   The page: index.html, app.js, style.css (Leaflet map from unpkg)
scripts/extract-routes.py Routes out of a Geofabrik .osm.pbf → data/.osm-routes.json
scripts/extract-features.py What each route passes → data/.osm-features.json
scripts/elevation.js      Heights from SRTM tiles (data/.dem/)
scripts/extract-london.py Greater London's boundary → data/london.json
scripts/fetch-routes.js   → data/routes.json (from that file with --osm, or from Overpass)
data/routes.json          The routes: name, length, circular, access points, simplified line
```

Route data © OpenStreetMap contributors, available under the
[Open Database Licence](https://www.openstreetmap.org/copyright).
