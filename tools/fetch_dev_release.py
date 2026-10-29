"""Fetch a private deployment through the existing API container's EC2 role.

Installed once at /usr/local/lib/firelane/fetch_dev_release.py. No AWS SDK or
permanent GitHub/AWS credentials are installed on the host for this helper.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import stat
import subprocess
from pathlib import Path

FILES = ("source.tar.gz", "manifest.json", "SHA256SUMS", "deploy_ec2_release.py")
STAGING_ROOT = Path("/var/tmp")
CONTAINER_LOOKUP_SECONDS = 10
OBJECT_TRANSFER_SECONDS = 45


def _private_directory(path):
    details = path.stat()
    return details.st_uid == 0 and stat.S_IMODE(details.st_mode) == 0o700


def fetch(bucket, prefix, output, config):
    if (bucket != config["bucket"]
            or not re.fullmatch(r"deploy/dev/[0-9a-f]{40}/[0-9]+(?:-[0-9]+)?", prefix)
            or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,62}", config["project"])
            or not re.fullmatch(r"[0-9]{12}", config["account_id"])):
        raise ValueError("untrusted_transfer_target")
    if (output.parent != STAGING_ROOT or not re.fullmatch(r"firelane-dev-deploy\.[A-Za-z0-9]{8}", output.name)
            or output.is_symlink() or not output.is_dir() or output.resolve() != output
            or not _private_directory(output) or any(output.iterdir())):
        raise ValueError("unsafe_transfer_destination")
    result = subprocess.run(["docker", "ps", "-q", "--filter",
                             "label=com.docker.compose.project=" + config["project"],
                             "--filter", "label=com.docker.compose.service=api"],
                            capture_output=True, check=True, timeout=CONTAINER_LOOKUP_SECONDS)
    containers = result.stdout.decode().split()
    if len(containers) != 1:
        raise ValueError("existing_api_not_unique")
    program = ('import boto3,sys;boto3.client("s3").download_fileobj('
               'sys.argv[1],sys.argv[2],sys.stdout.buffer,ExtraArgs={"ExpectedBucketOwner":sys.argv[3]})')
    for name in FILES:
        with (output / name).open("xb") as handle:
            result = subprocess.run(["docker", "exec", containers[0], "python", "-c", program,
                                     bucket, prefix + "/" + name, config["account_id"]],
                                    stdout=handle, stderr=subprocess.PIPE, check=False, timeout=OBJECT_TRANSFER_SECONDS)
            if result.returncode:
                raise ValueError("transfer_failed")
        (output / name).chmod(0o600)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bucket", required=True)
    parser.add_argument("--prefix", required=True)
    parser.add_argument("--output-dir", required=True, type=Path)
    args = parser.parse_args()
    try:
        config = json.loads(Path("/etc/firelane/dev-deploy.json").read_bytes())
        os.umask(0o077)
        fetch(args.bucket, args.prefix, args.output_dir, config)
    except Exception:
        print("event=dev_deploy_transfer outcome=failed")
        return 1
    print("event=dev_deploy_transfer outcome=success")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
