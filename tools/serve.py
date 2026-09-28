#!/usr/bin/env python3
"""
tools/serve.py — web/ 개발 서버. 캐시를 끈다.

════════════════════════════════════════════════════════════════
★ `python -m http.server` 를 쓰지 마라.

  그것은 Cache-Control 을 보내지 않고 Last-Modified 만 보낸다. 브라우저는
  헤더가 없으면 휴리스틱으로 캐시하는데, ES 모듈에 대해서는 특히 세게 잡는다.
  2026-08-22 에 툴팁을 고치고 몇 번을 새로고침해도 옛 화면이 떴다.
  시크릿 창을 열어야 바뀌는 상태였다.

  개발 중에는 성가신 정도지만, 같은 일이 배포에서 일어나면 관제사가
  옛 segments.geojson 을 보게 된다 — **판정 색이 틀린 지도**다.
  배포 쪽은 publish_web.py 의 내용 해시 스탬프가 막고, 개발 쪽은 이 서버가 막는다.

사용:
    uv run python tools/serve.py           # 8000
    uv run python tools/serve.py 8080
    uv run python tools/serve.py --scene3d        # 3D 편집 골격. 127.0.0.1:8000
    uv run python tools/serve.py --scene3d 8080

★ `--scene3d` 는 앱이 계약 정본(장면 계약·배치 정책 초안)을
  읽어야 해서 저장소 루트를 기준으로 연다. 루트 전체(.env·data 등)를 내주지
  않도록 `scene3d/` 와 CONTRACT_FILES 에 적은 계약 파일 밖은 404 로 막고, 이 PC
  (127.0.0.1)에서만 받는다. 다른 계약 파일이 생겨도 자동으로 열지 않는다.
  Host 헤더가 이 PC 이름·서버 포트가 아니면 421 로 거부하고 디렉터리 목록을
  끈다. 기본 보안 헤더를 붙이고 MIME 을 고정한다. CSP 는 Three.js CDN·importmap
  방식이 합의 전이라 아직 두지 않는다(DECISIONS §147). 기존 web/ 모드는
  바꾸지 않는다.
════════════════════════════════════════════════════════════════
"""
from __future__ import annotations

import sys
from functools import partial
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import ClassVar
from urllib.parse import urlsplit

REPO = Path(__file__).resolve().parents[1]
ROOT = REPO / "web"
SCENE3D = REPO / "scene3d"
CONTRACTS = REPO / "src" / "contracts"
# 앱(scene3d/app/main.js)이 읽는 계약 파일만 적는다. 계약 폴더에 파일이 생겨도 자동으로
# 열지 않는다. 두 목록이 같은지는 tests/test_serve.py 가 대조한다.
CONTRACT_FILES = (
    CONTRACTS / "scene_package_draft.json",
    CONTRACTS / "placement_policy_draft.json",
)

# 로컬 개발 서버에 맞는 기본 보안 헤더.
SCENE3D_HEADERS = (
    ("X-Content-Type-Options", "nosniff"),
    ("X-Frame-Options", "DENY"),
    ("Referrer-Policy", "no-referrer"),
    ("Cross-Origin-Resource-Policy", "same-origin"),
)
# ES 모듈 스크립트는 nosniff 와 관계없이 JavaScript MIME 이 아니면 브라우저가 막는다.
# Python mimetypes 는 Windows 레지스트리 매핑(.js → text/plain 등)을 따를 수 있어
# 기계에 따라 앱이 뜨지 않으므로 유형을 고정한다. nosniff 는 script·style 응답을
# 엄격하게 만든다. JSON·glTF 는 fetch 로 읽어 nosniff 대상이 아니며 일관성을 위해 함께 고정한다.
SCENE3D_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".glb": "model/gltf-binary",
    ".gltf": "model/gltf+json",
}
# Host 헤더로 받을 이름. 127.0.0.1 에만 바인딩해도 DNS 리바인딩을 쓰면 외부 페이지가
# 같은 출처처럼 요청할 수 있으므로 이름과 포트를 함께 본다.
LOCAL_HOSTS = ("127.0.0.1", "localhost")
# 요청 메서드 원문도 사용자 입력이다. 알려진 이름만 진단에 남긴다.
SCENE3D_LOG_METHODS = frozenset({"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "CONNECT"})


def _scene3d_log_event(event: str, *, command=None, code=None, reason: str | None = None):
    """3D 처리기·서버 오류의 공통 출력점. 요청·예외 원문이나 주소는 받지 않는다."""
    method = command if isinstance(command, str) and command in SCENE3D_LOG_METHODS else "UNKNOWN"
    status = code if isinstance(code, int) and 100 <= code <= 599 else "UNKNOWN"
    if event == "scene3d_http_response" and isinstance(status, int) and 200 <= status < 300:
        return  # 기존처럼 정상 파일 응답은 조용히 둔다.
    if reason is None:
        try:
            reason = HTTPStatus(status).name
        except ValueError:
            reason = "UNKNOWN_STATUS"
    try:
        sys.stderr.write(f"event={event} method={method} status={status} reason={reason}\n")
    except Exception:
        # 닫힌 콘솔·인코딩·로그 장치 오류가 응답이나 연결 정리를 중단시키지 않는다.
        pass


class NoCacheHandler(SimpleHTTPRequestHandler):
    """모든 응답에 no-store. 조건부 요청도 막는다."""

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def send_header(self, keyword, value):
        # ★ Last-Modified 를 보내면 브라우저가 304 로 되돌아온다.
        #   no-store 를 붙였어도 조건부 요청 자체를 없애는 편이 확실하다.
        if keyword == "Last-Modified":
            return
        super().send_header(keyword, value)

    def log_message(self, fmt, *args):
        # 304 는 이제 안 나오는 게 정상이다. 200 만 조용히 남긴다.
        code = args[1] if len(args) > 1 else ""
        if str(code).startswith("2"):
            return
        super().log_message(fmt, *args)


def _inside(target: Path) -> bool:
    """실제 파일 시스템 경로(링크를 푼 뒤)가 제공 범위 안인가."""
    if target == SCENE3D or SCENE3D in target.parents:
        return True
    return target in CONTRACT_FILES


class Scene3DHandler(NoCacheHandler):
    """3D 편집 골격용. `scene3d/` 와 CONTRACT_FILES 의 계약 초안만 내준다."""

    extensions_map: ClassVar[dict[str, str]] = {**NoCacheHandler.extensions_map, **SCENE3D_TYPES}
    # 디렉터리 요청 때 표준 처리기가 여는 index 파일. Python 3.12 부터 표준 처리기의
    # 속성이지만 3.11(pyproject·CI·Docker 기준)에는 없고 send_head 안에 같은 두 이름이
    # 고정돼 있다. 두 버전에서 allowed() 가 표준 처리기와 같은 파일을 보도록 직접 둔다.
    index_pages = ("index.html", "index.htm")

    def _log_event(self, event: str, *, code=None, reason: str | None = None):
        _scene3d_log_event(event, command=getattr(self, "command", None), code=code, reason=reason)

    def log_request(self, code="-", size="-"):
        # BaseHTTPRequestHandler의 requestline·크기·주소를 조합하지 않는다.
        self._log_event("scene3d_http_response", code=code)

    def log_error(self, fmt, *args):
        # 표준 send_error는 바로 이어 send_response→log_request를 호출한다.
        # 이 경로는 응답 로그 한 건으로 남기고 원문 message를 중복 출력하지 않는다.
        if fmt == "code %d, message %s" and len(args) == 2 and isinstance(args[0], int):
            return
        reason = "REQUEST_TIMEOUT" if fmt == "Request timed out: %r" else "SERVER_ERROR"
        self._log_event("scene3d_http_diagnostic", reason=reason)

    def log_message(self, fmt, *args):
        # 표준 처리기의 다른 자유 형식 진단도 URL·Host·예외 본문 대신 고정 사건만 남긴다.
        self._log_event("scene3d_http_diagnostic", reason="SERVER_MESSAGE")

    def end_headers(self):
        for keyword, value in SCENE3D_HEADERS:
            self.send_header(keyword, value)
        super().end_headers()

    def allowed(self, path: str) -> bool:
        # ★ 경로가 너무 길거나 NUL 이 있으면 resolve 가 ValueError·OSError 를 낸다.
        #   막지 못한 것을 내주지 않도록 거부로 처리한다.
        try:
            target = Path(self.translate_path(path)).resolve()
            if not _inside(target):
                return False
            # 디렉터리 요청이면 표준 처리기가 판정 뒤에 index 파일을 골라 연다.
            # 그 파일도 링크를 푼 경로로 다시 본다.
            if target.is_dir():
                for name in self.index_pages:
                    index = target / name
                    if index.is_file():
                        return _inside(index.resolve())
            return True
        except (OSError, ValueError):
            return False

    def host_ok(self) -> bool:
        """Host 헤더가 이 PC 이름과 이 서버 포트인가."""
        host = self.headers.get("Host")
        if not host:
            return False
        try:
            parts = urlsplit(f"//{host}")
            return parts.hostname in LOCAL_HOSTS and parts.port == self.server.server_address[1]
        except ValueError:
            return False

    def list_directory(self, path):
        # 앱은 장면 목록을 index.html 에 적어 두므로 디렉터리 목록이 필요 없다.
        self.send_error(404, "Directory listing is disabled")
        return None

    def send_head(self):
        if not self.host_ok():
            # 상태 줄은 latin-1 로 나간다. 한글을 넣지 않는다.
            self.send_error(421, "Misdirected Request")
            return None
        try:
            path = urlsplit(self.path).path
        except ValueError:
            # 잘못된 absolute-form의 IPv6 주소 등은 예외 본문에 요청 값이 포함될 수 있다.
            # 요청을 읽은 단계에서 고정 문구로 거부하며 원문 예외는 로그나 응답에 넣지 않는다.
            self.send_error(400, "Invalid request target")
            return None
        if path == "/":
            self.send_response(302)
            self.send_header("Location", "/scene3d/")
            self.end_headers()
            return None
        if not self.allowed(self.path):
            # 상태 줄은 latin-1 로 나간다. 한글을 넣지 않는다.
            self.send_error(404, "Not served by the scene3d dev server")
            return None
        return super().send_head()


class Scene3DHTTPServer(ThreadingHTTPServer):
    """3D 요청 처리·연결 정리의 최종 오류 경계. 기본 서버의 원문 traceback을 쓰지 않는다."""

    def handle_error(self, request, client_address):
        # 여기서는 처리기 생성 실패·응답 일부 전송 여부를 알 수 없다. 새 500 응답을 덧붙이지
        # 않고 고정 사건만 남긴다. ThreadingHTTPServer가 이어서 연결을 정리한다.
        _scene3d_log_event("scene3d_http_diagnostic", reason="REQUEST_HANDLER_FAILED")

    def shutdown_request(self, request):
        try:
            super().shutdown_request(request)
        except Exception:
            # 표준 worker의 finally에서 난 정리 오류는 handle_error를 거치지 않는다.
            _scene3d_log_event("scene3d_http_diagnostic", reason="REQUEST_CLEANUP_FAILED")
            try:
                request.close()
            except Exception:
                _scene3d_log_event("scene3d_http_diagnostic", reason="REQUEST_CLOSE_FAILED")


def build(args: list[str]):
    """명령행 인자 → (주소, 처리기, 안내문)."""
    scene3d = "--scene3d" in args
    rest = [a for a in args if a != "--scene3d"]
    port = int(rest[0]) if rest else 8000
    if scene3d:
        if not SCENE3D.exists():
            raise SystemExit(f"★ {SCENE3D} 가 없다")
        return (("127.0.0.1", port), partial(Scene3DHandler, directory=str(REPO)),
                f"scene3d/ → http://127.0.0.1:{port}/scene3d/?mode=fixture   (캐시 없음, 이 PC에서만)")
    if not ROOT.exists():
        raise SystemExit(f"★ {ROOT} 가 없다")
    return (("0.0.0.0", port), partial(NoCacheHandler, directory=str(ROOT)),
            f"web/ → http://localhost:{port}   (캐시 없음)")


def main():
    address, handler, banner = build(sys.argv[1:])
    print(banner)
    print("  Ctrl+C 로 종료")
    server_type = Scene3DHTTPServer if handler.func is Scene3DHandler else ThreadingHTTPServer
    try:
        with server_type(address, handler) as server:
            server.serve_forever()
    except KeyboardInterrupt:
        print("\n종료")


if __name__ == "__main__":
    main()
