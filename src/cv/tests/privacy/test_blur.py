from __future__ import annotations

from hashlib import sha256
from io import BytesIO

from PIL import Image, ImageStat, PngImagePlugin

from cv.privacy import BlurMaskConfig, PrivacyRegion, detect_and_mask_image_bytes, mask_image_bytes


def _checkerboard_png(size: tuple[int, int] = (160, 120)) -> bytes:
    image = Image.new("RGB", size)
    pixels = image.load()
    for y in range(size[1]):
        for x in range(size[0]):
            value = 255 if (x + y) % 2 else 0
            pixels[x, y] = (value, 255 - value, value)
    output = BytesIO()
    image.save(output, format="PNG", pnginfo=None)
    return output.getvalue()


def _variance(image: Image.Image, box: tuple[int, int, int, int]) -> float:
    return sum(ImageStat.Stat(image.crop(box)).var)


def test_face_and_plate_are_strongly_blurred_and_counted():
    original_bytes = _checkerboard_png()
    regions = [
        PrivacyRegion("face", (20, 20, 70, 80), 0.98),
        PrivacyRegion("license_plate", (90, 50, 145, 85), 0.95),
    ]

    result = mask_image_bytes(original_bytes, regions)

    assert result.masking_status == "success"
    assert result.masked is True
    assert result.can_persist is True
    assert result.face_count == 1
    assert result.plate_count == 1
    assert result.media_type == "image/png"
    assert result.width_px == 160
    assert result.height_px == 120
    assert result.masked_sha256 == sha256(result.image_bytes).hexdigest()
    assert result.masked_sha256 != sha256(original_bytes).hexdigest()

    original = Image.open(BytesIO(original_bytes))
    masked = Image.open(BytesIO(result.image_bytes))
    assert _variance(masked, (25, 25, 65, 75)) < _variance(original, (25, 25, 65, 75)) * 0.01
    assert masked.getpixel((155, 115)) == original.getpixel((155, 115))


def test_empty_regions_without_review_evidence_fail_closed():
    result = mask_image_bytes(_checkerboard_png(), [])
    assert result.masking_status == "failed"
    assert result.masked is False
    assert result.image_bytes is None
    assert result.failure_code == "privacy_review_required"
    assert result.review_status == "not_completed"
    assert result.review_method is None
    assert result.can_persist is False


def test_human_review_completed_with_zero_findings_is_successful():
    result = mask_image_bytes(
        _checkerboard_png(), [], review_evidence="human_review"
    )
    assert result.masking_status == "success"
    assert result.masked is True
    assert result.face_count == result.plate_count == 0
    assert result.image_bytes is not None
    assert result.review_status == "completed"
    assert result.review_method == "human_review"
    assert result.can_persist is True


def test_invalid_image_fails_closed_without_bytes_or_hash():
    result = mask_image_bytes(b"not-an-image", [])
    assert result.masking_status == "failed"
    assert result.masked is False
    assert result.image_bytes is None
    assert result.masked_sha256 is None
    assert result.can_persist is False
    assert result.failure_code == "masking_failed"


def test_invalid_or_outside_region_fails_closed():
    for region in (
        PrivacyRegion("face", (10, 10, 10, 20)),
        PrivacyRegion("license_plate", (500, 500, 600, 600)),
    ):
        result = mask_image_bytes(_checkerboard_png(), [region])
        assert result.masking_status == "failed"
        assert result.image_bytes is None


def test_detector_failure_does_not_expose_exception_detail():
    class FailingDetector:
        def detect(self, image):
            raise RuntimeError("C:/secret/raw-person.jpg token=do-not-leak")

    result = detect_and_mask_image_bytes(_checkerboard_png(), FailingDetector())
    assert result.failure_code == "detector_failed"
    assert result.image_bytes is None
    assert "secret" not in repr(result)
    assert "do-not-leak" not in repr(result)


def test_detector_output_is_blurred():
    class StaticDetector:
        def detect(self, image):
            return [PrivacyRegion("face", (20, 20, 70, 80), 0.9)]

    result = detect_and_mask_image_bytes(_checkerboard_png(), StaticDetector())
    assert result.masking_status == "success"
    assert result.face_count == 1
    assert result.review_status == "completed"
    assert result.review_method == "automatic_detector"


def test_detector_completed_with_zero_findings_is_successful():
    class EmptyDetector:
        def detect(self, image):
            return []

    result = detect_and_mask_image_bytes(_checkerboard_png(), EmptyDetector())
    assert result.masking_status == "success"
    assert result.face_count == result.plate_count == 0
    assert result.review_status == "completed"
    assert result.review_method == "automatic_detector"
    assert result.can_persist is True


def test_result_repr_never_contains_image_bytes():
    original_bytes = _checkerboard_png()
    result = mask_image_bytes(original_bytes, [], review_evidence="human_review")
    assert repr(result.image_bytes) not in repr(result)
    assert repr(result).count("image_bytes") == 0


def test_zero_blur_configuration_fails_closed():
    result = mask_image_bytes(
        _checkerboard_png(),
        [PrivacyRegion("face", (20, 20, 70, 80))],
        BlurMaskConfig(blur_radius_ratio=0, minimum_blur_radius_px=0),
    )
    assert result.masking_status == "failed"
    assert result.failure_code == "invalid_config"
    assert result.image_bytes is None


def test_source_metadata_is_not_copied_to_masked_png():
    image = Image.new("RGB", (32, 32), "white")
    metadata = PngImagePlugin.PngInfo()
    metadata.add_text("private_path", "C:/secret/raw-person.png")
    source = BytesIO()
    image.save(source, format="PNG", pnginfo=metadata)

    result = mask_image_bytes(source.getvalue(), [], review_evidence="human_review")
    reopened = Image.open(BytesIO(result.image_bytes))
    assert "private_path" not in reopened.info


def test_jpeg_input_is_blurred_and_returned_as_jpeg_without_exif():
    image = Image.new("RGB", (160, 120), "white")
    source = BytesIO()
    image.save(source, format="JPEG", exif=b"Exif\x00\x00private-test-metadata")

    result = mask_image_bytes(
        source.getvalue(),
        [PrivacyRegion("license_plate", (30, 30, 130, 80), confidence=0.95)],
    )

    assert result.masking_status == "success"
    assert result.media_type == "image/jpeg"
    assert result.plate_count == 1
    reopened = Image.open(BytesIO(result.image_bytes))
    assert reopened.format == "JPEG"
    assert reopened.getexif() == {}


def test_exif_orientation_is_applied_before_masking():
    source = BytesIO()
    image = Image.new("RGB", (40, 20), "white")
    exif = Image.Exif()
    exif[274] = 6
    image.save(source, format="JPEG", exif=exif)

    result = mask_image_bytes(source.getvalue(), [], review_evidence="human_review")

    assert result.can_persist
    assert (result.width_px, result.height_px) == (20, 40)
    with Image.open(BytesIO(result.image_bytes)) as output:
        assert output.size == (20, 40)
        assert output.getexif() == {}
