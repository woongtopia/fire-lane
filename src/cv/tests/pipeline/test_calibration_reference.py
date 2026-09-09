import numpy as np
import pytest

from cv.pipeline import (
    CalibrationIntegrationError,
    load_active_calibration,
    undistort_image,
)


def test_active_calibration_references_original_artifact() -> None:
    calibration = load_active_calibration()

    assert calibration.profile_name == "jinuk_iphone15_photo_4284x5712"
    assert calibration.image_size == (4284, 5712)
    assert calibration.payload["quality"]["status"] == "pass"
    assert "CV_Workspace" in calibration.path.parts
    assert calibration.path.parent.name == "calibration"


def test_wrong_image_size_is_rejected_before_undistortion() -> None:
    calibration = load_active_calibration()
    wrong_size_image = np.zeros((1080, 1920, 3), dtype=np.uint8)

    with pytest.raises(CalibrationIntegrationError, match="해상도"):
        undistort_image(wrong_size_image, calibration)
