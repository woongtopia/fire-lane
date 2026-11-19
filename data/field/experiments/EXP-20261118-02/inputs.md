# EXP-20261118-02 — 실행 전 기대값

- 목적: #477 자동 촬영 진행 표시의 변경 전후 확인. 진단·튜닝용·KPI 없음.
- 기준: `3e418db4`; 실행 주소 `http://127.0.0.1:8477/scene3d/integrated/`.
- 실제 3D 앱의 onChange 콜백에 실제 capture-batch 모듈의 합성 실행 결과를 전달한다. 촬영·사진 등록·분석 응답만 합성으로 고정한다. 제품 코드 수정 없이 임시 HTTP 응답에 검증용 콜백 접근만 덧붙인다.
- 입력 A: 요청 road-a; 카메라 1은 road-a 1방향 성공; 카메라 2는 road-b만 보므로 no_requested_road.
- 입력 B: A에 road-a의 분석 실패 방향 1개를 추가한다.
- 입력 C: 요청 road-unseen; 카메라 1·2 모두 no_requested_road.
- 기대 A: completed, 등록 1/1, 분석 1/1, 실패 0, 건너뜀 1.
- 기대 B: partial_failed, 등록 2/2, 분석 1/2, 실패 1, 건너뜀 1.
- 기대 C: failed, 촬영 대상 없음, 등록 0/0, 분석 0/0, 실패 0, 건너뜀 2.
- 기준본의 알려진 결함은 A partial_failed·1/2·실패1; B 2/3·1/3·실패2; C 0/2·실패2다. 실패 결과도 보존한다.
- 실제 AI·공통 API·EC2·현장·KPI 검증이 아니다. 지도·CCTV 자료는 저장소 기존 자료를 사용한다.
- 실행 때의 임시 경로: `C:/Users/aica_/AppData/Local/Temp/firelane-477-ui-20261118/`. 화면 12장과 재현 하네스의 동일 바이트 복사본은 현재 원자료 폴더에 실험 ID 접두어로 보관했다.

## 대표 전후 화면

- [수정 전: 성공과 건너뜀을 부분 실패로 표시](EXP-20261118-02-before-success-skip-full.png)
- [수정 후: 완료와 건너뜀을 구분](EXP-20261118-02-after-success-skip-full.png)

## 재현 하네스와 실행 제한

[실행한 하네스](EXP-20261118-02-check-ui.cjs)는 당시 사용한 파일을 그대로 보관한 것으로, 이 폴더만 복사해 바로 실행할 수 있는 독립 패키지가 아니다. 제품 코드를 수정하거나 추가 브라우저 실행을 하지 않고 원자료만 복사했다.

- 작업 폴더는 코드 안의 `root` 값인 `C:/Users/aica_/AppData/Local/Temp/firelane-477-20261118`에 의존한다.
- Playwright는 `C:/Users/aica_/AppData/Local/Temp/firelane-validation-20261111/browser-tests/node_modules/playwright`, Chrome은 `C:/Program Files/Google/Chrome/Application/chrome.exe`에 의존한다.
- `before` 실행은 하네스 옆 `baseline/` 아래 `scene3d/vehicles/playground/main.js`, `scene3d/cctv/capture-batch.js`, `scene3d/integrated/automatic-capture.js`를 읽는다. 당시 파일은 기준 커밋 `3e418db4`의 해당 파일을 `git show`로 임시 폴더에 저장한 것이다. 원자료 폴더에는 기준 소스 복사본을 중복 포함하지 않았다.
- 재실행 전에는 해당 기준 소스를 위 구조로 준비하고, `root`·의존성 경로를 실행 PC에 맞게 지정한 뒤 작업 폴더의 `tools/serve.py --scene3d 8477`을 실행해야 한다. `before`·`after` 인수로 각각 실행하며 결과는 하네스 옆에 저장된다. Three.js CDN 접근도 필요하다.
- 합성 촬영·등록·분석 응답을 사용하는 UI 진단이다. 실제 AI·공통 API·EC2 검증이나 KPI 측정을 대신하지 않는다.

## 최초 로컬 수정·검증 결과

아래는 백업 커밋과 최신 dev 병합 전에 작성한 검증 기록이다. 실험 번호·문서 인용·파일 링크만 현재 위치에 맞췄다.

- 작업일: 2026-11-18
- 이슈: https://github.com/woongtopia/fire-lane/issues/477
- 기준 dev: `3e418db401699555f67fe6fc8f8b890500fbf267` (작업 마지막 원격 갱신에서도 동일)
- 작업 브랜치: `codex/issue-477-skip-outcome`
- 작업 공간: `C:/Users/aica_/AppData/Local/Temp/firelane-477-20261118`
- 기존 `C:/Users/aica_/fire-lane`의 part/3d 미커밋 작업은 수정하지 않았다.
- 이번 결과는 **로컬 수정·검증**이다. 커밋·push·PR·dev 병합·EC2 배포·GitHub 댓글 게시·체크리스트 수정은 하지 않았다.

### 무엇을 고쳤나

요청한 도로를 비추는 방향이 없어 건너뛴 CCTV까지 실패로 세고 있었다. 실제 촬영 대상이 모두 성공해도 일부 성공으로 보이는 문제였다.

다음 세 조건을 모두 만족하는 항목만 회차 집계에서 제외한다.

1. `analysis_status == failed`
2. `reason_code == no_requested_road`
3. `direction_id == null`

원본 items와 사유는 보존한다. 방향이 있는 실패, 다른 매핑 오류, 촬영·등록·분석 실패는 계속 실패로 센다. 새 DB 열이나 상태를 만들지 않았다. AI 인식·폭·차감·색·촬영 주기·도로 선택은 바꾸지 않았다.

| 입력 | API 상태 | 3D 화면 |
|---|---|---|
| 성공 1 + 건너뜀 1 | completed | 완료 · 등록 1/1 · 분석 1/1 · 실패 0 · 건너뜀 1 |
| 성공 1 + 실제 실패 1 + 건너뜀 1 | partial | 일부 실패 · 등록 2/2 · 분석 1/2 · 실패 1 · 건너뜀 1 |
| 건너뜀 2 | failed | 촬영 대상 없음 · 등록 0/0 · 분석 0/0 · 실패 0 · 건너뜀 2 |

재사용 성공도 성공으로 센다. 3D 내부 상태 partial_failed와 API 상태 partial의 이름 차이는 유지했다. 실패한 폭 산출을 정상으로 바꾸는 수정이 아니다.

### 대표 전후 화면

실제 3D 앱과 실제 배치 모듈에 합성 촬영·등록·분석 응답을 연결한 화면 검증이다. 실제 AI 추론이나 EC2 전체 연결 검증이 아니다.

**수정 전: 성공했지만 일부 실패로 표시**

![수정 전](EXP-20261118-02-before-success-skip-panel.png)

**수정 후: 실제 대상 1건 완료, 건너뜀 1건을 별도 표시**

![수정 후](EXP-20261118-02-after-success-skip-panel.png)

전체 화면 6장과 상태 패널 6장을 함께 보관했다. 나머지 사례와 원자료 목록은 [사전 입력·기대값](inputs.md), [브라우저 결과 JSON](EXP-20261118-02-results.json)을 참조한다.

### 검사 결과와 한계

| 검사 | 결과 |
|---|---|
| 실제 PostgreSQL 18.6 촬영 회차 검사 | 77건 통과, 건너뜀 0건 |
| 실제 PostgreSQL 전체 API 9파일 | 415건 중 414통과·연결 시간 초과 1건, 건너뜀 0건. 해당 1건은 새 임시 DB에서 단독 재실행해 1건 통과 |
| 관련 3D 5파일 | 132건 통과. 이후 실제 CCTV 계약에 맞게 테스트 입력만 보완하고 영향받는 9건을 다시 실행해 통과 |
| 실제 브라우저 화면 비교 | 성공+건너뜀, 성공+실패+건너뜀, 건너뜀만: 3사례 통과 |
| JS 모듈 그래프 | 107모듈, 미해결 import·순환 0 |
| 문서·가드·선언 검사 | 최종 확인 대상 204통과, 조건부 54건 건너뜀. 최초 실행 환경 오류는 GIS venv·worktree 모듈 경로를 맞춰 실패 항목만 재검사해 해결 |
| 문서 수치·인코딩·Python ruff·공백 | 통과 |

수정 전에는 새 회귀가 3D 5건, 서버 4건에서 기존 오류를 검출했다. 서버의 성공+건너뜀을 예전 partial로 보내면 422가 되며, 거절로 상태나 버전이 변하지 않는 것도 검사했다. pending 종료 거절·CCTV 누락·취소·만료·재사용 출처·실제 실패 보존을 포함한다. 성공 회차의 로컬 서버 로그 outcome=completed와 count=1도 확인했지만 이는 CloudWatch 검증이 아니다.

전체 DB 검사 최초 실패는 기존 `test_route_query_runs_on_db_and_keeps_snapshot_evidence`가 도로를 적재하려고 DB에 처음 연결하는 단계의 ConnectionTimeout이다. #477 코드 진입 전 발생했으며 단독 재실행은 4.88초에 통과했다. 실패 기록도 지우지 않았다. 전체 최초 실행 시간은 446.72초이며 제품의 촬영 처리시간이 아니다.

브라우저의 미처리 JS 예외는 0건이다. 변경 후 deployment.json의 404·관련 콘솔 리소스 오류 1건은 기존 코드가 로컬 파일 모드로 전환하는 조건이다. 기준본의 같은 요청 중단 1건과 최초 로컬 네트워크 격리 오류/접속 시간 초과 2건도 JSON에 남겼다. 사용한 임시 브라우저·서버·PostgreSQL 컨테이너는 정리했으며 공유 DB·EC2 자료는 사용하거나 바꾸지 않았다.

### 근거 파일 목록

- [브라우저 결과 요약](EXP-20261118-02-results.json): 세 사례의 전후 문구·원본 기록 유지·범위
- [DB 전체 최초 결과](EXP-20261118-02-api-full-tests.txt): 414통과와 연결 시간초과 1건
- [DB 단독 재실행 결과](EXP-20261118-02-api-retry-tests.txt): 해당 1건 통과
- [서버 수정 전 회귀](EXP-20261118-02-api-red-tests.txt): 수정 전 오류 재현
- 각 API 로그와 같은 이름의 XML은 테스트별 JUnit 원자료, results.json은 임시 DB·정리 결과다.
- before/after-results.json은 브라우저 상세 기록, sandbox-blocked/server-timeout JSON은 초기 실패 기록이다.
- before/after PNG 12장은 세 사례별 전체 화면·패널 이미지다. check-ui.cjs는 재현 하네스다.

서버 검사는 실제 PostgreSQL에 합성 사진·시험 분석기를 연결했다. 실제 AI 추론이나 EC2에 연결한 검사가 아니다.

### 재현 명령

작업 공간에서 실행한다. Python은 해당 venv의 의존성이 필요하며 별도 절대 경로를 자신의 환경에 맞춰 지정한다. DB 검사는 전용 PostgreSQL 시험용 DSN과 역할·마이그레이션 준비가 필요하다. 실제 운영 DB에 실행하지 않는다. 저장된 API JUnit·로그는 합성 DB의 실행 결과다.

```powershell
node --test --test-reporter=spec scene3d/cctv/capture-batch.test.mjs scene3d/cctv/capture-request-client.test.mjs scene3d/integrated/capture-request-worker.test.mjs scene3d/integrated/entry.test.mjs scene3d/integrated/automatic-capture.test.mjs
node tools/js_graph_check.mjs scene3d
python -m pytest tests/test_api_capture_requests.py -q
python -m pytest tests/test_doc_style.py tests/test_reproducibility.py tests/test_guards.py tests/test_declaration_sync.py -q
python tools/docnum_check.py
python tools/encoding_check.py
python -m ruff check src/firelane_api/capture_requests.py tests/test_api_capture_requests.py
git diff --check
```

API·문서 테스트의 Python 경로·독립 DB 조건과 브라우저 하네스의 경로 의존성을 확인해야 한다. 브라우저 재현은 inputs.md의 제한을 따른다. 이 명령 목록만으로 운영 배포·KPI를 검증할 수는 없다.

### 완료조건 대조

- [x] 1. 실제 PostgreSQL에서 성공+건너뜀 completed, 옛 partial 거절, 건너뜀만 failed 확인
- [x] 2. 3D worker·client·batch 세 경우 및 기존 관련 회귀 통과
- [x] 3. API 명세 §2.2·DECISIONS §446 갱신, 문서 검사 통과
- [ ] 4. dev 반영·EC2 배포 뒤 실제 3D 회차의 DB와 CloudWatch outcome 확인
- [ ] 5. 목표 통합 브랜치 dev 반영

이 표는 로컬 근거 대조이며 원격 이슈 체크박스를 변경하지 않았다. 서버와 3D를 함께 반영한 뒤 열려 있던 3D 탭을 새로고침해야 한다. 과거 DB 회차·로그는 소급 변경하지 않았다.

댓글은 [댓글 초안](#게시-전-댓글-초안)으로 준비했다. 사용자 검토 전에는 게시하지 않는다.

## 게시 전 댓글 초안

아래 초안은 최초 로컬 검증 결과에 근거하며 아직 게시하지 않았다.

촬영 대상이 아니라 건너뛴 CCTV를 실패로 세던 문제를 로컬에서 수정했습니다. 서버·3D 보고·응답 검증·화면 표시를 같은 규칙으로 맞췄습니다.

- 성공 + 건너뜀 → **완료**
- 성공 + 실제 실패 + 건너뜀 → **부분 성공**
- 건너뜀만 있음 → **실패 유지**, 화면에는 **촬영 대상 없음** 표시

건너뜀 기록과 실제 촬영·등록·분석 실패는 보존했습니다. 사진 AI의 도로 인식·폭 계산·판정 기준은 변경하지 않았습니다.

검증: 실제 PostgreSQL의 촬영 회차 검사 **77건 통과**, 관련 3D 검사 **132건 통과**, 브라우저 전후 비교 **3사례 통과**. 전체 DB 검사 415건 중 414건이 통과했고 연결 시간 초과 1건도 새 임시 DB에서 단독 재실행해 통과했습니다. 문서·수치·인코딩 검사도 통과했습니다.

완료조건 **1-3은 로컬에서 충족**했습니다. **4-5(dev 반영·EC2 배포 후 실제 회차의 DB/CloudWatch 확인)는 남아 있어 이슈는 열어둡니다.** 서버와 3D를 함께 반영한 뒤 기존 3D 탭은 새로고침해야 합니다.

첨부: 상세 검증 결과 MD와 대표 전후 화면 2장. 브라우저 검증의 촬영·등록·분석 응답은 합성이며 실제 AI·EC2 전체 실행 검증과 구분합니다.

## 2026-11-18 번호 정리와 dev 통합 준비

사용자 요청에 따라 기존 #477 작업을 먼저 커밋 `9497ad4bd6b1e3f6739689353124c9a5997715d6`으로 백업하고 작업 브랜치에 원격 push했다. 그 뒤 PR #487·#489가 반영된 `origin/dev`의 `4b4b126a10cf07da4f50bdb1ef60abdf9bf46ead`를 현재 작업 브랜치에 통합했다. 이는 작업 브랜치가 dev를 받아오는 통합이며 #477을 dev에 반영한 것이 아니다. PR 작성·dev 병합·EC2 배포·GitHub 댓글 게시·체크리스트 수정은 하지 않았다.

먼저 dev에 등록된 DECISIONS §443·§444·§445와 EXP-20261118-01의 팀 서버 촬영 연결 진단을 보존한다. #477 결정만 §446으로, 이 실험만 EXP-20261118-02로 옮겼다. index.csv의 기존 모든 행을 보존하고 #477 행의 식별자·원자료 경로만 바꿨다. 이번 번호 변경은 새 실험 실행이 아니며 최초 기대값·관찰값·검사 수·실패 기록·sourceCommit `3e418db4`·당시 임시 실행 경로를 바꾸지 않는다.

저장소의 실험 Markdown 허용 규칙(`tests/test_reproducibility.py::test_no_fifth_doc`)에 맞춰 기존 검증결과와 댓글 초안의 내용을 이 inputs.md의 후속 절·부록으로 합쳤다. 별도 Markdown 두 파일만 중복을 제거했으며, 원자료 27개와 Desktop 전달본·백업 커밋의 원본은 보존한다. 앞의 최초 검증 결과와 댓글 초안은 백업 전 작성 시점의 기록이다. 그곳의 ‘커밋·push를 하지 않았다’와 기준 dev 설명은 당시 상태를 뜻하며, 현재 통합 준비 상태는 이 절을 따른다. 최신 dev를 합친 뒤의 재검증은 아래 기록과 구분해 후속으로 남긴다.

### 로컬 충돌 해결 기록

- 충돌 있음. 병합 전 작업 head: `9497ad4bd6b1e3f6739689353124c9a5997715d6`, 받은 dev: `4b4b126a10cf07da4f50bdb1ef60abdf9bf46ead`, 공통 기준: `3e418db401699555f67fe6fc8f8b890500fbf267`.
- 원인: 두 작업이 같은 결정·실험 번호를 사용했고, PLAN의 같은 행과 촬영 worker를 각각 수정했다. 충돌 없는 양쪽 변경도 보존한다.

| 실제 충돌 파일 | 해결 방식과 선택 이유 |
|---|---|
| `data/field/experiments/EXP-20261118-01/inputs.md` | 먼저 dev에 등록된 팀 서버 진단 원문을 그대로 유지하고, 백업 head의 #477 입력·원자료를 EXP-20261118-02로 분리한다. 서로 다른 실험을 합치지 않는다. |
| `data/field/experiments/index.csv` | dev에 먼저 등록된 모든 행을 유지한 뒤 #477 행을 EXP-20261118-02로 추가한다. 기대값·관찰값·실패를 소급 수정하지 않는다. |
| `docs/DECISIONS.md` | dev의 §443·§444·§445를 유지하고 #477 결정과 인용을 §446으로 조정한다. |
| `docs/PLAN.md` | 먼저 반영된 서버 기준 KPI 10초·§445 설명을 유지하고 #477 진행 문장·§446 인용을 덧붙인다. |
| `scene3d/integrated/capture-request-worker.js` | dev의 미설정 기대값을 다루는 `captureExpectation`과 #477의 `captureAnalysisOutcome` import를 모두 유지했다. 정상 종료·중단 시 건너뜀 제외 집계와 최신 dev의 자동 촬영 연결을 함께 보존했다. |

- 해결 커밋: 이 기록을 포함한 `merge: 최신 dev 통합 및 #477 결정·실험 번호 정리` 커밋이다. 부모는 위 작업 head와 받은 dev이며, 실제 SHA는 해당 Git 이력에서 확인한다.
- 통합 후 JavaScript 회귀: 관련 11파일 270건 통과, 실패·건너뜀 0건. 모듈 그래프(`node tools/js_graph_check.mjs scene3d`)는 108모듈·229 import, 미해결 import·순환 0건이다. 실행 로그는 `C:/Users/aica_/AppData/Local/Temp/firelane-477-sync-20261118/js-regression.txt`와 `js-graph-scene3d.txt`에 보존했다. 이 결과는 앞의 최초 132건과 별도 실행이다.
- 통합 후 API 검사 판단: `src/firelane_api/capture_requests.py`와 `tests/test_api_capture_requests.py`가 백업 커밋과 같은 바이트이므로 실제 PostgreSQL 77건은 이번에 반복하지 않았다. 위의 최초 실행 결과를 보존하며 이번 통합의 새 실행으로 세지 않는다. 두 파일의 일반·strict Ruff 검사는 이번에도 통과했다.
- 통합 후 Python 검사: `test_doc_style.py`, `test_reproducibility.py`, `test_guards.py`, `test_declaration_sync.py`, `test_doc_fsck.py`, `test_docnum_check.py`, `test_docref.py`, `test_contract.py`, `test_ownership.py`를 함께 실행해 295건 통과·54건 조건부 건너뜀·실패 0건(48.77초)을 확인했다. 건너뜀은 통과로 세지 않았다. `test_guards.py` 실행 중 기존 문자열의 잘못된 escape에 대한 SyntaxWarning 1건이 있었다.
- 문서 수치·인코딩 검사 통과. `tools/doc_fsck.py`의 실제 저장소 점검은 기획서 DOCX 표지 수정일과 `web/README.md` 직접 호출 명령의 기존 불일치 2건을 보고했다. 해당 경로는 받은 dev와 같으며 #477 변경 범위에서 수정하지 않았다. 위 pytest 통과는 이 실제 저장소 점검 2건의 해결을 뜻하지 않는다.
- PR·충돌 이슈·발생 ID: 사용자 요청에 따라 PR을 만들지 않은 단계로 원격 미등록이다. 실제 PR 준비 시 MASTER §12-4·§12-7에 따라 이 기록과 해결 커밋·검사 결과를 연결한다.

### 같은 날 후속 요청: 문서 불일치 수정과 PR 준비

사용자가 위 대기 단계 이후 문서 불일치 두 곳의 수정과 PR 작성을 요청했다. `docs/proposal.docx` 표지를 `기획 기준 2026.10.08. | 표지 최종 수정 2026.11.18.`로 정정해 내용 기준일과 파일 수정일을 구분했다. 표지 텍스트 한 곳 외 XML·서식은 동일하고 본문 64문단·표 2개를 보존했다. 번들 LibreOffice 부재로 렌더가 실패했으므로 페이지 시각 검사는 미실행이며 구조 검사 통과와 구분한다. 현재 기획 정본은 기존대로 outputs의 Markdown 9개와 PRD·PLAN이다.

`web/README.md`의 직접 모듈 호출을 정식 `uv run fire-lane --only publish`로 바꿨다. 실제 CLI에 아파트 한정 전달 옵션이 없으므로 다른 publish 웹 자료도 갱신한다는 범위와 입력·계보 확인 조건을 함께 적었다. 명령의 파서·문서 링크만 확인했으며 발행이나 GIS 산출물 생성은 실행하지 않았다.

문서 관련 `test_doc_fsck.py`·`test_doc_style.py`·`test_docref.py` 29건, 문서 수치·인코딩 검사를 통과했다. 표지 날짜와 Git 마지막 수정일의 최종 대조는 이 문서 수정 커밋을 만든 뒤 수행하며 결과는 PR에 남긴다. 앞 절의 PR 미작성·문서 두 곳 미수정은 당시 대기 단계의 기록이다. PR 작성 이후에도 dev 병합·EC2 배포·실제 회차 검증은 별도로 남는다.

## 2026-11-19 GIS 응답 검사 리뷰 수정

[PR #492 리뷰](https://github.com/woongtopia/fire-lane/pull/492#pullrequestreview-5969108203)가 `completed`의 모든 항목에 성공을 요구하는 GIS 검사를 지적했다. 수정 전 head `78545deadd558109d6876eddd59b38e3759a319c`에 회귀 검사를 먼저 추가하자 53건 중 51건 통과·2건 실패했다. 실패한 두 건은 성공/재사용과 건너뜀이 섞인 completed를 GIS가 error로 거절하는 사례다. [수정 전 로그](20261119-gis-review-red.txt)를 보존한다.

GIS의 패널 집계와 응답 검사에 같은 건너뜀 세 조건을 사용했다. completed는 모든 요청 CCTV 기록이 있고, 건너뜀을 뺀 대상이 한 건 이상이며 모두 성공·재사용일 때만 받는다. 원본 항목·재사용 사진 출처를 결과 콜백에 전달하고 다음 촬영 회차를 접수하는 것을 확인했다. 전부 건너뜀·다른 매핑 실패·방향이 있는 no_requested_road·분석 대기·CCTV 기록 누락의 잘못된 완료는 거절한다. 과거 성공·건너뜀을 partial로 저장한 회차의 읽기 호환은 유지했다.

- 수정 후 JS: 기존 11파일과 `web_destination_capture`·`web_capture_results`·`web_capture_example`을 합친 14파일에서 **351건 통과·실패 0·건너뜀 0**, 8.758초. [전체 로그](20261119-gis-review-green.txt).
- 문서·계약: `test_doc_fsck.py`·`test_doc_style.py`·`test_docref.py`·`test_reproducibility.py`·`test_contract.py` **171건 통과·조건부 건너뜀 54·실패 0**, 11.43초. [검사 로그](20261119-doc-contract.txt).
- 모듈 그래프: web/js 96모듈·239 import, scene3d 108모듈·229 import. 양쪽 모두 순환·미해결 0.
- `doc_fsck.py` 9개 항목 일치, 문서 숫자·인코딩 검사 통과. 기존 가상환경의 pytest·pygments 파일 누락으로 처음 문서 검사가 시작되지 않아 잠금 파일의 동일 버전으로 환경을 복구한 뒤 위 검사를 실행했다. 의존성 선언·잠금 파일은 바꾸지 않았다.
- 위 로그 전달본은 저장소의 UTF-8·LF 규칙에 맞춰 개행만 정규화했다. 원래 실행 로그는 `C:/Users/aica_/AppData/Local/Temp/firelane-492-review-20261119/`에 보존했다.

합성 API 응답과 가상 타이머를 사용하는 기존 단위 회귀이며 새 사진·AI·KPI 실험이 아니다. 서버·3D 구현을 이번에 바꾸지 않아 기존 PostgreSQL 근거는 그대로 보존했고 재실행으로 세지 않는다. 실제 브라우저 화면·EC2 회차·배포는 이번에 실행하지 않았다. 앞 절의 GIS 미수정 설명은 11/18 당시 판단이며, 이번 수정으로 GIS 응답 검사까지 서버 규칙에 맞췄다. README·MASTER와 DECISIONS §446의 11/19 정정 기록도 함께 갱신했다.
