from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import subprocess
from datetime import UTC, datetime
from pathlib import Path

import pytest
import yaml
from stage_dev_pages import (
    DIRECTORIES,
    FILES,
    _relative_specifiers,
    module_specifiers,
    stage,
)

ROOT = Path(__file__).resolve().parents[1]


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


def _add_demo(web: Path) -> None:
    (web / "demo.html").write_text(
        '<!doctype html><link href="./style.css?v=BUILD" rel="stylesheet">'
        '<link href="./demo.css?v=BUILD" rel="stylesheet">'
        '<body><script src="./config.js?v=BUILD"></script>'
        '<script type="module" src="./js/demo/main.js?v=BUILD"></script></body>',
        encoding="utf-8",
    )
    (web / "demo.css").write_text("/* separate demo */", encoding="utf-8")
    demo = web / "js" / "demo"
    demo.mkdir()
    (demo / "main.js").write_text('import "../data.js";\n', encoding="utf-8")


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


def test_stage_versions_both_entries_and_keeps_demo_styles_separate(tmp_path: Path):
    source = _source(tmp_path)
    _add_demo(source)
    before = {name: (source / name).read_bytes() for name in ("index.html", "demo.html")}
    deployed = datetime(2026, 9, 22, 1, 2, 3, tzinfo=UTC)

    for revision in ("a" * 40, "b" * 40):
        output = tmp_path / f"site-{revision[0]}"
        stage(source, output, revision, deployed)
        index = (output / "index.html").read_text(encoding="utf-8")
        demo = (output / "demo.html").read_text(encoding="utf-8")
        assert f"./js/{revision}/main.js" in index
        assert "demo.css" not in index
        assert f"./js/{revision}/demo/main.js" in demo
        assert f"./demo.css?v={revision}" in demo
        assert "?v=BUILD" not in demo
        assert "개발·검수용" in demo
        assert "2026-09-22 01:02 UTC" in demo
        assert (output / "demo.css").read_bytes() == (source / "demo.css").read_bytes()
        assert (output / "js" / revision / "demo" / "main.js").is_file()
        assert (output / "js" / revision / "data.js").is_file()
        assert not (output / "js" / "demo").exists()

    assert {name: (source / name).read_bytes() for name in before} == before


@pytest.mark.parametrize("missing", ["demo.html", "demo.css"])
def test_stage_rejects_an_incomplete_demo_set(tmp_path: Path, missing: str):
    source = _source(tmp_path)
    _add_demo(source)
    (source / missing).unlink()
    with pytest.raises(ValueError, match=f"incomplete demo file set: {missing}"):
        stage(source, tmp_path / "site", "abcdef1", datetime.now(UTC))


def test_stage_requires_the_demo_entry_to_be_versioned(tmp_path: Path):
    source = _source(tmp_path)
    _add_demo(source)
    demo_path = source / "demo.html"
    demo_path.write_text(
        demo_path.read_text(encoding="utf-8").replace(
            "./js/demo/main.js?v=BUILD", "./js/demo/main.js"
        ),
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match=r"web/demo\.html has no versioned JavaScript module entry"):
        stage(source, tmp_path / "site", "abcdef1", datetime.now(UTC))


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


def _staged_imports_resolve(output: Path, revision: str) -> list[str]:
    """Relative imports of the staged modules whose target is missing on the site."""
    missing = []
    for module in sorted((output / "js" / revision).rglob("*.js")):
        for spec in module_specifiers(module.read_text(encoding="utf-8")):
            if not (module.parent / spec).resolve().is_file():
                missing.append(f"{module.relative_to(output).as_posix()} -> {spec}")
    return missing


def test_stage_links_modules_imported_from_outside_js_per_commit(tmp_path: Path):
    """js/<revision>/ is one level deeper, so ../../data/x.js would resolve to js/data/x.js.

    The staged module must point at the real staged target, and that URL must
    change per commit like every module inside js/<revision>/.
    """
    source = _source(tmp_path)
    (source / "js" / "layers").mkdir()
    (source / "js" / "layers" / "display.js").write_text(
        'import { DISPLAY } from "../../data/display.generated.js";\n'
        "import shared from '../../shared/helper.js';\n"
        'const label = "../../data/display.generated.js";\n'
        "export { DISPLAY, shared, label };\n",
        encoding="utf-8",
    )
    (source / "data" / "display.generated.js").write_text(
        "export const DISPLAY = [];\n", encoding="utf-8"
    )
    (source / "shared").mkdir()
    (source / "shared" / "helper.js").write_text("export default 1;\n", encoding="utf-8")
    deployed = datetime(2026, 10, 23, 2, 0, tzinfo=UTC)
    urls = {}
    for revision in ("a" * 40, "b" * 40):
        output = tmp_path / f"site-{revision[0]}"
        stage(source, output, revision, deployed)
        staged = output / "js" / revision / "layers" / "display.js"
        code = staged.read_text(encoding="utf-8")
        assert f'"../../../data/display.generated.js?v={revision}"' in code
        assert f"'../../../shared/helper.js?v={revision}'" in code
        # Only import specifiers change; other strings keep their text.
        assert 'const label = "../../data/display.generated.js";' in code
        assert (output / "shared" / "helper.js").is_file()
        assert (output / "data" / "display.generated.js").read_bytes() == (
            source / "data" / "display.generated.js"
        ).read_bytes()
        assert not (output / "js" / "data").exists()
        assert _staged_imports_resolve(output, revision) == []
        urls[revision] = {
            (staged.parent / spec.split("?")[0]).resolve().relative_to(output).as_posix()
            + "?" + spec.split("?")[1]
            for spec in _relative_specifiers(code)
        }
    assert urls["a" * 40] != urls["b" * 40]
    assert {url.split("?")[0] for url in urls["a" * 40]} == {
        "data/display.generated.js", "shared/helper.js"
    }


@pytest.mark.parametrize("spec,message", [
    ("../../data/missing.js", "module import target is missing"),
    ("../../../outside.js", "module import leaves the map source"),
])
def test_stage_rejects_imports_that_would_break_the_site(tmp_path: Path, spec: str, message: str):
    source = _source(tmp_path)
    (source / "js" / "layers").mkdir()
    (source / "js" / "layers" / "display.js").write_text(
        f'import "{spec}";\n', encoding="utf-8"
    )
    (tmp_path / "outside.js").write_text("export {};\n", encoding="utf-8")
    output = tmp_path / "site"
    output.mkdir()
    sentinel = output / "keep.txt"
    sentinel.write_text("previous deployment", encoding="utf-8")
    with pytest.raises(ValueError, match=message):
        stage(source, output, "abcdef1", datetime.now(UTC))
    assert sentinel.read_text(encoding="utf-8") == "previous deployment"


def test_stage_keeps_production_bytes_and_isolates_the_dev_map(tmp_path: Path):
    """Synthetic, deliberately different branches catch a swapped Pages source."""
    production_root = tmp_path / ".production"
    source_root = tmp_path / ".dev-source"
    production_root.mkdir()
    source_root.mkdir()
    production = _source(production_root)
    source = _source(source_root)
    _add_demo(source)
    (production / "config.js").write_text("window.CHANNEL = 'main';", encoding="utf-8")
    (source / "config.js").write_text("window.CHANNEL = 'dev';", encoding="utf-8")
    (production / "data" / "view.json").write_text(
        '{"build": "1111111", "source": "main"}', encoding="utf-8"
    )
    (source / "data" / "view.json").write_text(
        '{"build": "2222222", "source": "dev"}', encoding="utf-8"
    )
    (production / "proposal.docx").write_bytes(b"synthetic production document")
    (source / "proposal.docx").write_bytes(b"must not deploy from dev")
    before = {
        path.relative_to(production): path.read_bytes()
        for path in production.rglob("*")
        if path.is_file()
    }
    output = production / "dev"
    output.mkdir()
    (output / "old.txt").write_text("old dev deployment", encoding="utf-8")

    stage(source, output, "abcdef1234567890", datetime(2026, 9, 10, tzinfo=UTC))

    after = {
        path.relative_to(production): path.read_bytes()
        for path in production.rglob("*")
        if path.is_file() and output not in path.parents
    }
    assert after == before
    assert (output / "config.js").read_bytes() == (source / "config.js").read_bytes()
    assert (output / "data" / "view.json").read_bytes() == (
        source / "data" / "view.json"
    ).read_bytes()
    assert "개발·검수용" not in (production / "index.html").read_text(encoding="utf-8")
    assert "개발·검수용" in (output / "index.html").read_text(encoding="utf-8")
    assert "개발·검수용" in (output / "demo.html").read_text(encoding="utf-8")
    assert not (production / "demo.html").exists()
    assert not (output / "old.txt").exists()
    assert not (output / "proposal.html").exists()
    assert not (output / "proposal.docx").exists()
    assert not (output / "README.md").exists()


def test_stage_rejects_symlinks_in_the_allowed_runtime(tmp_path: Path):
    source = _source(tmp_path)
    link = source / "assets" / "leak"
    try:
        link.symlink_to(source / "config.js")
    except OSError:
        pytest.skip("creating symlinks is not permitted on this test host")

    with pytest.raises(ValueError, match="symbolic links are not allowed"):
        stage(source, tmp_path / "site", "abcdef1", datetime.now(UTC))


def test_stage_does_not_delete_through_an_output_symlink(tmp_path: Path):
    source_root = tmp_path / "source"
    source_root.mkdir()
    source = _source(source_root)
    outside = tmp_path / "outside"
    outside.mkdir()
    sentinel = outside / "keep.txt"
    sentinel.write_text("keep", encoding="utf-8")
    output = tmp_path / "site"
    try:
        output.symlink_to(outside, target_is_directory=True)
    except OSError:
        pytest.skip("creating symlinks is not permitted on this test host")

    with pytest.raises(ValueError, match="output must not use symbolic links"):
        stage(source, output, "abcdef1", datetime.now(UTC))
    assert sentinel.read_text(encoding="utf-8") == "keep"


def _workflow(name: str) -> dict:
    # BaseLoader keeps GitHub's "on" key intact instead of treating it as a YAML 1.1 bool.
    return yaml.load(
        (ROOT / ".github" / "workflows" / name).read_text(encoding="utf-8"),
        Loader=yaml.BaseLoader,
    )


def test_every_pages_workflow_preserves_the_dev_subsite():
    pages_jobs = {
        (path.name, job_name): job
        for path in (ROOT / ".github" / "workflows").glob("*.yml")
        for job_name, job in _workflow(path.name)["jobs"].items()
        if any(
            step.get("uses", "").startswith("actions/deploy-pages@")
            for step in job.get("steps", [])
        )
    }
    assert {name for name, _ in pages_jobs} == {
        "pages.yml", "dev-pages.yml", "docs.yml", "proposal.yml"
    }

    for (name, _), job in pages_jobs.items():
        site = ".production/web" if name == "dev-pages.yml" else "web"
        steps = job["steps"]
        assert any(
            step.get("uses") == "./.github/actions/dev-pages-source" for step in steps
        ), f"{name} does not checkout a verified dev commit"
        stage_step = next(
            step for step in steps if "tools/stage_dev_pages.py" in step.get("run", "")
        )
        arguments = shlex.split(stage_step["run"].replace("\\\n", " "))
        assert arguments[arguments.index("--source") + 1] == ".dev-source/web"
        assert arguments[arguments.index("--output") + 1] == f"{site}/dev", (
            f"{name} can erase /dev/"
        )
        upload = next(
            step for step in steps
            if step.get("uses", "").startswith("actions/upload-pages-artifact@")
        )
        assert upload["with"]["path"] == site
        for step in steps:
            if step.get("uses", "").startswith("actions/checkout@"):
                assert step["with"]["persist-credentials"] == "false", (
                    f"{name} leaves checkout credentials in the deploy workspace"
                )
                assert "repository" not in step["with"]


@pytest.mark.parametrize("name", ["pages.yml", "docs.yml", "proposal.yml"])
def test_production_workflows_only_publish_main(name: str):
    workflow = _workflow(name)
    assert workflow["on"]["push"]["branches"] == ["main"]
    # A manual run on dev is skipped and must not replace a pending Pages deployment.
    assert "concurrency" not in workflow
    for job in workflow["jobs"].values():
        if not any(
            step.get("uses", "").startswith("actions/deploy-pages@")
            for step in job.get("steps", [])
        ):
            continue
        assert "github.ref == 'refs/heads/main'" in job["if"]
        assert job["concurrency"] == {"group": "pages", "cancel-in-progress": "false"}
        checkout = next(
            step for step in job["steps"]
            if step.get("uses", "").startswith("actions/checkout@")
        )
        assert checkout["with"]["ref"] == "main"
    if name == "pages.yml":
        assert workflow["name"] == "정식 지도 배포"


def test_deploy_figure_lists_every_workflow():
    figure = (ROOT / "docs" / "figures" / "deploy.svg").read_text(encoding="utf-8")
    for workflow in (ROOT / ".github" / "workflows").glob("*.yml"):
        assert f">{workflow.stem}<" in figure, (
            f"deploy figure silently omits {workflow.name}"
        )


def test_dev_workflow_only_runs_on_dev_contract_success_or_manual_dev():
    workflow = _workflow("dev-pages.yml")
    assert workflow["name"] == "개발자용 지도 배포"
    assert set(workflow["on"]) == {"workflow_run", "workflow_dispatch"}
    # No follow-up after production deployment, and no main push trigger.
    assert workflow["on"]["workflow_run"] == {
        "workflows": ["contract"], "types": ["completed"], "branches": ["dev"]
    }
    job = workflow["jobs"]["deploy"]
    condition = " ".join(job["if"].split())
    expected = " ".join("""
        github.ref == 'refs/heads/dev' &&
        (github.event_name == 'workflow_dispatch' ||
        (github.event.workflow_run.event == 'push' &&
        github.event.workflow_run.conclusion == 'success' &&
        github.event.workflow_run.head_branch == 'dev' &&
        github.event.workflow_run.head_repository.full_name == github.repository &&
        github.event.workflow_run.path == '.github/workflows/contract.yml'))
    """.split())
    assert condition == expected
    # Irrelevant or failed runs must not enter the shared Pages deployment queue.
    assert "concurrency" not in workflow
    assert job["concurrency"] == {"group": "pages", "cancel-in-progress": "false"}


def test_dev_workflow_uses_main_as_production_source_not_default_branch_sha():
    job = _workflow("dev-pages.yml")["jobs"]["deploy"]
    checkouts = {
        step["with"].get("path", "."): step["with"]
        for step in job["steps"]
        if step.get("uses", "").startswith("actions/checkout@")
    }
    assert checkouts["."]["ref"] == "${{ github.sha }}"  # Workflow tools, not site data.
    assert checkouts[".production"]["ref"] == "main"
    runs = [step["run"] for step in job["steps"] if "run" in step]
    assert "uv run python .production/tools/render_workflow.py" in runs
    assert "uv run python .production/tools/stage_pages.py" in runs
    stamp = next(run for run in runs if "sed -i" in run)
    assert ".production/web/data/view.json" in stamp
    assert ".production/web/index.html" in stamp
    dev_source = next(
        step for step in job["steps"]
        if step.get("uses") == "./.github/actions/dev-pages-source"
    )
    assert "sha" not in dev_source.get("with", {})


def _source_action() -> dict:
    return yaml.load(
        (ROOT / ".github" / "actions" / "dev-pages-source" / "action.yml").read_text(
            encoding="utf-8"
        ),
        Loader=yaml.BaseLoader,
    )


def test_dev_source_selects_latest_success_under_the_deployment_lock():
    source_action = _source_action()
    assert "inputs" not in source_action
    steps = source_action["runs"]["steps"]
    resolve = next(step for step in steps if step.get("id") == "resolve")
    assert "contract.yml/runs?branch=dev&event=push&status=success&per_page=1" in resolve["run"]
    assert "head_sha=" not in resolve["run"]  # A late event must not roll dev backwards.
    checkout = next(
        step for step in steps if step.get("uses", "").startswith("actions/checkout@")
    )
    assert checkout["with"] == {
        "ref": "${{ steps.resolve.outputs.sha }}",
        "path": ".dev-source",
        "persist-credentials": "false",
    }


@pytest.mark.parametrize(
    ("changes", "valid"),
    [
        ({}, True),
        (None, False),
        ({"head_branch": "main"}, False),
        ({"event": "pull_request"}, False),
        ({"conclusion": "failure"}, False),
        ({"head_repository": {"full_name": "someone/fork"}}, False),
        ({"path": ".github/workflows/other.yml"}, False),
        ({"head_sha": "not-a-commit"}, False),
    ],
    ids=["success", "empty", "wrong-branch", "pr", "failed", "fork", "wrong-path", "bad-sha"],
)
def test_dev_source_resolver_rejects_unverified_runs(tmp_path: Path, changes, valid: bool):
    """Execute the actual Bash/jq guard; only the HTTP response is synthetic."""
    bash = shutil.which("bash")
    if os.name == "nt":
        git_bash = Path("C:/Program Files/Git/bin/bash.exe")
        if git_bash.is_file():
            bash = str(git_bash)
    if not bash or not shutil.which("jq"):
        pytest.skip("the Actions resolver integration test requires Bash and jq")
    run = {
        "head_branch": "dev",
        "event": "push",
        "conclusion": "success",
        "head_repository": {"full_name": "woongtopia/fire-lane"},
        "path": ".github/workflows/contract.yml",
        "head_sha": "a" * 40,
    }
    if changes is not None:
        run.update(changes)
    response = {"workflow_runs": [] if changes is None else [run]}
    resolve = next(
        step for step in _source_action()["runs"]["steps"] if step.get("id") == "resolve"
    )
    # This shell function shadows curl, so the test cannot contact GitHub.
    stub = """
curl() {
    [ "${!#}" = "https://api.github.com/repos/woongtopia/fire-lane/actions/workflows/contract.yml/runs?branch=dev&event=push&status=success&per_page=1" ] || return 97
    printf '%s' "$MOCK_RESPONSE"
}
"""
    result = subprocess.run(
        [bash, "--noprofile", "--norc", "-s"],
        input=stub + resolve["run"],
        cwd=tmp_path,
        env={
            **os.environ,
            "GH_TOKEN": "synthetic-unused-token",
            "REPOSITORY": "woongtopia/fire-lane",
            "GITHUB_OUTPUT": "github-output.txt",
            "MOCK_RESPONSE": json.dumps(response),
        },
        text=True,
        encoding="utf-8",
        errors="replace",
        capture_output=True,
        timeout=10,
    )
    output = tmp_path / "github-output.txt"
    if valid:
        assert result.returncode == 0, result.stdout + result.stderr
        assert output.read_text(encoding="utf-8") == f"sha={'a' * 40}\n"
    else:
        assert result.returncode != 0
        assert not output.exists()


def test_current_site_runtime_references_survive_staging(tmp_path: Path):
    source = ROOT / "web"
    output = tmp_path / "dev"
    stage(source, output, "abcdef1234567890", datetime.now(UTC))
    for page in ("index.html", "demo.html"):
        html = (output / page).read_text(encoding="utf-8")
        for ref in re.findall(r'(?:href|src)="(\./[^"?#]+)(?:[?#][^"]*)?"', html):
            assert (output / ref).exists(), f"{page}: missing {ref}"
    for asset in ("roi-photo.css", "vehicle-assessment.css", "cctv-photos.css", "demo-photo-sites.json",
                  "demo-road-photos.json", "demo-road-widths.json", "cctv-analysis-regions.json"):
        assert (output / asset).read_bytes() == (source / asset).read_bytes()
    photos = json.loads((output / "demo-photo-sites.json").read_text(encoding="utf-8"))
    for group in photos["groups"]:
        for photo in group["photos"]:
            assert (output / photo["url"]).is_file()
    roads = json.loads((output / "demo-road-photos.json").read_text(encoding="utf-8"))
    for association in roads["associations"]:
        assert (output / association["photo_url"]).is_file()
    for module in ("demo/road-widths.js", "road-minimum.js", "segmentation-preview.js",
                   "ui/cctv-photo-support.js", "ui/cctv-photos.js", "ui/photo-zoom.js",
                   "ui/vehicle-assessment.js", "road-assessment/width-policy.js"):
        assert (output / "js" / "abcdef1234567890" / module).is_file()
    # One failed static import stops the whole map, so every staged import must resolve.
    assert _staged_imports_resolve(output, "abcdef1234567890") == []


@pytest.mark.parametrize("asset,consumer", [
    ("roi-photo.css", "index.html"),
    ("vehicle-assessment.css", "index.html"),
    ("cctv-photos.css", "index.html"),
    ("cctv-photos.css", "demo.html"),
    ("demo-photo-sites.json", "js/demo/main.js"),
    ("demo-photo-sites.json", "js/ui/cctv-photo-support.js"),
    ("demo-road-photos.json", "js/demo/main.js"),
    ("demo-road-photos.json", "js/ui/cctv-photo-support.js"),
    ("demo-road-widths.json", "js/demo/road-widths.js"),
    ("cctv-analysis-regions.json", "js/ui/cctv-analysis.js"),
])
def test_stage_rejects_referenced_photo_asset_missing_from_source(tmp_path, asset, consumer):
    source = _source(tmp_path)
    _add_demo(source)
    path = source / consumer
    path.parent.mkdir(parents=True, exist_ok=True)
    reference = f'\n<link href="./{asset}" rel="stylesheet">' if asset.endswith(".css") else (
        f'\nfetch("./{asset}");'
    )
    previous = path.read_text(encoding="utf-8") if path.exists() else ""
    path.write_text(previous + reference, encoding="utf-8")
    output = tmp_path / "site"
    output.mkdir()
    sentinel = output / "keep.txt"
    sentinel.write_text("previous deployment", encoding="utf-8")
    with pytest.raises(ValueError, match=f"required photo asset is missing: {asset}"):
        stage(source, output, "abcdef1", datetime.now(UTC))
    assert sentinel.read_text(encoding="utf-8") == "previous deployment"
