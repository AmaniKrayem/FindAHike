"""Finds what each route passes: beaches, lakes, coast, rivers, waterfalls, summits, viewpoints,
castles, pubs and cafés, from the same OpenStreetMap extract as extract-routes.py.

    .venv/bin/python scripts/extract-features.py data/great-britain-latest.osm.pbf

Needs data/.osm-routes.json (run extract-routes.py first). Writes data/.osm-features.json:
{route id: {feature: [count, [a few names]]}}, which bun routes --osm merges into routes.json.
"""

import json
import math
import sys
import time
from collections import defaultdict
from pathlib import Path

import osmium
import osmium.filter

DATA = Path(__file__).resolve().parent.parent / "data"

# feature: (tags that mark it, how close the route must pass in metres)
FEATURES = {
    "beach": ([("natural", "beach")], 250),
    "lake": ([("natural", "water")], 200),  # lakes, lochs and reservoirs; small unnamed ponds dropped below
    "coast": ([("natural", "coastline")], 300),
    "river": ([("waterway", "river")], 100),
    "waterfall": ([("waterway", "waterfall")], 150),
    "summit": ([("natural", "peak")], 150),
    "viewpoint": ([("tourism", "viewpoint")], 150),
    "castle": ([("historic", "castle")], 250),
    "pub": ([("amenity", "pub")], 250),
    "cafe": ([("amenity", "cafe")], 250),
}
import re

LAKE_TYPES = {"lake", "reservoir", "lagoon", "loch"}
# Water without a type counts only if its name says lake (plenty of fountains, locks and ponds
# are tagged natural=water); some named "lagoons" and "reservoirs" are farm or sewage works.
LAKE_NAME = re.compile(r"\b(lake|loch|lochan|llyn|mere|tarn|reservoir|water|broad|lough|llynnau)\b", re.I)
NOT_LAKE = re.compile(r"slurry|sewage|treatment|settling|fountain|swimming|lido|\block\b|basin|dock", re.I)
CELL = 0.004  # degrees; matching looks at the 3x3 cells around each feature point


def kind_of(tags):
    for kind, (pairs, _) in FEATURES.items():
        for k, v in pairs:
            if tags.get(k) == v:
                if kind == "lake":
                    name = tags.get("name", "")
                    if NOT_LAKE.search(name) or tags.get("covered") == "yes":
                        return None
                    if tags.get("water") not in LAKE_TYPES and not (tags.get("water") in (None, "pond") and LAKE_NAME.search(name)):
                        return None
                if kind == "summit" and "name" not in tags:
                    return None
                return kind
    return None


def main(pbf):
    t0 = time.time()
    say = lambda msg: print(f"[{time.time() - t0:5.0f}s] {msg}", flush=True)
    tag_filter = osmium.filter.TagFilter(*[p for pairs, _ in FEATURES.values() for p in pairs])

    # Route lines, sampled every ~40 m, into a grid of cells.
    src = json.loads((DATA / ".osm-routes.json").read_text())
    ways = src["ways"]
    grid = defaultdict(list)
    for rel in src["relations"]:
        for ref, role in rel["members"]:
            line = ways.get(str(ref))
            if not line or role in ("alternative", "excursion", "approach", "connection"):
                continue
            for (a0, a1), (b0, b1) in zip(line, line[1:]):
                steps = max(1, int(math.hypot(b0 - a0, (b1 - a1) * 0.6) / 0.00036))
                for i in range(steps):
                    la, lo = a0 + (b0 - a0) * i / steps, a1 + (b1 - a1) * i / steps
                    key = (int(la // CELL), int(lo // CELL))
                    grid[key].append((rel["id"], la, lo))
    say(f"route grid: {len(grid):,} cells")

    found = defaultdict(lambda: defaultdict(dict))  # route -> kind -> {feature id: name}

    def match(kind, fid, name, lat, lon):
        limit = FEATURES[kind][1]
        cy, cx = int(lat // CELL), int(lon // CELL)
        coslat = math.cos(math.radians(lat))
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for rid, la, lo in grid.get((cy + dy, cx + dx), ()):
                    if fid in found.get(rid, {}).get(kind, ()):
                        continue
                    d = 111_320 * math.hypot(la - lat, (lo - lon) * coslat)
                    if d <= limit:
                        found[rid][kind][fid] = name

    # Point features (nodes).
    n = 0
    for node in osmium.FileProcessor(pbf, osmium.osm.NODE).with_filter(tag_filter):
        tags = dict(node.tags)
        kind = kind_of(tags)
        if kind and node.location.valid():
            match(kind, f"n{node.id}", tags.get("name"), node.location.lat, node.location.lon)
            n += 1
    say(f"{n:,} point features")

    # Area and line features (ways, and multipolygon relations such as big lochs): match along
    # their outlines, so a route along a lake shore counts even far from the lake's middle.
    want = {}  # way id -> (kind, feature id, name)
    for rel in osmium.FileProcessor(pbf, osmium.osm.RELATION).with_filter(tag_filter):
        tags = dict(rel.tags)
        kind = kind_of(tags)
        if kind and tags.get("type") == "multipolygon":
            for m in rel.members:
                if m.type == "w" and m.role != "inner":
                    want[m.ref] = (kind, f"r{rel.id}", tags.get("name"))
    say(f"{len(want):,} ways from multipolygons")
    for way in osmium.FileProcessor(pbf, osmium.osm.WAY).with_filter(tag_filter):
        kind = kind_of(dict(way.tags))
        if kind:
            want.setdefault(way.id, (kind, f"w{way.id}", way.tags.get("name")))
    node_of = defaultdict(list)
    for way in osmium.FileProcessor(pbf, osmium.osm.WAY).with_filter(osmium.filter.IdFilter(want.keys())):
        info = want[way.id]
        for i, nd in enumerate(way.nodes):
            if i % 2 == 0 or info[0] not in ("coast", "river", "lake"):  # every other node is plenty on long outlines
                node_of[nd.ref].append(info)
    say(f"{len(want):,} area/line features, {len(node_of):,} outline nodes")
    for node in osmium.FileProcessor(pbf, osmium.osm.NODE).with_filter(osmium.filter.IdFilter(node_of.keys())):
        if node.location.valid():
            for kind, fid, name in node_of[node.id]:
                match(kind, fid, name, node.location.lat, node.location.lon)
    say("matched outlines")

    out = {}
    for rid, kinds in found.items():
        out[rid] = {}
        for kind, feats in kinds.items():
            names = sorted({nm for nm in feats.values() if nm})
            out[rid][kind] = [len(feats), names[:4]]
    (DATA / ".osm-features.json").write_text(json.dumps(out, separators=(",", ":"), ensure_ascii=False))
    say(f"wrote data/.osm-features.json: {len(out):,} routes pass something")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
