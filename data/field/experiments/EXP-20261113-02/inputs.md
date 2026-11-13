# EXP-20261113-02 — #397 촬영 처리 겹침 및 상세 실패 사유 수정 전후 비교

> Git 공유용 사본: 사전 기대값·실제 수치·실패 기록을 유지했다. 전체 PNG/manifest·DB RLE 원자료·실행 하네스는 로컬 및 Desktop 전체 묶음에 보관하며, 이 폴더만으로 전체 실험을 재실행할 수는 없다.
- 사전 등록: 2026-11-13. Codex (사용자 요청). 진단 · 튜닝용 · KPI 없음.
- 목적: EXP-20261113-01의 기준 측정과 동일한 입력에서 승인된 처리 겹침 개선 및 상세 사유 전달 변경을 검증한다.
- 코드: temp/firelane-397-fix-20261113의 aa2e0330 기반 동결 변경본. 실제 수정 파일과 지문은 frozen-source.json에 기록. 실측 중 제품 파일 수정 금지.
- 입력·외관·카메라·해상도·모델: EXP01과 동일한 기본 장면, 직선 150m 도착지 (126.92676,35.14899), 7 CCTV·21방향, PNG1920×1080, 기존 B2 고정 리비전과 동일 차량·config. 기존 확장 JSON은 바이트 일치를 먼저 확인한다. 장면 장애물 추가·카메라 변경·이미지 후처리 없음.
- 실행: EXP01의 HTTP/PostgreSQL/Chrome/실제 B2 하네스를 복사 재사용. 전용 새 DB·사진 저장소로 두 회차를 실행하고 EXP01 실행 종료·정리 후 시작한다. 기준 측정과 수정 측정을 동시에 실행하지 않는다.
- 기대값: 두 회차 각각 21방향 전체 성공; 2회차 15초 이하; 매 회차 새 사진·작업·결과 ID, 현재 사진의 succeeded 및 서버 same_frame/frame_unchanged 사유 보존. 실패하면 실패로 남기고 원 서버 상세 reason_message가 UI export reason_message에 그대로 전달되는지 대조한다. 판정 숫자·폭·AI 실패를 임의 성공으로 바꾸지 않는다.
- 동일 입력 검증: 두 회차의 각 방향 PNG SHA-256과 EXP01의 대응 방향 PNG SHA-256을 전부 비교한다. 한 방향이라도 다르면 완전히 동일 사진의 성능 비교라고 하지 않는다.
- 동시 처리 한도: 원래 동시 최대 4개 한도를 유지한다. 관련 코드 회귀검사 결과는 실측과 구분하여 보고하며 실측으로 별도 관측한 것만 실측 근거라고 말한다.
- 시간: POST 직전→완료 응답 관측 단조 시계, UI elapsed_ms/capture_ms/registration_ms/analysis_ms 별도 기록. 단계별 시간을 더하지 않는다.
- 증거: PNG42·manifest·UI/API/DB 원자료·segmentation_preview/measurement_evidence 전체·스크린샷·소스 지문·실패 상세 사유 대조·최초 실패·정리 기록.
- 환경: 격리 API Python firelane-397-api-20261113(저장소 uv.lock api/db/dev), 기존 B2 Python·모델. 기존 공유 venv·DB·서버·EC2·S3 변경 없음.
- 한계: 로컬 CPU 진단·튜닝 자료이며 EC2/GIS KPI·독립 폭 정확도·실제 CCTV 검증이 아니다. 15초/21성공 미달은 그대로 유지한다.

## 결과

사전 등록 시점에는 미실행이었다. 기준 실험 정리 완료 후 실행했으며 결과를 아래에 기록한다.


## 실행 결과 (2026-11-13)

- run-01: 기준 실험의 HTTP·모델·DB 정리 완료 후 순차 실행했다. 하네스 **1 passed in 106.84s**는 증거 수집·정리와 API↔UI 사유 대조 통과를 뜻하며 15초/전체성공 목표 통과는 아니다.

| 항목 | 기준 EXP01 | 수정 EXP02 |
| --- | ---: | ---: |
| 1회차 요청→완료 | 80.440초 | 60.352초 |
| 2회차 요청→완료 | 34.801초 | 27.106초 |
| 각 회차 성공/폭 실패 | 17/4 | 17/4 |

- 2회차는 이번 측정에서 **7.695초(22.11%) 감소**했다. 15초 목표는 여전히 **12.106초 초과**한다. 한 번의 전후 비교이며 반복 분포·EC2 성능을 보장하지 않는다.
- 기준↔수정의 같은 방향·같은 회차 PNG는 **42/42개 SHA-256 일치**. 동일한 사진의 비교다. 두 회차 사이 장면 배치·환경·고장 조건 유지 확인.
- 요청 차량의 42개 분석 결과는 기준과 **상태·사유코드·raw/free 폭 모두 동일: True**. 실패4방향을 성공으로 바꾸지 않았다.
- 상세 실패 사유: 두 회차 실패8건의 서버 GET reason_message와 UI export reason_message **8/8 일치**. reason_code도 원값으로 보존. 원본 API 응답과 failure-reason-comparison.json에 남겼다.
- 각 회차21장 새 사진·작업, DB84결과(차량2종), 42항목 촬영/등록 시간과 전체 segmentation_preview/measurement_evidence 보존. 서버 재사용 publication_reason_code와 현재 사진·결과 ID 대조 통과.
- 동시4 한도는 제품 회귀검사 근거로 별도 확인한다. 이 실행은 실제 동시 진행수의 상한을 독립 계측하지 않았으므로 브라우저 실측으로 한도를 증명했다고 보고하지 않는다.
- 화면/오류: 브라우저 JS 오류·실패한 네트워크 요청 없음. favicon.ico404 한 건은 예상 선택 자산. 실측 중 동결 제품 소스 지문 동일.
- 정리: HTTP 서버 종료, 모델 작업자1 종료, 자신이 만든 PostgreSQL 컨테이너 정리 성공.
- 근거: [전체 전후 대조](run-01/live-http/comparison-summary.json), [상세 실패 사유 대조](run-01/live-http/failure-reason-comparison.json), [브라우저](run-01/live-http/browser-results.json), [회차1](run-01/live-http/round-1-export.json), [회차2](run-01/live-http/round-2-export.json), DB 전체 (Desktop 전체 원자료 보관), [정리](run-01/postgres-results.json).

- 화면 직접 확인: 03-round-2.png에서 실제 통합 화면의 등록21/21·분석17/21·실패4 표시를 확인했다.
