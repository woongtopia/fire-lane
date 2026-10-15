"""Loopback 3D capture storage. PNGs and trial metadata stay outside the repository."""
from __future__ import annotations

import base64
import binascii
import errno
import hashlib
import io
import json
import os
import re
import threading
from datetime import UTC, datetime
from pathlib import Path

from PIL import Image

CAPTURE_API = "/api/scene3d/captures"
OPEN_FOLDER_API = CAPTURE_API + "/open-folder"
CAPTURE_DIRECTORY_NAME = "Virtual_Environment_Image"
DEFAULT_WINDOWS_ROOT = rf"%USERPROFILE%\{CAPTURE_DIRECTORY_NAME}"
MAX_REQUEST_BYTES = 16 * 1024 * 1024
MAX_PNG_BYTES = 10 * 1024 * 1024
MAX_OPEN_FOLDER_REQUEST_BYTES = 1024
RESOLUTION = (1920, 1080)


def _storage_failure(error: OSError, directory: Path) -> str:
    """Describe the OS failure without guessing a new destination or exposing its raw text."""
    windows_code = getattr(error, "winerror", None)
    if windows_code in {32, 33}:
        reason = "다른 프로그램이 촬영 파일 또는 폴더를 사용하고 있습니다."
        recovery = "파일을 사용 중인 프로그램을 닫은 뒤 다시 촬영하세요."
    elif error.errno in {errno.EACCES, errno.EPERM, errno.EROFS} or windows_code in {5, 19, 1314}:
        reason = "저장 폴더에 쓸 권한이 없거나 읽기 전용입니다."
        recovery = "서버 실행 계정의 권한을 확인하거나 --capture-dir로 쓰기 가능한 폴더를 지정하세요."
    elif error.errno in {errno.ENOSPC, getattr(errno, "EDQUOT", -1)} or windows_code in {39, 112, 1295}:
        reason = "저장 장치의 여유 공간 또는 계정의 저장 할당량이 부족합니다."
        recovery = "저장 공간을 확보한 뒤 다시 촬영하세요."
    elif error.errno in {errno.ENOENT, errno.ENOTDIR, errno.EISDIR, errno.EEXIST,
                         errno.ENAMETOOLONG, errno.EINVAL} or windows_code in {3, 15, 123, 161, 183, 206, 267}:
        reason = "저장 경로를 만들거나 열 수 없습니다."
        recovery = "드라이브와 상위 폴더, 같은 이름의 파일 여부를 확인하고 --capture-dir 경로를 점검하세요."
    else:
        reason = "저장 중 운영체제 오류가 발생했습니다."
        recovery = "저장 장치와 폴더 상태를 확인하세요."
    return f"촬영 파일을 저장하지 못했습니다. {reason} 저장 위치: {directory}. {recovery}"


class CaptureError(ValueError):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


class CaptureStore:
    def __init__(self, root: Path | None = None):
        if root is None and os.name == "nt":
            root = Path.home() / CAPTURE_DIRECTORY_NAME
        if root is not None and not root.is_absolute():
            raise ValueError("촬영 저장 폴더에는 절대 경로가 필요합니다.")
        self.root = root.resolve() if root is not None else None
        repository = Path(__file__).resolve().parents[1]
        if self.root is not None and (self.root == repository or repository in self.root.parents):
            raise ValueError("촬영 저장 폴더는 저장소 밖에 지정해 주세요.")
        self.lock = threading.Lock()

    def info(self):
        return {
            "available": self.root is not None,
            "directory": str(self.root) if self.root else DEFAULT_WINDOWS_ROOT,
            "width": RESOLUTION[0], "height": RESOLUTION[1],
            "message": "촬영할 때 GCTV별 폴더를 만들고 PNG와 촬영 조건을 저장합니다."
            if self.root else "Windows PC에서 서버를 실행하거나 --capture-dir로 이 서버의 저장 폴더를 지정하세요.",
        }

    def save(self, payload):
        if self.root is None:
            raise CaptureError(503, self.info()["message"])
        if not isinstance(payload, dict) or set(payload) - {"gctv_number", "image_base64", "metadata"}:
            raise CaptureError(400, "GCTV 번호·PNG·촬영 조건만 전달해 주세요.")
        number = payload.get("gctv_number")
        if type(number) is not int or not 1 <= number <= 999999:
            raise CaptureError(400, "GCTV 번호가 올바르지 않습니다.")
        encoded = payload.get("image_base64")
        if not isinstance(encoded, str) or len(encoded) > (MAX_PNG_BYTES + 2) // 3 * 4:
            raise CaptureError(413, "촬영 PNG 크기를 확인해 주세요.")
        try:
            data = base64.b64decode(encoded, validate=True)
            with Image.open(io.BytesIO(data)) as picture:
                if picture.format != "PNG" or picture.size != RESOLUTION or getattr(picture, "n_frames", 1) != 1:
                    raise CaptureError(422, "1920×1080 PNG 한 프레임만 저장할 수 있습니다.")
                picture.verify()
            with Image.open(io.BytesIO(data)) as picture:
                picture.load()
        except CaptureError:
            raise
        except (ValueError, OSError, SyntaxError, binascii.Error) as exc:
            raise CaptureError(422, "촬영 PNG를 읽을 수 없습니다.") from exc
        metadata = payload.get("metadata", {})
        try:
            if not isinstance(metadata, dict):
                raise ValueError("metadata")
            serialized = json.dumps(metadata, ensure_ascii=False, allow_nan=False)
            if len(serialized.encode("utf-8")) > 256 * 1024:
                raise ValueError("metadata size")
        except (ValueError, TypeError, RecursionError) as exc:
            raise CaptureError(400, "촬영 조건은 256 KiB 이하의 유효한 JSON 객체여야 합니다.") from exc
        try:
            with self.lock:
                return self._write(number, data, metadata)
        except CaptureError:
            raise
        except OSError as exc:
            raise CaptureError(500, _storage_failure(exc, self.root)) from exc

    def _folder(self, number):
        if self.root.is_symlink() or self.root.resolve() != self.root:
            raise CaptureError(403, "촬영 저장 폴더가 지정 위치 밖을 가리킵니다.")
        folder = self.root / f"GCTV{number}"
        if folder.is_symlink() or folder.resolve() != folder:
            raise CaptureError(403, "GCTV 폴더가 지정 저장 위치 밖을 가리킵니다.")
        return folder

    def open_folder(self, payload):
        if not isinstance(payload, dict) or set(payload) != {"gctv_number"}:
            raise CaptureError(400, "폴더를 열 GCTV 번호만 전달해 주세요.")
        number = payload["gctv_number"]
        if type(number) is not int or not 1 <= number <= 999999:
            raise CaptureError(400, "GCTV 번호가 올바르지 않습니다.")
        if os.name != "nt":
            raise CaptureError(501, "폴더 열기는 Windows PC에서 실행한 서버에서만 지원합니다. 클라우드 서버에서 사용자 PC의 탐색기를 열 수 없습니다.")
        if self.root is None:
            raise CaptureError(503, "촬영 저장 폴더가 지정되지 않았습니다.")
        folder = self.root / f"GCTV{number}"
        try:
            with self.lock:
                folder = self._folder(number)
                if not folder.is_dir():
                    raise CaptureError(404, f"GCTV{number} 저장 폴더가 없습니다. 해당 CCTV 화면을 먼저 저장해 주세요. 저장 위치: {folder}")
                os.startfile(str(folder), "explore")
        except OSError as exc:
            raise CaptureError(500, f"GCTV{number} 폴더를 열지 못했습니다. 폴더 접근 권한과 Windows 탐색기를 확인하세요. 저장 위치: {folder}") from exc
        return {"opened": True, "gctv_number": number, "directory": str(folder)}

    def _write(self, number, data, metadata):
        folder = self._folder(number)
        self.root.mkdir(parents=True, exist_ok=True)
        folder.mkdir(exist_ok=True)
        name = f"GCTV{number}"
        pattern = re.compile(rf"{name}_([0-9]+)\.(?:png|json)$", re.IGNORECASE)
        last = max((int(m[1]) for path in folder.iterdir() if (m := pattern.fullmatch(path.name))), default=0)
        # Exclusive creation also protects two local server processes using the same folder.
        while True:
            last += 1
            png_path = folder / f"{name}_{last}.png"
            json_path = png_path.with_suffix(".json")
            if json_path.exists():
                continue
            try:
                png_file = png_path.open("xb")
                break
            except FileExistsError:
                continue
        created_metadata = False
        try:
            with png_file:
                png_file.write(data)
                png_file.flush()
                os.fsync(png_file.fileno())
            document = {
                "schema": "firelane.local-cctv-capture.v1", "source_kind": "simulation",
                "gctv_number": number, "filename": png_path.name,
                "image_sha256": hashlib.sha256(data).hexdigest(),
                "width": RESOLUTION[0], "height": RESOLUTION[1],
                "saved_at": datetime.now(UTC).isoformat(), "metadata": metadata,
            }
            with json_path.open("x", encoding="utf-8") as sidecar:
                created_metadata = True
                json.dump(document, sidecar, ensure_ascii=False, indent=2, allow_nan=False)
                sidecar.write("\n")
                sidecar.flush()
                os.fsync(sidecar.fileno())
        except Exception:
            # Only remove files created by this request; previous captures are never replaced.
            if created_metadata:
                json_path.unlink(missing_ok=True)
            png_path.unlink(missing_ok=True)
            raise
        return {
            "filename": png_path.name, "relative_path": f"{name}/{png_path.name}",
            "metadata_filename": json_path.name, "directory": str(self.root),
            "image_sha256": document["image_sha256"], "width": RESOLUTION[0], "height": RESOLUTION[1],
        }
