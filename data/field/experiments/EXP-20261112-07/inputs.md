# EXP-20261112-07 — #397 실제 로컬 촬영 두 회차

- 실행 전 등록: 2026-11-12. 담당: Codex, 사용자 요청 #397 해결 검증.
- 종류: 진단 · 평가용 · KPI 없음. 로컬 처리시간을 기록하되 EC2 성능 또는 GIS 경로 표시까지의 KPI로 보고하지 않는다.
- 입력: 실행 당시 part/3d와 기존 미커밋 3D 외관 설정을 그대로 사용한다. 원형 외관을 임의 복원하지 않는다. 소스 지문과 내보낸 실제 장면 JSON을 보존한다.
- 대상: 이슈의 도착지 (126.92676, 35.14899), 직선 150m 안 실제 GIS CCTV. 기존 GIS 선택 함수와 현재 3D 확장 자료의 방향을 대조해 예상 7곳·21방향을 먼저 확인한다. road_segment_ids는 생략하여 과거 21방향 기준을 검사한다. 현재 GIS 경로 방향 필터의 전체 동작 검사가 아니다.
- 처리: 실제 Chrome/WebGL → 기존 3D 자동 촬영 worker → 실제 루프백 HTTP API → 새 전용 PostgreSQL·임시 LocalObjectStore → 고정 SegFormer B2·기존 서버 사진 비교. API·AI 합성 응답을 사용하지 않는다.
- 모델: nvidia/segformer-b2-finetuned-cityscapes-1024-1024, 고정 리비전 0c7deb3b8c00f93d13c5e2d69763810e2114df0d. 기존 설치 AI Python과 모델을 사용한다. 설정 cfg-segformer-b2-corridor-v1, 차량 vehicle-midsize-pumper-team-v1.
- 기대값: 장면을 바꾸지 않은 두 회차에서 각각 21장 새 PNG와 새 사진·작업·결과 ID 생성. 첫 회차 21방향 처리, 둘째 회차의 서버 재사용(same_frame/frame_unchanged) 여부를 확인한다. 새 사진의 성공 보고는 succeeded를 유지하고 재사용 사유를 내보내기에 남긴다. 실패·미확인·재사용되지 않은 방향도 전부 기록한다.
- 시간: 요청 POST 직전부터 회차 완료 응답을 관찰한 순간까지 단조 시계로 측정한다. 기존 내보내기의 3D elapsed_ms·촬영/등록/분석 시간을 별도로 기록하며 겹치는 시간을 합산하지 않는다. 두 번째 회차 15초 이하를 기대하되 미달은 그대로 기록한다. 최초 모델 준비·실제 렌더 환경도 기록한다.
- 화면: 실제 메뉴로 장면 서버 저장·요청 대기를 시작한다. 각 회차 결과는 기존 내보내기 버튼으로 받는다. 페이지 오류와 예상 밖 네트워크 오류를 기록한다.
- 보존: 원본 PNG·업로드 manifest·분석 응답·회차 결과·스크린샷·소스 지문·실패 로그. 저장소 색인은 이 ID 행만 수정한다.
- 자원: 새 고유 이름의 PostgreSQL 컨테이너·임시 DB·루프백 포트만 사용하고 종료 시 자신이 만든 자원만 정리한다. 기존 서버·DB·EC2·S3에는 쓰지 않는다. 비밀번호·토큰·DSN은 결과에 넣지 않는다.
- 한계: 화면의 현재 외관은 사용자의 작업 중 설정이다. 독립 폭 정확도·현장 통행 가능·전체 GIS 경로·EC2 성능 검증이 아니다. 입력 부족이나 AI 실행 실패는 합성 결과로 대체하지 않는다.

## 실행 결과

- `run-01`: 브라우저 시작 전 검사 도구의 `PostgresIdempotencyExecutor` 필수 초기화 인수 누락으로 실패했다. 기존 PostgreSQL 테스트의 executor 구성으로 연결을 바로잡았다. 실패 로그와 컨테이너 정리 성공 기록을 보존했다.
- `run-02`: 실제 도로 1,290개·노드 1,144개·차량 2종 적재 뒤 `/api/v1/catalog`가 503이었다. 하네스에서 빠진 실제 `NavigationService`를 제품 `__main__.py`와 같은 구성으로 연결했다. 이전 실패와 Uvicorn·컨테이너 정리 기록을 보존했다. 두 번 모두 제품 판정·자료·모델 설정은 바꾸지 않았다.
- `run-03`: 실제 Chrome/WebGL → 원래 자동 촬영 worker → Uvicorn → 격리 PostgreSQL → 실제 로컬 B2를 두 회차 실행했다. 하네스는 **1 passed in 135.24s**로 실행·증거 대조·자원 정리를 완료했지만, 사전 기대값 전체가 통과한 것은 아니다.

| 관측 | 첫 회차 | 둘째 회차 |
| --- | ---: | ---: |
| 실제 CCTV / 촬영 방향 | 7 / 21 | 7 / 21 |
| 새 사진 / 새 분석 작업 | 21 / 21 | 21 / 21 |
| 분석 성공 / 폭 산출 불가 | 17 / 4 | 17 / 4 |
| 요청 직전 → 회차 종료 관찰 | 78.659초 | 33.057초 |
| 기존 UI export의 executor elapsed | 76.186초 | 31.365초 |
| 서버 `same_frame` / `frame_unchanged` | 0 / 0 | 14 / 2 |

- 판정: **15초 기대값과 전 방향 성공 기대값은 미달**이다. 둘째 회차에는 16방향의 서버 재사용이 실제로 관측됐고 사유가 기존 UI 결과 JSON에 남았다. CPU·WebGL을 사용하는 이 로컬 결과를 EC2 또는 최종 GIS 표시 KPI라고 해석하지 않는다.
- 같은 네 방향이 두 번 모두 `width_unavailable`이었다. 실제 응답은 사진 가장자리에서 잘리지 않은 도로 경계 부족, 연결 도로 픽셀 부족, 가까운 출발 통로 불명확을 사유로 들었다. 실패를 재사용 성공이나 0m 판정으로 바꾸지 않았다. 별도로 성공한 지점 51 북쪽 한 방향은 `superseded_input`이어서 재사용 16개와 구분했다.
- 21방향 각각의 첫·둘째 PNG SHA-256이 모두 동일했다. 42개 사진·42개 작업·요청 차량의 새 결과 42개가 생성됐다. DB는 차량 2종 결과를 만들어 전체 결과 행은 84개다. 실패한 capture item의 `analysis_result_id`는 API 계약대로 null이며, 실제 실패 결과는 GET 분석 작업 응답과 DB에 보존된다.
- 성공 34건은 이번 사진 ID와 각자의 새 결과 ID를 참조한다. 실패를 포함한 **42건 모두 UI export의 `publication_reason_code`가 실제 GET 응답·DB 요청 차량 결과와 일치**했다. PNG 42개 해시와 manifest 존재를 확인했다. 원본은 `run-03/live-http/objects/`에 보존했다.
- raw 브라우저 기대값 검사는 9통과·6미달이다. 여기에는 전체 성공을 전제로 한 ‘42개 item 결과 ID’와 ‘모든 item succeeded’ 조건도 포함된다. 따라서 서로 다른 제품 결함 6개로 세지 않는다. 성공 건의 현재 사진·결과 ID와 전체 42건 사유 대조는 `comparison-summary.json`에 별도로 기록했다. raw 결과는 덮어쓰지 않았다.
- 화면: 연결 화면과 둘째 회차의 ‘등록 21/21 · 분석 17/21 · 실패 4’를 직접 확인했다. 저장된 원본 PNG 1장도 직접 열어 1920×1080 도로·건물 렌더를 확인했다. 새 브라우저의 초기 객체·가상 CCTV 배치는 비어 있었고 낮·맑음이었다. 기존 사용자 외관 소스는 그대로 사용했다.
- 콘솔·네트워크: 페이지 JS 오류와 실패한 네트워크 요청 0개. 브라우저 기본 `/favicon.ico` 404 콘솔 메시지 1건은 선택 자산의 예상 상태로 구분했다. 소스 지문 변화 0개, 두 회차 전후 배치·카메라·환경·고장 설정 동일. Uvicorn 종료, 모델 작업자 1개 종료, 자기 PostgreSQL 컨테이너 정리 성공.
- 환경: Python 3.12.10, torch 2.5.1+cpu, CUDA 없음, torch/interop threads 12. 기존 `firelane-455-gis-verify-20261112` API·DB 검사 환경과 고정 로컬 B2 모델을 재사용했다. 모델 추론 시간·호출 횟수를 별도 계측하지 않았으며, 항목별 분석 대기 시간은 추론 시간과 같지 않다.

근거: [브라우저 관측](run-03/live-http/browser-results.json), [회차 1 export](run-03/live-http/round-1-export.json), [회차 2 export](run-03/live-http/round-2-export.json), [전체 42건 대조](run-03/live-http/comparison-summary.json), [DB·파일 결과](run-03/live-http/database-results.json), [서버 종료](run-03/live-http/results.json), [컨테이너 정리](run-03/postgres-results.json).

같은 조건 재실행은 기존 결과가 없는 새 출력 폴더를 사용한다. Docker 엔진과 명시한 실제 AI 환경이 필요하다. 이 실행기는 자신이 만든 이름·라벨의 격리 자원만 정리한다.

```powershell
& 'C:/Users/aica_/AppData/Local/Temp/firelane-455-gis-verify-20261112/Scripts/python.exe' data/field/experiments/EXP-20261112-07/run_postgres_check.py --live-http --output-dir data/field/experiments/EXP-20261112-07/run-next
```

## Git 보관 범위 (2026-11-12)

Git에는 이 기록, 작은 결과·입력·지문, 재현 보조 코드와 일부 대표 이미지만 보관한다. 전체 사진·마스크·로그·당시 소스 사본은 같은 로컬 원자료 폴더에 남아 있으므로, 원격 저장소만으로 모든 과거 실행을 재현할 수 있다는 뜻은 아니다. 커밋 대상 텍스트는 저장소 규약에 맞게 UTF-8·LF·마지막 개행을 정리했으며 결과 값은 바꾸지 않았다.

커밋 준비 과정에서 Python 보조 코드의 정적 검사 위반을 정리했다. 실행 당시 원본은 `C:/Users/aica_/AppData/Local/Temp/firelane-push-audit-jb4n6qdw/original-before-commit-cleanup/`에 경로별로 바이트 그대로 보존했다. 실험 재실행·결과 수치 변경은 하지 않았으며 기존 해시는 당시 버전의 근거다.
