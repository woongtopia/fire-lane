"""frame_change(출동 중 CCTV 프레임 변화 감지 — 두 프레임 비교) 테스트.

카메라별 상태·측정·확정 흐름은 tests/test_frame_monitor.py에서 검사한다.

tools/는 pyproject의 pytest pythonpath에 들어 있으므로 바로 import 한다.
실행: python -m pytest tests/test_frame_change.py -q

앞부분은 합성 골목 장면(1200×1600, 데모 사진과 같은 크기)을 만드는 도우미다.
장면 자체(아스팔트·벽 질감)는 고정 시드라 매 프레임 같고,
프레임마다 센서 잡음과 JPEG 압축만 새로 들어간다 — 실제 고정 CCTV와 같은 조건.
"""

from __future__ import annotations

import io
import unittest

import frame_change as fc
import numpy as np
from PIL import Image, ImageDraw

# ---------------------------------------------------------------- 합성 장면

W, H = 1200, 1600
ROI = [[480, 400], [720, 400], [1050, 1600], [150, 1600]]  # tl, tr, br, bl (원본 px)


def _road_edges(y: float) -> tuple[float, float]:
    t = (y - 400) / (1600 - 400)
    return 480 + (150 - 480) * t, 720 + (1050 - 720) * t


def base_scene() -> np.ndarray:
    rng = np.random.default_rng(7)
    img = np.zeros((H, W, 3), dtype=np.float32)
    yy, xx = np.mgrid[0:H, 0:W]

    # 하늘
    sky = yy < 330
    img[sky] = np.stack([175 + 0 * yy[sky], 195 + 0 * yy[sky], 220 + 0 * yy[sky]], axis=-1)
    img[sky] -= (yy[sky, None] / 330.0) * 25

    # 왼쪽 벽돌 벽 / 오른쪽 콘크리트 벽
    left_x, right_x = _road_edges(np.maximum(yy, 400))
    left = (~sky) & (xx < left_x)
    right = (~sky) & (xx > right_x)
    brick = ((yy // 22) % 2 == 0) ^ (((xx + (yy // 22) * 30) // 60) % 2 == 0)
    img[left] = np.array([150, 82, 64]) + brick[left, None] * 18
    img[left & ((yy % 22) < 2)] = [190, 185, 175]  # 줄눈
    img[right] = [176, 170, 158]
    img[right & ((xx % 140) < 3)] = [120, 116, 108]  # 패널 줄
    img[(~sky) & (yy < 400) & ~left & ~right] = [130, 128, 125]  # 먼 끝 건물

    # 창문(도로와 먼 곳 — 'ROI 밖 변화' 시험용)
    img[350:450, 60:200] = [60, 70, 85]

    # 아스팔트
    road = (yy >= 400) & (xx >= left_x) & (xx <= right_x)
    texture = rng.normal(0, 6, (H, W)).astype(np.float32)
    img[road] = 105 + texture[road, None]
    # 균열 몇 줄
    for _ in range(6):
        y0 = rng.integers(500, 1550)
        x0 = rng.integers(300, 900)
        length = rng.integers(60, 200)
        for k in range(length):
            y, x = y0 + k // 3, x0 + k
            if 0 <= y < H and 0 <= x < W and road[y, x]:
                img[y, x] = 80
    # 도로 가장자리 흰 선
    for y in range(400, H):
        lx, rx = _road_edges(y)
        img[y, int(lx) + 8:int(lx) + 12] = [210, 210, 205]
        img[y, int(rx) - 12:int(rx) - 8] = [210, 210, 205]
    return img


def _draw(img: np.ndarray, fn) -> np.ndarray:
    pil = Image.fromarray(img.clip(0, 255).astype(np.uint8))
    fn(ImageDraw.Draw(pil))
    return np.asarray(pil, dtype=np.float32).copy()


def add_dark_car(img: np.ndarray) -> np.ndarray:
    def draw(d):
        d.rectangle([250, 1235, 530, 1265], fill=(70, 70, 72))  # 그림자
        d.rectangle([260, 930, 520, 1245], fill=(48, 52, 60))   # 차체
        d.rectangle([285, 960, 495, 1060], fill=(25, 30, 38))   # 뒷유리
        d.rectangle([270, 1150, 330, 1180], fill=(200, 40, 40))  # 후미등
        d.rectangle([450, 1150, 510, 1180], fill=(200, 40, 40))
    return _draw(img, draw)


def add_silver_car(img: np.ndarray) -> np.ndarray:
    """아스팔트와 밝기가 거의 같은 은색 차(유리·그림자 없음) — 경계 차이로만 잡혀야 함."""
    def draw(d):
        d.rectangle([700, 1000, 950, 1350], fill=(116, 117, 119))
        for y in (1080, 1200, 1290):
            d.line([705, y, 945, y], fill=(96, 97, 99), width=3)
        d.line([825, 1005, 825, 1345], fill=(96, 97, 99), width=3)
    return _draw(img, draw)


def add_far_cone(img: np.ndarray) -> np.ndarray:
    """ROI 먼 끝 근처의 라바콘(먼 쪽이라 작게 찍힘)."""
    def draw(d):
        d.polygon([(640, 410), (628, 452), (652, 452)], fill=(235, 110, 30))
        d.rectangle([622, 452, 658, 458], fill=(200, 90, 25))
    return _draw(img, draw)


def add_pedestrian(img: np.ndarray) -> np.ndarray:
    def draw(d):
        d.ellipse([588, 760, 612, 784], fill=(70, 55, 45))
        d.rectangle([584, 784, 616, 850], fill=(40, 60, 110))
        d.rectangle([586, 850, 614, 880], fill=(30, 30, 35))
    return _draw(img, draw)


def add_outside_changes(img: np.ndarray) -> np.ndarray:
    """창문 불 켜짐 + 하늘 구름 — 도로와 무관한 변화."""
    out = img.copy()
    out[350:450, 60:200] = [235, 220, 160]
    yy, xx = np.mgrid[0:330, 0:W]
    cloud = ((xx - 300) / 220.0) ** 2 + ((yy - 120) / 60.0) ** 2 < 1
    out[:330][cloud] = [240, 240, 240]
    return out


def brightness(img: np.ndarray, factor: float) -> np.ndarray:
    return img * factor


def to_infrared(img: np.ndarray) -> np.ndarray:
    gray = img @ np.array([0.299, 0.587, 0.114], dtype=np.float32)
    gray = (gray - gray.mean()) * 1.3 + gray.mean() + 10
    return np.repeat(gray[..., None], 3, axis=2)


def shift(img: np.ndarray, dx: int) -> np.ndarray:
    return np.roll(img, dx, axis=1)


def capture(img: np.ndarray, seed: int, quality: int = 85, noise: float = 2.5) -> bytes:
    """센서 잡음 + JPEG — 매 촬영마다 다른 잡음."""
    rng = np.random.default_rng(1000 + seed)
    noisy = img + rng.normal(0, noise, img.shape).astype(np.float32)
    buffer = io.BytesIO()
    Image.fromarray(noisy.clip(0, 255).astype(np.uint8)).save(buffer, "JPEG", quality=quality)
    return buffer.getvalue()


def add_sunlit_curb(img: np.ndarray) -> np.ndarray:
    """햇빛 받아 거의 흰색(248)인 왼쪽 도로 턱 — 조금만 밝아져도 하얗게 날아감."""
    out = img.copy()
    for y in range(700, H):
        lx, _ = _road_edges(y)
        out[y, max(0, int(lx) - 40):int(lx) + 6] = 248
    return out


def shift_with_new_edge(img: np.ndarray, dx: int, value: float = 235) -> np.ndarray:
    """실제 흔들림처럼 화면이 밀리고, 비는 가장자리에 원래 화면 밖 내용(밝은 띠)이 들어옴."""
    out = np.roll(img, dx, axis=1)
    if dx > 0:
        out[:, :dx] = value
    elif dx < 0:
        out[:, dx:] = value
    return out


def shade_bottom(img: np.ndarray, factor: float = 0.8, top: int = 800) -> np.ndarray:
    """구름 그늘처럼 화면 아래 절반이 한꺼번에 어두워짐."""
    out = img.copy()
    out[top:] *= factor
    return out


def add_box_in_shade(img: np.ndarray) -> np.ndarray:
    """그늘 진 도로(약 84) 위에 생긴 어두운 상자(약 40)."""
    def draw(d):
        d.rectangle([520, 1150, 680, 1310], fill=(40, 40, 42))
    return _draw(img, draw)


# ---------------------------------------------------------------- 테스트

BASE = base_scene()
REF = capture(BASE, 0)


def compare(current, roi=ROI):
    return fc.compare_frames(REF, current, roi)


def overlaps(bbox, box):
    return max(bbox[0], box[0]) < min(bbox[2], box[2]) and max(bbox[1], box[1]) < min(bbox[3], box[3])


class CompareFramesTest(unittest.TestCase):
    def test_noise_and_recompression_reuse(self):
        for seed, quality in ((1, 85), (2, 60), (3, 40)):
            result = compare(capture(BASE, seed, quality=quality))
            self.assertEqual((result["status"], result["action"]), ("unchanged", "reuse"))
            self.assertEqual(result["schema"], fc.SCHEMA)

    def test_offscreen_roi_is_not_a_reason_to_reuse(self):
        # 리뷰 재현: 같은 차량 추가 장면도 ROI가 화면 밖이면 검사 블록 0 → 무변화(재사용)가 아니라 비교 불가.
        offscreen = [[2000, 2000], [2100, 2000], [2100, 2100], [2000, 2100]]
        car = capture(add_dark_car(BASE), 30)
        self.assertEqual(compare(car)["status"], "changed")
        for current in (car, REF):  # 픽셀까지 같은 프레임도 ROI가 없으면 재사용 근거가 아니다
            result = compare(current, offscreen)
            self.assertEqual((result["status"], result["code"], result["action"]),
                             ("uncertain", "no_comparable_roi", "measure"))

    def test_roi_without_any_checkable_block_is_uncertain(self):
        # 화면 안이지만 검사 블록 하나를 채우지 못하는 작은 ROI(여유 확장 없음)도 무변화로 보지 않는다.
        small = [[600, 900], [606, 900], [606, 906], [600, 906]]
        config = fc.ChangeConfig(roi_margin_ratio=0.0)
        result = fc.compare_frames(REF, capture(add_dark_car(BASE), 31), small, config)
        self.assertEqual((result["status"], result["code"]), ("uncertain", "no_comparable_roi"))
        self.assertEqual(result["metrics"]["roi_blocks"], 0)

    def test_moderate_lighting_is_normalized(self):
        self.assertEqual(compare(capture(brightness(BASE, 1.15), 4))["status"], "unchanged")

    def test_large_lighting_change_remeasures(self):
        result = compare(capture(brightness(BASE, 0.45), 5))
        self.assertEqual((result["status"], result["code"], result["action"]),
                         ("uncertain", "lighting_changed", "measure"))

    def test_changes_outside_road_are_ignored(self):
        self.assertEqual(compare(capture(add_outside_changes(BASE), 6))["status"], "unchanged")

    def test_same_change_counts_without_roi(self):
        # ROI가 없으면 전체 화면을 보므로 창문·구름도 변화로 잡힌다(ROI의 역할 확인).
        self.assertEqual(compare(capture(add_outside_changes(BASE), 6), roi=None)["status"], "changed")

    def test_half_frame_shade_alone_is_not_a_change(self):
        result = compare(capture(shade_bottom(BASE), 41))
        self.assertEqual((result["status"], result["action"]), ("unchanged", "reuse"))
        self.assertLessEqual(result["metrics"]["threshold_intensity"], fc.DEFAULT_CONFIG.intensity_cap)

    def test_object_under_half_frame_shade_is_not_buried(self):
        # 그늘이 화면 절반을 덮어 잡음 추정이 커져도 문턱은 상한(40)을 넘지 않아 상자를 잡는다.
        for roi in (ROI, None):
            result = fc.compare_frames(REF, capture(add_box_in_shade(shade_bottom(BASE)), 42), roi)
            self.assertEqual((result["status"], result["action"]), ("changed", "measure"))
            self.assertTrue(any(overlaps(r["bbox"], [520, 1150, 680, 1310]) for r in result["regions"]))

    def test_dark_car_is_located(self):
        result = compare(capture(add_dark_car(BASE), 7))
        self.assertEqual(result["action"], "measure")
        self.assertEqual(len(result["regions"]), 1)  # 차 한 대 = 덩어리 하나
        self.assertTrue(overlaps(result["regions"][0]["bbox"], [260, 930, 520, 1245]))

    def test_low_contrast_silver_car_is_detected(self):
        result = compare(capture(add_silver_car(BASE), 8))
        self.assertEqual(result["status"], "changed")
        self.assertTrue(any(overlaps(r["bbox"], [700, 1000, 950, 1350]) for r in result["regions"]))

    def test_small_far_cone_is_detected(self):
        result = compare(capture(add_far_cone(BASE), 9))
        self.assertEqual(result["status"], "changed")
        self.assertLess(result["regions"][0]["top_pct"], 30)  # 먼 끝(사진 위쪽)

    def test_small_shake_is_compensated(self):
        for seed, dx in ((10, 1), (11, 2), (12, 3)):
            self.assertEqual(compare(capture(shift(BASE, dx), seed))["status"], "unchanged", dx)

    def test_change_is_still_found_under_small_shake(self):
        self.assertEqual(compare(capture(shift(add_far_cone(BASE), 2), 13))["status"], "changed")

    def test_new_content_at_frame_edge_is_ignored(self):
        # ROI가 화면 끝까지 닿을 때(실제 IMG_4777처럼) 흔들림으로 새로 들어온 가장자리 띠는 비교 제외
        current = capture(shift_with_new_edge(BASE, 3), 16)
        self.assertEqual(compare(current, roi=None)["status"], "unchanged")

    def test_clipped_highlights_are_ignored(self):
        sunlit = add_sunlit_curb(BASE)
        reference = capture(sunlit, 0)
        result = fc.compare_frames(reference, capture(brightness(sunlit, 1.12), 17), ROI)
        self.assertEqual(result["status"], "unchanged")
        self.assertGreater(result["metrics"]["excluded_roi_ratio"], 0)

    def test_car_is_still_found_next_to_clipped_highlights(self):
        sunlit = add_sunlit_curb(BASE)
        reference = capture(sunlit, 0)
        current = capture(brightness(add_dark_car(sunlit), 1.12), 18)
        self.assertEqual(fc.compare_frames(reference, current, ROI)["status"], "changed")

    def test_mostly_overexposed_road_remeasures(self):
        white = BASE.copy()
        for y in range(400, H):  # 도로면만 하얗게(정면 햇빛), 벽은 그대로
            lx, rx = _road_edges(y)
            white[y, int(lx):int(rx)] = 252
        result = fc.compare_frames(capture(white, 0), capture(white, 19), ROI)
        self.assertEqual((result["code"], result["action"]), ("overexposed", "measure"))

    def test_large_shift_remeasures(self):
        result = compare(capture(shift(BASE, 6), 14))
        self.assertEqual((result["code"], result["action"]), ("camera_moved", "measure"))

    def test_infrared_switch_remeasures(self):
        result = compare(capture(to_infrared(BASE), 15))
        self.assertEqual((result["code"], result["action"]), ("color_mode_changed", "measure"))

    def test_identical_frame(self):
        result = compare(REF)
        self.assertEqual((result["status"], result["action"]), ("identical", "reuse"))

    def test_size_mismatch_remeasures(self):
        buffer = io.BytesIO()
        Image.open(io.BytesIO(REF)).resize((600, 800)).save(buffer, "JPEG")
        result = compare(buffer.getvalue())
        self.assertEqual((result["code"], result["action"]), ("size_mismatch", "measure"))

    def test_broken_frame_is_skipped(self):
        result = compare(b"not a jpeg")
        self.assertEqual((result["status"], result["action"]), ("invalid", "skip"))
