"""Loopback 3D capture storage. Images, labels and trial metadata stay outside the repository."""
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
FILENAME_SCHEME = "gctv-direction-v1"


def _road_mask_contract():
    """Storage labels are binary scene truth, not Cityscapes model train IDs."""
    return {
        "width": RESOLUTION[0], "height": RESOLUTION[1],
        "encoding": "PNG_UINT8", "label_space": "firelane.visible-road.binary.v2",
        "labels": {"nonroad": 0, "road": 255}, "visibility": "VISIBLE_ONLY",
        "includes": ["ROAD_MARKINGS", "ROAD_SHADOWS"],
        "excludes": ["SIDEWALKS", "VEHICLES", "OBSTACLES", "BUILDINGS", "OCCLUDED_ROAD"],
        "model_mapping": {
            "dataset": "Cityscapes", "road_train_id": 0,
            "sidewalk_train_id": 1, "sidewalk_included": False,
        },
    }


def _decode_png(encoded, *, road_mask=False):
    subject = "도로면 마스크" if road_mask else "촬영"
    if not isinstance(encoded, str) or len(encoded) > (MAX_PNG_BYTES + 2) // 3 * 4:
        raise CaptureError(413, f"{subject} PNG 크기를 확인해 주세요.")
    try:
        data = base64.b64decode(encoded, validate=True)
        if len(data) > MAX_PNG_BYTES:
            raise CaptureError(413, f"{subject} PNG 크기를 확인해 주세요.")
        with Image.open(io.BytesIO(data)) as picture:
            if picture.format != "PNG" or picture.size != RESOLUTION or getattr(picture, "n_frames", 1) != 1:
                raise CaptureError(422, f"{subject}에는 1920×1080 PNG 한 프레임만 저장할 수 있습니다.")
            picture.verify()
        with Image.open(io.BytesIO(data)) as picture:
            picture.load()
            if not road_mask:
                return data
            # Never interpolate or silently threshold an antialiased / colored label image.
            if picture.mode not in {"1", "L", "LA", "P", "RGB", "RGBA"}:
                raise CaptureError(422, "도로면 마스크는 불투명한 검정(0)·흰색(255) PNG여야 합니다.")
            rgba = picture.convert("RGBA")
            colors = rgba.getcolors(maxcolors=3)
            if colors is None or any(color not in {(0, 0, 0, 255), (255, 255, 255, 255)} for _, color in colors):
                raise CaptureError(422, "도로면 마스크는 불투명한 검정(0)·흰색(255) PNG여야 합니다. 색·회색·투명 픽셀은 저장하지 않습니다.")
            # Keep visible road white (255) so the saved uint8 mask is also human-readable.
            labels = rgba.convert("L")
            output = io.BytesIO()
            labels.save(output, format="PNG")
            return output.getvalue(), hashlib.sha256(data).hexdigest()
    except CaptureError:
        raise
    except (ValueError, OSError, SyntaxError, binascii.Error) as exc:
        raise CaptureError(422, f"{subject} PNG를 읽을 수 없습니다.") from exc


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


def _path_is_redirected(path: Path) -> bool:
    if path.is_symlink():
        return True
    if path.resolve() == path:
        return False
    # Windows can retain a \\?\ prefix if a concurrent writer creates a missing
    # directory during resolve(). Recheck once, requiring the original path;
    # never strip the prefix or accept a different resolved destination.
    return os.name != "nt" or path.is_symlink() or path.resolve() != path


class CaptureError(ValueError):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def _capture_direction(number, metadata):
    """Use validated display direction numbers, never a client-supplied path."""
    if "camera" not in metadata:
        return None  # Older callers did not supply a camera snapshot.
    camera = metadata["camera"]
    if not isinstance(camera, dict):
        raise CaptureError(400, "촬영 카메라 조건은 JSON 객체여야 합니다.")
    if "gctv_number" in camera and (
        type(camera["gctv_number"]) is not int or camera["gctv_number"] != number
    ):
        raise CaptureError(400, "촬영 조건의 GCTV 번호와 저장할 지점 번호가 다릅니다.")
    direction = camera.get("direction_number")
    if "direction_number" in camera and (type(direction) is not int or not 1 <= direction <= 999999):
        raise CaptureError(400, "촬영 방향 번호는 1부터 시작하는 정수여야 합니다.")
    installation = camera.get("installation")
    if isinstance(installation, dict) and installation.get("kind") == "USER_PLACED_VIRTUAL":
        return None  # User-installed CCTV retains its separate legacy storage number.
    return direction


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
            "road_mask": _road_mask_contract(),
            "filename_scheme": FILENAME_SCHEME,
            "message": "촬영할 때 GCTV별 폴더를 만들고 PNG·도로면 마스크·촬영 조건을 함께 저장합니다."
            if self.root else "Windows PC에서 서버를 실행하거나 --capture-dir로 이 서버의 저장 폴더를 지정하세요.",
        }

    def save(self, payload):
        if self.root is None:
            raise CaptureError(503, self.info()["message"])
        if not isinstance(payload, dict) or set(payload) - {"gctv_number", "image_base64", "road_mask_base64", "metadata"}:
            raise CaptureError(400, "GCTV 번호·PNG·도로면 마스크·촬영 조건만 전달해 주세요.")
        number = payload.get("gctv_number")
        if type(number) is not int or not 1 <= number <= 999999:
            raise CaptureError(400, "GCTV 번호가 올바르지 않습니다.")
        data = _decode_png(payload.get("image_base64"))
        mask = _decode_png(payload["road_mask_base64"], road_mask=True) if "road_mask_base64" in payload else None
        metadata = payload.get("metadata", {})
        try:
            if not isinstance(metadata, dict):
                raise ValueError("metadata")
            serialized = json.dumps(metadata, ensure_ascii=False, allow_nan=False)
            if len(serialized.encode("utf-8")) > 256 * 1024:
                raise ValueError("metadata size")
            metadata = json.loads(serialized)
        except (ValueError, TypeError, RecursionError) as exc:
            raise CaptureError(400, "촬영 조건은 256 KiB 이하의 유효한 JSON 객체여야 합니다.") from exc
        if "road_mask" in metadata and mask is None:
            raise CaptureError(400, "촬영 조건에 도로면 마스크가 있지만 마스크 PNG가 없습니다. 이미지와 마스크를 함께 다시 촬영하세요.")
        if "road_mask" in metadata:
            declared = metadata["road_mask"]
            contract = _road_mask_contract()
            if (not isinstance(declared, dict) or any(
                    key in declared and declared[key] != contract[key]
                    for key in ("encoding", "label_space", "labels", "visibility")
            ) or ("labels" in declared and any(type(value) is not int for value in declared["labels"].values()))):
                raise CaptureError(409, "촬영 화면의 도로면 마스크 형식이 현재 서버와 다릅니다. 브라우저를 새로고침한 뒤 다시 촬영하세요.")
        direction = _capture_direction(number, metadata)
        try:
            with self.lock:
                return self._write(number, data, metadata, mask, direction)
        except CaptureError:
            raise
        except OSError as exc:
            raise CaptureError(500, _storage_failure(exc, self.root)) from exc

    def _folder(self, number):
        if _path_is_redirected(self.root):
            raise CaptureError(403, "촬영 저장 폴더가 지정 위치 밖을 가리킵니다.")
        folder = self.root / f"GCTV{number}"
        if _path_is_redirected(folder):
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

    def _write(self, number, data, metadata, mask, direction=None):
        folder = self._folder(number)
        self.root.mkdir(parents=True, exist_ok=True)
        folder.mkdir(exist_ok=True)
        name = f"GCTV{number}"
        prefix = f"{name}-{direction}" if direction is not None else name
        pattern = re.compile(rf"{prefix}_([0-9]+)(?:\.(?:png|json)|_road_mask\.png)$", re.IGNORECASE)
        last = max((int(m[1]) for path in folder.iterdir() if (m := pattern.fullmatch(path.name))), default=0)
        # Exclusive creation also protects two local server processes using the same folder.
        while True:
            last += 1
            sequence = f"{last:04d}" if direction is not None else str(last)
            stem = f"{prefix}_{sequence}"
            png_path = folder / f"{stem}.png"
            json_path = png_path.with_suffix(".json")
            mask_path = folder / f"{stem}_road_mask.png"
            if json_path.exists() or mask_path.exists():
                continue
            try:
                png_file = png_path.open("xb")
                break
            except FileExistsError:
                continue
        created_paths = [png_path]
        try:
            with png_file:
                png_file.write(data)
                png_file.flush()
                os.fsync(png_file.fileno())
            document = {
                "schema": "firelane.local-cctv-capture.v2" if mask else "firelane.local-cctv-capture.v1",
                "source_kind": "simulation",
                "gctv_number": number, "filename": png_path.name,
                "image_sha256": hashlib.sha256(data).hexdigest(),
                "width": RESOLUTION[0], "height": RESOLUTION[1],
                "saved_at": datetime.now(UTC).isoformat(), "metadata": metadata,
            }
            if mask is not None:
                mask_data, transport_sha256 = mask
                with mask_path.open("xb") as mask_file:
                    created_paths.append(mask_path)
                    mask_file.write(mask_data)
                    mask_file.flush()
                    os.fsync(mask_file.fileno())
                document["road_mask"] = {
                    **_road_mask_contract(), "filename": mask_path.name,
                    "relative_path": f"{name}/{mask_path.name}",
                    "sha256": hashlib.sha256(mask_data).hexdigest(),
                    "transport_sha256": transport_sha256,
                    "paired_image_sha256": document["image_sha256"],
                }
            with json_path.open("x", encoding="utf-8") as sidecar:
                created_paths.append(json_path)
                json.dump(document, sidecar, ensure_ascii=False, indent=2, allow_nan=False)
                sidecar.write("\n")
                sidecar.flush()
                os.fsync(sidecar.fileno())
        except Exception as original:
            # Only remove files created by this request; previous captures are never replaced.
            cleanup_failures = []
            for path in reversed(created_paths):
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    cleanup_failures.append(path.name)
            if cleanup_failures:
                reason = _storage_failure(original, self.root) if isinstance(original, OSError) else "촬영 파일 저장이 실패했습니다."
                raise CaptureError(500, f"{reason} 실패한 촬영의 일부 파일을 정리하지 못했습니다: {', '.join(cleanup_failures)}. 이 파일들은 완성된 촬영 묶음이 아닙니다. 폴더 권한·파일 점유를 확인하세요.") from original
            raise
        result = {
            "filename": png_path.name, "relative_path": f"{name}/{png_path.name}",
            "metadata_filename": json_path.name, "directory": str(self.root),
            "image_sha256": document["image_sha256"], "width": RESOLUTION[0], "height": RESOLUTION[1],
        }
        if mask is not None:
            result["road_mask"] = document["road_mask"]
        return result
