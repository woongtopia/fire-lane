"""The API adapter uses the reviewed workers without a model, Node or photo files."""
from __future__ import annotations

import hashlib
import io
import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
import segment_photo

from firelane_api import analysis_runtime


@pytest.fixture(scope="module", params=["left", "both"])
def bottleneck_evidence(request):
    """실제 최소폭 계산기의 단면으로 시험한다. SegFormer 라벨과 사진 속 차량은 합성이다."""
    import numpy as np
    from PIL import Image

    h, w = 96, 160
    background = np.random.default_rng(450).integers(65, 173, (h, w, 3), dtype=np.uint8)
    pixels = background.copy()
    labels = np.full((h, w), 2, dtype=np.uint8)
    labels[4:92, 16:144] = 0
    pixels[32:60, 16:97] = [40, 42, 68]
    labels[32:60, 16:97] = 13
    if request.param == "both":
        pixels[32:60, 120:144] = [191, 150, 95]
        labels[32:60, 120:144] = 14
    def png(image, orientation=1):
        image = Image.fromarray(image)
        # Store inverse EXIF transform; model and comparison should both recover the same upright view.
        if orientation == 2:
            image = image.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        elif orientation == 6:
            image = image.transpose(Image.Transpose.ROTATE_90)
        exif = Image.Exif()
        exif[274] = orientation
        target = io.BytesIO()
        image.save(target, format="PNG", exif=exif)
        return target.getvalue()

    original = png(pixels)
    source = {"width": w, "height": h, "sha256": hashlib.sha256(original).hexdigest()}
    preview = segment_photo.build_preview(source, labels.ravel().tolist(), 0.01)
    tool = Path(__file__).resolve().parents[1] / "tools/estimate_photo_width.mjs"
    payload = {"preview": preview, "reference_width_m": 6.0}
    measurement = json.loads(subprocess.run(["node", str(tool)], input=json.dumps(payload).encode(),
                                           stdout=subprocess.PIPE, check=True, timeout=20).stdout)
    assert measurement["status"] == "estimated" and measurement["width_m"] < 2.5
    return SimpleNamespace(original=original, png=png, pixels=pixels, background=background, preview=preview,
                           measurement=measurement, both=request.param == "both")


@pytest.mark.parametrize("orientation", [1, 2, 6])
def test_bottleneck_comparison_watches_only_the_original_obstructed_edges(bottleneck_evidence, orientation):
    e = bottleneck_evidence
    original = e.png(e.pixels, orientation)
    _, source = segment_photo.load_photo_bytes(original)
    assert (source["width"], source["height"]) == (160, 96)
    preview = {**e.preview, "source": source}
    measurement = {**e.measurement, "source": source}
    def compare(pixels):
        return analysis_runtime.compare_bottleneck_frames(original, e.png(pixels, orientation), measurement, preview)

    # 같은 단면에서도 이전 통로 안의 차량만 움직이면 기존 양옆 병목 위치는 유지된다.
    passing = e.pixels.copy()
    passing[32:60, 103:116] = [180, 133, 70]
    assert compare(passing) == {"action": "reuse", "code": "unchanged"}
    # 이전 차가 이동하고 다른 위치가 좁아진다. 양쪽이 막혔을 때 한쪽만 옮겨도 동일 위치 유지로 보지 않는다.
    reopened = e.pixels.copy()
    old = (slice(32, 60), slice(120, 144) if e.both else slice(16, 97))
    reopened[old] = e.background[old]
    reopened[64:92, old[1]] = e.pixels[old]
    assert compare(reopened) == {"action": "measure", "code": "changed"}


def test_bottleneck_comparison_requires_matching_measurement_mask_and_frame_dimensions(bottleneck_evidence):
    e = bottleneck_evidence
    for measurement, preview in [
        (None, e.preview), (e.measurement, None),
        ({**e.measurement, "source": {**e.measurement["source"], "width": 1}}, e.preview),
        (e.measurement, {**e.preview, "mask": {**e.preview["mask"], "runs": [[0, 160 * 96]]}}),
        (e.measurement, {**e.preview, "mask": {**e.preview["mask"], "runs": [[13, 1]]}}),
    ]:
        assert analysis_runtime.compare_bottleneck_frames(e.original, e.original, measurement, preview) == {
            "action": "measure", "code": "no_comparable_roi"}
    wrong_photo = e.png(e.background)
    assert analysis_runtime.compare_bottleneck_frames(wrong_photo, wrong_photo, e.measurement, e.preview)["code"] == "no_comparable_roi"
    assert analysis_runtime.compare_bottleneck_frames(e.original, e.png(e.pixels[:-1]), e.measurement, e.preview)["code"] == "size_mismatch"


def minimum_result(request):
    reference = request["reference_width_m"]
    result = {
        "schema": "firelane.photo-width.v2",
        "source": request["preview"]["source"],
        "reference_width_m": reference,
        "status": "unavailable" if reference is None else "estimated",
        "width_m": None if reference is None else reference / 2,
        "ratio": None if reference is None else 0.5,
        "reason": "No GIS width" if reference is None else "Complete synthetic corridor",
        "measurement_kind": "image_roi_minimum",
        "selection_policy": "widest_complete_corridor",
        "scan": None,
        "bottleneck": None,
        "diagnostics": {
            "branch_rows": 0, "dead_end_runs": 0,
            "far_endpoint_count": 1, "multiple_complete_paths": False,
        },
        "method": "connected-road-minimum-v1",
        "human_confirmed": False,
        "review_required": True,
        "whole_road_minimum_width_m": None,
        "passability": None,
    }
    if reference is not None:
        result["scan"] = {
            "mask_y_start": 0, "mask_y_end": 1, "rows_checked": 2,
            "roi_points": [
                {"x": 0, "y": 0.5}, {"x": 2, "y": 0.5},
                {"x": 2, "y": 1.5}, {"x": 0, "y": 1.5},
            ],
        }
        result["bottleneck"] = {
            "kind": "row", "mask_y": 0, "mask_y_other": None,
            "reference_line": [{"x": 0, "y": 0.5}, {"x": 2, "y": 0.5}],
            "free_line": [{"x": 0, "y": 0.5}, {"x": 1, "y": 0.5}],
            "total_px": 2, "free_px": 1, "ratio": 0.5,
        }
    return result


@pytest.fixture
def workers(monkeypatch):
    data = b"synthetic PNG data: not a real photograph"
    state = SimpleNamespace(data=data, received=[], calls=[], created=0, closed=0, analyze_error=None,
                            analyze_timeouts=[], result_hook=None, close_error=None, preview_sha=None)

    class FakeSegmentationService:
        def __init__(self, model_dir=None):
            state.model_dir = model_dir
            state.created += 1

        def analyze(self, received, *, timeout):
            state.received.append(received)
            state.analyze_timeouts.append(timeout)
            if state.analyze_error:
                raise state.analyze_error
            return segment_photo.build_preview(
                {"sha256": state.preview_sha or hashlib.sha256(received).hexdigest(),
                 "width": 2, "height": 2},
                [0, 0, 13, 13], 0.01,
            )

        def close(self):
            state.closed += 1
            if state.close_error:
                raise state.close_error

    def fake_node(command, data=b"", **kwargs):
        request = json.loads(data)
        state.calls.append((command, request, kwargs))
        result = minimum_result(request)
        if state.result_hook:
            state.result_hook(result)
        return 0, json.dumps(result).encode()

    _, _, serve = analysis_runtime._load_pipeline()
    monkeypatch.setattr(serve, "LocalSegmentationService", FakeSegmentationService)
    monkeypatch.setattr(serve, "run_worker", fake_node)
    # 검사마다 계속 쓰는 서비스 보관함을 비워 다른 검사의 가짜 서비스가 남지 않게 한다.
    monkeypatch.setattr(analysis_runtime, "_SEGMENTATION_SERVICES", {})
    return state


def test_estimate_uses_photo_bytes_gis_width_and_existing_validation(workers):
    model = Path("private-model")
    result = analysis_runtime.analyze_photo(workers.data, 6.0, model_dir=model)

    command, request, options = workers.calls[0]
    # The returned preview is the same checked record the width worker measured, and the
    # measurement is the worker's own ROI·scan·bottleneck output, not a recomputation (§395).
    assert result == analysis_runtime.WidthEstimate("estimated", 3.0, 0.5,
                                                    "Complete synthetic corridor", request["preview"],
                                                    minimum_result(request))
    assert result.measurement["schema"] == "firelane.photo-width.v2"
    assert result.preview["schema"] == "firelane.segmentation-preview.v1"
    assert workers.received == [workers.data] and workers.closed == 0
    assert workers.analyze_timeouts == [75]
    assert workers.model_dir == model
    assert Path(command[1]).name == "estimate_photo_width.mjs"
    assert request["reference_width_m"] == 6.0
    assert request["preview"]["source"]["sha256"] == hashlib.sha256(workers.data).hexdigest()
    assert set(request) == {"preview", "reference_width_m"}
    assert options == {"timeout": 20, "max_output": 65536}


def test_unavailable_width_stays_unavailable_without_a_passability_guess(workers):
    result = analysis_runtime.analyze_photo(workers.data, None)

    assert result.status == "unavailable" and result.width_m is None
    assert workers.calls[0][1]["reference_width_m"] is None and workers.closed == 0
    # SegFormer finished, so its record stays available to explain the missing width.
    assert result.preview == workers.calls[0][1]["preview"]
    # The width tool's own reason (no ROI line) is kept as the measurement record.
    assert result.measurement == minimum_result(workers.calls[0][1])
    assert result.measurement["bottleneck"] is None


@pytest.mark.parametrize("field", ["MODEL_ID", "MODEL_REVISION", "WEIGHTS_SHA256"])
def test_stale_worker_identity_is_rejected_before_width_or_dacup(workers, monkeypatch, field):
    monkeypatch.setattr(segment_photo, field, "stale-b0-worker")
    with pytest.raises(analysis_runtime.AnalysisRuntimeError, match="dependency_unavailable"):
        analysis_runtime.analyze_photo(workers.data, 6.0)
    assert workers.calls == []
    assert workers.closed == 1


def test_dacup_config_hands_the_existing_dacup_mask_to_the_same_width_tool(workers, monkeypatch):
    """SegFormer + DaCUP(§396): the mask from tools/dacup_photo.py goes into the width request."""
    import dacup_photo

    calls = []

    def fake_dacup(data, preview, run_worker):
        calls.append((data, preview["source"], run_worker))
        return {"schema": "firelane.obstacle-mask.v1", "source": preview["source"]}

    monkeypatch.setattr(analysis_runtime, "_dacup_ready", lambda _module: True)
    monkeypatch.setattr(dacup_photo, "analyze", fake_dacup)
    result = analysis_runtime.analyze_photo(workers.data, 6.0, with_obstacles=True)

    _, request, _ = workers.calls[0]
    assert [(data, source) for data, source, _ in calls] == [(workers.data, request["preview"]["source"])]
    assert request["obstacles"] == result.obstacles == fake_dacup(workers.data, request["preview"], None)
    assert set(request) == {"preview", "reference_width_m", "obstacles"}


def test_missing_dacup_runtime_fails_before_any_model_without_segformer_fallback(workers, monkeypatch):
    monkeypatch.setattr(analysis_runtime, "_dacup_ready", lambda _module: False)

    with pytest.raises(analysis_runtime.AnalysisRuntimeError) as error:
        analysis_runtime.analyze_photo(workers.data, 6.0, with_obstacles=True)

    assert error.value.reason_code == "dependency_unavailable"
    assert workers.received == [] and workers.calls == []


@pytest.mark.parametrize(("exit_code", "reason"), [(3, "dependency_unavailable"), (2, "internal_error")])
def test_dacup_worker_exit_separates_a_missing_package_from_an_inference_failure(
        workers, monkeypatch, exit_code, reason):
    """Files exist but the DaCUP Python lacks a package: 09 §3.5b dependency_unavailable (§396)."""
    _, _, serve = analysis_runtime._load_pipeline()
    monkeypatch.setattr(analysis_runtime, "_dacup_ready", lambda _module: True)
    monkeypatch.setattr(serve, "run_worker", lambda *_args, **_kwargs: (exit_code, b""))

    with pytest.raises(analysis_runtime.AnalysisRuntimeError) as error:
        analysis_runtime.analyze_photo(workers.data, 6.0, with_obstacles=True)

    assert error.value.reason_code == reason
    # DaCUP 실패는 SegFormer 작업자의 상태와 무관하므로 다음 사진을 위해 열어 둔다.
    assert workers.closed == 0


def test_segformer_config_never_runs_dacup(workers, monkeypatch):
    import dacup_photo

    monkeypatch.setattr(dacup_photo, "analyze", lambda *_args: pytest.fail("DaCUP must not run"))
    result = analysis_runtime.analyze_photo(workers.data, 6.0)
    assert result.obstacles is None and "obstacles" not in workers.calls[0][1]


def test_consecutive_photos_reuse_one_open_segmentation_worker(workers):
    """§409: 회차의 사진마다 Python·torch를 새로 띄우지 않고 같은 작업자를 다시 쓴다."""
    first = analysis_runtime.analyze_photo(workers.data, 6.0)
    second = analysis_runtime.analyze_photo(workers.data, 6.0)

    assert first == second and first.status == "estimated"
    assert workers.received == [workers.data, workers.data]
    assert workers.created == 1 and workers.closed == 0


def test_runtime_failure_is_distinct_from_width_unavailable_and_replaces_worker(workers):
    _, _, serve = analysis_runtime._load_pipeline()
    workers.analyze_error = serve.LocalAnalysisError(503, "private model path")

    with pytest.raises(analysis_runtime.AnalysisRuntimeError) as error:
        analysis_runtime.analyze_photo(workers.data, 6.0)

    assert error.value.reason_code == "dependency_unavailable"
    assert "private model path" not in str(error.value)
    assert workers.calls == [] and workers.closed == 1
    # 닫혔거나 준비되지 않은 작업자는 버리고, 다음 사진은 새 작업자로 시작한다.
    workers.analyze_error = None
    assert analysis_runtime.analyze_photo(workers.data, 6.0).status == "estimated"
    assert workers.created == 2


def test_segmentation_timeout_fails_job_without_width_guess(workers):
    _, _, serve = analysis_runtime._load_pipeline()
    workers.analyze_error = serve.LocalAnalysisError(504, "private worker timeout")

    with pytest.raises(analysis_runtime.AnalysisRuntimeError) as error:
        analysis_runtime.analyze_photo(workers.data, 6.0)

    assert error.value.reason_code == "internal_error"
    assert workers.analyze_timeouts == [75]
    # 시간 초과한 프로세스는 serve의 작업자가 이미 버렸으므로 서비스는 그대로 다시 쓴다.
    assert workers.calls == [] and workers.closed == 0


def test_segmentation_evidence_for_another_photo_replaces_worker(workers):
    workers.preview_sha = "b" * 64

    with pytest.raises(analysis_runtime.AnalysisRuntimeError) as error:
        analysis_runtime.analyze_photo(workers.data, 6.0)

    assert error.value.reason_code == "internal_error"
    assert workers.calls == [] and workers.closed == 1
    workers.preview_sha = None
    assert analysis_runtime.analyze_photo(workers.data, 6.0).status == "estimated"
    assert workers.created == 2


def test_invalid_width_evidence_is_execution_error_and_keeps_segmentation_worker(workers):
    workers.result_hook = lambda result: result["source"].update(sha256="a" * 64)

    with pytest.raises(analysis_runtime.AnalysisRuntimeError) as error:
        analysis_runtime.analyze_photo(workers.data, 6.0)

    assert error.value.reason_code == "internal_error" and workers.closed == 0


def test_invalid_stored_bytes_do_not_start_ai_worker(workers):
    with pytest.raises(analysis_runtime.AnalysisRuntimeError) as error:
        analysis_runtime.analyze_photo(b"", 6.0)

    assert error.value.reason_code == "internal_error"
    assert workers.received == [] and workers.closed == 0


def test_invalid_gis_reference_does_not_run_ai_or_invent_metres(workers):
    result = analysis_runtime.analyze_photo(workers.data, 0.0)

    assert result == analysis_runtime.WidthEstimate(
        "unavailable", None, None, "invalid_reference_width",
    )
    assert workers.received == [] and workers.closed == 0


def test_plain_api_image_reports_missing_ai_dependency(tmp_path):

    with pytest.raises(analysis_runtime.AnalysisRuntimeError) as error:
        analysis_runtime.analyze_photo(b"synthetic", 6.0, tools_dir=tmp_path)

    assert error.value.reason_code == "dependency_unavailable"


def test_worker_cleanup_does_not_hide_original_analysis_failure(workers, caplog):
    _, _, serve = analysis_runtime._load_pipeline()
    workers.analyze_error = serve.LocalAnalysisError(503, "private analyze detail")
    workers.close_error = serve.LocalAnalysisError(503, "private cleanup detail")

    with caplog.at_level("INFO", logger="firelane_api.audit"):
        with pytest.raises(analysis_runtime.AnalysisRuntimeError) as error:
            analysis_runtime.analyze_photo(workers.data, 6.0)

    assert error.value.reason_code == "dependency_unavailable"
    assert "private" not in str(error.value) and "private" not in caplog.text
    assert workers.closed == 1
    # 정리하지 못한 사실은 감사 사건으로 남기고, 다음 사진은 새 작업자로 시작한다.
    assert "event=segmentation_worker" in caplog.text and "outcome=cleanup_failed" in caplog.text
    workers.analyze_error = workers.close_error = None
    assert analysis_runtime.analyze_photo(workers.data, 6.0).status == "estimated"
    assert workers.created == 2


def test_installed_ai_image_finds_tools_beside_health_check(monkeypatch, tmp_path):
    tools_dir = tmp_path / "app" / "tools"
    tools_dir.mkdir(parents=True)
    for name in ("serve.py", "segment_photo.py", "road_width_service.py",
                 "estimate_photo_width.mjs"):
        (tools_dir / name).touch()
    monkeypatch.setattr(
        analysis_runtime, "__file__",
        str(tmp_path / "app" / ".venv" / "lib" / "python3.12" / "site-packages"
            / "firelane_api" / "analysis_runtime.py"),
    )
    monkeypatch.setenv("FIRELANE_MODEL_HEALTH_CHECK",
                       str(tools_dir / "check_model_readiness.py"))
    monkeypatch.chdir(tmp_path)

    assert analysis_runtime.resolve_tools_dir() == tools_dir


def test_editable_checkout_finds_tools_without_health_check(monkeypatch, tmp_path):
    tools_dir = tmp_path / "repo" / "tools"
    tools_dir.mkdir(parents=True)
    for name in ("serve.py", "segment_photo.py", "road_width_service.py",
                 "estimate_photo_width.mjs"):
        (tools_dir / name).touch()
    monkeypatch.setattr(analysis_runtime, "__file__",
                        str(tmp_path / "repo" / "src" / "firelane_api"
                            / "analysis_runtime.py"))
    monkeypatch.delenv("FIRELANE_MODEL_HEALTH_CHECK", raising=False)
    monkeypatch.chdir(tmp_path)

    assert analysis_runtime.resolve_tools_dir() == tools_dir


def test_plain_api_image_finds_its_frame_comparator(monkeypatch, tmp_path):
    tools_dir = tmp_path / "tools"
    tools_dir.mkdir()
    (tools_dir / "frame_change.py").touch()
    installed_module = tmp_path / "lib" / "site-packages" / "firelane_api" / "analysis_runtime.py"
    monkeypatch.setattr(analysis_runtime, "__file__", str(installed_module))
    monkeypatch.delenv("FIRELANE_MODEL_HEALTH_CHECK", raising=False)
    monkeypatch.chdir(tmp_path)
    assert analysis_runtime.resolve_tools_dir(required_file="frame_change.py") == tools_dir


# --- 묶음 분석(#418): 작업자가 여러 장을 받으면 교환 한 번, 아니면 한 장씩. 결과는 사진마다 분리한다.


def many_worker(workers, monkeypatch):
    """analyze_many를 제공하는 가짜 서비스. 사진마다 기록이나 LocalAnalysisError를 돌려준다."""
    _, _, serve = analysis_runtime._load_pipeline()
    single = serve.LocalSegmentationService
    workers.many_calls = []
    workers.bad = None

    class ManyFake(single):
        def analyze_many(self, photos, *, timeout):
            workers.many_calls.append(list(photos))
            replies = []
            for photo in photos:
                if photo == workers.bad:
                    replies.append(serve.LocalAnalysisError(422, "private photo problem"))
                    continue
                try:
                    replies.append(self.analyze(photo, timeout=timeout))
                except Exception as exc:
                    replies.append(exc)
            return replies

    monkeypatch.setattr(serve, "LocalSegmentationService", ManyFake)
    return serve


def test_batch_uses_one_exchange_when_the_worker_takes_many_photos(workers, monkeypatch):
    many_worker(workers, monkeypatch)
    photos = [b"photo one", b"photo two", b"photo three"]

    outcomes = analysis_runtime.analyze_photos([(photo, 6.0, False) for photo in photos])

    assert workers.many_calls == [photos] and workers.created == 1 and workers.closed == 0
    assert [outcome.status for outcome in outcomes] == ["estimated"] * 3
    assert [call[1]["preview"]["source"]["sha256"] for call in workers.calls] == [
        hashlib.sha256(photo).hexdigest() for photo in photos]


def test_batch_falls_back_to_one_photo_at_a_time_without_analyze_many(workers):
    photos = [b"photo one", b"photo two"]

    outcomes = analysis_runtime.analyze_photos([(photo, 6.0, False) for photo in photos])

    assert workers.received == photos and workers.created == 1
    assert [outcome.status for outcome in outcomes] == ["estimated", "estimated"]


def test_invalid_bytes_and_invalid_reference_are_kept_out_of_the_worker_batch(workers, monkeypatch):
    many_worker(workers, monkeypatch)

    outcomes = analysis_runtime.analyze_photos([(b"", 6.0, False), (workers.data, 6.0, False),
                                                (workers.data, 0.0, False)])

    assert workers.many_calls == [[workers.data]]
    assert isinstance(outcomes[0], analysis_runtime.AnalysisRuntimeError)
    assert outcomes[0].reason_code == "internal_error"
    assert outcomes[1].status == "estimated"
    assert outcomes[2].status == "unavailable" and outcomes[2].reason == "invalid_reference_width"


def test_one_bad_photo_in_a_batch_fails_alone_and_keeps_the_worker(workers, monkeypatch):
    many_worker(workers, monkeypatch)
    workers.bad = b"broken bytes"

    outcomes = analysis_runtime.analyze_photos([(b"good one", 6.0, False), (workers.bad, 6.0, False),
                                                (b"good two", 6.0, False)])

    assert isinstance(outcomes[1], analysis_runtime.AnalysisRuntimeError)
    assert outcomes[1].reason_code == "internal_error"
    assert "private photo problem" not in str(outcomes[1])
    assert outcomes[0].status == outcomes[2].status == "estimated"
    assert workers.closed == 0 and len(workers.calls) == 2


def test_not_ready_batch_fails_every_photo_once_and_replaces_the_worker(workers, monkeypatch):
    serve = many_worker(workers, monkeypatch)
    workers.analyze_error = serve.LocalAnalysisError(503, "private model path")

    outcomes = analysis_runtime.analyze_photos([(b"photo one", 6.0, False), (b"photo two", 6.0, False)])

    assert all(outcome.reason_code == "dependency_unavailable" for outcome in outcomes)
    assert workers.closed == 1 and workers.calls == []
    workers.analyze_error = None
    assert analysis_runtime.analyze_photo(workers.data, 6.0).status == "estimated"
    assert workers.created == 2


def test_evidence_for_another_photo_retires_the_worker_and_fails_the_rest_unsent(workers):
    """한 장씩 보내는 길에서 작업자를 버리면, 아직 안 보낸 사진은 보내지 않고 같은 오류로 끝낸다."""
    workers.preview_sha = "b" * 64

    outcomes = analysis_runtime.analyze_photos([(b"photo one", 6.0, False), (b"photo two", 6.0, False)])

    assert workers.received == [b"photo one"] and workers.closed == 1
    assert [outcome.reason_code for outcome in outcomes] == ["internal_error", "internal_error"]
    assert outcomes[0] is not outcomes[1]


@pytest.mark.parametrize("source", [None, [], "invalid-source"])
@pytest.mark.parametrize("batched", [False, True])
def test_malformed_source_preserves_prior_result_and_replaces_worker(workers, monkeypatch, source, batched):
    """잘못된 근거 앞의 정상 결과는 보존하고, 그 뒤 답은 버린 뒤 새 작업자로 다시 시작한다."""
    _, _, serve = analysis_runtime._load_pipeline()
    original_analyze = serve.LocalSegmentationService.analyze
    photos = [b"good before", b"malformed source", b"after retired"]

    def analyze_with_malformed_source(self, data, *, timeout):
        preview = original_analyze(self, data, timeout=timeout)
        if data == photos[1]:
            preview["source"] = source
        return preview

    monkeypatch.setattr(serve.LocalSegmentationService, "analyze", analyze_with_malformed_source)
    if batched:
        many_worker(workers, monkeypatch)

    outcomes = analysis_runtime.analyze_photos([(photo, 6.0, False) for photo in photos])

    assert outcomes[0].status == "estimated" and outcomes[0].width_m == 3.0
    assert all(isinstance(outcome, analysis_runtime.AnalysisRuntimeError)
               and outcome.reason_code == "internal_error" for outcome in outcomes[1:])
    assert outcomes[1] is not outcomes[2]
    assert workers.closed == 1 and len(workers.calls) == 1
    assert workers.received == (photos if batched else photos[:2])
    assert None not in analysis_runtime._SEGMENTATION_SERVICES
    assert analysis_runtime.analyze_photo(workers.data, 6.0).status == "estimated"
    assert workers.created == 2


def test_missing_dacup_runtime_fails_only_the_dacup_photos_of_a_batch(workers, monkeypatch):
    many_worker(workers, monkeypatch)
    monkeypatch.setattr(analysis_runtime, "_dacup_ready", lambda _module: False)

    outcomes = analysis_runtime.analyze_photos([(b"segformer photo", 6.0, False), (b"dacup photo", 6.0, True)])

    assert workers.many_calls == [[b"segformer photo"]]
    assert outcomes[0].status == "estimated"
    assert isinstance(outcomes[1], analysis_runtime.AnalysisRuntimeError)
    assert outcomes[1].reason_code == "dependency_unavailable"
