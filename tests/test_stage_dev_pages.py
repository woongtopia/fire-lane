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


def test_stage_does_not_modify_the_source_entry(tmp_path: Path):
    source = _source(tmp_path)
    before = (source / "index.html").read_bytes()
    deployed = datetime(2026, 9, 22, 1, 2, 3, tzinfo=UTC)

    for revision in ("a" * 40, "b" * 40):
        output = tmp_path / f"site-{revision[0]}"
        stage(source, output, revision, deployed)
        index = (output / "index.html").read_text(encoding="utf-8")
        assert f"./js/{revision}/main.js" in index
        assert "?v=BUILD" not in index
        assert "2026-09-22 01:02 UTC" in index
        assert (output / "js" / revision / "data.js").is_file()

    assert (source / "index.html").read_bytes() == before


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
    assert set(pages_jobs) == {("pr-conflict.yml", "pages-public"), ("pr-conflict.yml", "pages-dev")}

    for (_, name), job in pages_jobs.items():
        site = ".production/web" if name == "pages-dev" else "web"
        assert job["concurrency"] == {"group": "pages", "cancel-in-progress": "false", "queue": "max"}
        assert job["permissions"] == {"actions": "read", "contents": "read", "pages": "write", "id-token": "write"}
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


def test_production_workflow_publishes_main_map_and_document_changes():
    workflow = _workflow("pr-conflict.yml")
    assert "concurrency" not in workflow
    gate = workflow["jobs"]["pages-changes"]
    assert gate["permissions"] == {"contents": "read"}
    for required in ("github.ref == 'refs/heads/main'", "inputs.operation == 'pages'",
                     "github.event_name == 'push'", "!github.event.deleted"):
        assert required in gate["if"]
    assert gate["steps"][0]["with"]["fetch-depth"] == "0"
    assert gate["steps"][0]["with"]["ref"] == "${{ github.event.after }}"
    assert "github.event_name == 'workflow_dispatch' && 'true'" in gate["outputs"]["publish"]
    job = workflow["jobs"]["pages-public"]
    assert job["name"] == "Pages · 공개 사이트"
    assert job["needs"] == "pages-changes"
    assert job["if"] == "needs.pages-changes.outputs.publish == 'true'"
    checkout = next(step for step in job["steps"]
                    if step.get("uses", "").startswith("actions/checkout@"))
    assert checkout["with"] == {"ref": "main", "persist-credentials": "false"}


def test_public_pages_path_filter_uses_whole_push_and_handles_missing_history(tmp_path):
    """Run the Actions diff against a real repo, including initial pushes and deletions."""
    bash = shutil.which("bash")
    git_bash = Path("C:/Program Files/Git/bin/bash.exe")
    if os.name == "nt" and git_bash.is_file():
        bash = str(git_bash)
    if not bash:
        pytest.skip("the Actions path filter requires Bash")
    steps = _workflow("pr-conflict.yml")["jobs"]["pages-changes"]["steps"]
    step = next(step for step in steps if step.get("id") == "changed")
    assert step["shell"] == "bash"
    script = step["run"].encode("utf-8")
    env = {**os.environ, "GIT_AUTHOR_NAME": "Test", "GIT_COMMITTER_NAME": "Test",
           "GIT_AUTHOR_EMAIL": "test@example.invalid", "GIT_COMMITTER_EMAIL": "test@example.invalid"}

    def git(*args):
        return subprocess.check_output(["git", *args], cwd=tmp_path, env=env, text=True).strip()

    def commit():
        git("add", "-A")
        git("commit", "-qm", "change")
        return git("rev-parse", "HEAD")

    def check(before, after, expected):
        result = subprocess.run([bash, "--noprofile", "--norc", "-s"], input=script, cwd=tmp_path,
                                env={**env, "BEFORE": before, "AFTER": after, "GITHUB_OUTPUT": ".git/result"},
                                capture_output=True, timeout=10)
        output = tmp_path / ".git/result"
        if expected is None:
            assert result.returncode != 0
            assert not output.exists()
        else:
            assert result.returncode == 0, result.stderr
            assert output.read_text().strip() == f"publish={expected}"
            output.unlink()

    git("init", "-q")
    (tmp_path / "README.md").write_text("outside", encoding="utf-8")
    base = commit()
    empty = "0" * 40
    check(empty, base, "false")
    check("1" * 40, base, None)
    tip = base
    for name in ("web/index.html", "docs/MASTER.md", "tools/render_workflow.py",
                 "docs/proposal.docx", "tools/stage_pages.py"):
        path = tmp_path / name
        path.parent.mkdir(exist_ok=True)
        path.write_text("included", encoding="utf-8")
        new_tip = commit()
        check(tip, new_tip, "true")
        tip = new_tip
    check(empty, tip, "true")
    (tmp_path / "README.md").write_text("another change", encoding="utf-8")
    unrelated = commit()
    check(tip, unrelated, "false")
    check(base, unrelated, "true")
    (tmp_path / "web/index.html").unlink()
    check(unrelated, commit(), "true")


def test_deploy_figure_lists_every_workflow():
    figure = (ROOT / "docs" / "figures" / "deploy.svg").read_text(encoding="utf-8")
    for workflow in (ROOT / ".github" / "workflows").glob("*.yml"):
        assert f">{_workflow(workflow.name)['name']}<" in figure, (
            f"deploy figure silently omits {workflow.name}"
        )


def test_dev_page_dispatch_requires_dev_and_only_publishes_its_verified_success():
    job = _workflow("pr-conflict.yml")["jobs"]["pages-dev"]
    assert job["name"] == "Pages · 개발 지도"
    for required in ("github.event_name == 'workflow_dispatch'", "inputs.operation == 'pages'",
                     "github.ref == 'refs/heads/dev'"):
        assert required in job["if"]
    for step in job["steps"]:
        if step.get("uses", "").startswith(("actions/upload-pages-artifact@", "actions/deploy-pages@")):
            assert step["if"] == "inputs.verified_sha == '' || inputs.verified_sha == steps.dev-source.outputs.sha"


def test_dev_workflow_uses_main_as_production_source_not_default_branch_sha():
    job = _workflow("pr-conflict.yml")["jobs"]["pages-dev"]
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
    html = (output / "index.html").read_text(encoding="utf-8")
    for ref in re.findall(r'(?:href|src)="(\./[^"?#]+)(?:[?#][^"]*)?"', html):
        assert (output / ref).exists(), f"index.html: missing {ref}"
    for asset in ("roi-photo.css", "vehicle-assessment.css", "cctv-photos.css", "demo-photo-sites.json",
                  "demo-road-photos.json", "demo-road-widths.json"):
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
    ("demo-photo-sites.json", "js/ui/cctv-photo-support.js"),
    ("demo-road-photos.json", "js/demo/road-widths.js"),
    ("demo-road-photos.json", "js/ui/cctv-photo-support.js"),
    ("demo-road-widths.json", "js/demo/road-widths.js"),
])
def test_stage_rejects_referenced_photo_asset_missing_from_source(tmp_path, asset, consumer):
    source = _source(tmp_path)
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
