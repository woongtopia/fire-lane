"""공통 API 실행. 로컬 PC와 Compose의 연결 설정은 README를 따른다.

시작 전 확인(#256):
    - 설정 오류는 단계 이름(token_file·storage_config 등)과 해결 안내만 보여 준다. 예외
      원문·비밀번호·토큰·AWS 값은 출력하지 않는다. DB 비밀번호 파일은 연결할 때 읽으므로
      없어도 시작하며 health의 db=unavailable과 dependency_check 로그로 드러난다.
    - 같은 포트에 이미 응답하는 서버가 있으면 시작하지 않는다. Windows에서는 와일드카드로 연
      다른 서버 위에 특정 주소 서버가 겹쳐 바인딩될 수 있고, 개발 서버의 SO_REUSEADDR는 같은
      주소의 두 번째 서버까지 허용해 요청이 옛 서버로 갔다(#217 R11). 그래서 127.0.0.1 연결로
      기존 서버를 먼저 찾고, Windows에서는 배타적으로 바인딩한 소켓을 uvicorn에 넘긴다.
      기존 프로그램은 종료하지 않고 확인 방법만 안내한다.
"""
from __future__ import annotations

import argparse
import http.client
import json
import logging
import os
import socket
import sys
import urllib.error
import urllib.request
from functools import partial
from pathlib import Path

from botocore.exceptions import BotoCoreError

from contracts.api_v1 import API_PREFIX, REQUEST_ID_HEADER
from firelane_api.analysis_runtime import (
    analyze_photo,
    analyze_photos,
    compare_frames,
    resolve_tools_dir,
)
from firelane_api.app import create_app
from firelane_api.auth import FileTokenRegistry
from firelane_api.features.photos import (
    DEVELOPMENT_CAMERA_CATALOG,
    REAL_CAMERA_SITES_NAME,
    load_camera_ids,
    load_real_camera_ids,
)
from firelane_api.health import HealthService, postgres_probe
from firelane_api.idempotency import PostgresIdempotencyExecutor
from firelane_api.model_health import ModelReadinessProbe
from firelane_api.navigation_db import (
    PostgresNavigationRepository,
    PostgresNavigationSource,
    RouteRecovery,
)
from firelane_api.navigation_service import NavigationService
from firelane_api.photo_analysis_service import PhotoAnalysisService
from firelane_api.reads import PostgresReadExecutor
from firelane_api.storage import StorageUnavailable
from firelane_api.storage_config import load_object_storage

# 시작 단계별 해결 안내. 예외 원문 대신 이 문장만 보여 준다.
STAGE_HINTS = {
    "storage_path": "S3 설정 경로(--storage-config 또는 FIRELANE_STORAGE_CONFIG)가 비어 있습니다.",
    "model_settings": "선택형 AI 검사에는 검사 스크립트·FIRE_LANE_SEGMENT_PYTHON·"
                      "FIRE_LANE_SEGFORMER_MODEL 경로가 모두 필요합니다.",
    "token_file": "토큰 설정 파일(--token-file)이 없거나 형식이 틀립니다. "
                  "`python tools/api_tokens.py list --token-file <파일>`로 확인하세요.",
    "storage_config": "S3 설정 JSON의 값과 AWS 로그인·임시 인증·대상 계정을 확인하세요"
                      "(README의 로컬 API의 S3 연결 준비). 로컬 폴더 설정이면 root가 이미 있는 "
                      "절대 경로 폴더이고 표시 파일 .firelane-local-objects가 있는지 확인하세요"
                      "(README의 로컬 시연용 사진 저장).",
    "photo_camera_catalog": "CCTV 대장(--photo-camera-catalog 또는 FIRELANE_PHOTO_CAMERA_CATALOG)의 "
                            "파일 경로와 안정 ID 목록을 확인하세요. 팀 추가 지점(--real-camera-sites 또는 "
                            "FIRELANE_REAL_CAMERA_SITES, 생략하면 웹 루트의 real-cctv-sites.geojson)은 "
                            "파일 존재·형식과 대장 ID 중복도 확인하세요.",
    "app": "공통 앱 구성이 잘못됐습니다. 최근 추가한 기능 라우터가 api_router() 규칙을 따르는지 확인하세요.",
}

# 기존 서버 확인 결과별 안내
LISTENER_HINTS = {
    "firelane_api": "FireLane 공통 API가 이미 이 포트에서 응답합니다(Docker 컨테이너 또는 다른 터미널).",
    "other_http_server": "다른 HTTP 서버가 응답합니다. 구버전 FireLane 개발 서버나 다른 프로그램일 수 있습니다.",
    "unknown_listener": "HTTP 응답이 없는 프로그램이 이 포트를 쓰고 있습니다.",
    "bind_refused": "운영체제가 이 포트의 바인딩을 거절했습니다(다른 프로그램 사용 또는 권한).",
}


class PortInUseError(Exception):
    def __init__(self, port: int, listener: str) -> None:
        super().__init__(listener)
        self.port = port
        self.listener = listener


def local_connection_factory(
    *, host: str = "127.0.0.1", port: int = 15432, password_path: Path | None = None,
):
    """기존 #244의 API 계정만 사용한다. 비밀번호와 연결 문자열은 출력하지 않는다."""
    import psycopg

    from firelane.db_config import (
        API_ROLE,
        local_db_connect_args,
        password_file,
        read_password_file,
    )

    root = Path(__file__).resolve().parents[2]
    path = password_path if password_path is not None else password_file(root, API_ROLE)

    def connect():
        password = read_password_file(path)
        options = local_db_connect_args(user=API_ROLE, password=password)
        options.update(host=host, port=port)
        return psycopg.connect(**options)

    return connect


def existing_listener(port: int, *, timeout: float = 1.0) -> str | None:
    """127.0.0.1:port에 응답하는 서버가 있으면 종류를, 없으면 None을 돌려준다.

    인증 없는 health 요청 하나만 보낸다. 공통 API는 401 authentication_required와
    서버 발급 요청 번호(req-...)로 답하므로 다른 서버와 구별된다. 프록시를 거치지 않는다.
    """
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            pass
    except OSError:
        return None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        try:
            with opener.open(f"http://127.0.0.1:{port}{API_PREFIX}/health", timeout=2) as response:
                status, headers, body = response.status, response.headers, response.read(4096)
        except urllib.error.HTTPError as error:
            status, headers, body = error.code, error.headers, error.read(4096)
    # HTTP가 아닌 서비스(SSH·TLS 등)의 응답은 BadStatusLine 같은 HTTPException으로 온다.
    except (OSError, ValueError, http.client.HTTPException):
        return "unknown_listener"
    if status == 401 and str(headers.get(REQUEST_ID_HEADER, "")).startswith("req-"):
        try:
            code = json.loads(body)["error"]["code"]
        except (ValueError, KeyError, TypeError):
            code = None
        if code == "authentication_required":
            return "firelane_api"
    return "other_http_server"


def bind_listener(host: str, port: int) -> socket.socket:
    """기존 서버가 없을 때만 바인딩한다. Windows는 이후의 중복 바인딩도 막는다."""
    listener = existing_listener(port)
    if listener is not None:
        raise PortInUseError(port, listener)
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if os.name == "nt":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:
            # POSIX의 SO_REUSEADDR는 대기 중인 옛 연결만 허용하고 두 번째 서버는 막는다.
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((host, port))
        sock.listen(2048)
    except OSError:
        sock.close()
        raise PortInUseError(port, "bind_refused") from None
    return sock


def serve(app, host: str, port: int) -> None:
    """확인한 소켓으로 uvicorn을 실행한다. 기본 access log는 원본 URL/query를 남겨 끈다."""
    import uvicorn

    sock = bind_listener(host, port)
    # 포트를 확보한 뒤에만 멈춘 경로 계산을 되살린다. 같은 포트의 다른 서버와 겹치지 않는다.
    # start()는 회수를 마친 뒤 돌아오므로 그 전에는 요청을 처리하지 않는다.
    recovery = getattr(getattr(app, "state", None), "route_recovery", None)
    if recovery is not None:
        recovery.start()
    config = uvicorn.Config(app, host=host, port=port, access_log=False)
    uvicorn.Server(config).run(sockets=[sock])


def _startup_failure(parser: argparse.ArgumentParser, stage: str, detail: str | None = None) -> None:
    print(f"event=api_start outcome=failed stage={stage}", file=sys.stderr)
    extra = f" 원인: {detail}" if detail else ""
    parser.exit(2, f"API 설정을 확인해 주세요({stage}). {STAGE_HINTS[stage]}{extra}\n")


def _port_failure(parser: argparse.ArgumentParser, exc: PortInUseError) -> None:
    print(f"event=api_start outcome=failed stage=port reason=port_in_use port={exc.port} "
          f"listener={exc.listener}", file=sys.stderr)
    parser.exit(2, (
        f"포트 {exc.port}을(를) 이미 사용 중이라 API를 시작하지 않았습니다. 기존 프로그램은 종료하지 않았습니다.\n"
        f"확인 결과: {LISTENER_HINTS[exc.listener]}\n"
        f"- 실행 중인 서버를 그대로 쓰거나, 새로 띄우려면 --port로 빈 포트를 지정하세요.\n"
        f"- Windows 확인: Get-NetTCPConnection -LocalPort {exc.port} -State Listen | "
        f"Select-Object LocalAddress,OwningProcess  → Get-Process -Id <OwningProcess>\n"
        f"- Linux 확인: ss -ltnp 'sport = :{exc.port}'   Docker 확인: docker ps --filter publish={exc.port}\n"
    ))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="FireLane 공통 API (기본: 로컬 PC 전용)")
    parser.add_argument("--token-file", type=Path, help="운영자가 준비한 토큰 해시 설정(비공개 모드 필수)")
    parser.add_argument(
        "--storage-config", type=Path,
        default=os.environ.get("FIRELANE_STORAGE_CONFIG") or None,
        help="S3 연결 JSON. FIRELANE_STORAGE_CONFIG보다 우선; 둘 다 없으면 API/DB만 실행",
    )
    parser.add_argument(
        "--model-health-check",
        default=os.environ.get("FIRELANE_MODEL_HEALTH_CHECK") or None,
        help="선택형 모델 준비 검사 스크립트. AI Python·모델 환경변수와 함께 사용",
    )
    parser.add_argument(
        "--host", choices=("127.0.0.1", "0.0.0.0"), default="127.0.0.1",
        help="Compose 안에서는 0.0.0.0. PC의 공개 포트는 Compose에서 loopback으로 제한",
    )
    parser.add_argument("--port", type=int, default=8001)
    parser.add_argument("--web-root", type=Path,
                        help="선택형 GIS 정적 파일 폴더. API와 같은 주소로 로컬 통합 실행")
    parser.add_argument("--photo-max-pixels", type=int, default=20_000_000,
                        help="사진 입력 픽셀 상한(로컬 기본 2천만 픽셀)")
    parser.add_argument("--photo-camera-catalog", type=Path,
                        default=os.environ.get("FIRELANE_PHOTO_CAMERA_CATALOG") or None,
                        help="등록 가능한 CCTV 대장 GeoJSON. 생략하면 web-root/data/cctv.geojson 또는 개발 저장소 대장")
    parser.add_argument("--real-camera-sites", type=Path,
                        default=os.environ.get("FIRELANE_REAL_CAMERA_SITES") or None,
                        help="real·simulation에서 받는 팀 추가 CCTV 지점 GeoJSON(web/real-cctv-sites.geojson). "
                             "지정하면 파일이 있어야 한다. 생략하면 web-root의 같은 파일, 둘 다 없으면 빈 목록")
    parser.add_argument("--db-host", default="127.0.0.1", help="Compose에서는 db")
    parser.add_argument("--db-port", type=int, default=15432, help="Compose에서는 5432")
    parser.add_argument(
        "--db-password-file", type=Path,
        help="API 계정 비밀번호 파일. 기본: 저장소 .secrets/postgres_api_password.txt",
    )
    parser.add_argument(
        "--idempotency-wait-ms", required=True, type=int,
        help="요청 기록 확보 SQL의 대기 상한(ms). 운영자가 정한 양의 정수",
    )
    args = parser.parse_args(argv)
    public_setting = os.environ.get("FIRE_LANE_API_PUBLIC_DEMO", "false")
    if public_setting not in {"true", "false"}:
        parser.error("FIRE_LANE_API_PUBLIC_DEMO must be true or false")
    public_demo = public_setting == "true"
    if args.token_file is None and not public_demo:
        parser.error("--token-file is required unless FIRE_LANE_API_PUBLIC_DEMO=true")
    if not 1 <= args.port <= 65535:
        parser.error("port must be between 1 and 65535")
    if not 1 <= args.photo_max_pixels <= 100_000_000:
        parser.error("photo-max-pixels must be between 1 and 100000000")
    if not 1 <= args.db_port <= 65535:
        parser.error("db-port must be between 1 and 65535")
    if not args.db_host.strip():
        parser.error("db-host must not be empty")
    if args.web_root is not None and not (args.web_root / "index.html").is_file():
        parser.error("web-root must contain index.html")
    stage = "storage_path"
    try:
        if args.storage_config is not None and not str(args.storage_config).strip():
            raise ValueError("S3 configuration path must not be blank")
        stage = "model_settings"
        probes = {}
        tools_dir = resolve_tools_dir(args.model_health_check)
        if args.model_health_check is not None:
            python_path = os.environ.get("FIRE_LANE_SEGMENT_PYTHON", "")
            model_dir = os.environ.get("FIRE_LANE_SEGFORMER_MODEL", "")
            if not all(value.strip() for value in
                       (str(args.model_health_check), python_path, model_dir)):
                raise ValueError("model check requires Python, script and model paths")
            probes["model"] = ModelReadinessProbe([
                python_path, "-B", str(args.model_health_check), "--model-dir", model_dir,
            ])
        stage = "token_file"
        registry = FileTokenRegistry(args.token_file) if args.token_file is not None else None
        factory = local_connection_factory(
            host=args.db_host, port=args.db_port, password_path=args.db_password_file,
        )
        stage = "storage_config"
        storage = load_object_storage(args.storage_config, factory) if args.storage_config else None
        stage = "photo_camera_catalog"
        camera_catalog = args.photo_camera_catalog
        if camera_catalog is None and args.web_root is not None:
            camera_catalog = args.web_root / "data/cctv.geojson"
        camera_ids = load_camera_ids(camera_catalog) if camera_catalog is not None else None
        # 팀 추가 지점은 화면이 읽는 web/real-cctv-sites.geojson과 같은 파일을 쓴다. 웹 루트가 없는
        # 컨테이너는 이미지에 복사한 파일을 직접 지정하며, 지정한 파일이 없으면 설정 오류로 멈춘다.
        # 둘 다 없고 대장만 지정했으면 빈 목록이다(개발 저장소 파일로 대체하지 않는다).
        real_sites = args.real_camera_sites
        if real_sites is not None and not real_sites.is_file():
            raise FileNotFoundError("real CCTV sites file is missing")
        if real_sites is None and args.web_root is not None:
            real_sites = args.web_root / REAL_CAMERA_SITES_NAME
        real_camera_ids = None
        if real_sites is not None:
            real_camera_ids = load_real_camera_ids(real_sites)
            catalog_ids = camera_ids
            if catalog_ids is None and real_camera_ids and DEVELOPMENT_CAMERA_CATALOG.is_file():
                # 대장을 지정하지 않으면 요청 검사가 개발 저장소 대장을 읽으므로 시작 때도 그 대장과 겹침을 본다.
                # 그 대장이 없는 설치본은 요청 때 dependency_unavailable로 거절되어 겹칠 목록이 없다.
                catalog_ids = load_camera_ids(DEVELOPMENT_CAMERA_CATALOG)
            if catalog_ids is not None and real_camera_ids & catalog_ids:
                raise ValueError("real CCTV sites must not repeat catalog IDs")
        elif camera_ids is not None:
            real_camera_ids = frozenset()
        stage = "app"
        probes["db"] = postgres_probe(factory)
        navigation = recovery = photo_analysis = None
        if storage is not None:
            probes["storage"] = storage.store.check_bucket
            # 경로 조회는 고정한 도로 상태를 근거 파일로 남기므로 파일 저장소가 있을 때만 연결한다.
            routes = PostgresNavigationRepository(factory, storage)
            navigation = NavigationService(PostgresNavigationSource(factory), routes)
            recovery = RouteRecovery(navigation, routes)
            # 09 §3.3 분석 작업(#328). 모델 폴더가 없으면 접수는 받되 실행은 준비 안 됨으로 남는다.
            photo_analysis = PhotoAnalysisService(
                factory, storage,
                analyzer=partial(analyze_photo, tools_dir=tools_dir),
                # 묶음 분석(#418): 측정이 필요한 사진 여러 장을 같은 tools_dir로 한 번에 분석한다.
                batch_analyzer=partial(analyze_photos, tools_dir=tools_dir),
                comparer=partial(compare_frames, tools_dir=tools_dir),
                model_dir=Path(os.environ["FIRE_LANE_SEGFORMER_MODEL"])
                if os.environ.get("FIRE_LANE_SEGFORMER_MODEL") else None,
            )
        app = create_app(
            token_registry=registry,
            public_demo=public_demo,
            health_service=HealthService(probes),
            idempotency_executor=PostgresIdempotencyExecutor(
                factory, claim_timeout_ms=args.idempotency_wait_ms,
            ),
            read_executor=PostgresReadExecutor(factory),
            object_storage=storage,
            navigation_service=navigation,
            photo_analysis_service=photo_analysis,
            photo_max_pixels=args.photo_max_pixels,
            photo_camera_ids=camera_ids,
            real_camera_ids=real_camera_ids,
        )
        app.state.route_recovery = recovery
        if args.web_root is not None:
            # 배포 사진의 최초 원본 연결은 실제로 제공하는 웹 대장으로 검증한다.
            app.state.photo_source_catalog = args.web_root.resolve() / "demo-photo-sites.json"
            from starlette.staticfiles import StaticFiles
            app.mount("/", StaticFiles(directory=args.web_root.resolve(), html=True), name="gis")
    except ValueError as exc:
        # 앱 구성 오류는 코드의 고정 문장(라우터 규칙 등)이라 비밀값 없이 그대로 보여 준다.
        _startup_failure(parser, stage, str(exc) if stage == "app" else None)
    except (OSError, BotoCoreError, StorageUnavailable):
        _startup_failure(parser, stage)
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    try:
        serve(app, args.host, args.port)
    except PortInUseError as exc:
        _port_failure(parser, exc)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
