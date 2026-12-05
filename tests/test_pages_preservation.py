"""Production Pages deployments retain the separately reviewed dev map."""
from __future__ import annotations

import importlib.util
import io
import json
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath, PureWindowsPath

import encoding_check
import yaml

ROOT = Path(__file__).resolve().parents[1]


def test_generated_files_stay_generated_on_windows():
    for path_type in (PurePosixPath, PureWindowsPath):
        for prefix in encoding_check.GENERATED:
            assert encoding_check.is_generated(path_type(prefix) / "manifest.json")
        assert not encoding_check.is_generated(path_type("docs/MASTER.md"))


def test_encoding_result_survives_cp949(monkeypatch):
    buffer = io.BytesIO()
    stream = io.TextIOWrapper(buffer, encoding="cp949")
    monkeypatch.setattr(encoding_check.sys, "stdout", stream)
    encoding_check._safe_stdout()
    stream.write("검사 결과 — 완료")
    stream.flush()
    assert "\\u2014" in buffer.getvalue().decode("cp949")


def test_production_deployment_prepares_the_complete_site_before_upload():
    workflow = yaml.load((ROOT / ".github/workflows/pr-conflict.yml").read_text(encoding="utf-8"),
                         Loader=yaml.BaseLoader)
    job = workflow["jobs"]["pages-public"]
    assert job["permissions"]["actions"] == "read"
    steps = job["steps"]
    upload_index = next(i for i, step in enumerate(steps)
                        if step.get("uses", "").startswith("actions/upload-pages-artifact@"))
    assert steps[upload_index]["with"]["path"] == "web"
    assert any(step.get("uses", "").startswith("actions/deploy-pages@")
               for step in steps[upload_index + 1:])

    prepare = steps[:upload_index]
    runs = [step["run"] for step in prepare if "run" in step]
    assert "uv run python tools/render_workflow.py" in runs
    assert "uv run python tools/stage_pages.py" in runs
    stamp = next(run for run in runs if "sed -i" in run)
    assert "web/data/view.json" in stamp and "?v=BUILD" in stamp and "web/index.html" in stamp

    source_index = next(i for i, step in enumerate(prepare)
                        if step.get("uses") == "./.github/actions/dev-pages-source")
    stage = next(step for step in prepare[source_index + 1:]
                 if "tools/stage_dev_pages.py" in step.get("run", ""))
    assert '--commit "$DEV_SHA"' in stage["run"]
    assert stage["env"]["DEV_SHA"] == "${{ steps.dev-source.outputs.sha }}"


def test_dev_runtime_is_nested_without_changing_production_files(tmp_path):
    spec = importlib.util.spec_from_file_location("stage_dev_pages", ROOT / "tools/stage_dev_pages.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    production = tmp_path / "production" / "web"
    production.mkdir(parents=True)
    expected = {
        "index.html": b"<body>production map</body>\n",
        "style.css": b"/* production styles */\n",
        "config.js": b"const production = true;\n",
        "data/view.json": b'{"build":"production"}\n',
        "proposal.docx": b"synthetic production document",
    }
    for name, content in expected.items():
        path = production / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    source = tmp_path / "dev-source" / "web"
    source.mkdir(parents=True)
    (source / "index.html").write_text(
        '<body><script type="module" src="./js/main.js?v=BUILD"></script></body>',
        encoding="utf-8",
    )
    (source / "style.css").write_text("/* dev styles */", encoding="utf-8")
    (source / "config.js").write_text("const dev = true;", encoding="utf-8")
    for directory in ("js", "data", "assets"):
        (source / directory).mkdir()
    (source / "js/main.js").write_text("import './data.js';", encoding="utf-8")
    (source / "js/data.js").write_text("export const dev = true;", encoding="utf-8")
    (source / "data/view.json").write_text('{"build":"dev"}', encoding="utf-8")
    (source / "proposal.docx").write_bytes(b"synthetic dev document: do not publish")

    output = production / "dev"
    first_commit, second_commit = "1" * 40, "2" * 40
    deployed_at = datetime(2026, 9, 11, tzinfo=UTC)
    module.stage(source, output, first_commit, deployed_at)
    module.stage(source, output, second_commit, deployed_at)

    for name, content in expected.items():
        assert (production / name).read_bytes() == content
    index = (output / "index.html").read_text(encoding="utf-8")
    assert "개발·검수용" in index
    assert f"./js/{second_commit}/main.js" in index
    assert (output / f"js/{second_commit}/data.js").is_file()
    assert not (output / f"js/{first_commit}").exists()
    assert not (output / "proposal.docx").exists()
    assert json.loads((output / "deployment.json").read_text(encoding="utf-8")) == {
        "channel": "dev",
        "commit": second_commit,
        "deployed_at": "2026-09-11T00:00:00Z",
    }
