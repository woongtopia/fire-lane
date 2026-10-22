"""출동 중 카메라 한 대의 프레임을 받아 측정·확정·표시값을 관리하는 손.

frame_change(눈)는 두 프레임이 같은지만 판별한다. 이 모듈은 그 판별을 받아
- 언제 통행 폭을 다시 잴지 정하고(측정 함수는 밖에서 끼워 넣는다),
- 새 측정값을 바로 믿지 않고 '확인 중' 후보로 두었다가 다음 프레임에서 확정하거나 버리고,
- 지도에 낼 값(확정·확인 중·없음)과 그 사유를 정하고,
- 프레임마다 무슨 일이 있었는지 기록한다.

PLAN #96 규칙
- 측정에 성공한 사진·결과만 기준으로 삼는다.
- 미도착·무변화·비교 실패·재분석 실패를 구분해 기록한다.
- 변화 뒤 측정이 실패하면 과거 성공값을 현재 통과값으로 내지 않는다(null + 사유).
- 영상이 멈추거나 프레임이 안 오면, 확인이 끊긴 지 stale_after_seconds가 지난 값은 내지 않는다.

출동 단위: CameraMonitor는 출동 한 건·카메라 한 대마다 새로 만든다.
지난 출동의 사진·결과는 비교 기준으로 쓰지 않는다.

팀 결정 대기(설정값으로 둠)
- confirm_frames: 새 측정값을 확정하기 전에 '변화 없음'을 몇 프레임 더 볼지(기본 1, 0이면 즉시 확정).
- 확인 중 표시값: 이전 확정값과 후보값 중 좁은 쪽(나쁜 소식은 바로, 좋은 소식은 확인 뒤).
"""

from __future__ import annotations

import argparse
import importlib
import json
import sys
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import frame_change as fc
from PIL import Image

FrameSource = Image.Image | bytes | str | Path

# 비교 결과(PLAN #96 분류) — 프레임마다 하나
COMPARISON_LABELS = {
    "first": "첫 프레임",
    "unchanged": "무변화",
    "changed": "변화",
    "comparison_failed": "비교 실패",
    "same_frame": "동일 프레임(새 정보 없음)",
    "no_frame": "미도착",
}
# 그 결과로 한 일
OUTCOME_LABELS = {
    "reused": "기존 확정값 유지",
    "candidate": "새 측정값을 후보로 둠",
    "pending": "후보 확인 중",
    "confirmed": "후보 확정",
    "released": "후보 해제(원래 장면으로 돌아옴)",
    "refreshed": "주기 재측정으로 확정값 갱신",
    "refresh_failed": "주기 재측정 실패(장면은 그대로라 확정값 유지)",
    "analysis_failed": "재분석 실패",
    "skipped": "처리 안 함",
}
# 비교 실패 중 '구도가 바뀐 것 같은' 경우 — ROI를 사람이 다시 확인해야 한다
LAYOUT_CODES = {"camera_moved", "scene_mismatch", "size_mismatch", "no_comparable_roi"}


class MeasurementError(Exception):
    """측정 함수가 결과를 내지 못했을 때."""


@dataclass
class Measurement:
    width_m: float | None              # 통로 최소 폭(m). 산출 불가·모의 측정이면 None
    detail: Any = None                 # 원본 측정 결과(예: firelane.photo-width JSON)
    roi: list[list[float]] | None = None   # 측정이 쓴 ROI(원본 px). 고정 ROI가 없으면 비교에 씀
    unavailable_reason: str | None = None  # 측정은 됐지만 폭을 낼 수 없는 사유(산출 불가)


MeasureFn = Callable[[FrameSource, "list[list[float]] | None"], Measurement]


@dataclass
class _Ref:
    """측정을 마친 프레임과 그 결과(확정값 또는 후보)."""
    frame: fc.PreparedFrame
    captured_at: float
    width_m: float | None
    detail: Any
    roi: list[list[float]] | None = None
    unavailable_reason: str | None = None

    @classmethod
    def of(cls, frame: fc.PreparedFrame, captured_at: float, m: Measurement) -> _Ref:
        return cls(frame, captured_at, m.width_m, m.detail, m.roi, m.unavailable_reason)


class CameraMonitor:
    def __init__(self, camera_id: str, measure: MeasureFn,
                 roi: Sequence[Sequence[float]] | None = None, *,
                 config: fc.ChangeConfig = fc.DEFAULT_CONFIG,
                 confirm_frames: int = 1,
                 max_reuse_seconds: float = 30.0,
                 stale_after_seconds: float = 15.0,
                 review_after_seconds: float = 30.0) -> None:
        self.camera_id = camera_id
        self.measure = measure
        # 고정 ROI(카메라별로 사람이 확인한 도로 경계). 없으면 각 측정 결과의 ROI로 비교한다.
        self.roi = [list(map(float, p)) for p in roi] if roi else None
        self.config = config
        self.confirm_frames = confirm_frames
        self.max_reuse_seconds = max_reuse_seconds
        self.stale_after_seconds = stale_after_seconds
        self.review_after_seconds = review_after_seconds

        self.confirmed: _Ref | None = None
        self.verified_at: float | None = None      # 확정값이 '변화 없음'으로 마지막 확인된 시각
        self.candidate: _Ref | None = None
        self.candidate_unchanged = 0
        self.candidate_since: float | None = None  # 확인 중이 시작된 시각(후보가 바뀌어도 유지)
        self.blocked_reason: str | None = None     # 현재값을 낼 수 없는 사유(재분석 실패 등)
        # 사람이 봐야 할 사유는 두 갈래로 따로 둔다. 일시적인 '확인 중이 길다' 경고가
        # 사람이 확인해야 하는 ROI 재확인 사유를 덮거나 확정 때 함께 지우지 않게 한다.
        self.roi_review: str | None = None         # 구도 변경 의심 — acknowledge_roi_review()로만 해제
        self.pending_review: str | None = None     # 확인 중이 오래 감 — 확정·해제되면 사라짐
        self.fresh_at: float | None = None         # 새 정보를 마지막으로 얻은 시각
        self.last_digest: str | None = None
        self.same_streak = 0
        self.missing_streak = 0
        self.measure_count = 0
        self.history: list[dict[str, Any]] = []

    # ------------------------------------------------------------ 입력

    def observe(self, frame: FrameSource, captured_at: float) -> dict[str, Any]:
        """새 프레임 하나를 처리하고 기록 한 줄을 돌려준다."""
        started = time.perf_counter()
        self.missing_streak = 0
        record: dict[str, Any] = {"camera_id": self.camera_id, "captured_at": captured_at,
                                  "measured": False}
        try:
            prepared = fc.prepare_frame(frame, self.config)
        except (OSError, ValueError) as exc:
            record.update(comparison="comparison_failed", code="invalid", outcome="skipped",
                          error=str(exc))
            return self._finish(record, captured_at, started)

        if prepared.digest == self.last_digest:
            # 픽셀까지 같은 프레임: 새 정보가 아니므로 확인 시각을 늘리지 않는다(영상 정지 대비).
            self.same_streak += 1
            record.update(comparison="same_frame", code="identical", outcome="skipped")
            return self._finish(record, captured_at, started)
        self.same_streak = 0
        self.last_digest = prepared.digest

        if self.confirmed is None and self.candidate is None:
            record.update(comparison="first", code="no_reference")
            self._measure_into_candidate(frame, prepared, captured_at, record)
        elif self.candidate is not None:
            self._observe_pending(frame, prepared, captured_at, record)
        else:
            self._observe_confirmed(frame, prepared, captured_at, record)

        if self.candidate is not None and self.candidate_since is not None and \
                captured_at - self.candidate_since >= self.review_after_seconds:
            self.pending_review = f"변화가 {self.review_after_seconds:.0f}초 넘게 확정되지 않습니다."
        return self._finish(record, captured_at, started)

    def missing(self, now: float) -> dict[str, Any]:
        """주기 안에 프레임이 오지 않았을 때 호출(미도착)."""
        self.missing_streak += 1
        record = {"camera_id": self.camera_id, "captured_at": now, "measured": False,
                  "comparison": "no_frame", "code": "no_frame", "outcome": "skipped"}
        return self._finish(record, now, time.perf_counter())

    @property
    def needs_review(self) -> str | None:
        """사람이 봐야 할 사유. ROI 재확인이 있으면 함께 보여 준다."""
        reasons = [r for r in (self.roi_review, self.pending_review) if r]
        return " / ".join(reasons) if reasons else None

    def acknowledge_roi_review(self) -> None:
        """사람이 ROI(카메라 구도)를 다시 확인했을 때만 부른다."""
        self.roi_review = None

    # ------------------------------------------------------------ 출력

    def published(self, now: float) -> dict[str, Any]:
        """지금 지도에 낼 값. status: confirmed(확정) · pending(확인 중) · unavailable(없음)."""
        base = {
            "camera_id": self.camera_id,
            "at": now,
            "confirmed_width_m": self.confirmed.width_m if self.confirmed else None,
            "candidate_width_m": self.candidate.width_m if self.candidate else None,
            "measured_at": self.confirmed.captured_at if self.confirmed else None,
            "verified_at": self.verified_at,
            "needs_review": self.needs_review,
        }

        def unavailable(reason: str) -> dict[str, Any]:
            return {**base, "status": "unavailable", "width_m": None, "reason": reason}

        if self.blocked_reason:
            return unavailable(self.blocked_reason)
        if self.confirmed is None and self.candidate is None:
            return unavailable("아직 측정한 값이 없습니다." if self.fresh_at is not None
                               else "프레임이 아직 도착하지 않았습니다.")
        if self.fresh_at is None or now - self.fresh_at > self.stale_after_seconds:
            gap = now - (self.fresh_at or now)
            if self.same_streak:
                return unavailable(f"영상 정지 의심: {gap:.0f}초 동안 같은 화면만 왔습니다.")
            return unavailable(f"프레임 미도착: {gap:.0f}초 동안 새 프레임이 없습니다.")
        if self.candidate is not None:
            # 나쁜 소식은 바로, 좋은 소식은 확인 뒤: 후보와 확정값 중 좁은 쪽. 후보가 폭을 못 내면 숫자 없음.
            width = self.candidate.width_m
            if width is not None and self.confirmed is not None and self.confirmed.width_m is not None:
                width = min(width, self.confirmed.width_m)
            reason = "변화 감지 · 확인 중" if self.confirmed else "첫 측정 · 확인 중"
            if self.candidate.unavailable_reason:
                reason += f" (새 사진 산출 불가: {self.candidate.unavailable_reason})"
            return {**base, "status": "pending", "width_m": width, "reason": reason}
        if self.confirmed.unavailable_reason:
            return unavailable(f"산출 불가: {self.confirmed.unavailable_reason}")
        return {**base, "status": "confirmed", "width_m": self.confirmed.width_m,
                "reason": "변화 없음 확인" if self.verified_at != self.confirmed.captured_at
                else "측정 확정"}

    # ------------------------------------------------------------ 내부 처리

    def _compare(self, reference: _Ref, current: fc.PreparedFrame) -> dict[str, Any]:
        roi = self.roi or reference.roi
        return fc.compare_prepared(reference.frame, current, roi, self.config)

    def _run_measure(self, frame: FrameSource, record: dict[str, Any]) -> Measurement | None:
        self.measure_count += 1
        record["measured"] = True
        try:
            result = self.measure(frame, self.roi)
        except Exception as exc:  # noqa: BLE001 — 측정 쪽 어떤 실패든 '재분석 실패'로 기록
            record["error"] = f"{type(exc).__name__}: {exc}"
            return None
        if result is None:
            record["error"] = "측정 결과 없음"
            return None
        record["width_m"] = result.width_m
        return result

    def _measure_into_candidate(self, frame: FrameSource, prepared: fc.PreparedFrame,
                                captured_at: float, record: dict[str, Any]) -> None:
        result = self._run_measure(frame, record)
        if result is None:
            # 변화(또는 첫 프레임) 뒤 측정 실패: 과거 값을 현재값으로 내지 않는다.
            self.blocked_reason = "재분석 실패: 변화가 감지됐지만 통행 폭을 다시 재지 못했습니다."
            self.candidate = None
            record["outcome"] = "analysis_failed"
            return
        self.blocked_reason = None
        self.fresh_at = captured_at
        ref = _Ref.of(prepared, captured_at, result)
        if self.confirm_frames <= 0:
            self._confirm(ref, captured_at)
            record["outcome"] = "confirmed"
            return
        if self.candidate_since is None:
            self.candidate_since = captured_at
        self.candidate = ref
        self.candidate_unchanged = 0
        record["outcome"] = "candidate"

    def _confirm(self, ref: _Ref, verified_at: float) -> None:
        self.confirmed = ref
        self.verified_at = verified_at
        self.candidate = None
        self.candidate_unchanged = 0
        self.candidate_since = None
        self.pending_review = None

    def _observe_pending(self, frame: FrameSource, prepared: fc.PreparedFrame,
                         captured_at: float, record: dict[str, Any]) -> None:
        assert self.candidate is not None
        vs_candidate = self._compare(self.candidate, prepared)
        record["code"] = vs_candidate["code"]
        if vs_candidate["status"] == "unchanged":
            # 후보 프레임과 같다 = 그 상태가 유지되고 있다(지나가는 차가 아니었다).
            record["comparison"] = "unchanged"
            self.fresh_at = captured_at
            self.candidate_unchanged += 1
            if self.candidate_unchanged >= self.confirm_frames:
                self._confirm(self.candidate, captured_at)
                record["outcome"] = "confirmed"
            else:
                record["outcome"] = "pending"
            return
        if self.confirmed is not None:
            vs_confirmed = self._compare(self.confirmed, prepared)
            if vs_confirmed["status"] == "unchanged":
                # 확정 때 장면으로 돌아왔다 = 후보는 지나가던 물체였다. 다시 잴 필요 없음.
                record.update(comparison="unchanged", code=vs_confirmed["code"], outcome="released")
                self.candidate = None
                self.candidate_unchanged = 0
                self.candidate_since = None
                self.pending_review = None
                self.verified_at = captured_at
                self.fresh_at = captured_at
                return
        record["comparison"] = self._comparison_name(vs_candidate)
        self._note_layout(vs_candidate)
        self._measure_into_candidate(frame, prepared, captured_at, record)

    def _observe_confirmed(self, frame: FrameSource, prepared: fc.PreparedFrame,
                           captured_at: float, record: dict[str, Any]) -> None:
        assert self.confirmed is not None
        result = self._compare(self.confirmed, prepared)
        record["code"] = result["code"]
        record["comparison"] = self._comparison_name(result)
        if result["status"] == "unchanged":
            self.blocked_reason = None
            self.candidate_since = None
            self.fresh_at = captured_at
            if captured_at - self.confirmed.captured_at >= self.max_reuse_seconds:
                measured = self._run_measure(frame, record)
                if measured is None:
                    # 장면은 그대로라는 게 방금 확인됐으므로 확정값을 유지한다(변화 뒤 실패와 다름).
                    self.verified_at = captured_at
                    record["outcome"] = "refresh_failed"
                else:
                    self._confirm(_Ref.of(prepared, captured_at, measured), captured_at)
                    record["outcome"] = "refreshed"
                return
            self.verified_at = captured_at
            record["outcome"] = "reused"
            return
        self._note_layout(result)
        self._measure_into_candidate(frame, prepared, captured_at, record)

    @staticmethod
    def _comparison_name(result: dict[str, Any]) -> str:
        if result["status"] == "changed":
            return "changed"
        if result["status"] == "unchanged":
            return "unchanged"
        return "comparison_failed"

    def _note_layout(self, result: dict[str, Any]) -> None:
        if result["code"] in LAYOUT_CODES:
            self.roi_review = "구도 변경 의심: ROI를 다시 확인해야 합니다."

    def _finish(self, record: dict[str, Any], now: float, started: float) -> dict[str, Any]:
        record["published"] = self.published(now)
        record["elapsed_ms"] = round(1000 * (time.perf_counter() - started), 1)
        self.history.append(record)
        return record


# ---------------------------------------------------------------- 측정 함수 연결

def dry_measure(frame: FrameSource, roi: Any) -> Measurement:
    """모의 측정: 폭은 None. 재측정이 언제·몇 번 일어나는지만 볼 때 쓴다."""
    return Measurement(width_m=None, detail={"dry_run": True})


def measurement_from_result(result: dict[str, Any]) -> Measurement:
    """road_width_service 분석 결과(firelane.photo-width.v2 요약)를 Measurement로 바꾼다."""
    status = result.get("status")
    roi = _roi_from_scan(result.get("scan"))
    if status == "estimated":
        return Measurement(float(result["width_m"]), result, roi)
    if status == "unavailable":
        return Measurement(None, result, roi, unavailable_reason=result.get("reason") or "산출 불가")
    raise MeasurementError(f"알 수 없는 측정 상태: {status}")


def _roi_from_scan(scan: Any) -> list[list[float]] | None:
    points = scan.get("roi_points") if isinstance(scan, dict) else None
    if not isinstance(points, list) or len(points) != 4:
        return None
    return [[float(p["x"]), float(p["y"])] for p in points]  # tl·tr·br·bl = 다각형 순서


def service_measure(service: Any, reference_width_m: float | None) -> MeasureFn:
    """RoadWidthService의 사진 1장 분석을 측정 함수로 감싼다.

    road_width_service에는 '사진 1장 → 결과' 공개 함수가 아직 없어 _analyze_one을 쓴다.
    _analyze_one은 기준 폭이 없으면 산출 불가를, 분석 실패면 예외를 낸다.
    공개 함수로 꺼내는 일은 road_width_service 담당과 정한다.
    """
    def measure(frame: FrameSource, roi: Any) -> Measurement:
        if not isinstance(frame, (str, Path)):
            raise MeasurementError("실제 측정에는 사진 파일 경로가 필요합니다.")
        result = service._analyze_one({"path": Path(frame), "reference_width_m": reference_width_m})
        return measurement_from_result(result)

    return measure


def load_measure(spec: str) -> MeasureFn:
    """'dry' 또는 '모듈:함수'. 함수는 (사진 경로, ROI)를 받아 숫자(m)나 {'width_m': …}를 돌려준다."""
    if spec == "dry":
        return dry_measure
    module_name, _, func_name = spec.partition(":")
    if not func_name:
        raise ValueError("--measure는 'dry' 또는 '모듈:함수' 형식이어야 합니다.")
    func = getattr(importlib.import_module(module_name), func_name)

    def adapter(frame: FrameSource, roi: Any) -> Measurement:
        value = func(str(frame), roi)
        if value is None:
            raise MeasurementError("측정 함수가 결과를 내지 않았습니다.")
        if isinstance(value, (int, float)):
            return Measurement(float(value), {"raw": value})
        if isinstance(value, dict):
            width = value.get("width_m")
            return Measurement(None if width is None else float(width), value)
        raise MeasurementError(f"알 수 없는 측정 결과 형식: {type(value).__name__}")

    return adapter


# ---------------------------------------------------------------- 폴더 시뮬레이션 CLI

IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".bmp", ".webp"}


def simulate(frames: Sequence[Path], monitor: CameraMonitor, interval: float) -> list[dict[str, Any]]:
    """사진들을 이름 순서대로 interval초 간격 프레임처럼 넣는다."""
    return [monitor.observe(path, i * interval) for i, path in enumerate(frames)]


def _fmt_width(value: float | None) -> str:
    return "-" if value is None else f"{value:.2f}m"


def _print_timeline(records: Sequence[dict[str, Any]], frames: Sequence[Path]) -> None:
    print(f"{'시각':>6}  {'프레임':<28} {'비교':<10} {'처리':<14} {'측정':<6} {'표시':<12} {'폭':>7}  사유")
    names = {i: p.name for i, p in enumerate(frames)}
    for i, r in enumerate(records):
        pub = r["published"]
        measured = ("✗" if r.get("error") else "✓") if r["measured"] else ""
        print(f"{r['captured_at']:>5.0f}s  {names.get(i, ''):<28.28} "
              f"{COMPARISON_LABELS.get(r['comparison'], r['comparison']):<10} "
              f"{OUTCOME_LABELS.get(r['outcome'], r['outcome'])[:14]:<14} {measured:<6} "
              f"{pub['status']:<12} {_fmt_width(pub['width_m']):>7}  {pub['reason']}")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="사진 폴더를 출동 중 CCTV 프레임처럼 흘려보내 판정 흐름을 봅니다.")
    parser.add_argument("--frames", required=True, help="같은 카메라에서 찍은 사진 폴더(이름 순서 = 시간 순서)")
    parser.add_argument("--roi", help='원본 px 다각형 "x,y;x,y;..." (생략 시 전체 화면)')
    parser.add_argument("--interval", type=float, default=5.0, help="프레임 간격(초), 기본 5")
    parser.add_argument("--confirm-frames", type=int, default=1, help="확정 전 추가 확인 프레임 수, 기본 1")
    parser.add_argument("--measure", default="dry", help="'dry'(모의) 또는 '모듈:함수'")
    parser.add_argument("--log", help="프레임별 기록을 JSON Lines로 저장할 경로")
    args = parser.parse_args(argv)

    folder = Path(args.frames)
    if not folder.is_dir():
        sys.stderr.write(f"폴더를 찾을 수 없습니다: {folder}\n")
        return 2
    frames = sorted(p for p in folder.iterdir() if p.suffix.lower() in IMAGE_SUFFIXES)
    if not frames:
        sys.stderr.write(f"사진이 없습니다: {folder}\n")
        return 2

    monitor = CameraMonitor(folder.name, load_measure(args.measure), fc.parse_roi(args.roi),
                            confirm_frames=args.confirm_frames)
    records = simulate(frames, monitor, args.interval)
    _print_timeline(records, frames)
    print(f"\n프레임 {len(records)}장 · 측정 {monitor.measure_count}회"
          + (f" · 사람 확인 필요: {monitor.needs_review}" if monitor.needs_review else ""))
    if args.log:
        with open(args.log, "w", encoding="utf-8") as handle:
            for record in records:
                handle.write(json.dumps(record, ensure_ascii=False, default=str) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
