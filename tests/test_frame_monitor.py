"""frame_monitor(출동 중 카메라 한 대의 측정·확정·표시값 관리) 테스트.

tools/는 pyproject의 pytest pythonpath에 들어 있으므로 바로 import 한다.
실행: python -m pytest tests/test_frame_monitor.py -q

장면은 480×640 합성 골목. 측정은 가짜 함수로 대신한다(어떤 프레임에 어떤 폭을 줄지 미리 정함).
"""

from __future__ import annotations

import io
import json
import tempfile
import unittest
from pathlib import Path

import frame_monitor as fm
import numpy as np
from PIL import Image, ImageDraw

# ---------------------------------------------------------------- 합성 장면

W, H = 480, 640
ROI = [[190, 160], [290, 160], [420, 640], [60, 640]]
EMPTY_W, CAR_W = 3.0, 2.1


def _edges(y):
    t = (y - 160) / (H - 160)
    return 190 + (60 - 190) * t, 290 + (420 - 290) * t


def _base() -> np.ndarray:
    rng = np.random.default_rng(3)
    yy, xx = np.mgrid[0:H, 0:W]
    img = np.zeros((H, W, 3), np.float32)
    img[:] = [172, 166, 156]
    left_x, right_x = _edges(np.maximum(yy, 160))
    brick = ((yy // 10) % 2 == 0) ^ (((xx + (yy // 10) * 12) // 24) % 2 == 0)
    left = xx < left_x
    img[left] = np.array([150, 85, 65]) + brick[left, None] * 15
    img[yy < 120] = [180, 200, 225]
    road = (yy >= 160) & (xx >= left_x) & (xx <= right_x)
    img[road] = 105 + rng.normal(0, 6, (H, W)).astype(np.float32)[road, None]
    return img


def _car(img: np.ndarray, box) -> np.ndarray:
    pil = Image.fromarray(img.clip(0, 255).astype(np.uint8))
    d = ImageDraw.Draw(pil)
    x0, y0, x1, y1 = box
    d.rectangle(box, fill=(45, 50, 58))
    d.rectangle([x0 + 8, y0 + 10, x1 - 8, y0 + 35], fill=(22, 26, 34))
    d.rectangle([x0 + 4, y1 - 20, x0 + 18, y1 - 10], fill=(200, 40, 40))
    return np.asarray(pil, dtype=np.float32).copy()


def _capture(img: np.ndarray, seed: int) -> bytes:
    noisy = img + np.random.default_rng(500 + seed).normal(0, 2.5, img.shape).astype(np.float32)
    buf = io.BytesIO()
    Image.fromarray(noisy.clip(0, 255).astype(np.uint8)).save(buf, "JPEG", quality=85)
    return buf.getvalue()


BASE = _base()
CAR_A_IMG = _car(BASE, (140, 360, 200, 450))   # 왼쪽에 선 차
CAR_B_IMG = _car(BASE, (260, 420, 320, 520))   # 오른쪽 다른 자리의 차
EMPTY = [_capture(BASE, i) for i in range(12)]
CAR_A = [_capture(CAR_A_IMG, 100 + i) for i in range(8)]
CAR_B = [_capture(CAR_B_IMG, 200 + i) for i in range(8)]
MOVED = _capture(np.roll(BASE, 12, axis=1), 300)
_SKY = BASE.copy()
_SKY[10:100, 40:220] = [245, 245, 245]          # 하늘에 구름(도로 밖 변화)
SKY = _capture(_SKY, 400)
ROI_POINTS = [{"x": x, "y": y} for x, y in ROI]  # road_width_service 결과의 scan.roi_points 형식


class FakeMeasure:
    """프레임별 폭을 돌려주는 가짜 측정. fail에 든 프레임은 실패시킨다."""

    def __init__(self, fail=()):
        self.widths = {f: EMPTY_W for f in EMPTY + [MOVED]}
        self.widths.update({f: CAR_W for f in CAR_A + CAR_B})
        self.fail = set(fail)
        self.calls = 0

    def __call__(self, frame, roi):
        self.calls += 1
        if frame in self.fail:
            raise fm.MeasurementError("SegFormer 실행 실패(시험)")
        return fm.Measurement(self.widths[frame])


def monitor(measure=None, **kwargs):
    measure = measure or FakeMeasure()
    return fm.CameraMonitor("cam-1", measure, ROI, **kwargs), measure


# ---------------------------------------------------------------- 테스트

class ConfirmationTest(unittest.TestCase):
    def test_first_frame_is_candidate_then_confirmed(self):
        mon, measure = monitor()
        first = mon.observe(EMPTY[0], 0)
        self.assertEqual((first["comparison"], first["outcome"]), ("first", "candidate"))
        self.assertEqual((first["published"]["status"], first["published"]["width_m"]), ("pending", EMPTY_W))
        self.assertEqual(first["published"]["reason"], "첫 측정 · 확인 중")
        second = mon.observe(EMPTY[1], 5)
        self.assertEqual(second["outcome"], "confirmed")
        pub = second["published"]
        self.assertEqual((pub["status"], pub["width_m"], pub["measured_at"], pub["verified_at"]),
                         ("confirmed", EMPTY_W, 0, 5))
        self.assertEqual(measure.calls, 1)

    def test_confirm_frames_zero_confirms_immediately(self):
        mon, _ = monitor(confirm_frames=0)
        self.assertEqual(mon.observe(EMPTY[0], 0)["published"]["status"], "confirmed")

    def test_passing_car_is_released_without_remeasuring(self):
        mon, measure = monitor()
        mon.observe(EMPTY[0], 0)
        mon.observe(EMPTY[1], 5)
        seen = mon.observe(CAR_A[0], 10)
        self.assertEqual((seen["comparison"], seen["outcome"]), ("changed", "candidate"))
        # 나쁜 소식은 바로: 확정값(3.0)과 후보(2.1) 중 좁은 쪽을 '확인 중'으로
        self.assertEqual((seen["published"]["status"], seen["published"]["width_m"]), ("pending", CAR_W))
        self.assertEqual(seen["published"]["reason"], "변화 감지 · 확인 중")
        gone = mon.observe(EMPTY[2], 15)
        self.assertEqual(gone["outcome"], "released")
        self.assertEqual((gone["published"]["status"], gone["published"]["width_m"]), ("confirmed", EMPTY_W))
        self.assertEqual(measure.calls, 2)  # 원래 장면으로 돌아왔으니 다시 재지 않음

    def test_parked_car_is_confirmed_on_next_unchanged_frame(self):
        mon, measure = monitor()
        mon.observe(EMPTY[0], 0)
        mon.observe(EMPTY[1], 5)
        mon.observe(CAR_A[0], 10)
        stays = mon.observe(CAR_A[1], 15)
        self.assertEqual(stays["outcome"], "confirmed")
        self.assertEqual((stays["published"]["status"], stays["published"]["width_m"]), ("confirmed", CAR_W))
        self.assertEqual(stays["published"]["measured_at"], 10)
        self.assertEqual(measure.calls, 2)

    def test_leaving_car_keeps_narrow_value_until_confirmed(self):
        mon, _ = monitor()
        mon.observe(CAR_A[0], 0)
        mon.observe(CAR_A[1], 5)
        left = mon.observe(EMPTY[0], 10)
        # 좋은 소식은 확인 뒤: 넓어진 후보(3.0)보다 확정값(2.1)을 계속 표시
        self.assertEqual((left["published"]["status"], left["published"]["width_m"]), ("pending", CAR_W))
        confirmed = mon.observe(EMPTY[1], 15)
        self.assertEqual((confirmed["published"]["status"], confirmed["published"]["width_m"]),
                         ("confirmed", EMPTY_W))

    def test_long_pending_asks_for_review(self):
        mon, _ = monitor(review_after_seconds=15)
        mon.observe(EMPTY[0], 0)
        mon.observe(EMPTY[1], 5)
        for t, frame in ((10, CAR_A[0]), (15, CAR_B[0]), (20, CAR_A[1])):
            self.assertIsNone(mon.observe(frame, t)["published"]["needs_review"])
        late = mon.observe(CAR_B[1], 25)
        self.assertEqual(late["published"]["status"], "pending")
        self.assertIn("확정되지", late["published"]["needs_review"])


class Plan96StatesTest(unittest.TestCase):
    def confirmed_monitor(self, **kwargs):
        mon, measure = monitor(**kwargs)
        mon.observe(EMPTY[0], 0)
        mon.observe(EMPTY[1], 5)
        return mon, measure

    def test_failed_remeasure_after_change_publishes_nothing(self):
        measure = FakeMeasure(fail={CAR_A[0]})
        mon, _ = monitor(measure)
        mon.observe(EMPTY[0], 0)
        mon.observe(EMPTY[1], 5)
        failed = mon.observe(CAR_A[0], 10)
        self.assertEqual(failed["outcome"], "analysis_failed")
        pub = failed["published"]
        self.assertEqual((pub["status"], pub["width_m"]), ("unavailable", None))  # 과거 3.0을 내지 않음
        self.assertIn("재분석 실패", pub["reason"])
        retry = mon.observe(CAR_A[1], 15)  # 기준이 그대로라 같은 변화를 다시 잡고 다시 잰다
        self.assertEqual((retry["outcome"], retry["published"]["width_m"]), ("candidate", CAR_W))

    def test_scene_returning_after_failure_restores_value(self):
        measure = FakeMeasure(fail={CAR_A[0]})
        mon, _ = monitor(measure)
        mon.observe(EMPTY[0], 0)
        mon.observe(EMPTY[1], 5)
        mon.observe(CAR_A[0], 10)
        back = mon.observe(EMPTY[2], 15)
        self.assertEqual((back["outcome"], back["published"]["status"]), ("reused", "confirmed"))

    def test_periodic_refresh_updates_measured_at(self):
        mon, measure = monitor(confirm_frames=0, max_reuse_seconds=10)
        mon.observe(EMPTY[0], 0)
        self.assertEqual(mon.observe(EMPTY[1], 5)["outcome"], "reused")
        refreshed = mon.observe(EMPTY[2], 10)
        self.assertEqual((refreshed["outcome"], refreshed["published"]["measured_at"]), ("refreshed", 10))
        self.assertEqual(measure.calls, 2)

    def test_failed_refresh_on_unchanged_scene_keeps_value(self):
        measure = FakeMeasure(fail={EMPTY[2]})
        mon, _ = monitor(measure, confirm_frames=0, max_reuse_seconds=10)
        mon.observe(EMPTY[0], 0)
        result = mon.observe(EMPTY[2], 10)
        self.assertEqual(result["outcome"], "refresh_failed")
        self.assertEqual((result["published"]["status"], result["published"]["width_m"]), ("confirmed", EMPTY_W))

    def test_frozen_feed_becomes_unavailable(self):
        mon, _ = self.confirmed_monitor()
        for t in (10, 15, 20):
            record = mon.observe(EMPTY[1], t)  # 5초 프레임과 픽셀까지 같은 화면이 계속 옴
            self.assertEqual(record["comparison"], "same_frame")
        self.assertEqual(record["published"]["status"], "confirmed")  # 확인 끊긴 지 15초까지는 유지
        frozen = mon.observe(EMPTY[1], 25)
        self.assertEqual(frozen["published"]["status"], "unavailable")
        self.assertTrue(frozen["published"]["reason"].startswith("영상 정지 의심"))

    def test_missing_frames_become_unavailable(self):
        mon, _ = self.confirmed_monitor()
        self.assertEqual(mon.missing(10)["comparison"], "no_frame")
        self.assertEqual(mon.missing(15)["published"]["status"], "confirmed")
        late = mon.missing(25)
        self.assertEqual(late["published"]["status"], "unavailable")
        self.assertTrue(late["published"]["reason"].startswith("프레임 미도착"))

    def test_camera_move_is_comparison_failure_and_needs_roi_review(self):
        mon, measure = self.confirmed_monitor()
        moved = mon.observe(MOVED, 10)
        self.assertEqual((moved["comparison"], moved["code"]), ("comparison_failed", "camera_moved"))
        self.assertTrue(moved["measured"])
        self.assertIn("ROI", moved["published"]["needs_review"])

    def test_roi_review_survives_pending_warning_and_confirmation(self):
        # 리뷰 재현 순서: 카메라 이동 경고가 확인 중 장시간 경고에 덮이거나 확정 때 지워지면 안 된다.
        mon, _ = monitor(review_after_seconds=15)
        for frame, t in ((EMPTY[0], 0), (EMPTY[1], 5), (MOVED, 10), (CAR_A[0], 15),
                         (CAR_B[0], 20), (CAR_A[1], 25)):
            record = mon.observe(frame, t)
        self.assertIn("ROI", record["published"]["needs_review"])
        self.assertIn("확정되지", record["published"]["needs_review"])
        done = mon.observe(CAR_A[2], 30)
        self.assertEqual(done["published"]["status"], "confirmed")
        self.assertIn("ROI", done["published"]["needs_review"])
        self.assertNotIn("확정되지", done["published"]["needs_review"])
        mon.acknowledge_roi_review()
        self.assertIsNone(mon.published(30)["needs_review"])

    def test_offscreen_fixed_roi_never_reuses(self):
        measure = FakeMeasure()
        offscreen = [[2000, 2000], [2100, 2000], [2100, 2100], [2000, 2100]]
        mon = fm.CameraMonitor("cam-1", measure, offscreen)
        mon.observe(EMPTY[0], 0)
        same = mon.observe(EMPTY[1], 5)
        self.assertEqual((same["comparison"], same["code"]), ("comparison_failed", "no_comparable_roi"))
        self.assertTrue(same["measured"])
        self.assertNotEqual(same["outcome"], "reused")
        self.assertIn("ROI", same["published"]["needs_review"])

    def test_broken_frame_is_skipped(self):
        mon, measure = self.confirmed_monitor()
        broken = mon.observe(b"not an image", 10)
        self.assertEqual((broken["comparison"], broken["outcome"]), ("comparison_failed", "skipped"))
        self.assertEqual(broken["published"]["status"], "confirmed")
        self.assertEqual(measure.calls, 1)

    def test_new_monitor_per_dispatch_starts_fresh(self):
        old, _ = self.confirmed_monitor()
        self.assertIsNotNone(old.confirmed)
        new, measure = monitor()
        self.assertEqual(new.observe(EMPTY[5], 0)["comparison"], "first")
        self.assertEqual(measure.calls, 1)

    def test_history_keeps_every_frame(self):
        mon, _ = self.confirmed_monitor()
        mon.missing(10)
        self.assertEqual([r["comparison"] for r in mon.history], ["first", "unchanged", "no_frame"])
        self.assertTrue(all("published" in r for r in mon.history))


class MeasureLoadingAndCliTest(unittest.TestCase):
    def test_dry_measure(self):
        self.assertIsNone(fm.load_measure("dry")(EMPTY[0], ROI).width_m)

    def test_bad_measure_spec(self):
        with self.assertRaises(ValueError):
            fm.load_measure("no_colon_here")

    def test_simulate_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp) / "cam"
            folder.mkdir()
            sequence = [EMPTY[0], EMPTY[1], CAR_A[0], EMPTY[2], CAR_A[1], CAR_A[2]]
            for i, data in enumerate(sequence):
                (folder / f"frame_{i:03d}.jpg").write_bytes(data)
            log = Path(tmp) / "log.jsonl"
            roi = ";".join(f"{x},{y}" for x, y in ROI)
            self.assertEqual(fm.main(["--frames", str(folder), "--roi", roi, "--log", str(log)]), 0)
            outcomes = [json.loads(line)["outcome"] for line in log.read_text(encoding="utf-8").splitlines()]
            self.assertEqual(outcomes, ["candidate", "confirmed", "candidate", "released", "candidate", "confirmed"])

    def test_missing_folder(self):
        self.assertEqual(fm.main(["--frames", "no/such/folder"]), 2)



class RoadWidthServiceAdapterTest(unittest.TestCase):
    """road_width_service.RoadWidthService._analyze_one 결과를 받는 연결부."""

    def result(self, status="estimated", width=2.28, reason="최소 통로 폭을 추정했습니다."):
        return {"status": status, "width_m": width if status == "estimated" else None,
                "reason": reason, "scan": {"roi_points": ROI_POINTS}, "human_confirmed": False}

    def test_estimated_result(self):
        m = fm.measurement_from_result(self.result())
        self.assertEqual((m.width_m, m.unavailable_reason), (2.28, None))
        self.assertEqual(m.roi, [[float(x), float(y)] for x, y in ROI])

    def test_unavailable_result(self):
        m = fm.measurement_from_result(self.result("unavailable", reason="경계 단서 부족"))
        self.assertEqual((m.width_m, m.unavailable_reason), (None, "경계 단서 부족"))

    def test_unknown_status_is_failure(self):
        with self.assertRaises(fm.MeasurementError):
            fm.measurement_from_result({"status": "failed"})

    def test_service_measure_passes_path_and_reference(self):
        calls = []

        class FakeService:
            def _analyze_one(inner, item):
                calls.append(item)
                return self.result()

        measure = fm.service_measure(FakeService(), 3.56)
        self.assertEqual(measure("C:/frames/0001.jpg", None).width_m, 2.28)
        self.assertEqual(calls, [{"path": Path("C:/frames/0001.jpg"), "reference_width_m": 3.56}])
        with self.assertRaises(fm.MeasurementError):
            measure(b"raw bytes", None)

    def test_service_exception_becomes_analysis_failure(self):
        class BrokenService:
            def _analyze_one(self, item):
                raise ValueError("Width worker failed")

        mon = fm.CameraMonitor("cam-1", fm.service_measure(BrokenService(), 3.56), ROI)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "f.jpg"
            path.write_bytes(EMPTY[0])
            record = mon.observe(path, 0)
        self.assertEqual(record["outcome"], "analysis_failed")
        self.assertIn("Width worker failed", record["error"])
        self.assertEqual(record["published"]["status"], "unavailable")


class MeasuredRoiAndUnavailableTest(unittest.TestCase):
    def roi_measure(self, roi):
        def measure(frame, _):
            return fm.Measurement(EMPTY_W, roi=roi)
        return measure

    def test_without_fixed_roi_uses_roi_from_measurement(self):
        mon = fm.CameraMonitor("cam-1", self.roi_measure([list(p) for p in ROI]), None, confirm_frames=0)
        mon.observe(EMPTY[0], 0)
        self.assertEqual(mon.observe(SKY, 5)["comparison"], "unchanged")  # 하늘 변화는 ROI 밖

    def test_without_any_roi_whole_frame_is_compared(self):
        mon = fm.CameraMonitor("cam-1", self.roi_measure(None), None, confirm_frames=0)
        mon.observe(EMPTY[0], 0)
        self.assertEqual(mon.observe(SKY, 5)["comparison"], "changed")

    def test_unavailable_measurement_is_published_with_its_reason(self):
        def measure(frame, roi):
            return fm.Measurement(None, unavailable_reason="경계 단서 부족")
        mon = fm.CameraMonitor("cam-1", measure, ROI, confirm_frames=0)
        pub = mon.observe(EMPTY[0], 0)["published"]
        self.assertEqual((pub["status"], pub["width_m"]), ("unavailable", None))
        self.assertEqual(pub["reason"], "산출 불가: 경계 단서 부족")

    def test_unavailable_candidate_shows_no_number(self):
        def measure(frame, roi):
            if frame in CAR_A:
                return fm.Measurement(None, unavailable_reason="경계 단서 부족")
            return fm.Measurement(EMPTY_W)
        mon = fm.CameraMonitor("cam-1", measure, ROI)
        mon.observe(EMPTY[0], 0)
        mon.observe(EMPTY[1], 5)
        pub = mon.observe(CAR_A[0], 10)["published"]
        self.assertEqual((pub["status"], pub["width_m"]), ("pending", None))  # 과거 3.0을 내지 않음
        self.assertIn("산출 불가", pub["reason"])
