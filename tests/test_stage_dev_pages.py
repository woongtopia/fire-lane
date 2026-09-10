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
        '<!doctype html><body><script src="./js/main.js?v=BUILD"></script></body>',
        encoding="utf-8",
    )
    (web / "style.css").write_text("/* map */", encoding="utf-8")
    (web / "config.js").write_text("window.CONFIG = {};", encoding="utf-8")
    for name in DIRECTORIES:
        folder = web / name
        folder.mkdir()
        (folder / "kept.txt").write_text(name, encoding="utf-8")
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
    assert "?v=abcdef12" in index
    assert "?v=BUILD" not in index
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
