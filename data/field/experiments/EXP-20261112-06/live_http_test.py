"""#455 좁은 E2E: Chrome 보관함 → Uvicorn → 전용 PostgreSQL → 임시 PNG.

기존 pg_database의 전용 DB/빈 스키마 검사와 정리를 그대로 사용한다.
전체 3D·로그인 화면·S3·AI 검사가 아니다. API 응답을 모의 처리하지 않는다.
FIRELANE_PLAYWRIGHT_MODULE, FIRELANE_CHROME_PATH로 설치된 브라우저 도구를 지정한다.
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
from tests.test_api_postgres import pg_database  # noqa: F401 — 재사용 fixture 등록
from tests.test_api_scenarios import HEADERS, thumbnail, upload
from tests.test_api_scenarios_postgres import (
    scenario_app,
    scenario_database,  # noqa: F401 — 재사용 fixture 등록
    scenario_pg,  # noqa: F401 — 재사용 fixture 등록
)

ROOT = Path(__file__).resolve().parents[4]
HERE = Path(__file__).resolve().parent
HTML = """<!doctype html><html lang="ko"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="data:,">
<link rel="stylesheet" href="/scene3d/integrated/scenario-library.css">
<style>body{font-family:Arial,sans-serif;background:#edf2ed}</style><body>
<p>#455 · 실제 로컬 HTTP / 시험 DB / 임시 파일</p><script type="module">
import {bindScenarioLibrary} from '/scene3d/integrated/scenario-library.js';
import {createScenarioClient} from '/scene3d/integrated/scenario-api.js';
window.deleted=[];
window.client=createScenarioClient({getConnection:()=>({
  apiBase:location.origin+'/api/v1',token:'synthetic-http-token'})});
window.ui=bindScenarioLibrary({root:document.body,client:window.client,
  fingerprint:'a'.repeat(64),getDocument:()=>({}),getThumbnail:()=>null,
  restoreDocument:()=>{},onDeleted:id=>window.deleted.push(id)});
await window.ui.open();</script></body></html>"""


def test_browser_delete_uses_real_http_database_and_file(scenario_pg, tmp_path):  # noqa: F811
    output = Path(os.environ.get("FIRELANE_LIVE_HTTP_OUTPUT_DIR", str(tmp_path / "evidence")))
    output.mkdir(parents=True, exist_ok=True)
    assert not (output / "results.json").exists(), "새 증빙 폴더를 사용해 이전 결과를 보존하세요."
    storage_root = tmp_path / "objects"
    storage_root.mkdir()
    (storage_root / MARKER_NAME).touch()
    app, _ = scenario_app(scenario_pg, store=LocalObjectStore(storage_root))
    # 보관함의 순수 JS 모듈에는 src/contracts 정적 경로가 필요하지 않다.
    mimetypes.add_type("text/javascript", ".js")
    app.mount("/scene3d", StaticFiles(directory=ROOT / "scene3d"), name="scene3d")
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])
    app.add_api_route("/__scenario_check", lambda: HTMLResponse(HTML), methods=["GET"])
    report = {"status": "running", "scope": "Chrome library / real HTTP / PostgreSQL / local PNG",
              "api_mocked": False, "existing_data_used": False, "checks": [], "expected_http_responses": []}
    report["source_sha256"] = {
        name: hashlib.sha256((ROOT / "scene3d/integrated" / name).read_bytes()).hexdigest()
        for name in ("scenario-api.js", "scenario-library.js", "scenario-session.js")
    }
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.bind(("127.0.0.1", 0))
    origin = f"http://127.0.0.1:{listener.getsockname()[1]}"
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=0,
                                          access_log=False, log_level="warning"))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
    try:
        thread.start()
        deadline = time.monotonic() + 15
        while not server.started:
            assert thread.is_alive() and time.monotonic() < deadline, "로컬 HTTP 서버가 준비되지 않았습니다."
            time.sleep(0.05)
        report["url"] = origin + "/__scenario_check"
        with httpx.Client(base_url=origin, timeout=20, trust_env=False) as http:
            saved = upload(http, key="live-http-save")
            assert saved.status_code == 201, saved.text
            item = saved.json()
            with psycopg.connect(scenario_pg.admin_dsn) as admin:
                [(key, state)] = admin.execute(
                    "SELECT object_key, state FROM simulation.storage_object").fetchall()
            object_path = storage_root / key
            assert state == "linked" and object_path.read_bytes() == thumbnail()
            report["checks"].append("실제 HTTP 저장: DB linked와 실제 PNG 바이트 일치")

            # 브라우저에는 DB 자격증명을 넘기지 않는다. 인증은 HTML의 시험용 operator만 쓴다.
            environment = {key: value for key, value in os.environ.items()
                           if not key.startswith("FIRELANE_API_TEST_")}
            environment.update(FIRELANE_LIVE_HTTP_URL=report["url"],
                               FIRELANE_LIVE_HTTP_SCENARIO=item["scenario_id"],
                               FIRELANE_LIVE_HTTP_OUTPUT_DIR=str(output))
            result = subprocess.run(["node", str(HERE / "live_http_browser.cjs")],
                                    cwd=ROOT, env=environment, capture_output=True, text=True,
                                    encoding="utf-8", errors="replace", timeout=90)
            assert result.returncode == 0, "브라우저 검사 실패: browser-results.json을 확인하세요."
            browser = json.loads((output / "browser-results.json").read_text(encoding="utf-8"))
            assert browser["status"] == "passed"
            report["browser"] = browser
            report["checks"].append("Chrome 취소는 DELETE 0건, 확인은 200, 같은 키 재전송 응답 동일")

            assert http.get("/api/v1/scenarios", headers=HEADERS).json() == {"items": [], "next_cursor": None}
            assert http.get(item["thumbnail_path"], headers=HEADERS).status_code == 404
            report["expected_http_responses"].append({"method": "GET", "path": item["thumbnail_path"],
                                                       "status": 404, "reason": "삭제된 미리보기"})
            with psycopg.connect(scenario_pg.admin_dsn) as admin:
                assert admin.execute("SELECT count(*) FROM simulation.scenario").fetchone() == (0,)
                assert admin.execute("SELECT count(*) FROM simulation.scenario_deletion").fetchone() == (1,)
                assert admin.execute("""SELECT state, reason_code, cleanup_attempts
                    FROM simulation.storage_object""").fetchall() == [("discarded", "scenario_deleted", 1)]
            assert not object_path.exists()
            assert [path for path in storage_root.rglob("*") if path.is_file()] == [storage_root / MARKER_NAME]
            report["checks"].append("DB 삭제 기록 1개, scenario 0개, PNG 제거, 장부 discarded/정리 1회")
            report["status"] = "passed"
    except BaseException as error:
        report["status"] = "failed"
        report["error_type"] = type(error).__name__
        raise
    finally:
        server.should_exit = True
        if thread.ident is not None:
            thread.join(timeout=10)
        listener.close()
        report["server_stopped"] = not thread.is_alive()
        if thread.is_alive():
            report["status"] = "failed"
        (output / "results.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n",
                                             encoding="utf-8")
        assert not thread.is_alive(), "시험 HTTP 서버 종료를 확인하지 못했습니다."
