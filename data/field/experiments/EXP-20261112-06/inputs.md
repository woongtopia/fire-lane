# #455 로컬 삭제 검증 준비

> 2026-11-12 동기화: dev에 먼저 등록된 다른 실험과 ID가 겹쳐 로컬 `EXP-20261112-01`를 `EXP-20261112-06`로 옮겼다. 실행 날짜·기대값·결과는 유지한다. 원자료 JSON·로그·촬영 파일 및 보존본 안의 이전 ID·절대 경로는 당시 기록으로 보존하며, 이 폴더가 그 로컬 실험의 현재 위치다.

- 실험 ID: EXP-20261112-06
- 실행 전 등록일: 2026-11-12 (Asia/Seoul)
- 담당: Codex · 사용자 요청
- 종류: 진단 · 평가용 · KPI 없음
- 브랜치/기준: part/3d · 23de477e + 미커밋 #455 구현
- 목적: 서버 시나리오 목록의 확인 후 삭제·취소·거절·재시도가 실제 브라우저에서 동작하는지 재현한다.
- 입력: 기존 로컬 3D 장면과 합성 시나리오/PNG, Playwright/Chrome. FIRE_LANE_DATA는 미지정이며 기존 생성 자료를 사용한다.
- 기대값: 취소 DELETE 0건; 성공 대상 카드만 제거; 403/409 사유와 카드 보존; 같은 키 재시도; 응답 유실·여러 미확인 요청의 개별 재확인; 390px 넘침 없음; 실제 3D 메뉴 연결·장면 보존; 예상한 거절 외 JS 오류 0건.
- API/DB 검사 기대값: 기존 tests/test_api_scenarios_postgres.py를 새 firelane_api_test_* 전용 PostgreSQL에서 실행해 시나리오·가상 CCTV·사진·분석 삭제, 도로 복원, 같은 키 재전송, 진행 중 거절을 검사한다. DB가 준비되지 않으면 미실행으로 기록하며 합성 API 성공으로 대신하지 않는다.
- 환경 사전 확인: Docker 설치됨, 엔진 초기 조회 실패, 기존 .secrets 없음. Docker 시작 뒤 임시 컨테이너 준비 가능 여부를 확인한다. 기존 DB·원자료·공유 서버에는 쓰지 않는다.
- 한계: 실제 팀 서버·S3·AI·GIS 경로 전체 실행은 별도. 이번 검사는 폭/성능 KPI가 아니다.

## 실제 HTTP 연결 추가 검사 — 실행 전

- 앞선 분리 검사의 연결을 확인한다. 제품 설정·판정 기준 변경은 없다.
- 입력: 새 전용 PostgreSQL, Uvicorn 루프백 서버, 합성 시나리오·PNG·operator 계정, 임시 LocalObjectStore, 실제 보관함 JS 모듈과 Chrome.
- 기대값: 실제 HTTP 저장 뒤 DB·PNG 존재; 브라우저 취소는 DELETE 0건; 확인은 DELETE 200·목록 0개·DB 시나리오 0행·삭제 기록 1행·PNG 제거; 같은 키 재전송 응답 일치; 예상 밖 JS/HTTP 오류 0건.
- API 응답 모의 처리 없이 실행한다. 전체 3D 로그인·GIS·AI·S3 검증으로 확대해서 보고하지 않는다.

## 실행 환경과 중간 결과

- Node 22.22.3, Playwright 1.56.1, Chrome 157.0.8103.40, Python 3.12.10, PostgreSQL 18.6-bookworm. Python 패키지는 `uv.lock`의 api·db·dev 선택 의존성을 별도 임시 환경에 설치했다. 기존 `.venv`는 변경하지 않았다.
- 최초 DB 준비는 기존 `.venv`에 psycopg/API 의존성이 없어 `ModuleNotFoundError: No module named 'psycopg'`로 실행 전에 실패했다. 이 시점에는 DB를 만들지 않았다. 새 임시 Python 환경 준비 후 실제 검사를 실행했다.
- 브라우저 첫 시도 [browser/results.json](browser/results.json): 기능 8개 통과 뒤 선택 설정 `/scene3d/deployment.json`의 404를 예상 밖 오류로 분류해 실패했다. 제품 코드의 `readCaptureMode`는 이 정확한 404를 local-files로 처리한다. 도구에서 해당 응답만 근거와 함께 분리한 뒤 다시 검사했다. 제품 설정·판정·기대 동작은 바꾸지 않았다.
- 브라우저 재검사 [browser-02/results.json](browser-02/results.json): 9개 통과. 실제 3D 표시와 390px 보관함 캡처 확인. 페이지 JS 오류 0개. 주입한 403/409·응답 유실과 선택 설정 404는 예상 응답으로 따로 기록했다.
- 최종 브라우저 [browser-03/results.json](browser-03/results.json): **10개 통과**. 리뷰에서 즉시 읽은 자동 저장본이 350ms 지연 전의 옛 값일 가능성을 찾아 검증 도구를 보강했다. 실제 UI로 밤·눈·재생 정지를 설정하고 기존 파일 내보내기로 읽은 현재 장면의 전후 JSON과 강제 자동 저장 반영을 비교했다. 배치·카메라는 초기 빈 목록이므로 이 브라우저 실행만으로 비어 있지 않은 배치 보존을 증명하지 않는다. 이전 두 시도의 기록은 보존한다. 제품 코드는 바꾸지 않았다.
- API·DB [postgres-tests.txt](postgres-tests.txt): **79 passed in 52.19s**, 실패·건너뜀 0개. 기존 연관 데이터 삭제·도로 복원·거절·재전송 검사와 새 LocalObjectStore 실제 PNG 삭제/삭제 실패 후 재처리 2개 경우 포함. HTTP 호출은 이 검사에서는 FastAPI TestClient다. [postgres-results.json](postgres-results.json)의 임시 컨테이너 정리 성공 확인.
- 실제 HTTP 연결 [http-run-01/live-http/results.json](http-run-01/live-http/results.json): **1 passed in 6.53s**, 실패·건너뜀 0개. API 응답 모의 처리 없이 Chrome 보관함→Uvicorn→PostgreSQL→실제 임시 PNG 삭제를 연결했다. 취소 요청 0건, 확인 삭제 200, 같은 키 동일 응답, DB 시나리오 0행·삭제 기록 1행·파일 제거·정리 1회, 페이지·콘솔·HTTP·네트워크 오류 0개. Uvicorn·임시 컨테이너 종료 확인. 시나리오 문서의 카메라/객체 배열은 합성이며 이번 단건 E2E에는 별도 사진·분석·가상 CCTV 행을 등록하지 않았다. 그 연관 삭제는 위 PostgreSQL 회귀에서 검사한다.

## 같은 조건으로 다시 실행

저장소 루트의 PowerShell에서 실행한다. Docker Desktop 엔진을 먼저 켠다. 아래 스크립트는 기존 DB·`.secrets`를 사용하지 않고 이름이 고유한 전용 DB 컨테이너를 생성·검사·정리한다. DB 비밀번호는 매번 생성하며 결과에 남기지 않는다. 기존 결과가 있으면 새 출력 폴더를 지정해야 한다.

```powershell
$env:UV_PROJECT_ENVIRONMENT = Join-Path $env:TEMP 'firelane-455-verify-20261112'
uv sync --locked --extra api --extra db --extra dev
$verificationPython = Join-Path $env:UV_PROJECT_ENVIRONMENT 'Scripts/python.exe'
$verificationOutput = Join-Path $env:TEMP ("firelane-455-db-" + [guid]::NewGuid().ToString('N'))
& $verificationPython data/field/experiments/EXP-20261112-06/run_postgres_check.py --output-dir $verificationOutput
```

실제 Chrome→HTTP 검사는 같은 임시 Python 환경에서 아래를 실행한다. 모의 API를 사용한 전체 3D 화면 검사는 [scene3d README](../../../../scene3d/README.md)의 별도 실행법을 따른다.

```powershell
$scenarioCheck = Join-Path $env:TEMP 'firelane-scenario-browser-check'
npm install --prefix $scenarioCheck playwright@1.56.1
$env:FIRELANE_PLAYWRIGHT_MODULE = Join-Path $scenarioCheck 'node_modules/playwright'
$env:FIRELANE_CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
$verificationOutput = Join-Path $env:TEMP ("firelane-455-http-" + [guid]::NewGuid().ToString('N'))
& $verificationPython data/field/experiments/EXP-20261112-06/run_postgres_check.py --live-http --output-dir $verificationOutput
```

## Git 보관 범위 (2026-11-12)

Git에는 이 기록, 작은 결과·입력·지문, 재현 보조 코드와 일부 대표 이미지만 보관한다. 전체 사진·마스크·로그·당시 소스 사본은 같은 로컬 원자료 폴더에 남아 있으므로, 원격 저장소만으로 모든 과거 실행을 재현할 수 있다는 뜻은 아니다. 커밋 대상 텍스트는 저장소 규약에 맞게 UTF-8·LF·마지막 개행을 정리했으며 결과 값은 바꾸지 않았다.

커밋 준비 과정에서 Python 보조 코드의 정적 검사 위반을 정리했다. 실행 당시 원본은 `C:/Users/aica_/AppData/Local/Temp/firelane-push-audit-jb4n6qdw/original-before-commit-cleanup/`에 경로별로 바이트 그대로 보존했다. 실험 재실행·결과 수치 변경은 하지 않았으며 기존 해시는 당시 버전의 근거다.
