from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path

import pytest
from stage_dev_pages import DIRECTORIES, FILES, stage


def _source(root: Path) -> Path:
    web = root / "web"
    web.mkdir()
    (web / "index.html").write_text(
        '<!doctype html><link href="./style.css?v=BUILD" rel="stylesheet">'
        '<body><script src="./config.js?v=BUILD"></script>'
        '<script type="module" src="./js/main.js?v=BUILD"></script></body>',
        encoding="utf-8",
    )
    (web / "style.css").write_text("/* map */", encoding="utf-8")
    (web / "config.js").write_text("window.CONFIG = {};", encoding="utf-8")
    for name in DIRECTORIES:
        folder = web / name
        folder.mkdir()
        if name != "js":
            (folder / "kept.txt").write_text(name, encoding="utf-8")
    js = web / "js"
    (js / "ui").mkdir()
    (js / "main.js").write_text(
        'import "./data.js";\nimport "./ui/theme.js";\n', encoding="utf-8"
    )
    (js / "data.js").write_text('import "./state.js";\n', encoding="utf-8")
    (js / "state.js").write_text("export const state = {};\n", encoding="utf-8")
    (js / "ui" / "theme.js").write_text(
        'import { state } from "../state.js";\n', encoding="utf-8"
    )
    (web / "proposal.html").write_text("must not deploy", encoding="utf-8")
    (web / "README.md").write_text("must not deploy", encoding="utf-8")
    return web


def test_stage_copies_only_map_runtime_and_adds_review_identity(tmp_path: Path):
    source = _source(tmp_path)
    output = tmp_path / "site"
    deployed = datetime(2026, 9, 10, 1, 2, 3, tzinfo=UTC)

    stage(source, output, "ABCDEF1234567890", deployed)

    assert {p.name for p in output.iterdir()} == {
        *FILES,
        *DIRECTORIES,
        "deployment.json",
        ".nojekyll",
    }
    index = (output / "index.html").read_text(encoding="utf-8")
    assert "개발·검수용" in index
    assert "2026-09-10 01:02 UTC" in index
    assert "abcdef12" in index
    assert "?v=abcdef1234567890" in index
    assert "?v=BUILD" not in index
    assert "./js/abcdef1234567890/main.js" in index
    assert not (output / "js" / "main.js").exists()
    versioned_js = output / "js" / "abcdef1234567890"
    assert (versioned_js / "main.js").is_file()
    assert (versioned_js / "data.js").is_file()
    assert (versioned_js / "state.js").is_file()
    assert (versioned_js / "ui" / "theme.js").is_file()
    assert "#dev-review-banner span { display: none; }" not in index
    assert "grid-column: 1 / -1" in index
    assert not (output / "proposal.html").exists()
    assert not (output / "README.md").exists()

    metadata = json.loads((output / "deployment.json").read_text(encoding="utf-8"))
    assert metadata == {
        "channel": "dev",
        "commit": "abcdef1234567890",
        "deployed_at": "2026-09-10T01:02:03Z",
    }


def test_stage_refuses_to_replace_the_source(tmp_path: Path):
    source = _source(tmp_path)
    with pytest.raises(ValueError, match="must not contain"):
        stage(source, source, "abcdef1", datetime.now(UTC))


def test_stage_requires_a_versioned_module_entry(tmp_path: Path):
    source = _source(tmp_path)
    index_path = source / "index.html"
    index_path.write_text(
        index_path.read_text(encoding="utf-8").replace(
            "./js/main.js?v=BUILD", "./js/main.js"
        ),
        encoding="utf-8",
    )

    with pytest.raises(ValueError, match="versioned JavaScript module entry"):
        stage(source, tmp_path / "site", "abcdef1", datetime.now(UTC))


def test_stage_changes_the_entire_module_graph_path_per_commit(tmp_path: Path):
    source = _source(tmp_path)
    deployed = datetime(2026, 9, 10, 1, 2, 3, tzinfo=UTC)
    revisions = ("a" * 40, "b" * 40)

    for revision in revisions:
        output = tmp_path / f"site-{revision[0]}"
        stage(source, output, revision, deployed)

        index = (output / "index.html").read_text(encoding="utf-8")
        assert f"./js/{revision}/main.js" in index
        assert (output / "js" / revision / "data.js").is_file()
        assert (output / "js" / revision / "ui" / "theme.js").is_file()
        assert not (output / "js" / "data.js").exists()
