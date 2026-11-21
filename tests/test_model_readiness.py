"""Model-readiness control flow uses doubles; Docker checks real inference."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import check_model_readiness as readiness
import pytest

from contracts.model_readiness import MODEL_READINESS_FAILURE_REASONS, MODEL_READINESS_SCHEMA


@pytest.fixture
def model(monkeypatch):
    state = SimpleNamespace(
        calls=[], closed=0, verify_error=None, image_error=None,
        inference_error=None, close_error=None,
    )
    for name in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE", "HF_HUB_DISABLE_TELEMETRY"):
        monkeypatch.setenv(name, "0")

    def assert_offline():
        assert os.environ["HF_HUB_OFFLINE"] == "1"
        assert os.environ["TRANSFORMERS_OFFLINE"] == "1"
        assert os.environ["HF_HUB_DISABLE_TELEMETRY"] == "1"

    def verify(path):
        assert_offline()
        state.calls.append(("verify", path))
        if state.verify_error:
            raise state.verify_error

    def close():
        state.closed += 1
        print("private cleanup stdout must be hidden")
        print("private cleanup stderr must be hidden", file=sys.stderr)
        if state.close_error:
            raise state.close_error

    state.photo = SimpleNamespace(close=close)

    def new_image(mode, size, color):
        state.calls.append(("new", mode, size, color))
        if state.image_error:
            raise state.image_error
        return state.photo

    def infer(photo, path):
        assert_offline()
        state.calls.append(("infer", photo, path))
        print("private-model-path: stdout must be hidden")
        print("private-model-path: stderr must be hidden", file=sys.stderr)
        if state.inference_error:
            raise state.inference_error
        return object(), 0.01

    monkeypatch.setattr(readiness.segment_photo, "verify_model_files", verify)
    monkeypatch.setattr(readiness.segment_photo, "infer_labels", infer)
    monkeypatch.setitem(sys.modules, "PIL", SimpleNamespace(Image=SimpleNamespace(new=new_image)))
    return state


def test_validated_model_runs_existing_inference_on_synthetic_image_then_closes(model, capsys):
    model_dir = Path("private-model-directory")
    assert readiness.check_ready(model_dir) == "ready"
    assert model.calls == [
        ("verify", model_dir),
        ("new", "RGB", (32, 32), (0, 0, 0)),
        ("infer", model.photo, model_dir),
    ]
    assert model.closed == 1
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize("error", [
    OSError("secret model file path"),
    ValueError("secret model hash mismatch"),
    TypeError("secret invalid model configuration"),
])
def test_invalid_model_never_allocates_or_runs_an_image(model, capsys, error):
    model.verify_error = error
    model_dir = Path("private-model-directory")
    assert readiness.check_ready(model_dir) == "model_files_invalid"
    assert model.calls == [("verify", model_dir)]
    assert model.closed == 0
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize(("error", "reason"), [
    (ImportError("secret dependency path"), "dependency_missing"),
    (RuntimeError("secret inference details"), "inference_failed"),
    (ValueError("secret preprocessing configuration"), "inference_failed"),
])
def test_inference_failure_closes_synthetic_image_and_hides_details(model, capsys, error, reason):
    model.inference_error = error
    assert readiness.check_ready(Path("private-model-directory")) == reason
    assert model.closed == 1
    assert model.calls[-1][0] == "infer"
    assert capsys.readouterr() == ("", "")


def test_missing_image_dependency_returns_unready(model, monkeypatch, capsys):
    monkeypatch.setitem(sys.modules, "PIL", None)
    assert readiness.check_ready(Path("private-model-directory")) == "dependency_missing"
    assert [call[0] for call in model.calls] == ["verify"]
    assert model.closed == 0
    assert capsys.readouterr() == ("", "")


def test_image_cleanup_failure_does_not_emit_a_traceback_or_ready(model, capsys):
    model.close_error = RuntimeError("secret image details")
    assert readiness.check_ready(Path("private-model-directory")) == "image_cleanup_failed"
    assert model.closed == 1
    assert capsys.readouterr() == ("", "")


def test_image_creation_failure_is_distinct_from_inference_failure(model, capsys):
    model.image_error = RuntimeError("secret image preparation details")
    assert readiness.check_ready(Path("private-model-directory")) == "image_prepare_failed"
    assert [call[0] for call in model.calls] == ["verify", "new"]
    assert model.closed == 0
    assert capsys.readouterr() == ("", "")


def test_cleanup_failure_preserves_the_original_inference_failure(model, capsys):
    model.inference_error = ImportError("secret dependency path")
    model.close_error = RuntimeError("secret cleanup details")
    assert readiness.check_ready(Path("private-model-directory")) == "dependency_missing"
    assert model.closed == 1
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize("ready", [True, False])
def test_cli_emits_only_shared_contract_and_matching_exit_status(model, capsys, ready):
    if not ready:
        model.inference_error = RuntimeError("secret model details")
    code = readiness.main(["--model-dir", "private-model-directory"])
    output = capsys.readouterr()
    assert code == (0 if ready else 1)
    payload = json.loads(output.out)
    if ready:
        assert payload.pop("model") == {
            "id": readiness.segment_photo.MODEL_ID,
            "revision": readiness.segment_photo.MODEL_REVISION,
            "weights_sha256": readiness.segment_photo.WEIGHTS_SHA256,
        }
    assert payload == {
        "schema": MODEL_READINESS_SCHEMA,
        "ready": ready,
        "reason": "ready" if ready else "inference_failed",
    }
    assert len(output.out.splitlines()) == 1
    assert output.err == ""
    assert "private" not in output.out and "secret" not in output.out


def test_cli_requires_explicit_model_directory(capsys):
    with pytest.raises(SystemExit) as exc:
        readiness.main([])
    assert exc.value.code == 2
    assert capsys.readouterr().out == ""


def test_real_cli_missing_model_returns_safe_contract_without_loading_dependencies():
    root = Path(__file__).resolve().parents[1]
    result = subprocess.run(
        [sys.executable, "-B", str(root / "tools" / "check_model_readiness.py"),
         "--model-dir", str(root / "model-not-present-for-readiness-check")],
        env={**os.environ, "PYTHONPATH": str(root / "src")},
        capture_output=True, text=True, check=False, timeout=15,
    )
    assert result.returncode == 1
    assert json.loads(result.stdout) == {
        "schema": MODEL_READINESS_SCHEMA,
        "ready": False,
        "reason": "model_files_invalid",
    }
    assert len(result.stdout.splitlines()) == 1
    assert result.stderr == ""


def test_real_cli_works_in_ai_python_without_repository_packages():
    """API는 PYTHONPATH 없이 별도 AI Python으로 실행한다. 그 환경에는 contracts가 없다.

    -S·-E·-s로 site-packages·PYTHONPATH·사용자 경로를 빼서 그 환경을 흉내 낸다.
    """
    root = Path(__file__).resolve().parents[1]
    isolated = [sys.executable, "-S", "-E", "-s", "-B"]
    probe = subprocess.run([*isolated, "-c", "import contracts"], cwd=root,
                           capture_output=True, check=False, timeout=15)
    assert probe.returncode != 0, "흉내 낸 AI Python에서 contracts를 불러오면 이 검사가 의미 없다"
    result = subprocess.run(
        [*isolated, str(root / "tools" / "check_model_readiness.py"),
         "--model-dir", str(root / "model-not-present-for-readiness-check")],
        cwd=root, capture_output=True, text=True, check=False, timeout=15,
    )
    assert result.returncode == 1
    assert json.loads(result.stdout) == {
        "schema": MODEL_READINESS_SCHEMA,
        "ready": False,
        "reason": "model_files_invalid",
    }
    assert result.stderr == ""


@pytest.mark.parametrize(("attribute", "error"), [
    ("verify_error", ValueError("private model hash")),
    ("image_error", RuntimeError("private image configuration")),
    ("inference_error", ImportError("private dependency path")),
    ("inference_error", RuntimeError("private inference details")),
    ("close_error", RuntimeError("private cleanup details")),
])
def test_all_failure_phases_emit_only_shared_allowlisted_codes(model, capsys, attribute, error):
    setattr(model, attribute, error)
    assert readiness.main(["--model-dir", "private-model-directory"]) == 1
    output = capsys.readouterr()
    result = json.loads(output.out)
    assert result["ready"] is False
    assert result["reason"] in MODEL_READINESS_FAILURE_REASONS
    assert "private" not in output.out
    assert output.err == ""
