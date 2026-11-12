import csv
import hashlib
import io
import json
import shutil
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

repo=Path(r'C:\Users\aica_\fire-lane');exp=repo/'data/field/experiments/EXP-20261111-05';sys.path.insert(0,str(repo/'tools'))
import compare_scene3d_captures as compare

read=lambda p:json.loads(p.read_text(encoding='utf-8'))
def write(p,s):p.write_text(s,encoding='utf-8',newline='\n')
def dump(p,d):write(p,json.dumps(d,ensure_ascii=False,indent=2)+'\n')
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
cases=read(exp/'cases.json');reports={phase:read(exp/phase/'results.json') for phase in ['baseline','pavers']}
rows=[];figures=[];fontpath=r'C:\Windows\Fonts\malgun.ttf';font=lambda n:ImageFont.truetype(fontpath,n)
overview=Image.new('RGB',(1616,1510),'#f2f5f7');od=ImageDraw.Draw(overview);od.text((18,10),'주변 바닥 무늬 비교 · 두 조건 모두 가상 경계벽 없음',font=font(28),fill='#183040');od.text((18,48),'초록: 맞춘 도로    빨강: 비도로 과검출    파랑: 놓친 도로 · 조건별 정답 마스크는 동일',font=font(20),fill='#183040')
for pos,case in enumerate(cases):
 camera=f"GCTV{case['gctv']}-{case['direction']}";data={};panels={}
 for phase in ['baseline','pavers']:
  item=next(r for r in reports[phase]['results'] if r['capture'].split('_')[0]==camera);assert item['status']=='EVALUATED'
  frame=next((exp/phase/'original').rglob(item['capture']+'.json'));capture=compare.load_capture(frame);payload=read(exp/phase/reports[phase]['attempt']/(item['capture']+'-segmentation.json'));labels=compare.decode_prediction(payload,capture['source']);metrics=compare.road_metrics(labels,Path(capture['road_mask']['path']),road_value=capture['road_mask']['road_value']);assert metrics==item['metrics']
  data[phase]=metrics
  source=Image.open(capture['image']).convert('RGB');truth=Image.open(capture['road_mask']['path']);gt=np.asarray(truth.resize((labels.shape[1],labels.shape[0]),Image.Resampling.NEAREST))==255;pred=labels==0
  rgb=np.array(source.resize((labels.shape[1],labels.shape[0]),Image.Resampling.LANCZOS)).astype(float);overlay=rgb.copy()
  for mask,color in [(gt&pred,[35,180,115]),(~gt&pred,[245,65,65]),(gt&~pred,[40,125,245])]:overlay[mask]=rgb[mask]*.4+np.array(color)*.6
  panels[phase]=[source,truth.convert('RGB'),Image.fromarray(np.uint8(overlay))]
 a,b=data['baseline'],data['pavers'];deltas={k:(b[k]-a[k])*100 for k in ['iou','precision','recall']};passed=deltas['iou']>0 and deltas['precision']>0 and deltas['recall']>=-1
 row={'camera':camera,'role':case['role'],'baseline':a,'pavers':b,'delta_percentage_points':deltas,'false_positive_reduction':a['false_positive']-b['false_positive'],'false_negative_increase':b['false_negative']-a['false_negative'],'preregistered_per_view_gate_passed':passed};rows.append(row)
 fig=Image.new('RGB',(1624,860),'#f2f5f7');draw=ImageDraw.Draw(fig);draw.text((24,14),camera+' · 도로 외부 바닥 무늬 비교',font=font(29),fill='#183040');draw.text((24,56),'초록: 맞춘 도로   빨강: 도로가 아닌데 도로로 인식   파랑: 놓친 도로',font=font(22),fill='#183040')
 for j,phase in enumerate(['baseline','pavers']):
  y=108+j*370;m=data[phase];name='기존 미세잡음' if phase=='baseline' else '블록 유사 무늬 (미채택)';draw.text((24,y),f"{name} · IoU {m['iou']*100:.2f}% · 정밀도 {m['precision']*100:.2f}% · 재현율 {m['recall']*100:.2f}%",font=font(22),fill='#183040')
  for k,(panel,label) in enumerate(zip(panels[phase],['원본 RGB','정답 도로 (흰색)','AI 오류 비교'],strict=True)):
   x=24+k*532;draw.text((x,y+34),label,font=font(18),fill='#4a6275');fig.paste(panel.resize((512,288),Image.Resampling.NEAREST if k==1 else Image.Resampling.LANCZOS),(x,y+58))
 fig.save(exp/(camera+'-comparison.png'));figures.append(camera+'-comparison.png')
 oy=90+pos*280;od.text((18,oy),f"{camera} · IoU {a['iou']*100:.1f} → {b['iou']*100:.1f}% · 재현율 {a['recall']*100:.1f} → {b['recall']*100:.1f}%",font=font(22),fill='#183040')
 for k,(panel,label) in enumerate([(panels['baseline'][0],'기존 원본'),(panels['baseline'][2],'기존 오류'),(panels['pavers'][0],'변경 원본'),(panels['pavers'][2],'변경 오류')]):
  ox=18+k*400;od.text((ox,oy+32),label,font=font(17),fill='#4a6275');overview.paste(panel.resize((384,216),Image.Resampling.LANCZOS),(ox,oy+55))
overview.save(exp/'comparison-overview.png');accepted=all(r['preregistered_per_view_gate_passed'] for r in rows);assert not accepted
summary={'experiment_id':exp.name,'decision':'REJECTED_FOR_ADOPTION','basis':'Pre-registered all-five-view IoU/precision improvement and each recall decline <=1 percentage point','rows':rows,'model_unchanged':True,'ground_truth_identical_all_pairs':True,'inference_runs':10,'code_tests':{'passed':141,'failed':0,'skipped':0},'remaining_live_change':'virtual roadside walls disabled locally; original ground restored','limits':['Synthetic diagnostic/tuning images only','Additional two viewpoints were fixed before AI results; not a field KPI evaluation','Input image appearance changed; model weights and training unchanged','Actual metric width and passability not evaluated']};dump(exp/'comparison-summary.json',summary)
with (exp/'inputs.md').open('a',encoding='utf-8') as f:f.write('\n## 결과 및 결정\n\n5곳 모두 과검출과 정밀도는 개선됐지만 IoU는4곳만 개선됐다. 59-2의 IoU가8.53%p 하락했고 재현율은100-2 2.20%p·59-2 10.81%p·93-2 5.64%p 하락해 사전 기준에 실패했다. 바닥 후보는 채택하지 않고 기존 바닥으로 복구했다. 벽 없는 기준 상태와 사용자 요청 시험 서버는 유지한다. 10건 실제 추론·5쌍 정답 바이트 동일·관련 코드141검사 통과이며 현장/KPI 합격이 아니다. 후보 소스·패치·테스트·실패 결과를 보존했다. 선행 EXP04 중단 뒤 사용자 재설명에 따라 별도등록한 실험이다.\n')
index=repo/'data/field/experiments/index.csv';raw=index.read_text(encoding='utf-8');parsed=list(csv.DictReader(io.StringIO(raw)));assert parsed[-1]['실험ID']==exp.name;row=parsed[-1];row['관찰값']='; '.join(f"{r['camera']} IoU{r['baseline']['iou']*100:.2f}->{r['pavers']['iou']*100:.2f}% recall{r['baseline']['recall']*100:.2f}->{r['pavers']['recall']*100:.2f}%" for r in rows);row['판정']='실패: 사전 개선 기준 미충족; 바닥 변경 미채택·원복 (실행10/10 완료)';row['특이사항']+=' 5쌍 정답SHA동일·촬영조건일치; FP5/5감소; IoU4/5증가; 3곳 recall감소1%p초과. 코드141검사통과. 새모델학습/실측/KPI/원격반영없음.'
start=raw.index('\n'+exp.name+',')+1;buf=io.StringIO();csv.DictWriter(buf,fieldnames=list(row),lineterminator='\n').writerow(row);new=raw[:start]+buf.getvalue();assert all(len(r)==15 for r in csv.reader(io.StringIO(new)));index.write_text(new,encoding='utf-8',newline='\n')
shutil.copy2(repo/'scene3d/vehicles/playground/main.js',exp/'live-main.js');dump(exp/'runtime.json',{**read(repo/'data/field/experiments/EXP-20261111-03/runtime.json'),'analysis_commit':reports['baseline']['analysis_commit'],'browser':read(exp/'baseline/browser-results.json')['browser'],'experiment_id':exp.name})
print(json.dumps({'decision':summary['decision'],'rows':[{'camera':r['camera'],'iou_change_pp':r['delta_percentage_points']['iou'],'recall_change_pp':r['delta_percentage_points']['recall'],'gate_passed':r['preregistered_per_view_gate_passed']} for r in rows]},ensure_ascii=False))
