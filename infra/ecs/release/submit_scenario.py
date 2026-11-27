"""Submit a verified scene copy to the IAM-authorized production registration job."""

import argparse
import base64
import hashlib
import json
import re
from pathlib import Path

import boto3
from botocore.exceptions import ClientError


def package(source_id, document, thumbnail):
    if not re.fullmatch(r"scenario-[0-9a-f]{32}", source_id):
        raise ValueError("Expected the original scenario ID")
    body = json.dumps({
        "source_id": source_id,
        "document": base64.b64encode(document).decode("ascii"),
        "thumbnail": base64.b64encode(thumbnail).decode("ascii"),
    }, separators=(",", ":")).encode("ascii")
    return body, hashlib.sha256(body).hexdigest()


def submit(session, bucket, body, digest):
    account = session.client("sts").get_caller_identity()["Account"]
    try:
        session.client("s3").put_object(
            Bucket=bucket, Key=f"operator/scenarios/{digest}.json", Body=body,
            ContentType="application/json", ExpectedBucketOwner=account, IfNoneMatch="*",
            ChecksumSHA256=base64.b64encode(bytes.fromhex(digest)).decode("ascii"),
        )
    except ClientError as exc:
        if exc.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
            raise
        # The job verifies the full object digest before it opens the registration API.
    workflow = f"arn:aws:states:ap-northeast-2:{account}:stateMachine:firelane-main-scenario-registration"
    return session.client("stepfunctions").start_execution(
        stateMachineArn=workflow, input=json.dumps({"sha256": digest}),
    )["executionArn"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-id", required=True)
    parser.add_argument("--document", type=Path, required=True)
    parser.add_argument("--thumbnail", type=Path, required=True)
    parser.add_argument("--bucket", help="Submit to the production media bucket. Omit for an offline check.")
    parser.add_argument("--profile", default="firelane")
    args = parser.parse_args()
    document = args.document.read_bytes()
    thumbnail = args.thumbnail.read_bytes()
    if not 0 < len(document) <= 2 * 1024 * 1024 or not 0 < len(thumbnail) <= 512 * 1024:
        parser.error("Document or thumbnail is outside the scenario API size limit")
    if not thumbnail.startswith(b"\x89PNG\r\n\x1a\n"):
        parser.error("Expected a PNG thumbnail")
    fingerprint = json.loads(document)["scene_fingerprint"]
    if not isinstance(fingerprint, str) or not re.fullmatch("[0-9a-f]{64}", fingerprint):
        parser.error("Expected a SHA-256 scene fingerprint")
    body, digest = package(args.source_id, document, thumbnail)
    print(f"source={args.source_id} scene={fingerprint} package_sha256={digest}")
    if args.bucket:
        if not re.fullmatch("firelane-prod-media-[0-9a-f]{18}", args.bucket):
            parser.error("Expected the provisioned FireLane production media bucket")
        session = boto3.Session(profile_name=args.profile, region_name="ap-northeast-2")
        print(submit(session, args.bucket, body, digest))


if __name__ == "__main__":
    main()
