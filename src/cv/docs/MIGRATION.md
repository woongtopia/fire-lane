# CV 폴더 이전 기록

이 문서는 2026-09-04 당시의 이전·검증 기록이다. 아래 완료 수치와 당시 다음
단계는 현재 작업 지시나 새 ROI의 검증 결과가 아니다. 현재 담당·구현 차이·남은
작업은 `src/cv/README.md`와 `docs/PLAN.md`를 따른다.

## 2026-09-04 1단계

기존 실험 폴더의 코드를 공식 저장소 `src/cv` 패키지로 복사하고 import와
로컬 경로를 새 구조에 맞게 변경했다. 원본 폴더는 삭제하거나 이동하지 않았다.

| 기존 위치 | 새 위치 |
|---|---|
| `Camera_Calibration/camera_calibration` | `fire-lane/src/cv/calibration` |
| `Homography/homography_core` | `fire-lane/src/cv/homography` |
| `Width_Judgment/width_judgment` | `fire-lane/src/cv/measurement` |
| `Pipeline_Integration/pipeline_integration` | `fire-lane/src/cv/pipeline` |
| 각 기능의 `app.py` | `fire-lane/src/cv/apps` |
| 각 기능의 테스트 | `fire-lane/src/cv/tests` |
| 캘리브레이션 JSON | `CV_Workspace/artifacts/calibration` |

대용량 원본 사진·영상은 중복 복사하지 않았다. 검증이 끝날 때까지 아래 기존
폴더를 보관한다.

- `Camera_Calibration`
- `Homography`
- `Width_Judgment`
- `Pipeline_Integration`
- `image`

## 검증 결과

- CV 정적 검사: `python -m ruff check src/cv`
- CV 테스트: `98 passed, 1 skipped`
- 저장소 계층·소유권·CV 계약 테스트: `28 passed`

전체 저장소 보호 테스트 중 `test_guards.py`는 현재 로컬 Python에 GIS 의존성
`shapely`가 설치되어 있지 않아 수집할 수 없었다. CV 코드 실패는 아니다.

## 당시 다음 단계

1. 새 촬영 데이터는 `CV_Workspace/data`에 넣는다.
2. 입력·프레임 추출, 변화 게이트, 인식, 개인정보 모듈을 담당 채팅에서 구현한다.
3. 최종 연결은 `cv.pipeline`에서 수행한다.
4. 새 구조로 실제 데이터 검증까지 끝난 뒤에만 기존 폴더의 보관 또는 삭제를
   별도 승인받아 진행한다.
