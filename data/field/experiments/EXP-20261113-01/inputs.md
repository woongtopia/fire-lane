# EXP-20261113-01 — #397 최신 코드의 21방향 두 회차 기준 측정

> Git 공유용 사본: 사전 기대값·실제 수치·실패 기록을 유지했다. 전체 PNG/manifest·DB RLE 원자료·실행 하네스는 로컬 및 Desktop 전체 묶음에 보관하며, 이 폴더만으로 전체 실험을 재실행할 수는 없다.
- 사전 등록: 2026-11-13, Codex (사용자 요청). 진단 · 튜닝용 · KPI 없음.
- 목적: 15초 및 전 방향 성공 미달의 현재 기준을 재측정하고 실패 원인 분석용 상세 근거를 확보한다.
- 코드: PR #469의 aa2e0330b2bb23d615fdbcc4598a2044f4380d69 고정 detached worktree. 최신 dev 병합을 포함한 코드이며 제품 파일은 실험 중 수정하지 않는다. 기존 작업 폴더·EXP07은 보존한다.
- 입력: 도착지 (126.92676, 35.14899), 직선 150m의 실제 GIS CCTV 7곳·21방향. 기존 GIS 선택 함수와 3D 확장자료 사용. road_segment_ids 생략은 원래 이슈의 21방향 비교를 위한 것으로 현재 GIS 경로 방향 필터 전체 검증이 아니다.
- 확장 JSON 두 파일은 기존 root 검증 입력을 바이트 그대로 복사한다. 원본 경로·SHA-256은 copied-inputs.json에 남긴다. 새 장면·도로·AI 정답을 생성하거나 변경하지 않는다.
- 처리: 실제 Chrome/WebGL → 원래 자동 촬영 worker → 루프백 Uvicorn → 새 격리 PostgreSQL·LocalObjectStore → 기존 실제 B2·서버 프레임 비교. API·AI·폭 합성 응답 없음.
- 모델: 기존 nvidia/segformer-b2-finetuned-cityscapes-1024-1024 고정 0c7deb3b8c00f93d13c5e2d69763810e2114df0d. cfg-segformer-b2-corridor-v1; vehicle-midsize-pumper-team-v1. 기존 API Python·AI Python·모델 재사용.
- 기대값: 두 회차 각 21방향 전체 성공. 매 회차 21장 새 PNG·사진·분석 작업·결과 ID 유지. 장면을 바꾸지 않은 2회차는 21방향 모두 same_frame/frame_unchanged 재사용 사유를 보존하고 이번 사진의 succeeded로 보고한다. 2회차 요청 직전부터 완료 관측까지 15초 이하. 실패·산출불가·재사용 미확인은 전부 보존하며 분모에서 빼지 않는다.
- 계측: 단조 시계의 요청 POST 직전→회차 완료 관측 시간과 UI export의 elapsed_ms/capture_ms/registration_ms/analysis_ms를 별도 기록한다. 겹치는 단계 시간을 더하지 않는다. 모델 추론 시간은 별도 모델 근거가 있을 때만 사용한다.
- 진단 보강: EXP07 하네스를 복사해 실행 ROOT만 고정 worktree로 설정하고 모든 DB analysis_result의 segmentation_preview와 measurement_evidence 전체를 저장한다. 제품 코드·판정 숫자·결과는 변경하지 않는다.
- 증거: 원본 PNG/manifest, API·DB 응답, 두 UI export, 화면 캡처, 콘솔·네트워크, 코드 지문, 최초 실패와 정리 기록.
- 격리/정리: 고유 이름·라벨의 임시 DB 컨테이너와 자신이 띄운 HTTP/모델 작업자만 종료한다. 기존 DB·서버·S3·EC2에는 쓰지 않는다. 비밀값은 기록하지 않는다.
- 한계: 로컬 CPU 기준 진단·튜닝 자료이며 독립 폭 정확도, 실제 CCTV, EC2 또는 GIS 경로 표시까지의 KPI가 아니다. 최신 dev 포함 코드의 기본 외관이므로 이전 EXP07 사용자 작업 외관과 결과를 동일 조건으로 취급하지 않는다.

## 결과

사전 등록 시점에는 미실행이었다. 아래에 실제 실행 결과를 이어 기록한다.


## 실행 결과 (2026-11-13)

- 환경 준비: 기존 지정 API venv에서 typing_extensions가 빠져 import에 실패했고 Docker Desktop은 꺼져 있었다. 기존 venv를 수정하지 않고 별도 firelane-397-api-20261113에 baseline uv.lock의 api/db/dev 패키지 67개를 offline·copy 방식으로 설치했다. Docker Desktop 엔진 시작 후 새 격리 DB만 사용했다. preflight.json에 기록했다.
- run-01: 실제 Chrome→HTTP→격리 PostgreSQL→B2 두 회차 실행. 하네스 **1 passed in 152.02s**는 증거 수집·정리 성공이며 수용 목표 전체 통과가 아니다.
- 1회차: 요청 직전→완료 관측 **80.440초**, 21방향 중 **17성공·4폭 산출 불가**.
- 2회차: 요청 직전→완료 관측 **34.801초**, 21방향 중 **17성공·4폭 산출 불가**. 15초 목표 미달.
- 현재 실패 방향: 지점63 북쪽, 지점54 동쪽, 지점58 북쪽·동쪽. 과거 EXP-20261112-07과는 63 북쪽·54 동쪽만 겹친다. 과거 사용자 외관과 현재 기본 외관이 달라 과거 결과를 같은 조건의 전후 비교로 취급하지 않는다.
- 새 사진42·작업42·DB 결과84(차량2종), 42항목 capture_ms/registration_ms 확보. 모든 DB 결과의 segmentation_preview/measurement_evidence 전체를 원값으로 저장했다.
- 화면 직접 확인: 03-round-2.png에서 등록21/21·분석17/21·실패4 확인. 브라우저 JS 예외와 실패한 네트워크 요청 없음. favicon.ico404 한 건은 선택 자산의 예상 상태다.
- 정리: HTTP 서버 종료, 모델 작업자1개 종료, 자신이 만든 PostgreSQL 컨테이너 정리 성공. 기존 제품 추적 파일 변경 없음.
- 근거: [상세 대조](run-01/live-http/comparison-summary.json), [브라우저](run-01/live-http/browser-results.json), DB 전체 근거 (Desktop 전체 원자료 보관), [회차1](run-01/live-http/round-1-export.json), [회차2](run-01/live-http/round-2-export.json), [정리](run-01/postgres-results.json).

- 원본 직접 확인: 지점58 북쪽의 실제 PNG(1920×1080)를 열어 그림자가 있는 도로와 양쪽 벽돌 벽이 촬영된 것을 확인했다. 사진과 AI 판정의 일치 여부는 상세 측정 근거로 별도 분석한다.
