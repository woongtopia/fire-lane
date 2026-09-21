# CV 실행 시간 공통 계약

모든 CV 기능 산출물은 최상위 `timing` 필드로 실제 경과 시간을 제공한다.
시스템 시각 변경의 영향을 받지 않도록 `time.perf_counter_ns()`와 같은 단조
시계를 사용하며, 사용자 표시와 직렬화 단위는 초(`s`)다. 내부 측정 정밀도는
나노초를 유지한다.

```json
{
  "timing": {
    "unit": "s",
    "clock": "monotonic",
    "total_s": 1.234,
    "stages": [
      {
        "name": "road_segmentation",
        "category": "inference",
        "status": "success",
        "duration_s": 0.801
      }
    ]
  }
}
```

## 필드 규칙

- `total_s`: 해당 기능 호출 전체의 실제 경과 시간이다.
- `stages`: 측정할 수 있는 내부 단계 목록이다. 단계 합은 준비·정리 비용 때문에
  `total_s`와 정확히 같지 않아도 된다.
- 시간값은 0 이상의 유한한 `float`이며 JSON에서는 초 단위 소수 셋째 자리까지
  반올림한다.
- 상태는 `success`, `failed`, `aborted`, `skipped` 중 하나다.
- 건너뛴 단계는 `duration_s: 0.0`으로 기록할 수 있다.
- 범주는 `file_io`, `model_initialization`, `inference`, `processing`,
  `s3_transfer`, `other` 중 하나다.
- 모델 초기화와 추론, 파일 처리, S3 전송은 구분할 수 있으면 서로 다른 단계로
  기록한다.
- 기존 산출물 필드는 삭제하거나 이름을 바꾸지 않고 `timing`만 추가한다.
- `VisionResult`에는 Pydantic의 추가 필드 허용 범위로 `timing`을 붙인다.
  GIS 하드 계약 파일 `src/contracts/vision.py`는 변경하지 않는다.
