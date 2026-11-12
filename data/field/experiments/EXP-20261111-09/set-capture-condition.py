"""Apply only the three preregistered scene switches, then restore exact local bytes."""
import hashlib
import json
import sys
from pathlib import Path

exp = Path(__file__).resolve().parent
repo = exp.parents[3]
paths = ["scene3d/vehicles/playground/main.js", "scene3d/vehicles/playground/view.js",
         "scene3d/gis/surface-materials.js"]
state_path = exp / "capture-source-state.json"
sha = lambda b: hashlib.sha256(b).hexdigest()
original = {p: (exp / "capture-source-before" / p).read_bytes() for p in paths}
expected = json.loads(state_path.read_text(encoding="utf8"))["source_sha256"] if state_path.exists() else {
    p: sha(b) for p, b in original.items()}
assert all(sha((repo / p).read_bytes()) == expected[p] for p in paths), "Source changed outside this capture run"
phase = sys.argv[1]
next_bytes = dict(original)
if phase != "--restore":
    condition = next(c for c in json.loads((exp / "conditions.json").read_text(encoding="utf8")) if c["id"] == phase)
    main, view, surface = (original[p].decode("utf8") for p in paths)
    assert main.count("roadsideWalls:integrated,") == 1
    assert main.count("shadowsEnabled:false") == 1
    main = main.replace("roadsideWalls:integrated,", "roadsideWalls:" + ("integrated" if condition["walls"] else "false") + ",")
    main = main.replace("shadowsEnabled:false", "shadowsEnabled:" + str(condition["shadows"]).lower())
    main = main.replace("로컬 도로 인식 시험: 투영그림자 OFF · 가상 흰색벽 ON. 정식 반영 전 검증 중.",
                        "EXP09 촬영 조건: " + phase + ". 촬영 후 기존 로컬 상태 복원.")
    if not condition["manholes"]:
        needle = "manholeLayer = createRoadManholes(THREE, gis.group, site.roads);"
        assert view.count(needle) == 1
        view = view.replace(needle, "manholeLayer = null; // EXP09: no manhole display in this capture condition.")
        surface = surface.replace("weathered-road-v3-gis-surface-manholes-trial-v1", "weathered-road-v3-gis-surface")
    next_bytes = dict(zip(paths, (s.encode("utf8") for s in (main, view, surface)), strict=True))
for p, content in next_bytes.items():
    (repo / p).write_bytes(content)
state_path.write_text(json.dumps({"phase": phase, "source_sha256": {p: sha(b) for p, b in next_bytes.items()},
                                  "restored_original_bytes": phase == "--restore"}, indent=2) + "\n", encoding="utf8")
with (exp / "capture-condition-events.log").open("a", encoding="utf8") as f:
    f.write("event=CAPTURE_CONDITION_CHANGED phase=" + phase + " status=APPLIED\n")
print("event=CAPTURE_CONDITION_CHANGED phase=" + phase + " status=APPLIED", flush=True)
