import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

repo=Path(r'C:\Users\aica_\fire-lane');exp=repo/'data/field/experiments/EXP-20261111-06'
sys.path.insert(0,str(repo/'tools'))
import compare_scene3d_captures as compare

read=lambda p:json.loads(p.read_text(encoding='utf-8'))
def dump(p,v):p.write_text(json.dumps(v,ensure_ascii=False,indent=2)+'\n',encoding='utf-8',newline='\n')
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
font=lambda n:ImageFont.truetype(r'C:\Windows\Fonts\malgun.ttf',n)
phases=['baseline','manholes'];reports={p:read(exp/p/'crop-attempt-01/results.json') for p in phases}
assert all(d['status']=='EVALUATED' and len(d['results'])==5 for d in reports.values())
assert reports['baseline']['script_sha256']==reports['manholes']['script_sha256']==sha(exp/'crop-analyze.py')
rows=[];pairs=[]
overview=Image.new('RGB',(1616,1070),'#f2f5f7');od=ImageDraw.Draw(overview)
od.text((18,12),'사진 아래 절반 비교 · 맨홀 없음 → 있음 · 같은 하단 범위에서 실제 B2 추론',font=font(25),fill='#183040')
od.text((18,50),'초록: 맞춘 도로   빨강: 비도로 과검출   파랑: 놓친 도로 · 원본과 정답을 함께 50% crop',font=font(20),fill='#183040')
for pos,case in enumerate(read(exp/'cases.json')):
 camera=f"GCTV{case['gctv']}-{case['direction']}";items={};panels={};metadata={};captures={}
 for phase in phases:
  item=next(r for r in reports[phase]['results'] if r['capture'].split('_')[0]==camera);items[phase]=item
  capture=compare.load_capture(Path(item['sidecar']));captures[phase]=capture
  metadata[phase]=read(Path(item['sidecar']))['metadata']
  prov=item['crop_provenance'];assert prov['crop_box_xyxy']==[0,540,1920,1080]
  cropped=prov['crop'];rgb=Path(cropped['image']);gtpath=Path(cropped['road_mask']['path'])
  assert sha(rgb)==cropped['source']['sha256'] and sha(gtpath)==cropped['road_mask']['sha256']
  with Image.open(capture['image']) as original,Image.open(rgb) as saved:assert np.array_equal(np.asarray(original.convert('RGB'))[540:1080,:,:],np.asarray(saved))
  with Image.open(capture['road_mask']['path']) as original,Image.open(gtpath) as saved:assert np.array_equal(np.asarray(original)[540:1080,:],np.asarray(saved))
  labels=compare.decode_prediction(read(Path(item['prediction_path'])),cropped['source']);assert labels.shape==(288,1024)
  assert compare.road_metrics(labels,gtpath,road_value=255)==item['metrics']
  source=Image.open(rgb).convert('RGB');truth=Image.open(gtpath).convert('L');gt=np.asarray(truth.resize((1024,288),Image.Resampling.NEAREST))==255;pred=labels==0
  pixels=np.array(source.resize((1024,288),Image.Resampling.LANCZOS),dtype=float);overlay=pixels.copy()
  for mask,color in [(gt&pred,[35,180,115]),(~gt&pred,[245,65,65]),(gt&~pred,[40,125,245])]:overlay[mask]=pixels[mask]*.4+np.array(color)*.6
  panels[phase]=[source,truth.convert('RGB'),Image.fromarray(np.uint8(overlay))]
 before,after=metadata['baseline'],metadata['manholes'];scene_before={k:v for k,v in before['scene'].items() if k!='appearance_revision'};scene_after={k:v for k,v in after['scene'].items() if k!='appearance_revision'}
 checks={k:before[k]==after[k] for k in ['camera','placement_snapshot','image','fault_simulation','weather','lighting']};checks['scene_except_appearance_revision']=scene_before==scene_after;assert all(checks.values())
 assert captures['baseline']['road_mask']['sha256']==captures['manholes']['road_mask']['sha256']
 before_crop=items['baseline']['crop_provenance']['crop'];after_crop=items['manholes']['crop_provenance']['crop'];assert before_crop['road_mask']['sha256']==after_crop['road_mask']['sha256']
 changed=int(np.any(np.asarray(panels['baseline'][0])!=np.asarray(panels['manholes'][0]),axis=2).sum())
 pairs.append({'camera':camera,'same_conditions':checks,'full_truth_sha256':captures['baseline']['road_mask']['sha256'],'crop_truth_sha256':before_crop['road_mask']['sha256'],'whole_rgb_changed':captures['baseline']['source']['sha256']!=captures['manholes']['source']['sha256'],'crop_rgb_changed':changed>0,'changed_crop_rgb_pixels':changed,'before_appearance':before['scene']['appearance_revision'],'after_appearance':after['scene']['appearance_revision']})
 a,b=items['baseline']['metrics'],items['manholes']['metrics'];delta={k:(b[k]-a[k])*100 for k in ['iou','precision','recall']}
 row={'camera':camera,'role':'previously-used-tuning','baseline':a,'manholes':b,'delta_percentage_points':delta,'changed_crop_rgb_pixels':changed,'preregistered_per_view_gate_passed':delta['iou']>0 and delta['precision']>0 and delta['recall']>=-1};rows.append(row)
 fig=Image.new('RGB',(1624,580),'#f2f5f7');draw=ImageDraw.Draw(fig)
 draw.text((24,12),camera+' · 사진 아래 절반만 AI 입력·평가',font=font(29),fill='#183040');draw.text((24,54),'초록: 맞춘 도로   빨강: 비도로 과검출   파랑: 놓친 도로',font=font(21),fill='#183040')
 for j,phase in enumerate(phases):
  y=100+j*230;m=items[phase]['metrics'];title='맨홀 없음' if phase=='baseline' else '맨홀 있음'
  draw.text((24,y),f"{title} · IoU {m['iou']*100:.2f}% · 정밀도 {m['precision']*100:.2f}% · 재현율 {m['recall']*100:.2f}%",font=font(22),fill='#183040')
  for k,(panel,label) in enumerate(zip(panels[phase],['하단 RGB (1920×540)','하단 정답 도로 (흰색)','AI 오류 비교 (1024×288)'],strict=True)):
   x=24+k*532;draw.text((x,y+35),label,font=font(18),fill='#4a6275');fig.paste(panel.resize((512,144),Image.Resampling.NEAREST if k==1 else Image.Resampling.LANCZOS),(x,y+64))
 fig.save(exp/(camera+'-comparison.png'))
 oy=90+pos*195;od.text((18,oy),f"{camera} · IoU {a['iou']*100:.2f} → {b['iou']*100:.2f}% · 재현율 {a['recall']*100:.2f} → {b['recall']*100:.2f}%",font=font(22),fill='#183040')
 for k,(panel,label) in enumerate([(panels['baseline'][0],'맨홀 없음 · 하단 RGB'),(panels['baseline'][2],'맨홀 없음 · 오류'),(panels['manholes'][0],'맨홀 있음 · 하단 RGB'),(panels['manholes'][2],'맨홀 있음 · 오류')]):
  x=18+k*400;od.text((x,oy+34),label,font=font(17),fill='#4a6275');overview.paste(panel.resize((384,108),Image.Resampling.LANCZOS),(x,oy+62))
overview.save(exp/'comparison-overview.png')
dump(exp/'paired-conditions.json',{'pairs':pairs,'ground_truth_identical_all_full_pairs':True,'ground_truth_identical_all_crop_pairs':True,'cropped_rgb_changes':sum(p['crop_rgb_changed'] for p in pairs)})
dump(exp/'comparison-summary.json',{'experiment_id':exp.name,'implementation':'LOCAL_MANHOLES_AND_BOTTOM_HALF_INFERENCE_IMPLEMENTED','quality_conclusion':'NO_IMPROVEMENT_IN_THIS_COMPARISON','preregistered_quality_gate_passed':all(r['preregistered_per_view_gate_passed'] for r in rows),'rows':rows,'inference_runs':10,'input_original_size':[1920,1080],'input_crop_box':[0,540,1920,1080],'input_cropped_size':[1920,540],'model_preprocessing_size':[512,512],'prediction_size':[1024,288],'tests':{'javascript_passed':203,'crop_python_passed':5},'crop_rgb_changed_cases':sum(p['crop_rgb_changed'] for p in pairs),'remaining_live_change':'Walls off, original neutral ground, procedural manholes; local only','limits':['Same previously used synthetic tuning views','Scores are for lower half only; not comparable to previous full-photo scores','Manhole appearance is illustrative, not surveyed','No physical width/passability/field KPI or common API evaluation','Strict pre-registered precision-increase criterion cannot be exceeded at a baseline precision of 100%; criterion was not altered after results']})
source=Image.open(next((exp/'manholes/original/GCTV3').glob('*_0004.png'))).convert('RGB').resize((960,540),Image.Resampling.LANCZOS)
canvas=Image.new('RGB',(1008,620),'#f2f5f7');draw=ImageDraw.Draw(canvas);draw.text((24,12),'원본의 y=540부터 아래쪽만 사용 (1920×540)',font=font(24),fill='#183040');canvas.paste(source,(24,60));draw.line((24,330,984,330),fill='#ff6400',width=4);draw.rectangle((24,330,983,599),outline='#ff6400',width=4);draw.text((35,342),'AI 입력·측정 범위',font=font(24),fill='#ff6400');canvas.save(exp/'crop-region.png')
for file in ['scene3d/gis/road-manholes.test.mjs','scene3d/vehicles/playground/view.test.mjs','scene3d/cctv/capture-frame.test.mjs','scene3d/gis/surface-materials.test.mjs']:
 shutil.copy2(repo/file,exp/'manholes/source'/Path(file).name)
(exp/'local-source.patch').write_bytes(subprocess.check_output(['git','diff','--','scene3d'],cwd=repo))
runtime=read(repo/'data/field/experiments/EXP-20261111-05/runtime.json');runtime.update(experiment_id=exp.name,output_mask=[1024,288],cropped_input=[1920,540],crop_box=[0,540,1920,1080]);dump(exp/'runtime.json',runtime)
print(json.dumps({'rows':[{'camera':r['camera'],'iou_pp':r['delta_percentage_points']['iou'],'recall_pp':r['delta_percentage_points']['recall'],'changed_crop_pixels':r['changed_crop_rgb_pixels']} for r in rows],'recomputed_metrics':10,'same_ground_truth_pairs':5},ensure_ascii=False))
