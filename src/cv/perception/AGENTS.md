# 세션6 — 도로·장애물 탐지

> 공통·Git 규칙은 저장소 루트 [AGENTS.md](../../../AGENTS.md)를 따른다.

## 담당

- 도로 영역 분할, 장애물 탐지와 폭 계산에 필요한 경계점 추출을 담당한다.
- 결과 좌표는 기본적으로 마스킹된 기준 원본 이미지의 픽셀 좌표로 출력한다.
- 도로 마스크, 좌우 경계, 장애물 종류·신뢰도·접지점 정보를 제공한다.
- 호모그래피와 실제 미터 폭 계산은 수행하지 않는다.
- 검출 결과가 불확실하면 신뢰도와 실패 사유를 함께 전달한다.
- 학습 데이터와 평가 데이터는 분리한다.

## 담당 경로

- `src/cv/perception/road_segmentation/`
- `src/cv/perception/obstacle_detection/`
- `src/cv/perception/boundary_extraction/`
- `src/cv/apps/perception_app.py`

★ 공용 설명·실행시간 검증은 `src/cv/perception/README.md`,
`src/cv/perception/test_timing.py`, `src/cv/perception/test_streamlit_app.py`에서
관리한다. 각 세부 기능의 구현·어댑터·테스트는 해당 하위 경로에서 관리한다.
도로 세그멘테이션 `road_mask`와 개인정보 마스킹 이미지를 구분한다.
