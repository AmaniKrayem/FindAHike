"""Pulls walking and hiking routes out of an OpenStreetMap extract (.osm.pbf), for bun routes --osm.

    .venv/bin/python scripts/extract-routes.py data/great-britain-latest.osm.pbf

Writes data/.osm-routes.json: the route relations (tags and way members) and the coordinates of
every way they use. Three passes over the file (relations, then their ways, then those ways'
nodes), each filtered in C++ by pyosmium, so it needs no node index and little memory.
"""

import json
import sys
import time
from pathlib import Path

import osmium
import osmium.filter

ROUTES = (("route", "hiking"), ("route", "foot"), ("route", "walking"))
OUT = Path(__file__).resolve().parent.parent / "data" / ".osm-routes.json"


def main(pbf):
    t0 = time.time()
    say = lambda msg: print(f"[{time.time() - t0:5.0f}s] {msg}", flush=True)

    relations = []
    way_ids = set()
    fp = osmium.FileProcessor(pbf, osmium.osm.RELATION).with_filter(osmium.filter.TagFilter(*ROUTES))
    for rel in fp:
        tags = dict(rel.tags)
        # International E-paths cross Europe and, in Britain, follow trails that are already included.
        if tags.get("type") != "route" or tags.get("network") == "iwn":
            continue
        members = [[m.ref, m.role] for m in rel.members if m.type == "w"]
        if not members:
            continue
        relations.append({"id": rel.id, "tags": tags, "members": members})
        way_ids.update(ref for ref, _ in members)
    say(f"{len(relations):,} routes using {len(way_ids):,} ways")

    ways = {}
    node_ids = set()
    fp = osmium.FileProcessor(pbf, osmium.osm.WAY).with_filter(osmium.filter.IdFilter(way_ids))
    for way in fp:
        refs = [n.ref for n in way.nodes]
        ways[way.id] = refs
        node_ids.update(refs)
    say(f"{len(ways):,} ways found, with {len(node_ids):,} nodes")

    coords = {}
    fp = osmium.FileProcessor(pbf, osmium.osm.NODE).with_filter(osmium.filter.IdFilter(node_ids))
    for node in fp:
        loc = node.location
        if loc.valid():
            coords[node.id] = (round(loc.lat, 5), round(loc.lon, 5))
    say(f"{len(coords):,} node locations")

    geometry = {}
    for wid, refs in ways.items():
        line = [coords[r] for r in refs if r in coords]
        if len(line) > 1:
            geometry[wid] = line
    OUT.write_text(json.dumps({"source": Path(pbf).name, "relations": relations, "ways": geometry}, separators=(",", ":")))
    say(f"wrote {OUT.relative_to(OUT.parent.parent)} ({OUT.stat().st_size / 1e6:.0f} MB)")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
