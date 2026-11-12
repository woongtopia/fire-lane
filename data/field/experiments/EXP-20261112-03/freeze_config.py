import hashlib
import json
from datetime import UTC, datetime
from pathlib import Path

here = Path(__file__).resolve().parent
read = lambda p: json.loads(Path(p).read_text(encoding='utf8'))
sha = lambda p: hashlib.sha256(Path(p).read_bytes()).hexdigest()
old = here.parent / 'EXP-20261112-02'
config = read(old / 'config.json')
plan = read(here / 'plan.json')
design = read(here / 'facade-design.json')
repo = Path('C:/Users/aica_/AppData/Local/Temp/firelane-facade-20261112-dev')
brick = read(old / 'walls/original/GCTV3/GCTV3-1_0001.json')['metadata']['scene']['roadside_walls']
config.update(experiment_id=plan['experiment_id'], snapshot_repo=str(repo),
    snapshot_commit=plan['base_commit'], registered_at=plan['registered_at'],
    config_frozen_at=datetime.now(UTC).isoformat(), planned_captures=18, planned_inferences=18,
    capture_root='C:/Users/aica_/AppData/Local/Temp/firelane-facade-20261112-captures',
    cases=[dict(c, camera=f"GCTV{c['gctv']}-{c['direction']}") for c in plan['cameras']],
    phases=[dict(id='brick', port=8060, walls=True, expected_roadside_walls=brick),
            dict(id='no-walls', port=8061, walls=False, expected_roadside_walls=None),
            dict(id='facade', port=8062, walls=True, expected_roadside_walls=design['expected_roadside_walls'],
                 overrides=design['overrides'])],
    primary_scope='Fresh 6-camera brick / no-walls / building-facade wall comparison. Synthetic tuning diagnosis, not independent validation or KPI.',
    allowed_scene_difference='metadata.scene.roadside_walls; associated scene fingerprint; geometry unchanged for brick versus facade.',
    design_sha256=sha(here / 'facade-design.json'), plan_sha256=sha(here / 'plan.json'))
names = list(config['source_sha256']) + ['scene3d/gis/daylight.js', 'scene3d/cctv/capture-client.js']
config['source_sha256'] = {name: sha(repo / name) for name in names}
config['expectations'] = plan['expectations']
target = here / 'config.json'
assert not target.exists(), 'Frozen config already exists'
target.write_text(json.dumps(config, ensure_ascii=False, indent=2)+'\n', encoding='utf8')
print(json.dumps({'config_sha256': sha(target), 'cases': len(config['cases']), 'phases': len(config['phases'])}))
