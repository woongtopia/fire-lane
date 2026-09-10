#!/usr/bin/env python3
"""
test_mvp_demo.py — 로컬 MVP 진입점의 회귀. 잘못된 입력이 산출물로 새지 않는가.

2026-09-10 에 재현된 셋을 고정한다. 셋 다 **시연이 잘못된 입력을 받아들이거나
도중에 죽는** 종류였다.

    없는 seg_uid + 폭 3.5     needs_cv 로 정상 종료하고 파일 5개를 냈다
    폭 nan                    판정은 unknown 인데 메타의 NaN 때문에 파일 셋만 쓰고 죽었다
    시간대 없는 관측 시각      거부하지 않고 decision.json 에 그대로 실렸다

★ `main()` 을 통째로 돌린다. 다른 테스트는 부품(판정·경로)만 보고, 진입점을
  실행하는 검사가 없었다. 저장소의 `web/data/` 산출물을 읽는 것은
  `test_route_detour.py` 와 같다.

IN    src/api/mvp_demo.py · web/data/segments.geojson · route_vehicle.json · stations.geojson
OUT   없음 (검사)
PARAM 없음
"""
from __future__ import annotations

import io
import json
import sys
from pathlib import Path

import pytest

from api import mvp_demo

SEG = "DM-192402-284287-JFYG"
FILES = {"route_before.geojson", "route_after.geojson", "obstacle.geojson",
         "decision.json", "demo.html"}


def _decision(out: Path) -> dict:
    return json.loads((out / "decision.json").read_text(encoding="utf-8"))


def test_없는_구간은_판정_전에_거절한다(tmp_path: Path):
    """★ blocked 가 아니면 그래프를 안 봐서 오타 난 seg_uid 가 끝까지 갔다."""
    out = tmp_path / "out"
    with pytest.raises(SystemExit) as info:
        mvp_demo.main(["--seg-uid", "DM-000000-000000-ZZZZ", "--width", "3.5",
                       "--out", str(out)])
    assert "그래프에 없다" in str(info.value)
    assert not out.exists(), "거절한 실행이 산출물을 남겼다"


def test_유한하지_않은_폭은_unknown_으로_끝까지_낸다(tmp_path: Path):
    """★ 모른다는 것도 결과다. 판정이 unknown 이면 산출물도 끝까지 나와야 한다."""
    out = tmp_path / "out"
    mvp_demo.main(["--seg-uid", SEG, "--width", "nan", "--out", str(out)])
    assert {p.name for p in out.iterdir()} == FILES, "파일이 일부만 남았다"
    d = _decision(out)
    assert d["verdict"] == "unknown"
    assert "유한" in d["reason"]
    assert d["meta"]["passable_width_m"] is None


def test_시간대_없는_관측_시각은_거절한다(tmp_path: Path):
    """`contracts/vision.py` · `obs/clock.py` 와 같은 규칙이다."""
    out = tmp_path / "out"
    with pytest.raises(SystemExit) as info:
        mvp_demo.main(["--seg-uid", SEG, "--width", "1.8",
                       "--observed-at", "2026-09-10T14:00:00", "--out", str(out)])
    assert "시간대" in str(info.value)
    assert not out.exists()


def test_시간대_있는_관측_시각은_그대로_실린다(tmp_path: Path):
    """검사가 멀쩡한 값까지 막으면 그것도 결함이다."""
    out = tmp_path / "out"
    when = "2026-09-10T14:00:00+09:00"
    mvp_demo.main(["--seg-uid", SEG, "--width", "1.8", "--observed-at", when,
                   "--out", str(out)])
    d = _decision(out)
    assert d["verdict"] == "blocked"
    assert d["meta"]["observed_at"] == when
    assert d["evidence"]["5_관측시각"]["value"]["observed_at"] == when


def test_생략한_병목과_HARD폭은_미확인으로_남는다(tmp_path: Path):
    mvp_demo.main(["--seg-uid", SEG, "--width", "3.5", "--out", str(tmp_path)])
    d = _decision(tmp_path)
    record = d["meta"]["measurement_record"]
    assert record["measurement"]["passable_width_hard_m"] is None
    assert record["measurement"]["at_offset_m"] is None
    for key in ("3_장애물", "4_병목위치"):
        assert d["evidence"][key]["value"] is None
        assert d["evidence"][key]["unknown_reason"]
    assert record["time_source"] == "demo_clock"
    assert "시연 입력을 받은 시각" in d["meta"]["note"]


def test_자유입력_원문을_산출물에_복제하지_않는다(tmp_path: Path, capsys):
    raw = "SYNTHETIC_ONLY https://example.invalid/?X-Amz-Signature=TEST 🚗"
    mvp_demo.main(["--seg-uid", SEG, "--width", "3.5", "--invalid-reason", raw,
                   "--out", str(tmp_path)])
    for path in tmp_path.iterdir():
        content = path.read_bytes()
        assert b"SYNTHETIC_ONLY" not in content
        assert b"X-Amz-Signature" not in content
        assert b"\r\n" not in content
    assert "SYNTHETIC_ONLY" not in capsys.readouterr().out
    d = _decision(tmp_path)
    assert d["verdict"] == "unknown"
    assert d["meta"]["measurement_record"]["measurement"]["invalid_reason"] == "quality_unavailable"


@pytest.mark.parametrize("broken", [False, True])
def test_출력장치_문제가_산출물_작성을_막지_않는다(tmp_path: Path, monkeypatch, broken):
    class BrokenOutput:
        encoding = "cp949"

        def write(self, _text):
            raise OSError("시험 출력 장치 오류")

    stream = (BrokenOutput() if broken else
              io.TextIOWrapper(io.BytesIO(), encoding="cp949", errors="strict"))
    out = tmp_path / "결과🚗"
    with monkeypatch.context() as patch:
        patch.setattr(sys, "stdout", stream)
        mvp_demo.main(["--seg-uid", SEG, "--width", "1.8", "--out", str(out)])
    assert {p.name for p in out.iterdir()} == FILES
    assert _decision(out)["verdict"] == "blocked"


def test_정책만_바꿔도_측정과_관측시각은_재사용한다(tmp_path: Path):
    first, second = tmp_path / "first", tmp_path / "second"
    when = "2026-09-10T14:03:00+09:00"
    mvp_demo.main(["--seg-uid", SEG, "--width", "3.5", "--sigma", "0.1",
                   "--observed-at", when, "--out", str(first)])
    before = _decision(first)
    original = (first / "decision.json").read_bytes()
    mvp_demo.main(["--replay", str(first / "decision.json"), "--policy", "dynamic-v1",
                   "--out", str(second)])
    after = _decision(second)
    assert (first / "decision.json").read_bytes() == original
    assert before["policy_ver"] == "static-v0" and after["policy_ver"] == "dynamic-v1"
    assert before["meta"]["analysis_run_id"] == after["meta"]["analysis_run_id"]
    assert before["meta"]["measurement_record"] == after["meta"]["measurement_record"]
    assert after["meta"]["observed_at"] == when
    assert after["meta"]["parent_result_id"] == before["meta"]["result_id"]
    assert after["meta"]["result_id"] != before["meta"]["result_id"]
    assert after["meta"]["snapshot_id"] != before["meta"]["snapshot_id"]


def test_비유한_측정_기록도_unknown으로_재판정한다(tmp_path: Path):
    first, second = tmp_path / "first", tmp_path / "second"
    mvp_demo.main(["--seg-uid", SEG, "--width", "nan", "--out", str(first)])
    mvp_demo.main(["--replay", str(first / "decision.json"), "--out", str(second)])
    assert _decision(first)["verdict"] == _decision(second)["verdict"] == "unknown"
    assert _decision(first)["meta"]["analysis_run_id"] == _decision(second)["meta"]["analysis_run_id"]


def test_만료시각을_재판정_시각으로_연장하지_않는다(tmp_path: Path):
    first, second = tmp_path / "first", tmp_path / "second"
    expired = "2020-01-01T00:10:00+09:00"
    mvp_demo.main(["--seg-uid", SEG, "--width", "1.8",
                   "--observed-at", "2020-01-01T00:00:00+09:00",
                   "--expires-at", expired, "--out", str(first)])
    mvp_demo.main(["--replay", str(first / "decision.json"), "--out", str(second)])
    for out in (first, second):
        d = _decision(out)
        assert d["verdict"] == "unknown"
        assert d["reason_code"] == "expired"
        assert d["meta"]["expires_at"] == expired


def test_저장된_이력_조회는_계산과_데이터로드를_하지_않는다(tmp_path: Path, monkeypatch, capsys):
    mvp_demo.main(["--seg-uid", SEG, "--width", "1.8", "--out", str(tmp_path / "run")])
    capsys.readouterr()

    def unexpected(*args, **kwargs):
        pytest.fail("이력 조회에서 계산 또는 대장 로드를 호출했다")

    monkeypatch.setattr(mvp_demo, "judge", unexpected)
    monkeypatch.setattr(mvp_demo, "load", unexpected)
    monkeypatch.setattr(mvp_demo, "load_vehicle_spec", unexpected)
    mvp_demo.main(["--history", str(tmp_path)])
    saved = json.loads(capsys.readouterr().out)
    assert saved["verdict"] == "blocked" and saved["policy_ver"] == "static-v0"


def test_손상된_측정기록을_재판정하지_않는다(tmp_path: Path):
    first, second = tmp_path / "first", tmp_path / "second"
    mvp_demo.main(["--seg-uid", SEG, "--width", "1.8", "--out", str(first)])
    record = _decision(first)
    record["meta"]["measurement_record"]["measurement"]["passable_width_m"] = 9.0
    (first / "decision.json").write_text(json.dumps(record), encoding="utf-8", newline="\n")
    with pytest.raises(SystemExit, match="기록"):
        mvp_demo.main(["--replay", str(first / "decision.json"), "--out", str(second)])
    assert not second.exists()


def test_기존_출력_폴더의_결과를_덮지_않는다(tmp_path: Path):
    keep = tmp_path / "decision.json"
    keep.write_text("기존 결과", encoding="utf-8", newline="\n")
    with pytest.raises(SystemExit, match="비어 있지 않다"):
        mvp_demo.main(["--seg-uid", SEG, "--width", "1.8", "--out", str(tmp_path)])
    assert keep.read_text(encoding="utf-8") == "기존 결과"
    assert list(tmp_path.iterdir()) == [keep]


def test_실제_섬_출발지의_이동을_산출물에_남긴다(tmp_path: Path):
    mvp_demo.main(["--seg-uid", SEG, "--width", "3.5", "--from", "지산",
                   "--out", str(tmp_path)])
    d = _decision(tmp_path)
    assert "지산" in d["meta"]["from"]
    assert "섬" in d["meta"]["note"] and "옮겨 시연" in d["meta"]["note"]


def test_재판정에_새_측정을_섞지_못한다(tmp_path: Path):
    with pytest.raises(SystemExit):
        mvp_demo.main(["--replay", str(tmp_path / "decision.json"), "--width", "9.0"])


@pytest.mark.parametrize("flag", ["--observed-at", "--expires-at"])
def test_잘못된_시각_원문은_오류에_복제하지_않는다(tmp_path: Path, flag, capsys):
    raw = "SYNTHETIC_ONLY https://example.invalid/?X-Amz-Signature=FAKE"
    with pytest.raises(SystemExit) as info:
        mvp_demo.main(["--seg-uid", SEG, "--width", "1.8", flag, raw,
                       "--out", str(tmp_path)])
    assert "SYNTHETIC_ONLY" not in str(info.value)
    assert "X-Amz-Signature" not in str(info.value)
    captured = capsys.readouterr()
    assert raw not in captured.out + captured.err
    assert not list(tmp_path.iterdir())


def test_이력은_서로_다른_시간대도_시간순으로_정렬한다(tmp_path: Path):
    from api.demo import history

    mvp_demo.main(["--seg-uid", SEG, "--width", "1.8", "--out", str(tmp_path / "a")])
    record = _decision(tmp_path / "a")
    record["meta"]["evaluated_at"] = "2026-09-10T10:00:00+09:00"
    (tmp_path / "a" / "decision.json").write_text(json.dumps(record), encoding="utf-8", newline="\n")
    (tmp_path / "b").mkdir()
    record["meta"]["evaluated_at"] = "2026-09-10T02:00:00Z"
    (tmp_path / "b" / "decision.json").write_text(json.dumps(record), encoding="utf-8", newline="\n")
    assert [item["evaluated_at"] for item in history.list_records(tmp_path)] == [
        "2026-09-10T10:00:00+09:00", "2026-09-10T02:00:00Z"]
