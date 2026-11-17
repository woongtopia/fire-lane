"""#484: own temporary DB + current product app + real AI; browser owned by root."""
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

import db_load_roads as seed_module
import httpx2 as httpx
import psycopg
import uvicorn
from db_load_roads import build_network, load, read_vehicles
from psycopg import sql
from psycopg.rows import dict_row
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.responses import JSONResponse
from starlette.staticfiles import StaticFiles

import firelane_api.app as app_module
from firelane_api import analysis_runtime
from firelane_api.analysis_runtime import analyze_photos
from firelane_api.app import create_app
from firelane_api.features.photos import load_camera_ids
from firelane_api.local_store import MARKER_NAME, LocalObjectStore
from firelane_api.navigation_db import (
    PostgresNavigationRepository,
    PostgresNavigationSource,
    RouteRecovery,
)
from firelane_api.navigation_service import NavigationService
from firelane_api.photo_analysis_service import PhotoAnalysisService
from firelane_api.reads import PostgresReadExecutor
from firelane_api.storage import ObjectStorage
from tests import test_api_postgres as fixture_module
from tests.test_api_postgres import executor, pg_database  # noqa: F401

ROOT = Path('C:/Users/aica_/AppData/Local/Temp/firelane-484-wall-integration-20261116')
MODEL = Path('C:/Users/aica_/AppData/Local/FireLane/models/segformer-b2-cityscapes')
AI_PYTHON = Path('C:/Users/aica_/AppData/Local/FireLane/photo-ai-venv/Scripts/python.exe')
HEADERS = {'X-Dataset-Id': 'simulation'}
SOURCES = (
    'src/contracts/cctv.py', 'src/firelane_api/capture_requests.py',
    'src/firelane_api/features/capture_requests.py', 'src/firelane_api/photo_analysis_service.py',
    'scene3d/cctv/camera-registration.js', 'scene3d/cctv/capture-batch.js',
    'scene3d/cctv/capture-request-client.js', 'scene3d/integrated/automatic-capture.js',
    'scene3d/integrated/capture-request-worker.js', 'scene3d/integrated/virtual-camera-session.js',
    'scene3d/vehicles/playground/main.js', 'web/js/main.js', 'web/js/api-client.js',
    'web/js/ui/destination-capture.js', 'web/js/ui/virtual-cameras.js',
    'scene3d/gis/roadside-walls.js', 'scene3d/gis/surface-materials.js',
    'scene3d/lighting/time-of-day.js', 'scene3d/vehicles/playground/view.js',
    'scene3d/integrated/capture-executor.js', 'web/js/ui/capture-executor.js',
    'web/js/ui/capture-panel.js', 'src/contracts/capture_executor.schema.json',
)


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, default=str)+'\n', encoding='utf-8')


def source_hashes():
    return {name: hashlib.sha256((ROOT/name).read_bytes()).hexdigest() for name in SOURCES}


def save_evidence(pg, output, storage_root):
    requested = ('scenario', 'virtual_camera', 'photo', 'analysis_job', 'analysis_result',
                 'capture_request', 'incident_judgment', 'incident_frame', 'road_status',
                 'route_query', 'route_candidate', 'route_segment')
    records = {}
    with psycopg.connect(pg.admin_dsn, row_factory=dict_row, connect_timeout=5, options='-c statement_timeout=10000 -c lock_timeout=3000') as admin:
        available = {row['table_name'] for row in admin.execute(
            "SELECT table_name FROM information_schema.tables WHERE table_schema = 'simulation'")}
        for name in requested:
            if name in available:
                records[name] = admin.execute(sql.SQL('SELECT * FROM {} LIMIT 1000').format(
                    sql.Identifier('simulation', name))).fetchall()
    for photo in records.get('photo', []):
        path = (storage_root / photo['object_key']).resolve()
        assert path.is_relative_to(storage_root.resolve())
        photo['file_exists'] = path.is_file()
        photo['file_sha256_matches'] = path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == photo['sha256']
    write_json(output/'database-results.json', records)
    return {name: len(rows) for name, rows in records.items()}


def test_manual_browser_session(pg_database, monkeypatch):  # noqa: F811
    runtime_modules={name:str(Path(module.__file__).resolve()) for name,module in [('api_app',app_module),('road_seed',seed_module),('postgres_fixture',fixture_module),('analysis_runtime',analysis_runtime)]}
    assert all(Path(value).is_relative_to(ROOT.resolve()) for value in runtime_modules.values()), 'Wrong worktree import'
    assert analysis_runtime.resolve_tools_dir() == (ROOT/'tools').resolve(), 'Wrong model tools root'
    output = Path(os.environ['FIRELANE_LIVE_HTTP_OUTPUT_DIR']).resolve()
    output.mkdir(parents=True, exist_ok=True)
    assert not (output/'ready.json').exists(), 'Use a fresh run folder.'
    assert MODEL.is_dir() and AI_PYTHON.is_file()
    monkeypatch.setenv('FIRE_LANE_SEGMENT_PYTHON', str(AI_PYTHON))
    monkeypatch.setenv('FIRE_LANE_SEGFORMER_MODEL', str(MODEL))
    storage_root = output/'objects'
    storage_root.mkdir()
    (storage_root/MARKER_NAME).touch()
    factory = lambda: psycopg.connect(pg_database.api_dsn)
    storage = ObjectStorage(store=LocalObjectStore(storage_root), connection_factory=factory,
        max_bytes={'photo': 20*1024*1024, 'manifest': 8*1024*1024}, privacy_verifier=lambda *_: True)
    service = PhotoAnalysisService(factory, storage, model_dir=MODEL, batch_analyzer=analyze_photos)
    routes = PostgresNavigationRepository(factory, storage)
    navigation = NavigationService(PostgresNavigationSource(factory), routes)
    app = create_app(public_demo=True, object_storage=storage, idempotency_executor=executor(pg_database),
        read_executor=PostgresReadExecutor(factory), photo_analysis_service=service,
        navigation_service=navigation, photo_camera_ids=load_camera_ids(ROOT/'web/data/cctv.geojson'))
    app.state.route_recovery = RouteRecovery(navigation, routes)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=['127.0.0.1', 'localhost'])
    app.add_api_route('/api/photo-mode', lambda: JSONResponse({'mode':'shared','auth':'public'}), methods=['GET'])
    app.add_api_route('/scene3d/deployment.json', lambda: JSONResponse({'capture_mode':'common-api'}), methods=['GET'])
    mimetypes.add_type('text/javascript', '.js')
    for url, directory in (('/scene3d','scene3d'),('/src/contracts','src/contracts'),('/web','web')):
        app.mount(url, StaticFiles(directory=ROOT/directory,html=True), name=directory.replace('/','-'))
    app.mount('/', StaticFiles(directory=ROOT/'web',html=True), name='gis')
    report = {'status':'starting', 'url':'http://127.0.0.1:8080/', 'process_id':os.getpid(),
              'scope':'current product HTTP app / isolated PostgreSQL / temporary local PNG / actual B2',
              'api_mocked':False, 'ai_mocked':False, 'source_http_overrides':False,
              'privacy_scope':'new synthetic 3D trial data only', 'existing_database_used':False,
              'source_hashes_before':source_hashes(), 'checks':[], 'source_root':str(ROOT), 'runtime_modules':runtime_modules, 'analysis_tools_root':str(analysis_runtime.resolve_tools_dir())}
    report['head'] = subprocess.run(['git','rev-parse','HEAD'],cwd=ROOT,text=True,capture_output=True,check=True).stdout.strip()
    listener = socket.socket(socket.AF_INET,socket.SOCK_STREAM)
    try:
        listener.bind(('127.0.0.1',8080))
    except BaseException:
        listener.close()
        raise
    server = uvicorn.Server(uvicorn.Config(app, host='127.0.0.1',port=8080,access_log=False,
                                         log_level='warning',timeout_graceful_shutdown=80))
    thread = threading.Thread(target=server.run,kwargs={'sockets':[listener]},daemon=True)
    try:
        with psycopg.connect(pg_database.admin_dsn) as admin:
            report['seed'] = load(admin,build_network(),read_vehicles(),('simulation',))
        thread.start()
        deadline=time.monotonic()+25
        while not server.started:
            assert thread.is_alive() and time.monotonic()<deadline, 'Temporary HTTP server startup failed.'
            time.sleep(0.05)
        with httpx.Client(base_url=report['url'],timeout=20,trust_env=False) as client:
            preflight={}
            for path in ('/','/scene3d/integrated/','/api/photo-mode','/scene3d/deployment.json','/api/v1/catalog','/api/v1/scenarios'):
                response=client.get(path,headers=HEADERS)
                preflight[path]={'status':response.status_code}
                if response.headers.get('content-type','').startswith('application/json'):
                    preflight[path]['body']=response.json()
                assert response.status_code==200, f'Preflight HTTP failure: {path}'
            write_json(output/'preflight.json',preflight)
        report['status']='ready'
        report['stop_file']=str(output/'stop-server.request')
        report['snapshot_request_file']=str(output/'snapshot.request')
        write_json(output/'ready.json',report)
        print('Temporary common app ready at http://127.0.0.1:8080/; metadata saved.',flush=True)
        environment = dict(os.environ, FIRELANE_484_BROWSER_OUTPUT=str(output.parent/'e2e'))
        browser_script = Path(__file__).with_name('review-browser.cjs')
        process = subprocess.Popen(['node', str(browser_script)], cwd=ROOT, env=environment,
            text=True, encoding='utf-8', errors='replace', stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        report['browser_process_id']=process.pid
        try:
            stdout, stderr=process.communicate(timeout=720)
        except subprocess.TimeoutExpired:
            # Only the freshly spawned browser harness and its children are terminated.
            subprocess.run(['taskkill','/PID',str(process.pid),'/T','/F'], capture_output=True, timeout=20)
            stdout, stderr=process.communicate(timeout=10)
            (output/'browser.txt').write_text(stdout+stderr,encoding='utf-8')
            raise AssertionError('Owned browser harness reached 12-minute safety limit') from None
        (output/'browser.txt').write_text(stdout+stderr, encoding='utf-8')
        report['browser_exit_code']=process.returncode
        report['status']='browser_finished'
        assert process.returncode == 0, 'Browser assertions failed; see e2e/results.json and browser.txt'

    finally:
        server.should_exit=True
        thread.join(timeout=100)
        listener.close()
        report['server_stopped']=not thread.is_alive()
        with analysis_runtime._SEGMENTATION_LOCK:
            model_services=list(analysis_runtime._SEGMENTATION_SERVICES.values())
            analysis_runtime._SEGMENTATION_SERVICES.clear()
        report['model_workers_closed']=0
        for worker in model_services:
            try:
                worker.close()
                report['model_workers_closed']+=1
            except Exception as error:
                report.setdefault('model_worker_cleanup_errors',[]).append(type(error).__name__)
        report['database_counts']=save_evidence(pg_database,output,storage_root)
        report['source_hashes_after']=source_hashes()
        report['source_changed']=[name for name in SOURCES if report['source_hashes_before'][name]!=report['source_hashes_after'][name]]
        write_json(output/'results.json',report)
        assert not thread.is_alive(), 'Owned HTTP server did not stop.'
        assert not report.get('model_worker_cleanup_errors'), 'Owned model worker cleanup failed.'
