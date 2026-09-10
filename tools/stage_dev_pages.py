#!/usr/bin/env python3
"""Build the allow-listed static site published to the dev review Pages repo.

The production Pages workflow uploads ``web/`` from ``main``.  This tool never
touches that directory: it creates a disposable copy containing only the map
runtime, adds a conspicuous review banner, and records deployment metadata.
"""
from __future__ import annotations

import argparse
import json
import shutil
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FILES = ("index.html", "style.css", "config.js")
DIRECTORIES = ("js", "data", "assets")
MARKER = "<body>"


def _parse_time(value: str | None) -> datetime:
    if value is None:
        return datetime.now(UTC)
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("--deployed-at must include a timezone")
    return parsed.astimezone(UTC)


def stage(source: Path, output: Path, commit: str, deployed_at: datetime) -> None:
    source = source.resolve()
    output = output.resolve()
    if not source.is_dir():
        raise ValueError(f"map source does not exist: {source}")
    if output == source or source in output.parents or output in source.parents:
        raise ValueError("output and map source must not contain each other")
    if len(commit) < 7 or any(c not in "0123456789abcdefABCDEF" for c in commit):
        raise ValueError("--commit must be a Git commit hash")

    if output.exists():
        shutil.rmtree(output)
    output.mkdir(parents=True)

    for name in FILES:
        src = source / name
        if not src.is_file():
            raise ValueError(f"required map file is missing: {src}")
        shutil.copy2(src, output / name)
    for name in DIRECTORIES:
        src = source / name
        if not src.is_dir():
            raise ValueError(f"required map directory is missing: {src}")
        shutil.copytree(src, output / name)

    short = commit[:8].lower()
    stamp = deployed_at.strftime("%Y-%m-%d %H:%M UTC")
    index_path = output / "index.html"
    index = index_path.read_text(encoding="utf-8")
    if MARKER not in index:
        raise ValueError("web/index.html has no <body> marker")
    if "?v=BUILD" not in index:
        raise ValueError("web/index.html has no cache-busting BUILD marker")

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
  #dev-review-banner {{ top: 7px; gap: 7px; padding: 6px 9px; }}
  #dev-review-banner span {{ display: none; }}
}}
</style>"""
    index = index.replace(MARKER, banner, 1).replace("?v=BUILD", f"?v={short}")
    index_path.write_text(index, encoding="utf-8")

    metadata = {
        "channel": "dev",
        "commit": commit.lower(),
        "deployed_at": deployed_at.isoformat().replace("+00:00", "Z"),
    }
    (output / "deployment.json").write_text(
        json.dumps(metadata, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    (output / ".nojekyll").write_text("", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, default=ROOT / "web")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--deployed-at")
    args = parser.parse_args()
    stage(args.source, args.output, args.commit, _parse_time(args.deployed_at))
    print(f"dev review site staged: {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
