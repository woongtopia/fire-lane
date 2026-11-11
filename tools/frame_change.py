"""출동 중 CCTV 프레임 변화 감지 — 두 프레임이 '같은 골목 상태'인지 판별하는 눈.

이 모듈은 두 프레임을 비교해 변화 있음/없음/비교 불가만 판별한다.
측정을 다시 돌리고 결과를 확정·기록하는 일(손)은 frame_monitor.py가 맡는다.

설계 원칙
- 비교는 도로 ROI(+여유 폭) 안에서만 한다. 하늘·간판·창문 변화는 통행 폭과 무관하다.
- 폭은 재지 않는다. 잡음은 픽셀 문턱값과 블록 묶기에서 걸러지므로,
  그 뒤에 변화 블록이 하나라도 남으면 변화다.
- 비교할 수 없는 경우(화면 이동·밝기 급변·흑백 전환·과노출·크기 불일치)는
  '변화 없음'으로 넘기지 않고 비교 실패로 돌려준다.

의존성: numpy, Pillow (segment_photo.py와 같음).
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import math
import sys
import time
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageOps

SCHEMA = "firelane.frame-change.v1"
METHOD = "roi-block-diff-v1"

REASONS = {
    "changed": "도로 영역에 변화가 있어 다시 측정합니다.",
    "unchanged": "도로 영역에 변화가 없어 기존 값을 사용합니다.",
    "camera_moved": "카메라 화면이 움직여 비교할 수 없어 다시 측정합니다.",
    "scene_mismatch": "기준 화면과 장면이 크게 달라 다시 측정합니다.",
    "lighting_changed": "밝기가 크게 바뀌어 비교할 수 없어 다시 측정합니다.",
    "color_mode_changed": "컬러/흑백(야간) 모드가 바뀌어 다시 측정합니다.",
    "size_mismatch": "영상 크기가 달라 다시 측정합니다.",
    "overexposed": "도로 영역이 하얗게 날아가 비교할 수 없어 다시 측정합니다.",
    "insufficient_overlap": "정합 뒤 공통으로 보이는 도로 영역이 부족해 다시 측정합니다.",
    "no_comparable_roi": "비교할 도로 영역이 화면 안에 없어 비교할 수 없습니다. ROI를 확인하고 다시 측정합니다.",
    "identical": "이전 프레임과 픽셀까지 같습니다(영상 정지 가능성).",
    "invalid": "프레임을 읽지 못해 이번 프레임은 건너뜁니다.",
}

# status → action. uncertain(판단 불가)은 안전하게 재측정.
ACTIONS = {
    "unchanged": "reuse",
    "changed": "measure",
    "uncertain": "measure",
    "identical": "reuse",
    "invalid": "skip",
}


@dataclass(frozen=True)
class ChangeConfig:
    work_width: int = 480            # 비교용 축소 폭(px). 1200×1600 → 480×640
    blur_radius: float = 1.2         # JPEG 잡음 억제
    roi_margin_ratio: float = 0.04   # ROI를 바깥으로 넓히는 여유(작업 폭 대비). 가려진 도로 끝 대비
    block: int = 8                   # 블록 크기(작업 해상도 px)
    block_roi_coverage: float = 0.3  # 블록이 ROI에 이만큼 걸쳐야 검사
    block_changed_ratio: float = 0.25  # 블록 안 변화 픽셀 비율이 이 이상이면 변화 블록
    noise_k: float = 4.0             # 잡음 수준(σ) × k 를 문턱값으로
    intensity_floor: float = 14.0    # 밝기 차 최소 문턱(0~255)
    gradient_floor: float = 22.0     # 경계 세기 차 최소 문턱 — 은색 차처럼 밝기가 비슷한 물체용
    intensity_cap: float = 40.0      # 밝기 차 문턱 상한 — 화면 절반이 그늘지면 문턱이 74까지 올라
                                     # 그 사이 생긴 물체(밝기 차 30~45)를 잡음으로 묻는 것을 막는다
    max_shift_px: float = 1.5        # 작업 해상도 기준 화면 이동 허용치
    min_peak: float = 0.06           # 위상 상관 최고점이 이보다 낮으면 다른 장면
    gain_range: tuple[float, float] = (0.6, 1.6)
    max_median_shift: float = 45.0   # 전체 밝기 중앙값 변화 허용치
    mono_chroma: float = 4.0         # 평균 채도(최대-최소 채널)가 이보다 낮으면 흑백 모드로 봄
    saturation_level: int = 248      # 이 밝기 이상은 하얗게 날아간 픽셀 — 밝기 보정이 안 되므로 비교에서 뺌
    max_saturated_roi: float = 0.3   # ROI의 이 비율 이상이 날아가면 비교 대신 재측정


DEFAULT_CONFIG = ChangeConfig()


@dataclass
class PreparedFrame:
    gray: np.ndarray        # (h, w) float32, 축소·흐림 적용
    saturated: np.ndarray   # (h, w) bool, 하얗게 날아간 픽셀(흐림 전 기준, 흐림 반경만큼 넓힘)
    chroma: float           # 평균 채도 — 흑백(IR) 전환 감지용
    source_size: tuple[int, int]  # (W, H) 원본
    scale: float            # 작업 폭 / 원본 폭
    digest: str             # 원본 RGB 픽셀의 SHA-256 — 완전 동일 프레임 감지용


# ---------------------------------------------------------------- 입력 준비

def load_rgb(source: Image.Image | bytes | str | Path) -> Image.Image:
    if isinstance(source, Image.Image):
        image = source
    elif isinstance(source, (bytes, bytearray)):
        image = Image.open(io.BytesIO(source))
    else:
        image = Image.open(Path(source))
    image = ImageOps.exif_transpose(image)
    return image.convert("RGB")


def prepare_frame(source: Image.Image | bytes | str | Path,
                  config: ChangeConfig = DEFAULT_CONFIG) -> PreparedFrame:
    rgb = load_rgb(source)
    width, height = rgb.size
    digest = hashlib.sha256(rgb.tobytes()).hexdigest()
    scale = config.work_width / width
    small = rgb.resize((config.work_width, max(1, round(height * scale))),
                       Image.Resampling.BILINEAR, reducing_gap=2.0)
    channels = np.asarray(small, dtype=np.int16)
    chroma = float((channels.max(axis=2) - channels.min(axis=2)).mean())
    small_gray = small.convert("L")
    saturated = _box_dilate(np.asarray(small_gray) >= config.saturation_level,
                            int(np.ceil(2 * config.blur_radius)))
    gray = np.asarray(small_gray.filter(ImageFilter.GaussianBlur(config.blur_radius)), dtype=np.float32)
    return PreparedFrame(gray, saturated, chroma, (width, height), scale, digest)


# ---------------------------------------------------------------- 보조 계산

def _box_dilate(mask: np.ndarray, radius: int) -> np.ndarray:
    """정사각형 팽창. 누적합으로 O(픽셀 수)."""
    if radius <= 0:
        return mask.copy()
    m = mask.astype(np.int32)
    for axis in (0, 1):
        c = np.cumsum(m, axis=axis)
        c = np.concatenate([np.zeros_like(np.take(c, [0], axis=axis)), c], axis=axis)
        n = m.shape[axis]
        hi = np.clip(np.arange(n) + radius + 1, 0, n)
        lo = np.clip(np.arange(n) - radius, 0, n)
        m = (np.take(c, hi, axis=axis) - np.take(c, lo, axis=axis)) > 0
        m = m.astype(np.int32)
    return m.astype(bool)


def _roi_masks(roi: Sequence[Sequence[float]] | np.ndarray | None, prep: PreparedFrame,
               config: ChangeConfig) -> tuple[np.ndarray, np.ndarray]:
    h, w = prep.gray.shape
    if isinstance(roi, np.ndarray):
        if roi.dtype != bool or roi.shape != (h, w):
            raise ValueError("병목 비교 영역과 프레임의 작업 좌표가 다릅니다.")
        # 이미 장애물 쪽으로만 선택했다. 일반 도로 ROI의 여유 폭을 더하면 열린 차도까지 섞인다.
        return roi, roi
    if not roi:
        full = np.ones((h, w), dtype=bool)
        return full, full
    canvas = Image.new("L", (w, h), 0)
    points = [(float(x) * prep.scale, float(y) * prep.scale) for x, y in roi]
    ImageDraw.Draw(canvas).polygon(points, fill=1)
    core = np.asarray(canvas, dtype=bool)
    watch = _box_dilate(core, round(config.roi_margin_ratio * w))
    return core, watch


def _phase_shift(a: np.ndarray, b: np.ndarray) -> tuple[float, float, float]:
    """b가 a에 비해 얼마나 밀렸는지 (dx, dy)와 상관 최고점(0~1)."""
    h, w = a.shape
    window = np.outer(np.hanning(h), np.hanning(w)).astype(np.float32)
    fa = np.fft.fft2((a - a.mean()) * window)
    fb = np.fft.fft2((b - b.mean()) * window)
    cross = fb * np.conj(fa)
    cross /= np.abs(cross) + 1e-9
    corr = np.fft.ifft2(cross).real
    py, px = np.unravel_index(int(np.argmax(corr)), corr.shape)
    peak = float(corr[py, px])

    def refine(c_minus: float, c0: float, c_plus: float) -> float:
        denom = c_minus - 2 * c0 + c_plus
        return 0.0 if abs(denom) < 1e-12 else 0.5 * (c_minus - c_plus) / denom

    dy = py + refine(corr[(py - 1) % h, px], corr[py, px], corr[(py + 1) % h, px])
    dx = px + refine(corr[py, (px - 1) % w], corr[py, px], corr[py, (px + 1) % w])
    if dy > h / 2:
        dy -= h
    if dx > w / 2:
        dx -= w
    return float(dx), float(dy), peak


def _subpixel_shift(a: np.ndarray, dx: float, dy: float) -> np.ndarray:
    """out(y, x) = a(y + dy, x + dx), 쌍선형 보간·가장자리 복제. 바람 흔들림 보정용."""
    h, w = a.shape
    ys = np.clip(np.arange(h, dtype=np.float32) + dy, 0, h - 1)
    xs = np.clip(np.arange(w, dtype=np.float32) + dx, 0, w - 1)
    y0, x0 = np.floor(ys).astype(np.intp), np.floor(xs).astype(np.intp)
    y1, x1 = np.minimum(y0 + 1, h - 1), np.minimum(x0 + 1, w - 1)
    fy, fx = (ys - y0)[:, None], (xs - x0)[None, :]
    top = a[y0][:, x0] * (1 - fx) + a[y0][:, x1] * fx
    bottom = a[y1][:, x0] * (1 - fx) + a[y1][:, x1] * fx
    return (top * (1 - fy) + bottom * fy).astype(np.float32)


def _gradient(a: np.ndarray) -> np.ndarray:
    gx = np.zeros_like(a)
    gy = np.zeros_like(a)
    gx[:, 1:-1] = a[:, 2:] - a[:, :-2]
    gy[1:-1, :] = a[2:, :] - a[:-2, :]
    return np.hypot(gx, gy)


def _block_mean(a: np.ndarray, b: int) -> np.ndarray:
    h, w = a.shape
    ph, pw = (-h) % b, (-w) % b
    padded = np.pad(a.astype(np.float32), ((0, ph), (0, pw)))
    return padded.reshape((h + ph) // b, b, (w + pw) // b, b).mean(axis=(1, 3))


def _components(grid: np.ndarray) -> list[list[tuple[int, int]]]:
    """8방향 연결 덩어리(블록 격자라 작아서 파이썬 BFS로 충분)."""
    seen = np.zeros_like(grid, dtype=bool)
    rows, cols = grid.shape
    found = []
    for sy, sx in zip(*np.nonzero(grid), strict=True):
        if seen[sy, sx]:
            continue
        stack = [(int(sy), int(sx))]
        seen[sy, sx] = True
        cells = []
        while stack:
            y, x = stack.pop()
            cells.append((y, x))
            for dy in (-1, 0, 1):
                for dx in (-1, 0, 1):
                    ny, nx = y + dy, x + dx
                    if 0 <= ny < rows and 0 <= nx < cols and grid[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        stack.append((ny, nx))
        found.append(cells)
    return found


# ---------------------------------------------------------------- 비교 본체

def _result(status: str, code: str, metrics: dict[str, Any] | None = None,
            regions: list[dict[str, Any]] | None = None, **fmt: Any) -> dict[str, Any]:
    return {
        "schema": SCHEMA,
        "method": METHOD,
        "status": status,
        "action": ACTIONS[status],
        "code": code,
        "reason": REASONS[code].format(**fmt),
        "metrics": metrics or {},
        "regions": regions or [],
    }


def compare_prepared(reference: PreparedFrame, current: PreparedFrame,
                     roi: Sequence[Sequence[float]] | np.ndarray | None = None,
                     config: ChangeConfig = DEFAULT_CONFIG,
                     debug: dict[str, Any] | None = None) -> dict[str, Any]:
    if reference.source_size != current.source_size:
        return _result("uncertain", "size_mismatch",
                       {"reference_size": reference.source_size, "current_size": current.source_size})
    if roi is not None and not _roi_masks(roi, current, config)[0].any():
        # 화면 밖 ROI: 비교하지 못한 것을 '변화 없음'(기존 폭 재사용) 근거로 쓰지 않는다.
        return _result("uncertain", "no_comparable_roi", {"roi_blocks": 0})
    if reference.digest == current.digest:
        return _result("identical", "identical")

    metrics: dict[str, Any] = {}

    # 1) 흑백(IR) 전환: 야간 CCTV는 컬러↔흑백이 바뀌면 밝기 분포가 통째로 달라진다.
    ref_mono = reference.chroma < config.mono_chroma
    cur_mono = current.chroma < config.mono_chroma
    metrics["chroma"] = [round(reference.chroma, 2), round(current.chroma, 2)]
    if ref_mono != cur_mono:
        return _result("uncertain", "color_mode_changed", metrics)

    # 2) 화면 이동(흔들림·PTZ 회전)과 장면 일치도
    dx, dy, peak = _phase_shift(reference.gray, current.gray)
    metrics.update(shift_px=[round(dx, 2), round(dy, 2)], correlation_peak=round(peak, 3))
    if peak < config.min_peak:
        return _result("uncertain", "scene_mismatch", metrics)
    if max(abs(dx), abs(dy)) > config.max_shift_px:
        return _result("uncertain", "camera_moved", metrics)
    # 허용치 안의 작은 흔들림은 되돌려 맞춘 뒤 비교한다(안 맞추면 경계선마다 변화로 잡힘).
    h, w = current.gray.shape
    comparable = np.ones((h, w), dtype=bool)
    if max(abs(dx), abs(dy)) > 0.1:
        aligned = _subpixel_shift(current.gray, dx, dy)
        cur_saturated = _subpixel_shift(current.saturated.astype(np.float32), dx, dy) > 0.01
        # 화면이 밀리면 가장자리에 새 내용이 들어온다. 그 띠는 비교할 원본이 없으므로 뺀다.
        bx, by = int(np.ceil(abs(dx))) + 2, int(np.ceil(abs(dy))) + 2
        comparable[:, :bx] = comparable[:, w - bx:] = False
        comparable[:by, :] = comparable[h - by:, :] = False
    else:
        aligned, cur_saturated = current.gray, current.saturated
    # 하얗게 날아간 픽셀은 밝기 보정으로 맞출 수 없으니 비교에서 뺀다.
    comparable &= ~(reference.saturated | cur_saturated)

    return _compare_aligned(reference, current, aligned, cur_saturated, comparable,
                            roi, config, debug, metrics)


def compare_aligned_prepared(reference: PreparedFrame, current: PreparedFrame,
                             roi: Sequence[Sequence[float]] | None = None,
                             config: ChangeConfig = DEFAULT_CONFIG,
                             debug: dict[str, Any] | None = None, *,
                             valid_mask: np.ndarray,
                             photometric_mask: np.ndarray) -> dict[str, Any]:
    """검증된 공통 기준 좌표의 프레임만 비교한다.

    호출자는 정합 성공을 먼저 확인해야 한다. 실패 프레임을 여기로 전달하지 않는다.
    valid_mask는 양쪽 프레임의 실제 겹침, photometric_mask는 고정 배경이다.
    ROI/regions/debug 모두 공통 기준 사진 좌표이며 현재 원본 사진 좌표가 아니다.
    """
    if reference.source_size != current.source_size or reference.gray.shape != current.gray.shape:
        return _result("uncertain", "size_mismatch")
    shape = reference.gray.shape
    if valid_mask.shape != shape or photometric_mask.shape != shape:
        raise ValueError("정합·고정 배경 마스크의 크기가 프레임과 다릅니다.")
    metrics = {"coordinate_space": "registered_reference", "chroma": [
        round(reference.chroma, 2), round(current.chroma, 2)]}
    if (reference.chroma < config.mono_chroma) != (current.chroma < config.mono_chroma):
        return _result("uncertain", "color_mode_changed", metrics)
    comparable = valid_mask.astype(bool) & ~(reference.saturated | current.saturated)
    photo = photometric_mask.astype(bool) & comparable
    if int(photo.sum()) < 256:
        return _result("uncertain", "scene_mismatch", metrics)
    core, _ = _roi_masks(roi, current, config)
    overlap_loss = float((core & ~valid_mask.astype(bool)).sum()) / max(float(core.sum()), 1.0)
    if not core.any() or overlap_loss > config.max_saturated_roi:
        return _result("uncertain", "insufficient_overlap", metrics)
    if reference.digest == current.digest:
        return _result("identical", "identical", metrics)
    return _compare_aligned(reference, current, current.gray, current.saturated,
                            comparable, roi, config, debug, metrics,
                            photometric_mask=photometric_mask)


def _compare_aligned(reference: PreparedFrame, current: PreparedFrame,
                     aligned: np.ndarray, cur_saturated: np.ndarray,
                     comparable: np.ndarray, roi, config, debug, metrics,
                     photometric_mask: np.ndarray | None = None) -> dict[str, Any]:
    # 고정 배경이 주어지면 움직이는 차량이 밝기/잡음 기준에 섞이지 않도록 한다.
    photo = None if photometric_mask is None else (photometric_mask.astype(bool) & comparable)
    if photo is not None and int(photo.sum()) < 256:
        return _result("uncertain", "scene_mismatch", metrics)
    ref_samples = reference.gray if photo is None else reference.gray[photo]
    cur_samples = aligned if photo is None else aligned[photo]
    rp10, rp50, rp90 = np.percentile(ref_samples, [10, 50, 90])
    cp10, cp50, cp90 = np.percentile(cur_samples, [10, 50, 90])
    gain = float((rp90 - rp10) / max(cp90 - cp10, 1e-3))
    metrics.update(gain=round(gain, 3), median_shift=round(float(cp50 - rp50), 1))
    if not (config.gain_range[0] <= gain <= config.gain_range[1]) or \
            abs(cp50 - rp50) > config.max_median_shift:
        return _result("uncertain", "lighting_changed", metrics)
    cur = (aligned - cp50) * gain + rp50
    ref = reference.gray

    # 4) 변화 픽셀: 밝기 차 또는 경계 세기 차. 문턱은 이번 프레임 쌍의 잡음 수준에 맞춘다.
    d_int = np.abs(ref - cur)
    d_grad = np.abs(_gradient(ref) - _gradient(cur))
    sigma_int = 1.4826 * float(np.median(d_int if photo is None else d_int[photo]))
    sigma_grad = 1.4826 * float(np.median(d_grad if photo is None else d_grad[photo]))
    t_int = min(config.intensity_cap, max(config.intensity_floor, config.noise_k * sigma_int))
    t_grad = max(config.gradient_floor, config.noise_k * sigma_grad)
    metrics.update(threshold_intensity=round(t_int, 1), threshold_gradient=round(t_grad, 1))

    core, watch = _roi_masks(roi, current, config)
    excluded_roi = float((core & ~comparable).sum()) / max(float(core.sum()), 1.0)
    metrics["excluded_roi_ratio"] = round(excluded_roi, 3)
    if excluded_roi > config.max_saturated_roi:
        return _result("uncertain", "overexposed", metrics)
    watch_valid = watch & comparable
    changed_px = ((d_int > t_int) | (d_grad > t_grad)) & watch_valid

    # 5) 블록 단위로 묶어 점 잡음 제거
    b = config.block
    watch_cov = _block_mean(watch_valid, b)   # 비교 가능한 감시 픽셀 기준
    changed_ratio = _block_mean(changed_px, b) / np.maximum(watch_cov, 1e-6)
    watch_blocks = watch_cov >= config.block_roi_coverage
    changed_blocks = watch_blocks & (changed_ratio >= config.block_changed_ratio)
    metrics.update(roi_blocks=int(watch_blocks.sum()), changed_blocks=int(changed_blocks.sum()))
    if not watch_blocks.any():
        # 검사할 블록이 하나도 없으면 무변화가 아니라 비교 불가다.
        return _result("uncertain", "no_comparable_roi", metrics)

    # 6) 변화 블록이 하나라도 있으면 변화. 위치는 기록·디버그용으로만 남긴다.
    width_px, height_px = current.source_size
    regions = []
    for cells in _components(changed_blocks):
        ys = np.array([c[0] for c in cells])
        xs = np.array([c[1] for c in cells])
        x0, x1 = xs.min() * b / current.scale, (xs.max() + 1) * b / current.scale
        y0, y1 = ys.min() * b / current.scale, (ys.max() + 1) * b / current.scale
        regions.append({
            "bbox": [round(x0), round(y0), min(round(x1), width_px), min(round(y1), height_px)],
            "blocks": len(cells),
            "top_pct": round(float(100 * y0 / height_px), 1),
        })
    regions.sort(key=lambda r: -r["blocks"])

    if debug is not None:
        debug.update(changed_px=changed_px, changed_blocks=changed_blocks,
                     core=core, watch=watch, excluded=watch & ~comparable,
                     block=b, scale=current.scale,
                     # 단계별 중간값(설명·튜닝용)
                     ref_gray=ref, cur_gray=cur, d_int=d_int, d_grad=d_grad,
                     t_int=t_int, t_grad=t_grad, raw_changed=(d_int > t_int) | (d_grad > t_grad),
                     block_ratio=changed_ratio, watch_blocks=watch_blocks)

    if regions:
        return _result("changed", "changed", metrics, regions)
    return _result("unchanged", "unchanged", metrics, regions)


def _preview_labels(preview: dict, source_size: tuple[int, int]) -> np.ndarray:
    """segmentation_preview.schema.json의 행 우선 RLE. 원본 해상도까지 늘리지 않는다."""
    source_width, source_height = source_size
    mask = preview["mask"]
    width, height = mask["width"], mask["height"]
    if (type(width) is not int or type(height) is not int
            or not 0 < width <= min(source_width, 1024) or not 0 < height <= min(source_height, 1024)
            or preview["labels"][0] != "road"):
        raise ValueError("분할 마스크의 크기 또는 도로 라벨이 올바르지 않습니다.")
    runs = np.asarray(mask["runs"])
    if (runs.ndim != 2 or runs.shape[1] != 2 or not 0 < len(runs) <= width * height
            or runs.dtype.kind not in "iu" or np.any(runs[:, 0] < 0)
            or np.any(runs[:, 0] >= len(preview["labels"])) or np.any(runs[:, 1] <= 0)
            or np.any(runs[:, 1] > width * height) or runs[:, 1].sum() != width * height):
        raise ValueError("분할 마스크의 길이 또는 라벨이 올바르지 않습니다.")
    return np.repeat(runs[:, 0].astype(np.int32), runs[:, 1]).reshape(height, width)


def _bottleneck_edges(measurement: dict, source_size: tuple[int, int], labels: np.ndarray):
    """분할 좌표에서 실제 장애물에 걸린 통로 양 끝을 구한다. ROI 자체의 끝은 제외한다."""
    height, width = labels.shape
    source_width, source_height = source_size
    scan, bottleneck = measurement["scan"], measurement["bottleneck"]
    row, other = bottleneck["mask_y"], bottleneck["mask_y_other"]
    rows = [row] if other is None else [row, other]
    if (bottleneck["kind"] != ("row" if other is None else "row_overlap")
            or any(type(y) is not int or not 0 <= scan["mask_y_start"] <= y <= scan["mask_y_end"] < height for y in rows)
            or (other is not None and abs(row - other) != 1)):
        raise ValueError("병목의 분할 행을 확인할 수 없습니다.")
    left, right = bottleneck["reference_line"]
    start, end = bottleneck["free_line"]
    if (not all(math.isclose(p["y"] * height / source_height, row + .5, abs_tol=1e-7)
                for p in (left, right, start, end))
            or not 0 <= left["x"] <= start["x"] < end["x"] <= right["x"] <= source_width):
        raise ValueError("측정 단면과 남은 통로가 일치하지 않습니다.")
    # 겹침 병목은 두 행의 교집합을 더 넓은 쪽 단면에 투영한다. 좁은 쪽 ROI 끝은 장애물이 아니다.
    tl, tr, br, bl = scan["roi_points"]
    fractions = [((y + .5) * source_height / height - tl["y"]) / (bl["y"] - tl["y"]) for y in rows]
    limits = (max(tl["x"] + t * (bl["x"] - tl["x"]) for t in fractions),
              min(tr["x"] + t * (br["x"] - tr["x"]) for t in fractions))
    ref_edges = (tl["x"] + fractions[0] * (bl["x"] - tl["x"]), tr["x"] + fractions[0] * (br["x"] - tr["x"]))
    if (not all(math.isclose(p["x"], expected, abs_tol=1e-7) for p, expected in zip((left, right), ref_edges, strict=True))
            or start["x"] < limits[0] - 1e-7 or end["x"] > limits[1] + 1e-7):
        raise ValueError("병목이 저장된 도로 영역을 벗어납니다.")
    scale = width / source_width
    free_start, free_end = start["x"] * scale, end["x"] * scale
    if np.any(labels[rows, math.floor(free_start + 1e-7):math.ceil(free_end - 1e-7)] != 0):
        raise ValueError("저장된 통로와 도로 라벨이 일치하지 않습니다.")
    edges = []
    for is_left, edge, limit in ((True, free_start, limits[0] * scale), (False, free_end, limits[1] * scale)):
        if math.isclose(edge, limit, abs_tol=1e-7):
            continue
        if not math.isclose(edge, round(edge), abs_tol=1e-7):
            raise ValueError("통로 경계가 분할 셀과 일치하지 않습니다.")
        edges.append((round(edge), limit, is_left))
    return rows, edges


def _obstruction_mask(reference, config, labels, rows, edge, limit, is_left):
    """병목 가장자리와 붙어 있는 같은 라벨만 남긴다. 비교 여유는 장애물 쪽으로만 적용한다."""
    height, width = labels.shape
    source_width, source_height = reference.source_size
    margin = config.roi_margin_ratio * source_width
    radius_x, radius_y = math.ceil(margin * width / source_width), math.ceil(margin * height / source_height)
    seed = edge - 1 if is_left else edge
    x0 = max(math.floor(limit), edge - radius_x) if is_left else edge
    x1 = edge if is_left else min(math.ceil(limit), edge + radius_x)
    y0, y1 = max(0, min(rows) - radius_y), min(height, max(rows) + radius_y + 1)
    region = labels[y0:y1, x0:x1]
    selected = np.zeros(region.shape, dtype=bool)
    for y in rows:
        label = labels[y, seed]
        if label != 0:
            component = Image.fromarray((region == label).astype(np.uint8)).copy()
            ImageDraw.floodfill(component, (seed - x0, y - y0), 2)
            selected |= np.asarray(component) == 2
    if not selected.any():
        raise ValueError("통로에 붙어 있는 이전 장애물의 분할 근거가 없습니다.")
    full = np.zeros((height, width), dtype=np.uint8)
    full[y0:y1, x0:x1] = selected
    target = Image.fromarray(full).resize(reference.gray.shape[::-1], Image.Resampling.NEAREST)
    return np.asarray(target, dtype=bool)


def compare_bottleneck(reference: bytes, current: bytes, measurement: dict, preview: dict,
                       config: ChangeConfig = DEFAULT_CONFIG) -> dict[str, Any]:
    ref, cur = prepare_frame(reference, config), prepare_frame(current, config)
    if ref.source_size != cur.source_size:
        return _result("uncertain", "size_mismatch")
    try:
        source = preview["source"]
        if (source["sha256"] != hashlib.sha256(reference).hexdigest() or measurement["source"] != source
                or (source["width"], source["height"]) != ref.source_size
                or measurement["schema"] != "firelane.photo-width.v2" or measurement["status"] != "estimated"
                or measurement["method"] != "connected-road-minimum-v1"):
            return _result("uncertain", "no_comparable_roi")
        labels = _preview_labels(preview, ref.source_size)
        rows, edges = _bottleneck_edges(measurement, ref.source_size, labels)
        masks = [_obstruction_mask(ref, config, labels, rows, *edge) for edge in edges]
    except (KeyError, TypeError, ValueError, IndexError, ArithmeticError):
        return _result("uncertain", "no_comparable_roi")
    result = _result("uncertain", "no_comparable_roi")
    for mask in masks:
        result = compare_prepared(ref, cur, mask, config)
        if result["action"] != "reuse":
            return result
    return result


def compare_frames(reference: Image.Image | bytes | str | Path,
                   current: Image.Image | bytes | str | Path,
                   roi: Sequence[Sequence[float]] | None = None,
                   config: ChangeConfig = DEFAULT_CONFIG) -> dict[str, Any]:
    started = time.perf_counter()
    try:
        ref = prepare_frame(reference, config)
        cur = prepare_frame(current, config)
    except (OSError, ValueError) as exc:
        result = _result("invalid", "invalid", {"error": str(exc)})
    else:
        result = compare_prepared(ref, cur, roi, config)
    result["metrics"]["elapsed_ms"] = round(1000 * (time.perf_counter() - started), 1)
    return result


# ---------------------------------------------------------------- 디버그 그림·CLI

def save_debug_overlay(reference: Image.Image | bytes | str | Path,
                       current: Image.Image | bytes | str | Path,
                       roi: Sequence[Sequence[float]] | None,
                       output: str | Path,
                       config: ChangeConfig = DEFAULT_CONFIG) -> dict[str, Any]:
    """현재 프레임 위에 ROI(초록)·감시 여유(노랑)·변화 블록(빨강)·비교 제외(파랑)를 그린 PNG."""
    ref, cur = prepare_frame(reference, config), prepare_frame(current, config)
    debug: dict[str, Any] = {}
    result = compare_prepared(ref, cur, roi, config, debug)
    base = load_rgb(current).resize(cur.gray.shape[::-1], Image.Resampling.BILINEAR)
    canvas = np.asarray(base, dtype=np.float32).copy()
    if debug:
        b = debug["block"]
        h, w = cur.gray.shape
        blocks = np.kron(debug["changed_blocks"], np.ones((b, b), dtype=bool))[:h, :w]
        watch_edge = _box_dilate(debug["watch"], 1) & ~debug["watch"]
        canvas[debug["excluded"]] = canvas[debug["excluded"]] * 0.5 + np.array([60, 140, 230]) * 0.5
        canvas[blocks] = canvas[blocks] * 0.45 + np.array([230, 40, 40]) * 0.55
        canvas[watch_edge] = [240, 200, 40]
        core_edge = _box_dilate(debug["core"], 1) & ~debug["core"]
        canvas[core_edge] = [40, 200, 90]
    overlay = Image.fromarray(canvas.clip(0, 255).astype(np.uint8))
    draw = ImageDraw.Draw(overlay)
    for region in result["regions"]:
        x0, y0, x1, y1 = (v * cur.scale for v in region["bbox"])
        draw.rectangle([x0 - 3, y0 - 3, x1 + 3, y1 + 3], outline=(230, 30, 30), width=2)
    overlay.save(output)
    return result


def parse_roi(text: str | None) -> list[list[float]] | None:
    if not text:
        return None
    return [[float(v) for v in pair.split(",")] for pair in text.split(";") if pair.strip()]


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="두 프레임의 도로 영역 변화를 비교합니다.")
    parser.add_argument("--reference", required=True, help="마지막 측정에 쓴 프레임")
    parser.add_argument("--current", required=True, help="새로 받은 프레임")
    parser.add_argument("--roi", help='원본 px 다각형 "x,y;x,y;..." (생략 시 전체 화면)')
    parser.add_argument("--debug-png", help="변화 블록을 그린 PNG 저장 경로")
    args = parser.parse_args(argv)
    for label, path in (("--reference", args.reference), ("--current", args.current)):
        if not Path(path).is_file():
            sys.stderr.write(f"파일을 찾을 수 없습니다({label}): {path}\n")
            return 2
    roi = parse_roi(args.roi)
    if args.debug_png:
        result = save_debug_overlay(args.reference, args.current, roi, args.debug_png)
    else:
        result = compare_frames(args.reference, args.current, roi)
    json.dump(result, sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
