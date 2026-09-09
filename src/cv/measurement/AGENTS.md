# 세션7 — 유효 통행 폭 계산

> 공통·Git 규칙은 저장소 루트 [AGENTS.md](../../../AGENTS.md)를 따른다.

## 담당

- 지면 좌표를 이용한 도로 폭, 장애물 점유 폭과 남은 통행 폭 계산을 담당한다.
- 탐지, 왜곡 보정과 H 계산을 중복 구현하지 않는다.
- 도로 경계와 장애물 접지점 또는 경계점을 입력으로 받는다.
- 결과는 폭, 단위, 통행 상태, 사유 코드와 품질 상태를 포함한다.
- 좌표가 부족하거나 품질이 낮으면 억지로 판정하지 않고 `판단 불가`로 처리한다.

## 담당 경로

- `src/cv/measurement/`
- `src/cv/apps/measurement_app.py`
- `src/cv/resources/measurement/`
- `src/cv/tests/measurement/`

★ 공용 `VisionResult` 변환은 세션99 소유의 `src/cv/pipeline/vision_adapter.py`에서
담당한다. 이 폴더에서 직접 구현하지 않는다.
