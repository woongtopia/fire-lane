"""Project actual GIS pole positions into the existing 3D frame, without relocation.

The separate streetlights.geojson contains grouped representative positions and is
intentionally not an input. Heights, lamp power and aiming are runtime assumptions.
"""

from __future__ import annotations

import argparse
import copy
import json
import math
import os
import tempfile
from pathlib import Path

from build_places import validate_frame
from build_scene import REPO, load_features, local_pair, sha256

BASE_PATH = "scene3d/gis/generated/site.json"
SOURCE_PATH = "web/data/lightpoles.geojson"
OUTPUT_PATH = "scene3d/data/lightpoles.generated.json"
POLE_KINDS = {"가로등", "보안(방범)등", "조명등"}


def verify_inputs(paths, hashes):
    for role, path in paths.items():
        if sha256(path) != hashes[role]:
            raise RuntimeError(f"{role} input changed during pole generation; previous output preserved")


def _prepare(repo):
    paths = {"base": repo / BASE_PATH, "lightpoles": repo / SOURCE_PATH}
    hashes = {role: sha256(path) for role, path in paths.items()}
    base = json.loads(paths["base"].read_text(encoding="utf-8"))
    frame = validate_frame(base)
    poles = []
    for index, feature, projected in load_features(paths["lightpoles"], {"Point"}, None):
        kind = feature["properties"].get("pole_kind")
        if kind not in POLE_KINDS:
            raise ValueError(f"Lightpole feature {index}: unsupported pole_kind {kind!r}")
        point = local_pair(projected.coords[0], frame["origin"])
        if not all(math.isfinite(value) for value in point):
            raise ValueError(f"Lightpole feature {index}: non-finite projected coordinates")
        poles.append({
            "id": f"lightpole-record:{index}", "source_feature_index": index,
            "source_lonlat": list(feature["geometry"]["coordinates"]),
            "pole_kind": kind, "point": point,
        })
    verify_inputs(paths, hashes)
    return {
        "kind": "GIS_LIGHTPOLES", "version": 1, "frame": copy.deepcopy(frame),
        "site_sha256": hashes["base"],
        "source": {"path": SOURCE_PATH, "sha256": hashes["lightpoles"], "count": len(poles)},
        "poles": poles,
        "position_status": "GIS_SOURCE_NO_SNAP",
        "source_id_status": "Record indexes identify rows within this source hash, not stable business IDs",
        "limitations": "Source positions retained; millimetre serialization is not surveyed accuracy. Height, fixture shape, orientation and light output are unmeasured runtime assumptions.",
    }, paths, hashes


def build_lightpoles(repo: Path = REPO):
    """Keep all source rows; the viewer clips to its current GIS bounds at load time."""
    return _prepare(Path(repo).resolve())[0]


def write_lightpoles(repo: Path = REPO):
    repo = Path(repo).resolve()
    payload, paths, hashes = _prepare(repo)
    encoded = (json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n").encode("utf-8")
    output = repo / OUTPUT_PATH
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix=".lightpoles-", suffix=".tmp", dir=output.parent, delete=False) as handle:
            temporary = Path(handle.name)
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        verify_inputs(paths, hashes)
        temporary.replace(output)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return output, payload


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=REPO)
    args = parser.parse_args()
    output, payload = write_lightpoles(args.repo)
    print(f"Wrote {len(payload['poles'])} GIS pole positions to {output}")


if __name__ == "__main__":
    main()
