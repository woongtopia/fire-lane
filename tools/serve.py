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

기본 주소는 이 PC의 127.0.0.1이다. GIS 파일과 등록 사진 AI 분석 API를 같은
서버에서 제공한다. --host 0.0.0.0으로 파일을 공유할 때는 AI API를 허용하지 않는다.
════════════════════════════════════════════════════════════════
"""
from __future__ import annotations

import argparse
import ipaddress
import json
import os
import socket
import subprocess
import sys
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import segment_photo
from road_width_service import RoadWidthService

ROOT = Path(__file__).resolve().parents[1] / "web"

API_PATH = "/api/local-segmentation"
WIDTH_API_PATH = "/api/road-widths"
MAX_RESULT_BYTES = 16 * 1024 * 1024
WORKER_TIMEOUT_SECONDS = 180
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
    return local_data / "FireLane" / "models" / "segformer-b0-cityscapes"


def worker_python() -> list[str]:
    configured = os.environ.get("FIRE_LANE_SEGMENT_PYTHON")
    if configured:
        # Exactly one executable, never parse user configuration as a shell command.
        return [configured]
    return ["py", "-3.12"] if os.name == "nt" else [sys.executable]


def run_worker(command: list[str], data: bytes = b"", *, timeout: float = WORKER_TIMEOUT_SECONDS,
               max_output: int = MAX_RESULT_BYTES) -> tuple[int, bytes]:
    """Bound the lifetime and stdout while never writing input to disk or logs."""
    try:
        process = subprocess.Popen(
            command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            shell=False, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "HF_HUB_OFFLINE": "1",
                 "TRANSFORMERS_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1"},
        )
    except OSError as exc:
        raise LocalAnalysisError(503, "AI 실행용 Python을 찾지 못했어요. 서버의 Python 설정을 확인해 주세요.") from exc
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


class LocalSegmentationService:
    def __init__(self, model_dir: Path | None = None):
        self.model_dir = model_directory(model_dir)
        self.worker = worker_python() + ["-B", str(Path(segment_photo.__file__).resolve())]
        self.busy = threading.Lock()
        self._ready_lock = threading.Lock()
        self._ready_key = None
        self._ready_at = 0.0

    def check_ready(self) -> tuple[bool, str]:
        with self._ready_lock:
            try:
                files = [self.model_dir / name for name in
                         ("config.json", "preprocessor_config.json", "model.safetensors")]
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

    def analyze(self, data: bytes) -> dict:
        ready, message = self.check_ready()
        if not ready:
            raise LocalAnalysisError(503, message)
        code, output = run_worker(
            self.worker + ["--stdin-worker", "--model-dir", str(self.model_dir)], data,
        )
        if code:
            raise LocalAnalysisError(422 if code == 2 else 500,
                                     "사진 분석에 실패했어요. JPG·PNG·WebP 형식과 사진 크기, 로컬 모델을 확인해 주세요.")
        try:
            payload = json.loads(output)
        except ValueError as exc:
            raise LocalAnalysisError(502, "AI 결과를 읽지 못했어요. 다시 실행해 주세요.") from exc
        if not isinstance(payload, dict) or payload.get("schema") != segment_photo.SCHEMA:
            raise LocalAnalysisError(502, "AI 결과 형식이 올바르지 않아요.")
        return payload


def is_loopback(address: str) -> bool:
    try:
        return ipaddress.ip_address(address).is_loopback
    except ValueError:
        return False


class StaticNoCacheHandler(SimpleHTTPRequestHandler):
    """기존 정적 파일 캐시 정책. 분석 API와 같은 no-store 응답을 사용한다."""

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


class NoCacheHandler(StaticNoCacheHandler):
    """No-store web files and an explicitly local-only, in-memory AI endpoint."""

    def log_message(self, fmt, *args):
        # API requests never log input names, bytes, metadata, paths or worker stderr.
        if self.path.startswith((API_PATH, WIDTH_API_PATH)):
            return
        super().log_message(fmt, *args)

    def finish(self):
        super().finish()
        if not getattr(self, "_drain_rejected_post", False):
            return
        # Flush/half-close the response before discarding a bounded amount of late
        # request data. Closing with unread bytes can reset the JSON response on
        # Windows. This transport cleanup never passes rejected bytes to analysis.
        try:
            self.connection.shutdown(socket.SHUT_WR)
            deadline = time.monotonic() + REJECT_DRAIN_TIMEOUT_SECONDS
            remaining = REJECT_DRAIN_MAX_BYTES
            while remaining > 0:
                timeout = deadline - time.monotonic()
                if timeout <= 0:
                    break
                self.connection.settimeout(timeout)
                chunk = self.connection.recv(min(8192, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
        except OSError:
            pass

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

    def do_GET(self):
        if self.path not in {API_PATH + "/status", WIDTH_API_PATH}:
            super().do_GET()
            return
        try:
            self.check_local_request(require_origin=False)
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


def make_server(host: str, port: int, *, model_dir: Path | None = None,
                directory: Path = ROOT) -> ThreadingHTTPServer:
    handler = partial(NoCacheHandler, directory=str(directory))
    server = ThreadingHTTPServer((host, port), handler)
    server.segmentation = LocalSegmentationService(model_dir)
    server.road_widths = RoadWidthService(directory, server.segmentation, run_worker)
    return server


def _parse_args(args: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="GIS files and local photo AI development server")
    parser.add_argument("port", type=int, nargs="?", default=8000)
    parser.add_argument("--host", default="127.0.0.1", help="bind address (AI requires loopback)")
    parser.add_argument("--model-dir", type=Path, help="pinned local SegFormer model directory")
    return parser.parse_args(args)


def build(args: list[str]):
    """명령행 인자를 확인한다. 서버·분석 작업은 시작하지 않는다."""
    parsed = _parse_args(args)
    if not ROOT.exists():
        raise SystemExit(f"★ {ROOT} 가 없다")
    display_host = "localhost" if parsed.host == "0.0.0.0" else parsed.host
    return ((parsed.host, parsed.port), partial(NoCacheHandler, directory=str(ROOT)),
            f"web/ → http://{display_host}:{parsed.port}   (캐시 없음)")


def main():
    args = _parse_args(sys.argv[1:])
    if not ROOT.exists():
        raise SystemExit(f"★ {ROOT} 가 없다")
    display_host = "localhost" if args.host == "0.0.0.0" else args.host
    print(f"web/ → http://{display_host}:{args.port}   (캐시 없음)")
    print("  Ctrl+C 로 종료")
    try:
        with make_server(args.host, args.port, model_dir=args.model_dir) as server:
            server.serve_forever()
    except KeyboardInterrupt:
        print("\n종료")


if __name__ == "__main__":
    main()
