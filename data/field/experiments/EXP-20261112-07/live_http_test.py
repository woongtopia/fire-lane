"""#397: 실제 Chrome 3D → 공통 HTTP API → 임시 PostgreSQL/PNG → 실제 B2.

별도 DB의 안전 검사·마이그레이션·정리는 기존 pg_database를 그대로 사용한다.
기존 공용 DB·S3·배포 서버는 사용하지 않으며 합성 API/폭/분석기를 주입하지 않는다.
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
from db_load_roads import build_network, load, read_vehicles
from psycopg.rows import dict_row
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.responses import JSONResponse
from starlette.staticfiles import StaticFiles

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
from tests.test_api_postgres import executor, pg_database  # noqa: F401 — 전용 DB 안전 fixture

ROOT = Path(__file__).resolve().parents[4]
HERE = Path(__file__).resolve().parent
LOCAL = Path("C:/Users/aica_/AppData/Local/FireLane")
MODEL = LOCAL / "models/segformer-b2-cityscapes"
AI_PYTHON = LOCAL / "photo-ai-venv/Scripts/python.exe"
HEADERS = {"X-Dataset-Id": "simulation"}
SOURCES = (
    "scene3d/cctv/capture-batch.js", "scene3d/cctv/analysis-api.js",
    "scene3d/integrated/automatic-capture.js", "src/firelane_api/photo_analysis_service.py",
    "src/firelane_api/analysis_runtime.py", "tools/segment_photo.py",
    "web/data/segments.geojson", "web/data/_manifest.json",
    "scene3d/gis/generated/site.json", "scene3d/gis/generated/expansion.json",
    "scene3d/cctv/generated/cameras.json", "scene3d/cctv/generated/camera-expansion.json",
)


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2, default=str) + "\n", encoding="utf-8")


def save_database_evidence(pg, output, storage_root):
    """비밀 없는 결과·사진 지문만 저장하고 원본 PNG의 DB 연결을 확인한다."""
    with psycopg.connect(pg.admin_dsn, row_factory=dict_row) as admin:
        records = {
            "photos": admin.execute("""SELECT id, camera_id, road_segment_id, captured_at,
                scenario_id, scene_version, object_key, sha256, size_bytes, image_width,
                image_height, storage_status, experiment_manifest_key FROM simulation.photo
                ORDER BY received_at, id""").fetchall(),
            "jobs": admin.execute("""SELECT id, client_run_id, photo_id, road_segment_id,
                config_id, vehicle_profile_id, status, reason_code, started_at, finished_at
                FROM simulation.analysis_job ORDER BY requested_at, id""").fetchall(),
            "results": admin.execute("""SELECT id, analysis_job_id, photo_id, vehicle_profile_id,
                status, publication_status, publication_reason_code, raw_free_width_m,
                free_width_m, color, reason_code, finished_at,
                segmentation_preview -> 'model' AS model,
                segmentation_preview -> 'inference_seconds' AS inference_seconds,
                measurement_evidence -> 'schema' AS measurement_schema
                FROM simulation.analysis_result ORDER BY finished_at, id""").fetchall(),
            "capture_requests": admin.execute("""SELECT id, status, version, items
                FROM simulation.capture_request ORDER BY created_at, id""").fetchall(),
        }
    for photo in records["photos"]:
        path = (storage_root / photo["object_key"]).resolve()
        assert path.is_relative_to(storage_root.resolve()), "저장소 밖의 사진 경로"
        photo["file_exists"] = path.is_file()
        photo["file_sha256_matches"] = path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == photo["sha256"]
        manifest = photo["experiment_manifest_key"]
        photo["manifest_exists"] = manifest is not None and (storage_root / manifest).is_file()
    write_json(output / "database-results.json", records)
    return records


def test_actual_b2_capture_rounds(pg_database, tmp_path, monkeypatch):  # noqa: F811
    output = Path(os.environ.get("FIRELANE_LIVE_HTTP_OUTPUT_DIR", str(tmp_path / "evidence"))).resolve()
    output.mkdir(parents=True, exist_ok=True)
    assert not (output / "results.json").exists(), "기존 결과를 보존하도록 새 실행 폴더를 지정하세요."
    assert MODEL.is_dir() and AI_PYTHON.is_file(), "기존 실제 B2 모델과 AI Python이 필요합니다."
    monkeypatch.setenv("FIRE_LANE_SEGMENT_PYTHON", str(AI_PYTHON))
    monkeypatch.setenv("FIRE_LANE_SEGFORMER_MODEL", str(MODEL))
    storage_root = output / "objects"
    storage_root.mkdir()
    (storage_root / MARKER_NAME).touch()
    factory = lambda: psycopg.connect(pg_database.api_dsn)
    storage = ObjectStorage(store=LocalObjectStore(storage_root), connection_factory=factory,
                            max_bytes={"photo": 20 * 1024 * 1024, "manifest": 8 * 1024 * 1024},
                            privacy_verifier=lambda *_: True)
    # 모델·원본 비교기는 제품 기본값, 묶음 분석도 실제 API 실행 구성과 같다.
    service = PhotoAnalysisService(factory, storage, model_dir=MODEL, batch_analyzer=analyze_photos)
    routes = PostgresNavigationRepository(factory, storage)
    navigation = NavigationService(PostgresNavigationSource(factory), routes)
    app = create_app(public_demo=True, object_storage=storage,
                     idempotency_executor=executor(pg_database),
                     read_executor=PostgresReadExecutor(factory), photo_analysis_service=service,
                     navigation_service=navigation,
                     photo_camera_ids=load_camera_ids(ROOT / "web/data/cctv.geojson"))
    app.state.route_recovery = RouteRecovery(navigation, routes)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])
    app.add_api_route("/scene3d/deployment.json", lambda: JSONResponse({"capture_mode": "common-api"}), methods=["GET"])
    mimetypes.add_type("text/javascript", ".js")
    for url, directory in (("/scene3d", "scene3d"), ("/src/contracts", "src/contracts"), ("/web", "web")):
        app.mount(url, StaticFiles(directory=ROOT / directory, html=True), name=directory.replace("/", "-"))
    app.mount("/", StaticFiles(directory=ROOT / "web", html=True), name="gis")
    report = {"status": "running", "scope": "Chrome 3D / real HTTP / isolated PostgreSQL / local PNG / actual B2",
              "api_mocked": False, "ai_mocked": False, "existing_database_used": False,
              "model_directory": str(MODEL), "ai_python": str(AI_PYTHON), "checks": []}
    report["source_sha256"] = {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in SOURCES}
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.bind(("127.0.0.1", 0))
    origin = f"http://127.0.0.1:{listener.getsockname()[1]}"
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=0, access_log=False,
                                          log_level="warning", timeout_graceful_shutdown=80))
    thread = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
    try:
        runtime = subprocess.run([str(AI_PYTHON), "-c",
            "import json,platform,torch;print(json.dumps({'python':platform.python_version(),"
            "'torch':torch.__version__,'cuda_available':torch.cuda.is_available(),"
            "'torch_threads':torch.get_num_threads(),'torch_interop_threads':torch.get_num_interop_threads()}))"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=45)
        assert runtime.returncode == 0, "기존 AI Python의 torch 확인 실패"
        report["runtime"] = json.loads(runtime.stdout.strip().splitlines()[-1])
        report["runtime"]["product_inference_device"] = "cpu (tools/segment_photo.py preview contract)"
        with psycopg.connect(pg_database.admin_dsn) as admin:
            report["seed"] = load(admin, build_network(), read_vehicles(), ("simulation",))
        thread.start()
        deadline = time.monotonic() + 15
        while not server.started:
            assert thread.is_alive() and time.monotonic() < deadline, "로컬 HTTP 서버 준비 실패"
            time.sleep(0.05)
        report["url"] = origin + "/scene3d/integrated/"
        with httpx.Client(base_url=origin, timeout=20, trust_env=False) as http:
            catalog = http.get("/api/v1/catalog", headers=HEADERS)
            write_json(output / "catalog-preflight.json", {"http_status": catalog.status_code, "body": catalog.json()})
            assert catalog.status_code == 200, "catalog 사전 조회 실패: catalog-preflight.json 확인"
            assert http.get("/scene3d/integrated/").status_code == 200
            # DB 비밀번호·DSN·사용자 토큰 등 불필요한 환경은 브라우저에 전달하지 않는다.
            allowed = {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP",
                       "LOCALAPPDATA", "APPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
                       "FIRELANE_PLAYWRIGHT_MODULE", "FIRELANE_CHROME_PATH",
                       "FIRELANE_LIVE_HTTP_PLAYWRIGHT_MODULE", "FIRELANE_LIVE_HTTP_BROWSER_EXECUTABLE"}
            environment = {key: value for key, value in os.environ.items() if key.upper() in allowed}
            environment.update(FIRELANE_LIVE_HTTP_URL=report["url"], FIRELANE_LIVE_HTTP_OUTPUT_DIR=str(output))
            run = subprocess.run(["node", str(HERE / "live_http_browser.cjs")], cwd=ROOT, env=environment,
                                 capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=1200)
            (output / "browser-process.txt").write_text(run.stdout + run.stderr, encoding="utf-8")
            report["browser_exit_code"] = run.returncode
            records = save_database_evidence(pg_database, output, storage_root)
            report["counts"] = {key: len(value) for key, value in records.items()}
            report["job_status_counts"] = {status: sum(row["status"] == status for row in records["jobs"])
                                           for status in ("queued", "running", "succeeded", "failed", "cancelled")}
            result_folder = output / "analysis-jobs"
            result_folder.mkdir()
            for job in records["jobs"]:
                response = http.get(f"/api/v1/analysis-jobs/{job['id']}", headers=HEADERS)
                write_json(result_folder / f"{job['id']}.json", {"http_status": response.status_code, "body": response.json()})
            assert all(row["file_sha256_matches"] for row in records["photos"]), "DB 사진 지문과 원본 PNG 불일치"
            report["checks"].append("모든 등록 PNG가 보존돼 있고 DB SHA-256과 일치")
            browser_path = output / "browser-results.json"
            assert browser_path.is_file(), "브라우저 결과 파일이 없습니다."
            browser = json.loads(browser_path.read_text(encoding="utf-8"))
            report["browser_status"] = browser.get("status")
            report["acceptance_passed"] = browser.get("acceptance_passed")
            result_by_id = {row["id"]: row for row in records["results"]}
            job_by_id = {row["id"]: row for row in records["jobs"]}
            exported_count = 0
            for export_file in sorted(output.glob("round-*-export.json")):
                exported = json.loads(export_file.read_text(encoding="utf-8"))
                for item in exported["items"]:
                    if item["analysis_status"] not in {"succeeded", "reused"}:
                        continue
                    job = job_by_id[item["job_id"]]
                    result = result_by_id[item["analysis_result_id"]]
                    assert job["photo_id"] == item["photo_id"] == item["analysis_photo_id"]
                    assert result["photo_id"] == item["photo_id"] and result["analysis_job_id"] == job["id"]
                    assert result["publication_reason_code"] == item["publication_reason_code"]
                    exported_count += 1
            report["exported_successes_matched_to_database"] = exported_count
            assert run.returncode == 0 and browser.get("status") == "completed", "브라우저 실측 실패: 원자료를 확인하세요."
            assert records["photos"] and records["jobs"], "실제 사진·분석 접수 기록이 없습니다."
            assert all(job["status"] in {"succeeded", "failed", "cancelled"} for job in records["jobs"]), "분석 미완료 작업이 남았습니다."
            # 결과마다 재사용 사유는 DB가 정한 원값이다. 실패/미산출을 성공으로 바꾸지 않는다.
            report["publication_reasons"] = {reason: sum(row["publication_reason_code"] == reason for row in records["results"])
                                             for reason in (None, "same_frame", "frame_unchanged")}
            assert report["source_sha256"] == {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in SOURCES}
            report["status"] = "completed"
    except BaseException as error:
        report["status"] = "failed"
        report["error_type"] = type(error).__name__
        try:
            save_database_evidence(pg_database, output, storage_root)
        except Exception as evidence_error:
            report["evidence_error_type"] = type(evidence_error).__name__
        raise
    finally:
        server.should_exit = True
        if thread.ident is not None:
            thread.join(timeout=90)
        listener.close()
        report["server_stopped"] = not thread.is_alive()
        # 이 pytest 프로세스에서 생성한 모델 작업자를 종료한다. 원본 PNG와 결과는 보존한다.
        with analysis_runtime._SEGMENTATION_LOCK:
            services = list(analysis_runtime._SEGMENTATION_SERVICES.values())
            analysis_runtime._SEGMENTATION_SERVICES.clear()
        report["model_workers_closed"] = 0
        for worker in services:
            try:
                worker.close()
                report["model_workers_closed"] += 1
            except Exception as error:
                report.setdefault("model_worker_cleanup_errors", []).append(type(error).__name__)
                report["status"] = "failed"
        if thread.is_alive():
            report["status"] = "failed"
        write_json(output / "results.json", report)
        assert not thread.is_alive(), "시험 HTTP 서버 종료를 확인하지 못했습니다."
        assert not report.get("model_worker_cleanup_errors"), "모델 작업자 종료를 확인하지 못했습니다."
