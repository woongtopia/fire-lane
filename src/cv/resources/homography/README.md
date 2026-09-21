# 호모그래피 H 계산·적용 이해하기

기존 호모그래피 도구의 설명·실행 안내다. 새 초기 ROI는 픽셀 비율법 기준안이며
이 절의 H·마커·촬영 조건을 필수 전건으로 자동 적용하지 않는다. 현재 ROI 담당과
구현 차이는 `src/cv/README.md`·`docs/PLAN.md`에서 확인한다.

## 1. 한 문장으로 이해하기

호모그래피는 **사진 속 도로의 점 `(u, v)`를 실제 바닥의 점 `(X, Y)`로 바꾸는 3×3 변환 행렬**이다.

직접 행렬의 숫자를 계산할 필요는 없다. 다음 두 종류의 점을 최소 4쌍 준비하면 OpenCV가 H를 계산한다.

- 왜곡이 보정된 사진에서 찾은 점: `(u, v)` — 단위 `pixel`
- 그 점에 대응하는 실제 바닥의 점: `(X, Y)` — 단위 `m`

예를 들어 사진에서 찾은 네 점이 실제 바닥의 `5 m × 20 m` 사각형의 네 모서리라고 정하면 다음처럼 대응시킨다.

| 순서 | 이미지 점 `(u, v)` px | 실제 바닥 점 `(X, Y)` m |
|---|---:|---:|
| 1 | 왼쪽 아래 점 | `(0, 0)` |
| 2 | 오른쪽 아래 점 | `(5, 0)` |
| 3 | 오른쪽 위 점 | `(5, 20)` |
| 4 | 왼쪽 위 점 | `(0, 20)` |

점의 순서는 양쪽에서 반드시 같아야 한다. 순서가 바뀌면 H가 뒤집히거나 엉뚱하게 계산된다.

## 2. 가장 간단한 공식

이미지 좌표를 실제 지면 좌표로 바꾸는 관계는 다음과 같다.

```text
┌   ┐       ┌             ┐ ┌   ┐
│ X'│       │ h11 h12 h13 │ │ u │
│ Y'│   =   │ h21 h22 h23 │ │ v │
│ W'│       │ h31 h32 h33 │ │ 1 │
└   ┘       └             ┘ └   ┘
```

여기서 가운데의 3×3 행렬이 `H_image_to_ground`이다.

마지막에 실제 좌표를 얻기 위해 `W'`로 나눈다.

```text
X = X' / W'
Y = Y' / W'
```

이를 한 줄로 쓰면 다음과 같다.

```text
X = (h11·u + h12·v + h13) / (h31·u + h32·v + h33)
Y = (h21·u + h22·v + h23) / (h31·u + h32·v + h33)
```

즉 H는 사진의 원근 때문에 휘어진 좌표 관계를 분모까지 사용해 보정한다.

## 3. 코드에서 H 계산하기

```python
import cv2
import numpy as np

# 왜곡 보정된 이미지 기준 좌표, 단위 px
image_points = np.array([
    [u1, v1],
    [u2, v2],
    [u3, v3],
    [u4, v4],
], dtype=np.float64)

# 위 이미지 점과 같은 순서의 실제 지면 좌표, 단위 m
ground_points = np.array([
    [0.0, 0.0],
    [5.0, 0.0],
    [5.0, 20.0],
    [0.0, 20.0],
], dtype=np.float64)

H_image_to_ground, inlier_mask = cv2.findHomography(
    image_points,
    ground_points,
    method=cv2.RANSAC,
)
```

대응점이 정확히 4개이면 `cv2.getPerspectiveTransform()`도 사용할 수 있지만, 실제 촬영에서는 검출 오차가 있으므로 **4개보다 많은 점과 RANSAC을 사용하는 `cv2.findHomography()`가 일반적으로 더 안전하다.**

## 4. 계산된 H 적용하기

```python
contact_points = np.array([
    [[u, v]],
], dtype=np.float64)

ground_points = cv2.perspectiveTransform(
    contact_points,
    H_image_to_ground,
)

X, Y = ground_points[0, 0]
```

프로젝트에서는 다음 순서를 지킨다.

```text
원본 이미지의 필요한 점
        ↓
그 점만 렌즈 왜곡 보정
        ↓
H_image_to_ground 적용
        ↓
실제 지면 좌표 (X, Y), 단위 m
```

사진 전체를 호모그래피 변환한 뒤 객체를 검출하는 방식은 사용하지 않는다.

## 5. 왜 최소 4쌍이 필요한가

H에는 숫자가 9개 있지만 행렬 전체에 같은 배수를 곱해도 결과가 같아서 실제로 결정해야 하는 값은 8개이다.

점 한 쌍은 `X`, `Y`에 관한 식 2개를 제공한다. 따라서 최소 `4쌍 × 2식 = 8식`이 필요하다.

단, 네 점이 모두 한 직선 위에 있으면 H를 계산할 수 없다. 도로 바닥 위에 넓게 퍼진 점을 사용해야 한다.

## 6. 결과가 맞는지 확인하는 방법

H를 계산한 점들을 다시 H에 넣었을 때 원래 지정한 실제 좌표와 가까워야 한다.

```text
예측 지면점 = H(이미지점)
오차 = 예측 지면점 - 입력한 실제 지면점
```

확인할 항목은 다음과 같다.

- 재투영 오차가 허용 범위 안인지
- 좌우 또는 앞뒤가 뒤집히지 않았는지
- 기준점들이 한곳에 몰려 있지 않은지
- 측정하려는 점이 기준점들이 둘러싼 유효 영역 안에 있는지
- H를 만든 촬영 세션과 적용 사진의 카메라 위치·각도가 같은지

## 7. 테스트용 H와 실측 H의 차이

- `5 m × 20 m`라고 가정해 만든 H는 **코드 동작과 좌표 흐름을 확인하는 테스트용**이다.
- 실제 도로가 정말 5 m × 20 m라는 뜻은 아니므로 실제 폭 측정 결과로 사용할 수 없다.
- 실측용 H는 실제 바닥 좌표를 알고 있는 기준점으로 계산해야 한다.
- 카메라 위치나 각도가 바뀌면 같은 도로라도 H를 다시 계산해야 한다.

## 핵심만 다시 정리

```text
대응점 최소 4쌍 준비
→ 이미지점과 실제점을 같은 순서로 입력
→ findHomography()로 H 계산
→ 필요한 지면 접점만 왜곡 보정
→ perspectiveTransform()으로 실제 좌표 계산
```

## 8. 단독 Streamlit 테스트 화면 실행

저장소의 `fire-lane` 폴더에서 다음 명령을 실행한다.

```powershell
$env:PYTHONPATH = (Resolve-Path 'src').Path
python -m streamlit run src/cv/apps/homography_app.py
```

브라우저가 자동으로 열리지 않으면 터미널에 표시된 `Local URL`을 연다.

이 화면은 다른 CV 기능이나 GIS를 실행하지 않는다. 담당 범위는 다음 두 가지다.

1. ArUco 마커로 `H_image_to_ground` 생성
2. 기존 H를 이미지 픽셀 좌표에 적용해 지면 좌표 `(X, Y)m` 반환

### H 생성에 필요한 입력

- 마스킹된 도로/ArUco 사진
- 사진과 같은 카메라·렌즈·해상도로 만든 캘리브레이션 JSON
- 마커 ID별 실제 중심 좌표가 기록된 레이아웃 JSON
- 마스킹 완료와 촬영 중 삼각대 고정 확인

`load_calibration()`은 JSON을 읽고 품질 정보를 보존하는 형식 로더다. 실제 H
생성·적용 직전에는 `validate_calibration_for_homography()`가 별도로 운영 승인을
검사한다. 운영 입력은 `quality.status == "pass"`, RMS 1.0px 이하, 유효 이미지
8장 이상이어야 하며 품질 필드의 누락·NaN/Inf·음수·상태와 RMS의 모순은 거부한다.

촬영 세션 ID는 H 생성 시 자동으로 만든다. 일회성 ArUco 촬영에서는 렌즈 높이와
Pitch/Roll/Yaw를 입력하지 않는다.

입력 파일의 기본 탐색 위치는 저장소 바깥의 `CV_Workspace`이다.

```text
CV_Workspace/
├─ artifacts/calibration/     캘리브레이션 JSON
├─ data/homography/images/    마스킹된 ArUco 도로 사진
├─ data/homography/layouts/   마커 레이아웃 JSON
└─ outputs/homography/        사용자가 저장 버튼을 누른 H JSON
```

각 파일은 화면에서 직접 업로드할 수도 있다. 테스트 레이아웃은 다음 파일을 사용할 수 있다.

```text
src/cv/resources/homography/layouts/test_rectangle_4x10m.json
```

### H 생성 화면에서 확인할 결과

- 검출 마커 수와 레이아웃 대응 수
- 누락된 마커 ID
- 초록 인라이어, 주황 제외점, 빨강 미등록 마커 오버레이
- 각 마커 ID에 대응하는 실제 지면 좌표 `(X, Y)m`
- H 기준점의 유효 영역 폴리곤
- H 3×3 행렬
- 인라이어 수, 지면 RMS, 이미지 재투영 RMS
- `PASS`, `REVIEW`, `FAILED` 상태
- 카메라, 렌즈, 촬영 모드, 해상도와 자동 세션 기록
- 디버그용 BEV 미리보기
- H JSON 다운로드 또는 로컬 출력 폴더 저장

BEV는 사람의 육안 검증용이며 후속 객체 탐지 입력으로 사용하지 않는다. 앱은 BEV를 자동 저장하지 않는다.

### 기존 H 적용 시험

화면 아래의 **기존 H JSON 적용 시험**에서 다음을 입력한다.

- 기존 H JSON
- 현재 캘리브레이션 JSON
- 마스킹 완료와 삼각대 고정 확인
- 적용할 원본 이미지 좌표 `[[x, y], ...]`

적용 전에 다음 호환성을 검사한다.

- `calib_id`
- 이미지 해상도
- 카메라 기기
- 렌즈
- 촬영 모드
- H에 자동 기록된 촬영 세션

높이와 Pitch/Roll/Yaw가 기록된 기존 H를 불러온 경우에는 해당 값도 호환성
검사에 사용한다. 새 일회성 H에서는 자세 수치를 사용하지 않는다.

하나라도 맞지 않으면 `REJECT`하고 H를 적용하지 않는다. 통과하면 다음 결과를 표로 표시한다.

```text
원본 픽셀 좌표
→ 왜곡 보정된 픽셀 좌표
→ 실제 지면 좌표 (X, Y)m
→ 기준점 유효 영역 포함 여부
```

좌표 입력칸을 비워 두면 H 기준점 유효 영역의 중심점을 사용해 적용 흐름만 시험한다.

### ArUco가 없는 가상 테스트

실측 결과가 아니라 UI와 좌표 흐름만 시험하려면 별도의 기존 테스트 화면을 실행한다.

```powershell
$env:PYTHONPATH = (Resolve-Path 'src').Path
python -m streamlit run src/cv/apps/homography_test_app.py
```

이 화면에서 생성된 `test-` H는 실제 거리·폭 측정에 사용할 수 없다.

## 9. 실제 실행 시간 확인

H JSON과 H 적용 결과에는 공통 `timing` 필드가 포함된다. 시스템 시각 변경의
영향을 받지 않는 단조 시계로 실제 경과 시간을 측정하며 외부 단위는 초(`s`)다.

```json
{
  "timing": {
    "unit": "s",
    "clock": "monotonic",
    "total_s": 1.234,
    "stages": [
      {
        "name": "aruco_detection",
        "category": "inference",
        "status": "success",
        "duration_s": 0.801
      }
    ]
  }
}
```

H 결과의 `processing_s`는 `timing.total_s`와 같은 전체 초 값이다. 새 코드와
화면은 `timing.total_s`와 각 단계의 `duration_s`를 사용한다. 단계별 표는
단독 Streamlit 화면에서도 초 단위로 확인할 수 있다.

H 생성은 다음 단계를 기록한다.

- `input_validation`: 캘리브레이션·촬영 정보 확인
- `image_decode`: 이미지 바이트 해석
- `calibration_compatibility`: 사진과 캘리브레이션 해상도 확인
- `aruco_detection`: ArUco 검출과 레이아웃 대응
- `point_undistortion`: 검출 중심점 왜곡 보정
- `homography_estimation`: RANSAC H 계산
- `quality_evaluation`: 인라이어와 재투영 오차 계산
- `image_undistortion`: 디버그 BEV용 한 프레임 보정
- `preview_rendering`: 검출 오버레이와 BEV 생성
- `result_assembly`: H JSON 산출물 구성

기존 H 적용은 다음 단계를 기록한다.

- `compatibility_validation`: 자동 세션·촬영 고정·캘리브레이션 호환성 확인
- `point_input_validation`: 입력 픽셀 좌표 형식과 범위 확인
- `point_undistortion`: 필요한 점만 왜곡 보정
- `valid_region_check`: 기준점 유효 영역 포함 여부 확인
- `homography_application`: H를 적용해 지면 좌표 반환

상태의 의미는 다음과 같다.

- `success`: 해당 단계가 정상 완료됨
- `failed`: 오류가 발생한 단계
- `aborted`: 사용자 중단이나 프로세스 중단이 발생한 단계
- `skipped`: 해당 실행에서는 필요 없거나 앞 단계 실패로 실행되지 않음

실패한 경우에도 `HomographyError.timing`에 실패 시점까지의 전체 시간, 실패 단계,
이후 생략 단계를 기록한다. 단독 화면은 이 값을 오류 메시지 아래의 단계별 표로
표시한다. 공통 형식의 정본은 `src/cv/TIMING_CONTRACT.md`다.
