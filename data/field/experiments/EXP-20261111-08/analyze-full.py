import json
import os
import pathlib
import shutil
import subprocess
import sys
import time

repo=pathlib.Path(r'C:\Users\aica_\fire-lane')
sys.path.insert(0,str(repo/'tools'))
import compare_scene3d_captures as compare
import numpy as np
import segment_photo as segment
from PIL import Image

root=pathlib.Path(sys.argv[1]); attempt=sys.argv[2]
manifest=json.loads((root/'input-validation.json').read_text(encoding='utf-8'))
model=pathlib.Path(r'C:\Users\aica_\AppData\Local\FireLane\models\segformer-b2-cityscapes')
raw=pathlib.Path(r'C:\Users\aica_\AppData\Local\Temp\firelane-validation-20261111')/(root.parent.parent.name+'-'+root.parent.name+'-'+root.name+'-'+attempt)
raw.mkdir(exist_ok=False)
out=root/attempt; out.mkdir(exist_ok=False)
report={'experiment_id':manifest['experiment_id'],'condition':manifest.get('condition'),'analysis_commit':manifest['analysis_commit'],'capture_commit':manifest.get('source_capture_commit'),'attempt':attempt,'results':[]}
for c in manifest['captures']:
    name=pathlib.Path(c['image']).stem
    result={'capture':name,'source':c['source'],'input':c['image']}
    try:
        started=time.perf_counter()
        command=[sys.executable,'-B',str(repo/'tools/segment_photo.py'),'--photo',c['image'],'--model-dir',str(model),'--output',str(raw/(name+'.json'))]
        (out/(name+'-command.json')).write_text(json.dumps({'argv':command,'ground_truth_usage':'EVALUATION_ONLY','network_mode':'OFFLINE'},ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
        completed=subprocess.run(command,capture_output=True,timeout=180,env={**os.environ,'PYTHONIOENCODING':'utf-8','PYTHONDONTWRITEBYTECODE':'1','HF_HUB_OFFLINE':'1','TRANSFORMERS_OFFLINE':'1'})
        result['cli_wall_seconds']=round(time.perf_counter()-started,6)
        (out/(name+'-cli.log')).write_text(completed.stdout.decode('utf-8',errors='replace')+completed.stderr.decode('utf-8',errors='replace'),encoding='utf-8')
        if completed.returncode: raise RuntimeError('CLI exit '+str(completed.returncode))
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
    report['results'].append(result)
    (out/'results.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    print(json.dumps(result,ensure_ascii=False),flush=True)
(root/'results.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
print('OUTPUT '+str(root/'results.json'),flush=True)
