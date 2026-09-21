# TEST ONLY — 가상 H 전달 자료

이 폴더의 이미지·캘리브레이션·배치·지면 좌표는 모두 코드로 만든 가상 데이터다.
현장 사진이나 실측 결과가 아니다. 실제 거리·폭·통행 판정에 사용하지 않는다.
합성 그림은 마커 검출 시험용이며 **객체탐지 모델의 성능 시험용 골목길 사진이 아니다.**
도로 경계와 장애물 접점도 탐지 결과가 아닌, 외부 모듈 출력을 흉내 낸 입력이다.

## 파일

| 파일 | 용도 |
| --- | --- |
| test-homography.json | H_image_to_ground는 `h_matrix` 필드, 역방향은 `h_inverse` |
| test-calibration.json | 가상 K/D 및 해상도, 실제 폰에 사용 금지 |
| test-layout.json | ID 0~5의 가상 지면 중심 [x, y] 미터 |
| test-synthetic-raw.png | 렌즈 왜곡을 넣은 합성 입력 이미지 |
| test-synthetic-undistorted.png | 동일 K/D, P=K로 보정한 원래 시점 이미지 |
| test-contact-pixels.json | 보정 이미지 기준 경계·접점 `points_xy` |
| test-application-results.json | 기대 좌표, 실제 변환 결과, 점별 오차 |
| test-marker-preview.jpg | 검출 마커 확인용 미리보기 (원본보다 축소될 수 있음) |
| test-bev-debug.jpg | 검증용 BEV, 객체탐지 입력으로 사용하지 않음 |

## 팀원 적용 예시

이 폴더를 작업 디렉터리로 하고 아래 코드를 실행한다. 별도 코어 없이도
NumPy/OpenCV만 있으면 JSON을 읽어 계산할 수 있다.

```python
import json
from pathlib import Path
import cv2
import numpy as np

folder = Path(".")  # 이 전달 폴더
h = json.loads((folder / "test-homography.json").read_text(encoding="utf-8"))
contacts = json.loads((folder / "test-contact-pixels.json").read_text(encoding="utf-8"))
H_image_to_ground = np.asarray(h["h_matrix"], dtype=np.float64)
for name, group in contacts["groups"].items():
    pixels = np.asarray(group["points_xy"], dtype=np.float64).reshape(-1, 1, 2)
    ground_xy = cv2.perspectiveTransform(pixels, H_image_to_ground).reshape(-1, 2)
    print(name, ground_xy)  # [x, y], 가상 미터 좌표
```

- `points_xy`는 이미 왜곡 보정된 1600×1200 픽셀 좌표다. 다시 보정하지 않는다.
- `raw_pixel_reference_only`는 비보정 좌표 대비용이며 H에 직접 넣지 않는다.
  사용하려면 test-calibration.json의 K/D로 `undistortPoints(..., P=K)`를 한 번 적용한다.
- 리사이즈·크롭·letterbox를 사용하면 보정 원본 1600×1200 좌표로 먼저 되돌린다.
- 꼭짓점 순서는 입력 그대로 보존한다. 이 예제는 폴리건 겹침·폭을 계산하지 않는다.
- 합성 지면 좌표 오차 0.05m 이하 확인은 회귀 테스트 허용치일 뿐 현장 정확도 기준이 아니다.
- 이 H를 다른 사진에 적용하지 않는다. 실제 손촬영 사진마다 H를 다시 계산한다.

## 재생성

현재 저장소 코드와 vision 의존성을 준비한 뒤 저장소 루트에서 실행한다.
이 명령은 합성 산출물을 새 폴더에 쓴다. `src/cv/paths.py`의 리소스 경로가
저장소 폴더명 `fire-lane`을 가정하므로 다른 이름의 클론·worktree에서는
PLAN #3의 경로 인수 문제를 먼저 확인한다.

```powershell
uv run python -m cv.homography.synthetic_cli
uv run pytest src/cv/tests/homography -q -p no:cacheprovider
```

입력 사진·실측·캘리브레이션 파일을 준비하지 않아도 된다. 매번 새
`CV_Workspace/outputs/homography/test-synthetic-날짜-시간/` 폴더가 생성된다.
작업공간 루트는 `FIRELANE_CV_WORKSPACE` 설정을 따르며 기본값은 저장소 상위 폴더
아래의 `CV_Workspace`다.
