"""Build one Linux Docker context from the checked-out release and pinned model files."""

import argparse
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ECS = Path(__file__).resolve().parents[1]
REPO = ECS.parents[1]


def download_model(destination: Path) -> None:
    # The image already ships this provenance and verifies MODEL-SHA256SUMS.
    source = (ECS / "api/MODEL-SOURCE.txt").read_text(encoding="utf-8").splitlines()
    base_url = next(line for line in source if line.startswith("https://huggingface.co/"))
    revision = next(line.removeprefix("Model revision: ") for line in source if line.startswith("Model revision: "))
    if (not re.fullmatch(r"https://huggingface\.co/[\w-]+/[\w.-]+", base_url)
            or not re.fullmatch(r"[a-f0-9]{40}", revision)):
        raise ValueError("Invalid pinned Hugging Face model source")
    hashes = (ECS / "api/MODEL-SHA256SUMS").read_text(encoding="ascii").splitlines()
    names = [line.split()[1] for line in hashes]
    if set(names) != {"config.json", "preprocessor_config.json", "model.safetensors"} or len(names) != 3:
        raise ValueError("Expected the three reviewed SegFormer model inputs")
    for name in names:
        subprocess.run([
            "curl", "--disable", "--fail", "--silent", "--show-error", "--location",
            "--proto", "=https", "--proto-redir", "=https", "--retry", "3", "--max-time", "300",
            "--output", str(destination / name), f"{base_url}/resolve/{revision}/{name}",
        ], check=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--component", required=True, choices=("web", "api"))
    parser.add_argument("--commit", required=True, help="Full SHA of the checked-out release commit")
    parser.add_argument("--output", required=True, type=Path, help="New Docker context directory outside the checkout")
    args = parser.parse_args()
    head = subprocess.check_output(["git", "-C", str(REPO), "rev-parse", "HEAD"], text=True).strip()
    if args.commit != head:
        parser.error("Checkout HEAD must be the requested release commit")
    output = args.output.resolve()
    if output.exists() or output.is_relative_to(REPO):
        parser.error("Choose a new context directory outside the checkout")
    with tempfile.TemporaryDirectory(prefix="firelane-tag-inputs-") as temp_dir:
        inputs = Path(temp_dir)
        python = [sys.executable, "-B"]
        if args.component == "web":
            package = inputs / "package"
            subprocess.run([*python, str(REPO / "tools/package_ec2_team.py"), "--commit", head,
                            "--output-dir", str(package)], check=True)
            subprocess.run([*python, str(ECS / "web/prepare.py"), "--package-dir", str(package),
                            "--commit", head, "--output", str(output)], check=True)
        else:
            download_model(inputs)
            subprocess.run([*python, str(ECS / "api/build.py"), "--commit", head,
                            "--model-dir", str(inputs), "--prepare", str(output)], check=True)
    total = sum(path.stat().st_size for path in output.rglob("*") if path.is_file())
    print(f"{args.component} context for {head}: {total:,} bytes")


if __name__ == "__main__":
    main()
