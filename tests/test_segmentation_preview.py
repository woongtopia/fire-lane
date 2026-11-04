"""Preview contract and local-file safety checks; no model or network is used."""
from __future__ import annotations

import hashlib
import json
import subprocess
import sys
from pathlib import Path

import pytest
import segment_photo as preview
from PIL import Image


def test_row_major_runs_round_trip_and_coalesce_across_rows():
    values = [0, 0, 1, 1, 1, 0]
    runs = preview.encode_runs(values, width=3, height=2)
    assert runs == [[0, 2], [1, 3], [0, 1]]
    assert [label for label, count in runs for _ in range(count)] == values


@pytest.mark.parametrize("values", [[-1], [19], [True], [0.5], [], [0, 1]])
def test_run_encoder_rejects_invalid_labels_and_pixel_counts(values):
    with pytest.raises(preview.PreviewError):
        preview.encode_runs(values, width=1, height=1)


@pytest.mark.parametrize(("width", "height", "expected"), [
    (6000, 4000, (1024, 683)),
    (4000, 6000, (683, 1024)),
    (2048, 1365, (1024, 683)),
    (512, 400, (512, 400)),
    (10, 10, (10, 10)),
])
def test_mask_size_preserves_aspect_with_rounding_without_upscaling(width, height, expected):
    assert preview.mask_size(width, height) == expected


def test_exif_orientation_matches_browser_dimensions_without_mutating_source(tmp_path):
    path = tmp_path / "private-photo.jpg"
    image = Image.new("RGB", (4, 2), color=(20, 80, 160))
    exif = image.getexif()
    exif[274] = 6
    exif[270] = "private description must not be exported"
    image.save(path, exif=exif)
    original = path.read_bytes()
    photo, source = preview.load_photo(path)
    try:
        assert photo.size == (2, 4)
        assert photo.mode == "RGB"
        assert source == {
            "sha256": hashlib.sha256(original).hexdigest(), "width": 2, "height": 4,
        }
    finally:
        photo.close()
    assert path.read_bytes() == original


def test_oversized_photo_dimensions_fail_before_decoding(monkeypatch, tmp_path):
    path = tmp_path / "image.png"
    Image.new("RGB", (3, 3)).save(path)
    monkeypatch.setattr(preview, "MAX_PHOTO_PIXELS", 8)
    with pytest.raises(preview.PreviewError, match="dimensions"):
        preview.load_photo(path)


def test_output_blocks_repo_even_through_normalized_parent_traversal(tmp_path, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    monkeypatch.setattr(preview, "REPOSITORY_ROOT", repo)
    with pytest.raises(preview.PreviewError, match="outside the repository"):
        preview.validate_output(repo / "child" / ".." / "preview.json")


def test_existing_output_is_never_overwritten(tmp_path):
    output = tmp_path / "preview.json"
    output.write_text("keep user data", encoding="utf-8")
    with pytest.raises(preview.PreviewError, match="already exists"):
        preview.write_preview(output, {"test": True})
    assert output.read_text(encoding="utf-8") == "keep user data"


def test_output_rechecks_exclusive_creation_race(tmp_path, monkeypatch):
    output = tmp_path / "preview.json"

    def create_after_validation(_path):
        output.write_text("created concurrently", encoding="utf-8")
        return output

    monkeypatch.setattr(preview, "validate_output", create_after_validation)
    with pytest.raises(FileExistsError):
        preview.write_preview(output, {})
    assert output.read_text(encoding="utf-8") == "created concurrently"


def test_contract_is_pixel_only_and_whitelists_source_metadata():
    source = {
        "sha256": "a" * 64, "width": 3, "height": 2,
        "filename": "private.jpg", "exif": "private", "path": "private",
    }
    result = preview.build_preview(source, [0, 0, 1, 1, 1, 13], 0.025)
    schema_path = Path(__file__).resolve().parents[1] / "src/contracts/segmentation_preview.schema.json"
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    assert set(result) == set(schema["required"])
    assert result["schema"] == schema["properties"]["schema"]["const"]
    assert result["labels"] == schema["properties"]["labels"]["const"]
    assert result["width_m"] is None and result["passability"] is None
    assert set(result["source"]) == {"sha256", "width", "height"}
    assert "private" not in json.dumps(result)
    assert sum(count for _, count in result["mask"]["runs"]) == 6
    for field, spec in schema["properties"]["model"]["properties"].items():
        if "const" in spec:
            assert result["model"][field] == spec["const"]
    variants = schema["properties"]["model"]["oneOf"]
    assert sum(all(result["model"][key] == spec["const"]
                   for key, spec in variant["properties"].items()) for variant in variants) == 1
    assert result["model"]["id"] == "nvidia/segformer-b2-finetuned-cityscapes-1024-1024"


@pytest.mark.parametrize("seconds", [float("nan"), float("inf"), -1.0])
def test_nonfinite_or_negative_timing_is_not_serialized(seconds):
    with pytest.raises(preview.PreviewError, match="timing"):
        preview.build_preview({"sha256": "a" * 64, "width": 1, "height": 1}, [0], seconds)


def test_corrupt_weights_are_rejected_without_loading_model(tmp_path):
    for filename in ("config.json", "preprocessor_config.json"):
        (tmp_path / filename).write_text("{}", encoding="utf-8")
    (tmp_path / "model.safetensors").write_bytes(b"untrusted weights")
    with pytest.raises(preview.PreviewError, match="checksum"):
        preview.verify_model_files(tmp_path)


def test_cityscapes_label_mapping_is_verified_before_inference(tmp_path, monkeypatch):
    weights = b"test-only weight placeholder"
    (tmp_path / "model.safetensors").write_bytes(weights)
    (tmp_path / "preprocessor_config.json").write_text("{}", encoding="utf-8")
    monkeypatch.setattr(preview, "WEIGHTS_SHA256", hashlib.sha256(weights).hexdigest())
    config = {"model_type": "segformer", "id2label": {str(i): x for i, x in enumerate(preview.LABELS)}}
    (tmp_path / "config.json").write_text(json.dumps(config), encoding="utf-8")
    preview.verify_model_files(tmp_path)
    config["id2label"]["0"] = "not road"
    (tmp_path / "config.json").write_text(json.dumps(config), encoding="utf-8")
    with pytest.raises(preview.PreviewError, match="labels"):
        preview.verify_model_files(tmp_path)


def test_changed_source_rejects_result_without_creating_output(tmp_path, monkeypatch):
    path = tmp_path / "photo.png"
    output = tmp_path / "preview.json"
    Image.new("RGB", (2, 2)).save(path)
    monkeypatch.setattr(preview, "verify_model_files", lambda _path: None)

    class FakeLabels:
        def reshape(self, _size):
            return [0] * 4

    def infer_and_change_source(_photo, _model_dir):
        Image.new("RGB", (2, 2), "red").save(path)
        return FakeLabels(), 0.01

    monkeypatch.setattr(preview, "infer_labels", infer_and_change_source)
    with pytest.raises(preview.PreviewError, match="changed during analysis"):
        preview.run(path, tmp_path, output)
    assert not output.exists()


def test_module_import_does_not_load_model_dependencies():
    script = Path(preview.__file__).resolve()
    code = (
        "import runpy,sys; runpy.run_path(sys.argv[1],run_name='preview_import_check'); "
        "assert 'torch' not in sys.modules; assert 'transformers' not in sys.modules"
    )
    completed = subprocess.run(
        [sys.executable, "-I", "-c", code, str(script)],
        capture_output=True, text=True, check=False,
    )
    assert completed.returncode == 0, completed.stderr

@pytest.mark.parametrize("image_format", ["PNG", "JPEG", "WEBP"])
def test_memory_decode_preserves_file_hash_and_matches_file_decode(tmp_path, image_format):
    path = tmp_path / ("photo." + image_format.lower())
    Image.new("RGB", (9, 6), color=(30, 90, 160)).save(path, format=image_format)
    data = path.read_bytes()
    memory_photo, memory_source = preview.load_photo_bytes(data)
    file_photo, file_source = preview.load_photo(path)
    try:
        assert memory_source == file_source
        assert memory_source["sha256"] == hashlib.sha256(data).hexdigest()
        assert memory_photo.tobytes() == file_photo.tobytes()
    finally:
        memory_photo.close()
        file_photo.close()


def test_mpo_uses_primary_frame_with_exif_orientation_and_raw_file_hash(tmp_path):
    path = tmp_path / "original.JPG"
    primary = Image.new("RGB", (9, 6), "red")
    secondary = Image.new("RGB", (9, 6), "blue")
    exif = primary.getexif()
    exif[274] = 6
    primary.save(path, format="MPO", save_all=True, append_images=[secondary], exif=exif)
    original = path.read_bytes()
    photo, source = preview.load_photo_bytes(original)
    try:
        assert photo.size == (6, 9)
        assert photo.getpixel((0, 0))[0] > 200
        assert photo.getpixel((0, 0))[2] < 20
        assert source == {"sha256": hashlib.sha256(original).hexdigest(), "width": 6, "height": 9}
    finally:
        photo.close()
    assert path.read_bytes() == original


@pytest.mark.parametrize("data", [b"", b"not an image"])
def test_invalid_memory_input_is_rejected(data):
    with pytest.raises(preview.PreviewError):
        preview.load_photo_bytes(data)


def test_stdin_worker_outputs_json_without_creating_files(tmp_path, monkeypatch, capsys):
    import io
    from types import SimpleNamespace

    data = b"submitted raw bytes"
    expected = preview.build_preview({"sha256": hashlib.sha256(data).hexdigest(), "width": 1, "height": 1}, [0], 0)
    received = []

    def fake_run(raw, model):
        received.append((raw, model))
        return expected

    monkeypatch.setattr(preview, "run_bytes", fake_run)
    monkeypatch.setattr(preview.sys, "stdin", SimpleNamespace(buffer=io.BytesIO(data)))
    assert preview.main(["--stdin-worker", "--model-dir", str(tmp_path)]) == 0
    output = capsys.readouterr()
    assert json.loads(output.out) == expected
    assert not output.err and received == [(data, tmp_path)]
    assert not list(tmp_path.iterdir())


def test_stdin_worker_rejects_file_output_options(tmp_path):
    with pytest.raises(SystemExit) as error:
        preview.main(["--stdin-worker", "--model-dir", str(tmp_path), "--output", str(tmp_path / "bad.json")])
    assert error.value.code == 2


def test_stdin_worker_decode_failure_returns_json_without_private_paths(tmp_path, monkeypatch, capsys):
    import io
    from types import SimpleNamespace

    monkeypatch.setattr(preview.sys, "stdin", SimpleNamespace(buffer=io.BytesIO(b"not image")))
    assert preview.main(["--stdin-worker", "--model-dir", str(tmp_path)]) == 2
    output = capsys.readouterr()
    assert "error" in json.loads(output.out)
    assert str(tmp_path) not in output.out and not output.err
