"""EXP09 full-photo runner, preserving the existing pinned segmentation CLI."""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import time
import traceback

for stream in (sys.stdout,sys.stderr):
    if hasattr(stream,'reconfigure'): stream.reconfigure(encoding='utf-8',errors='replace')
repo=pathlib.Path(r'C:\Users\aica_\fire-lane')
sys.path.insert(0,str(repo/'tools'))
import compare_scene3d_captures as compare
import numpy as np
import segment_photo as segment
from PIL import Image

root=pathlib.Path(sys.argv[1]); attempt=sys.argv[2]
manifest=json.loads((root/'input-validation.json').read_text(encoding='utf-8'))
catalog=json.loads(pathlib.Path(__file__).with_name('conditions.json').read_text(encoding='utf-8'))
if manifest.get('experiment_id')!='EXP-20261111-09' or manifest.get('condition') not in {c['id'] for c in catalog}:
    raise ValueError('Expected an EXP09 condition from conditions.json')
if len(manifest['captures'])!=5 or len({pathlib.Path(c['image']).stem for c in manifest['captures']})!=5:
    raise ValueError('Expected five unique source captures')
model=pathlib.Path(r'C:\Users\aica_\AppData\Local\FireLane\models\segformer-b2-cityscapes')
raw=pathlib.Path(r'C:\Users\aica_\AppData\Local\Temp\firelane-validation-20261111')/(root.parent.parent.name+'-'+root.parent.name+'-'+root.name+'-'+attempt)
raw.mkdir(exist_ok=False)
out=root/attempt; out.mkdir(exist_ok=False)
report={'experiment_id':manifest['experiment_id'],'condition':manifest.get('condition'),'analysis_commit':manifest['analysis_commit'],'capture_commit':manifest.get('source_capture_commit'),'attempt':attempt,'status':'RUNNING','results':[]}
for index,c in enumerate(manifest['captures'],start=1):
    name=pathlib.Path(c['image']).stem
    result={'capture':name,'source':c['source'],'input':c['image']}
    try:
        current=compare.load_capture(pathlib.Path(c['sidecar']))
        if current['source']!=c['source'] or current['sidecar_sha256']!=c['sidecar_sha256'] or current['road_mask']['sha256']!=c['road_mask']['sha256']:
            raise ValueError('Original source changed after input validation')
        started=time.perf_counter()
        command=[sys.executable,'-B',str(repo/'tools/segment_photo.py'),'--photo',c['image'],'--model-dir',str(model),'--output',str(raw/(name+'.json'))]
        (out/(name+'-command.json')).write_text(json.dumps({'argv':command,'ground_truth_usage':'EVALUATION_ONLY','network_mode':'OFFLINE'},ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
        try:
            completed=subprocess.run(command,capture_output=True,timeout=180,env={**os.environ,'PYTHONIOENCODING':'utf-8','PYTHONDONTWRITEBYTECODE':'1','HF_HUB_OFFLINE':'1','TRANSFORMERS_OFFLINE':'1'})
        except subprocess.TimeoutExpired as error:
            stdout=error.stdout or b''; stderr=error.stderr or b''
            text=lambda value:value.decode('utf-8',errors='replace') if isinstance(value,bytes) else value
            (out/(name+'-cli.log')).write_text(text(stdout)+text(stderr)+'\nCLI TIMEOUT\n',encoding='utf-8')
            raise
        result['cli_wall_seconds']=round(time.perf_counter()-started,6)
        (out/(name+'-cli.log')).write_text(completed.stdout.decode('utf-8',errors='replace')+completed.stderr.decode('utf-8',errors='replace'),encoding='utf-8')
        if completed.returncode: raise RuntimeError('CLI exit '+str(completed.returncode))
        if segment.sha256_file(pathlib.Path(c['image']))!=c['source']['sha256'] or segment.sha256_file(pathlib.Path(c['road_mask']['path']))!=c['road_mask']['sha256']:
            raise ValueError('Original RGB or ground truth changed during inference')
        payload=json.loads((raw/(name+'.json')).read_text(encoding='utf-8'))
        labels=compare.decode_prediction(payload,c['source'])
        metrics=compare.road_metrics(labels,pathlib.Path(c['road_mask']['path']),road_value=c['road_mask']['road_value'])
        with Image.open(c['road_mask']['path']) as gt: actual=np.asarray(gt.resize((labels.shape[1],labels.shape[0]),Image.Resampling.NEAREST))==c['road_mask']['road_value']
        fn=actual & (labels!=0); counts=np.bincount(labels[fn],minlength=len(segment.LABELS))
        result.update(status='EVALUATED',metrics=metrics,inference_seconds=payload['inference_seconds'],missed_road_classes=[{'label':segment.LABELS[int(i)],'pixels':int(counts[i]),'fraction_of_missed_road':float(counts[i]/fn.sum())} for i in np.argsort(counts)[::-1] if counts[i]])
        shutil.copyfile(raw/(name+'.json'),out/(name+'-segmentation.json'))
        Image.fromarray(labels).save(out/(name+'-labels.png'))
        Image.fromarray(((labels==0)*255).astype(np.uint8)).save(out/(name+'-predicted-road.png'))
    except Exception as error:
        result.update(status='FAILED',error_type=type(error).__name__,error=str(error))
        (out/(name+'-failure.log')).write_text(traceback.format_exc(),encoding='utf-8')
    report['results'].append(result)
    (out/'results.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    print(json.dumps(result,ensure_ascii=False),flush=True)
    event=f"event=full_analysis_finished capture={json.dumps(name)} status={result['status']} completed={index} total=5"
    with (out/'events.log').open('a',encoding='utf-8') as log: log.write(event+'\n')
    print(event,flush=True)
report['status']='FAILED' if any(result['status']=='FAILED' for result in report['results']) else 'EVALUATED'
(out/'results.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
(root/'results.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
print('OUTPUT '+str(root/'results.json'),flush=True)
print(f"event=full_analysis_finished_all status={report['status']} captures={len(report['results'])}",flush=True)
raise SystemExit(1 if report['status']=='FAILED' else 0)
