"""Writes data/london.json, for the "stay within TfL" filter: the Greater London boundary, and the
TfL fare-zone stations (zones 1-9, from OpenStreetMap's fare_zone tags) that are outside it, such
as Epping, Watford, Cheshunt, Dartford and Amersham.

    .venv/bin/python scripts/extract-london.py data/great-britain-latest.osm.pbf
"""

import json
import sys
from pathlib import Path

import osmium
import osmium.filter

OUT = Path(__file__).resolve().parent.parent / "data" / "london.json"


def main(pbf):
    rel = None
    fp = osmium.FileProcessor(pbf, osmium.osm.RELATION).with_filter(osmium.filter.TagFilter(("boundary", "administrative")))
    for r in fp:
        if r.tags.get("name") == "Greater London" and r.tags.get("admin_level") in ("5", "6"):
            rel = (r.id, [m.ref for m in r.members if m.type == "w" and m.role == "outer"])
            break
    if not rel:
        sys.exit("No Greater London boundary in this extract")
    ways = {}
    for w in osmium.FileProcessor(pbf, osmium.osm.WAY).with_filter(osmium.filter.IdFilter(rel[1])):
        ways[w.id] = [n.ref for n in w.nodes]
    coords = {}
    nodes = {n for refs in ways.values() for n in refs}
    for n in osmium.FileProcessor(pbf, osmium.osm.NODE).with_filter(osmium.filter.IdFilter(nodes)):
        coords[n.id] = (round(n.location.lat, 5), round(n.location.lon, 5))

    # Join the outer ways end to end into rings.
    pending = [refs for refs in ways.values() if len(refs) > 1]
    rings = []
    while pending:
        ring = pending.pop()
        while ring[0] != ring[-1]:
            for i, w in enumerate(pending):
                if w[0] == ring[-1]:
                    ring += w[1:]
                elif w[-1] == ring[-1]:
                    ring += w[::-1][1:]
                else:
                    continue
                pending.pop(i)
                break
            else:
                break  # unclosed; keep what we have
        rings.append([coords[n] for n in ring if n in coords])
    rings.sort(key=len, reverse=True)
    def inside(lat, lon):
        hit = False
        for ring in rings:
            j = len(ring) - 1
            for i in range(len(ring)):
                (yi, xi), (yj, xj) = ring[i], ring[j]
                if (yi > lat) != (yj > lat) and lon < (xj - xi) * (lat - yi) / (yj - yi) + xi:
                    hit = not hit
                j = i
        return hit

    # Stations with a TfL zone ("7", "6;7"...) outside the boundary. Glasgow's "SPT Zone 1" and
    # the like are left out by insisting on plain numbers and a box around London.
    stations = {}
    fp = osmium.FileProcessor(pbf, osmium.osm.NODE).with_filter(osmium.filter.KeyFilter("fare_zone"))
    for n in fp:
        t = dict(n.tags)
        zones = t["fare_zone"].split(";")
        lat, lon = n.location.lat, n.location.lon
        if not all(z.strip().isdigit() and 1 <= int(z) <= 9 for z in zones) or not (51.0 < lat < 52.0 and -1.0 < lon < 0.6):
            continue
        if t.get("railway") not in ("station", "halt") and t.get("public_transport") != "station":
            continue
        if not inside(lat, lon):
            stations[t.get("name", "?")] = [t.get("name", "?"), t["fare_zone"], round(lat, 5), round(lon, 5)]

    OUT.write_text(json.dumps({"name": "Greater London", "osm_relation": rel[0], "rings": rings, "stations": sorted(stations.values())}, separators=(",", ":")))
    print(f"wrote {OUT.name}: {len(rings)} ring(s), {sum(map(len, rings)):,} points, {len(stations)} zone stations outside the boundary")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
