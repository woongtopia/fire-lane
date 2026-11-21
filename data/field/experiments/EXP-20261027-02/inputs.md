# #343 실제 API·GIS 진단 사전 기록

- 실행일: 2026-10-27. 담당: 가연(Codex 검증).
- 기준: dev f15f096. 별도 웹 8012(simulation)/8013(real), API 8002. 기존 DB와 객체 저장소 공유, 새 사진만 등록.
- 입력: Virtual_Environment_Image/GCTV4/GCTV4-3_0001.png 및 0002.png(2026-10-26 저장 3D 촬영), web/assets/demo/cctv/photo-4763.jpg 및 photo-4757.jpg(2026-09-23 현장 가림본).
- 설정 cfg-segformer-b0-corridor-v1, 차량 vehicle-midsize-pumper-team-v1. 모델 서버 실행.
- 기대: 정상/차량 가림 3D 및 현장 사진의 실제 폭과 색 반환, 0.3m 단회 차감. 실패 입력은 회색 및 구체적 사유 표시. 색 변경 후 경로 재계산·재표시.
- 관찰 전 예상: 기존 입력의 이전 관찰에 근거해 3D 정상 초록, 차량 노랑, 4763 빨강, 4757 분석 불가. 수치 정답은 없으며 정확도/KPI 측정이 아니다.
- 브라우저는 실제 API를 사용하고 테스트 더블은 별도 회귀 검사에만 사용한다. 실패와 미실행도 보존한다.
