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
    uv run python tools/serve.py 8000 --host 127.0.0.1 --model-dir <모델 폴더>
    uv run python tools/serve.py --scene3d        # 3D 편집 골격. 127.0.0.1:8000
    uv run python tools/serve.py --scene3d 8080

기본 web 주소는 이 PC의 127.0.0.1이다. GIS 파일과 등록 사진 AI 분석 API를 같은
서버에서 제공한다. --host 0.0.0.0으로 파일을 공유할 때는 AI API를 허용하지 않는다.

★ `--scene3d` 는 앱이 계약 정본(장면 계약·배치 정책 초안)을
  읽어야 해서 저장소 루트를 기준으로 연다. 루트 전체(.env·data 등)를 내주지
  않도록 `scene3d/` 와 CONTRACT_FILES 에 적은 계약 파일 밖은 404 로 막고, 이 PC
  (127.0.0.1)에서만 받는다. 다른 계약 파일이 생겨도 자동으로 열지 않는다.
  Host 헤더가 이 PC 이름·서버 포트가 아니면 421 로 거부하고 디렉터리 목록을
  끈다. 기본 보안 헤더를 붙이고 MIME 을 고정한다. CSP 는 Three.js CDN·importmap
  방식이 합의 전이라 아직 두지 않는다(DECISIONS §173). 로컬 AI 분석은 web/
  모드에만 연결하고 3D 서버에는 분석 API나 서비스를 만들지 않는다.
════════════════════════════════════════════════════════════════
"""
from __future__ import annotations

import argparse
import errno
import hashlib
import http.client
import ipaddress
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
import uuid
from datetime import UTC, datetime, timedelta
from functools import partial
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import ClassVar
from urllib.parse import parse_qs, urlsplit

import segment_photo
from photo_api_proxy import (
    DEFAULT_TIMEOUT_SECONDS,
    PhotoApiProxy,
    PhotoApiProxyError,
    is_photo_api_target,
    validate_target,
)
from photo_api_proxy import (
    MAX_REQUEST_BYTES as MAX_PHOTO_API_REQUEST_BYTES,
)
from prepare_scene3d import prepare_scene3d
from road_width_service import RoadWidthService
from scene3d_capture import (
    CAPTURE_API,
    DEFAULT_WINDOWS_ROOT,
    MAX_OPEN_FOLDER_REQUEST_BYTES,
    MAX_REQUEST_BYTES,
    OPEN_FOLDER_API,
    CaptureError,
    CaptureStore,
)

# #347 재웅 몫: GIS가 넣고 3D 화면이 몇 초마다 보는 즉시 촬영 요청 목록. 촬영 저장(CAPTURE_API)과
# 같은 /api/scene3d/ 접두어를 쓰며 프로세스 메모리에만 둔다. DB·파일 저장과 3D가 닫혀 있을 때의
# 알림은 후속이다. GIS는 30초 안에 사진이 없으면 미수신으로 넘어간다(이슈 #347 본문).
CAPTURE_REQUEST_API = CAPTURE_API.rsplit("/", 1)[0] + "/capture-requests"
CAPTURE_REQUEST_TTL_SECONDS = 30
CAPTURE_REQUEST_STATUSES = ("pending", "done", "expired")
CAPTURE_REQUEST_FIELDS = ("camera_id", "road_segment_id", "requested_by", "client_run_id")
MAX_CAPTURE_REQUEST_BYTES = 4 * 1024
MAX_CAPTURE_REQUESTS = 500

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

# 실행 중인 서버의 코드 판을 구별하는 지문(#217 R11). 이 서버와 직접 import하는 로컬 모듈의
# 바이트로 만든다. 같은 포트에 옛 서버가 남아 있으면 새 실행이 이 값으로 차이를 알려 준다.
# 코드가 같아도 웹/3D 모드나 작업 폴더(worktree)가 다르면 다른 화면을 내주므로 둘도 함께
# 표시한다. 폴더는 사용자 이름이 든 경로 대신 지문만 보낸다.
DEV_SERVER_HEADER = "X-FireLane-Dev-Server"
_CODE_FILES = ("serve.py", "segment_photo.py", "road_width_service.py", "scene3d_capture.py", "photo_api_proxy.py")
CODE_FINGERPRINT = hashlib.sha256(b"".join(
    (Path(__file__).resolve().parent / name).read_bytes() for name in _CODE_FILES)).hexdigest()[:12]
FOLDER_FINGERPRINT = hashlib.sha256(os.path.normcase(str(REPO)).encode("utf-8")).hexdigest()[:12]


def dev_server_marker(mode: str) -> str:
    return f"serve.py; mode={mode}; folder={FOLDER_FINGERPRINT}; code={CODE_FINGERPRINT}"
# 바인딩 거절로 볼 오류 번호. Windows는 WSA 번호(10048·10013)를 errno로 돌려준다.
BIND_REFUSED_ERRNOS = frozenset(
    code for code in (errno.EADDRINUSE, errno.EACCES, getattr(errno, "WSAEADDRINUSE", None),
                      getattr(errno, "WSAEACCES", None)) if code is not None)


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


API_PATH = "/api/local-segmentation"
WIDTH_API_PATH = "/api/road-widths"
PHOTO_MODE_PATH = "/api/photo-mode"
MAX_RESULT_BYTES = 16 * 1024 * 1024
WORKER_TIMEOUT_SECONDS = 180
# Room for the {"results":[{"code":..,"payload":..}]} wrapper around each photo's result.
REPLY_ITEM_OVERHEAD_BYTES = 256
REJECT_DRAIN_MAX_BYTES = 64 * 1024
REJECT_DRAIN_TIMEOUT_SECONDS = 0.2


class LocalAnalysisError(ValueError):
    """Safe public failure without filenames, paths or model tracebacks."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def model_directory(explicit: Path | None = None) -> Path:
    configured = explicit or os.environ.get("FIRE_LANE_SEGFORMER_MODEL")
    if configured:
        return Path(configured).expanduser().resolve()
    local_data = Path(os.environ.get("LOCALAPPDATA", Path.home() / ".local" / "share"))
    return local_data / "FireLane" / "models" / "segformer-b2-cityscapes"


def worker_python() -> list[str]:
    configured = os.environ.get("FIRE_LANE_SEGMENT_PYTHON")
    if configured:
        # Exactly one executable, never parse user configuration as a shell command.
        return [configured]
    return ["py", "-3.12"] if os.name == "nt" else [sys.executable]


def _start_worker(command: list[str], *, new_session: bool = False, env: dict[str, str] | None = None) -> subprocess.Popen:
    try:
        return subprocess.Popen(
            command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            shell=False, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            start_new_session=new_session,
            env={**os.environ, **(env or {}), "PYTHONDONTWRITEBYTECODE": "1", "HF_HUB_OFFLINE": "1",
                 "TRANSFORMERS_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1"},
        )
    except OSError as exc:
        raise LocalAnalysisError(503, "AI 실행용 Python을 찾지 못했어요. 서버의 Python 설정을 확인해 주세요.") from exc


def run_worker(command: list[str], data: bytes = b"", *, timeout: float = WORKER_TIMEOUT_SECONDS,
               max_output: int = MAX_RESULT_BYTES, env: dict[str, str] | None = None) -> tuple[int, bytes]:
    """Bound the lifetime and stdout while never writing input to disk or logs."""
    process = _start_worker(command, env=env) if env is not None else _start_worker(command)
    output = bytearray()
    exceeded = threading.Event()

    def read_output():
        try:
            while True:
                chunk = process.stdout.read(min(65536, max_output + 1 - len(output)))
                if not chunk:
                    break
                output.extend(chunk)
                if len(output) > max_output:
                    exceeded.set()
                    process.kill()
                    break
        finally:
            process.stdout.close()

    def write_input():
        try:
            process.stdin.write(data)
        except (BrokenPipeError, OSError):
            pass
        finally:
            try:
                process.stdin.close()
            except OSError:
                pass

    reader = threading.Thread(target=read_output, daemon=True)
    writer = threading.Thread(target=write_input, daemon=True)
    reader.start()
    writer.start()
    try:
        returncode = process.wait(timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        process.kill()
        process.wait()
        raise LocalAnalysisError(504, "AI 분석 시간이 초과됐어요. 잠시 후 다시 실행해 주세요.") from exc
    finally:
        reader.join(timeout=5)
        writer.join(timeout=5)
    if exceeded.is_set():
        raise LocalAnalysisError(502, "AI 결과가 표시 가능한 크기를 넘었어요.")
    return returncode, bytes(output)


class ReusableSegmentationWorker:
    """One local child, one exchange at a time; a failed exchange is never retried."""

    def __init__(self, command: list[str]):
        self.command = command
        self.process = None
        self._exchange_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._closed = False
        self._io_thread = None
        self._cleanup_failed = False

    def _cleanup_error(self):
        self._closed = self._cleanup_failed = True
        return LocalAnalysisError(
            503, "분석 프로세스를 종료하지 못했어요. 서버를 종료하고 남은 Python 분석 프로세스를 확인해 주세요.",
        )

    def _stop_locked(self):
        if self._cleanup_failed:
            raise self._cleanup_error()
        process = self.process
        if process is None:
            return
        tree_failed = False
        if os.name == "posix":
            # Reusable workers own a separate session. The group can still hold
            # pipe-owning children after its launcher has already exited.
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass  # The whole worker group has already exited.
            except OSError as exc:
                raise self._cleanup_error() from exc
        if process.poll() is None:
            if os.name == "nt":
                # A Windows venv/py launcher can own the actual Python child.
                # End only this worker's tree before closing its pipes.
                try:
                    stopped = subprocess.run(
                        ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        timeout=5, check=False,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    )
                    tree_failed = stopped.returncode != 0 and process.poll() is None
                except (OSError, subprocess.TimeoutExpired):
                    tree_failed = True
            if process.poll() is None:
                try:
                    process.kill()
                except OSError as exc:
                    if process.poll() is None:
                        raise self._cleanup_error() from exc
        try:
            process.wait(timeout=5)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise self._cleanup_error() from exc
        # A launcher can exit while a child still holds the pipe. Never close a
        # buffered pipe from this thread while its reader/writer is still blocked.
        if self._io_thread is not None:
            self._io_thread.join(timeout=5)
            if self._io_thread.is_alive():
                raise self._cleanup_error()
        for pipe in (process.stdin, process.stdout):
            try:
                pipe.close()
            except OSError:
                pass
        self.process = None
        self._io_thread = None
        if tree_failed:
            raise self._cleanup_error()

    def discard(self):
        with self._state_lock:
            self._stop_locked()

    def close(self):
        # Do not wait for the request lock: close must interrupt a hung analysis.
        with self._state_lock:
            self._closed = True
            self._stop_locked()

    @property
    def closed(self) -> bool:
        with self._state_lock:
            return self._closed

    def request(self, data: bytes, *, timeout: float = WORKER_TIMEOUT_SECONDS,
                max_output: int = MAX_RESULT_BYTES) -> tuple[int, bytes]:
        return self.request_many([data], timeout=timeout, max_output=max_output)[0]

    def request_many(self, photos: list[bytes], *, timeout: float = WORKER_TIMEOUT_SECONDS,
                     max_output: int = MAX_RESULT_BYTES) -> list[tuple[int, bytes]]:
        """One exchange for up to MAX_BATCH_PHOTOS photos; (code, payload JSON) per photo (#418).

        max_output bounds each photo's result. A reply the worker cannot be trusted for
        (wrong count, broken frame, timeout) fails the whole exchange and discards the process.
        """
        if not 0 < len(photos) <= segment_photo.MAX_BATCH_PHOTOS:
            raise LocalAnalysisError(413, "한 번에 분석할 수 있는 사진 수를 넘었어요.")
        if any(not 0 < len(data) <= segment_photo.MAX_PHOTO_BYTES for data in photos):
            raise LocalAnalysisError(413, "40 MiB 이하의 사진 한 장을 선택해 주세요.")
        with self._exchange_lock:
            with self._state_lock:
                if self._closed:
                    raise LocalAnalysisError(503, "로컬 AI 서버가 종료됐어요. 서버를 다시 실행해 주세요.")
                if self.process is not None and self.process.poll() is not None:
                    self._stop_locked()
                if self.process is None:
                    self.process = _start_worker(self.command, new_session=os.name == "posix")
                process = self.process
            finished = threading.Event()
            reply = []

            def exchange():
                try:
                    segment_photo.write_batch(process.stdin, photos)
                    # Each payload is checked against max_output below; this bounds the whole frame.
                    frame_limit = (max_output + REPLY_ITEM_OVERHEAD_BYTES) * len(photos)
                    reply.append(segment_photo.read_frame(process.stdout, frame_limit))
                except (OSError, ValueError):
                    pass
                finally:
                    # If cleanup could not stop this I/O, release pipes when it
                    # eventually finishes; the failed service cannot respawn.
                    if self._closed:
                        for pipe in (process.stdin, process.stdout):
                            try:
                                pipe.close()
                            except OSError:
                                pass
                    finished.set()

            thread = threading.Thread(target=exchange, daemon=True)
            with self._state_lock:
                if self._closed:
                    raise LocalAnalysisError(503, "로컬 AI 서버가 종료됐어요. 서버를 다시 실행해 주세요.")
                self._io_thread = thread
                thread.start()
            try:
                if not finished.wait(timeout):
                    raise LocalAnalysisError(504, "AI 분석 시간이 초과됐어요. 잠시 후 다시 실행해 주세요.")
                if not reply or reply[0] is None:
                    raise ValueError("Missing worker response")
                envelope = json.loads(reply[0])
                items = envelope.get("results") if isinstance(envelope, dict) else None
                if not isinstance(items, list) or len(items) != len(photos):
                    raise ValueError("Invalid worker response")
                outputs = []
                for item in items:
                    if (not isinstance(item, dict) or type(item.get("code")) is not int
                            or item["code"] not in (0, 1, 2)
                            or not isinstance(item.get("payload"), dict)):
                        raise ValueError("Invalid worker response")
                    output = json.dumps(
                        item["payload"], ensure_ascii=True, separators=(",", ":"), allow_nan=False,
                    ).encode("utf-8")
                    if len(output) > max_output:
                        raise ValueError("Worker result exceeds the per-photo limit")
                    outputs.append((item["code"], output))
                if any(code == 1 for code, _output in outputs):
                    self.discard()
                return outputs
            except LocalAnalysisError:
                self.discard()
                raise
            except (ValueError, TypeError) as exc:
                self.discard()
                raise LocalAnalysisError(502, "AI 결과를 읽지 못했어요. 다시 실행해 주세요.") from exc
            finally:
                thread.join(timeout=5)


class LocalSegmentationService:
    def __init__(self, model_dir: Path | None = None):
        self.model_dir = model_directory(model_dir)
        self.worker = worker_python() + ["-B", str(Path(segment_photo.__file__).resolve())]
        self._analysis_worker = ReusableSegmentationWorker(
            self.worker + ["--stream-worker", "--model-dir", str(self.model_dir)],
        )
        self.busy = threading.Lock()
        self._ready_lock = threading.Lock()
        self._ready_key = None
        self._ready_at = 0.0

    def check_ready(self) -> tuple[bool, str]:
        with self._ready_lock:
            if self._analysis_worker.closed:
                return False, "로컬 AI 작업자가 종료됐거나 정리가 필요해요. 서버를 확인하고 다시 실행해 주세요."
            try:
                files = [self.model_dir / name for name in segment_photo.MODEL_FILES]
                key = tuple((path.stat().st_mtime_ns, path.stat().st_size) for path in files)
                if key == self._ready_key and time.monotonic() - self._ready_at < 30:
                    return True, "이 컴퓨터의 SegFormer로 분석할 준비가 됐어요."
                segment_photo.verify_model_files(self.model_dir)
            except (OSError, ValueError, TypeError, AttributeError):
                return False, "로컬 SegFormer 모델이 없거나 지정된 모델과 달라요. 서버의 모델 폴더를 확인해 주세요."
            try:
                code, output = run_worker(self.worker + ["--check-runtime"], timeout=15, max_output=4096)
                ready = code == 0 and json.loads(output).get("available") is True
            except (LocalAnalysisError, ValueError, AttributeError):
                ready = False
            if not ready:
                return False, "AI 실행 환경을 사용할 수 없어요. Python 3.12의 torch·transformers 설치를 확인해 주세요."
            self._ready_key, self._ready_at = key, time.monotonic()
            return True, "이 컴퓨터의 SegFormer로 분석할 준비가 됐어요."

    def analyze(self, data: bytes, *, timeout: float = WORKER_TIMEOUT_SECONDS) -> dict:
        reply = self.analyze_many([data], timeout=timeout)[0]
        if isinstance(reply, LocalAnalysisError):
            raise reply
        return reply

    def analyze_many(self, photos: list[bytes], *, timeout: float = WORKER_TIMEOUT_SECONDS) -> list:
        """Segment photos in exchanges of up to MAX_BATCH_PHOTOS (#418, DECISIONS §417).

        Returns one item per photo, in order: its preview dict, or the LocalAnalysisError of
        that photo alone. Only a failure of the whole service (not ready) raises. An empty or
        oversized photo fails alone and is not sent. When an exchange fails as a whole, its
        photos and every later photo get that same error. timeout is per photo: an exchange
        of N photos may take N × timeout, as N separate requests could before.
        """
        if not photos:
            return []
        ready, message = self.check_ready()
        if not ready:
            raise LocalAnalysisError(503, message)
        replies: list = [None] * len(photos)
        sendable = []
        for index, data in enumerate(photos):
            if 0 < len(data) <= segment_photo.MAX_PHOTO_BYTES:
                sendable.append(index)
            else:
                replies[index] = LocalAnalysisError(413, "40 MiB 이하의 사진 한 장을 선택해 주세요.")
        size = segment_photo.MAX_BATCH_PHOTOS
        for start in range(0, len(sendable), size):
            chunk = sendable[start:start + size]
            try:
                answers = self._exchange([photos[index] for index in chunk], timeout * len(chunk))
            except LocalAnalysisError as exc:
                for index in sendable[start:]:
                    replies[index] = exc
                break
            for index, answer in zip(chunk, answers, strict=True):
                replies[index] = answer
        return replies

    def _exchange(self, photos: list[bytes], timeout: float) -> list:
        replies = []
        for code, output in self._analysis_worker.request_many(photos, timeout=timeout):
            if code:
                replies.append(LocalAnalysisError(
                    422 if code == 2 else 500,
                    "사진 분석에 실패했어요. JPG·PNG·WebP 형식과 사진 크기, 로컬 모델을 확인해 주세요."))
                continue
            try:
                payload = json.loads(output)
            except ValueError as exc:
                self._analysis_worker.discard()
                raise LocalAnalysisError(502, "AI 결과를 읽지 못했어요. 다시 실행해 주세요.") from exc
            if not isinstance(payload, dict) or payload.get("schema") != segment_photo.SCHEMA:
                self._analysis_worker.discard()
                raise LocalAnalysisError(502, "AI 결과 형식이 올바르지 않아요.")
            replies.append(payload)
        return replies

    def close(self):
        self._analysis_worker.close()


def is_loopback(address: str) -> bool:
    try:
        return ipaddress.ip_address(address).is_loopback
    except ValueError:
        return False


class StaticNoCacheHandler(SimpleHTTPRequestHandler):
    """양쪽 모드의 정적 파일 캐시 처리만 공유한다. 분석 API는 포함하지 않는다."""

    dev_server_mode = "web"

    def send_head(self):
        # 예전 서버에서 저장한 조건부 요청도 새 로컬 파일로 응답한다.
        # Last-Modified 응답 헤더만 빼면 SimpleHTTPRequestHandler가 304를 낸다.
        for name in ("If-Modified-Since", "If-None-Match"):
            if name in self.headers:
                del self.headers[name]
        return super().send_head()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        self.send_header(DEV_SERVER_HEADER, dev_server_marker(self.dev_server_mode))
        super().end_headers()

    def send_header(self, keyword, value):
        if keyword == "Last-Modified":
            return
        super().send_header(keyword, value)

    def log_message(self, fmt, *args):
        code = args[1] if len(args) > 1 else ""
        if str(code).startswith("2"):
            return
        super().log_message(fmt, *args)


def _drain_rejected_post(handler):
    # Flush/half-close the response before discarding a bounded amount of late
    # request data. Closing with unread bytes can reset the JSON response on
    # Windows. This transport cleanup never passes rejected bytes to analysis.
    try:
        handler.connection.shutdown(socket.SHUT_WR)
        deadline = time.monotonic() + REJECT_DRAIN_TIMEOUT_SECONDS
        remaining = REJECT_DRAIN_MAX_BYTES
        while remaining > 0:
            timeout = deadline - time.monotonic()
            if timeout <= 0:
                break
            handler.connection.settimeout(timeout)
            chunk = handler.connection.recv(min(8192, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
    except OSError:
        pass


class NoCacheHandler(StaticNoCacheHandler):
    """No-store web files and an explicitly local-only, in-memory AI endpoint."""

    def log_message(self, fmt, *args):
        # API requests never log input names, bytes, metadata, paths or worker stderr.
        if self.path.startswith((API_PATH, WIDTH_API_PATH, PHOTO_MODE_PATH)) or is_photo_api_target(self.path):
            return
        super().log_message(fmt, *args)

    def finish(self):
        super().finish()
        if not getattr(self, "_drain_rejected_post", False):
            return
        _drain_rejected_post(self)

    def json_response(self, status: int, payload: dict):
        self._drain_rejected_post = self.command == "POST" and status >= 400
        data = json.dumps(payload, ensure_ascii=True, separators=(",", ":")).encode("utf-8")
        self.close_connection = True
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def check_local_request(self, *, require_origin: bool):
        if not is_loopback(self.server.server_address[0]) or not is_loopback(self.client_address[0]):
            raise LocalAnalysisError(403, "AI 분석은 127.0.0.1에 실행한 로컬 서버에서만 사용할 수 있어요.")
        hosts, origins = self.headers.get_all("Host", []), self.headers.get_all("Origin", [])
        if len(hosts) != 1 or len(origins) > 1:
            raise LocalAnalysisError(403, "로컬 서버 주소를 확인해 주세요.")
        host = hosts[0]
        try:
            parsed = urlsplit("http://" + host)
            valid = (parsed.hostname in {"localhost", "127.0.0.1", "::1"}
                     and parsed.port == self.server.server_port
                     and not (parsed.username or parsed.password or parsed.path or parsed.query or parsed.fragment))
        except ValueError:
            valid = False
        if not valid:
            raise LocalAnalysisError(403, "로컬 서버 주소를 확인해 주세요.")
        origin = origins[0] if origins else None
        if ((require_origin and origin is None)
                or (origin is not None and origin != "http://" + host)
                or self.headers.get("Sec-Fetch-Site", "same-origin") not in {"same-origin", "none"}):
            raise LocalAnalysisError(403, "이 로컬 GIS 화면에서 실행한 분석 요청만 허용합니다.")

    def photo_api_response(self, status: int, content_type: str, data: bytes):
        self._drain_rejected_post = self.command in {"POST", "PUT"} and status >= 400
        self.close_connection = True
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def proxy_photo_api(self):
        try:
            self.check_local_request(require_origin=self.command in {"POST", "PUT"})
            sites = self.headers.get_all("Sec-Fetch-Site", [])
            if len(sites) > 1 or (sites and sites[0] not in {"same-origin", "none"}):
                raise PhotoApiProxyError(403, "forbidden", "이 로컬 GIS 화면에서 요청해 주세요.")
            validate_target(self.command, self.path)
            proxy = getattr(self.server, "photo_api", None)
            if proxy is None:
                raise PhotoApiProxyError(503, "photo_api_not_configured", "서버의 사진 API 연결이 설정되지 않았습니다.")
            if self.headers.get_all("Transfer-Encoding", []):
                raise PhotoApiProxyError(400, "invalid_request", "분할 전송은 지원하지 않습니다.")
            lengths = self.headers.get_all("Content-Length", [])
            has_body = self.command in {"POST", "PUT"}
            if not lengths and not has_body:
                length = 0
            elif (len(lengths) != 1 or len(lengths[0]) > 10
                  or not lengths[0].isascii() or not lengths[0].isdigit()):
                raise PhotoApiProxyError(411, "length_required", "사진 API 요청 크기를 확인할 수 없습니다.")
            else:
                length = int(lengths[0])
            if length > MAX_PHOTO_API_REQUEST_BYTES:
                raise PhotoApiProxyError(413, "payload_too_large", "사진 API 요청은 21 MiB 이하여야 합니다.")
            if not has_body and length:
                raise PhotoApiProxyError(400, "invalid_request", "조회 요청에는 본문을 보낼 수 없습니다.")
            if has_body:
                types = self.headers.get_all("Content-Type", [])
                if (len(types) != 1 or types[0].split(";", 1)[0].strip().lower()
                        not in {"application/json", "multipart/form-data"}):
                    raise PhotoApiProxyError(415, "unsupported_media_type", "JSON 또는 사진 폼 요청이 필요합니다.")
            deadline = time.monotonic() + DEFAULT_TIMEOUT_SECONDS
            data = bytearray()
            while len(data) < length:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError()
                self.connection.settimeout(remaining)
                chunk = self.rfile.read1(min(65536, length - len(data)))
                if not chunk:
                    break
                data.extend(chunk)
            if len(data) != length:
                raise PhotoApiProxyError(400, "invalid_request", "사진 API 요청을 모두 읽지 못했습니다.")
            status, content_type, result = proxy.forward(self.command, self.path, self.headers, bytes(data))
            self.photo_api_response(status, content_type, result)
        except LocalAnalysisError:
            self.photo_api_error(PhotoApiProxyError(403, "forbidden", "이 PC의 로컬 GIS 주소에서 요청해 주세요."))
        except PhotoApiProxyError as error:
            self.photo_api_error(error)
        except TimeoutError:
            self.photo_api_error(PhotoApiProxyError(408, "request_timeout", "사진 API 요청 시간이 초과됐습니다."))
        except OSError:
            self.photo_api_error(PhotoApiProxyError(400, "invalid_request", "사진 API 요청을 읽지 못했습니다."))

    def photo_api_error(self, error: PhotoApiProxyError):
        data = json.dumps(error.payload(), ensure_ascii=True, separators=(",", ":")).encode("utf-8")
        self.photo_api_response(error.status, "application/json; charset=utf-8", data)

    def do_GET(self):
        if is_photo_api_target(self.path):
            self.proxy_photo_api()
            return
        evidence_prefix = WIDTH_API_PATH + "/evidence/"
        if (self.path not in {API_PATH + "/status", WIDTH_API_PATH, PHOTO_MODE_PATH}
                and not self.path.startswith(evidence_prefix)):
            super().do_GET()
            return
        try:
            self.check_local_request(require_origin=False)
            if self.path == PHOTO_MODE_PATH:
                mode = "shared" if getattr(self.server, "photo_api", None) is not None else "local"
                payload = {"mode": mode}
                if mode == "shared":
                    payload["dataset"] = self.server.photo_api.dataset
                self.json_response(200, payload)
                return
            if self.path.startswith(evidence_prefix):
                result = self.server.road_widths.evidence(self.path[len(evidence_prefix):])
                self.json_response(200 if result is not None else 404,
                                   result if result is not None else {"error": "등록된 사진이 아닙니다."})
                return
            if self.path == WIDTH_API_PATH:
                self.json_response(200, self.server.road_widths.snapshot())
                return
            ready, message = self.server.segmentation.check_ready()
            self.json_response(200, {"available": ready, "message": message})
        except LocalAnalysisError as exc:
            self.json_response(exc.status, {"error": str(exc)})

    def start_road_widths(self):
        try:
            self.check_local_request(require_origin=True)
            if self.headers.get("Transfer-Encoding"):
                raise LocalAnalysisError(400, "분할 전송은 지원하지 않습니다.")
            lengths = self.headers.get_all("Content-Length", [])
            if (len(lengths) != 1 or not lengths[0].isascii()
                    or not lengths[0].isdigit() or len(lengths[0]) > 4):
                raise LocalAnalysisError(411, "요청 크기를 확인할 수 없습니다.")
            length = int(lengths[0])
            if not 0 < length <= 1024:
                raise LocalAnalysisError(413, "등록된 사진의 분석 요청만 허용합니다.")
            types = self.headers.get_all("Content-Type", [])
            if len(types) != 1 or types[0].split(";", 1)[0].strip().lower() != "application/json":
                raise LocalAnalysisError(415, "JSON 요청이 필요합니다.")
            self.connection.settimeout(10)
            body = self.rfile.read(length)
            if len(body) != length:
                raise LocalAnalysisError(400, "요청을 모두 읽지 못했습니다.")
            try:
                payload = json.loads(body)
            except (ValueError, UnicodeError) as exc:
                raise LocalAnalysisError(400, "JSON 요청을 확인해 주세요.") from exc
            if not isinstance(payload, dict) or payload:
                raise LocalAnalysisError(400, "서버에 등록된 사진만 분석할 수 있습니다.")
            result = self.server.road_widths.start()
            self.json_response(202 if result["running"] else 200, result)
        except TimeoutError:
            self.json_response(408, {"error": "요청 시간이 초과됐습니다."})
        except LocalAnalysisError as exc:
            self.json_response(exc.status, {"error": str(exc)})

    def do_POST(self):
        if is_photo_api_target(self.path):
            self.proxy_photo_api()
            return
        if self.path == WIDTH_API_PATH + "/analyze":
            self.start_road_widths()
            return
        if self.path != API_PATH:
            self.json_response(404, {"error": "지원하지 않는 분석 주소입니다."})
            return
        acquired = False
        try:
            self.check_local_request(require_origin=True)
            if self.headers.get("Transfer-Encoding"):
                raise LocalAnalysisError(400, "분할 전송은 지원하지 않아요. 사진 파일을 다시 선택해 주세요.")
            lengths = self.headers.get_all("Content-Length", [])
            if len(lengths) != 1 or len(lengths[0]) > 10 or not lengths[0].isascii() or not lengths[0].isdigit():
                raise LocalAnalysisError(411, "사진 파일의 크기를 확인할 수 없어요.")
            length = int(lengths[0])
            if not 0 < length <= segment_photo.MAX_PHOTO_BYTES:
                raise LocalAnalysisError(413, "40 MiB 이하의 사진 한 장을 선택해 주세요.")
            types = self.headers.get_all("Content-Type", [])
            if len(types) != 1 or types[0].split(";", 1)[0].strip().lower() != "application/octet-stream":
                raise LocalAnalysisError(415, "사진 파일 자체를 선택해 주세요. 경로나 JSON은 분석 입력이 아닙니다.")
            acquired = self.server.segmentation.busy.acquire(blocking=False)
            if not acquired:
                raise LocalAnalysisError(409, "다른 사진을 분석 중이에요. 완료 후 다시 실행해 주세요.")
            self.connection.settimeout(30)
            data = self.rfile.read(length)
            if len(data) != length:
                raise LocalAnalysisError(400, "사진을 모두 읽지 못했어요. 다시 실행해 주세요.")
            self.json_response(200, self.server.segmentation.analyze(data))
        except TimeoutError:
            self.json_response(408, {"error": "사진을 읽는 시간이 초과됐어요. 다시 선택해 주세요."})
        except LocalAnalysisError as exc:
            self.json_response(exc.status, {"error": str(exc)})
        except Exception:
            self.json_response(500, {"error": "로컬 AI 분석에 실패했어요. 서버를 확인하고 다시 실행해 주세요."})
        finally:
            if acquired:
                self.server.segmentation.busy.release()

    def do_HEAD(self):
        if is_photo_api_target(self.path):
            self.proxy_photo_api()
        else:
            super().do_HEAD()

    def do_PUT(self):
        if is_photo_api_target(self.path):
            self.proxy_photo_api()
        else:
            self.send_error(404, "Not found")

    do_PATCH = do_PUT
    do_DELETE = do_PUT
    do_OPTIONS = do_PUT
    do_TRACE = do_PUT
    do_CONNECT = do_PUT


class ExclusivePortServer(ThreadingHTTPServer):
    """같은 주소에 두 번째 서버가 붙지 않게 한다(#217 R11).

    http.server는 allow_reuse_address가 켜져 있어 Windows에서 SO_REUSEADDR가 같은 주소의
    두 번째 서버까지 바인딩시킨다. 그러면 요청이 옛 서버로 가 새 코드가 안 바뀐 것처럼 보인다.
    Windows는 배타적으로 바인딩하고, POSIX는 두 번째 서버를 막는 표준 동작을 그대로 쓴다.
    """

    allow_reuse_address = os.name != "nt"

    def server_bind(self):
        if os.name == "nt":
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def find_existing_server(port: int, mode: str = "web") -> str | None:
    """127.0.0.1:port에 응답하는 서버의 종류. 없으면 None. 기존 서버는 건드리지 않는다.

    mode는 새로 켜려는 서버의 모드다. 모드·작업 폴더가 같고 코드도 같을 때만 그대로 쓰라고
    안내한다. 모드·폴더 표시가 없는 이전 표시는 코드 판이 다른 서버로 본다.
    """
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            pass
    except OSError:
        return None
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        connection.request("HEAD", "/")
        header = connection.getresponse().getheader(DEV_SERVER_HEADER) or ""
    except (OSError, http.client.HTTPException):
        return "unknown"
    finally:
        connection.close()
    if not header.startswith("serve.py;"):
        return "unmarked"
    fields = dict(part.split("=", 1) for part in header.split("; ")[1:] if "=" in part)
    if "mode" in fields and fields["mode"] != mode:
        return "other_mode"
    if "folder" in fields and fields["folder"] != FOLDER_FINGERPRINT:
        return "other_folder"
    if "mode" in fields and "folder" in fields and fields.get("code") == CODE_FINGERPRINT:
        return "same_code"
    return "other_code"


def existing_server_message(port: int, kind: str, mode: str = "web") -> str:
    found = {
        "same_code": (f"같은 폴더·같은 모드·같은 코드의 FireLane 개발 서버입니다. 새로 켜지 말고 "
                      f"http://127.0.0.1:{port} 를 그대로 쓰세요. --model-dir·--capture-dir을 바꾸려면 "
                      "그 서버를 Ctrl+C로 끈 뒤 다시 실행하세요."),
        "other_mode": ("다른 모드(GIS 웹 ↔ 3D)로 실행한 FireLane 개발 서버입니다. 그대로 쓰면 원하는 화면이 "
                       "404로 나옵니다. 아래처럼 다른 빈 포트로 실행하세요(3D는 README 예시의 8011)."),
        "other_folder": ("다른 작업 폴더(worktree)에서 실행한 FireLane 개발 서버입니다. 이 폴더가 아닌 그 폴더의 "
                         "파일을 내줍니다. 그 서버를 끄거나 다른 빈 포트로 실행하세요."),
        "other_code": "다른 코드 판의 FireLane 개발 서버입니다. 그 서버를 실행한 터미널에서 Ctrl+C로 끈 뒤 다시 실행하세요.",
        "unmarked": "FireLane 개발 서버 표시가 없습니다(표시 이전의 옛 serve.py이거나 다른 프로그램).",
        "unknown": "HTTP로 응답하지 않는 프로그램이 이 포트를 쓰고 있습니다.",
        "bind_refused": "운영체제가 이 포트의 바인딩을 거절했습니다(다른 프로그램 사용 또는 권한).",
    }[kind]
    option = " --scene3d" if mode == "scene3d" else ""
    return (
        f"★ 포트 {port}에 이미 서버가 있어 새 서버를 시작하지 않았습니다. 기존 프로그램은 종료하지 않았습니다.\n"
        f"  {found}\n"
        f"  확인: Get-NetTCPConnection -LocalPort {port} -State Listen | Select-Object OwningProcess"
        f"  → Get-Process -Id <OwningProcess> | Select-Object Id,Path,StartTime\n"
        f"  다른 포트로 실행: uv run python tools/serve.py{option} <빈 포트>"
    )


class LocalWebServer(ExclusivePortServer):
    def server_close(self):
        try:
            # Construction can fail before the service is attached.
            close = getattr(getattr(self, "segmentation", None), "close", None)
            if close is not None:
                close()
        finally:
            super().server_close()


def make_server(host: str, port: int, *, model_dir: Path | None = None,
                directory: Path = ROOT, photo_api: PhotoApiProxy | None = None) -> ThreadingHTTPServer:
    if photo_api is not None and not is_loopback(host):
        raise PhotoApiProxyError(503, "photo_api_configuration", "사진 API 연결은 루프백 서버에서만 사용할 수 있습니다.")
    handler = partial(NoCacheHandler, directory=str(directory))
    server = LocalWebServer((host, port), handler)
    server.segmentation = LocalSegmentationService(model_dir)
    server.road_widths = RoadWidthService(directory, server.segmentation, run_worker)
    server.photo_api = photo_api
    return server


def _inside(target: Path) -> bool:
    """실제 파일 시스템 경로(링크를 푼 뒤)가 제공 범위 안인가."""
    if target == SCENE3D or SCENE3D in target.parents:
        return True
    return target in CONTRACT_FILES


def _utc_text(moment: datetime) -> str:
    return moment.isoformat(timespec="seconds").replace("+00:00", "Z")


class CaptureRequestQueue:
    """GIS가 넣고 3D 화면이 보는 즉시 촬영 요청 목록(#347). 프로세스 메모리에만 둔다.

    pending → done(3D가 찍어 저장하고 보고) 또는 expired(TTL 안에 보고가 없음). 만료는 읽을 때
    단조 시계로 판정하므로 PC 시계를 바꿔도 요청이 되살아나지 않는다. 서버를 다시 켜면 비워진다.
    같은 client_run_id는 한 번만 받는다(GIS 재전송은 첫 요청을 돌려준다).
    """

    def __init__(self, *, ttl_seconds: int = CAPTURE_REQUEST_TTL_SECONDS, clock=time.monotonic,
                 limit: int = MAX_CAPTURE_REQUESTS):
        self.ttl_seconds = ttl_seconds
        self._clock = clock
        self._limit = limit
        self._lock = threading.Lock()
        self._items: dict[str, dict] = {}       # request_id → 기록(등록 순서 유지)
        self._deadlines: dict[str, float] = {}  # request_id → 단조 시계 만료 시점
        self._by_run: dict[str, str] = {}       # client_run_id → request_id

    @staticmethod
    def _text(payload: dict, key: str, *, limit: int = 200) -> str:
        value = payload.get(key)
        if type(value) is not str or not value.strip() or len(value) > limit or not value.isprintable():
            raise CaptureError(400, f"{key}는 {limit}자 이하의 빈칸 아닌 한 줄 문자열이어야 합니다.")
        return value

    def _refresh(self, request_id: str) -> dict:
        item = self._items[request_id]
        if item["status"] == "pending" and self._clock() >= self._deadlines[request_id]:
            item["status"] = "expired"
        return item

    def _make_room(self):
        if len(self._items) < self._limit:
            return
        for request_id in list(self._items):
            if self._refresh(request_id)["status"] == "pending":
                continue
            removed = self._items.pop(request_id)
            self._deadlines.pop(request_id, None)
            self._by_run.pop(removed["client_run_id"], None)
            if len(self._items) < self._limit:
                return
        raise CaptureError(503, f"대기 중인 촬영 요청이 {self._limit}개를 넘었습니다. 3D 화면이 요청을 처리하는지 확인하세요.")

    def create(self, payload) -> tuple[int, dict]:
        """GIS의 요청을 넣는다. (201, 새 기록) 또는 같은 client_run_id면 (200, 기존 기록)."""
        if not isinstance(payload, dict) or set(payload) != set(CAPTURE_REQUEST_FIELDS):
            raise CaptureError(400, "camera_id·road_segment_id·requested_by·client_run_id 네 값만 전달해 주세요.")
        fields = {key: self._text(payload, key) for key in CAPTURE_REQUEST_FIELDS}
        with self._lock:
            existing_id = self._by_run.get(fields["client_run_id"])
            if existing_id is not None:
                existing = self._refresh(existing_id)
                if any(existing[key] != fields[key] for key in CAPTURE_REQUEST_FIELDS):
                    raise CaptureError(409, "같은 client_run_id로 다른 내용의 촬영 요청이 이미 있습니다. 새 실행 ID를 쓰세요.")
                return 200, dict(existing)
            self._make_room()
            now = datetime.now(UTC)
            record = {
                "request_id": f"capreq-{uuid.uuid4().hex}", **fields, "status": "pending",
                "requested_at": _utc_text(now),
                "expires_at": _utc_text(now + timedelta(seconds=self.ttl_seconds)),
                "done_at": None, "photo_path": None,
            }
            self._items[record["request_id"]] = record
            self._deadlines[record["request_id"]] = self._clock() + self.ttl_seconds
            self._by_run[fields["client_run_id"]] = record["request_id"]
            return 201, dict(record)

    def list(self, status: str | None = None) -> dict:
        """3D 화면이 보는 목록. status 없이 부르면 전부, 있으면 그 상태만."""
        if status is not None and status not in CAPTURE_REQUEST_STATUSES:
            raise CaptureError(400, "status는 pending·done·expired 중 하나입니다.")
        with self._lock:
            items = [dict(self._refresh(request_id)) for request_id in self._items]
        if status is not None:
            items = [item for item in items if item["status"] == status]
        return {"items": items, "ttl_seconds": self.ttl_seconds, "server_time": _utc_text(datetime.now(UTC))}

    def complete(self, request_id: str, payload) -> dict:
        """3D가 찍어 저장한 뒤 보고한다. 만료·다른 사진으로 완료된 요청은 409."""
        if (not isinstance(payload, dict) or set(payload) != {"status", "photo_path"}
                or payload.get("status") != "done"):
            raise CaptureError(400, 'status "done"과 photo_path만 전달해 주세요.')
        photo_path = self._text(payload, "photo_path", limit=1024)
        with self._lock:
            if request_id not in self._items:
                raise CaptureError(404, "없는 촬영 요청입니다.")
            item = self._refresh(request_id)
            if item["status"] == "done":
                if item["photo_path"] == photo_path:
                    return dict(item)
                raise CaptureError(409, "이미 다른 사진으로 완료된 촬영 요청입니다.")
            if item["status"] == "expired":
                raise CaptureError(409, f"{self.ttl_seconds}초가 지나 만료된 촬영 요청입니다. GIS는 미수신으로 넘어갔습니다.")
            item["status"] = "done"
            item["photo_path"] = photo_path
            item["done_at"] = _utc_text(datetime.now(UTC))
            return dict(item)


class Scene3DHandler(StaticNoCacheHandler):
    """3D 편집 골격용. `scene3d/` 와 CONTRACT_FILES 의 계약 초안만 내준다."""

    dev_server_mode = "scene3d"
    extensions_map: ClassVar[dict[str, str]] = {**StaticNoCacheHandler.extensions_map, **SCENE3D_TYPES}
    # 디렉터리 요청 때 표준 처리기가 여는 index 파일. Python 3.12 부터 표준 처리기의
    # 속성이지만 3.11(pyproject·CI·Docker 기준)에는 없고 send_head 안에 같은 두 이름이
    # 고정돼 있다. 두 버전에서 allowed() 가 표준 처리기와 같은 파일을 보도록 직접 둔다.
    index_pages = ("index.html", "index.htm")

    def finish(self):
        super().finish()
        if getattr(self, "_drain_rejected_post", False):
            _drain_rejected_post(self)

    def json_response(self, status, payload):
        NoCacheHandler.json_response(self, status, payload)
        # 거절한 PATCH(촬영 완료 보고)도 POST처럼 늦게 오는 본문을 비운 뒤 연결을 닫는다.
        if self.command == "PATCH" and status >= 400:
            self._drain_rejected_post = True

    def _read_json_body(self, *, maximum, too_large_message):
        """Content-Length가 분명한 JSON 본문만 읽는다. 촬영 저장·폴더 열기·촬영 요청 목록이 같이 쓴다."""
        if self.headers.get("Transfer-Encoding"):
            raise CaptureError(400, "분할 전송은 지원하지 않습니다.")
        lengths = self.headers.get_all("Content-Length", [])
        if (len(lengths) != 1 or len(lengths[0]) > 10
                or not lengths[0].isascii() or not lengths[0].isdigit()):
            raise CaptureError(411, "촬영 요청 크기를 확인할 수 없습니다.")
        length = int(lengths[0])
        if not 0 < length <= maximum:
            raise CaptureError(413, too_large_message)
        types = self.headers.get_all("Content-Type", [])
        if len(types) != 1 or types[0].split(";", 1)[0].strip().lower() != "application/json":
            raise CaptureError(415, "JSON 촬영 요청이 필요합니다.")
        self.connection.settimeout(30)
        body = self.rfile.read(length)
        if len(body) != length:
            raise CaptureError(400, "촬영 요청을 모두 읽지 못했습니다.")
        try:
            return json.loads(body)
        except (ValueError, UnicodeError, RecursionError) as exc:
            raise CaptureError(400, "촬영 요청 JSON을 확인해 주세요.") from exc

    def check_capture_request(self, *, require_origin):
        try:
            NoCacheHandler.check_local_request(self, require_origin=require_origin)
        except LocalAnalysisError as exc:
            raise CaptureError(403, "이 PC의 3D 화면에서 실행한 촬영 요청만 허용합니다.") from exc

    def do_GET(self):
        if self.path == CAPTURE_REQUEST_API or self.path.startswith(CAPTURE_REQUEST_API + "?"):
            self._list_capture_requests()
            return
        if self.path != CAPTURE_API:
            super().do_GET()
            return
        try:
            self.check_capture_request(require_origin=False)
            self.json_response(200, self.server.capture_store.info())
        except CaptureError as exc:
            self.json_response(exc.status, {"error": str(exc)})

    def do_POST(self):
        if self.path == CAPTURE_REQUEST_API:
            self._create_capture_request()
            return
        if self.path not in {CAPTURE_API, OPEN_FOLDER_API}:
            self.send_error(501, "Unsupported method ('POST')")
            return
        opening_folder = self.path == OPEN_FOLDER_API
        try:
            self.check_capture_request(require_origin=True)
            payload = self._read_json_body(
                maximum=MAX_OPEN_FOLDER_REQUEST_BYTES if opening_folder else MAX_REQUEST_BYTES,
                too_large_message="폴더 열기 요청은 1 KiB 이하여야 합니다." if opening_folder else "촬영 요청은 16 MiB 이하여야 합니다.")
            if opening_folder:
                self.json_response(200, self.server.capture_store.open_folder(payload))
            else:
                self.json_response(201, self.server.capture_store.save(payload))
        except TimeoutError:
            self.json_response(408, {"error": "폴더 열기 요청 시간이 초과됐습니다." if opening_folder else "촬영 저장 요청 시간이 초과됐습니다."})
        except CaptureError as exc:
            self.json_response(exc.status, {"error": str(exc)})
        except Exception:
            self.json_response(500, {"error": "폴더를 열지 못했습니다. 서버를 확인해 주세요." if opening_folder else "촬영 저장에 실패했습니다. 서버를 확인해 주세요."})

    # #347 촬영 요청 목록. 출처 검사는 촬영 저장과 같다(이 PC의 3D 화면, nginx가 넘긴 GIS 요청).

    def _list_capture_requests(self):
        try:
            self.check_capture_request(require_origin=False)
            query = parse_qs(self.path.partition("?")[2], keep_blank_values=True)
            if set(query) - {"status"} or len(query.get("status", [])) > 1:
                raise CaptureError(400, "조회 조건은 status 하나만 지정할 수 있습니다.")
            status = query.get("status", [None])[0]
            self.json_response(200, self.server.capture_requests.list(status))
        except CaptureError as exc:
            self.json_response(exc.status, {"error": str(exc)})

    def _create_capture_request(self):
        try:
            self.check_capture_request(require_origin=True)
            payload = self._read_json_body(maximum=MAX_CAPTURE_REQUEST_BYTES,
                                           too_large_message="촬영 요청 등록은 4 KiB 이하여야 합니다.")
            status, record = self.server.capture_requests.create(payload)
            self.json_response(status, record)
        except TimeoutError:
            self.json_response(408, {"error": "촬영 요청 등록 시간이 초과됐습니다."})
        except CaptureError as exc:
            self.json_response(exc.status, {"error": str(exc)})
        except Exception:
            self.json_response(500, {"error": "촬영 요청을 등록하지 못했습니다. 서버를 확인해 주세요."})

    def do_PATCH(self):
        prefix = CAPTURE_REQUEST_API + "/"
        if not self.path.startswith(prefix) or "?" in self.path:
            self.send_error(501, "Unsupported method ('PATCH')")
            return
        try:
            self.check_capture_request(require_origin=True)
            payload = self._read_json_body(maximum=MAX_CAPTURE_REQUEST_BYTES,
                                           too_large_message="촬영 완료 보고는 4 KiB 이하여야 합니다.")
            self.json_response(200, self.server.capture_requests.complete(self.path[len(prefix):], payload))
        except TimeoutError:
            self.json_response(408, {"error": "촬영 완료 보고 시간이 초과됐습니다."})
        except CaptureError as exc:
            self.json_response(exc.status, {"error": str(exc)})
        except Exception:
            self.json_response(500, {"error": "촬영 완료 보고를 저장하지 못했습니다. 서버를 확인해 주세요."})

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


class Scene3DHTTPServer(ExclusivePortServer):
    """3D 요청 처리·연결 정리의 최종 오류 경계. 기본 서버의 원문 traceback을 쓰지 않는다."""

    def __init__(self, *args, **kwargs):
        self.capture_store = CaptureStore()
        self.capture_requests = CaptureRequestQueue()
        super().__init__(*args, **kwargs)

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


def _parse_args(args: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="GIS local AI or isolated scene3d development server")
    parser.add_argument("port", type=int, nargs="?", default=8000)
    parser.add_argument("--host", default="127.0.0.1", help="web bind address (AI requires loopback)")
    parser.add_argument("--model-dir", type=Path, help="web mode pinned local SegFormer model directory")
    parser.add_argument("--scene3d", action="store_true", help="serve only scene3d and its contract files")
    parser.add_argument("--photo-api-token-file", type=Path, help="web-only server-side photo API bearer token file")
    parser.add_argument("--photo-api-port", type=int, default=8001, help="photo API loopback port (default: 8001)")
    parser.add_argument("--photo-api-dataset", choices=("real", "simulation"), default="real",
                        help="server-selected photo dataset (default: real)")
    parser.add_argument("--capture-dir", type=Path,
                        help=f"scene3d image folder outside repository (Windows default: {DEFAULT_WINDOWS_ROOT.replace('%', '%%')})")
    parsed = parser.parse_args(args)
    if not 1 <= parsed.photo_api_port <= 65535:
        parser.error("--photo-api-port must be between 1 and 65535")
    if parsed.photo_api_token_file is not None:
        if parsed.scene3d or not is_loopback(parsed.host):
            parser.error("--photo-api-token-file requires loopback web mode")
        if parsed.photo_api_port == parsed.port:
            parser.error("photo API upstream and web server ports must differ")
    elif parsed.photo_api_port != 8001 or parsed.photo_api_dataset != "real":
        parser.error("photo API options require --photo-api-token-file")
    if parsed.scene3d and parsed.host != "127.0.0.1":
        parser.error("--scene3d only supports --host 127.0.0.1")
    if parsed.scene3d and parsed.model_dir is not None:
        parser.error("--model-dir is only available in web mode")
    if parsed.capture_dir is not None:
        if not parsed.scene3d:
            parser.error("--capture-dir is only available in scene3d mode")
        if not parsed.capture_dir.is_absolute():
            parser.error("--capture-dir requires an absolute path on this server")
        resolved = parsed.capture_dir.resolve()
        if resolved == REPO or REPO in resolved.parents:
            parser.error("--capture-dir must be outside the repository")
    return parsed


def _build(args: argparse.Namespace):
    if args.scene3d:
        if not SCENE3D.exists():
            raise SystemExit(f"★ {SCENE3D} 가 없다")
        return (("127.0.0.1", args.port), partial(Scene3DHandler, directory=str(REPO)),
                f"scene3d/ → http://127.0.0.1:{args.port}/scene3d/?mode=fixture   (캐시 없음, 이 PC에서만)")
    if not ROOT.exists():
        raise SystemExit(f"★ {ROOT} 가 없다")
    display_host = "localhost" if args.host == "0.0.0.0" else args.host
    return ((args.host, args.port), partial(NoCacheHandler, directory=str(ROOT)),
            f"web/ → http://{display_host}:{args.port}   (캐시 없음)")


def build(args: list[str]):
    """명령행 인자 → (주소, 처리기, 안내문). 서버·분석 서비스는 만들지 않는다."""
    return _build(_parse_args(args))


def main():
    args = _parse_args(sys.argv[1:])
    address, handler, banner = _build(args)
    # 옛 서버가 같은 포트에 남아 있으면 새 서버를 겹쳐 띄우지 않는다(#217 R11).
    mode = "scene3d" if args.scene3d else "web"
    existing = find_existing_server(args.port, mode)
    if existing is not None:
        print(existing_server_message(args.port, existing, mode), file=sys.stderr)
        raise SystemExit(1)
    if args.scene3d:
        try:
            prepared = prepare_scene3d(REPO)
        except (OSError, ValueError, RuntimeError, ImportError, KeyError, TypeError) as error:
            raise SystemExit(f"3D 확장 자료 준비 실패. 서버를 시작하지 않았습니다: {error}") from error
        if prepared:
            print("3D 확장 자료 갱신: " + ", ".join(prepared))
    print(banner)
    print("  Ctrl+C 로 종료")
    try:
        photo_options = {}
        if args.photo_api_token_file is not None:
            photo_options["photo_api"] = PhotoApiProxy(args.photo_api_token_file, args.photo_api_port, args.photo_api_dataset)
        server = (Scene3DHTTPServer(address, handler) if args.scene3d
                  else make_server(args.host, args.port, model_dir=args.model_dir, **photo_options))
    except PhotoApiProxyError as error:
        raise SystemExit(str(error)) from None
    except OSError as exc:
        # 주소 사용 중·권한 거절만 포트 문제로 안내한다. 다른 파일·실행 오류는 그대로 드러낸다.
        if exc.errno not in BIND_REFUSED_ERRNOS:
            raise
        print(existing_server_message(args.port, "bind_refused", mode), file=sys.stderr)
        raise SystemExit(1) from None
    try:
        if args.scene3d:
            server.capture_store = CaptureStore(args.capture_dir)
        with server:
            server.serve_forever()
    except KeyboardInterrupt:
        print("\n종료")


if __name__ == "__main__":
    main()
