"""#455: original 3D library and GIS capture-panel in two browser tabs, real API/DB.

Focused UI fixture: no full GIS map, 3D renderer, real login UI, S3 or AI claim.
API requests and responses are never mocked. Existing test DB isolation is reused.
"""
from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import socket
import subprocess
import threading
import time
from pathlib import Path

import httpx2 as httpx
import psycopg
import uvicorn
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.responses import HTMLResponse
from starlette.staticfiles import StaticFiles

from firelane_api.local_store import MARKER_NAME, LocalObjectStore
from tests.test_api_postgres import load_roads, pg_database, road_source, route_app  # noqa: F401
from tests.test_api_scenarios import HEADERS, thumbnail, upload
from tests.test_api_scenarios_postgres import scenario_database, scenario_pg  # noqa: F401

ROOT = Path(__file__).resolve().parents[4]
HERE = Path(__file__).resolve().parent
LIBRARY = """<!doctype html><html lang="ko"><meta charset="utf-8">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/scene3d/integrated/scenario-library.css">
<style>body{font-family:Arial,sans-serif;background:#edf2ed}</style><body>
<p>#455 · 원형 3D 보관함 / 실제 API / 전용 DB</p><script type="module">
import {bindScenarioLibrary} from '/scene3d/integrated/scenario-library.js';
import {createScenarioClient} from '/scene3d/integrated/scenario-api.js';
window.deleted=[];
window.client=createScenarioClient({getConnection:()=>({apiBase:location.origin+'/api/v1',token:'synthetic-http-token'})});
window.ui=bindScenarioLibrary({root:document.body,client:window.client,fingerprint:'a'.repeat(64),
  getDocument:()=>({}),getThumbnail:()=>null,restoreDocument:()=>{},onDeleted:id=>window.deleted.push(id)});
await window.ui.open();</script></body></html>"""

GIS = """<!doctype html><html lang="ko"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,">
<style>body{font-family:Arial,sans-serif;background:#edf2ed;padding:20px}label,button{display:block;margin:12px 0}
input{min-width:450px}pre{white-space:pre-wrap;background:#fff;padding:15px}</style><body>
<h1>#455 · 실제 GIS 시나리오 선택 패널</h1><p>전체 지도 없이 원형 capture-panel·virtual-cameras·api-client 모듈을 사용합니다.</p>
<div id="od"></div><p>아래 목록은 원형 datalist의 내용을 읽기 쉽게 그대로 표시한 증거용 거울입니다. 실제 선택·새로고침은 위 원형 UI로 수행합니다.</p>
<pre id="list-mirror"></pre><script type="module">
import {createCapturePanel} from '/web/js/ui/capture-panel.js';
import {createVirtualCameras} from '/web/js/ui/virtual-cameras.js';
import {apiFetch,saveSession} from '/web/js/api-client.js';
saveSession({token:'synthetic-http-token',dataset:'simulation'});
window.refreshEvents=0; window.cameraStates=[];
const cameras=createVirtualCameras({request:apiFetch,onChange:s=>window.cameraStates.push(s)});
const noOperation=()=>{};
window.capture=createCapturePanel({host:document.querySelector('#od'),
  photos:{setCaptureScope:noOperation},roadWidths:{setCaptureScope:noOperation},
  access:{connection:async()=>({mode:'shared',dataset:'simulation',serverSession:false}),cancelAnalyses:noOperation},
  getCctvs:()=>[],getCaptureRoads:()=>({route:null,blockedRoadIds:[]}),distance:()=>0,
  getVehicleProfileId:()=>null,getIncidentId:()=>null,
  onScenarioChange:()=>cameras.setScope({dataset:'simulation',scenarioId:window.capture.scenarioId()}),
  onScenarioRefresh:()=>{window.refreshEvents++;void cameras.refresh();}});
const list=document.querySelector('#capture-saved-scenarios');
const mirror=()=>{document.querySelector('#list-mirror').textContent=[...list.options].map(o=>o.label+' / '+o.value).join('\\n');};
new MutationObserver(mirror).observe(list,{childList:true});mirror();
window.gisReady=true;
</script></body></html>"""


def test_library_deletion_disappears_after_real_gis_refresh(scenario_pg, road_source, tmp_path):  # noqa: F811
    output = Path(os.environ['FIRELANE_LIVE_HTTP_OUTPUT_DIR'])
    output.mkdir(parents=True, exist_ok=True)
    assert not (output/'results.json').exists()
    frozen = json.loads((HERE/'freeze.json').read_text(encoding='utf8'))
    for name, expected in frozen['source_sha256'].items():
        assert hashlib.sha256((ROOT/name).read_bytes()).hexdigest() == expected
    load_roads(scenario_pg, road_source, schemas=('simulation',))
    storage_root=tmp_path/'objects'; storage_root.mkdir(); (storage_root/MARKER_NAME).touch()
    app=route_app(scenario_pg, LocalObjectStore(storage_root))
    mimetypes.add_type('text/javascript','.js')
    app.mount('/scene3d',StaticFiles(directory=ROOT/'scene3d'),name='scene3d')
    app.mount('/web',StaticFiles(directory=ROOT/'web'),name='web')
    app.add_api_route('/__library',lambda:HTMLResponse(LIBRARY),methods=['GET'])
    app.add_api_route('/__gis',lambda:HTMLResponse(GIS),methods=['GET'])
    app.add_middleware(TrustedHostMiddleware,allowed_hosts=['127.0.0.1','localhost'])
    report={'status':'running','scope':'Original GIS capture-panel + virtual-cameras and 3D scenario-library UI; real HTTP/PostgreSQL/local PNG; not full map or 3D renderer',
            'api_mocked':False,'existing_data_used':False,'source_sha256':frozen['source_sha256'],'checks':[]}
    listener=socket.socket(socket.AF_INET,socket.SOCK_STREAM); listener.bind(('127.0.0.1',0))
    origin=f'http://127.0.0.1:{listener.getsockname()[1]}'
    server=uvicorn.Server(uvicorn.Config(app,host='127.0.0.1',port=0,access_log=False,log_level='warning'))
    thread=threading.Thread(target=server.run,kwargs={'sockets':[listener]},daemon=True)
    try:
        thread.start(); deadline=time.monotonic()+15
        while not server.started:
            assert thread.is_alive() and time.monotonic()<deadline
            time.sleep(.05)
        with httpx.Client(base_url=origin,timeout=30,trust_env=False) as http:
            items=[]
            for key in ('gis-delete-first','gis-preserve-second'):
                response=upload(http,key=key); assert response.status_code==201,response.text
                items.append(response.json())
            assert len({x['scenario_id'] for x in items})==2
            catalog=http.get('/api/v1/catalog',headers=HEADERS)
            assert catalog.status_code==200,catalog.text
            with psycopg.connect(scenario_pg.admin_dsn) as admin:
                keys=admin.execute('SELECT object_key,state FROM simulation.storage_object').fetchall()
                assert len(keys)==2 and all(state=='linked' for _,state in keys)
            report['checks'].append('실제 HTTP 시나리오2개 저장·전용DB2행·실제PNG2개·실제GIS catalog200')
            environment={k:v for k,v in os.environ.items() if not k.startswith('FIRELANE_API_TEST_')}
            environment.update(FIRELANE_LIVE_HTTP_URL=origin,FIRELANE_LIVE_HTTP_SCENARIOS=json.dumps(items),FIRELANE_LIVE_HTTP_OUTPUT_DIR=str(output))
            completed=subprocess.run(['node',str(HERE/'live_http_browser.cjs')],cwd=ROOT,env=environment,
              capture_output=True,text=True,encoding='utf8',errors='replace',timeout=120)
            (output/'browser-console.log').write_text(completed.stdout+completed.stderr,encoding='utf8')
            assert completed.returncode==0,'브라우저 검사 실패: browser-results.json 참조'
            report['browser']=json.loads((output/'browser-results.json').read_text(encoding='utf8'))
            assert report['browser']['status']=='passed'
            listing=http.get('/api/v1/scenarios',headers=HEADERS).json()
            assert [item['scenario_id'] for item in listing['items']]==[items[1]['scenario_id']]
            assert http.get(items[0]['thumbnail_path'],headers=HEADERS).status_code==404
            assert http.get(items[1]['thumbnail_path'],headers=HEADERS).content==thumbnail()
            with psycopg.connect(scenario_pg.admin_dsn) as admin:
                assert admin.execute('SELECT count(*) FROM simulation.scenario').fetchone()==(1,)
                assert admin.execute('SELECT count(*) FROM simulation.scenario_deletion').fetchone()==(1,)
                states=admin.execute('SELECT state,count(*) FROM simulation.storage_object GROUP BY state ORDER BY state').fetchall()
                assert states==[('discarded',1),('linked',1)]
            assert sum((storage_root/key).exists() for key,_ in keys)==1
            report['checks'].append('선택한1개만 DB/PNG에서삭제·다른1개보존·삭제기록1개·GIS실제새로고침목록일치')
            assert all(hashlib.sha256((ROOT/n).read_bytes()).hexdigest()==h for n,h in frozen['source_sha256'].items())
            report['source_unchanged']=True;report['status']='passed'
    except BaseException as error:
        report['status']='failed';report['error_type']=type(error).__name__;raise
    finally:
        server.should_exit=True
        if thread.ident is not None:thread.join(timeout=10)
        listener.close();report['server_stopped']=not thread.is_alive()
        if thread.is_alive():report['status']='failed'
        (output/'results.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf8')
        assert not thread.is_alive()
