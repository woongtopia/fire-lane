"""묶음 분석(#418) 모음통: 측정이 필요한 사진을 모아 분석기를 한 번만 부르고 결과는 작업마다 돌려준다."""
from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor
from functools import partial

import pytest

from firelane_api import analysis_runtime
from firelane_api.analysis_runtime import AnalysisRuntimeError, WidthEstimate
from firelane_api.photo_analysis_service import (
    BATCH_MAX_PHOTOS,
    MAX_OUTSTANDING_JOBS,
    AnalysisBatcher,
    PhotoAnalysisService,
    _batch_analyzer_for,
)


def estimate(data: bytes) -> WidthEstimate:
    return WidthEstimate("estimated", float(len(data)), 0.5, "synthetic corridor")


def recording_analyzer(calls: list, *, failing: bytes | None = None, raise_all: Exception | None = None):
    """한 번 불릴 때마다 받은 묶음을 기록하고, 사진마다 길이를 폭으로 돌려준다."""
    def analyze_many(items):
        calls.append([data for data, _ref, _dacup in items])
        if raise_all is not None:
            raise raise_all
        return [AnalysisRuntimeError("internal_error") if data == failing else estimate(data)
                for data, _ref, _dacup in items]
    return analyze_many


def submit_all(batcher: AnalysisBatcher, photos: list[bytes], *, alone: bool = False) -> list:
    """스레드마다 사진 하나를 넣고 각자 받은 결과(또는 예외)를 같은 순서로 돌려준다."""
    started = threading.Barrier(len(photos))

    def one(data):
        started.wait(timeout=5)
        try:
            return batcher.submit((data, 6.0, False), alone=alone)
        except Exception as exc:  # 검사에서는 예외도 결과로 모은다.
            return exc

    with ThreadPoolExecutor(max_workers=len(photos)) as pool:
        return list(pool.map(one, photos))


def test_batch_limit_matches_the_admission_limit():
    """접수 한도 이상은 동시에 존재할 수 없으므로 한 묶음의 상한도 같다."""
    assert BATCH_MAX_PHOTOS == MAX_OUTSTANDING_JOBS == 4


def test_concurrent_photos_are_analyzed_in_one_call_and_each_job_gets_its_own_result():
    calls: list = []
    batcher = AnalysisBatcher(recording_analyzer(calls), max_size=4, wait_seconds=2.0)
    photos = [b"a", b"bb", b"ccc"]

    results = submit_all(batcher, photos)

    assert len(calls) == 1 and sorted(calls[0]) == sorted(photos)
    assert [result.width_m for result in results] == [1.0, 2.0, 3.0]


def test_a_photo_admitted_alone_does_not_wait_for_a_batch():
    calls: list = []
    batcher = AnalysisBatcher(recording_analyzer(calls), max_size=4, wait_seconds=60.0)

    result = batcher.submit((b"solo", 6.0, False), alone=True)

    assert result.width_m == 4.0 and calls == [[b"solo"]]


def test_one_failed_photo_fails_only_its_own_job():
    calls: list = []
    batcher = AnalysisBatcher(recording_analyzer(calls, failing=b"bad"), max_size=4, wait_seconds=2.0)

    results = submit_all(batcher, [b"ok", b"bad", b"fine"])

    assert len(calls) == 1
    assert results[0].width_m == 2.0 and results[2].width_m == 4.0
    assert isinstance(results[1], AnalysisRuntimeError) and results[1].reason_code == "internal_error"


def test_whole_batch_failure_reaches_every_waiting_job_as_its_own_error():
    calls: list = []
    batcher = AnalysisBatcher(recording_analyzer(calls, raise_all=AnalysisRuntimeError("dependency_unavailable")),
                              max_size=4, wait_seconds=2.0)

    results = submit_all(batcher, [b"a", b"b"])

    assert len(calls) == 1
    assert all(isinstance(result, AnalysisRuntimeError) for result in results)
    assert {result.reason_code for result in results} == {"dependency_unavailable"}
    assert results[0] is not results[1], "스레드마다 자기 예외 객체를 받는다"


def test_more_photos_than_the_limit_form_a_second_batch():
    calls: list = []
    batcher = AnalysisBatcher(recording_analyzer(calls), max_size=2, wait_seconds=2.0)

    results = submit_all(batcher, [b"1", b"22", b"333"])

    assert sorted(len(call) for call in calls) == [1, 2]
    assert sorted(result.width_m for result in results) == [1.0, 2.0, 3.0]


def test_photos_arriving_while_a_batch_runs_wait_and_go_together():
    """앞 묶음이 도는 동안 대기 한도를 넘겨 띄엄띄엄 온 사진도 다음 한 묶음으로 간다.

    EXP-20261113-08: 4장이 0.67초에 걸쳐 왔고 첫 장이 약 2초 분석되는 동안 나머지가 1 + 2 + 1로 갈렸다.
    작업자는 한 번에 한 묶음만 처리하므로, 그동안 온 사진은 모아 두었다가 함께 보낸다.
    """
    calls: list = []
    first_started, release_first = threading.Event(), threading.Event()

    def analyze_many(items):
        calls.append([data for data, _ref, _dacup in items])
        if len(calls) == 1:
            first_started.set()
            assert release_first.wait(timeout=5)
        return [estimate(data) for data, _ref, _dacup in items]

    batcher = AnalysisBatcher(analyze_many, max_size=4, wait_seconds=0.05)
    with ThreadPoolExecutor(max_workers=4) as pool:
        first = pool.submit(batcher.submit, (b"1", 6.0, False), alone=True)
        assert first_started.wait(timeout=5)
        later = []
        for data in (b"22", b"333", b"4444"):
            later.append(pool.submit(batcher.submit, (data, 6.0, False)))
            threading.Event().wait(0.15)  # 대기 한도(0.05초)보다 긴 간격으로 도착한다.
        assert calls == [[b"1"]], "앞 묶음이 끝나기 전에는 다음 묶음을 꺼내지 않는다"
        release_first.set()
        widths = [first.result(timeout=5).width_m] + [job.result(timeout=5).width_m for job in later]

    assert [sorted(call) for call in calls] == [[b"1"], [b"22", b"333", b"4444"]]
    assert widths == [1.0, 2.0, 3.0, 4.0], "작업마다 자기 사진의 결과를 받는다"


def test_a_failed_batch_does_not_block_the_next_one():
    """묶음 전체가 실패해도 뒤에 온 사진은 다음 묶음으로 분석된다."""
    calls: list = []

    def analyze_many(items):
        calls.append([data for data, _ref, _dacup in items])
        if len(calls) == 1:
            raise AnalysisRuntimeError("dependency_unavailable")
        return [estimate(data) for data, _ref, _dacup in items]

    batcher = AnalysisBatcher(analyze_many, max_size=4, wait_seconds=0.0)
    with pytest.raises(AnalysisRuntimeError):
        batcher.submit((b"a", 6.0, False), alone=True)
    assert batcher.submit((b"bb", 6.0, False), alone=True).width_m == 2.0
    assert calls == [[b"a"], [b"bb"]]


def test_wrong_sized_reply_is_an_execution_error_for_the_batch():
    batcher = AnalysisBatcher(lambda items: [estimate(b"x")], max_size=4, wait_seconds=2.0)

    results = submit_all(batcher, [b"a", b"b"])

    assert all(isinstance(result, AnalysisRuntimeError) and result.reason_code == "internal_error"
               for result in results)


@pytest.mark.parametrize("bad", [{"max_size": 0}, {"wait_seconds": -1.0}])
def test_rejects_meaningless_batch_settings(bad):
    with pytest.raises(ValueError):
        AnalysisBatcher(lambda items: [], **{"max_size": 4, "wait_seconds": 0.1, **bad})


def test_given_batch_analyzer_is_called_with_the_model_dir(tmp_path):
    """서버 실행(__main__)은 analyze_photos의 partial을 직접 넘긴다. 모음통은 거기에 model_dir만 더한다."""
    given = partial(analysis_runtime.analyze_photos, tools_dir=tmp_path)

    many = _batch_analyzer_for(partial(analysis_runtime.analyze_photo, tools_dir=tmp_path), given,
                               model_dir=tmp_path / "model")

    # partial의 partial은 하나로 합쳐진다: 서버의 tools_dir과 모음통의 model_dir이 함께 analyze_photos로 간다.
    assert many.func is analysis_runtime.analyze_photos
    assert many.keywords == {"tools_dir": tmp_path, "model_dir": tmp_path / "model"}


def test_default_single_photo_analyzer_batches_through_analyze_photos():
    many = _batch_analyzer_for(analysis_runtime.analyze_photo, None, model_dir=None)

    assert many.func is analysis_runtime.analyze_photos and many.keywords == {"model_dir": None}


def test_injected_single_photo_analyzer_runs_one_by_one_and_keeps_per_photo_errors():
    seen = []

    def analyze(data, reference_width_m, *, model_dir=None, **options):
        seen.append((data, reference_width_m, model_dir, options))
        if data == b"bad":
            raise AnalysisRuntimeError("internal_error")
        return estimate(data)

    many = _batch_analyzer_for(analyze, None, model_dir=None)
    outcomes = many([(b"ok", 6.0, False), (b"bad", 5.0, True)])

    assert outcomes[0].width_m == 2.0
    assert isinstance(outcomes[1], AnalysisRuntimeError)
    assert seen == [(b"ok", 6.0, None, {}), (b"bad", 5.0, None, {"with_obstacles": True})]


def test_service_builds_its_batcher_from_the_injected_analyzer():
    service = PhotoAnalysisService(lambda: None, object(), analyzer=lambda *a, **k: estimate(b"xx"),
                                   batch_max_photos=2, batch_wait_seconds=0.0)

    assert service._batcher._max == 2 and service._batcher._wait == 0.0
    assert service._batcher.submit((b"p", 6.0, False), alone=True).width_m == 2.0


def test_service_prefers_an_injected_batch_analyzer_over_the_single_photo_one():
    received = []

    def analyze_many(items, *, model_dir=None):
        received.append((list(items), model_dir))
        return [estimate(data) for data, _ref, _dacup in items]

    def never(*_args, **_kwargs):
        raise AssertionError("묶음 분석기가 있으면 한 장짜리 분석기는 부르지 않는다")

    service = PhotoAnalysisService(lambda: None, object(), analyzer=never, batch_analyzer=analyze_many,
                                   model_dir="model-dir", batch_wait_seconds=0.0)

    assert service._batcher.submit((b"pq", 6.0, False), alone=True).width_m == 2.0
    assert received == [([(b"pq", 6.0, False)], "model-dir")]


def test_service_uses_the_analyzer_swapped_in_after_construction(monkeypatch):
    """검사들은 서비스를 만든 뒤 _analyzer를 바꿔 끼운다(tests/test_api_incidents.py). 모음통도 그것을 써야 한다."""
    service = PhotoAnalysisService(lambda: None, object(), analyzer=lambda *a, **k: estimate(b"x"),
                                   batch_wait_seconds=0.0)
    monkeypatch.setattr(service, "_analyzer", lambda data, *a, **k: estimate(data + b"swapped"))

    assert service._batcher.submit((b"pq", 6.0, False), alone=True).width_m == 9.0
