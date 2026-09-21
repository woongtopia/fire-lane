# 유효 통행 폭 계산

이 모듈은 왜곡 보정과 호모그래피 적용이 끝난 **지면 좌표**만 사용한다. 도로
좌우 경계와 장애물 점유 영역을 횡단면에 투영해 도로 폭, 점유 폭, 가장 긴 연속
빈 구간과 구간 전체의 최소 유효 통행 폭을 계산한다.

현재 담당은 이가연이다. 이 문서는 기존 지면 좌표 기반 계산을 설명한다.
각 횡단면의 빈 구간 계산만으로 새 ROI 기획의 구간 간 연결 통로 검증이 완료됐다고
볼 수는 없다. 픽셀 비율 환산·연결성·차량별 정책의 구현 차이는 PLAN #95~97에 남긴다.

횡단면은 설정된 기본 간격과 도로·장애물 꼭짓점에만 만들지 않는다. 두 꼭짓점
사이에서 선형으로 변하는 장애물 경계의 순서가 바뀌거나, 여러 연속 빈 구간 중
최댓값을 이루는 후보가 서로 교차하는 내부 임계점도 계산한다. 따라서 0.5m 간격
사이의 비스듬한 장애물이 만드는 실제 병목을 고정 격자 때문에 놓치지 않는다.

GIS용 `VisionResult` 변환은 이 모듈의 범위가 아니다. 반환되는 `status`와
`can_pass`는 설정값을 시험하기 위한 측정 모듈 내부 상태이며 GIS 최종
`verdict`가 아니다.

## 장애물 입력 방식

동적 탐지 객체는 `geometry_source: "detected"`와 다음 값을 사용한다.

- `bbox_px`, `ground_contact_px`: 탐지 추적용 메타데이터
- `ground_contact_ground.left/right`: 폭 계산에 실제로 사용하는 지면 접지점
- `confidence`: 탐지 신뢰도

전봇대·펜스처럼 장기간 움직이지 않는 시설물은 객체탐지 없이 한 번 등록한 지면
점유 폴리곤을 사용할 수 있다.

```json
{
  "object_id": "static-pole-001",
  "object_type": "utility_pole",
  "category": "hard",
  "geometry_source": "registered_static",
  "ground_footprint_ground": [
    [0.0, 2.0], [0.35, 2.0], [0.35, 2.35], [0.0, 2.35]
  ]
}
```

등록 폴리곤에는 탐지 바운딩박스와 픽셀 접점이 필요 없다. 단, 카메라 자세나 H가
변했거나 현장 시설물이 이동했다면 기존 등록 좌표를 재사용하면 안 된다. 변화
게이트와 자세 검증에서 받은 품질을 `quality_status`(`ok`, `low`, `invalid`)와
`quality_reason_codes`로 전달한다. `low` 또는 `invalid`이면 폭은 진단용으로
계산하지만 통행 상태는 `undetermined`로 반환한다.

## 주요 출력

- `minimum_road_width_m`: 전체 횡단면 중 최소 도로 폭
- `maximum_occupied_width_m`: 전체 횡단면 중 최대 장애물 점유 폭
- `minimum_passable_width_m`: 모든 장애물을 반영한 최소 연속 통행 폭
- `minimum_passable_width_hard_m`: `hard` 장애물만 반영한 최소 연속 통행 폭
- `sections`: 횡단면별 도로·점유·잔여 폭과 영향 객체
- `quality_status`, `quality_reason_codes`: 입력 지면 기하의 품질 상태와 사유
- `timing`: 단조 시계로 측정한 전체 및 단계별 실제 실행 시간

실행 시간은 `src/cv/TIMING_CONTRACT.md`의 공통 계약에 따라 다음 형식으로 직렬화한다.

```json
{
  "timing": {
    "unit": "s",
    "clock": "monotonic",
    "total_s": 0.321,
    "stages": [
      {
        "name": "input_validation",
        "category": "processing",
        "status": "success",
        "duration_s": 0.041
      }
    ]
  }
}
```

단계명은 `input_validation`, `coordinate_projection`, `obstacle_projection`,
`cross_section_sampling`, `width_calculation`, `result_assembly`로 고정한다.
시간은 `time.perf_counter_ns()`로 측정해 초 단위 소수 셋째 자리까지 기록한다.
실패 단계는 `failed`, 사용자나 런타임 중단은 `aborted`, 실행되지 않은 후속
단계는 `skipped`와 `0.0초`로 남긴다. 입력 오류로 결과를 반환하지 못하면
`WidthJudgmentError.timing`에서 실패 시간 기록을 확인할 수 있다. 로그에는 입력
좌표나 이미지 대신 성공·실패 상태와 `timing` 전체 기록만 남긴다.

운영 기준 폭은 이 모듈에 기본값으로 넣지 않는다. `config.required_width`가
`null`이면 폭만 계산하고 `status: "undetermined"`를 반환한다.

## Streamlit 단독 측정 화면

`src/cv/apps/measurement_app.py`는 통합 파이프라인 없이 measurement 모듈의
입력과 산출물을 확인하는 개발용 화면이다. JSON을 직접 편집하거나 UTF-8 JSON
파일을 업로드한 뒤 `유효 통행 폭 측정`을 누른다.

화면에는 다음 산출물이 표시된다.

- 계산 좌표계 평면도: 좌우 경계, 0.5m 간격 측정 단면, 장애물 점유 구간,
  전체 장애물 기준 최소 폭 위치
- 단면별 원래 도로 폭, 고정 장애물 점유·통행 폭, 전체 장애물 점유·유효 폭
- `minimum_passable_width_m`, `minimum_passable_width_hard_m`, 최소 폭 위치
- 품질 상태와 품질 사유 코드
- 전체 실제 실행 시간과 단계별 상태·실행 시간 표
- 판정 필드를 제거한 계산 상세 JSON과 요약 측정 결과 JSON 다운로드

이 화면은 최종 통행 가능·불가를 표시하지 않는다. 입력 JSON의
`config.required_width`가 `null`이 아니면 계산을 거부한다. 계산은 화면에
복제하지 않고 `cv.measurement.judge_width()`를 호출하며, 평면도와 표는 코어가
반환한 `sections`를 표시한다.

## 확인 방법

저장소 루트에서 다음 명령을 실행한다.

```powershell
python -m pytest src/cv/tests/measurement -q -p no:cacheprovider
$env:PYTHONPATH = "src"
python -X utf8 -m cv.measurement.synthetic_cli
python -m streamlit run src/cv/apps/measurement_app.py
```

`src/cv/resources/measurement/example_input.json`은 탐지 차량과 등록형 고정
전봇대를 함께 넣은 테스트 입력이다. 실제 촬영 데이터가 아니다. 이 예제의
화면 산출물은 전체 장애물 기준 최소 유효 폭 `2.600m`, 고정 장애물 기준 최소
폭 `3.650m`, 최소 폭 위치 `5.000m`, 품질 상태 `ok`다.
