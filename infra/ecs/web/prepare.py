"""Prepare a Docker build context from the verified output of package_ec2_team.py."""

import argparse
import hashlib
import json
import shutil
import tarfile
from pathlib import Path, PurePosixPath

WEB_CONFIG = "infra/web/team-site.conf.template"
DEPLOYMENT = "infra/web/team-site-deployment.json"
CONTRACTS = {"src/contracts/placement_policy_draft.json", "src/contracts/scene_package_draft.json"}
REQUIRED = {
    WEB_CONFIG, DEPLOYMENT, *CONTRACTS, "web/index.html", "web/data/segments.geojson",
    "scene3d/integrated/index.html", "scene3d/integrated/scene-version.json",
    "scene3d/gis/generated/expansion.json", "scene3d/cctv/generated/camera-expansion.json",
}
STATIC_TYPES = {
    ".html", ".js", ".mjs", ".css", ".json", ".geojson", ".glb", ".gltf", ".bin",
    ".png", ".jpg", ".jpeg", ".webp", ".svg", ".ico", ".woff", ".woff2", ".pbf", ".terrain",
}


def public_path(name):
    path = PurePosixPath(name)
    if (not name or str(path) != name or path.is_absolute() or ".." in path.parts
            or "\\" in name or ":" in name or any(ord(char) < 32 for char in name)):
        raise ValueError(f"Invalid archive path: {name}")
    if name == DEPLOYMENT:
        return Path("opt/firelane/team-site-deployment.json")
    if name in CONTRACTS:
        return Path("usr/share/firelane") / path
    if not path.parts or path.suffix.lower() not in STATIC_TYPES:
        return None
    if any(part.startswith(".") or part.lower() in {
        "test", "tests", "__tests__", "script", "scripts", "tools", "node_modules", "__pycache__",
    } for part in path.parts):
        return None
    if path.parts[0] == "web":
        return Path("usr/share/nginx/html", *path.parts[1:])
    if path.parts[0] == "scene3d":
        return Path("usr/share/firelane") / path
    return None


def write_shared_config(source, rootfs):
    # Reuse the released host-independent rules. Fail if their anchors change.
    text = source.decode("utf-8").replace("\r\n", "\n")
    prelude = text.index("log_format firelane_team ")
    maps_end = text.index("map $http_host $firelane_team_https_host {", prelude)
    routes_start = text.index("    root /usr/share/nginx/html;", maps_end)
    routes = text[routes_start:].rstrip()
    if not routes.endswith("\n}"):
        raise ValueError("Unexpected EC2 public server ending")
    routes = routes[:-1]
    old = ("    resolver 127.0.0.11 valid=5s ipv6=off;\n    resolver_timeout 5s;\n\n"
           "    set $api_upstream http://api:8001;")
    if routes.count(old) != 1:
        raise ValueError("Unexpected EC2 upstream configuration")
    cfg = rootfs / "etc/nginx/firelane"
    cfg.mkdir(parents=True)
    (cfg / "maps.conf").write_text(text[prelude:maps_end], encoding="utf-8", newline="\n")
    (cfg / "public-routes.conf").write_text(
        routes.replace(old, "    set $api_upstream http://127.0.0.1:8001;"),
        encoding="utf-8", newline="\n",
    )


def prepare(package, commit, output):
    manifest = json.loads((package / "manifest.json").read_text(encoding="utf-8"))
    if manifest["schema"] != "firelane.ec2-team-package/1" or manifest["commit"] != commit:
        raise ValueError("Package schema or release commit mismatch")
    archive = package / "source.tar.gz"
    with archive.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != manifest["source_archive"]["sha256"]:
            raise ValueError("Package archive SHA-256 mismatch")
    records = {record["path"]: record for record in manifest["files"]}
    output.mkdir(parents=True, exist_ok=False)
    rootfs = output / "rootfs"
    seen = set()
    with tarfile.open(archive, "r:gz") as tar:
        for member in tar:
            name = member.name
            dst = public_path(name)
            if dst is None and name != WEB_CONFIG:
                continue
            if not member.isfile() or name in seen:
                raise ValueError(f"Invalid public file: {name}")
            record = records[name]
            data = tar.extractfile(member).read()
            if len(data) != record["bytes"] or hashlib.sha256(data).hexdigest() != record["sha256"]:
                raise ValueError(f"Public file mismatch: {name}")
            seen.add(name)
            if name == WEB_CONFIG:
                write_shared_config(data, rootfs)
            else:
                target = rootfs / dst
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
    if REQUIRED - seen:
        raise ValueError(f"Missing public inputs: {sorted(REQUIRED - seen)}")
    for filename in ("Dockerfile", "default.conf.template"):
        shutil.copyfile(Path(__file__).with_name(filename), output / filename)
    print(f"Verified and prepared {len(seen)} release files in {output}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package-dir", type=Path, required=True)
    parser.add_argument("--commit", required=True, help="Expected full Git commit SHA")
    parser.add_argument("--output", type=Path, required=True, help="New build context directory")
    args = parser.parse_args()
    prepare(args.package_dir, args.commit, args.output)
