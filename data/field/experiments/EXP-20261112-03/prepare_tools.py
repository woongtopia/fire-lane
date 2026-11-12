"""Adapt the previous audited harness, preserving the original product inference path."""
from pathlib import Path

here = Path(__file__).resolve().parent
old = here.parent / 'EXP-20261112-02'
s = (old / 'runner.py').read_text(encoding='utf8')
s = s.replace('four fresh forwards', 'eighteen fresh forwards')
s = s.replace('PHASES = ("walls", "no-walls")', 'PHASES = ("brick", "no-walls", "facade")')
s = s.replace('CAMERAS = ("GCTV3-1", "GCTV4-4")', 'CAMERAS = ("GCTV3-1", "GCTV4-4", "GCTV2-1", "GCTV100-2", "GCTV59-2", "GCTV93-2")\nPLANNED = len(PHASES) * len(CAMERAS)')
s = s.replace('and b["roadside_walls"] is None', '')
s = s.replace('    cases = []\n', '    cases = []\n    config = read(experiment / "config.json")\n', 1)
s = s.replace('len(rows) == 2', 'len(rows) == len(CAMERAS)').replace('TWO_CAPTURES_REQUIRED', 'SIX_CAPTURES_REQUIRED')
s = s.replace('require(walls["revision"] == "roadside-walls-v4" and walls["surface"]["revision"] == "red-brick-v1", "RED_WALL_V4_REQUIRED")', 'require(walls == next(p["expected_roadside_walls"] for p in config["phases"] if p["id"] == phase), "FROZEN_WALL_SPEC_REQUIRED")')
start = s.index('    pairs = {camera: condition_pair')
end = s.index('    return cases, pairs', start)
s = s[:start] + '''    pairs = {}
    for camera in CAMERAS:
        pair = [c for c in cases if c["camera"] == camera]
        brick, none, facade = pair
        require([c["phase"] for c in pair] == list(PHASES), "PHASE_ORDER_CHANGED")
        pairs[camera] = {
            "no-walls_vs_brick": condition_pair(brick["capture"], none["capture"]),
            "facade_vs_brick": condition_pair(brick["capture"], facade["capture"])}
        refs = [c["width_reference"] for c in pair]
        require(all(r == refs[0] for r in refs), "GIS_REFERENCE_CHANGED")
        metadata = [stable_metadata(read(c["capture"]["sidecar"])) for c in pair]
        require(all(m == metadata[0] for m in metadata), "RAW_METADATA_CHANGED_BEYOND_WALL_AND_CAPTURE_TIME")
        require(brick["capture"]["road_mask"]["sha256"] == facade["capture"]["road_mask"]["sha256"], "FACADE_CHANGED_ROAD_GT_GEOMETRY")
        pairs[camera]["raw_metadata_equal_except_wall_and_capture_time"] = True
        pairs[camera]["brick_facade_ground_truth_exactly_identical"] = True
''' + s[end:]
s = s.replace('EXP-20261112-02', 'EXP-20261112-03')
s = s.replace('"planned_count": 4', '"planned_count": PLANNED')
s = s.replace('config["planned_inferences"] == 4', 'config["planned_inferences"] == PLANNED')
s = s.replace('report["forward_count"] == 4', 'report["forward_count"] == PLANNED').replace('FOUR_FRESH_FORWARDS_REQUIRED', 'EIGHTEEN_FRESH_FORWARDS_REQUIRED')
s = s.replace('firelane-issue440-20261112-dev', 'firelane-facade-20261112-dev')
(here / 'runner.py').write_text(s, encoding='utf8')

s = (old / 'server.py').read_text(encoding='utf8')
s = s.replace("logdir = EXP / 'servers' / mode", """overrides = {}
if not phase['walls']:
    overrides['/scene3d/vehicles/playground/main.js'] = served
for entry in phase.get('overrides', []):
    data = Path(entry['source_path']).read_bytes()
    assert hashlib.sha256(data).hexdigest() == entry['sha256']
    overrides[entry['url_path']] = data
logdir = EXP / 'servers' / mode""")
s = s.replace("'product_files_changed': False", "'product_files_changed': False, 'overrides': phase.get('overrides', [])")
s = s.replace("if not phase['walls'] and urlsplit(self.path).path == '/scene3d/vehicles/playground/main.js':", "if urlsplit(self.path).path in overrides:\n            payload = overrides[urlsplit(self.path).path]")
s = s.replace('str(len(served))', 'str(len(payload))').replace('return io.BytesIO(served)', 'return io.BytesIO(payload)')
(here / 'server.py').write_text(s, encoding='utf8')
print('Created runner.py and server.py from EXP02 original harness')
