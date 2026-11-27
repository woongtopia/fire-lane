"""Build an API image from its release commit and verify the pinned offline model."""

import argparse
import hashlib
import re
import shlex
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
TAG = "v0.11"
IMAGE = f"firelane-ecs-api:{TAG}"
BASEFILE = "infra/api/Dockerfile"


def git_text(*args: str) -> str:
    return subprocess.check_output(["git", "-C", str(REPO), *args], encoding="utf-8")


def prepare(context: Path, model_dir: Path, revision: str) -> None:
    context.mkdir(parents=True, exist_ok=True)
    if any(context.iterdir()):
        raise ValueError("The Docker context must be a new or empty directory")
    if not re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", revision):
        raise ValueError("Expected a full Git commit SHA")
    dockerfile = git_text("show", f"{revision}:{BASEFILE}")
    # Only export the release files its existing Dockerfile actually copies.
    sources = set()
    for line in dockerfile.replace("\\\n", " ").splitlines():
        if not line.startswith("COPY ") or line.startswith("COPY --from="):
            continue
        inputs = shlex.split(line)[1:-1]
        if not inputs or any(not re.fullmatch(r"[A-Za-z0-9_./-]+", item)
                             or item.startswith(("-", "/")) or ".." in Path(item).parts for item in inputs):
            raise ValueError("Review the changed COPY syntax before exporting a build context")
        sources.update(inputs)
    archive = context / "inputs.tar"
    subprocess.run(["git", "-C", str(REPO), "archive", "--format=tar", "-o", str(archive),
                    revision, *sorted(sources)], check=True)
    with tarfile.open(archive) as bundle:
        bundle.extractall(context, filter="data")
    archive.unlink()
    ignore = git_text("show", f"{revision}:{BASEFILE}.dockerignore")
    (context / ".dockerignore").write_text(ignore + "\n!ecs/\n!ecs/**\n", encoding="utf-8", newline="\n")
    overlay = (HERE / "Dockerfile.stage").read_text(encoding="utf-8")
    overlay = overlay.replace("ARG RELEASE_COMMIT\n", f"ARG RELEASE_COMMIT={revision}\n")
    (context / "Dockerfile").write_text(dockerfile + "\n" + overlay, encoding="utf-8", newline="\n")
    additions = context / "ecs"
    models = additions / "model"
    models.mkdir(parents=True)
    for name in ("start.py", "MODEL-SHA256SUMS", "MODEL-SOURCE.txt", "LICENSE-SegFormer.txt"):
        shutil.copyfile(HERE / name, additions / name)
    for line in (HERE / "MODEL-SHA256SUMS").read_text(encoding="ascii").splitlines():
        expected_hash, name = line.split()
        destination = models / name
        shutil.copyfile(model_dir / name, destination)
        with destination.open("rb") as stream:
            actual_hash = hashlib.file_digest(stream, "sha256").hexdigest()
        if actual_hash != expected_hash:
            raise ValueError(f"Incorrect pinned model input: {name}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--commit", help="Full release commit SHA (defaults to v0.11 for the original local build)")
    parser.add_argument("--model-dir", required=True, type=Path)
    parser.add_argument("--prepare", help="Write a self-contained Docker context without running Docker", type=Path)
    args = parser.parse_args()
    revision = args.commit or git_text("rev-parse", f"{TAG}^{{commit}}").strip()
    if args.prepare:
        prepare(args.prepare.resolve(), args.model_dir, revision)
        return
    image = f"firelane-ecs-api:{revision}" if args.commit else IMAGE
    with tempfile.TemporaryDirectory(prefix="firelane-ecs-api-") as stage:
        prepare(Path(stage), args.model_dir, revision)
        subprocess.run(["docker", "build", "--platform", "linux/amd64", "--target", "ecs-api",
                        "--tag", image, stage], check=True)
    subprocess.run(["docker", "run", "--rm", "--network", "none", "--entrypoint",
                    "/opt/ai-python/bin/python3.12", image, "/app/tools/check_model_readiness.py",
                    "--model-dir", "/model"], check=True)


if __name__ == "__main__":
    main()
