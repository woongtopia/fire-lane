"""Reuse the product scene server; only the disclosed wall switch response differs."""
import hashlib
import io
import json
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit

EXP = Path(__file__).resolve().parent
config = json.loads((EXP / 'config.json').read_text(encoding='utf8'))
repo = Path(config['snapshot_repo'])
mode = sys.argv[1]
phase = next(row for row in config['phases'] if row['id'] == mode)
sys.path.insert(0, str(repo / 'tools'))
import serve

source = (repo / 'scene3d/vehicles/playground/main.js').read_bytes()
needle, replacement = b'roadsideWalls:integrated,', b'roadsideWalls:false,'
assert source.count(needle) == 1
served = source if phase['walls'] else source.replace(needle, replacement)
overrides = {}
if not phase['walls']:
    overrides['/scene3d/vehicles/playground/main.js'] = served
for entry in phase.get('overrides', []):
    data = Path(entry['source_path']).read_bytes()
    assert hashlib.sha256(data).hexdigest() == entry['sha256']
    overrides[entry['url_path']] = data
logdir = EXP / 'servers' / mode
logdir.mkdir(parents=True, exist_ok=True)
(logdir / 'served-main.js').write_bytes(served)
(logdir / 'manifest.json').write_text(json.dumps({'phase': mode, 'pid': os.getpid(), 'port': phase['port'],
    'repo': str(repo), 'base_commit': config['snapshot_commit'], 'source_sha256': hashlib.sha256(source).hexdigest(),
    'served_sha256': hashlib.sha256(served).hexdigest(), 'only_difference': None if phase['walls'] else {
        'before': needle.decode(), 'after': replacement.decode()}, 'product_files_changed': False, 'overrides': phase.get('overrides', [])}, indent=2)+'\n', encoding='utf8')


class TrialHandler(serve.Scene3DHandler):
    def send_head(self):
        if urlsplit(self.path).path in overrides:
            payload = overrides[urlsplit(self.path).path]
            if not self.host_ok():
                self.send_error(421, 'Misdirected Request')
                return None
            if not self.allowed(self.path):
                self.send_error(404, 'Not served')
                return None
            self.send_response(200)
            self.send_header('Content-Type', 'text/javascript; charset=utf-8')
            self.send_header('Content-Length', str(len(payload)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            return io.BytesIO(payload)
        return super().send_head()

    def log_request(self, code='-', size='-'):
        if str(code).startswith(('4', '5')) or self.command == 'POST':
            try:
                with (logdir / 'http.jsonl').open('a', encoding='utf8') as out:
                    out.write(json.dumps({'method': self.command, 'status': str(code),
                        'path': urlsplit(self.path).path, 'phase': mode}) + '\n')
            except OSError:
                pass


serve.Scene3DHandler = TrialHandler
sys.argv = [str(repo / 'tools/serve.py'), '--scene3d', str(phase['port']), '--host', '127.0.0.1',
            '--capture-dir', str(Path(config['capture_root']) / mode)]
serve.main()
