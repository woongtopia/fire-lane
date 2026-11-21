"""One-photo runtime checks use synthetic workers, never a model or network."""
from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path
from types import SimpleNamespace

import check_ai_runtime as runtime
import pytest
import segment_photo


def minimum_result(request):
    """A two-row corridor whose independent reference is supplied by the caller."""
    reference = request["reference_width_m"]
    result = {
        "schema": "firelane.photo-width.v2",
        "source": request["preview"]["source"],
        "reference_width_m": reference,
        "status": "unavailable" if reference is None else "estimated",
        "width_m": None if reference is None else reference / 2,
        "ratio": None if reference is None else 0.5,
        "reason": "Synthetic corridor; reference unavailable" if reference is None
        else "Synthetic complete corridor",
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
def workers(monkeypatch, tmp_path):
    photo = tmp_path / "private-input-name.jpg"
    data = b"synthetic photo bytes: no real photograph"
    photo.write_bytes(data)
    state = SimpleNamespace(
        photo=photo, data=data, created=[], received=[], calls=[], closed=0,
        analyze_error=None, preview_hook=None, node_error=None, node_code=0,
        result_hook=None, raw_output=None, close_error=None,
    )

    class FakeSegmentationService:
        def __init__(self, model_dir=None):
            state.created.append(model_dir)
            self._analysis_worker = SimpleNamespace(closed=False)

        def analyze(self, received):
            state.received.append(received)
            if state.analyze_error:
                raise state.analyze_error
            preview = segment_photo.build_preview(
                {"sha256": hashlib.sha256(received).hexdigest(), "width": 2, "height": 2},
                [0, 0, 13, 13], 0.01,
            )
            if state.preview_hook:
                state.preview_hook(preview)
            return preview

        def close(self):
            state.closed += 1
            if state.close_error:
                raise state.close_error
            self._analysis_worker.closed = True

    def fake_node(command, data=b"", **kwargs):
        request = json.loads(data)
        state.calls.append((command, request, kwargs))
        if state.node_error:
            raise state.node_error
        result = minimum_result(request)
        if state.result_hook:
            state.result_hook(result)
        output = state.raw_output if state.raw_output is not None else json.dumps(result).encode()
        return state.node_code, output

    monkeypatch.setattr(runtime.serve, "LocalSegmentationService", FakeSegmentationService)
    monkeypatch.setattr(runtime.serve, "run_worker", fake_node)
    return state


def test_supplied_photo_and_reference_use_existing_worker_and_close_without_leaking_source(workers):
    model_dir = workers.photo.parent / "private-model-directory"
    result = runtime.run_check(workers.photo, model_dir=model_dir, reference_width_m=6.0)

    assert result["status"] == "ok"
    assert result["width_status"] == "estimated"
    assert result["width_m"] == 3.0 and result["ratio"] == 0.5
    assert result["review_required"] is True and result["passability"] is None
    assert result["worker_closed"] is True and workers.closed == 1
    assert workers.created == [model_dir] and workers.received == [workers.data]
    assert workers.photo.read_bytes() == workers.data
    command, request, options = workers.calls[0]
    assert any(Path(part).name == "estimate_photo_width.mjs" for part in command)
    assert request["reference_width_m"] == 6.0
    assert request["preview"]["source"]["sha256"] == hashlib.sha256(workers.data).hexdigest()
    assert options["timeout"] > 0 and options["max_output"] > 0
    serialized = json.dumps(result)
    assert workers.photo.name not in serialized and str(model_dir) not in serialized
    assert hashlib.sha256(workers.data).hexdigest() not in serialized


def test_missing_reference_does_not_invent_metres_or_fail_a_working_runtime(workers):
    result = runtime.run_check(workers.photo)

    assert result["status"] == "ok" and result["width_status"] == "unavailable"
    assert result["width_m"] is None
    assert result["review_required"] is True and result["passability"] is None
    assert result["worker_closed"] is True and workers.closed == 1
    assert workers.calls[0][1]["reference_width_m"] is None


@pytest.mark.parametrize("failure", ["segmentation", "node_exception", "node_exit", "node_json"])
def test_worker_failures_always_close_segmentation_service(workers, failure):
    private_message = "private-model-directory fake-secret-value"
    if failure == "segmentation":
        workers.analyze_error = runtime.serve.LocalAnalysisError(503, private_message)
    elif failure == "node_exception":
        workers.node_error = runtime.serve.LocalAnalysisError(500, private_message)
    elif failure == "node_exit":
        workers.node_code = 1
        workers.raw_output = private_message.encode()
    else:
        workers.raw_output = b"not valid JSON: fake-secret-value"

    with pytest.raises(runtime.RuntimeCheckError) as exc:
        runtime.run_check(workers.photo, reference_width_m=6.0)

    assert workers.closed == 1
    assert "fake-secret-value" not in str(exc.value)
    if failure == "segmentation":
        assert workers.calls == []


def test_segmentation_source_must_match_the_read_photo_before_width_worker_runs(workers):
    workers.preview_hook = lambda preview: preview["source"].update(sha256="a" * 64)

    with pytest.raises(runtime.RuntimeCheckError):
        runtime.run_check(workers.photo, reference_width_m=6.0)

    assert workers.closed == 1 and workers.calls == []


@pytest.mark.parametrize("mutation", ["source", "width", "passability", "scan"])
def test_inconsistent_width_evidence_is_rejected_and_worker_closed(workers, mutation):
    def change(result):
        if mutation == "source":
            result["source"] = {**result["source"], "sha256": "b" * 64}
        elif mutation == "width":
            result["width_m"] = 99.0
        elif mutation == "passability":
            result["passability"] = "passable"
        else:
            result["scan"]["rows_checked"] = 1

    workers.result_hook = change
    with pytest.raises(runtime.RuntimeCheckError):
        runtime.run_check(workers.photo, reference_width_m=6.0)
    assert workers.closed == 1


def test_oversized_input_is_rejected_before_analysis(workers, monkeypatch):
    limit = len(workers.data) - 1
    monkeypatch.setattr(segment_photo, "MAX_PHOTO_BYTES", limit)
    read_sizes = []
    original_open = Path.open

    class BoundedPhoto(io.BytesIO):
        def read(self, size=-1):
            read_sizes.append(size)
            assert 0 < size <= limit + 1
            return super().read(size)

    def open_photo(path, mode="r", *args, **kwargs):
        if path == workers.photo and mode == "rb":
            return BoundedPhoto(workers.data)
        return original_open(path, mode, *args, **kwargs)

    monkeypatch.setattr(Path, "open", open_photo)
    with pytest.raises(runtime.RuntimeCheckError):
        runtime.run_check(workers.photo)
    assert read_sizes
    assert workers.received == [] and workers.calls == []
    assert workers.closed == len(workers.created)


@pytest.mark.parametrize("reference", [0, -1, float("nan"), float("inf"), True])
def test_invalid_reference_never_reaches_model_or_width_worker(workers, reference):
    with pytest.raises(runtime.RuntimeCheckError):
        runtime.run_check(workers.photo, reference_width_m=reference)
    assert workers.received == [] and workers.calls == []
    assert workers.closed == len(workers.created)


def test_cli_reports_unavailable_width_as_successful_runtime(workers, capsys):
    assert runtime.main(["--photo", str(workers.photo)]) == 0
    captured = capsys.readouterr()
    result = json.loads(captured.out)
    assert result["status"] == "ok" and result["width_status"] == "unavailable"
    assert result["worker_closed"] is True and workers.closed == 1
    assert captured.err == ""


def test_cli_failure_reports_only_safe_code_without_exception_or_private_paths(workers, capsys):
    workers.analyze_error = runtime.serve.LocalAnalysisError(
        503, f"token=fake-secret-value model={workers.photo.parent}"
    )
    assert runtime.main(["--photo", str(workers.photo)]) == 1
    captured = capsys.readouterr()
    result = json.loads(captured.out)
    assert set(result) == {"status", "reason"}
    assert result["status"] == "failed" and result["reason"]
    assert workers.closed == 1
    assert "fake-secret-value" not in captured.out + captured.err
    assert str(workers.photo.parent) not in captured.out + captured.err
    assert "Traceback" not in captured.out + captured.err


@pytest.mark.parametrize("missing_field", ["width_m", "ratio", "passability"])
def test_cli_incomplete_unavailable_result_is_safe_failure_and_closes_worker(
    workers, capsys, missing_field,
):
    workers.result_hook = lambda result: result.pop(missing_field)

    assert runtime.main(["--photo", str(workers.photo)]) == 1

    captured = capsys.readouterr()
    assert json.loads(captured.out) == {"status": "failed", "reason": "width_result_invalid"}
    assert captured.err == "" and workers.closed == 1


def test_cleanup_failure_cannot_be_reported_as_success(workers, capsys):
    workers.close_error = runtime.serve.LocalAnalysisError(500, "private cleanup detail")

    assert runtime.main(["--photo", str(workers.photo)]) == 1

    captured = capsys.readouterr()
    assert json.loads(captured.out) == {"status": "failed", "reason": "worker_cleanup_failed"}
    assert captured.err == "" and workers.closed == 1
    assert "private cleanup detail" not in captured.out
