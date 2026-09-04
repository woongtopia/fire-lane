"""Header/EXIF preflight; this does not establish board or calibration quality."""
from __future__ import annotations

from collections.abc import Sequence
from io import BytesIO

from PIL import Image

from .charuco import CalibrationError, ImageInput
from .models import CameraMetadata, validate_current_photo_profile


def inspect_photo_inputs(
    images: Sequence[ImageInput], metadata: CameraMetadata
) -> list[dict[str, object]]:
    if not images:
        raise CalibrationError("사진을 먼저 선택해 주세요.")
    rows: list[dict[str, object]] = []
    for item in images:
        row: dict[str, object] = {
            "파일": item.name, "방향 적용 해상도": "", "EXIF 기기": "미기록",
            "EXIF 렌즈": "미기록", "35mm 환산 초점거리": "미기록",
            "상태": "확인 가능", "안내": "렌즈·줌·사진 모드는 직접 확인해야 합니다.",
        }
        try:
            with Image.open(BytesIO(item.data)) as photo:
                width, height = photo.size
                exif = photo.getexif()
                if exif.get(274, 1) in (5, 6, 7, 8):
                    width, height = height, width
                camera = str(exif.get(272, "")).strip()
                details = exif.get_ifd(34665)
                row.update({
                    "방향 적용 해상도": f"{width}x{height}",
                    "EXIF 기기": camera or "미기록",
                    "EXIF 렌즈": str(details.get(42036, "미기록")),
                    "35mm 환산 초점거리": str(details.get(41989, "미기록")),
                })
            validate_current_photo_profile(metadata, [(width, height)])
            if camera and camera.casefold() != metadata.device.casefold():
                raise ValueError(f"EXIF 기기 {camera}와 선택 기기 {metadata.device}가 다릅니다.")
            if not camera:
                row["안내"] = "기기 EXIF가 없습니다. 원본과 기기·렌즈·줌·사진 모드를 직접 확인하세요."
        except (OSError, ValueError, SyntaxError) as exc:
            row["상태"] = "차단"
            row["안내"] = str(exc)
        rows.append(row)
    return rows


def require_photo_checks(rows: list[dict[str, object]]) -> None:
    if not rows:
        raise CalibrationError("사진 사전 확인 결과가 없습니다.")
    blocked = [row for row in rows if row["상태"] == "차단"]
    if blocked:
        details = "\n".join(f"{row['파일']}: {row['안내']}" for row in blocked)
        raise CalibrationError(f"사진 사전 확인에서 {len(blocked)}장 차단:\n{details}")
