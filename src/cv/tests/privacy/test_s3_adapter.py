from __future__ import annotations

from cv.privacy import (
    MaskedArtifact,
    S3UploadConfig,
    mask_image_bytes,
    upload_masked_artifact,
)

from .test_blur import _checkerboard_png


def test_s3_is_disabled_by_default_without_client_or_credentials_lookup():
    calls = []

    def forbidden_factory(config):
        calls.append(config)
        raise AssertionError("비활성 상태에서 호출되면 안 된다")

    artifact = mask_image_bytes(_checkerboard_png(), [], review_evidence="human_review")
    result = upload_masked_artifact(artifact, client_factory=forbidden_factory)

    assert result.upload_status == "disabled"
    assert result.object_key is None
    assert result.uri is None
    assert calls == []


def test_unmasked_or_failed_artifact_is_never_uploaded():
    calls = []
    failed = MaskedArtifact(
        masking_status="failed",
        masked=False,
        image_bytes=None,
        media_type=None,
        width_px=None,
        height_px=None,
        face_count=0,
        plate_count=0,
        mask_method="strong_blur",
        policy_version="privacy-blur-v1",
        masked_sha256=None,
        failure_code="detector_failed",
    )
    result = upload_masked_artifact(
        failed,
        S3UploadConfig(s3_upload_enabled=True, bucket="private-test-bucket"),
        client_factory=lambda config: calls.append(config),
    )
    assert result.upload_status == "failed"
    assert result.failure_code == "artifact_not_masked"
    assert calls == []


def test_enabled_upload_receives_masked_bytes_only():
    class FakeS3:
        def __init__(self):
            self.request = None

        def put_object(self, **kwargs):
            self.request = kwargs

    client = FakeS3()
    artifact = mask_image_bytes(_checkerboard_png(), [], review_evidence="human_review")
    result = upload_masked_artifact(
        artifact,
        S3UploadConfig(s3_upload_enabled=True, bucket="private-test-bucket"),
        client_factory=lambda config: client,
    )

    assert result.upload_status == "uploaded"
    assert result.uri.startswith("s3://private-test-bucket/masked/")
    assert client.request["Body"] == artifact.image_bytes
    assert client.request["ContentType"] == "image/png"
    assert client.request["ServerSideEncryption"] == "AES256"
    assert artifact.masked_sha256 in client.request["Key"]


def test_upload_error_is_sanitized():
    class FailingS3:
        def put_object(self, **kwargs):
            raise RuntimeError("AWS_SECRET_ACCESS_KEY=do-not-leak")

    artifact = mask_image_bytes(_checkerboard_png(), [], review_evidence="human_review")
    result = upload_masked_artifact(
        artifact,
        S3UploadConfig(s3_upload_enabled=True, bucket="private-test-bucket"),
        client_factory=lambda config: FailingS3(),
    )
    assert result.upload_status == "failed"
    assert result.failure_code == "s3_upload_failed"
    assert "do-not-leak" not in repr(result)


def test_tampered_masked_bytes_are_never_uploaded():
    calls = []
    artifact = mask_image_bytes(_checkerboard_png(), [], review_evidence="human_review")
    tampered = MaskedArtifact(
        masking_status=artifact.masking_status,
        masked=artifact.masked,
        image_bytes=artifact.image_bytes + b"tampered",
        media_type=artifact.media_type,
        width_px=artifact.width_px,
        height_px=artifact.height_px,
        face_count=artifact.face_count,
        plate_count=artifact.plate_count,
        mask_method=artifact.mask_method,
        policy_version=artifact.policy_version,
        masked_sha256=artifact.masked_sha256,
        failure_code=artifact.failure_code,
        review_status=artifact.review_status,
        review_method=artifact.review_method,
    )
    result = upload_masked_artifact(
        tampered,
        S3UploadConfig(s3_upload_enabled=True, bucket="private-test-bucket"),
        client_factory=lambda config: calls.append(config),
    )
    assert result.failure_code == "artifact_not_masked"
    assert calls == []
