# 도로·장애물 탐지 단독 화면

마스킹된 기준 원본 사진에서 도로 영역, 좌우 도로 경계, 장애물 bbox와
접지점을 확인하는 채팅6 전용 Streamlit 화면이다. 호모그래피 적용과 미터
단위 폭 계산은 수행하지 않는다.

## 모델과 입력 위치

모델과 입력 사진은 Git 저장소에 넣지 않는다. 기본 로컬 작업공간은 프로젝트
루트의 `CV_Workspace`이며 `FIRELANE_CV_WORKSPACE` 환경 변수로 바꿀 수 있다.

```text
CV_Workspace/
└─ models/
   └─ perception/
      ├─ road_segmentation/   # 도로 인스턴스/영역 세그멘테이션 모델
      └─ obstacle_detection/  # 장애물 탐지 또는 인스턴스 세그멘테이션 모델
```

지원 모델 확장자는 `.pt`, `.onnx`, `.engine`, `.torchscript`이다. 모델 파일이
없으면 화면은 필요한 경로를 표시하고 실행 버튼을 비활성화한다. 합성 마스크나
가짜 장애물을 만들어 결과처럼 보여주지 않는다. `.pt` 모델은 역직렬화 과정에서
코드를 실행할 수 있으므로 출처를 신뢰할 수 있는 파일만 사용한다.

입력 사진은 얼굴과 번호판 마스킹이 끝난 기준 원본이어야 한다. 화면은 업로드한
이미지와 결과를 메모리에서만 다루며 자동 저장하지 않는다.

## 실행

프로젝트의 `fire-lane` 디렉터리에서 다음 명령을 실행한다.

```powershell
uv sync --extra vision
uv run streamlit run src/cv/apps/perception_app.py
```

## 화면 산출물

- 마스킹된 기준 원본
- 도로 분할 결과인 `road_mask`
- 좌우 경계선, 장애물 bbox, 좌우 접지점 오버레이
- 도로 분할·경계 추출·장애물 탐지의 상태, 사유 코드, confidence
- confidence 기준에 따른 장애물 후보 포함·제외 내역
- 단계별 원시 결과 JSON과 전체 결과 JSON 다운로드

## 실행 시간

도로 분할, 장애물 탐지, 경계 추출 결과에는 공용 `timing` 필드가 포함된다.
`cv.timing`의 `TimingReport`와 `StageTiming`을 사용하며 단조 시계로 측정한다.
기본 단위는 밀리초이고 JSON 값은 소수 셋째 자리까지 표시한다.

```json
{
  "timing": {
    "unit": "ms",
    "clock": "monotonic",
    "total_ms": 12.345,
    "stages": [
      {
        "name": "road_model_inference",
        "category": "inference",
        "status": "success",
        "duration_ms": 10.123
      }
    ]
  }
}
```

단독 화면은 모델 초기화, 이미지 디코딩, 추론과 후처리 시간을 구분해 표로
표시한다. 실패하면 실패 시점까지의 시간과 `failed` 또는 `aborted` 상태를
보존한다. 입력 또는 모델이 없어 실행하지 못한 단계는 `skipped`, `0.0ms`로
표시한다. 이미지 내용이나 파일 경로는 실행 시간 로그에 기록하지 않는다.

모든 좌표는 `coordinate_space=masked_reference_image_px`이며 원점은 이미지
왼쪽 위, x는 오른쪽, y는 아래 방향이다. `road_mask`는 JSON에서 큰 2차원
배열 대신 `row_major_rle_starting_with_zero` 방식의 행 우선 RLE로 저장한다.
`counts`의 첫 값은 0 값의 연속 길이이고 이후 1과 0의 길이가 번갈아 나온다.

오버레이 색상은 도로 영역 초록, 왼쪽 경계 청록, 오른쪽 경계 노랑이다.
장애물은 `vehicle` 빨강, `hard` 보라, `soft` 주황, `other` 흰색으로 표시한다.
인스턴스 마스크가 있으면 하단 윤곽으로 접지점을 구하고, 없으면 bbox 하단
좌우점을 사용한다. 이 차이는 `contact_source`에서 확인한다.
