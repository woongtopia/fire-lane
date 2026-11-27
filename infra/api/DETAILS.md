# 공통 API·DB·배포 상세 기록 (개발자용)

요약과 실행 방법은 [README](README.md)에 있다. 이 문서는 기능별 상세 동작과 운영·배포 이력을 모은 개발자용 기록이다.

2026-11-03 사용자 요청으로 기본 분할 모델을 SegFormer B2로 전환한다. 입력 512×512·CPU·GIS 기준 폭·DaCUP·0.3m 단회 차감은 유지한다. 새 설정은 `cfg-segformer-b2-corridor-v1`과 `cfg-segformer-b2-dacup-corridor-v1`이며 DB migration `c361d57d1805`와 B2 가중치를 먼저 준비해야 한다. 과거 B0 설정·분석 이력은 보존하며 새 작업 접수·catalog는 B2 설정만 사용한다. 같은 설정 ID로 제한된 비교·재사용은 B0 결과를 B2 결과로 승계하지 않는다. 이전 B0 대기/임대 만료 작업은 B2로 실행하지 않고 실패 처리한다. 코드 전환과 서버 배포·정확도 검증은 별개다.

공통 API, PostgreSQL, 사진 저장소, AI 실행 환경과 웹 연결의 준비·실행·확인 절차다.
별도 표시가 없으면 **저장소 루트**에서 명령을 실행한다. 먼저 [개발 환경 설치](../../docs/MASTER.md#14-1-받자마자-한-번)를 마친다.
GIS 화면만 확인하려면 [빠른 시작](../../README.md#빠른-시작)을 따른다.

현재 발표 범위는 [PRD §2.2](../../docs/PRD.md#22-단계별-범위)에 따른 공통 API·DB·AI·GIS/3D 연결이다. dev에 푸시하면 팀 EC2(Docker Compose)에, main 버전 태그는 운영 ECS(https://firelane.co.kr)에 배포한다([운영 ECS 버전 태그 배포](#운영-ecs-버전-태그-배포)). EC2 팀 서버는 사진을 비공개 S3에 EC2 역할 권한으로 저장한다(DECISIONS §413, [팀 화면 Compose 조합](#ec2-팀-전용-gis3d-화면)).
로컬 연결은 아래 폴더 저장·시연 순서에서 시작한다. S3의 마스킹 정식 검증·보관기간 파기·백업 복구 검증은 발표 뒤 범위이며,
이 문서의 선택형 S3·백업·고정 EC2 시험 절은 필요한 준비와 기존 시험 절차를 보존한다.
날짜·고정 이미지·시험값이 적힌 결과는 해당 시험 당시 범위다. 실제 서버의 최신 배포·기능 연결 완료를 뜻하지 않는다.
현재 구현 근거는 [MASTER §18-9](../../docs/MASTER.md#18-9-db-확장)·[§19](../../docs/MASTER.md#19-영상판정-인터페이스),
연결 주소·ID·토큰 위치는 [CONNECT](../../docs/CONNECT.md)를 함께 확인한다.

| 할 일 | 읽을 절 |
|---|---|
| API를 처음 준비하고 오류 확인 | [공통 API 로컬 실행과 확인](#공통-api-로컬-실행과-확인) · [실행 전 점검](#실행-전-점검) |
| 기능을 공통 API에 연결 | [기능 담당자의 연결 순서](#기능-담당자의-공통-api-연결-순서) · [Catalog·경로 API의 DB 연결](#catalog경로-api의-db-연결) |
| 서버 폴더에 사진을 저장하며 로컬 시연 | [폴더 저장](#로컬-시연용-사진-저장폴더) · [DB → API → 웹 → 분석 작업자](#로컬-시연-순서db--api--웹--분석-작업자) |
| Docker·AI 환경 준비 | [API Docker](#공통-api를-로컬-docker에서-실행) · [선택형 AI Docker](#선택형-ai-docker-실행환경-준비) |
| DB 변경 전 백업·격리 복원 확인 | [DB 백업과 격리 복원 확인](#db-백업과-격리-복원-확인) |
| 선택형 S3 연결 | [로컬 API](#로컬-api의-s3-연결-준비) · [Docker API](#docker-api에-s3-설정-추가) · [S3·모델 동시 준비 검사](#로컬-api에서-s3와-모델-준비-검사를-함께-실행) |
| 고정 버전으로 EC2 준비 상태 시험 | [코드·이미지 버전](#ec2-시험용-코드이미지-버전) · [설정·DB 초기화](#ec2-시험-설정과-db-초기화-순서) · [S3 역할 연결](#ec2-api의-s3-역할-연결) |
| 웹에서 API 연결 확인 | [웹 주소에서 공통 API 연결 확인](#웹-주소에서-공통-api-연결-확인) |

## 공통 API 로컬 실행과 확인

공통 API는 기능 담당자가 같은 인증·오류·저장 규칙을 재사용하는 기반이다. 현재 제공하는 실제 주소는 `GET /api/v1/health`, 차량별 도로 상태 조회 `GET /api/v1/roads/status?vehicle_profile_id=...`, catalog·관제 세션·경로 라우터와 사진 등록·조회·수정 `POST/GET/PUT /api/v1/photos`(현장 사진은 real, 3D 가상 장면 사진은 simulation 데이터셋), 분석 접수 `POST /api/v1/analysis-jobs`, 작업 조회 `GET /api/v1/analysis-jobs/{job_id}`이며, 촬영 회차·시나리오·신고 판단·관제자 판단·분석 그림 조회도 제공한다. 전체 목록은 [API 명세](../../outputs/09_API명세서.md)를 따른다. 사진 분석에는 최신 DB 마이그레이션·사진 저장 설정과 `api-ai` 이미지의 SegFormer 모델 연결이 필요하다. 경로 기능은 실제 DB·파일 저장소 어댑터를 사용하며 `--storage-config`가 없으면 근거 스냅샷을 보존할 수 없어 503이다. 3D 촬영과 로컬 사진 AI 데모용 `tools/serve.py`는 공통 API와 별도로 실행한다.

먼저 [개발 환경 설치](../../docs/MASTER.md#14-1-받자마자-한-번)를 마치고 [MASTER §18-9](../../docs/MASTER.md#18-9-db-확장)의 기존 DB·계정·마이그레이션을 준비한다. 운영자가 제공한 토큰 설정을 Git에서 제외되는 `.secrets/api_tokens.json`에 UTF-8로 둔다. 최상위 구조는 `{"tokens": [...]}`이고 목록의 각 항목은 다음 값을 가진다.

| 필드 | 내용 |
| --- | --- |
| `token_id`, `actor_id` | 토큰을 관리할 식별자와 사용자·작업자 식별자 |
| `token_sha256` | 토큰 원문의 SHA-256 지문, 소문자 16진수 64자리. 원문은 파일에 저장하지 않는다. |
| `role` | `viewer`, `operator`, `reviewer`, `worker` 중 하나 |
| `datasets` | 접근할 데이터셋 목록. `real`, `simulation` 중 허용된 값 |
| `expires_at` | 운영자가 명시한 UTC ISO 8601 만료시각. `Z` 또는 `+00:00` 필수 |
| `revoked`, `disabled` | 선택 boolean. 회수·사용 중지 여부이며 생략하면 `false` |

토큰 발급 방식과 만료기간의 운영값은 정하지 않았다(#243은 범위를 다시 정하며 종료, 발표 뒤 별도). 프로그램은 만료일을 임의로 정하지 않으며, 토큰 파일을 요청마다 다시 읽어 회수·권한 변경을 적용한다. 읽기 실패 시 이전 설정으로 계속 허용하지 않고 503을 반환한다. 토큰 원문은 저장소·프런트엔드 번들·로그에 넣지 않는다.

시험 토큰은 `tools/api_tokens.py`로 발급·확인·폐기한다. 위 파일 형식과 공통 인증의 검증기를 그대로 쓰며, 만료시각(`--expires-at` UTC 또는 `--valid-minutes`)을 지정하지 않으면 발급하지 않는다. 원문은 화면에 출력하지 않고 `--secret-out`의 새 파일에만 줄바꿈 없이 쓴다. 저장소 안에서는 Git 제외 `.secrets/` 아래만 허용한다. 아래 ID·사용자·시각은 예시다.

```powershell
New-Item -ItemType Directory -Force .secrets/clients | Out-Null
uv run --no-sync python tools/api_tokens.py issue --token-file .secrets/api_tokens.json `
  --token-id gis-viewer-20261022 --actor-id jihye --role viewer --dataset simulation `
  --expires-at 2026-10-22T09:00:00Z --secret-out .secrets/clients/gis-viewer-20261022.token
uv run --no-sync python tools/api_tokens.py list --token-file .secrets/api_tokens.json
$token = (Get-Content -LiteralPath .secrets/clients/gis-viewer-20261022.token -Raw).Trim()
# 사용 후 폐기한다. 지문이 같은 원문 파일만 함께 지운다.
uv run --no-sync python tools/api_tokens.py revoke --token-file .secrets/api_tokens.json `
  --token-id gis-viewer-20261022 --secret-file .secrets/clients/gis-viewer-20261022.token
```

토큰 파일이 아직 없으면 첫 발급에 `--create`를 붙인다. 역할은 `viewer`·`operator`·`reviewer`·`worker`, 데이터셋은 `--dataset`을 반복해 `real`·`simulation` 중에서 고른다. 폐기는 항목을 지우지 않고 `revoked`로 남겨 같은 원문을 다시 쓰지 못하게 한다. 토큰 파일은 임시 파일에 검증한 뒤 교체하고 동시 변경을 잠금 파일로 막는다. PC에서 직접 실행한 API는 다음 요청부터 반영하지만 Docker API는 아래 재생성 명령으로 새 파일을 연결한다. `list`는 지문·원문 없이 상태(active·expired·revoked·disabled)만 보여 준다.

```powershell
uv run --no-sync python -m firelane_api --token-file .secrets/api_tokens.json --idempotency-wait-ms 1000
```

`--idempotency-wait-ms`는 요청 기록을 확보하는 DB 문장의 대기 상한이며 반드시 지정한다. 위 1000ms는 로컬 시험 예시이고 운영 기본값이 아니다. 운영 시간값과 재시도 간격은 정하지 않았다(#243 종료, 발표 뒤 별도). 같은 키의 요청이 상한을 넘겨 기다리면 후행 요청을 롤백하고 503을 반환한다. 먼저 실행 중인 요청은 보존하며 같은 키로 다시 시도한다. 이 제한은 기록 확보 뒤 업무 처리에는 남기지 않고, DB에 이미 더 짧은 제한이 있으면 그 제한을 유지한다.

기본 주소는 `http://127.0.0.1:8001`이고 `--port`로 포트를 바꿀 수 있다. 이 명령은 같은 PC에서 확인하는 용도다. 토큰이나 대기 제한 설정이 없거나 잘못되면 서버 시작을 거부한다. 요청에는 `Authorization: Bearer <토큰 원문>`과 `X-Dataset-Id: real` 또는 `simulation`이 필요하다. 토큰이 없거나 만료되면 401, 역할·데이터셋 권한이 부족하면 403이다. 오류의 `request_id`는 응답 헤더 `X-Request-Id`와 같아 실패한 요청을 찾는 번호표가 된다.

시작이 거부되면 `API 설정을 확인해 주세요(<단계>)` 뒤에 해결 방법이 나온다. 단계는 `token_file`(토큰 파일), `storage_config`(S3·로컬 폴더 저장 설정, AWS 로그인), `model_settings`(선택형 AI 경로), `app`(기능 라우터 규칙 위반)이다. 경로·비밀번호·토큰·예외 원문은 출력하지 않는다. API 계정 비밀번호 파일은 DB에 연결할 때 읽으므로 없거나 틀려도 API는 시작하고, health의 `db=unavailable`과 `dependency_check` 로그로 드러난다. 미리 확인하려면 아래 실행 전 점검을 쓴다. 같은 포트에 이미 응답하는 서버가 있으면 새 API를 시작하지 않고 그 서버가 FireLane API인지와 확인 명령을 알려 준다. 기존 프로그램은 종료하지 않는다. Windows에서 두 서버가 같은 포트를 함께 잡아 요청이 옛 서버로 가던 문제(#217 R11)를 막으려고 Windows에서는 배타적으로 바인딩한다.

기본 실행의 `health`는 API와 DB를 실제로 확인한다. S3 설정을 주면 버킷 접근을, [선택형 AI 실행환경](#선택형-ai-docker-실행환경-준비)을 연결하면 실제 모델 실행도 검사한다. 연결하지 않은 구성은 `unknown`으로 표시하며 분석 작업자는 아직 연결하지 않아 전체 HTTP 503을 유지한다. 서버 실행 성공이나 health 응답 속도가 전체 기능 완료·10초 KPI 달성을 뜻하지 않는다.

오류를 찾을 때는 응답의 `X-Request-Id`와 같은 `request_id`가 있는 서버 로그부터 확인한다. CLI에서는 실행한 터미널에, Docker에서는 `docker compose --profile api logs --tail 100 api`에 한 줄의 `key=value` 사건이 나온다. HTTP 요청 로그는 요청당 한 줄이며, 관련 검사·정리 사건이 같은 번호로 이어진다.

| 사건(`event`) | 읽을 내용 |
| --- | --- |
| `capture_photo_timing` | #462 D1. 회차 종료·취소 저장 뒤 촬영 대상마다 한 줄. `capture_request_id`·`camera_id`·`direction_id`·`client_run_id`·`photo_id`로 연결하며 `analysis_status`·실패 사유와 `capture_ms`·`registration_ms`·`analysis_ms`를 기록한다. 미측정 값과 등록 전 사진 ID는 생략한다. 값은 브라우저의 단계 경과 ms이며 대기·재시도를 포함한다. 취소 때는 마지막 진행값이므로 단계 완료로 보지 않는다. 공식 KPI와 합산하지 않는다. 같은 멱등 키 재전송은 중복 기록하지 않으며 원래 값은 회차 GET의 items에도 있다. |
| `api_request` | `status`는 HTTP 상태, 오류 때 `reason`은 공통 오류 코드다. 같은 409도 `policy_unresolved`와 `storage_unavailable`을 구별한다. |
| `analysis_job` | 개별 작업의 성공·재사용·실패·늦은 결과 무시는 서버 발급 `job_id`로 연결한다. 별도 스레드의 임대 갱신 실패도 같은 번호를 남긴다. 조회로 재실행하면 `request_id`는 달라질 수 있으므로 분석 접수 응답의 `job_id`를 함께 찾는다. 여러 구형 작업을 한꺼번에 정리한 사건은 기존 `count` 집계를 유지한다. |
| `capture_round` | 촬영 회차 하나가 끝날 때(3D의 종료 보고, GIS의 취소) 한 줄이다. `capture_request_id`는 회차 번호, `outcome`은 completed·partial·failed·cancelled다. 회차 결과에서는 failed + no_requested_road + null 방향인 건너뜀을 제외하되 성공이 없으면 failed로 남긴다(09 §2.2, #477). `count`는 방향 수다(방향을 찾지 못한 CCTV의 실패 항목은 세지 않고, 방향이 정해진 뒤 실패한 항목은 센다). `claim_ms`는 접수부터 3D가 받아 가기까지, `elapsed_ms`는 접수부터 종료까지의 서버 기준 시간(ms)이다. GIS가 완료를 확인하고 화면에 그리는 시간은 들어 있지 않다. 촬영 회차 주소의 `api_request` 줄에도 같은 `capture_request_id`가 붙는다(DECISIONS §428, #462). |
| `capture_display` | GIS가 촬영 회차 하나의 화면 표시를 보고할 때 한 줄이다(`POST /capture-requests/{id}/display`, 09 §7.2). `outcome`은 displayed·cancelled·expired·superseded·failed다. `gis_displayed_at`은 displayed일 때만 남기는 실제 GIS 표시 시각(UTC ISO 8601, 예: `2026-11-13T01:02:04.250000Z`)이다. `display_ms`는 GIS가 촬영 요청을 보낸 순간부터 결과와 경로가 화면에 표시될 때까지, `results_ms`·`route_ms`는 결과 반영·경로 다시 그리기까지이며 모두 GIS 브라우저 시계로 잰 값(ms)이다. 서버 시계의 `elapsed_ms`와 키를 나눴다. 표시하지 못한 회차는 그만둘 때까지 걸린 시간이 있으면 함께 남긴다. DB에는 저장하지 않는다(DECISIONS §430, #462). |
| `dependency_check` | 연결한 준비 검사에서 미준비·예외·잘못된 반환값을 기록한다. `reason`은 db/storage/model 등의 대상, `error`는 `probe_unavailable`·`probe_exception` 등의 고정 코드다. |
| `model_check` | 실제 모델 검사 프로세스 한 번의 결과다. `error`로 `interpreter_missing`·`probe_timeout`·`probe_cleanup_failed`·`model_files_invalid`·`inference_failed` 등을 구별한다. 캐시 재사용은 새 모델 실행으로 기록하지 않는다. |
| `storage_compensation` | 미확정 파일 정리의 성공·실패다. HTTP 밖 재정리는 장부의 최초 등록 `request_id`로 연결한다. 장부를 읽지 못하면 번호 없이 실패 사유만 남는다. |
| `storage_reconciliation` | 재정리의 최초 DB 조회 실패나 일부 처리 후 중단이다. 앞서 완료한 파일의 개별 정리 기록도 유지한다. |

토큰·비밀번호·객체 키·모델 경로·예외 원문은 이 진단에 추가하지 않는다. 로그 출력 장치가 실패해도 요청·정리의 기존 처리 결과는 유지한다. 이 로그는 장애 원인을 찾는 기록이며 GIS 표시까지의 KPI 수집 완료를 뜻하지 않는다.

```powershell
uv run --no-sync pytest tests -q -k api
uv run --no-sync python tools/test_api_postgres.py
```

첫 명령은 API 관련 검사를 실행하며, 별도 시험 DB 연결이 없으면 실제 PostgreSQL 검사는 건너뛴다. 둘째 명령은 실행 중인 기존 로컬 DB와 `.secrets/`의 관리자·API·조회 전용 계정 비밀번호로 `firelane_api_test_<UUID>` 전용 DB를 새로 만들고, 실제 동시 요청·실패 취소·재전송·접근 분리와 파일 저장 장부의 보상 처리를 검사한 뒤 자신이 만든 DB만 제거한다. API·조회 전용 계정으로 각각 접속해 두 데이터셋의 허용·거부 권한과 시험 행의 롤백도 확인한다. 파일 저장소는 시험 전용 가짜 저장소이며 AWS에 접속하지 않는다. 기존 `firelane` DB의 표와 자료는 수정하지 않는다. 합성 시험용 저장 결과이며 실제 사진이나 업무 자료를 처리한 결과가 아니다. 기능 라우터의 연결 방법과 보장 범위는 [MASTER §18-9](../../docs/MASTER.md#18-9-db-확장)에 둔다.

## 실행 전 점검

API·DB·웹을 켜기 전에 무엇이 빠졌는지 한 번에 확인한다. 아무것도 바꾸지 않으며 비밀번호·토큰·키 값은 출력하지 않는다.

```powershell
uv run --no-sync python tools/infra_preflight.py --check-db                 # 기본 API·DB·웹
uv run --no-sync python tools/infra_preflight.py --with storage --with ai   # S3·선택형 AI도 쓸 때
```

Docker 엔진과 선택한 Compose 파일 조합, `.secrets`의 DB 비밀번호 파일 형식·토큰 파일 검증과 유효 토큰 수, S3 설정 형식과 임시 인증 파일(`--with local-storage`면 로컬 저장 설정과 사진 폴더), 대기 상한·AI 모델 경로(셸 환경에 없으면 Compose처럼 `.env` 값), `--with scene3d-capture`면 3D 촬영 요청을 받을 8011의 `serve.py --scene3d`, API(8001)·웹(8080)·DB(15432) 포트를 누가 쓰는지, 기존 DB 볼륨 존재를 본다. `--check-db`는 조회 전용 계정으로 적용된 마이그레이션 번호와 저장소의 최신 번호를 대조한다. 컨테이너·볼륨은 `-p` 없는 `docker compose`가 고르는 프로젝트 이름(`COMPOSE_PROJECT_NAME`·`.env`·저장소 폴더 이름을 Compose가 해석한 결과)을 Compose에게 직접 받아 보고 첫 줄 `compose_project`에 표시한다. 다른 이름으로 실행 중이면 `--project`로 지정한다. 결과는 `[PASS]`·`[WARN]`·`[FAIL]`과 고치는 방법이며 FAIL이 있으면 종료 코드 1이다. `config --quiet` 통과나 이 점검의 PASS가 인증·S3 접근·실제 실행 성공을 증명하지는 않는다. 포트를 Docker 밖 프로그램이 쓰고 있으면 옛 개발 서버일 수 있으니 확인하고 임의로 종료하지 않는다.

## 기능 담당자의 공통 API 연결 순서

사진·분석(가연), 경로·검토(지혜), 가상 촬영 입력(진욱) 기능을 공통 API에 붙일 때의 실행 순서다. 라우터·저장 규칙의 상세는 [MASTER §18-9](../../docs/MASTER.md#18-9-db-확장)의 1~6단계를 따른다.

1. 최신 `dev`를 반영하고 `uv sync --locked --all-extras` 뒤 위의 실행 전 점검을 실행한다.
2. DB를 켜고(`docker compose --profile db up -d --wait db`) 마이그레이션 적용 전에 아래 **DB 백업과 격리 복원 확인**으로 백업한다. 이어 `alembic upgrade head`, 도로·차량 기준 자료를 넣는 `tools/db_load_roads.py`(먼저 `--dry-run`), `tools/db_check_privileges.py`를 실행한다. 넣기는 같은 자료면 바꾸지 않고 다른 자료가 있으면 전체를 취소한다(DECISIONS §315). 새 차량 ID만 늘었으면(경형 `vehicle-narrow-pumper-team-v1`) 기존 행은 두고 그 차량 행과 도로 상태 행만 더한다(`outcome=added`, DECISIONS §372). 옛 API는 차량 2대인 catalog를 503으로 거부하므로 이 넣기는 API를 새 커밋으로 바꾼 뒤 실행한다. 새 발행 파일이 같은 도로망에서 이름·길이·기준 폭·출처만 바뀌었으면 `tools/db_load_roads.py --update-attributes`로 미리보고 백업 뒤 `--apply`로 그 열만 고친다. 구조가 바뀌면 멈춘다(DECISIONS §337).
3. `tools/api_tokens.py issue`로 필요한 역할·데이터셋·만료시각의 시험 토큰을 받는다. 공유 채팅에 원문을 붙이지 않는다.
4. 기능 라우터는 `src/firelane_api/features/` 아래 자기 모듈에서 `api_router(permission=...)`로 만들고 `FEATURE_ROUTERS`에 추가한다. 규칙을 어기면 API 시작이 `app` 단계에서 이유와 함께 멈춘다.
5. 기능 표는 새 Alembic 마이그레이션으로 만든다. `down_revision`은 현재 최신 번호 하나를 가리키고, 표마다 `firelane_api`·`firelane_readonly`의 권한을 명시한다(자동 기본 권한 없음, DECISIONS §272). 같은 PR에서 `tools/db_check_privileges.py`에 허용·거부 검사를 추가한다. 최신 번호가 둘로 갈라지면 `tests/test_infra_preflight.py`가 실패한다.
6. `uv run --no-sync pytest tests -q -k api`와 `uv run --no-sync python tools/test_api_postgres.py`로 확인한다. 실패한 요청은 응답의 `X-Request-Id`로 서버 로그의 같은 `request_id`를 찾는다.

## 로컬 시연용 사진 저장(폴더)

S3를 쓰기 전 로컬 시연에서는 사진·실험 manifest를 이 PC의 폴더에 둔다(DECISIONS §318). 장부·실패 보상·파일 전달 규칙은 S3와 같고 AWS 인증은 쓰지 않는다. S3 구성(`compose.storage.yml`)과 함께 쓰지 않는다.

```powershell
if (-not (Test-Path -LiteralPath .secrets/storage.local.json)) {
    Copy-Item infra/api/storage.local.example.json .secrets/storage.local.json
}
# .secrets/storage.local.json의 max_bytes(사진·manifest 최대 바이트)를 채운다.
$env:FIRELANE_LOCAL_OBJECTS_DIR = Join-Path $env:LOCALAPPDATA 'FireLane\api-objects'   # 저장소 밖, 미리 만든 폴더
# 처음 한 번만: 이 폴더가 사진 폴더라는 표시 파일을 만든다. 없으면 API가 시작하지 않는다.
$marker = Join-Path $env:FIRELANE_LOCAL_OBJECTS_DIR '.firelane-local-objects'
if (-not (Test-Path -LiteralPath $marker)) { New-Item -ItemType File -Path $marker | Out-Null }
uv run --no-sync python tools/infra_preflight.py --with local-storage
docker compose -f docker-compose.yml -f infra/api/compose.local-storage.yml --profile api up -d --build api web
```

예시의 `root`는 컨테이너 안 위치(`/var/lib/firelane/objects`)이며 Compose가 위 폴더를 그곳에 연결한다. API를 PC에서 직접 실행할 때는 `root`에 그 폴더의 절대 경로를 적은 별도 설정을 `--storage-config`로 준다. 예시는 시험 설정이라 `privacy_review`가 `"trial_accept_all"`이다(DECISIONS §316). health의 storage는 표시 파일이 있고 폴더에 쓸 수 있으면 ready다. Docker Desktop은 `create_host_path: false`여도 없는 경로에 빈 폴더를 만들기 때문에, 경로에 오타가 있으면 표시 파일이 없어 실행 전 점검이 FAIL이고 API도 시작하지 않는다. 로컬 폴더로 확인한 결과는 S3 검증이 아니다.

## 로컬 시연 순서(DB → API → 웹 → 분석 작업자)

DB를 거치는 정식 흐름을 이 PC에서 처음부터 보여 주는 순서다. 위의 토큰과 로컬 저장 설정을 준비했다고 가정한다. 마이그레이션 전에 아래 **DB 백업과 격리 복원 확인**으로 백업한다.

```powershell
# 1. DB: 켜기 → 최신 구조 → 도로·차량 기준 자료(먼저 --dry-run) → 권한 확인
docker compose --profile db up -d --wait db
uv run --no-sync alembic upgrade head
uv run --no-sync python tools/db_load_roads.py --dry-run
uv run --no-sync python tools/db_load_roads.py
uv run --no-sync python tools/db_check_privileges.py
# 2. API(로컬 폴더 저장) → 3. 웹. 화면과 API는 같은 주소 127.0.0.1:8080에서 만난다.
$env:FIRELANE_API_IDEMPOTENCY_WAIT_MS = "1000"   # 로컬 시험값
$env:FIRELANE_LOCAL_OBJECTS_DIR = Join-Path $env:LOCALAPPDATA 'FireLane\api-objects'
$env:FIRELANE_AI_MODEL_DIR = Join-Path $env:LOCALAPPDATA 'FireLane\models\segformer-b2-cityscapes'
# 3D 촬영 저장을 받을 serve.py는 별도 터미널에서 먼저 켠다: uv run --no-sync python tools/serve.py --scene3d 8011
uv run --no-sync python tools/infra_preflight.py --check-db --with local-storage --with scene3d-capture --with ai
docker compose -f docker-compose.yml -f infra/api/compose.local-storage.yml -f infra/api/compose.ai.yml --profile api up -d --build api
docker compose -f docker-compose.yml -f infra/web/compose.local-scene3d-capture.yml up -d web
# 확인: 토큰은 파일에서 읽어 요청 헤더에만 쓴다(화면·로그에 출력하지 않는다).
$token = (Get-Content -LiteralPath .secrets/clients/<토큰 ID>.token -Raw).Trim()
$headers = @{Authorization = "Bearer $token"; 'X-Dataset-Id' = 'real'}
try { Invoke-RestMethod http://127.0.0.1:8080/api/v1/health -Headers $headers } catch { $_.ErrorDetails.Message }
(Invoke-RestMethod 'http://127.0.0.1:8080/api/v1/roads/status?vehicle_profile_id=vehicle-midsize-pumper-team-v1&limit=3' -Headers $headers).items
```

점검은 FAIL 없이 끝나야 한다. 사진 등록에는 로컬 저장 설정의 `privacy_review: "trial_accept_all"` 시험 정책과 최신 DB 마이그레이션·도로 적재가 필요하다. 3D 분석은 PNG·manifest 등록 → 4필드 분석 작업 접수 → 상태 조회 → 성공 결과의 도로 상태 게시까지 연결한다. 실제 추론은 위 `api-ai` 이미지의 SegFormer·Node 실행 환경을 사용하며, 기본 `api` 이미지에는 AI 실행 도구가 없다. 3D의 기본 약 120초 조회에 맞춰 API 분석은 AI 준비 자식 프로세스 15초, SegFormer 요청 75초, Node 폭 계산 20초의 대기 상한을 적용한다. 시간 초과는 성공 폭으로 간주하지 않고 작업 실패로 저장한다. `GET /api/v1/health`의 worker 항목은 별도 작업자 미연결 상태를 계속 표시할 수 있다.

화면은 `http://127.0.0.1:8080/`(GIS)·`/api-check.html`(연결 점검)·`/scene3d/integrated/`(3D)이며, 3D 분석 연결 주소는 `http://127.0.0.1:8080`이다. 경로 API는 `GET /api/v1/catalog`의 `road_data_url`에서 노드 ID를 고르고 `POST /api/v1/control-sessions` → `POST /api/v1/route-queries`(202) → `GET /api/v1/route-queries/<query_id>`로 결과를 본다(DECISIONS §336·§337). 실제 3D 촬영의 분석 시간과 현장 통행 정확도는 별도로 확인한다.

2026-10-26 로컬 사진 분석 보완: 현장 사진·저장 영상 프레임도 real 데이터셋에서 POST /analysis-jobs로 접수한다. 실패 상세 설명은 GET /analysis-jobs/{id}의 reason_message 및 result.reason_message로 조회한다. 기존 DB 백업·복원 확인 후 alembic upgrade head(d4e5f6a7b8c9)를 적용하고 API를 재빌드한다. 기존 결과의 상세 설명은 소급 추정하지 않아 null이다.

2026-10-28 사진 분석의 차량 2종 기록(DECISIONS §373): `POST /analysis-jobs` 한 번이 등록 팀 차량(중형·경형) 모두의 결과와 도로 상태를 기록한다. 기존 DB 백업·복원 확인 후 alembic upgrade head(e5f6a7b8c9d0)와 `tools/db_check_privileges.py`를 실행하고 API를 재빌드한다. 경형 차량 넣기(§372)는 그 뒤에 한다.

2026-10-29 시나리오 저장 통합(DECISIONS §361-1): 차량별 분석 `e5f6a7b8c9d0`과 시나리오 표 `f6a7b8c9d0e1`을 통합 revision `a7b8c9d0e1f2`로 연결했다. 두 기존 migration 파일과 이미 기록된 적용 번호는 유지한다. 어느 한쪽만 적용한 DB에서도 `alembic upgrade head`가 나머지 변경을 적용하고 최종 이력을 하나로 합친다. 양쪽을 이미 적용했다면 통합 단계는 이력만 합치며 표·데이터를 변경하지 않는다. 적용 전 백업·격리 복원, 적용 후 권한·health 확인 절차는 그대로다. 이 코드 통합은 운영 DB 적용이나 팀 서버 배포 완료가 아니다.

2026-10-29 분석 그림 조회(DECISIONS §382): 분석 결과에 SegFormer 기록을 저장하고 `GET /analysis-results/{id}/segmentation`으로 돌려준다. 차량 분석 e5f6a7b8c9d0과 시나리오 저장 f6a7b8c9d0e1을 합친 a7b8c9d0e1f2 다음에 7c2d91e4a6b8을 적용한다. 기존 시나리오 이력은 보존하며, 아직 배포하지 않은 분석 그림 이력의 중복 번호만 바꿨다. 위 단계 뒤에 기존 DB 백업·복원 확인 후 alembic upgrade head를 실행하고 API를 재빌드한다. 새 권한은 없다. 이전 결과에는 기록이 없어 404다.

2026-10-29 도착지 촬영 요청(DECISIONS §383): `POST·GET·PUT /capture-requests`(09 §2.2)를 더한다. 7c2d91e4a6b8 다음 마이그레이션이므로 위 단계 뒤에 백업·복원 확인 후 alembic upgrade head(bf8dfba43a6e)와 `tools/db_check_privileges.py`를 실행하고 API를 재빌드한다. CCTV 대장 검사는 사진 등록과 같은 `--photo-camera-catalog` 대장을 쓴다. 당시에는 Compose 웹과 EC2 팀 화면에서 호출했다. 신고별 판단 연결 후 로컬 `tools/serve.py`의 공용 API 중계도 촬영 회차 등록·조회·갱신을 전달한다.

2026-10-30 PR #376의 dev 통합에서는 위 세 변경을 함께 유지한다. 현재 적용 순서는 차량 분석 `e5f6a7b8c9d0` + 시나리오 `f6a7b8c9d0e1` → 통합 `a7b8c9d0e1f2` → 분석 그림 `7c2d91e4a6b8` → 촬영 요청 `bf8dfba43a6e`다. `alembic upgrade head`는 각 DB의 적용 이력에서 빠진 단계만 실행한다. 이 문서의 이전 날짜별 단계 번호는 이력이며 PR #376 통합 시점의 최종 head는 `bf8dfba43a6e`였고, 이후 단계를 더한 현재 최종 head는 `62d54a7c83bf`다(아래 [신고별 관제 판단](#신고별-관제-판단을-공용-서버에-연결할-때) 절). 기존 파일·부모·적용 번호는 다시 쓰지 않는다.

2026-10-30 측정 근거 조회(DECISIONS §395): 분석 결과에 폭 계산기 출력(ROI·측정선)을 함께 저장하고 `GET /analysis-results/{id}/measurement`로 돌려준다. bf8dfba43a6e 다음 마이그레이션 209d16c24e17이므로 위 단계 뒤에 백업·복원 확인 후 alembic upgrade head(209d16c24e17)를 실행하고 API를 재빌드한다. 새 권한은 없다. 이전 결과에는 기록이 없어 404다. `/segmentation`·`/measurement` GET은 `tools/serve.py` 사진 API 중계도 허용한다.

2026-10-30 SegFormer + DaCUP 설정(DECISIONS §396): 마이그레이션 b250c46c0794가 `cfg-segformer-dacup-corridor-v1` 설정 행과 `analysis_result.obstacle_mask`를 더한다. 이 설정 작업은 서버에 DaCUP 실행 자료가 있어야 한다. `FIRE_LANE_DACUP_RUNTIME`(DaCUP/·weights/ 폴더)과 `FIRE_LANE_DACUP_PYTHON`(그 Python)을 API 컨테이너에 주고, 필요한 패키지(현재 AI 이미지에 torchvision 없음)를 맞춘다. 자료가 없으면 이 설정 작업만 `dependency_unavailable`로 실패하고 기존 설정은 그대로 동작한다.

### 신고별 관제 판단을 공용 서버에 연결할 때

#448 서버를 적용하기 전에 DB를 `e7c41a9d3b52`에서 `62d54a7c83bf`로 올린다. 이 버전은 신고별 방향 관측을 저장하며, 근거가 확인된 기존 simulation 회차에서 방향별 기준을 복원한다. 실사진은 어느 신고·방향인지 확인되는 새 분석부터 연결한다. 요청 예와 조회 필드는 [API 명세 §3.3·§6](../../outputs/09_API명세서.md)에 있다.

#430의 `91d4e68c0a2f`는 `real`과 `simulation`에 신고·판단 이력을 만들고 기존 촬영 회차의 신고 ID는 비워 둔다. [#414](https://github.com/woongtopia/fire-lane/pull/414)의 `fa99c51b9ed0`는 도로 단위 기한제 판단을, 그 다음 `d2e3f4a5b6c7`은 가상 CCTV와 시나리오 삭제 이력을 만든다. 두 계열은 공통 부모 `c361d57d1805`에서 갈라진다. 통합 head `8f31c74b6ea2`는 별도 DDL 없이 두 계열을 잇는다. 기존 DB에서는 `alembic current`로 적용 이력을 확인한 뒤 `alembic upgrade head`로 남은 계열을 적용한다. `alembic heads`에는 통합 head 하나가 나와야 한다.

시나리오에 신고별 관제 판단 이력이 있으면 삭제 API는 활성·재검토·철회 등 현재 상태와 관계없이 `409 policy_unresolved`를 반환한다. 자료를 확인한 판단은 철회 뒤에도 근거 사진을 필요로 한다. 판단 없이 정의만 등록된 신고는 시나리오 삭제를 막지 않는다. 삭제 뒤에도 해당 신고는 조회할 수 있지만, 삭제한 시나리오에 새 신고·판단을 등록할 수는 없다. 도로 단위 기한제 판단과 서버 경로 조회 이력의 삭제 규칙은 [API 명세 §2.1](../../outputs/09_API명세서.md#simulation-scenario-contract)을 따른다.

EC2 자동 배포는 DB 구조 변경을 감지하면 `schema_changed_manual_backup_migration_required`로 멈춘다. 배포 담당자가 기존 DB를 백업·격리 복원 확인하고 통합 코드에서 `alembic upgrade head`와 `tools/db_check_privileges.py`를 실행한 뒤 같은 버전의 API와 웹을 반영한다. 검수할 때는 공용 GIS에서 기준 차량·출발·도착을 선택해 관제 판단을 저장하고, 다른 브라우저로 **신고 링크 복사** 주소를 열어 같은 판단·경로가 보이는지 확인한다. 두 번째 화면에서 판단을 철회하면 첫 번째 화면도 갱신된다. [신고 판단 API 계약](../../outputs/09_API명세서.md#6-사람의-검토)

## Catalog·경로 API의 DB 연결

`src/firelane_api/navigation_db.py`가 PR #325의 실제 PostgreSQL 표와 파일 저장소를
`contracts/navigation.py` 계약으로 연결한다. CLI에 `--storage-config`를 주면 서비스를
주입하며, 저장소가 없으면 근거 스냅샷을 보존할 수 없어 503이다. 접수 뒤 계산하고
시작 때와 60초마다 중단 작업을 복구한다(DECISIONS §336·§337). 기본 GIS의 빠른·안전
경로는 기존 브라우저 계산을 유지하며, 정식 관제 세션 선택 저장과는 연결하지 않았다(개발 범위 밖).

| 순서 | 호출 | 연결 후 응답 |
| --- | --- | --- |
| 1 | `GET /api/v1/catalog` | 같은 도로망 버전·허가된 도로 자료 URL·임시 차량 두 종류(중형·경형)·실제 등록 분석 설정 |
| 2 | `POST /api/v1/control-sessions`, 본문 `{}` | 201, `session_id`·선택 버전 0 |
| 3 | `POST /api/v1/route-queries` | 202, `query_id`·`queued`·`status_path` |
| 4 | `GET /api/v1/route-queries/{query_id}` | 대기 또는 계산 결과. 최대 한 후보/정상 도달 불가/계산 실패 구분 |

모든 호출은 `Authorization: Bearer <토큰>`, `X-Dataset-Id: simulation`을 사용한다.
POST마다 `Idempotency-Key`를 주고, 같은 요청 재전송 때 같은 키·본문을 유지한다.
아래 ID는 2026-10-22 팀장 인계 예시다. 실제 적재 후 catalog·도로 상태와 맞는지 먼저 확인한다.
`session_id`는 2번 응답으로, 도로 버전은 최신 `GET /roads/status` 값으로 교체한다.

```json
{
  "control_session_id": "<session_id>",
  "origin_node_id": "RN-1933039-2834503",
  "destination_node_id": "RN-1933199-2834880",
  "vehicle_profile_id": "vehicle-midsize-pumper-team-v1",
  "analysis_job_id": null,
  "expected_road_versions": [{"road_segment_id": "DM-193315-283468-1GLE", "version": 0}]
}
```

DB 임시 차량은 중형 2.5m(팀 인계값, DECISIONS §317)와 경형 1.9m(KFS 규격 상한, DECISIONS §372)
두 대이고 모두 `width_basis=unknown`이다.
실차 제원·미러 포함 범위가 확인된 것으로 승격하지 않는다. 기준 도로폭과 분석 통행폭은
분리하며 `null`을 0m나 기준폭으로 채우지 않는다. 회색은 가중치 5의 미확인 후보이고
`available`은 경로 존재를 뜻한다. 통행 가능 확정은 아니다.

`tools/db_load_roads.py`로 RN/seg_uid·1,290구간/1,144노드·차량·도로 상태를 적재한다.
`observation_state=missing`은 폭·색을 채우지 않은 미확인 상태다. 공통 사진 분석은
`/analysis-jobs`에서 접수하고 게시한 도로 상태를 경로 API가 읽는다. 후보 stale,
선택 저장·GIS의 정식 관제 연결은 구현하지 않았다. 같은 DB·저장소를 쓰는 서버와 인증된 웹을
팀원이 함께 사용해야 공유되며, 로컬 loopback 서버를 켠 것만으로 팀원 접속이 열리지는 않는다.

관련 검사(별도 PostgreSQL 검사는 임시 DB에서 실행):

```powershell
uv run --no-sync pytest -q tests/test_api_navigation.py tests/test_api_navigation_service.py tests/test_route_api_engine.py
uv run --no-sync python tools/test_api_postgres.py
```

## CCTV 사진 추가·수정과 자동 AI 분석

같은 PC에서 사진을 시험할 때는 `tools/serve.py`를 모델이 준비된 Python으로 실행한다.
`/api/photo-mode`가 `local`이면 사진·메타데이터·분석 결과는 같은 브라우저·주소의 IndexedDB에
보관한다. 사진창의 **사진 등록**으로 저장하며 수정 버튼은 노출하지 않는다. 분석은 기존
`/api/local-segmentation`과 ROI 최소폭 계산을 사용한다. 사진 저장·분석 실패 사유와 원본은
유지하고, 버전·SHA·현재 도로 기준 폭이 다른 과거 결과는 적용하지 않는다.
설정·실행은 [웹 안내](../../web/README.md#사진-등록과-로컬-저장)를 따른다.

공통 API 연결은 [CONNECT §1~6](../../docs/CONNECT.md)을 따른다. 최신 DB 마이그레이션과
도로 자료·API·모델·서버 폴더를 준비한 뒤 기존 발급 토큰 파일로 로컬 GIS를 연결한다.
이 명령은 3D 사진을 읽는 `simulation` 예시이며 현장 사진은 `real`을 사용한다.

```powershell
uv run --no-sync python tools/serve.py 8010 --host 127.0.0.1 `
  --photo-api-token-file <토큰 파일 경로> --photo-api-port 8001 --photo-api-dataset simulation
# http://127.0.0.1:8010/
```

개발 서버의 `/api/photo-mode`는 `shared`와 설정한 데이터셋을 알린다. 토큰은 서버에만
남고 같은 PC의 고정 API 주소만 중계한다. 공유 연결 실패를 브라우저 저장 성공으로 대체하지 않는다.
`GET /photos`의 CCTV별 사진을 가져오며 simulation에는 정적 현장 사진을 섞지 않는다.
가상 사진 등록은 3D 화면의 기존 등록 기능을 사용하고 GIS의 현장 사진 등록은 real에서 제공한다.

분석은 `POST /analysis-jobs`로 접수하고 `GET /analysis-jobs/{id}`를 조회한다. 도로색과
폭은 `GET /roads/status`의 게시값을 사용한다. 차량·설정 기본값은 CONNECT를 따르며 서버
catalog의 시연 기준 차량 선택을 제공하고, 다른 GIS 차량을 선택하면 서버 차량 ID·전폭이 맞을 때만 적용한다. 서버의 차감 후 폭에
0.3m를 다시 빼지 않는다. 사진은 분석 실패에도 유지하며 실패 사유·시간 초과를 표시한다.
로컬 저장의 서버 이관·팀원 동기화, 사람 판단의 DB 저장·자동 파기와 실제 3D→GIS 전체 검수는 별도다.

## 로컬 API의 S3 연결 준비

`--storage-config` 또는 `FIRELANE_STORAGE_CONFIG` 환경변수로 파일 경로를 주면 기존 공통 저장 서비스를 API에 연결한다. 명령 인자가 환경변수보다 우선하며, 둘 다 없으면 기존 API·DB 실행을 유지한다. 제한 역할의 실제 버킷 접근·로컬 Docker의 합성 파일 처리와 별도 시험 DB의 공통 장부 연결·중복 방지·DB 실패 보상을 확인했다. S3 설정을 주면 health가 버킷 접근 상태도 조회한다. 사진 API(`POST/GET/PUT /api/v1/photos`)는 연결했고, 마스킹 정식 정책은 정하지 않았다(시험 설정은 `trial_accept_all`).

`aws login` 프로필을 Python에서도 읽으려면 CRT 인증 의존성이 필요해 API 선택 의존성에 `boto3[crt]`를 사용한다([Boto3 자격증명 안내](https://docs.aws.amazon.com/boto3/latest/guide/credentials.html)). 변경된 잠금 파일로 재설치한다.

```powershell
uv sync --frozen --all-extras
if (-not (Test-Path -LiteralPath .secrets/storage.json)) {
    Copy-Item infra/api/storage.example.json .secrets/storage.json
}
```

예시 파일은 의도적으로 미완성이다. 사용자가 정한 시험값 또는 확정한 운영값으로 아래 항목을 채워야 실행된다. 접근 키·비밀 키·세션 토큰은 JSON에 넣지 않는다.

| 설정 | 역할 |
| --- | --- |
| `profile_name` | PC에서는 파일 저장용 최소 권한 AWS 프로필을 명시한다. 현재 PC의 `firelane-storage`는 `firelane`에서 시험 역할을 맡는다. EC2에서는 아래 역할 연결 절에 따라 `null`을 명시한다. 필드 누락은 오류다. |
| `expected_account_id`, `bucket`, `region` | 사용할 계정·버킷·리전을 고정한다. 시작 시 같은 프로필의 STS 계정을 대조하고 모든 파일 요청에서 버킷 소유자도 확인한다. |
| `connect_timeout_s`, `read_timeout_s`, `total_attempts` | AWS 연결·읽기 제한시간과 최초 요청을 포함한 총 시도 횟수. STS 계정 확인에도 적용한다. |
| `max_bytes.photo`, `max_bytes.manifest` | 사진·실험 manifest의 각각 최대 바이트 수. 운영값은 정하지 않았으므로(#243 종료) 임의 기본값으로 채우지 않는다. |
| `privacy_review` | 선택. 생략하거나 `null`이면 사진 저장이 409(마스킹 근거 정책 미정)다. 시험 설정에서만 `"trial_accept_all"`로 real·simulation 사진의 마스킹 확인을 뺀다(DECISIONS §316). 요청의 마스킹 선언은 그대로 기록하고 통과마다 감사 사건을 남긴다. |

인공지능사관학교의 로그인 프로필은 `firelane`이며, 기존 `default`·`firelane-s3-test`와 계정이 다르다. 로그인 후 계정을 확인하고 사용할 비공개 버킷·제한 역할을 준비한 뒤 그 역할 프로필을 설정에 쓴다. 기존 `infra/s3-test`의 state·tfvars·plan에 새 계정 값만 덮어쓰지 않는다. 새 계정의 실행 위치는 `infra/s3-aica-test`이며 [생성과 검사 방법](../../infra/s3-test/DETAILS.md#인공지능사관학교-계정의-생성-계획)을 따른다. 2026-10-19 버킷·제한 역할 생성과 보안 설정 확인 뒤 제한 역할 접속, 네 허용 경로의 합성 파일 저장·조회·삭제와 금지 경로 거부를 확인했다. 같은 역할의 임시 인증으로 Docker API를 시작하고 컨테이너 안에서도 파일 처리를 확인했다. 정식 사진 API의 photo 행 저장/조회 연결과 운영 검증은 남아 있다.

기존 로컬 DB·토큰과 완성한 S3 설정이 준비되면 PC에서 실행한다. 아래 1000ms는 기존 로컬 시험 예시다.

```powershell
uv run --no-sync python -m firelane_api --token-file .secrets/api_tokens.json --idempotency-wait-ms 1000 --storage-config .secrets/storage.json
```

설정 누락·잘못된 값·로그인 실패·다른 계정이면 원문 오류를 출력하지 않고 시작을 중단한다. STS 일치는 로그인한 계정을 확인한 것이며 버킷의 저장·조회·삭제 권한까지 확인한 것은 아니다. `health` 요청마다 같은 S3 클라이언트로 `HeadBucket`을 호출해 버킷 접근을 확인한다. 성공하면 `storage: ready`, 권한 거부·없는 버킷·인증/통신 실패면 `unavailable`, S3 미설정이면 `unknown`이다. 기대 버킷 소유자와 기존 연결/읽기 제한시간·총 시도 횟수를 그대로 적용한다. 현재 시험 역할에 있는 `s3:ListBucket` 권한을 사용하며 파일을 생성·조회·삭제하지 않는다. 버킷 접근 성공은 업로드·삭제 권한 전체나 사진 승인 완료를 증명하지 않는다. 선택형 AI 구성을 사용하면 모델도 확인하며, 별도 작업자는 미연결이므로 전체 health는 503일 수 있다. 사진 저장은 `POST /api/v1/photos`로 연결했으며 `privacy_review` 설정을 생략하면 `409 policy_unresolved`로 막는다. 시험 설정의 `"trial_accept_all"`은 모든 사진의 근거 확인을 임시 통과시키고 감사 사건을 남긴다.

Docker에서 연결하려면 아래 **Docker API에 S3 설정 추가** 절의 선택형 Compose 파일을 함께 지정한다. 전체 사용자 `.aws` 폴더나 장기 접근 키를 이미지에 넣지 않는다.

업로드 뒤 DB 등록이 끝나지 않아 장부에 남은 파일은 `tools/storage_reconcile.py`로 다시 정리한다. 기준 경과시간·처리 개수는 운영값이 정해지지 않아 매번 지정하며, 먼저 `--dry-run`으로 대상 수를 확인한다. dry-run은 S3에 접속하지 않는다. 업무가 확정된 파일과 처리 중인 요청의 파일은 지우지 않으며 사진 5일 보관의 만료 삭제와는 별개다. 실제 실행에서 S3 삭제에 실패한 파일(`cleanup_failed`)이 한 건이라도 있으면 `outcome=partial`과 종료 코드 1로 끝난다. AWS 로그인·S3 권한을 확인한 뒤 같은 명령을 다시 실행한다. 처리 중인 요청이 잡은 파일(`deferred`)은 실패가 아니며 다음 실행에서 다시 본다.

```powershell
uv run --no-sync python tools/storage_reconcile.py --dataset simulation --older-than-minutes 60 --limit 50 --dry-run
uv run --no-sync python tools/storage_reconcile.py --dataset simulation --older-than-minutes 60 --limit 50 --storage-config .secrets/storage.json
```

## 공통 API를 로컬 Docker에서 실행

Docker는 API와 라이브러리를 같은 실행 환경으로 묶고, Compose는 API와 DB를 함께 실행한다. `infra/api/Dockerfile`은 API용이고 기존 루트 `Dockerfile`은 GIS 데이터 생성용이다. 이 단계는 #256의 로컬 실행 기반이며 AWS 배포·사진 분석 통합 완료가 아니다.

먼저 위의 DB 계정·마이그레이션과 `.secrets/api_tokens.json`을 준비한다. 기본 구성의 API에는 이 토큰 설정과 `postgres_api_password.txt` 두 파일만 읽기 전용으로 제공한다. S3를 선택하면 아래 절의 두 파일을 추가한다. 관리자·마이그레이션 계정 비밀번호는 API에 제공하지 않는다. 비밀 파일과 Terraform state는 API 빌드 입력에서 제외한다. 사진·촬영 요청의 `camera_id` 검사용 CCTV 대장(`web/data/cctv.geojson`)과 real·simulation 공통 팀 추가 지점(`web/real-cctv-sites.geojson`, 기존 옵션명 유지, DECISIONS §459)은 이미지에 복사하고 `docker-compose.yml`이 `--photo-camera-catalog`·`--real-camera-sites`로 그 경로를 넘긴다(DECISIONS §347·§453). 개발용 검사 도구 없이 기존 잠금 파일의 `api`·`db` 의존성을 설치하며, 현재 프로젝트 공통 GIS 의존성도 함께 설치된다.

```powershell
$env:FIRELANE_API_IDEMPOTENCY_WAIT_MS = "1000" # 로컬 시험값. 운영값은 정하지 않음(#243 종료)
docker compose --profile api config --quiet
docker compose --profile api up -d --build api
docker compose --profile api ps
docker compose --profile api logs --tail 30 api
```

`api` 프로필은 기존 `db`도 활성화하고 DB의 초기 준비 확인 뒤 API를 시작한다. DB 계정·표를 자동 생성하거나 마이그레이션을 적용하지 않는다. 기존 `postgres_data` 볼륨을 그대로 사용한다. 대기 상한을 지정하지 않으면 API 시작이 실패한다. 기본·S3 구성의 로컬 API는 자동 재시작하지 않으므로, 로그에서 설정 오류를 확인하고 값을 고친 뒤 위의 `up` 명령으로 다시 실행한다. DB의 재시작 정책은 유지하며 운영 API의 자동 복구 정책은 별도로 정한다. `config --quiet` 통과만으로 필수 입력·실행 성공을 판단하지 않는다.

| 접속 위치 | 주소와 역할 |
| --- | --- |
| 내 PC → API | `http://127.0.0.1:8001/api/v1/health`. 위의 토큰·데이터셋 헤더 필요 |
| API 컨테이너 → DB | `db:5432`. 같은 Compose 내부의 DB 이름과 포트 |
| 내 PC의 기존 DB 도구 → DB | `127.0.0.1:15432`. 기존 도구의 접속 방법 유지 |

컨테이너 안에서 API는 `0.0.0.0`으로 요청을 받되 PC의 공개 포트는 `127.0.0.1`에만 연결한다. CLI의 기본값은 기존 PC 실행과 같으며 Compose가 `--host`, `--db-host`, `--db-port`, `--db-password-file`을 명시한다. 8001 포트가 이미 사용 중이면 기존 프로그램을 종료하지 말고 확인한 뒤 `$env:FIRELANE_API_PORT = "8002"`처럼 다른 빈 포트를 지정한다.

인증 없이 브라우저로 열면 **401**이 맞다. 위의 기본 구성에서 유효한 토큰과 정상 DB로 확인하면 `api`·`db`는 `ready`, 나머지는 `unknown`이라 전체 응답은 **503**이다. 아래 선택형 AI 구성에서는 모델 검사 결과도 표시한다. `ps`의 `Up`은 프로세스 실행 상태이며 전체 준비 완료 표시가 아니다. 필수 구성이 모두 준비되기 전에는 200을 성공 조건으로 두지 않는다.

토큰 파일을 고치거나 회수한 뒤에는 다음 명령으로 최신 파일을 다시 연결한다. Compose secret은 개별 파일 마운트이므로 파일을 교체하는 편집 방식에서도 새 설정이 반영되도록 API를 재생성한다. DB는 재생성하지 않는다. 이 절차는 [Docker의 Compose secrets 파일 제공 방식](https://docs.docker.com/compose/how-tos/use-secrets/)을 따른다.

```powershell
docker compose --profile api up -d --no-deps --force-recreate api
```

작업을 마치고 API만 끌 때는 다음 명령을 쓴다. DB와 저장 볼륨은 유지된다.

```powershell
docker compose --profile api stop api
```

2026-10-16 로컬에서 이미지 빌드, 무인증 401·데이터셋 거절 403, 실제 API 계정의 DB 조회, DB 중단 시 `unavailable`과 재시작 후 재접속, API 재생성을 확인했다. 같은 DB 볼륨의 별도 임시 DB에 확정한 합성 행이 재시작 뒤 유지됐고 시험 DB를 제거했다. 토큰 회수·파일 교체 후 재생성·로그의 비밀값 비노출도 확인했다. 기존 `firelane` 업무 행은 수정하지 않았다. 시험 토큰은 회수했고 현재 로컬 토큰 목록은 비어 있으므로 사용할 토큰 설정은 별도로 준비한다. 사진 API·S3·AI·웹 화면 통합, 운영 TLS·클라우드 배포는 미검증이다.

## DB 백업과 격리 복원 확인

`tools/db_backup.py`는 실행 중인 Compose `db` 컨테이너 안의 `pg_dump`로 DB 전체를 백업하고, 같은 PostgreSQL 이미지의 **네트워크 없는 임시 DB**에 복원해 원본과 대조한다. 컨테이너 안의 로컬 소켓 인증을 쓰므로 비밀번호 파일을 읽지 않으며 기존 DB·볼륨에는 쓰지 않는다. 백업에는 서비스 자료가 들어 있어 저장소 안 폴더는 거부한다.

```powershell
$backupRoot = Join-Path $env:LOCALAPPDATA 'FireLane\backups'
New-Item -ItemType Directory -Force $backupRoot | Out-Null
uv run --no-sync python tools/db_backup.py backup --project fire-lane --out-dir $backupRoot
uv run --no-sync python tools/db_backup.py restore-check --backup-dir <위에서 출력한 백업 폴더>
```

`--project`는 DB를 실행한 Compose 프로젝트 이름이다. 저장소 폴더 이름이 `fire-lane`이 아니면 위의 실행 전 점검이 `compose_project` 줄에 보여 주는 이름을 쓴다.

백업 폴더에는 `firelane.dump`(custom 형식), 비밀번호를 뺀 계정 정의 `roles.sql`, `manifest.json`, `SHA256SUMS`가 생긴다. manifest는 백업 전후의 표별 행 수·행 내용 지문, 스키마·표·열·제약·인덱스·소유자·권한, 계정 속성과 마이그레이션 번호를 담는다. 전후가 다르면 백업 중 쓰기가 있었다는 뜻이라 `source_stable=false`로 남기고 복원 대조 기준으로 쓰지 않는다. `restore-check`는 파일 지문을 먼저 확인해 손상·변조된 백업을 복원하지 않고, 임시 DB에 계정 정의→`pg_restore`(한 트랜잭션, 첫 오류에서 중단)를 적용해 같은 항목을 대조한다. 결과는 같은 폴더의 `restore-check-*.json`과 `event=db_restore_check` 줄에 남고 임시 컨테이너는 성공·실패와 관계없이 지운 뒤 남지 않았는지 다시 확인한다. pg_dump·psql 오류 원문은 화면 대신 백업 폴더의 `diagnostics.log`에만 남는다.

EC2처럼 프로젝트 가상환경이 없는 서버는 기본 `python3`(3.9 이상)로 실행한다. 이 도구는 표준 라이브러리와 docker CLI만 쓴다. 코드 폴더 밖의 백업 위치를 root 전용으로 만든 뒤 `sudo env PYTHONPATH=src python3 -B tools/db_backup.py backup --project <서버 Compose 프로젝트> --out-dir <백업 폴더>`처럼 실행한다.

백업 주기·보관기간·보관 위치와 운영 DB에 덮어쓰는 실제 복구 절차는 미정이다(PLAN #108). 이 도구는 요청 시 백업과 격리 복원 확인만 하며 오래된 백업을 지우거나 기존 DB를 덮어쓰지 않는다. 사진 파일은 S3에 있으므로 DB 백업에 들어 있지 않고, 복원 뒤 S3 객체 대조·파기 대상 재노출 확인은 구현하지 않았다(#255 종료 때 발표 뒤 범위로 정함).

2026-10-21 로컬 DB와 기존 EC2 DB에서 실제 백업·격리 복원 대조를 통과했다. 로컬은 마이그레이션 적용 전후 각각 확인했고, 변조한 백업은 복원 전에 거부되며 지문을 바꾼 manifest는 해당 표 이름으로 불일치가 보고되는 것도 확인했다. 상세 결과는 [MASTER §18-9](../../docs/MASTER.md#18-9-db-확장)를 따른다.

2026-11-03 복원 비교 보완(DECISIONS §408): 새 백업은 원시 CHECK 정의·snapshot 지문을 보존하면서 PostgreSQL의 `pg_get_constraintdef(oid, true)` 보조 비교값을 함께 기록한다. 같은 PostgreSQL 이미지에서 복원했고 양쪽에 확인 가능한 보조값이 있을 때만 CHECK의 괄호 표현 차이를 구분한다. 원시 불일치 수와 보조 비교로 일치한 제약을 결과에 남기며 행·권한·그 밖의 구조 차이는 그대로 실패한다. 보조값이 없는 기존 백업은 엄격 비교를 유지한다. 기존 백업의 manifest나 지문을 고쳐 통과시키지 말고, 원본 DB를 사용할 수 있으면 최신 도구로 새 백업을 받아 다시 확인한다. `schema_changed_manual_backup_migration_required`는 이 복원 실패와 별개인 배포 사전 중단이며 [자동 배포 절차](../dev-deploy/DETAILS.md#중지와-실패-확인)를 따른다.

## 운영 ECS 버전 태그 배포

팀원 승인과 검사를 마친 dev → main 릴리스에 사람이 새 버전 태그를 붙인다. 버전은 `v0.12`, `v0.12.1` 형태를 쓴다. 운영 대상은 서울 리전의 `firelane-main` 서비스다. 개발 EC2는 기존의 dev 검사 성공 이벤트로 배포한다. [팀 릴리스 절차](../../docs/MASTER.md#12-8b-릴리즈-절차)

### 배포 시작

GitHub에서 릴리스 PR이 main에 병합된 것을 확인한다. 로컬에서 아래와 같이 병합된 커밋과 선택한 버전 번호를 확인한 뒤 태그 하나를 올린다. 예시의 버전 번호는 사용할 새 버전으로 바꾼다.

```bash
git fetch origin main --tags
git log -1 --oneline origin/main
git tag -a v0.12 origin/main -m "FireLane v0.12"
git push origin refs/tags/v0.12
```

GitHub Actions의 **운영 버전 태그 배포**에서 결과를 확인한다. 워크플로는 GitHub의 현재 태그, 이벤트 커밋과 main의 병합 이력을 대조한다. 웹은 태그의 GIS·3D 자료를 생성하고, API는 태그의 코드와 체크섬이 고정된 모델을 사용한다. 두 이미지를 `firelane/main-web`과 `firelane/main-api`에 올린 뒤, 현재 태스크 정의의 배포 설정을 복사해 두 이미지 주소만 새 다이제스트로 교체한다.

ECS가 목표 리비전에 안정화되면 실행 중인 컨테이너의 이미지, 운영 HTTPS의 GIS·3D 문서와 시나리오 API를 확인한다. UI에서 장면을 복원하는 전체 브라우저 검증은 버전별 시연 검수에서 수행한다. 운영 데이터베이스 마이그레이션이 필요한 릴리스는 기존 서비스와 호환되도록 별도로 준비한다.

### 재시도와 복구

운영 3D 자료는 태그 소스와 잠금 파일을 사용해 Windows에서 생성한다. 같은 자료를 Linux에서 생성했을 때 표시 좌표 한 곳이 1mm 달라져 저장 시나리오의 지문이 바뀐 사례가 있다. Linux는 같은 실행에서 받은 웹 빌드 파일의 SHA-256을 검증하고 이미지를 만든다. GitHub의 중간 빌드 파일 보관 기간은 하루다. 보관 기간이 지난 실패 건은 전체 작업을 다시 실행한다.

생성 결과가 [운영 장면 지문](../ecs/release/scene-fingerprint.txt)과 다르면 ECS 갱신 전에 중단한다. 장면 자료를 의도적으로 바꾸는 버전은 기존 시나리오의 호환본을 확인한 뒤 태그 소스에 새 기준을 반영한다. 배포 후에는 운영 도메인의 실제 지문도 빌드 결과와 대조한다.

#### 장면이 바뀌는 릴리스의 시나리오 준비

1. 운영의 `/scene3d/integrated/scene-version.json`에서 현재 지문을 확인한다. `X-Dataset-Id: simulation`으로 `GET /api/v1/scenarios`의 마지막 페이지까지 조회하고, 현재 지문과 일치하는 각 시나리오의 `content_path`에서 원본 JSON을 별도 폴더에 보관한다.
2. 릴리스할 커밋의 Windows 작업 폴더에서 다음 명령을 실행한다. 원본마다 다른 출력 이름을 사용한다. 결과가 `blocked`이면 보고서에 나온 배치·가상 CCTV·방향을 검토한다.

   ```powershell
   uv run --locked python tools/prepare_scene3d.py
   node tools/build_scene_version.mjs --check
   node tools/migrate_scene_scenario.mjs --input C:/Temp/scenarios/source.json --output C:/Temp/scenarios/candidate.json --report C:/Temp/scenarios/check.json
   ```

3. 후보 버전의 3D 화면에서 **파일 불러오기**로 호환 사본을 열고 배치·카메라·시점을 확인한다. 검증한 사본의 장면 지문을 Windows 릴리스 웹 패키지의 `scene-version.json`과 대조한다.
4. 운영 반영 시 원본은 보존하고 호환 사본을 **새 시나리오**로 등록한다. 태그를 찍기 전에 `POST /api/v1/scenarios`로 검증한 JSON과 해당 장면의 PNG 미리보기를 `simulation`에 등록한다. 같은 등록을 재시도할 때는 같은 멱등 키를 사용한다. 새 ID·지문과 다시 조회한 내용을 사본과 대조한다. 가상 카메라가 있으면 새 시나리오의 카메라 목록도 확인한다. [시나리오 API §3.6](../../outputs/09_API명세서.md#36-3d-시나리오-저장미리보기-목록)

#### 공개 사이트가 읽기 전용일 때의 운영자 등록

위 1~3단계를 마친 운영자는 원본의 `scenario_id`, 호환 JSON, 그 장면에서 캡처한 PNG를 준비한다. 아래 명령은 로컬에서 제출할 묶음의 SHA-256을 계산한다. `--bucket`을 추가하면 서울 리전의 `firelane` AWS 프로필로 제출한다. 버킷 이름은 운영 Terraform이 참조하는 비공개 미디어 버킷을 사용한다.

```powershell
uv run --locked --extra api python infra/ecs/release/submit_scenario.py --source-id $sourceId --document $document --thumbnail $thumbnail
uv run --locked --extra api python infra/ecs/release/submit_scenario.py --source-id $sourceId --document $document --thumbnail $thumbnail --bucket $mediaBucket
aws stepfunctions describe-execution --execution-arn $executionArn --profile firelane --region ap-northeast-2 --query status
```

두 번째 명령이 출력한 실행 ARN을 `$executionArn`에 넣는다. Terraform 출력 `scenario_registration_operator_policy`에는 지정 운영자에게 필요한 S3 조건부 업로드, 해당 Step Functions 실행·상태 조회 권한이 들어 있다. 등록 작업은 묶음의 지문을 대조하고, 작업 정의에 고정된 운영 API 이미지에서 `simulation` 시나리오를 등록하고 다시 읽는다. 가상 카메라가 들어간 사본은 카메라 등록도 필요해서 이 작업이 저장 전에 중단한다. 호출자는 AWS의 `StartExecution` 기록에서, 새 시나리오 ID와 API 작업 주체는 전용 CloudWatch 로그에서 확인한다. 같은 파일로 재시도하면 같은 멱등 키를 사용한다.

작업이 `SUCCEEDED`이면 공개 보관함에서 새 ID의 문서·미리보기와 기존 목록을 확인한다. 실패한 실행은 전용 로그 `/firelane/main/scenario-registration`를 확인한다. 썸네일 생성 후 DB 저장이 실패해 보상 삭제가 필요한 경우에는 기존 저장소 장부의 실패 기록을 따라 별도로 처리한다. [제출 도구](../ecs/release/submit_scenario.py) · [등록 작업의 권한과 네트워크](../ecs/service/scenario_registration.tf)

운영 보관함에 저장본이 있으면 배포 작업은 새 지문에 맞는 항목이 한 개 이상 있는지 **새 서비스 태스크 정의 등록 전** 확인한다. 운영 도메인의 장면과 API 목록은 교체 후에도 다시 검사한다. [배포 코드](../ecs/release/deploy.py)

이미지 빌드 중 하나가 실패하면 ECS는 기존 버전을 계속 제공한다. 실패한 실행을 GitHub에서 재실행하면 이미 올라간 이미지의 Git 커밋·버전 라벨을 확인하고 남은 작업을 진행한다. ECR의 운영 태그는 덮어쓸 수 없다. 실행 중인 서비스보다 낮은 버전의 재배포는 거부한다.

ECS는 새 태스크의 상태 검사가 실패하면 이전 정상 배포로 복구한다. 배포 스크립트도 실제 태스크와 운영 HTTPS를 확인하고, 검사가 실패하면 이전 리비전으로 복구를 요청한 뒤 상태를 확인한다. GitHub 실행 로그에서 복구 결과를 확인하고 원인을 수정한 후 재시도한다. [태그 이벤트](../../.github/workflows/ecs-main-tag.yml) · [배포 작업](../../.github/workflows/ecs-main-release.yml) · [검증·복구 코드](../ecs/release/deploy.py)

### AWS 연결

GitHub에는 기존 저장소 변수 `AWS_DEPLOY_ACCOUNT_ID`를 사용한다. AWS는 저장소의 버전 태그와 보호된 main에 있는 재사용 워크플로가 일치할 때만 `firelane-github-main-release` 역할의 임시 권한을 발급한다. 개발 역할과 운영 역할은 별도로 관리한다. 서비스 주소는 [운영 GIS](https://firelane.co.kr/)와 [3D 보관함](https://firelane.co.kr/scene3d/integrated/)이다.

### ECS 인프라 변경

1. 운영 프로필 `firelane`로 로그인하고 `TF_VAR_aws_account_id`에 팀이 확인한 운영 AWS 계정 번호를 설정한다. 공용 S3 backend 설정 파일의 경로를 사용해 `infra/ecs/service/`에서 `terraform init -backend-config="<backend.hcl 경로>" -backend-config="key=main/service.tfstate"`를 실행한다.
2. 실행 중인 GitHub 운영 태그 배포가 끝난 뒤 `terraform plan`으로 변경 범위를 검토한다. 인프라를 적용하는 동안 운영 태그 배포를 시작하지 않는다. 새 릴리스나 롤백이 생기면 계획을 다시 만든다.
3. Terraform은 서비스가 실제 사용하는 태스크 리비전에서 두 이미지 digest를 읽는다. 환경 변수, 헬스체크, 메모리 등 실행 설정을 변경할 때도 이 이미지를 이어 쓴다. 최신 ACTIVE 리비전이 서비스와 다르면 적용을 중단한다. 실패한 배포가 롤백된 경우 서비스와 작업 이력을 확인하고 미사용 리비전을 정리하거나 후속 태그가 정상 배포된 뒤 다시 계획한다.
4. 서비스가 없는 빈 클러스터에 최초 구성할 때만 `bootstrap_image_digests`에 검증된 `api`, `web`의 ECR digest를 제공하고, 성공하면 해당 입력을 제거한다. 기존 서비스가 있으면 현재 서비스에서 읽는 기본 동작을 사용한다.

[서비스 구성](../ecs/service/service.tf) · [운영 배포 역할](../ecs/service/release_iam.tf) · [서울 RDS 공개 CA](https://truststore.pki.rds.amazonaws.com/ap-northeast-2/ap-northeast-2-bundle.pem)

## 선택형 AI Docker 실행환경 준비

공통 API와 같은 컨테이너에서 기존 AI 자식 프로세스와 Node 폭 계산기를 실행할 수 있도록 `infra/api/Dockerfile`의 `api-ai` 빌드 대상을 추가했다. 기본 API와 AI는 같은 고정 이미지의 Python 3.12.15를 쓰고, AI 패키지(torch 2.5.1+cpu·transformers 4.57.3)는 `/opt/ai-python`에 분리한다. Node 24와 기존 계산 도구를 함께 넣으며, AI 패키지 목록은 `infra/api/requirements-ai.txt`에 고정한다. 일반 API 빌드는 AI 의존성을 포함하지 않는다.

모델은 [기존 사진 분석 환경 안내](../../web/DETAILS.md#로컬-사진-ai-분석)의 검증된 세 파일을 재사용한다. 아래 모델 경로를 실제 폴더로 지정하고 Linux 컨테이너를 사용하는 Docker Desktop에서 실행한다. Compose는 모델을 읽기 전용으로 연결하며 없는 호스트 폴더를 자동 생성하지 않는다. 사진·모델·인증 파일은 이미지에 넣지 않는다.

```powershell
$env:FIRELANE_AI_MODEL_DIR = Join-Path $env:LOCALAPPDATA 'FireLane\models\segformer-b2-cityscapes'
docker compose -f docker-compose.yml -f infra/api/compose.ai.yml --profile api build api
```

빌드 뒤에는 실제 마스킹한 사진 한 장으로 기존 분할→Node 폭 계산→결과 계약→작업자 종료를 확인한다. 다음 `$aiCheckPhoto`를 사용 허용된 사진의 절대 경로로 바꾼다. 이 명령은 API·DB를 켜거나 S3에 파일을 저장하지 않으며 네트워크 없이 실행한다. CPU 4개·메모리 4 GiB와 스레드 환경값은 앞선 한 장 시험의 조건이며 동시 부하의 운영값은 아니다.

```powershell
$aiCheckPhoto = 'C:\사진\마스킹한사진.png'
docker run --rm --init --pull=never --network none --read-only `
  --tmpfs /tmp:rw,nosuid,nodev,size=256m `
  --cap-drop ALL --security-opt no-new-privileges `
  --cpus 4 --memory 4g --memory-swap 4g `
  --env OMP_NUM_THREADS=4 --env MKL_NUM_THREADS=4 `
  --mount "type=bind,src=$env:FIRELANE_AI_MODEL_DIR,dst=/model,readonly" `
  --mount "type=bind,src=$aiCheckPhoto,dst=/photo/input.png,readonly" `
  firelane-api-ai:local python tools/check_ai_runtime.py --photo /photo/input.png
```

`status=ok`, `check=ai_runtime_only`, `worker_closed=true`는 실행환경 검사 결과다. 같은 사진 위치의 환산 기준 폭을 확인하지 못했다면 `--reference-width-m`을 생략한다. 이때 `width_status=unavailable`, `reference_width_m=null`, `width_m=null`은 미터 폭을 만들지 않은 정상 결과이며 실행환경 실패나 통행 불가 판정이 아니다. 확인한 GIS 기준 폭이 있을 때만 해당 옵션을 추가하며 독립 검증 정답 폭을 환산 입력으로 넣지 않는다.

API 실행이 필요하면 위의 토큰·DB·마이그레이션·대기 상한을 준비한 뒤 같은 두 `-f`로 `up -d --no-build api`를 실행한다. `api-ai` 이미지는 모델 준비 검사를 자동으로 연결한다. 인증된 `/api/v1/health` 요청 때 AI Python에서 고정 모델 파일을 검증하고 메모리의 합성 RGB 32×32 이미지로 기존 추론 함수를 실제 실행한다. 성공하면 `model=ready`, 모델 누락·실행 실패·시간 초과이면 `model=unavailable`이다. 사진이나 결과를 저장하지 않으며 검사 프로세스는 종료한다. 시간 초과면 실행기가 띄운 실제 검사 Python까지 함께 끝낸다.

같은 모델을 health 조회마다 다시 읽지 않도록 성공·실패 결과를 검사 완료 후 30초 동안 재사용한다. 따라서 모델 파일이나 실행환경이 바뀌어도 상태 반영이 최대 30초 늦을 수 있다. 첫 요청과 캐시 만료 뒤 요청에서 모델 검사 한 번의 대기 상한은 30초다. 이는 로컬 준비 점검값이며 분석 요청의 10초 KPI가 아니다. 검사가 끝나면 모델을 메모리에 유지하지 않으므로 다음 사진 분석은 별도로 모델을 준비한다. 합성 이미지의 성공은 모델 실행 가능 여부만 뜻하며 사진 정확도나 통행 판정의 증거가 아니다.

CLI에서 별도로 연결할 때는 `--model-health-check` 또는 `FIRELANE_MODEL_HEALTH_CHECK`에 검사 스크립트 경로를 지정하고 `FIRE_LANE_SEGMENT_PYTHON`과 `FIRE_LANE_SEGFORMER_MODEL`도 준비한다. 명령 인자가 환경변수보다 우선하며, 검사 연결을 선택했는데 필수 경로 설정이 비어 있으면 API 시작을 거부한다. `api-ai` 이미지는 이 세 경로와 AI Python의 공통 계약 모듈을 포함한다. PC의 별도 AI Python에는 저장소 패키지를 설치하지 않아도 된다. 검사 스크립트가 저장소의 `src/contracts/model_readiness.py`를 직접 읽는다. API와 EC2 배포 검사는 실행 중인 릴리스의 같은 준비 검사기를 사용한다. 선택한 작업자 폴더에 폭 계산기가 있고 일반 B2 분석에 필요한 Python 모듈을 그 폴더에서 불러올 수 있어야 모델 추론 준비 검사를 통과할 수 있다. 일반 API 이미지·기본 PC 실행은 이 검사를 설정하지 않으면 `model=unknown`을 유지한다.

사진 등록·분석 작업 라우터는 연결했지만 health의 `worker=unknown`은 별도 작업자 준비 상태를 나타내므로 전체 health는 계속 503일 수 있다. 이 절의 이미지·모델 점검만으로 실제 사진 분석·GIS 표시의 통합 실행이나 AWS 배포 완료를 증명하지 않는다. 현재 구현·실제 실행 여부는 [MASTER §19](../../docs/MASTER.md#19-영상판정-인터페이스), 실행환경 선택 이유는 DECISIONS §304을 따른다.

## Docker API에 S3 설정 추가

`infra/api/compose.storage.yml`은 기존 API에 S3 설정과 임시 인증 파일만 추가한다. 기본 Compose 명령은 S3 없이 사용할 수 있다. 추가 파일을 선택하면 설정 누락·인증 실패 시 API가 멈추며 자동 재시작을 반복하지 않는다. 서비스 시작부터 STS 계정 확인을 위해 AWS에 접속하므로 아래 실행은 **실제 계정·버킷·제한 역할 확인을 마친 뒤** 수행한다.

먼저 `.secrets/storage.json`을 위 표대로 완성한다. JSON의 `profile_name`은 PC에서 준비한 제한 역할 프로필 이름과 같아야 한다. 다음 PowerShell은 그 프로필의 임시 키만 `.secrets/aws_storage_credentials`에 저장한다. 인공지능사관학교 로그인 프로필 전체나 기존 다른 계정의 프로필을 복사하지 않는다. [AWS CLI의 export-credentials](https://docs.aws.amazon.com/cli/latest/reference/configure/export-credentials.html) 결과는 변수로 받고 화면에 출력하지 않는다.

```powershell
# 저장소 루트에서 실행. 사전에 AWS 로그인·계정·제한 역할 확인 필요.
$storageProfile = (Get-Content -LiteralPath .secrets/storage.json -Raw | ConvertFrom-Json).profile_name
if ($storageProfile -notmatch '^[A-Za-z0-9_.-]+$') { throw "AWS 프로필 이름을 확인하세요." }
try {
    $credentialOutput = aws configure export-credentials --profile $storageProfile --format process 2>$null
    if ($LASTEXITCODE -ne 0) { throw "임시 인증을 가져오지 못했습니다. 로그인과 역할을 확인하세요." }
    $temporaryCredentials = ($credentialOutput -join "`n") | ConvertFrom-Json
    foreach ($field in @('AccessKeyId', 'SecretAccessKey', 'SessionToken', 'Expiration')) {
        if ([string]::IsNullOrWhiteSpace($temporaryCredentials.$field)) { throw "임시 인증 항목이 부족합니다." }
    }
    $credentialExpires = [DateTimeOffset]::Parse($temporaryCredentials.Expiration)
    if ($credentialExpires -le [DateTimeOffset]::UtcNow) { throw "이미 만료된 임시 인증입니다." }
    $credentialLines = @(
        "[$storageProfile]",
        "aws_access_key_id = $($temporaryCredentials.AccessKeyId)",
        "aws_secret_access_key = $($temporaryCredentials.SecretAccessKey)",
        "aws_session_token = $($temporaryCredentials.SessionToken)"
    )
    $credentialPath = Join-Path (Resolve-Path -LiteralPath .secrets).Path 'aws_storage_credentials'
    [IO.File]::WriteAllText($credentialPath, ($credentialLines -join "`n") + "`n", [Text.UTF8Encoding]::new($false))
    Write-Host "임시 인증 파일 준비 완료. 만료: $($credentialExpires.ToUniversalTime().ToString('u'))"
} finally {
    $credentialOutput = $null
    $temporaryCredentials = $null
    $credentialLines = $null
}
```

이 파일은 Git 제외 대상인 `.secrets`에 두며, 키 값은 공유하거나 커밋하지 않는다. 파일로 내보낸 인증은 자동 갱신되지 않는다. 만료되면 호스트에서 다시 인증·내보내기한 뒤 같은 두 Compose 파일로 API를 재생성한다. 파일은 읽기 전용으로 연결하고, 컨테이너에는 호스트의 AWS 설정·로그인 캐시를 제공하지 않는다. EC2의 서버 역할 인증은 아래 절을 따른다.

```powershell
$env:FIRELANE_API_IDEMPOTENCY_WAIT_MS = "1000" # 로컬 시험값
docker compose -f docker-compose.yml -f infra/api/compose.storage.yml --profile api config --quiet
docker compose -f docker-compose.yml -f infra/api/compose.storage.yml --profile api up -d --build api
# 토큰·S3 설정·임시 인증 파일을 갱신한 뒤에는 DB를 건드리지 않고 API만 재생성
docker compose -f docker-compose.yml -f infra/api/compose.storage.yml --profile api up -d --no-deps --force-recreate api
```

상대 경로는 [첫 번째 Compose 파일의 폴더 기준](https://docs.docker.com/compose/how-tos/multiple-compose-files/merge/)이므로 루트 파일을 먼저 지정한다. `config --quiet`는 구성 검사만 하며, 파일의 존재·실제 인증·버킷 권한은 증명하지 않는다. 기본 명령으로 API를 재생성하면 S3 추가 구성이 빠지므로 S3 시험 중에는 두 `-f`를 유지한다. S3 추가 구성을 사용하면 `storage` health는 실제 버킷 접근 결과를 보고한다. 사진 API·마스킹 정책의 미완료 상태는 유지한다.

시험을 끝낼 때는 API를 멈추고 내보낸 파일을 제거한다. DB 자료와 S3 설정 파일은 유지한다.

```powershell
docker compose -f docker-compose.yml -f infra/api/compose.storage.yml --profile api stop api
Remove-Item -LiteralPath .secrets/aws_storage_credentials
```

호스트의 `aws logout`은 로그인 캐시를 지우는 동작이다. 내보낸 파일 삭제나 이미 발급된 임시 키의 즉시 AWS 측 폐기를 대신하지 않는다.

2026-10-19 실제 제한 역할의 임시 인증으로 API 시작과 컨테이너 내부의 43바이트 합성 manifest 저장·크기/해시/내용 조회·삭제를 확인했다. 무인증 health는 401, 시험 토큰을 사용하면 API/DB는 ready이고 storage/worker/model은 unknown인 503이었다. 시험 토큰 설정을 원복하고 API·DB를 원래 중지 상태로 돌렸으며 내보낸 인증 파일은 제거했다. 버킷의 파일은 0개다. 현재 PC의 `.secrets/storage.json`은 이번 시험용으로 사진 69바이트·manifest 43바이트, 연결/읽기 5초/30초·총 2회로 설정했다. 실제 사진이나 운영에 쓸 상한이 아니며 #243 측정 후 별도로 정한다. 사진 HTTP API와 DB 장부를 연결한 파일 시험은 이번 확인에 포함하지 않는다.

2026-10-20 최신 API 이미지를 빌드하고 위 선택형 Compose로 실행한 뒤, 조회 전용 시험 토큰으로 실제 health 요청을 확인했다. API·DB·S3는 `ready`, 미연결 worker/model은 `unknown`이며 전체 HTTP 503이었다. 사진 API·AI 분석 통합을 뜻하지 않는다. 시험 토큰 설정과 클라이언트 토큰 파일·S3 임시 인증 파일을 정리하고 API·DB를 원래 중지 상태로 돌렸으며 기존 DB 볼륨을 보존했다. EC2는 중지 상태를 유지했다.

별도 시험 DB와 실제 S3를 함께 사용하는 공통 저장 검사는 합성 manifest로 **3개 통과**했다. 정상 장부 연결, 같은 요청의 중복 저장 방지, 실제 DB 제약 오류 뒤 S3 자동 삭제·실패 기록·같은 키 재시도를 확인했다. 프로세스 내부 시험 라우터를 사용했으며 정식 사진 API 검증은 아니다. [실행 범위와 기록](../../infra/s3-test/DETAILS.md#공통-db-장부와-실제-s3-통합-시험)을 참고한다.

## 로컬 API에서 S3와 모델 준비 검사를 함께 실행

이 절은 통합 변경이 반영된 저장소 루트에서 실행한다. 앞 절의 기존 DB 계정·마이그레이션·DB 비밀번호·API 토큰, 완성한 `.secrets/storage.json`, 제한 역할에서 내보낸 유효한 `.secrets/aws_storage_credentials`와 실제 모델 세 파일을 먼저 준비한다. 비밀 파일 내용은 출력하지 않는다. 분리 작업폴더에는 원본의 비밀 설정이 자동으로 복사되지 않으므로 코드 통합만으로 실행 준비가 끝난 것은 아니다. S3 설정을 사용하면 시작 시 STS, health 요청 시 실제 버킷 조회가 발생한다.

아래 `-p fire-lane`은 기존 로컬 Compose 프로젝트와 DB 볼륨을 계속 사용하는 이름이다. 다른 PC는 이미 사용 중인 프로젝트 이름을 확인해 맞춘다. 원본 폴더와 분리 작업폴더에서 같은 프로젝트를 동시에 실행하지 않는다. 세 Compose 파일을 모든 명령에 같은 순서로 지정해야 S3와 AI 설정이 함께 유지된다.

```powershell
$env:FIRELANE_AI_MODEL_DIR = Join-Path $env:LOCALAPPDATA 'FireLane\models\segformer-b2-cityscapes'
$env:FIRELANE_API_IDEMPOTENCY_WAIT_MS = "1000" # 기존 로컬 시험값. 운영값은 별도 확정
docker compose -p fire-lane -f docker-compose.yml -f infra/api/compose.storage.yml -f infra/api/compose.ai.yml --profile api config --quiet
if ($LASTEXITCODE -ne 0) { throw "Compose 설정을 확인하세요." }
docker compose -p fire-lane -f docker-compose.yml -f infra/api/compose.storage.yml -f infra/api/compose.ai.yml --profile api build api
if ($LASTEXITCODE -ne 0) { throw "API 이미지 빌드 결과를 확인하세요." }
docker compose -p fire-lane -f docker-compose.yml -f infra/api/compose.storage.yml -f infra/api/compose.ai.yml --profile api up -d --no-build api
```

`config --quiet`는 파일 조합만 검사하며 인증·DB·버킷·모델 실행 성공을 증명하지 않는다. 실행 뒤 유효한 조회 토큰과 데이터셋 헤더로 `/api/v1/health`를 확인한다. 네 구성이 준비되면 `api/db/storage/model: ready`, 아직 연결하지 않은 `worker: unknown`, 전체 HTTP 503이 기대 결과다. 실패 원인은 같은 요청 번호의 감사 로그에서 확인한다. 2026-10-21 통합 이미지의 실제 HTTP·임시 PostgreSQL·모델 연결과 실패 후 복구를 확인했다. 이어 기존 제한 역할과 실제 S3를 연결해 합성 파일 저장·조회, DB 장부와 재전송, 실제 DB 제약 오류 뒤 S3 보상 삭제·재시도를 확인했다. 시험 객체 4개와 임시 서버·인증 파일은 정리했다. 사진 등록 API·승인 정책·분석 작업자 연결이나 EC2 통합 배포를 확인한 것은 아니다. 검사 범위는 [MASTER §19](../../docs/MASTER.md#19-영상판정-인터페이스)에 기록하며, 사진 등록·분석 작업 저장·GIS 표시까지의 통합은 기능 담당자와 이어서 확인한다.

## EC2 시험용 코드·이미지 버전

2026-10-21 실제 S3 시험에 사용한 API·AI 이미지를 `firelane-api-ai:ec2-trial-20261021-95d94476736d`로 고정했다. PC의 `%TEMP%\firelane-ec2-trial-20261021-95d94476736d`에 코드·설정 110개를 담은 `source.tar.gz`, Docker 내보내기 `image.tar`, 파일 목록·기준 커밋·이미지 정보를 담은 `manifest.json`, 무결성 확인용 `SHA256SUMS`를 보관한다. 이미지 내부와 소스의 해시 비교 171개, 내보낸 이미지의 계층 20개 검증을 통과했다.

이 묶음은 아직 커밋하지 않은 시험 버전이다. 다음 서버 배포부터는 [MASTER §12-8](../../docs/MASTER.md#12-8-배포)의 서버 배포 기준(DECISIONS §314)에 따라 커밋 SHA로 올린다. 비밀번호·AWS 인증정보·모델·사진/영상·전체 GIS 화면 자료·DB 데이터는 포함하지 않는다. 서버에서는 전송 파일의 해시를 확인하고 이미지를 등록한 뒤 위 태그를 조회해 사용한다. Docker Desktop의 이미지 인덱스 ID와 EC2의 실행 이미지 ID는 다를 수 있으며, 두 지문은 manifest에 구분했다. 현재 Compose 기본 태그 대신 아래 시험 설정의 고정 태그를 선택한다. 모델·서버 설정·DB 초기화 절차와 실제 EC2 시험 결과는 아래를 따른다. 기능 API·worker·전체 GIS 연결과 운영 배포는 미완료다.

## EC2 시험 설정과 DB 초기화 순서

이 절은 위 고정 버전의 **API·DB·S3·모델 준비 상태 시험**이다. 기능 API·worker와 전체 GIS/3D 웹 제공은 포함하지 않는다. 서버 실행 전 기존 서비스·15432/8001 포트·`firelane-ec2-trial_postgres_data` 볼륨을 확인한다. 기존 DB가 있으면 비밀번호를 새로 만들거나 볼륨을 초기화하지 않고 기존 설정을 확인한다. 재실행할 때도 Compose 설치·현재 서버 상태·자동 중지 예약을 확인한다. 앞선 부팅의 중지 예약이 유지된다고 가정하지 않는다.

PC의 `%TEMP%\firelane-ec2-settings-20261021-95d94476736d`에 비밀 없는 설정과 모델 전달 파일을 준비했다. 서버 기준 폴더는 `/opt/firelane/ec2-trial-20261021-95d94476736d`이고 고정 소스는 그 안의 `code/`에 둔다. 기존 코드/이미지 묶음을 덮어쓰지 않고 각 묶음의 SHA256SUMS와 manifest를 먼저 확인한다. 체크섬 목록의 Windows CRLF는 원본을 고치지 않고 Linux에서 `sed 's/\r$//' SHA256SUMS | sha256sum -c -`로 읽는다. 압축 해제 뒤에는 관리 사용자와 컨테이너 UID/GID 10001이 code/model의 디렉터리에 접근하고 파일을 읽을 수 있는지 확인한다. 비밀 파일은 아래의 제한된 권한을 따로 적용한다.

| 준비 파일 | 서버에서 둘 위치·역할 |
| --- | --- |
| `trial.env` | `code/.env`. 프로젝트 이름, 고정 이미지 태그, 모델 절대 경로, 시험 대기값 1000ms. 비밀값 없음 |
| `compose.trial.yml` | `code/infra/api/compose.trial.yml`. 기존 EC2+AI 구성의 이미지 선택만 덮고 자동 다운로드를 막음 |
| `storage.ec2.json` | `code/.secrets/storage.ec2.json`. 기존 계정·서울 버킷, `profile_name:null`의 역할 인증 |
| `model.tar.gz` | 서버 기준 폴더에서 해제해 `model/`에 고정 모델 파일 3개 배치. 총 14,904,212바이트 |

S3 연결 3초·읽기 5초·총 2회·사진/manifest 각각 1024바이트는 앞선 작은 합성 파일 시험값이다. 실제 사진 업로드 상한이나 운영 설정을 확정한 것이 아니다. 모델 내용·소스·이미지는 앞선 검증본과 같으며 이번에 새로 빌드하지 않는다.

실제 첫 기동 때 서버에서 DB 비밀번호 4개를 새로 만들고, 조회용 `simulation` viewer 토큰에 명시적인 UTC 만료시각을 지정한다. DB 파일 형식은 MASTER §18-9, 토큰 형식은 위 공통 API 안내를 따른다. Windows에서 만들더라도 비밀번호·쉘에서 읽는 `.env`는 UTF-8 BOM 없이 LF로 저장한다. Linux의 비밀 폴더는 `root:10001`·750, 파일은 `root:10001`·640처럼 컨테이너 UID/GID 10001이 읽을 수 있게 제한한다. API에는 기존대로 API 계정 비밀번호·토큰·S3 설정만 연결하며, 관리자/마이그레이션/조회 계정 파일이나 PC AWS 자격증명을 전달하지 않는다. 토큰 원문은 API 설정에 넣지 않고 지문만 저장한다.

아래는 **EC2의 Bash**에서 파일 배치·비밀 설정·이미지 등록을 마친 뒤 `code/`에서 실행할 순서다. 첫 `version`이 실패하면 중단하고 Compose 설치부터 준비한다. `--no-build`는 고정한 이미지를 다시 만들지 않게 한다.

```bash
set -eu
sudo docker compose version
set -a
. ./.env
set +a
sudo docker image inspect "$FIRELANE_API_AI_IMAGE" --format '{{.Id}}'
dc=(sudo docker compose --env-file .env
    -f docker-compose.yml -f infra/api/compose.ec2.yml
    -f infra/api/compose.ai.yml -f infra/api/compose.trial.yml --profile api)
"${dc[@]}" config --quiet
"${dc[@]}" up -d --no-build --wait db

# 기존 DB 도구는 127.0.0.1:15432에 접속하므로 Linux 관리 컨테이너만 host network를 쓴다.
admin_mounts=(
    --mount "type=bind,src=$PWD/tools,dst=/work/tools,readonly"
    --mount "type=bind,src=$PWD/migrations,dst=/work/migrations,readonly"
    --mount "type=bind,src=$PWD/alembic.ini,dst=/work/alembic.ini,readonly")
for name in postgres_admin_password.txt postgres_migration_password.txt postgres_api_password.txt postgres_readonly_password.txt; do
    admin_mounts+=(--mount "type=bind,src=$PWD/.secrets/$name,dst=/work/.secrets/$name,readonly")
done
sudo docker run --rm --pull=never --network host --read-only --user 10001:10001 \
    --cap-drop ALL --security-opt no-new-privileges \
    --tmpfs /tmp:rw,nosuid,nodev,size=64m --workdir /work \
    "${admin_mounts[@]}" "$FIRELANE_API_AI_IMAGE" sh -eu -c '
        python -B tools/db_bootstrap.py
        python -B -m alembic -c alembic.ini upgrade head
        python -B tools/db_check_privileges.py
    '
"${dc[@]}" up -d --no-build api
"${dc[@]}" ps
```

세 DB 명령이 모두 통과한 뒤에만 API를 시작한다. API는 EC2 역할로 STS에 접속하며 유효한 토큰의 health 요청은 실제 S3·DB·모델을 확인한다. 정상 준비의 기대값은 `api/db/storage/model=ready`, 미연결 `worker=unknown`, 전체 HTTP 503이다. API·DB의 loopback 포트는 유지하며 외부 확인은 기존 SSH 연결의 터널을 사용한다. 전체 웹 자료가 없는 현재 묶음으로 `web`까지 기동했다고 보고하지 않는다.

2026-10-21 실제 Compose 해석의 신규 검사 3개와 관련 기존 검사 총 19개를 통과했다. 외부 연결·호스트 포트 공개 없는 신규 임시 PostgreSQL에서 고정 이미지의 위 DB 도구·마이그레이션을 실행해 권한 검사 128개와 bootstrap 재실행을 통과했다. 이 로컬 예행은 같은 네트워크 공간의 loopback을 공유하고 SCRAM 인증을 명시해 검사했으며 시험 컨테이너·비밀번호를 정리했다. 그 단계에서는 AWS 전송·EC2 기동·서버 비밀 발급·서버 DB 초기화를 하지 않았다.

이어 같은 날 기존 EC2에서 Compose 5.2.0·고정 이미지·코드 110개·모델 3개의 지문을 확인하고 위 DB 초기화와 권한 검사 128개를 통과했다. API·DB의 loopback 실행과 EC2 역할 인증, 실제 health의 무인증 401·다른 데이터셋 403·정상 simulation 503을 확인했다. 정상 상태는 api/db/storage/model=ready·worker=unknown이다. 30초 안의 정상 조회 두 번에 모델 검사 로그는 한 번만 남았고 응답의 요청 번호와 감사 로그가 일치했다. 첫 조회 3.594초·재조회 0.047초는 준비 상태 검사 시간이며 사진 분석 성능이 아니다. 이번 S3 검사는 HeadBucket 접근까지이며 파일 저장·삭제 검증으로 보고하지 않는다.

API 재시작과 DB 컨테이너 재생성 뒤 합성 행·생성시각 보존, DB 중단 시 실패 로그와 재시작 뒤 복구를 확인했다. 시험 행은 정확히 제거하고 토큰 회수 뒤 401·평문 제거를 확인했다. API·DB와 SSH 터널을 종료한 뒤 EC2 stopped와 암호화된 기존 30 GiB EBS 보존을 확인했다. 다음 실행은 기존 DB 비밀번호·볼륨·배포 파일을 유지하고 새 만료 토큰을 준비해 Compose로 API·DB를 시작한다. 폐기한 토큰은 재사용하지 않는다. 상세 근거는 MASTER §19에 있다. 같은 날 오후 기존 EC2의 DB 백업·격리 복원 대조와 서버 재부팅 뒤 DB 자동 기동·내용 보존을 확인하고 서버를 다시 중지했다([MASTER §18-9](../../docs/MASTER.md#18-9-db-확장)). 기능 API·worker·전체 GIS·외부 공개 연결은 미검증이다.

## EC2 API의 S3 역할 연결

`infra/ec2-ai-test`의 Terraform은 인프라 담당(김재웅)만 실행한다. 원격 state 저장소가 없어 현재 서버의 state는 담당자 PC에만 있다. 다른 PC에서 `terraform apply`하면 기존 서버를 관리하지 못하고 같은 이름의 서버·역할·보안그룹이 한 벌 더 생겨 비용이 든다. 위 시험 이미지·설정 묶음도 담당자 PC의 OS 임시 폴더에만 있다. 기능 담당자는 PC의 로컬 Compose로 연결을 확인하고 EC2가 필요하면 담당자에게 요청한다.

`aws_instance`에는 `prevent_destroy`를 두었다. 서버를 교체하면 DB 볼륨과 서버 백업이 있는 루트 디스크(`delete_on_termination=true`)도 지워지므로 교체·삭제 계획은 적용 전 plan 단계에서 오류로 멈춘다. 서버를 실제로 폐기할 때만 이 보호를 지우는 변경을 따로 검토한다. `bootstrap.sh`는 docker·awscli만 설치하므로 새 서버에는 Compose 플러그인을 따로 준비해야 한다.

이 절은 Linux EC2용이다. `infra/ec2-ai-test`의 `storage_bucket_name`에 승인한 기존 버킷 이름을 지정하면 서버 역할에 버킷 상태 확인과 실제·가상 `photo`/`manifest` 네 경로의 저장·조회·삭제 권한을 추가한다. 기본값 `null`은 S3 권한 없이 기존 설정을 유지한다. 이번 계정의 버킷 선택은 Git 제외 `storage.auto.tfvars.json`에 기록했으며 기존 SSH 설정은 보존했다.

2026-10-27 복구에서는 EXP-20261027-09의 경로 근거 저장 권한 부족에 따른 503 이후 `SimulationRouteEvidence`로 `simulation/evidence/*`의 Get/Put/Delete만 추가했고 `real/evidence/*`는 허용하지 않았으며, 최종 Terraform 계획은 변경 없음이지만 사용자의 조회 검사 선택으로 경로 POST 재검증은 미실행이다.

EC2 컨테이너는 [서버 역할의 임시 인증정보](https://docs.aws.amazon.com/boto3/latest/guide/credentials.html#iam-roles)를 사용한다. `infra/api/storage.ec2.example.json`을 `.secrets/storage.ec2.json`으로 복사하고 계정·버킷·제한값을 채운다. `profile_name`은 명시적으로 `null`이며, 다른 필수값 누락·미정 제한값은 기존처럼 시작 오류다. PC의 AWS 키 파일을 복사하지 않는다. DB 계정·마이그레이션·API 토큰과 운영값 준비는 기존 실행 절차를 따른다.

아래 명령은 구성 검사만 하며 서비스를 시작하지 않는다. S3 역할 연결에는 루트 Compose와 EC2용 파일을 사용하고 PC용 `compose.storage.yml`을 함께 지정하지 않는다. EC2에서 AI도 연결할 때는 서버의 실제 모델 경로를 준비한 뒤 `compose.ai.yml`을 추가하며, 위 고정 시험 버전은 그 뒤에 `compose.trial.yml`을 지정한다. EC2용 구성과 PC용 S3 구성을 혼합하면 인증 파일·IMDS 설정이 충돌하므로 함께 사용하지 않는다. API·DB·S3·모델 준비 상태의 EC2 시험과 기능 API·worker·전체 GIS 연결 검증을 구분한다.

```bash
docker compose -f docker-compose.yml -f infra/api/compose.ec2.yml --profile api config --quiet
```

EC2용 파일은 AWS 인증·설정 파일 경로를 `/dev/null`로 두고 IMDSv2로 역할을 읽는다. 버킷을 연결할 때 Terraform이 metadata 응답의 hop limit을 2로 설정한다([AWS 컨테이너 안내](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instancedata-data-retrieval.html#instancedata-data-retrieval-considerations)). 이 권한은 EC2 단위이며 API 컨테이너만의 인증 격리를 뜻하지 않는다. 같은 서버의 호스트·다른 컨테이너도 역할에 접근할 수 있어 버킷과 파일 경로를 제한한다.

현재 AWS provider 6.69.1은 중지 중 회수된 공인 IP를 `associate_public_ip_address=false`로 읽어 기존 `true` 설정과의 차이로 EC2 교체를 계획할 수 있다. 이 계획은 위 `prevent_destroy` 때문에 plan 단계에서 오류로 멈춘다. 교체하지 않고 기존 서버를 시작해 공인 IP 연결을 확인한 뒤 **새 계획**을 만든다. `bootstrap.sh`는 서버의 `user_data` 바이트 그대로라 줄바꿈 하나만 바꿔도 서버 교체가 계획되므로 `tools/encoding_check.py`가 SHA-256으로 고정한다(DECISIONS §313). 변경 범위와 기존 인스턴스·디스크 보존을 확인하며 자세한 원인·실제 적용은 MASTER §12-8과 DECISIONS §303을 따른다.

2026-10-20 기존 EC2의 API 이미지 안에서 개인 인증 파일 없이 `iam-role` 인증과 버킷 접근을 확인했다. 합성 PNG·JSON 4개의 저장·조회·삭제와 금지 경로 거부를 검증했고 실제 사진 승인 관문은 그대로 차단됐다. 시험값은 연결 3초·읽기 5초·총 2회, 파일 종류별 1,024바이트이며 운영 기본값이 아니다. 시험 객체·컨테이너·서버 작업 폴더를 정리한 뒤 EC2를 중지했다. 정식 사진 HTTP API·DB·웹의 EC2 통합 배포 시험은 아니다.

## EC2 API 로그를 CloudWatch에 쌓기

EC2의 API 컨테이너 로그는 도커 로그와 함께 CloudWatch 로그 그룹 `/firelane/ai-test/api`에도 쌓인다(DECISIONS §429, [#462](https://github.com/woongtopia/fire-lane/issues/462)). 도커 로그는 배포로 컨테이너가 바뀌면 사라지고 볼 때마다 서버에 접속해야 하지만, CloudWatch에는 30일 동안 남고 AWS 콘솔에서 검색·집계할 수 있다. 서버 프로그램은 바꾸지 않으며 지금처럼 한 줄의 `key=value` 사건을 출력한다.

| 구성 | 위치 | 내용 |
| --- | --- | --- |
| 로그 그룹·보관 기간 | `infra/ec2-ai-test/logs.tf` | `/firelane/ai-test/api`, 30일 |
| 서버 권한 | `infra/ec2-ai-test/logs.tf` | EC2 역할에 그 그룹의 스트림 만들기·로그 쓰기만. 읽기·지우기·그룹 만들기는 없음 |
| 컨테이너 설정 | `infra/api/compose.ec2.yml` | `api` 서비스 하나만 `awslogs`로 전송. nginx·DB 로그는 보내지 않음 |

2026-11-12 로그 그룹과 권한을 적용했고(Terraform 추가 2·변경 0·삭제 0), EC2에서 일회용 컨테이너의 로그가 이 그룹에 들어오는 것을 확인했다. `api` 컨테이너의 전송은 이 설정이 든 릴리스가 배포된 뒤 아래 "배포 뒤 확인"으로 본다.

2026-11-12 배포 확인: dev `d3480eaa`(PR #460)의 자동 배포 뒤 새 `api` 컨테이너의 로그 드라이버가 `awslogs`이고, 그 스트림에 `api_request` 줄이 도착했으며, `docker logs`도 그대로 보이는 것을 확인했다. 도커 데몬 로그에 `awslogs` 오류는 없었다. `capture_round` 줄은 배포 뒤 촬영 회차가 아직 돌지 않아 확인하지 못했다.

**순서를 지킨다.** 로그 그룹과 권한(Terraform)을 먼저 적용하고 그다음에 컨테이너 설정이 든 릴리스를 배포한다. 전송을 `non-blocking`으로 두었기 때문에 로그 그룹이나 권한이 없어도 `api` 컨테이너는 정상으로 시작한다. 도커(25.0.16)의 `awslogs` 드라이버가 스트림 만들기를 뒤에서 1~32초 간격으로 다시 시도할 뿐이다. 그래서 순서를 틀리거나 권한이 빠지면 서버는 멀쩡해 보이고 상태 검사도 통과하는데 CloudWatch에는 로그가 쌓이지 않는다. 되돌릴 때는 `compose.ec2.yml`의 `logging` 블록만 빼고 다시 배포한다. 로그 그룹과 권한은 남겨 두어도 동작에 영향이 없다.

**배포 뒤 확인.** 상태 검사만으로는 전송을 알 수 없으므로, 배포할 때마다 새 `api` 컨테이너의 스트림에 실제 요청 로그 한 줄이 도착했는지 본다. 스트림 이름은 `api-<컨테이너 ID 앞 12자>`다. 서버에서 `docker ps --filter name=api --format '{{.ID}}'`로 ID를 확인하고, 화면이나 API를 한 번 호출한 뒤 아래를 실행한다. `event=api_request` 줄이 보이면 전송되고 있는 것이다. `filter-log-events`로 찾을 때는 검색어를 `"event=api_request"`처럼 따옴표로 묶은 문구로 준다. `api_request`만 넣으면 결과가 나오지 않았다(2026-11-12 확인). 한 줄도 나오지 않으면 서버의 도커 데몬 로그에서 `Error while trying to initialize awslogs`를 찾아 권한·로그 그룹·지역을 확인한다.

```powershell
aws logs get-log-events --profile firelane --log-group-name /firelane/ai-test/api --log-stream-name api-<컨테이너 ID 앞 12자> --limit 5
```

- 인증은 도커 데몬이 EC2 역할로 한다. 컨테이너 안에 키를 넣지 않는다.
- `docker logs`와 `docker compose logs`는 그대로 보인다. 도커가 원격 드라이버용 로컬 캐시를 자동으로 둔다.
- 전송은 `non-blocking`이다. CloudWatch가 느리거나 끊기면 API 요청을 붙잡지 않고, 버퍼(4MB)가 차면 새 로그를 버린다. CloudWatch의 로그가 감사 기록의 전부라고 보지 않는다.
- 토큰·비밀번호·원본 URL·요청 본문은 서버가 로그에 남기지 않으므로(위 "공통 API 로컬 실행과 확인"의 사건 표) CloudWatch에도 들어가지 않는다.
- 대시보드·경보·지표 필터·수집 프로그램은 만들지 않는다.

**응답시간 집계.** AWS 콘솔의 CloudWatch → Logs Insights에서 로그 그룹 `/firelane/ai-test/api`와 기간을 고르고 아래 검색문을 실행한다. 촬영 회차의 서버 기준 시간(`capture_round`, DECISIONS §428)이며 응답시간 KPI의 값이다(DECISIONS §445).

```
filter @message like /event=capture_round/ and @message like /outcome=(completed|partial)/
| parse @message /count=(?<directions>\d+)/
| parse @message /claim_ms=(?<claim_ms>\d+)/
| parse @message /elapsed_ms=(?<elapsed_ms>\d+)/
| stats count(*) as rounds, avg(elapsed_ms) as avg_ms, max(elapsed_ms) as max_ms,
        sum(elapsed_ms > 10000) as over_10s, avg(claim_ms) as avg_claim_ms by directions
```

이 값은 촬영 요청 접수부터 3D의 종료 보고를 서버가 받아 처리하기 시작한 시각까지이며(그 뒤의 관제 판단 재검토와 저장 시간은 들어가지 않는다) 10초 KPI는 이 `elapsed_ms`로 판정한다(2026-11-18 변경, DECISIONS §445). 위 검색문은 completed·partial로 끝난 회차만 세므로 실패·만료·취소 회차는 따로 센다. 아래 검색문은 참고 지표인 GIS 화면 표시까지의 시간을 집계한다. 촬영 요청 성공 로그(`api_request`의 `POST /api/v1/capture-requests`, HTTP 201)와 GIS의 표시 보고(`capture_display`, DECISIONS §430)를 `capture_request_id`로 연결한다(08 일정 및 역할 계획서의 KPI 측정 문단).

```
filter @message like /event=(api_request|capture_display)\s/
| parse @message /event=(?<log_event>\S+)/
| filter log_event = "capture_display" or (log_event = "api_request"
    and @message like /\smethod=POST route=\/api\/v1\/capture-requests status=201\s/)
| parse @message /\scapture_request_id=(?<round_id>\S+)/
| filter ispresent(round_id)
| stats latest(@message) as last_message by round_id, log_event
| parse last_message /\soutcome=(?<report_outcome>\S+)/
| parse last_message /\sdisplay_ms=(?<report_ms>\d+)(?:\s|$)/
| fields log_event = "capture_display" and coalesce(report_outcome, "") = "displayed" as is_displayed
| stats max(if(log_event = "api_request", 1, 0)) as accepted,
        max(if(log_event = "capture_display", 1, 0)) as has_report,
        max(if(is_displayed, 1, 0)) as was_displayed,
        max(case(is_displayed, toInt(report_ms))) as shown_ms by round_id
| filter accepted = 1
| stats count(*) as rounds, sum(was_displayed) as displayed,
        sum(has_report) - sum(was_displayed) as not_displayed,
        count(*) - sum(has_report) as unconfirmed,
        count(case(shown_ms <= 10000, shown_ms)) as within_10s,
        avg(shown_ms) as avg_ms, max(shown_ms) as max_ms,
        count(case(shown_ms > 10000, shown_ms)) as over_10s
```

성공한 접수는 같은 회차 번호로 한 번만 센다. 표시 결과와 시간은 같은 최신 `capture_display` 줄에서 읽는다. `not_displayed`는 취소·만료·다음 회차로 대체·실패를 보고한 회차다. `unconfirmed`(미확인)는 선택한 기간의 로그에 표시 보고가 없는 회차다. 두 경우 모두 `rounds`에 포함하고, 화면 표시 기준의 10초 이내 비율(참고 지표)은 `within_10s / rounds`로 구한다. 표시 시간의 평균·최대·10초 초과 횟수는 `displayed`의 `display_ms`만 쓴다. 표시 시간 표본이 없으면 평균과 최대는 비어 있다.

첫 촬영 요청부터 늦게 도착한 표시 보고까지 포함하는 기간을 고른다. 같은 키로 접수 요청을 다시 보내도 201과 같은 회차 번호를 돌려주므로, 원래 접수가 기간 밖이고 재전송만 기간 안이면 그 회차도 전체 건수에 잡힌다. 보고가 기간 밖에 있거나 로그 전송 중 유실되면 미확인에 포함될 수 있다. GIS의 표시 보고(G1)는 구현됐다(#462 종료). 이 검색문으로 실제 CloudWatch 로그를 집계한 결과는 따로 기록한다.

**사진별 시간 조회(#462 D1).** 서버 수신부와 3D 사진별 시간 송신은 구현됐다(#462 종료). 아래 검색문은 종료·취소 보고의 마지막 사진별 기록을 회차 번호로 모은다. `analysis_status=reused`는 이번 결과 확인 시간이며 새 추론 성능 표본으로 세지 않는다. 미측정 키는 빈칸으로 남기고 0으로 채우지 않는다. 기록이 없는 만료·미보고 회차는 회차 GET과 대조한다. 이 검색문과 공용 촬영의 값 대조 결과는 따로 기록한다.

```text
filter @message like /event=capture_photo_timing\s/
| parse @message /\scapture_request_id=(?<round_id>\S+)/
| parse @message /\sclient_run_id=(?<run_id>\S+)/
| stats latest(@message) as item_report by round_id, run_id
| sort round_id asc
```

## 팀원 HTTPS API 주소(EC2)

(2026-10-26 API 전용 구성 이력. 현재 EC2는 아래 [EC2 팀 전용 GIS·3D 화면](#ec2-팀-전용-gis3d-화면)의 Compose 조합을 써서 GIS·3D도 제공한다.)

2026-10-26 팀원이 학교·집에서 SSH 터널 없이 공통 API를 쓰도록 EC2 앞에 HTTPS 문을 달았다(DECISIONS §368). 팀원은 HTTPS 주소와 본인 토큰(`trial-<GitHub 아이디>`)만 쓰고, AWS 로그인·IAM 사용자·SSM·SSH는 필요 없다. 주소·공인 IP는 저장소와 채팅에 적지 않고 재웅이 팀원에게 직접 전한다. 구조는 `팀원 PC → HTTPS 443 → edge(nginx) → api:8001 → db`이며 edge는 `/api/v1`만 넘기고 웹 화면·3D 자료는 내주지 않는다.

- 고정 공인 IP(EIP)와 보안그룹 443·80 수신 규칙은 `infra/ec2-ai-test/public_api.tf`가 만든다. 22번 SSH·IAM 역할·EC2·디스크는 그대로다. 임시 이름은 `<EIP를 대시로 쓴 값>.sslip.io`이며 도메인을 산 뒤에는 A 레코드를 추가하고 아래 발급을 새 이름으로 다시 한다.
- 서버는 기존 Compose 구성 뒤에 `infra/api/compose.ec2-https.yml`을 더한다. `edge`(nginx, 443·80)와 `certbot`(발급·갱신, 평소 멈춤)이 추가되고 설정은 `infra/web/api-public.conf.template`이다. 서버 `.env`에 `FIRELANE_PUBLIC_HOST=<이름>` 한 줄을 둔다.
- 인증서는 Let's Encrypt(90일)다. 첫 발급은 edge를 띄우기 전에 certbot이 80번을 직접 듣는 standalone 방식, 갱신은 edge가 넘겨 주는 webroot 방식이다. 자동 갱신은 두지 않았으므로 만료 전에 아래 갱신 명령을 한 번 실행한다(10/27 새 서버에서 다시 발급, 만료 2027-01-25. 12/11 운영 종료 뒤에는 갱신하지 않는다).

아래는 EC2의 Bash에서 실행한다. 관리자가 작성한 서버 `.env`를 현재 셸에도 읽어 Compose와 certbot에 같은 도메인을 전달한다. `--env-file`만으로는 호스트 셸의 변수가 설정되지 않는다.

```bash
set -eu
cd /opt/firelane/releases/<현재 SHA>/code
unset FIRELANE_PUBLIC_HOST
set -a
. ./.env
set +a
: "${FIRELANE_PUBLIC_HOST:?서버 .env에 도메인을 설정해 주세요}"
dc=(sudo docker compose --env-file .env -f docker-compose.yml -f infra/api/compose.ec2.yml
    -f infra/api/compose.ai.yml -f infra/api/compose.trial.yml -f infra/api/compose.ec2-https.yml --profile api)
"${dc[@]}" config --quiet
# 첫 발급(edge가 아직 없을 때만): certbot이 80번을 직접 듣는다.
"${dc[@]}" --profile certbot run --rm -p 80:80 certbot certonly --standalone -d "$FIRELANE_PUBLIC_HOST"     --agree-tos --register-unsafely-without-email --non-interactive --no-eff-email
"${dc[@]}" up -d --no-build --no-deps edge
# 갱신(만료 30일 전부터): edge가 /.well-known/acme-challenge/를 넘겨 준다. 갱신 뒤 nginx를 다시 읽는다.
"${dc[@]}" --profile certbot run --rm certbot renew --webroot -w /var/www/certbot
"${dc[@]}" exec edge nginx -s reload
```

확인은 PC에서 한다. 토큰은 파일에서 읽어 헤더에만 쓴다. 기대값은 토큰 있는 `roads/status` 200, 토큰 없는 요청 401, `health` 503(`worker=unknown`, 나머지 ready), `https://<이름>/`·`/scene3d/` 404, `http://` 요청 301. 2026-10-26 재웅 PC에서 이 값을 모두 확인했고 인증서는 Let's Encrypt·TLS 1.3이었다. 팀원의 다른 네트워크 확인과 브라우저용 CORS 출처 설정은 아직이다. 사진 승인 정책·크기 상한·API 이미지는 이 작업에서 바꾸지 않았다.

## 팀원 PC에서 EC2 API로 화면 연결(web 프록시 덧판)

2026-10-26 팀원이 자기 PC의 GIS·3D 화면으로 EC2의 공통 API를 쓰도록 Compose 웹의 선택 구성을 더했다(DECISIONS §370). 화면 코드는 같은 주소의 `/api/v1`만 부르고 API·edge에는 CORS가 없으므로, 이 PC의 웹(127.0.0.1:8080)이 `/api/v1/` 요청을 재웅이 전한 HTTPS 주소로 대신 넘긴다. `api`·`db` 컨테이너와 토큰 파일·DB 비밀번호는 이 PC에 필요 없고, 토큰은 기존처럼 화면에 입력해 탭에만 둔다. 3D 촬영 저장은 기존 선택 구성(`compose.local-scene3d-capture.yml`)과 `tools/serve.py --scene3d 8011`을 그대로 함께 쓴다. 로컬 `api` 컨테이너와는 함께 쓰지 않는다(`/api/v1`이 모두 EC2로 간다).

```powershell
# .env에 한 줄을 둔다(공인 IP·이름은 저장소·채팅에 적지 않는다): FIRELANE_PUBLIC_HOST=<재웅이 전한 이름>
$dc = @('compose', '-f', 'docker-compose.yml', '-f', 'infra/web/compose.remote-api.yml', '-f', 'infra/web/compose.local-scene3d-capture.yml')
docker @dc config --quiet   # 이름이 비어 있으면 여기서 멈춘다
docker @dc up -d web        # api·db는 띄우지 않는다
docker @dc logs web         # 설정·인증서 묶음 오류가 있으면 nginx가 시작하지 않고 여기에 남는다
```

화면은 `http://127.0.0.1:8080/`(GIS)·`/scene3d/integrated/`(3D)·`/api-check.html`(점검)이며 3D의 분석 연결 주소는 기본 `/api/v1` 그대로다. 기대값은 EC2 edge를 직접 부를 때와 같다. 토큰 없는 `/api/v1/health` 401, 본인 토큰의 `roads/status` 200, `health` 503(`worker=unknown`, 나머지 ready). 전달 규칙은 `infra/web/remote-api.conf`가 맡고, 이름은 `infra/web/00-remote-api-host.conf.template`이 nginx 시작 때 `.env` 값으로 채운다. 서버 인증서는 nginx 이미지의 공개 CA 묶음과 SNI 이름으로 검증한다(sslip.io 임시 이름도 Let's Encrypt 인증서라 통과한다). 이름이 틀리거나 EC2가 꺼져 있으면 웹은 뜨고 API 요청만 502다. 2026-10-26 작성 시점에는 `tests/test_web_compose_remote_api.py`의 구성 검사만 두었고, 실제 EC2로 보낸 브라우저 요청 결과는 이 절에 기록하지 않았다.

**EC2에서 사진 저장을 서버 폴더로 쓰기(2026-10-26 작성, 적용하지 않음).** 10/27 복구 뒤 EC2는 기존 S3 저장을 유지하며(DECISIONS §413), 아래는 나중에 서버 폴더로 바꿀 때의 절차로 보존한다. 작성 당시 EC2의 저장 설정은 10/21 S3 시험값(사진·manifest 1,024바이트, `privacy_review` 없음)이라 `POST /photos`가 409(승인 정책 없음)·413(상한 초과)으로 막혔고, 10/27 복구에서 S3 설정을 사진 20MiB·manifest 1MiB·`trial_accept_all`로 바꿔 풀었다. 시연 범위(DECISIONS §343)대로 서버 폴더 저장으로 바꿀 때는 위 HTTPS 절의 Compose 조합에서 `compose.ec2.yml` 뒤에 `infra/api/compose.local-storage.yml`을 더한다(뒤 파일이 `FIRELANE_STORAGE_CONFIG`를 덮는다). 서버에 저장소 밖 폴더(예: `/opt/firelane/objects`)와 표시 파일 `.firelane-local-objects`를 `10001:10001` 소유로 만들고, `storage.local.example.json`을 `.secrets/storage.local.json`으로 복사해 `max_bytes`를 로컬 시연값(사진 20MiB·manifest 1MiB)으로 채운 뒤 `root:10001`·640으로 두며, 서버 `.env`에 `FIRELANE_LOCAL_OBJECTS_DIR=/opt/firelane/objects`를 적는다. `config --quiet` 뒤 `up -d --no-build --no-deps --force-recreate api`로 API만 다시 만들고 `health`의 `storage=ready`를 확인한다. 이 조합은 EC2에서 실행하지 않았다.

## EC2 팀 전용 GIS·3D 화면

최초 조사 이력(2026-10-27): 기존 인스턴스는 전날 14:25:12 KST에 AWS CLI의 TerminateInstances로 종료·삭제됐고 당시 EBS·스냅샷·사용자 AMI도 조회되지 않았다. 이 최초 조사는 원격 조회만 수행했다. 로컬의 `%LOCALAPPDATA%/FireLane/backups/ec2-retirement-20261026/server/db/firelane-db-backup-20261026T050916Z-af580c`는 체크섬 2개 일치와 실제 격리 복원(31개 테이블·7,463행·불일치 0)을 확인했다. 백업의 과거 이미지 ID는 PC에 없어 최초 복원 검사는 시작 실패로 남겼고, 기존 로컬의 동일 PostgreSQL 18.6 이미지로 재검증했다. 아래는 이후 사용자 승인을 받아 신규 서버를 복구·배포한 이력이다. 현재 배포 버전은 [dev 자동 배포](../dev-deploy/README.md)와 GitHub Actions 실행 기록에서 확인한다.

최초 팀 배포(2026-10-27): 사용자 승인으로 신규 EC2에 종료 전 DB 31표·7,463행과 기존 S3 객체 4개를 복원하고 `c126797e`의 팀 HTTPS GIS·3D·API 점검 화면을 배포했다. 종료 보호는 켜졌고 최종 Terraform 계획은 변경 없음이었다. 접속 주소와 화면 로그인 안내는 Git 제외 `.secrets/ec2-team-site.json`에서 확인한다. 기존 팀원 4명의 토큰은 유지하며 멘토 viewer는 simulation 조회 전용으로 사진 등록·분석 권한이 없다. 10/27 배포판(`c126797e`)은 화면 Basic 로그인 뒤 GIS·3D에서 각각 본인 토큰을 입력한다(DECISIONS §398). 팀 화면을 제공할 때는 `infra/api/compose.ec2-team.yml`을 마지막에 더한다.

마지막으로 확인한 배포 기준 상태(2026-11-11): [EXP-20261111-02](../../data/field/experiments/EXP-20261111-02/inputs.md)에 기록된 버전은 dev `23de477e`·DB head `62d54a7c83bf`다. PR #450의 DB 변경을 백업·격리 복원 확인 뒤 수동 적용하고 같은 커밋의 API 이미지·GIS/3D 마운트·배포 state를 검증한 기록이다. [Actions `42975839671`의 2회차](https://github.com/woongtopia/fire-lane/actions/runs/42975839671/attempts/2) 성공은 이 수동 배포 버전의 재검증이다.

PR #432 자동 배포 당시 기록(2026-11-10 15:18 KST): PR #432가 병합된 dev `2b01bbce`의 자동 배포가 `outcome=deployed`로 완료됐다([배포 로그](https://github.com/woongtopia/fire-lane/actions/runs/42767465713/job/129667208329)). DB 마이그레이션 변경은 없으며 DB head는 `e7c41a9d3b52`를 유지한다.

PR #438 DB 복구·배포 당시 기록(2026-11-10): PR #438이 병합된 dev `b43ad672`·DB head `e7c41a9d3b52`를 EC2에 수동 반영했다(EXP-20261110-02). 변경 전후 백업·격리 복원 불일치 0, 기존 46개 업무 표·14,070행의 원래 열 지문 일치와 권한 검사 1,100개 통과를 확인했다. 기존 DB·인증서 볼륨·환경·비밀 설정을 보존하고 실제 API 이미지·GIS/3D 마운트·state를 같은 커밋으로 검증했다. 외부 GIS·3D·API 점검 화면과 photo-mode는 200이며 양쪽 catalog는 새 분석 설정으로 B2 하나를 제공한다. 과거 DaCUP 설정·결과는 보존한다. 자동 배포 재실행도 `already_current`로 같은 버전의 재검증에 성공했다. 실제 브라우저의 촬영→AI→경로 전체 흐름과 처리시간 KPI는 미검증이다. 상세는 [MASTER §12-8](../../docs/MASTER.md#12-8-배포)을 따른다.

과거 B2 배포 이력(2026-11-05): dev `02494eb2`와 DB head `c361d57d1805`(PR #405의 SegFormer B2 설정 2행)를 EC2에 반영했다. 11/3 PR #403의 공개 시연 모드(`8b359354`)는 자동 배포로 올라갔고, 그 뒤 PR #405의 마이그레이션 추가로 자동 배포가 `schema_changed_manual_backup_migration_required`로 멈춰 11/5에 10/30·11/3과 같은 수동 절차(백업·격리 복원 → 마이그레이션 → 권한 검사 → API/edge 교체 → state 기록)로 복구했다. 새 코드의 모델 준비 검사는 고정 B2 가중치를 요구하므로 서버 `/opt/firelane/shared/model-b2`에 B2 세 파일(safetensors SHA-256 `9da37afa…`)을 두고 공유 `.env`의 `FIRELANE_AI_MODEL_DIR`만 그 폴더로 바꿨다. 기존 B0 폴더·DB/인증서 볼륨·비밀 설정은 보존했다. 실제 브라우저의 전체 촬영·분석·경로 시연, B2·DaCUP 분석 품질·처리시간은 미검증이다(EXP-20261105-08). 상세 현재 상태와 과거 배포 기록은 [MASTER §12-8](../../docs/MASTER.md#12-8-배포)를 따른다.

공유할 기본 화면 주소는 HTTPS 호스트의 `/`(GIS), `/scene3d/integrated/`(3D)다. 데이터셋 `simulation`·차량 `vehicle-midsize-pumper-team-v1`을 사용한다. `127.0.0.1`은 접속자의 PC이므로 공유 주소로 전달하지 않는다. `/demo.html`은 제거됐다.

2026-11-11 로컬 전용 분리([#451](https://github.com/woongtopia/fire-lane/issues/451), DECISIONS §423): `/api-check.html`과 `/scene3d/?mode=fixture`는 개발·점검용으로 로컬에 남기고 EC2 공개 경로와 배포 묶음에서 제외한다. 로컬 Compose의 `http://127.0.0.1:8080/api-check.html`·`http://127.0.0.1:8080/scene3d/?mode=fixture`와 `tools/serve.py --scene3d`의 합성 편집기를 유지한다. EC2에서는 두 화면이 404이며 GIS·3D 통합 화면과 공통 API는 유지한다. 자동 배포의 API·DB·저장소·모델 상태 검사와 real·simulation API 조회·인증 검사는 그대로다. 이 분리는 dev에 반영돼 EC2 자동 배포에 포함된다(#451 종료).

**로그인 없는 공통 공개 시연(2026-11-03 코드, 같은 날 자동 배포 `8b359354`로 EC2 반영, DECISIONS §402).** `infra/api/compose.ec2-team.yml`은 API에 `FIRE_LANE_API_PUBLIC_DEMO=true`를 명시한다. 이 덧판의 GIS·3D·계약 JSON은 로그인 없이 열리고 `/login.html`은 `/`로 302 이동한다. `/api/photo-mode`는 `{mode:"shared", auth:"public"}`을 반환하며 화면에는 real·simulation 데이터셋 선택만 남는다. 기존 사진·분석·시나리오와 전체 도착지→촬영→AI→경로 흐름을 공통으로 사용한다. 방문자별 계정·로그인 세션·저장 영역은 만들지 않으며 기존 촬영 문맥·실행 탭 구분은 유지한다.

API의 인증 헤더 없는 `GET /session`은 `{actor_id:"public-demo", role:"reviewer", datasets:["real","simulation"], expires_at:null, access_mode:"public"}`을 반환하고 쿠키·로그인 세션을 만들지 않는다. 공개 모드에서 `POST /session`은 403이며 기존 쿠키를 정리하는 `DELETE /session`은 204다. 사진·분석·경로 등 기능 요청은 기존 `X-Dataset-Id`와 재전송 키를 그대로 요구한다. 고정 작성자는 reviewer 권한만 가지며 worker·운영 관리 API를 열지 않는다. 명시적 Bearer는 계속 검증하고 잘못된 값은 401이다. EC2 nginx는 예전 브라우저의 Basic 헤더만 제거하며 다른 인증 헤더는 그대로 API에 전달한다. 기존 토큰·DB 비밀번호 secret은 보존한다.

12월 11일까지 임시 공개 후 종료하는 운영 계획이다. 자동 종료나 비용 0 보장은 구현하지 않는다. 이 설정은 AWS·GitHub 관리 권한이나 원천자료 이용조건(#105)을 바꾸지 않는다. 공개 시연 덧판을 사용하지 않는 일반 API는 `FIRE_LANE_API_PUBLIC_DEMO` 미설정 시 계속 보호 모드이며, 다음 팀 로그인 설명은 그 모드와 기존 배포 이력에 해당한다.

**보호 모드의 팀 로그인(2026-10-30 구현, DECISIONS §399).** 팀원은 `/login.html`에서 아이디·비밀번호로 한 번 로그인한다. API가 HttpOnly·Secure·SameSite=Lax 세션 쿠키를 주고, 이후 GIS의 사진 조회·등록·수정·AI 분석·결과 조회와 API 점검 화면은 토큰을 입력하지 않고 같은 쿠키로 요청한다. 로그인은 기존 토큰 항목에 아이디를 연결하므로 사용자·역할·데이터셋·만료·폐기가 그 토큰과 같다. GIS 사이드바에는 토큰 칸 대신 로그인 사용자·데이터셋 선택·로그아웃만 나온다. 3D 분석 패널에는 토큰 칸이 없고 같은 주소의 `/api/v1`에 로그인 세션으로 사진을 등록·분석한다(다른 주소의 API에는 세션을 보내지 않고 거절한다). 공개 시연 화면에는 이 로그인 UI를 표시하지 않는다.

11/3 공개 변경 전의 보호된 팀 배포에서는 GIS·3D·계약 JSON을 nginx가 API의 `GET /api/v1/session`으로 확인한 뒤 제공했다. 로그인하지 않았거나 세션이 만료·로그아웃·폐기되면 같은 주소에 로그인 화면을 401로 보여 준다. 로그인 전에 열리는 주소는 `/login.html`과 `/api/photo-mode`(`{"mode":"shared","auth":"login"}`)뿐이며 둘 다 자료·비밀을 담지 않는다. 원천자료의 외부 재배포 조건(PLAN #105)은 미확인 상태를 유지한다. 화면 암호 파일(`.secrets/team-site.htpasswd`)은 더 이상 연결하지 않는다. `/api/v1`은 개인 Bearer 토큰 또는 로그인 세션을 API가 직접 검사하며, nginx는 쿠키 중 `firelane_session`만 API로 넘긴다. 세션은 API 프로세스 메모리에 지문으로만 두므로 API를 다시 만들면 모두 로그아웃된다. 로그인 유지 상한은 12시간이고 토큰 만료가 더 이르면 그때 끝난다. 원문 비밀번호·호스트·API 토큰은 Git·로그에 적지 않는다. 원천 CSV·문서·시험 코드·dotfile·범위 밖 경로와 심볼릭 링크는 nginx가 차단한다.

이전 Basic 로그인 정보가 브라우저에 남아 있으면 팀 nginx가 API 전달 전에 Basic 헤더만 제거한다. 보호 모드에서는 정상 로그인 쿠키가 있어야 요청이 성공하며 Basic만으로 접근할 수 없다. 명시적 Bearer는 그대로 전달하고, 잘못된 Bearer를 정상 쿠키로 대신 승인하지 않는다.

로그인 계정은 서버의 기존 토큰 파일에서 만든다. 화면 사용자 역할(viewer·operator·reviewer)의 유효한 토큰만 연결할 수 있고 worker 토큰은 거절한다. 비밀번호는 도구가 만들어 새 파일에만 쓰고 토큰 파일에는 scrypt 지문만 남긴다. 다시 실행하면 비밀번호가 바뀌며, Compose secret이 바뀐 파일을 따라가지 않을 수 있으므로 API를 다시 만든다(기존 세션도 끝난다).

```bash
python tools/api_tokens.py set-login --token-file .secrets/api_tokens.json \
    --token-id <토큰 ID> --login-id <아이디> --secret-out .secrets/clients/<토큰 ID>.password
python tools/api_tokens.py list --token-file .secrets/api_tokens.json   # login_id만 보이고 지문은 출력하지 않는다
```

공개 시연은 위의 명시적 설정으로 기존 전체 기능을 사용한다. 별도 조회 전용 API나 방문자별 자료 영역을 추가하지 않는다.

3D는 같은 출처의 `/scene3d/deployment.json`에서 `capture_mode: common-api`를 읽는다. 촬영 버튼은 PNG·촬영 조건을 브라우저 메모리에 고정하고 분석창을 연다. 이때는 **서버 등록 전**이며, 사용자가 기존 `사진 등록·분석 요청`을 누른 뒤에야 `POST /api/v1/photos`가 RGB PNG와 manifest를 저장한다. 같은 주소의 `/analysis-jobs`·`/roads/status`를 이어 사용하므로 별도 CORS 허용이나 Linux 촬영 서버가 필요 없다. 공개 모드에서 PC 폴더·`/api/scene3d/*`를 제공하지 않으며 정답 마스크 PNG도 공통 API에 보내지 않는다. 마스크·평가 원자료 보존은 기존 로컬 촬영과 실험 기록 절차를 사용한다. 배포 설정이 없는 로컬 환경은 기존 파일 저장을 유지하며, 설정 오류는 촬영 실패로 표시한다.

배포는 MASTER §12-8의 커밋 기준을 따른다. `tools/package_ec2_team.py --help`의 커밋 SHA·출력 폴더를 지정해 커밋 소스와 검증된 3D 확장 JSON 두 개를 묶는다. 비밀 설정·모델·DB 볼륨·Terraform state를 묶지 않는다. 서버의 기존 모델·DB 계정·볼륨을 보존하고 API 코드가 바뀌면 해당 SHA에서 `api-ai` 이미지를 빌드한다. DB 변경이 필요할 때만 백업·격리 복원 대조 뒤 마이그레이션·권한 검사·health를 순서대로 수행한다. 이번 복구는 DB 참조를 보존하려고 기존 S3 backend·버킷·객체 키를 유지했다. 서버 저장 설정은 기존 로컬 시험값과 같은 사진 20MiB·manifest 1MiB 상한 및 `privacy_review: trial_accept_all`을 명시했으며 정식 운영 정책 확정은 아니다. 이 예외는 코드상 real·simulation 모두에 적용되므로 simulation 전용 통제라고 설명하지 않는다.

S3 보관 용도 분리(2026-10-27): 사용자가 현장 사진 7장을 실제 사용용, 현재 3D 촬영 자료를 실험용으로 선택했다. 기존 웹 배포용 현장 JPEG 7장과 파일 해시·CCTV·도로 대응 JSON은 `service/real/photo/`·`service/real/manifest/`에 보관했다. 분리 시작 시점의 `simulation/photo/` 309개와 `simulation/manifest/` 309개는 `experiments/` 아래 같은 경로로 복사했다. 크기·Content-Type·메타데이터와 체크섬(SHA-256 614개, CRC64NVME 4개)을 대조했고 원본 618개를 보존했다. 복사 대응 기록은 `experiments/indexes/`, 비공개 작업 상태는 Git 제외 `.secrets/s3-purpose-separation-state.json`에 있다. 최종 발표용 3D 사진은 이후 선별한다.

이 분류는 보관 위치만 나눈 것이며 API의 자동 저장 경로나 DB 연결을 바꾸지 않았다. 기존 API는 `real|simulation`·객체 종류·서버 ID의 세 단계 키를 사용하므로 현재 참조 객체를 수동으로 옮기면 조회가 깨진다. `service/real/` 사본을 만들었다고 현장 사진이 DB 사진 API에 신규 등록된 것은 아니며 GIS는 기존 웹 사진을 계속 사용한다. `experiments/` 사본 역시 기존 simulation 사진의 API 조회·분석 게시를 차단하지 않는다. 실제 저장 경로 전환이나 실험 결과 격리는 별도 구현·검증 대상이다.

복구 서버의 `.env`·모델·S3 설정·비밀 파일을 준비한 뒤 사용할 Compose 조합은 아래와 같다. 기존 `COMPOSE_PROJECT_NAME`과 복원한 DB 볼륨을 유지하며 `compose.ec2.yml`의 EC2 역할 S3 인증을 사용한다. `FIRELANE_API_AI_IMAGE`는 확인한 커밋 SHA 태그여야 한다. 로컬 폴더 저장으로 바꾸는 작업은 이번 복구에 포함하지 않는다.

```bash
dc=(sudo docker compose --env-file .env -f docker-compose.yml
    -f infra/api/compose.ec2.yml -f infra/api/compose.ai.yml
    -f infra/api/compose.trial.yml -f infra/api/compose.ec2-https.yml
    -f infra/api/compose.ec2-team.yml --profile api)
"${dc[@]}" config --quiet
"${dc[@]}" up -d --no-build api
"${dc[@]}" run --rm --no-deps edge nginx -t
"${dc[@]}" up -d --no-build --no-deps edge
```

공개 시연 수용 확인: 쿠키·토큰 없는 GIS·3D·확장 JSON 200 → `/api/photo-mode`의 public·shared 확인 → `/session`의 공개 메타데이터 200·Set-Cookie 없음 → real·simulation catalog·도로 상태 200 → 명시적 잘못된 Bearer 401 → 등록 GCTV 촬영·실제 사진 등록·분석·게시 결과를 GIS에서 같은 ID로 조회한다. 방문자별 세션 생성이 없고 내부 worker 요청이 공개되지 않는지도 확인한다. 일반 API 보호 모드의 무인증 401·기존 로그인 동작은 회귀 검사로 유지한다. `health`의 worker unknown에 따른 503과 기능 실패는 구분한다. 외부 HTTPS 인증서·전체 사진→AI→GIS·서로 다른 PC 접속은 실제 결과를 확인하기 전 완료로 보고하지 않는다.

2026-10-27 당시 실제 확인 범위는 외부 HTTPS HTTP 조회였다. TLS 1.3과 호스트 검증·새 인증서 만료일 2027-01-25, Basic 로그인 후 GIS·3D·API 점검 200, 멘토 viewer의 simulation 조회 200·real 거부 403, health의 api/db/storage/model ready·worker unknown과 전체 503을 확인했다. 사용자가 최종 검사를 조회만으로 선택해 EXP-20261027-10의 변경 요청은 실행하지 않았다. 앞선 시험 기록은 보존하며 최종 장애물 전후 초록·빨강·우회, 브라우저 조작·렌더링과 #342 전체 통합은 미검증이다.

## 웹 주소에서 공통 API 연결 확인

위의 토큰·DB·대기 상한을 준비한 뒤 API와 웹을 함께 실행한다. 아래는 기본 API·DB 확인 명령이다. S3 시험 중이면 이 절의 Compose 명령에도 `-f docker-compose.yml -f infra/api/compose.storage.yml`을 함께 지정한다.

```powershell
docker compose --profile api up -d --build api web
```

기존 GIS는 `http://127.0.0.1:8080/`, 로컬 점검 화면은 `http://127.0.0.1:8080/api-check.html`이다. 웹 서버가 같은 주소의 `/api/v1` 요청을 내부 `api:8001`로 전달하므로 브라우저에서 별도 API 주소나 CORS 허용 설정이 필요하지 않다. 웹도 이 PC의 loopback에만 연다. `docker compose up -d web`으로 웹만 실행할 수 있으며 API가 꺼져 있으면 정적 GIS는 계속 제공하고 API 요청은 502로 실패한다.

같은 웹 주소에서 3D 화면도 볼 수 있다. 예를 들어 `http://127.0.0.1:8080/scene3d/gis/`, `http://127.0.0.1:8080/scene3d/integrated/`다. `tools/serve.py --scene3d`와 같은 범위인 `scene3d/` 폴더와 앱이 읽는 계약 초안 2개만 읽기 전용으로 연결하며 링크 추적·폴더 목록은 막는다. 통합 화면은 [3D 로컬 시연 준비](../../scene3d/DETAILS.md#3d-로컬-시연-준비)의 확장 파일 두 개가 있어야 열린다. 촬영 파일 저장·폴더 열기는 이 웹에서 제공하지 않고 안내 JSON(404)을 돌려준다. 저장이 필요하면 같은 PC에서 `tools/serve.py --scene3d`를 사용한다. 로컬 시연에서는 선택 구성 `infra/web/compose.local-scene3d-capture.yml`을 더하면 이 웹이 촬영 저장·폴더 열기를 같은 PC의 `tools/serve.py --scene3d 8011`로 넘긴다. 그러면 3D 화면이 같은 주소에서 촬영 저장과 `/api/v1`을 함께 부른다(DECISIONS §320). serve.py가 꺼져 있으면 촬영 요청만 502 안내다. Docker Desktop 전용이라 서버 구성에는 넣지 않는다. 비공개 팀 검토 자료가 포함되므로 loopback 밖으로 공개하지 않는다(PLAN #105). 3D 자료와 촬영 전달은 주소창이 `127.0.0.1:8080`이나 `localhost:8080`일 때만 응답하고, 다른 이름(Host)으로 들어온 요청은 403이다(DNS 리바인딩 방지).

점검 화면에 준비한 조회 토큰과 데이터셋을 선택하고 **연결 확인**을 누른다. 토큰은 이 요청의 Authorization 헤더에만 사용하고 입력칸을 비우며 브라우저 저장소에는 넣지 않는다. 토큰을 비우면 401, 접근 범위 밖 데이터셋은 403, 현재 유효한 조회는 `api=ready`·`db=ready`와 전체 503을 보여 준다. 준비 상태 조회만 연결한 것으로, 사진→분석→경로 전체 성공을 뜻하지 않는다. 시험 종료 후 토큰 설정을 회수하고 `docker compose --profile api up -d --no-deps --force-recreate api`로 API에 반영한다.

`infra/web/default.conf`는 인증·데이터셋 헤더와 API의 JSON·HTTP 상태·요청 번호를 전달한다. API 재생성 뒤 주소가 바뀌어도 Docker DNS를 다시 조회한다([nginx proxy_pass](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_pass), [Compose 네트워크](https://docs.docker.com/compose/how-tos/networking/)). 로컬에서 API 중단 후 DNS 조회가 오래 기다리는 현상을 확인하여 DNS 조회·TCP 연결 실패의 상한을 각각 5초로 두었다. 이는 로컬 연결 실패 확인용이며 운영 시간값은 정하지 않았다. 웹 요청 로그에는 상태·API 요청 번호만 남기고 URL·쿼리·토큰을 기록하지 않는다. 원문 URI를 포함하는 nginx 오류 로그는 끄고 연결 실패도 상태 로그에 남긴다.

사진 등록(multipart)을 위해 `/api/v1`의 본문 상한을 로컬 시험값 22MB로 두고, 본문을 nginx 임시 파일에 남기지 않고 바로 API로 넘긴다(DECISIONS §319). 로컬 저장 설정(§318)의 상한을 바꾸면 함께 바꾼다. 운영값은 정하지 않았다(#243 종료). 화면은 `web/js/api-client.js`로 같은 주소의 API를 부른다. 토큰은 화면에서 입력받아 이 탭의 sessionStorage에만 두고, 인증·데이터셋·재전송 키 헤더를 자동으로 붙이며 실패는 공통 오류 형식 그대로 보여 준다. 예: `const {items} = await apiFetch("/roads/status", {query: {vehicle_profile_id: "vehicle-midsize-pumper-team-v1"}});`. 기존 `/api/local-segmentation`·`/api/road-widths`는 `tools/serve.py` 전용이며 이 프록시가 대신하지 않는다. 사진 등록·조회와 분석 작업 API는 dev에 반영됐다(DECISIONS §346·§347). 실제 실행에는 simulation 권한 토큰·DB·저장소·AI 모델 설정이 필요하다.

2026-10-16 실제 브라우저에서 401·403·503과 `api`·`db`의 ready를 확인하고 기존 GIS 지도를 렌더링했다. 실제 nginx에서는 API 중단 시 정적 웹 유지·502, API 없이 웹 재생성, API 재생성 후 웹 재시작 없는 재접속, 오류 JSON·헤더 보존과 로그 비밀값 비노출을 확인했다. `tests/test_api_web.py`의 합성 응답 검사는 점검 화면의 토큰 미보관·부분 준비·오류 표시를 확인하며 실제 nginx/DB 검사를 대신하지 않는다.
