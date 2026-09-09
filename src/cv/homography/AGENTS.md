# 세션3 — H 생성·적용·자세 검증

> 공통·Git 규칙은 저장소 루트 [AGENTS.md](../../../AGENTS.md)를 따른다.

## 담당

- 아루코 마커 인식, H 계산·저장·적용과 촬영 자세 확인을 담당한다.
- 반드시 호환되는 캘리브레이션 결과를 사용한다.
- H는 카메라 위치와 각도에 종속된 값으로 취급한다.
- 자세가 달라진 사진에 기존 H를 무조건 재사용하지 않는다.
- H 계산과 H 적용 기능을 구분한다.
- 장애물 탐지와 최종 폭 계산은 담당하지 않는다.
- 산출물에는 캘리브레이션 ID, 촬영 세션과 품질 정보를 기록한다.

## 담당 경로

- `src/cv/homography/`
- `src/cv/apps/homography_app.py`
- `src/cv/apps/homography_test_app.py`
- `src/cv/resources/homography/`
- `src/cv/tests/homography/`

★ 촬영 자세 검증은 `src/cv/homography/pose.py`에서 담당하고 관련 호모그래피
테스트로 확인한다.
