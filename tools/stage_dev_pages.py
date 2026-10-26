#!/usr/bin/env python3
"""Build the dev review map nested inside the production Pages artifact.

The Pages site is assembled from ``main``.  This tool receives a separate
checkout of ``dev``, copies only the map runtime into ``web/dev/``, adds a
conspicuous review banner, and records the exact reviewed commit.

JavaScript is staged one level deeper (``js/<commit>/``) so every module URL
changes per commit.  A relative import that leaves ``js/`` (for example
``../../data/x.js``) would therefore resolve to ``js/<path>`` on the site.  In
the staged copy of the importing module that specifier is rewritten to the
target's real staged location with ``?v=<commit>`` appended, so the target too
gets a new URL per commit.  A missing target or an import that leaves the map
source stops staging instead of deploying a map that cannot start.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FILES = ("index.html", "style.css", "config.js")
DEMO_FILES = ("demo.html", "demo.css")
DIRECTORIES = ("js", "data", "assets")
MARKER = "<body>"
# Keep older snapshots without photo screens supported. Known runtime assets
# present in the checkout are copied; a missing referenced asset stops staging.
PHOTO_ASSETS = {
    "roi-photo.css": ("index.html",),
    "vehicle-assessment.css": ("index.html",),
    "cctv-photos.css": ("index.html", "demo.html"),
    "demo-photo-sites.json": ("js/demo/main.js", "js/ui/cctv-photo-support.js"),
    "demo-road-photos.json": (
        "js/demo/main.js", "js/demo/road-widths.js", "js/ui/cctv-photo-support.js"
    ),
    "demo-road-widths.json": ("js/demo/road-widths.js",),
    "cctv-analysis-regions.json": ("js/ui/cctv-analysis.js",),
}
# Relative specifiers of static import/export and string-literal import().
IMPORT_SPECIFIER = re.compile(
    r"""\b(?:import|export)\b[^'";]*?\bfrom\s*["']([^"']+)["']"""
    r"""|\bimport\s*\(\s*["']([^"']+)["']\s*\)"""
    r"""|\bimport\s*["']([^"']+)["']"""
)
_BLOCK_COMMENT = re.compile(r"/\*.*?\*/", re.S)
_LINE_COMMENT = re.compile(r"(?m)^\s*//.*$")


def _relative_specifiers(text: str) -> list[str]:
    """Relative module specifiers as written, comments removed."""
    code = _LINE_COMMENT.sub("", _BLOCK_COMMENT.sub("", text))
    specifiers = (next(group for group in match.groups() if group)
                  for match in IMPORT_SPECIFIER.finditer(code))
    return [spec for spec in specifiers if spec.startswith(("./", "../"))]


def _specifier_path(spec: str) -> str:
    return spec.split("?", 1)[0].split("#", 1)[0]


def module_specifiers(text: str) -> list[str]:
    """Relative module paths imported by one JavaScript file (query/hash removed)."""
    return [_specifier_path(spec) for spec in _relative_specifiers(text)]


def _imports_outside_js(source: Path) -> dict[str, dict[str, str]]:
    """Imports from ``js/`` modules whose target is stored elsewhere in the source.

    Keys are module paths relative to ``js/``; values map each specifier as
    written to its target path relative to the source.
    """
    js_root = source / "js"
    found: dict[str, dict[str, str]] = {}
    for module in sorted(js_root.rglob("*.js")):
        for spec in _relative_specifiers(module.read_text(encoding="utf-8")):
            target = (module.parent / _specifier_path(spec)).resolve()
            if target == js_root or js_root in target.parents:
                continue
            label = f"{module.relative_to(source).as_posix()} -> {spec}"
            if source not in target.parents:
                raise ValueError(f"module import leaves the map source: {label}")
            if not target.is_file():
                raise ValueError(f"module import target is missing: {label}")
            key = module.relative_to(js_root).as_posix()
            found.setdefault(key, {})[spec] = target.relative_to(source).as_posix()
    return found


def _rewrite_specifier(code: str, old: str, new: str) -> str:
    """Replace one import specifier, leaving every other string alone."""
    def replace(match: re.Match[str]) -> str:
        if next(group for group in match.groups() if group) != old:
            return match.group(0)
        return match.group(0).replace(f'"{old}"', f'"{new}"').replace(f"'{old}'", f"'{new}'")
    return IMPORT_SPECIFIER.sub(replace, code)


def _parse_time(value: str | None) -> datetime:
    if value is None:
        return datetime.now(UTC)
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("--deployed-at must include a timezone")
    return parsed.astimezone(UTC)


def _reject_symlinks(path: Path) -> None:
    if path.is_symlink():
        raise ValueError(f"symbolic links are not allowed in the dev map: {path}")
    if not path.is_dir():
        return
    for root, directories, filenames in os.walk(path, followlinks=False):
        for name in (*directories, *filenames):
            item = Path(root) / name
            if item.is_symlink():
                raise ValueError(
                    f"symbolic links are not allowed in the dev map: {item}"
                )


def _reject_output_symlinks(path: Path) -> None:
    absolute = path.absolute()
    for item in (absolute, *absolute.parents):
        if item.is_symlink():
            raise ValueError(f"output must not use symbolic links: {item}")


def stage(source: Path, output: Path, commit: str, deployed_at: datetime) -> None:
    _reject_symlinks(source)
    _reject_output_symlinks(output)
    source = source.resolve()
    output = output.resolve()
    if not source.is_dir():
        raise ValueError(f"map source does not exist: {source}")
    if output == source or source in output.parents or output in source.parents:
        raise ValueError("output and map source must not contain each other")
    if len(commit) < 7 or any(c not in "0123456789abcdefABCDEF" for c in commit):
        raise ValueError("--commit must be a Git commit hash")
    revision = commit.lower()
    short = revision[:8]
    files = FILES
    page_entries = {"index.html": "main.js"}
    # Earlier dev snapshots have no standalone demo. Copy it only as a complete
    # optional set so the HTML cannot deploy without its own stylesheet.
    if any((source / name).exists() for name in DEMO_FILES):
        missing = [name for name in DEMO_FILES if not (source / name).is_file()]
        if missing:
            raise ValueError(f"incomplete demo file set: {', '.join(missing)}")
        files += DEMO_FILES
        page_entries["demo.html"] = "demo/main.js"

    for asset, consumers in PHOTO_ASSETS.items():
        referenced = any(
            (source / consumer).is_file()
            and asset in (source / consumer).read_text(encoding="utf-8")
            for consumer in consumers
        )
        if referenced and not (source / asset).is_file():
            raise ValueError(f"required photo asset is missing: {asset}")
        if (source / asset).is_file():
            files += (asset,)
    outside_imports = _imports_outside_js(source)

    if output.exists():
        shutil.rmtree(output)
    output.mkdir(parents=True)

    for name in files:
        src = source / name
        _reject_symlinks(src)
        if not src.is_file():
            raise ValueError(f"required map file is missing: {src}")
        shutil.copy2(src, output / name)
    for name in DIRECTORIES:
        src = source / name
        _reject_symlinks(src)
        if not src.is_dir():
            raise ValueError(f"required map directory is missing: {src}")
        destination = output / name / revision if name == "js" else output / name
        shutil.copytree(src, destination)
    # From js/<revision>/ an import that leaves js/ would land on js/<path>.
    # Point the staged module at the target's real staged location and give
    # the target a per-commit URL too, so a redeploy cannot reuse a cached copy.
    for module_path, specifiers in outside_imports.items():
        staged_module = output / "js" / revision / module_path
        code = staged_module.read_bytes().decode("utf-8")
        for spec, target_path in specifiers.items():
            staged_target = output / target_path
            if not staged_target.is_file():
                staged_target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source / target_path, staged_target)
            relative = Path(os.path.relpath(staged_target, staged_module.parent)).as_posix()
            code = _rewrite_specifier(code, spec, f"{relative}?v={revision}")
        staged_module.write_bytes(code.encode("utf-8"))

    stamp = deployed_at.strftime("%Y-%m-%d %H:%M UTC")
    banner = f"""{MARKER}
<div id=\"dev-review-banner\" role=\"status\" aria-label=\"개발 검수 배포 정보\">
  <strong>개발·검수용</strong><span>배포 {stamp}</span><code>{short}</code>
</div>
<style>
#dev-review-banner {{
  position: fixed; z-index: 10000; top: 10px; left: 50%;
  transform: translateX(-50%); display: flex; align-items: center; gap: 10px;
  padding: 7px 12px; border: 1px solid rgba(255,255,255,.32); border-radius: 999px;
  color: #fff; background: rgba(153,27,27,.94); box-shadow: 0 5px 18px rgba(0,0,0,.28);
  font: 600 12px/1.2 Pretendard,system-ui,sans-serif; pointer-events: none;
}}
#dev-review-banner strong {{ font-weight: 800; }}
#dev-review-banner span {{ opacity: .9; }}
#dev-review-banner code {{ color: #fff; font: 700 11px/1.2 ui-monospace,monospace; }}
@media (max-width: 640px) {{
  #dev-review-banner {{
    top: 7px; display: grid; grid-template-columns: auto auto;
    max-width: calc(100vw - 14px); gap: 3px 8px; padding: 6px 9px;
    justify-items: center; border-radius: 12px;
  }}
  #dev-review-banner strong {{ grid-column: 1; grid-row: 1; }}
  #dev-review-banner code {{ grid-column: 2; grid-row: 1; }}
  #dev-review-banner span {{ grid-column: 1 / -1; grid-row: 2; font-size: 10px; }}
}}
</style>"""
    for page, entry in page_entries.items():
        page_path = output / page
        html = page_path.read_text(encoding="utf-8")
        module_entry = f"./js/{entry}?v=BUILD"
        if MARKER not in html:
            raise ValueError(f"web/{page} has no <body> marker")
        if module_entry not in html:
            raise ValueError(f"web/{page} has no versioned JavaScript module entry")
        html = html.replace(MARKER, banner, 1)
        html = html.replace(module_entry, f"./js/{revision}/{entry}", 1)
        # Stylesheets stored beside modules move with the versioned js tree.
        html = html.replace('href="./js/', f'href="./js/{revision}/')
        html = html.replace("?v=BUILD", f"?v={revision}")
        page_path.write_text(html, encoding="utf-8")

    metadata = {
        "channel": "dev",
        "commit": revision,
        "deployed_at": deployed_at.isoformat().replace("+00:00", "Z"),
    }
    (output / "deployment.json").write_text(
        json.dumps(metadata, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (output / ".nojekyll").write_text("", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--deployed-at")
    args = parser.parse_args()
    stage(args.source, args.output, args.commit, _parse_time(args.deployed_at))
    print(f"dev review site staged: {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
