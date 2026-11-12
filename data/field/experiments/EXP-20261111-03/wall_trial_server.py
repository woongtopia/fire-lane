import hashlib
import io
import json
import pathlib
import sys
from urllib.parse import urlsplit

repo=pathlib.Path(r'C:\Users\aica_\fire-lane'); sys.path.insert(0,str(repo/'tools'))
import serve

mode=sys.argv[1]
if mode not in ('walls','no-walls'): raise SystemExit('Invalid mode')
port=8048 if mode=='walls' else 8049
root=repo/'data/field/experiments/EXP-20261111-03'
trial=pathlib.Path(r'C:\Users\aica_\AppData\Local\Temp\firelane-validation-20261111')
captures=trial/'wall-comparison'/mode
source=(repo/'scene3d/vehicles/playground/main.js').read_bytes()
needle=b'roadsideWalls:integrated,'; replacement=b'roadsideWalls:false,'
assert source.count(needle)==1
served=source.replace(needle,replacement) if mode=='no-walls' else source
manifest={'mode':mode,'port':port,'capture_directory':str(captures),'source_commit':'2e11af901f17cabf2e01eb36e04e994f15bbe3d5','overridden_path':'/scene3d/vehicles/playground/main.js' if mode=='no-walls' else None,'source_sha256':hashlib.sha256(source).hexdigest(),'served_sha256':hashlib.sha256(served).hexdigest(),'replacement':{'before':needle.decode(),'after':replacement.decode()} if mode=='no-walls' else None,'product_files_changed':False}
(root/(mode+'-server-manifest.json')).write_text(json.dumps(manifest,indent=2)+'\n',encoding='utf-8')
(root/(mode+'-served-main.js')).write_bytes(served)
class TrialHandler(serve.Scene3DHandler):
    def send_head(self):
        if mode=='no-walls' and urlsplit(self.path).path=='/scene3d/vehicles/playground/main.js':
            if not self.host_ok(): self.send_error(421,'Misdirected Request'); return None
            if not self.allowed(self.path): self.send_error(404,'Not served'); return None
            self.send_response(200); self.send_header('Content-Type','text/javascript; charset=utf-8'); self.send_header('Content-Length',str(len(served))); self.end_headers()
            return io.BytesIO(served)
        return super().send_head()
    def log_request(self,code='-',size='-'):
        super().log_request(code,size)
        if str(code).startswith(('4','5')) or self.command=='POST':
            event={'method':self.command,'status':str(code),'path':urlsplit(self.path).path,'mode':mode}
            with (root/(mode+'-http.jsonl')).open('a',encoding='utf-8') as f: f.write(json.dumps(event)+'\n')
serve.Scene3DHandler=TrialHandler
sys.argv=[str(repo/'tools/serve.py'),'--scene3d',str(port),'--host','127.0.0.1','--capture-dir',str(captures)]
serve.main()
