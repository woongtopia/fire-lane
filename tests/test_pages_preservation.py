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


def test_every_production_pages_workflow_preserves_dev():
    workflows = {}
    for path in (ROOT / ".github/workflows").glob("*.yml"):
        # dev의 별도 배포는 향후 릴리즈로 main에 들어와도 정식 배포 검사의 대상이 아니다.
        if path.name == "dev-pages.yml":
            continue
        text = path.read_text(encoding="utf-8")
        if "actions/deploy-pages@" in text:
            workflows[path.name] = yaml.load(text, Loader=yaml.BaseLoader)

    assert set(workflows) == {"pages.yml", "docs.yml", "proposal.yml"}
    assert workflows["pages.yml"]["name"] == "정식 지도 배포"
    for name, workflow in workflows.items():
        deploy = workflow["jobs"]["deploy"]
        assert deploy["if"] == "github.ref == 'refs/heads/main'", name
        assert workflow["on"]["push"]["branches"] == ["main"], name
        assert workflow["permissions"]["actions"] == "read", name
        assert "concurrency" not in workflow, name
        assert deploy["concurrency"] == {"group": "pages", "cancel-in-progress": "false"}, name
        steps = deploy["steps"]
        checkout = next(step for step in steps
                        if step.get("uses", "").startswith("actions/checkout@"))
        assert checkout["with"] == {"ref": "main", "persist-credentials": "false"}, name
        source_index = next(i for i, step in enumerate(steps)
                            if step.get("uses") == "./.github/actions/dev-pages-source")
        stage_index = next(i for i, step in enumerate(steps)
                           if "tools/stage_dev_pages.py" in step.get("run", ""))
        upload_index = next(i for i, step in enumerate(steps)
                            if step.get("uses", "").startswith("actions/upload-pages-artifact@"))
        assert source_index < stage_index < upload_index, name
        stage = steps[stage_index]
        assert "--source .dev-source/web" in stage["run"], name
        assert "--output web/dev" in stage["run"], name
        assert '--commit "$DEV_SHA"' in stage["run"], name
        assert stage["env"]["DEV_SHA"] == "${{ steps.dev-source.outputs.sha }}", name
        assert steps[upload_index]["with"]["path"] == "web", name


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
