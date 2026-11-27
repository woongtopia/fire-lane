# FireLane 공통 API

GIS·3D 화면이 함께 쓰는 서버다. FastAPI로 `/api/v1` 주소를 제공하고 자료는 PostgreSQL에 둔다.
사진은 S3(로컬 시연은 PC 폴더)에 저장하고, 사진 분석은 `api-ai` 이미지 안의 SegFormer와 폭 계산기로 실행한다.
dev 브랜치는 팀 EC2에 자동 배포되고, main 버전 태그는 운영 ECS([firelane.co.kr](https://firelane.co.kr/))에 배포된다.

## 실행

저장소 루트에서 PowerShell로 실행한다. 먼저 [개발 환경 준비](../../docs/MASTER.md#14-1-받자마자-한-번)와
[DB 계정·비밀번호 파일 준비](../../docs/MASTER.md#18-9-db-확장)를 마친다. 비밀 파일은 Git에서 빠지는 `.secrets/`에 둔다.

```powershell
uv sync --locked --all-extras
# 1. DB 켜기 → 최신 구조 → 도로·차량 기준 자료 → 권한 확인
docker compose --profile db up -d --wait db
uv run --no-sync alembic upgrade head
uv run --no-sync python tools/db_load_roads.py --dry-run
uv run --no-sync python tools/db_load_roads.py
uv run --no-sync python tools/db_check_privileges.py
# 2. 시험 토큰 발급(원문은 --secret-out 파일에만 쓴다)
New-Item -ItemType Directory -Force .secrets/clients | Out-Null
uv run --no-sync python tools/api_tokens.py issue --create --token-file .secrets/api_tokens.json `
  --token-id local-viewer --actor-id local --role viewer --dataset simulation `
  --valid-minutes 120 --secret-out .secrets/clients/local-viewer.token
# 3. 점검 → API·웹 실행
$env:FIRELANE_API_IDEMPOTENCY_WAIT_MS = "1000"   # 로컬 시험값
uv run --no-sync python tools/infra_preflight.py --check-db
docker compose --profile api up -d --build api web
```

| 주소 | 내용 |
|---|---|
| `http://127.0.0.1:8080/` | GIS 화면. 같은 주소의 `/api/v1`을 API로 넘긴다 |
| `http://127.0.0.1:8080/scene3d/integrated/` | 3D 화면. 3D 확장 자료를 먼저 만들어야 열린다 |
| `http://127.0.0.1:8001/api/v1/health` | API 준비 상태. 토큰과 `X-Dataset-Id` 헤더가 필요하다 |
| `127.0.0.1:15432` | PostgreSQL(내 PC의 DB 도구용) |

- 토큰이 없으면 401, 권한 밖 데이터셋은 403이다. health는 연결하지 않은 항목(별도 작업자 등)을 `unknown`으로 보여 주며, 이때 전체 503이 정상이다.
- 사진 등록과 경로 계산에는 저장 설정이 필요하다. 로컬은 [폴더 저장](DETAILS.md#로컬-시연용-사진-저장폴더), S3는 [S3 연결](DETAILS.md#로컬-api의-s3-연결-준비)을 따른다.
- AI 분석까지 켜려면 `infra/api/compose.ai.yml`과 모델 폴더가 필요하다([AI 실행환경](DETAILS.md#선택형-ai-docker-실행환경-준비)).
- DB를 바꾸기 전에는 [백업과 격리 복원 확인](DETAILS.md#db-백업과-격리-복원-확인)을 먼저 한다.
- 폴더 저장·AI·3D 촬영까지 포함한 전체 순서는 [로컬 시연 순서](DETAILS.md#로컬-시연-순서db--api--웹--분석-작업자)에 있다.

## 주요 API

모든 주소는 `/api/v1` 아래에 있다. 요청 형식·오류·권한은 [API 명세](../../outputs/09_API명세서.md)를 따른다.

| 주소 | 하는 일 |
|---|---|
| `GET /health` | API·DB·저장소·모델 준비 상태 |
| `GET·POST·DELETE /session` | 팀 화면 로그인 세션 |
| `/photos` | CCTV 사진 등록·조회·수정, 원본·프레임 비교 조회 |
| `/analysis-jobs`, `/analysis-results/{id}/…` | 사진 분석 접수·조회, 분할 그림·측정선·장애물 결과 |
| `GET /roads/status`, `GET /road-graph` | 차량별 도로 상태(색·폭)와 도로망 |
| `/roads/{id}/manual-judgments`, `/manual-judgments/{id}/revocation` | 관제자의 도로 판단 저장·철회 |
| `GET /catalog`, `/control-sessions`, `/route-queries` | 차량·설정 목록, 관제 세션, 경로 계산 |
| `/capture-requests` | 도착지 주변 CCTV 촬영 회차 요청·결과·화면 표시 보고 |
| `/incidents/{id}`, `/incidents/{id}/judgments` | 신고별 관제 판단·철회·재확인 |
| `/scenarios` | 3D 시나리오 저장·목록·미리보기, 가상 CCTV |

## 구성

| 구성요소 | 위치 |
|---|---|
| API 코드 | `src/firelane_api/` (기능별 라우터는 `src/firelane_api/features/`) |
| 파트 간 공통 계약 | `src/contracts/` |
| DB 구조 변경 | `migrations/versions/` (Alembic) |
| 로컬 실행 | `docker-compose.yml` (`db`·`api`·`web` 서비스) |
| 선택 구성 | `infra/api/compose.local-storage.yml`(폴더 저장) · `compose.storage.yml`(S3) · `compose.ai.yml`(AI) |
| EC2 구성 | `infra/api/compose.ec2.yml` · `compose.ec2-https.yml` · `compose.ec2-team.yml` |
| API 이미지 | `infra/api/Dockerfile` (`api`·`api-ai` 대상) |
| 웹 프록시 | `infra/web/` (nginx 설정) |
| 운영 ECS | `infra/ecs/` (Terraform·배포 코드) |
| 운영 도구 | `tools/infra_preflight.py`(점검) · `api_tokens.py`(토큰) · `db_load_roads.py`(기준 자료) · `db_check_privileges.py`(권한) · `db_backup.py`(백업) · `storage_reconcile.py`(파일 정리) |

## 배포

- dev에 병합되고 검사가 통과하면 GitHub Actions가 팀 EC2(Docker Compose)에 자동 배포한다. 절차는 [dev 자동 배포](../dev-deploy/README.md)에 있다.
- DB 구조가 바뀐 배포는 자동으로 멈춘다. 담당자가 백업·복원 확인 뒤 마이그레이션을 적용한다.
- main 릴리스에 `v0.13` 같은 버전 태그를 붙이면 이미지를 ECR에 올리고 운영 ECS를 갱신한다([운영 ECS 배포](DETAILS.md#운영-ecs-버전-태그-배포)).
- 팀 EC2 화면 구성은 [EC2 팀 화면](DETAILS.md#ec2-팀-전용-gis3d-화면), API 로그는 [CloudWatch](DETAILS.md#ec2-api-로그를-cloudwatch에-쌓기)에 있다.

## 더 읽기

| 문서 | 내용 |
|---|---|
| [상세 기록(DETAILS)](DETAILS.md) | [API 실행과 확인](DETAILS.md#공통-api-로컬-실행과-확인) · [실행 전 점검](DETAILS.md#실행-전-점검) · [기능 연결 순서](DETAILS.md#기능-담당자의-공통-api-연결-순서) · [경로 API](DETAILS.md#catalog경로-api의-db-연결) · [Docker 실행](DETAILS.md#공통-api를-로컬-docker에서-실행) · [웹 연결 확인](DETAILS.md#웹-주소에서-공통-api-연결-확인) |
| [CONNECT](../../docs/CONNECT.md) | 파트 간 주소·ID·토큰 위치·호출 순서 |
| [MASTER](../../docs/MASTER.md) | [DB 확장](../../docs/MASTER.md#18-9-db-확장) · [배포 기록](../../docs/MASTER.md#12-8-배포) |
