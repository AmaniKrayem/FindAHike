"""Writes data/london.json: the Greater London boundary (roughly TfL fare zones 1-6), from the same
OpenStreetMap extract, for the "stay within TfL" filter.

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
    OUT.write_text(json.dumps({"name": "Greater London", "osm_relation": rel[0], "rings": rings}, separators=(",", ":")))
    print(f"wrote {OUT.name}: {len(rings)} ring(s), {sum(map(len, rings)):,} points")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
