import json
import subprocess
import sys
from pathlib import Path

repo=Path(r'C:\Users\aica_\fire-lane');exp=repo/'data/field/experiments/EXP-20261111-08';sys.path.insert(0,str(repo/'tools'))
import compare_scene3d_captures as compare

phase=sys.argv[1];assert phase in ['no-shadows-no-walls','no-shadows-white-walls'];root=exp/phase
report=json.loads((root/'browser-results.json').read_text(encoding='utf-8'));assert report['status']=='PASSED' and len(report['cases'])==5 and not any(e['kind']=='pageerror' for e in report['events'])
captures=[];pairs=[]
for sidecar in sorted((root/'original').rglob('*.json')):
 c=compare.load_capture(sidecar);m=json.loads(sidecar.read_text(encoding='utf-8'))['metadata'];assert m['lighting']['time_of_day']['shadow']['enabled'] is False and m['lighting']['time_of_day']['shadow']['requested_enabled'] is False
 camera=sidecar.stem.split('_')[0];old_path=next((repo/'data/field/experiments/EXP-20261111-06/manholes/original').rglob(camera+'_*.json'));old=compare.load_capture(old_path);oldm=json.loads(old_path.read_text(encoding='utf-8'))['metadata']
 base_checks={key:oldm[key]==m[key] for key in ['camera','placement_snapshot','image','fault_simulation','weather']};assert all(base_checks.values())
 lighting=json.loads(json.dumps(m['lighting']));oldlighting=json.loads(json.dumps(oldm['lighting']))
 for record in [lighting,oldlighting]:
  record['time_of_day']['shadow'].pop('enabled',None);record['time_of_day']['shadow'].pop('requested_enabled',None)
 assert lighting==oldlighting,(camera,'Other lighting changed')
 same_gt=old['road_mask']['sha256']==c['road_mask']['sha256']
 if phase=='no-shadows-no-walls':assert same_gt,(camera,'Shadow-only ground truth differs')
 captures.append(c);pairs.append({'camera':camera,'same_base_conditions':base_checks,'same_lighting_except_shadow_switch':True,'ground_truth_same_as_shadow_on_no_walls':same_gt,'rgb_changed':c['source']['sha256']!=old['source']['sha256']})
assert len(captures)==5
full=root/'full';full.mkdir()
manifest={'experiment_id':exp.name,'condition':phase,'analysis_commit':subprocess.check_output(['git','rev-parse','HEAD'],cwd=repo,text=True).strip(),'source_capture_commit':report['base_commit'],'captures':captures,'source_hashes':report['source_hashes']}
(full/'input-validation.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2)+'\n',encoding='utf-8',newline='\n');(root/'input-pair-checks.json').write_text(json.dumps(pairs,ensure_ascii=False,indent=2)+'\n',encoding='utf-8',newline='\n');print(json.dumps({'phase':phase,'validated':len(captures),'pairs':pairs}))
