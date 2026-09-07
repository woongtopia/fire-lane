"""CV 코드와 로컬 작업공간 사이의 경로 규칙.

코드는 ``fire-lane/src/cv``에 두고, Git에 올리지 않을 입력·모델·결과물은
기본적으로 저장소 바깥의 ``CV_Workspace``에 둔다.
"""

from __future__ import annotations

import os
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[3]
REPOSITORY_ROOT = PROJECT_ROOT / "fire-lane"
PACKAGE_ROOT = REPOSITORY_ROOT / "src" / "cv"

WORKSPACE_ROOT = Path(
    os.environ.get("FIRELANE_CV_WORKSPACE", PROJECT_ROOT / "CV_Workspace")
).expanduser().resolve()

DATA_ROOT = WORKSPACE_ROOT / "data"
ARTIFACT_ROOT = WORKSPACE_ROOT / "artifacts"
OUTPUT_ROOT = WORKSPACE_ROOT / "outputs"
MODEL_ROOT = WORKSPACE_ROOT / "models"
STATE_ROOT = WORKSPACE_ROOT / "state"
CHANGE_GATE_STATE_DIR = STATE_ROOT / "change_gate"

CALIBRATION_CAPTURE_DIR = DATA_ROOT / "calibration" / "captures"
CALIBRATION_ARTIFACT_DIR = ARTIFACT_ROOT / "calibration"
CALIBRATION_OUTPUT_DIR = OUTPUT_ROOT / "calibration"

HOMOGRAPHY_IMAGE_DIR = DATA_ROOT / "homography" / "images"
HOMOGRAPHY_LAYOUT_DIR = DATA_ROOT / "homography" / "layouts"
HOMOGRAPHY_ARTIFACT_DIR = ARTIFACT_ROOT / "homography"
HOMOGRAPHY_OUTPUT_DIR = OUTPUT_ROOT / "homography"

RESOURCE_ROOT = PACKAGE_ROOT / "resources"
DEFAULT_HOMOGRAPHY_LAYOUT = (
    RESOURCE_ROOT / "homography" / "layouts" / "test_rectangle_4x10m.json"
)
MEASUREMENT_EXAMPLE = RESOURCE_ROOT / "measurement" / "example_input.json"
