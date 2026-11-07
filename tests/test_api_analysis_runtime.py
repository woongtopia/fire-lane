"""The API adapter uses the reviewed workers without a model, Node or photo files."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
import segment_photo

from firelane_api import analysis_runtime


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
    state = SimpleNamespace(data=data, received=[], calls=[], closed=0, analyze_error=None,
                            analyze_timeouts=[], result_hook=None, close_error=None)

    class FakeSegmentationService:
        def __init__(self, model_dir=None):
            state.model_dir = model_dir

        def analyze(self, received, *, timeout):
            state.received.append(received)
            state.analyze_timeouts.append(timeout)
            if state.analyze_error:
                raise state.analyze_error
            return segment_photo.build_preview(
                {"sha256": hashlib.sha256(received).hexdigest(), "width": 2, "height": 2},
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
    assert workers.received == [workers.data] and workers.closed == 1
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
    assert workers.calls[0][1]["reference_width_m"] is None and workers.closed == 1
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
    assert workers.closed == 1


def test_segformer_config_never_runs_dacup(workers, monkeypatch):
    import dacup_photo

    monkeypatch.setattr(dacup_photo, "analyze", lambda *_args: pytest.fail("DaCUP must not run"))
    result = analysis_runtime.analyze_photo(workers.data, 6.0)
    assert result.obstacles is None and "obstacles" not in workers.calls[0][1]


def test_runtime_failure_is_distinct_from_width_unavailable_and_closes_worker(workers):
    _, _, serve = analysis_runtime._load_pipeline()
    workers.analyze_error = serve.LocalAnalysisError(503, "private model path")

    with pytest.raises(analysis_runtime.AnalysisRuntimeError) as error:
        analysis_runtime.analyze_photo(workers.data, 6.0)

    assert error.value.reason_code == "dependency_unavailable"
    assert "private model path" not in str(error.value)
    assert workers.calls == [] and workers.closed == 1


def test_segmentation_timeout_fails_job_without_width_guess(workers):
    _, _, serve = analysis_runtime._load_pipeline()
    workers.analyze_error = serve.LocalAnalysisError(504, "private worker timeout")

    with pytest.raises(analysis_runtime.AnalysisRuntimeError) as error:
        analysis_runtime.analyze_photo(workers.data, 6.0)

    assert error.value.reason_code == "internal_error"
    assert workers.analyze_timeouts == [75]
    assert workers.calls == [] and workers.closed == 1


def test_invalid_worker_evidence_is_execution_error_and_closes_worker(workers):
    workers.result_hook = lambda result: result["source"].update(sha256="a" * 64)

    with pytest.raises(analysis_runtime.AnalysisRuntimeError) as error:
        analysis_runtime.analyze_photo(workers.data, 6.0)

    assert error.value.reason_code == "internal_error" and workers.closed == 1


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


def test_worker_cleanup_failure_cannot_be_published_as_an_estimate(workers):
    _, _, serve = analysis_runtime._load_pipeline()
    workers.close_error = serve.LocalAnalysisError(503, "private cleanup detail")

    with pytest.raises(analysis_runtime.AnalysisRuntimeError) as error:
        analysis_runtime.analyze_photo(workers.data, 6.0)

    assert error.value.reason_code == "dependency_unavailable"
    assert "private cleanup detail" not in str(error.value)
    assert workers.closed == 1


def test_worker_cleanup_does_not_hide_original_analysis_failure(workers):
    _, _, serve = analysis_runtime._load_pipeline()
    workers.analyze_error = serve.LocalAnalysisError(500, "private analyze detail")
    workers.close_error = serve.LocalAnalysisError(503, "private cleanup detail")

    with pytest.raises(analysis_runtime.AnalysisRuntimeError) as error:
        analysis_runtime.analyze_photo(workers.data, 6.0)

    assert error.value.reason_code == "internal_error"
    assert "private" not in str(error.value)
    assert workers.closed == 1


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
