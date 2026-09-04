from __future__ import annotations

from dataclasses import asdict, dataclass

BOARD_SQUARES_X = 5
BOARD_SQUARES_Y = 7
BOARD_SQUARE_LENGTH_MM = 29.0
BOARD_MARKER_LENGTH_MM = 21.0
BOARD_DICTIONARY = "DICT_4X4_50"

CAMERA_PROFILES = {
    "백진욱": {
        "device": "iPhone 15",
        "slug": "jinuk-iphone15",
        "folder_name": "차르코보드촬영_백진욱",
        "photo_lens": "1x main 26mm f/1.6",
        "photo_megapixels": 24,
        "photo_image_size": (4284, 5712),
        "video_lens": "1x main 26mm f/1.6",
        "video_resolution": "4K",
        "video_image_size": (2160, 3840),
        "video_fps": 60.0,
        "video_capture_settings": {
            "mode": "standard_video",
            "orientation": "portrait",
            "auto_fps": False,
            "hdr_video": False,
            "camera_lock": True,
            "enhanced_stabilization": False,
            "white_balance_lock": True,
            "action_mode": False,
            "cinematic_mode": False,
        },
    },
}


SUPPORTED_DICTIONARIES = (
    "DICT_4X4_50",
    "DICT_4X4_100",
    "DICT_4X4_250",
    "DICT_5X5_50",
    "DICT_5X5_100",
    "DICT_6X6_50",
    "DICT_6X6_100",
)


@dataclass(frozen=True)
class BoardSpec:
    squares_x: int = BOARD_SQUARES_X
    squares_y: int = BOARD_SQUARES_Y
    square_length_m: float = BOARD_SQUARE_LENGTH_MM / 1000.0
    marker_length_m: float = BOARD_MARKER_LENGTH_MM / 1000.0
    dictionary_name: str = BOARD_DICTIONARY

    def validate(self) -> None:
        if self.squares_x < 3 or self.squares_y < 3:
            raise ValueError("ChArUco board must have at least 3 squares per side.")
        if self.square_length_m <= 0 or self.marker_length_m <= 0:
            raise ValueError("Board dimensions must be positive.")
        if self.marker_length_m >= self.square_length_m:
            raise ValueError("Marker length must be smaller than square length.")
        if self.dictionary_name not in SUPPORTED_DICTIONARIES:
            raise ValueError(f"Unsupported ArUco dictionary: {self.dictionary_name}")

    def to_dict(self) -> dict[str, object]:
        self.validate()
        return asdict(self)


@dataclass(frozen=True)
class CameraMetadata:
    owner: str
    device: str
    lens: str
    capture_mode: str
    resolution_label: str = ""
    fps: float | None = None
    captured_on: str = ""
    capture_settings: dict[str, object] | None = None

    def to_dict(self) -> dict[str, object]:
        return asdict(self)


def validate_current_capture_profile(
    metadata: CameraMetadata, image_sizes: list[tuple[int, int]]
) -> None:
    """Guard new calibrations; photo and video profiles must never be mixed."""
    if metadata.capture_mode not in {"photo", "video"}:
        raise ValueError("capture_mode는 photo 또는 video여야 합니다.")
    profile = CAMERA_PROFILES.get(metadata.owner)
    if profile is None:
        return
    if metadata.device != profile["device"]:
        raise ValueError(f"{metadata.owner}의 등록 기기는 {profile['device']}입니다.")
    expected_lens = profile.get(f"{metadata.capture_mode}_lens")
    if metadata.capture_mode == "video" and expected_lens is not None and metadata.lens != expected_lens:
        raise ValueError(
            f"{metadata.owner}의 현재 {metadata.capture_mode} 렌즈/줌은 {expected_lens}입니다."
        )
    expected_size = profile.get(f"{metadata.capture_mode}_image_size")
    mismatches = sorted({size for size in image_sizes if size != expected_size})
    if expected_size is not None and mismatches:
        sizes_label = ", ".join(f"{w}x{h}" for w, h in mismatches)
        if metadata.capture_mode == "photo":
            raise ValueError(
                f"{metadata.owner}의 현재 사진 고정 해상도는 "
                f"{expected_size[0]}x{expected_size[1]}입니다. "
                f"다른 해상도({sizes_label})는 현재 24MP 캘리브레이션에 섞을 수 없습니다. "
                "원본 사진의 촬영 설정과 방향을 확인하세요. 크기만 늘려 사용하지 마세요."
            )
        raise ValueError(
            f"{metadata.owner}의 현재 영상 고정 해상도는 세로 방향 적용 후 "
            f"{expected_size[0]}x{expected_size[1]}입니다. "
            f"다른 해상도({sizes_label})는 4K 영상 캘리브레이션에 섞을 수 없습니다."
        )
    if metadata.capture_mode == "video":
        expected_fps = float(profile["video_fps"])
        if metadata.fps is None or abs(float(metadata.fps) - expected_fps) > 0.5:
            actual = "미확인" if metadata.fps is None else f"{metadata.fps:.3f}"
            raise ValueError(
                f"현재 영상 프로필은 4K 60fps 전용입니다. 감지된 fps: {actual}. "
                "약 59.94~60fps인 원본 영상을 사용하세요."
            )
        expected_settings = profile["video_capture_settings"]
        if metadata.capture_settings != expected_settings:
            raise ValueError(
                "영상 고정 설정(일반 비디오, 세로, 자동 FPS/HDR/안정화 향상 끔, "
                "카메라/화이트 밸런스 잠금 켬, 액션·시네마틱 미사용)을 확인해야 합니다."
            )


def validate_current_photo_profile(
    metadata: CameraMetadata, image_sizes: list[tuple[int, int]]
) -> None:
    """Backward-compatible photo-only entry point used by photo preflight."""
    if metadata.capture_mode != "photo":
        raise ValueError("사진 사전 확인에는 사진 모드만 사용할 수 있습니다.")
    validate_current_capture_profile(metadata, image_sizes)
