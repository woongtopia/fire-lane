# CONNECT — 파트 연결 한 장

**현재 분석 설정 — 2026-11-10, [#436](https://github.com/woongtopia/fire-lane/issues/436).** 새 촬영·분석에는 SegFormer 단독 `cfg-segformer-b2-corridor-v1`을 쓴다. DaCUP 설정은 catalog의 선택 목록에서 빼고, 새 촬영·분석 접수는 422 `invalid_input`으로 거절한다. 3D 수동 분석의 설정 ID 입력칸과 GIS 사진창의 DaCUP 보기 탭도 제거한다. 3D 분석 클라이언트는 다른 설정을 사진 업로드 전에 거절한다. 기존 설정 ID와 저장된 분석 결과·근거 조회 API는 보존한다. 아래 11/3의 두 설정 안내는 당시 전환 기록이며, DaCUP 코드 전체 삭제를 뜻하지 않는다.

2026-11-03 사용자 요청으로 기본 분할 모델을 SegFormer B2로 전환한다. 입력 512×512·CPU·GIS 기준 폭·DaCUP·0.3m 단회 차감은 유지한다. 새 설정은 `cfg-segformer-b2-corridor-v1`과 `cfg-segformer-b2-dacup-corridor-v1`이며 DB migration `c361d57d1805`와 B2 가중치를 먼저 준비해야 한다. 과거 B0 설정·분석 이력은 보존하며 새 작업 접수·catalog는 B2 설정만 사용한다. 같은 설정 ID로 제한된 비교·재사용은 B0 결과를 B2 결과로 승계하지 않는다. 이전 B0 대기/임대 만료 작업은 B2로 실행하지 않고 실패 처리한다. 코드 전환과 서버 배포·정확도 검증은 별개다.

파트를 서로 연결할 때 필요한 주소·ID·토큰 위치·호출 순서·기본값을 한 곳에 둔다. 사람과 AI 도구가 연결 작업 전에 이 파일을 먼저 읽는다. 값이 비어 있거나 미정이면 §6의 기본값으로 진행하고 PR 본문에 가정 표를 적는다(AGENTS.md §4, DECISIONS §344). 토큰 원문·비밀번호·EC2 접속 키는 이 파일에 적지 않는다.

2026-10-23 작성. 정본 관계: HTTP 계약은 [09 API 명세서](../outputs/09_API명세서.md), 실행 명령은 [API 실행 안내](../infra/api/README.md#기능-담당자의-공통-api-연결-순서), 최종 화면 흐름은 [PRD §2.3](PRD.md#final-control-screen), 남은 연결 도식은 [06 §2.1](../outputs/06_화면설계서.md#21-최종-관제-화면의-기본-흐름)이다. 이 파일은 그 문서들의 값을 모아 둔 것이며 값이 다르면 정본을 따르고 이 파일을 고친다.

2026-10-28 사용자 설명에 따른 **시나리오 저장 → simulation GIS 안전 경로 검증**의 연결 기준은 [§5.2](#simulation-scenario-flow)에 모은다. #370의 일정·담당 안에서 기존 기능을 연결하며 현재 구현과 구현 예정 항목을 구분한다. 이번 개정은 문서 보완이며 기능 구현·배포·통합 검증 완료가 아니다(DECISIONS §375).

2026-10-29 도착지 선택 후 현재 3D 장면을 반복 촬영하는 연결 초안은 [§5.3](#destination-capture-flow)을 따른다. 저장 결과 조회와 새 촬영을 구분하며, 팀 전달용 요약은 [촬영 대상 API 연결안](../outputs/촬영대상_API_연결안.md)이다.

## 1. 주소

| 대상 | 주소 | 비고 |
| --- | --- | --- |
| 화면과 공통 API(로컬) | `http://127.0.0.1:8080` | Compose `web`. 화면과 `/api/v1`이 같은 주소에서 만난다. nginx가 `/api/v1`을 `api`로 넘긴다 |
| 공통 API 직접 호출(로컬) | `http://127.0.0.1:8001` | Compose `api`. `python -m firelane_api`로 직접 띄워도 같은 포트 |
| PostgreSQL(로컬) | `127.0.0.1:15432` | Compose `db`. 계정·권한은 [API 실행 안내](../infra/api/README.md#공통-api를-로컬-docker에서-실행) |
| 로컬 사진 분석·3D 촬영 저장 | `http://127.0.0.1:8000` 기본, 시연은 `--scene3d 8011` | `tools/serve.py`. `/api/local-segmentation`·`/api/road-widths`는 같은 PC용 개발 경로이며 공통 API가 아니다. 촬영 저장은 nginx `/api/scene3d/`가 여기로 넘긴다 |
| 공통 API(팀 HTTPS) | `https://<재웅이 전달한 이름>/api/v1` | 2026-10-26에 추가한 HTTPS 연결 방식을 아래 신규 팀 서버에서도 이어 사용한다. 인증 방식별 헤더는 §2를 따른다. 주소·공인 IP·SSH 키는 저장소·채팅에 붙이지 않는다. 발급·갱신은 [API 안내의 HTTPS 절](../infra/api/README.md#팀원-https-api-주소ec2), 결정은 DECISIONS §368 |
| 팀 EC2(HTTPS) | Git 제외 `.secrets/ec2-team-site.json`의 주소 | 2026-10-27 신규 EC2 복구·배포. 최초 GIS `/`·3D `/scene3d/integrated/`·API 점검 `/api-check.html`은 팀 화면 로그인, `/api/v1`은 개인 Bearer 인증을 썼다. 11/3 dev `6c1f0770`·DB `b250c46c0794`를 반영해 팀원 4명은 팀 로그인 한 번으로 화면과 `/api/v1`을 함께 쓰며 멘토 계정은 제거했다(DECISIONS §399). 11/3 PR #403의 공개 시연 모드와 11/5 dev `02494eb2`·DB `c361d57d1805`·B2 모델까지 반영돼 현재는 로그인 없이 GIS·3D·`/api/v1`을 쓴다(EXP-20261105-08). 접속값은 저장소·채팅에 붙이지 않는다. [팀 화면 안내](../infra/api/README.md#ec2-팀-전용-gis3d-화면), DECISIONS §398 |

2026-11-11 로컬 전용 분리([#451](https://github.com/woongtopia/fire-lane/issues/451), DECISIONS §423): 공유 기본 화면은 EC2의 GIS `/`와 3D `/scene3d/integrated/`다. API 점검 `/api-check.html`·합성 시험 `/scene3d/?mode=fixture`는 로컬 `http://127.0.0.1:8080`에서 유지하고 새 EC2 릴리스에서는 404로 제외한다. 자동 상태 검사와 실제 API 조회는 유지한다. 작업 브랜치의 코드·검사 준비이며 dev 반영·EC2 적용은 이슈의 실제 배포 근거로 확인한다. 위 표와 아래의 날짜별 API 점검 200은 과거 배포 기록이다.

공통 API 경로 접두사는 `/api/v1`이다. 화면 코드는 `web/js/api-client.js`의 `apiFetch("/roads/status", {query})`처럼 접두사 없이 부른다.

2026-10-27 최초 조회 당시에는 기존 EC2 주소를 사용할 수 없었다. CloudTrail에서 기존 인스턴스의 2026-10-26 14:25:12 KST 종료·삭제 성공을 확인했고 당시 EC2·기존 EBS·스냅샷은 조회되지 않았다. PC의 `FireLane/backups/ec2-retirement-20261026` 백업은 격리 PostgreSQL 18.6에서 31개 테이블·7,463행의 불일치 0건을 확인했다. 이후 사용자 승인으로 신규 EC2에 DB·기존 S3 객체 4개를 복원하고 `c126797e`의 팀 HTTPS 화면을 배포했다. 화면·API 외부 조회는 확인했지만 최종 장애물 전후 분석·우회와 브라우저 조작·렌더링은 미검증이며 #342 전체 완료로 보지 않는다.

## 2. 토큰과 헤더

현재 공개 시연 연결안(2026-11-03, DECISIONS §402, [#402](https://github.com/woongtopia/fire-lane/issues/402)): EC2 팀 화면 구성은 `FIRE_LANE_API_PUBLIC_DEMO=true`로 공개 모드를 명시한다. `/api/photo-mode`는 `{mode:"shared", auth:"public"}`이며 GIS·3D는 같은 출처의 `/api/v1`을 로그인·토큰 입력 없이 사용한다. 화면에는 real·simulation 데이터셋 선택만 남기고, 서버는 고정 작성자 `public-demo`의 공통 자료를 사용한다. 방문자별 세션·자료 영역을 만들지 않는다. `GET /session`은 공개 모드 정보를 주며 쿠키·로그인 세션을 만들지 않는다. 명시적 Authorization은 기존 검사를 받고 worker 권한은 공개하지 않는다. 일반 API는 설정하지 않으면 기존 보호 모드다. 상세 계약은 [09 §1.1](../outputs/09_API명세서.md#11-인증과-권한)을 따른다. 아래 개인 토큰·팀 로그인은 보호 모드의 연결과 과거 배포 이력이다. 이 공개 모드는 2026-11-03 dev 병합·EC2 자동 배포(`8b359354`)로 반영됐고 2026-11-05 dev `02494eb2`까지 올라가 있다.

2026-10-27 팀 화면 배포: 외부 HTTPS에서 팀 로그인 후 GIS·3D·API 점검 화면의 HTTP 200을 확인했다. 화면 로그인과 개인 API Bearer 토큰은 별개이며 GIS·3D의 데이터셋을 `simulation`, 차량을 `vehicle-midsize-pumper-team-v1`로 맞춘다. 기존 팀원 4명의 토큰은 유지하며 멘토는 `simulation` 조회 전용 viewer라 사진 등록·분석 권한이 없다. EC2 3D는 브라우저 촬영 후 기존 공통 API로 등록하고 PC 촬영 저장 API는 사용하지 않는다. 접속 안내는 Git 제외 `.secrets/ec2-team-site.json`, 배포 절차는 [팀 화면 안내](../infra/api/README.md#ec2-팀-전용-gis3d-화면)를 따른다. `127.0.0.1`은 다른 사람에게 보낼 공유 주소가 아니다.

토큰은 `tools/api_tokens.py`로 각자 발급받고 원문은 `.secrets/clients/<토큰 ID>.token`에만 둔다. `.secrets/`는 Git에서 제외된다. 원문을 채팅·DM·이슈·로그·화면에 붙이지 않는다. 기존 GIS 토큰 입력 방식은 탭의 sessionStorage에만 보관하며, 팀 로그인 화면과 현재 3D 화면에는 별도 토큰 입력칸이 없다.

팀 로그인(2026-10-30 코드, DECISIONS §399): 팀 사이트의 화면 코드는 토큰 대신 같은 출처의 HttpOnly 세션 쿠키로 `/api/v1`을 부른다. `Authorization`을 붙이지 않고 `X-Dataset-Id`·`Idempotency-Key` 규칙은 같다. `web/js/api-client.js`의 `apiFetch`가 `/api/photo-mode`의 `auth:"login"`에 따라 자동으로 고르므로 기능 코드는 바꾸지 않는다. 3D의 사진 분석·시나리오 저장/불러오기·자동 촬영도 로그인 세션을 사용한다. 3D API 주소칸은 남기고 같은 주소의 `/api/v1`을 사용하며, 세션이 끝나면 다시 로그인한 뒤 같은 요청을 재시도한다. 로그인 아이디는 `tools/api_tokens.py set-login`으로 기존 토큰에 연결한다([팀 화면 안내](../infra/api/README.md#ec2-팀-전용-gis3d-화면)). 다른 출처의 화면(예: 로컬 8011 3D)에서 쿠키로 EC2 API를 부르지 않는다. API 직접 호출의 Bearer 인증은 유지한다.

```powershell
# 처음 한 번은 --create 를 붙인다. 만료시각(UTC)은 반드시 적는다.
uv run --no-sync python tools/api_tokens.py issue --token-file .secrets/api_tokens.json `
  --token-id <토큰 ID> --actor-id <이름> --role <역할> --dataset simulation --dataset real `
  --expires-at 2026-11-13T00:00:00Z --secret-out .secrets/clients/<토큰 ID>.token
uv run --no-sync python tools/api_tokens.py list --token-file .secrets/api_tokens.json
```

| 역할 | 할 수 있는 것 | 누가 쓰나 |
| --- | --- | --- |
| `viewer` | 읽기 | 확인용 |
| `operator` | 읽기 + 사진 등록·분석 요청·경로 요청·관제 선택·표시 이벤트 | 가연·지혜·진욱의 화면 호출 |
| `reviewer` | operator + 사람의 통행 판단 등록·취소 | 지혜(관제자 판단 화면) |
| `worker` | 내부 작업 수령·결과 제출(읽기 없음) | 가연의 분석 작업자 |

기능 요청에는 `X-Dataset-Id: real|simulation`을 붙인다. 보호 모드의 직접 호출에는 `Authorization: Bearer <토큰>`이 필요하며, 팀 로그인은 같은 출처의 쿠키를 사용하고 공개 시연은 인증 헤더 없이 호출한다. POST·PUT에는 `Idempotency-Key`를 붙이고 같은 요청을 다시 보낼 때는 처음 키를 그대로 쓴다. 응답의 `X-Request-Id`로 서버 로그의 같은 `request_id`를 찾는다. 공통 오류는 `{error: {code, message, fields, request_id}}` 형식이며 코드와 HTTP 상태는 `src/contracts/api_v1.py`의 `ERROR_STATUS`를 따른다.

시험 토큰은 담당별로 하나씩 둔다. 실제 토큰 ID는 재웅이 발급 뒤 아래 표에 ID만 적는다.

| 담당 | 역할 | 데이터셋 | 토큰 ID |
| --- | --- | --- | --- |
| 지혜 | reviewer | real·simulation | `trial-marscoolcat` |
| 가연 | reviewer | real·simulation | `trial-gayeoniii` |
| 가연 분석 작업자 | worker | real·simulation | `trial-gayeoniii-worker` |
| 진욱 | reviewer | real·simulation | `trial-wlsdnr052475` |

10/22 발급 trial 토큰은 모두 reviewer·real·simulation이며 reviewer는 operator 권한을 포함한다.

## 3. ID 체계

| ID | 형식·예 | 출처 |
| --- | --- | --- |
| 데이터셋 `X-Dataset-Id` | `real`(현장 사진) · `simulation`(3D 가상 사진) | `src/contracts/api_v1.py` DATASETS. 3D 클라이언트는 `simulation` 고정 |
| 도로 `road_segment_id` | `DM-192892-283592-W4QT` (기존 `seg_uid` 그대로) | `web/data/segments.geojson`, DB `road_segment.id`(`tools/db_load_roads.py`) |
| 차량 `vehicle_profile_id` | `vehicle-midsize-pumper-team-v1`(중형 2.5m) · `vehicle-narrow-pumper-team-v1`(경형 1.9m) | 경로 성공률 KPI의 팀 임시 차량 2종. `src/contracts/navigation.py` `TEAM_VEHICLE_WIDTHS_M`, DB 행은 `tools/db_load_roads.py`(DECISIONS §317·§372). 서버 반영 여부는 §5.1 차량 표 |
| 분석 설정 `config_id` | `cfg-segformer-b2-corridor-v1` | 3D 클라이언트 기본값(`scene3d/cctv/analysis-input.js`). 0.3m 차감·노랑 상한 0.3m는 이 설정에 묶인다 |
| GIS CCTV 지점 `cctv_site_id` | `CCTV-46d1bd3bd3915152b3c79e1ca8087a76` (`CCTV-` + 32자리) | 공공 `web/data/cctv.geojson` 104개와 `web/real-cctv-sites.geojson`의 팀 추가 1개를 real·simulation에서 같은 ID로 표시·등록한다. 팀 지점 `CCTV-b2353ec753b15bbb98ab7609644b2641`은 3D GCTV 105로 연결한다. 현장 사진과 가상 사진은 데이터셋별로 분리한다(DECISIONS §459) |
| 등록 GCTV | 공공 내부 지점은 `gis-cctv-site-<n>`, 팀 내부 지점은 GIS의 `CCTV-<32자리>` 그대로. 서버 등록에는 모두 GIS CCTV ID 사용 | 기준 `scene3d/cctv/generated/cameras.json`과 확장 `camera-expansion.json`. 공공의 `<n>`·`source_feature_index`는 feature 순번이며 화면 번호와 다르다. 팀은 `source_feature_index: null`과 별도 `team_source_feature_index`·출처를 쓴다(§5.1, DECISIONS §459) |
| 사용자 설치 가상 CCTV | `virtual-cctv-{session_id}-{number}`, 화면 이름 `가상 CCTV n` | 설치 세션은 영문·숫자·`_`·`.`·`-` 1~128자, 저장 번호는 1~999999. 이동·회전 확정은 새 설치 ID이며 표시 번호와 Undo는 보존한다. 서버 연결·배포 조건은 §5.2 |
| 서버 시나리오 `scenario_id` | `POST /scenarios` 응답의 새 ID와 자동 이름 `시나리오 N` | 새 저장은 새 시나리오다. 부분 카메라 등록의 재시도는 기존 응답 ID를 유지하며 로컬 장면 파일만으로 서버 등록을 대신하지 않는다 |
| 실행 추적 `client_run_id` | 화면이 만드는 UUID | 09 §7.1. 사진 등록부터 경로 표시까지 같은 값을 유지 |
| 재전송 키 `Idempotency-Key` | 화면이 만드는 UUID, 요청마다 하나 | 09 §1 |

S3 보관 용도(2026-10-27): 사용자 선택에 따라 기존 현장 사진 7장과 CCTV·도로 대응 기록을 `service/real/`에, 분리 시작 시점의 3D 사진·촬영 기록 618개를 `experiments/simulation/`에 복사 보관했다. 현장/가상을 뜻하는 `real/simulation`과 실제 사용/실험을 뜻하는 `service/experiments`는 구분한다. 최종 발표에 채택할 3D 사진은 나중에 선별한다.

이번 작업은 보관용 분류다. 기존 API의 객체·DB 키·IAM·자동 저장 경로는 유지했고, 기존 참조 객체 618개도 보존했다. API 신규 저장은 여전히 `real/...`·`simulation/...`을 사용하므로 폴더 분리가 GIS 조회나 분석 결과 게시를 격리하지는 않는다. 상세 범위는 [팀 배포 안내](../infra/api/README.md#ec2-팀-전용-gis3d-화면)를 따른다.

## 4. 공통 API 현황

2026-10-26 확인: 문서·CI PR #341(514da8f)와 사진 API 통합 PR #352(994a830)는 dev에 병합됐다. #328의 분석 작업도 #352를 통해 반영됐다. 남은 GIS·3D 연결과 첫 전체 실행은 [이슈 #342](https://github.com/woongtopia/fire-lane/issues/342)에서 확인하며 서버 병합을 전체 실행 성공으로 보지 않는다.

아래 표는 기능별 연결 상태를 기록한다. 가상 CCTV 등록·조회, 시나리오별 사진·도로 상태 조회와 시나리오 삭제 서버 API는 [PR #414](https://github.com/woongtopia/fire-lane/pull/414)로 dev에 반영됐다. #430의 GIS는 선택한 시나리오의 가상 CCTV·사진·도로 상태를 이 계약으로 조회한다. 이번 시연·KPI의 경로는 GIS 엔진으로 계산한다. EC2 배포와 3D·GIS 전체 검수는 별도로 확인한다. [API 명세 §2.1](../outputs/09_API명세서.md#simulation-scenario-contract)

| 주소 | 코드 상태(2026-10-26) | 제공 | 호출 |
| --- | --- | --- | --- |
| `GET /health` | 있음. worker·model이 `unknown`이면 전체 503 | 재웅 | 전원(실행 확인) |
| `GET /catalog` | 있음(`src/firelane_api/features/navigation.py`) | 지혜·재웅 | 가연·진욱(도로·차량·설정 목록) |
| `GET /roads/status?vehicle_profile_id=…` | 있음(`src/firelane_api/features/roads.py`). #352의 게시된 분석 결과·사진을 조회하며 미관측 도로는 `observation_state: missing`으로 반환 | 지혜(조회) · 가연(분석 결과 게시) | 화면·3D |
| `GET /road-graph` | 있음 | 지혜 | 경로 계산 |
| `POST /control-sessions` → 201 | 있음 | 지혜 | 화면(신고 시작) |
| `POST /route-queries` → 202 · `GET /route-queries/{id}` | 있음. 저장소 독립 경로 계산까지 로컬 DB에서 확인(DECISIONS §336) | 지혜 | 화면 |
| `POST /photos` · `GET /photos?camera_id=` · `GET /photos/{id}` · `GET /photos/{id}/content` · `PUT /photos/{id}` | dev 반영(#352, DECISIONS §346). #335 구현 기반에 3D simulation 입력을 더함. **3D 사진은 camera_id(GIS cctv_site_id)·scenario_id·scene_version·experiment_manifest 필수**, 데이터셋은 source_kind와 일치 | 재웅(뼈대) · 가연(분석 쪽) · 지혜(조회 쪽) | 3D(등록), 화면(CCTV별 조회) |
| `POST /analysis-jobs` · `GET /analysis-jobs/{id}` | dev 반영(#352에 #328 구현 통합). 결과는 `GET /roads/status`에 게시. #335의 `/photos/{id}/analyze`·`/photo-road-widths`는 쓰지 않는다 | 가연(통합 분석·건너뛴 등록 검사 확인) | 3D(이미 호출), 화면(PR #335의 공통 API 연결) |
| `POST /scenarios` · `GET /scenarios` · `GET /scenarios/{id}/content` · `GET /scenarios/{id}/thumbnail` | 2026-10-29 part/3d에 장면 저장·미리보기 보관함 구현. simulation만 허용하며 공통 토큰·멱등 키 사용. 2026-10-30 `f6a7b8c9d0e1`을 포함한 DB head `bf8dfba43a6e`와 dev `2dd8a514`를 EC2에 반영했다(검증 범위는 MASTER §12-8). GIS 시나리오 선택·일괄 촬영은 별도 | 진욱(장면 저장·화면) · 재웅(공통 서버·DB 적용 검토) | 3D |
| `POST /scenarios/{id}/virtual-cameras` · `GET /scenarios/{id}/virtual-cameras` · `DELETE /scenarios/{id}` · `GET /photos?scenario_id=` · `GET /roads/status?scenario_id=` | 2026-11-05 구현·part/infra 반영(09 §2.1, DECISIONS §411, 마이그레이션 `d2e3f4a5b6c7`, 로컬 DB HTTP 확인 EXP-20261105-07). simulation만. 3D가 설치 때 만든 `virtual-cctv-<세션>-<번호>` ID와 위경도·방향·연결 도로를 시나리오에 등록하고, 등록된 가상 CCTV ID로 `POST /photos`를 받는다. 삭제는 가상 CCTV·사진·파일·분석 결과를 지우고 되돌린 도로 목록을 응답한다. 서버는 dev에 반영됐다. GIS의 시나리오 선택·조회는 #430, 3D 등록 호출은 #432의 범위다. EC2 적용과 팀 화면 검수는 남아 있다 | 재웅 | 진욱(등록·삭제), 지혜(시나리오별 조회·바뀐 도로 반영) |
| `GET /analysis-results/{analysis_result_id}/segmentation` | 구현(DECISIONS §382·§383-1). 차량 분석·시나리오 이력 통합 a7b8c9d0e1f2 → 그림 저장 7c2d91e4a6b8 순서이며 2026-10-30 dev `2dd8a514`와 함께 EC2에 반영했다. 결과 ID는 `GET /roads/status`의 `analysis_result_id` 또는 작업 조회의 `result.analysis_result_id`. 응답은 `firelane.segmentation-preview.v1` 그대로라 `web/js/segmentation-preview.js`로 푼다. real·simulation 모두 저장하며 real에서 숨기는 것은 화면 몫 | 재웅 | 화면(simulation 표시 가연, real 숨김 지혜) |
| `GET /analysis-results/{analysis_result_id}/measurement` | 구현(DECISIONS §395, 09 §3.5a). 촬영 요청 bf8dfba43a6e → 측정 근거 209d16c24e17 순서이며 dev·서버 반영 전. 폭 계산기 출력 `firelane.photo-width.v2`(ROI·scan·bottleneck, 원본 픽셀 좌표) 그대로다. 화면은 다시 계산하지 않고 그린다. simulation 사진창은 촬영 항목 → 이 화면의 분석 작업 → `roads/status` 순서로 결과 ID를 찾고, 원본 해시·크기가 같을 때만 그린다. 기록 없는 과거 결과는 404이며 화면은 재분석 필요로 표시한다. 로컬 `serve.py` 중계도 이 조회 GET만 허용한다 | 재웅 | 화면(simulation 표시 가연, real 숨김 지혜) |
| `GET /analysis-results/{analysis_result_id}/obstacles` · 기존 DaCUP 결과 | 저장된 장애물 마스크 조회는 유지한다(DECISIONS §396, 09 §3.5b). 2026-11-10 #436에 따라 DaCUP 설정은 새 선택·접수에서 제외하며, 새 작업은 `cfg-segformer-b2-corridor-v1`을 쓴다. 과거 설정·분석 이력은 삭제하지 않는다 | 재웅 | 기존 저장 근거 표시(가연·지혜) |
| `PUT /control-sessions/{id}/selection` | 명세만. 발표까지 범위 밖(#262 종료) | 없음 | 없음 |
| `POST /roads/{id}/manual-judgments` · `GET` 이력 · `POST /manual-judgments/{id}/revocation` | 2026-11-05 서버 구현(DECISIONS §410, 09 §6). #414로 dev에 반영됐으며 EC2 적용은 별도다. 마이그레이션 fa99c51b9ed0(c361d57d1805 다음). real·simulation 모두 저장하고 `GET /roads/status`의 `manual_judgment`·`effective_passability`에 반영한다(응답 필드는 그대로). 등록은 reviewer, 이력은 viewer다. 판단을 경로에 쓰려면 `expires_at`(미래 UTC)을 보내야 한다. null이면 `needs_review`로 저장돼 적용되지 않는다. `reason`·`observation_scope`·`evidence_ref`는 공백 불가다. `expected_status_version`·`based_on_analysis_result_id`는 `GET /roads/status` 항목의 `version`·`analysis_result_id`를 그대로 보낸다. 로컬 `serve.py` 중계도 세 경로를 허용한다. 공용 GIS의 신고별 판단은 아래 신고 API를 사용한다 | 재웅(서버) | 지혜(화면 연결·탭 판단 교체) |
| `PUT·GET /incidents/{uuid}` · `POST …/judgments` · `POST …/judgments/{id}/revocation` · `POST …/judgments/{id}/recheck` | 신고 링크로 출발·도착·차량·판단을 복원한다. 서버는 같은 신고의 연속 프레임에서 변화 지속과 빨강·노랑이 확인된 판단만 재검토로 전환한다. 이전 [PR #414](https://github.com/woongtopia/fire-lane/pull/414)의 도로 단위 기한제 이력은 신고에 자동 이관하지 않는다. 요청·권한·버전은 [09 §6](../outputs/09_API명세서.md#6-사람의-검토), 공용 반영 순서는 [API README](../infra/api/README.md#신고별-관제-판단을-공용-서버에-연결할-때)를 따른다. | GIS·서버 | 화면·3D 촬영 회차 |
| `GET /photos/{id}/frame-comparison` | 두 사진의 버전을 지정해 기존 비교기의 변화·무변화·비교 불가를 읽는다. GIS는 같은 신고·방향의 연속 사진에만 사용한다. 로컬 연결 준비, 배포 전. | 서버·GIS | GIS |
| `POST /client-events` | 명세만. 발표까지 범위 밖(#264 종료) | 없음 | 없음 |
| `POST /api/v1/capture-requests/{id}/display` | 서버 구현(DECISIONS §430, 09 §7.2). GIS가 보고한 표시 결과·표시 시각(UTC)·경과 시간을 `capture_display` 로그로 남긴다. dev·EC2 반영 전, GIS 전송은 #462의 G1 | 서버 | 없음(GIS 예정) |
| `POST /api/scene3d/capture-requests` → 201 · `GET …?status=pending` · `PATCH …/{id}` | 있음(`tools/serve.py --scene3d`, #347 재웅 몫, 메모리 저장). GIS가 `{camera_id, road_segment_id, requested_by, client_run_id}`를 넣으면 3D가 목록을 보고 찍은 뒤 `{status:"done", photo_path}`로 보고. 30초 안에 보고가 없으면 `expired`. 공통 API(/api/v1)가 아니라 이 PC의 serve.py 주소이며 로컬 선택 구성의 nginx가 8080에서 8011로 넘긴다 | 재웅 | 지혜(넣기), 진욱(보기·완료) |
| `POST /api/v1/capture-requests` · `GET` 목록/단건 · `PUT …/{id}` | 구현(DECISIONS §383, 09 §2.2). 그림 저장 7c2d91e4a6b8 → 촬영 요청 bf8dfba43a6e 순서이며 2026-10-30 dev `2dd8a514`와 함께 EC2에 반영했다. 실제 GIS·3D 전체 연결 검수는 별도다. simulation 도착지의 대상 CCTV 한 회차를 접수하고 지정 3D 탭이 방향별 촬영·등록·분석을 보고한다. Compose 웹 8080과 EC2 팀 화면에서 쓴다. 이번 신고 판단 연결로 로컬 `tools/serve.py`의 공용 API 중계에서도 같은 요청을 전달한다. 2026-11-05 작성·11-10 PR #438로 dev에 반영한 선택 필드 `road_segment_ids`(안전 경로가 지나는 도로만 촬영, 최대 200개, DECISIONS §418, 마이그레이션 `e7c41a9d3b52`)는 이번 PR #432의 3D 방향 필터가 사용한다. GIS의 실제 요청 연결·EC2 반영·전체 촬영 검증은 별도다 | 재웅(서버 접점) | 지혜(접수·소비·취소), 진욱(촬영·보고), 가연(비교·재사용) |

2026-10-26 3D_TEST의 3D 클라이언트는 촬영 시 카메라 자료의 `source_properties.cctv_site_id`를 조건 JSON의 `camera.cctv_site_id`에 고정하고, 사진 등록의 `metadata.camera_id`로 전달한다(DECISIONS §349). `source_feature_index`와 내부 지점 ID의 대응·GIS ID 형식·중복도 검사하며 GCTV 표시 번호로 ID를 만들어내지 않는다. 촬영 후 다른 등록 GCTV를 선택해도 촬영 사진의 ID를 유지한다. GIS ID가 없는 사용자 설치 CCTV는 로컬 촬영을 유지하되 `등록 GCTV만 공통 API로 보낼 수 있음`을 표시하고 공통 등록을 막는다. GIS ID가 기록되지 않은 이전 촬영분은 다시 촬영해야 한다.

GIS 화면(PR #335)은 공유 모드에서 `POST /analysis-jobs`와 `GET /roads/status`를 사용하고 같은 simulation 데이터셋의 CCTV 사진을 조회하도록 연결했다. 기본 로컬 모드는 개발 분석 경로를 유지하며 공유 실패의 자동 대체로 쓰지 않는다. catalog의 시연 기준 차량을 선택하고 같은 데이터셋의 사진·도로 상태를 확인한다. 서버·3D 클라이언트의 dev 반영과 GIS 구현만으로 실제 3D→GIS 전체 실행을 완료로 보지 않으며 #342에서 팀 실행 환경과 함께 검증한다.

`GET /roads/status` 응답 한 항목의 형태는 다음과 같다. 분석 결과가 들어오면 `ai_color`·`raw_free_width_m`·`free_width_m`·`analysis_result_id`가 채워진다.

```json
{
  "road_segment_id": "DM-192892-283592-W4QT",
  "vehicle_profile_id": "vehicle-midsize-pumper-team-v1",
  "version": 1,
  "observation_state": "missing",
  "has_cctv": null,
  "captured_at": null,
  "updated_at": "2026-10-23T09:00:00Z",
  "analysis_result_id": null,
  "ai_color": null,
  "raw_free_width_m": null,
  "free_width_m": null,
  "manual_judgment": null,
  "effective_passability": "review_required",
  "reason_code": "no_observation"
}
```

## 5. 연결 네 개와 주인

끄는 쪽이 주인이다. 제공하는 쪽은 예시 요청·응답 한 쌍과 ID 목록만 책임진다. 선행 작업이 끝나지 않았어도 §6 기본값과 09의 응답 형식으로 시작한다. 아래는 #342의 기존 버튼을 이용한 단건 연결 기준이다. #347의 선택 촬영 요청 구현과 §5.2의 시나리오 일괄 저장 목표를 구분하며, 현재 안전 경로의 도로를 먼저 촬영하고 이번 출동에서 차단돼 경로에서 빠진 도로도 다시 확인하는 흐름은 2026-11-11 구현했다([#416](https://github.com/woongtopia/fire-lane/issues/416), PR #450, §5.3). 안내할 경로가 없어도 차단 도로를 다시 촬영해 통행 가능해진 도로를 경로 후보에 돌려놓는다. 시험 구간·CCTV 대응표·사진 세트는 #346에서 고정하며 표의 아직 비어 있는 값을 완료로 간주하지 않는다.

| 번호 | 연결 | 주인 | 제공 | 끝났다고 보는 기준 |
| --- | --- | --- | --- | --- |
| 1 | 신고 시작 → 시험 구간의 검토 대상 CCTV 목록 | 지혜 | 진욱(촬영·등록 방법) | #342 첫 연결은 기존 3D 버튼으로 촬영·등록·분석한다. GIS 요청이 3D에 도착해 새로 촬영하는 동작은 선택 이슈 #347에서 확인한다 |
| 2 | 3D GCTV ↔ GIS `cctv_site_id` ↔ `road_segment_id` 대응표와 사진 전달 | 진욱 | 지혜(시험 구간 CCTV 목록) | 시험 구간 CCTV마다 번호·촬영 방향·도로 ID가 표에 있고, 찍은 사진이 `POST /photos`로 들어간다 |
| 3 | 사진·판정 → 신고별 검토 목록과 팝업 | 가연 | 지혜(팝업·목록 자리) | 이번 신고 사진만 팝업에 뜨고 제외된 도로의 사진도 열린다 |
| 4 | 관제자 "가능" → 초록·가중치 1 → 재계산 | 지혜 | 가연(최종 상태 의미 확인) | 가능 입력 뒤 지도색이 초록, 경로가 다시 계산되고 AI 원본 값은 그대로다 |

실행 순서는 [API 안내의 로컬 시연 순서](../infra/api/README.md#로컬-시연-순서db--api--웹--분석-작업자)를 따른다. 토큰·로컬 저장 폴더·`serve.py --scene3d 8011`을 먼저 준비한다.

### 5.1 시험 구간 (#346의 후보와 확인한 입력)

2026-10-26 재웅 초안을 현행 도로망으로 점검했다. 이번 지혜 파트 작업의 첫 시험 입력은 **동부소방서 → 도착 A**로 선택한다. 정상·우회·경로 없음을 같은 도착지에서 확인할 수 있기 때문이다. 팀 공통 시험 세트 반영·두 번째 차량·3D 배치 확정과 두 PC 재현은 [#346](https://github.com/woongtopia/fire-lane/issues/346)의 남은 완료 조건이다. 연기된 #342 첫 통합 실행은 지혜·진욱 복귀 다음 날 09:00이며 날짜는 미정이다([일정 댓글](https://github.com/woongtopia/fire-lane/issues/342#issuecomment-6406279870)).

| 항목 | 고정해서 전달할 후보 값 | 의미 |
| --- | --- | --- |
| 출발 시설 | 동부소방서, 경도 126.914765·위도 35.154579 | `web/data/stations.geojson`의 시설 위치. 기본 GIS 첫 진입 시 출발지에 자동 지정 |
| 출발 도로 노드 | `RN-1922625-2842561`, 126.915081·35.154657 | 시설과 도로 접점은 다르며 접근 구간의 실제 통행은 미검증 |
| **도착 A 선택** | `RN-1933350-2834914`, 126.926858·35.147772 | 백서로224번길 안쪽. 마지막 `DM-193327-283490-U9HZ`를 막으면 경로 없음 |
| 도착 B 보조 후보 | `RN-1933245-2836114`, 126.926741·35.148853 | 장동로43번길 앞. 첫 CCTV56 차단의 우회 비교용 |
| 시연 PC 구성 | PC 한 대의 같은 브라우저에 GIS 탭과 3D 통합 화면 탭을 함께 띄운다. 두 탭의 시나리오와 촬영 탭 ID를 같게 둔다. #484 자동 연결은 GIS 문서별 고유 ID를 전달하며, `tab-demo-1`은 수동 연결 시험용으로만 쓴다 | [#347](https://github.com/woongtopia/fire-lane/issues/347)의 전제. 3D 탭이 `GIS 요청 대기` 상태여야 새 사진이 찍힌다(§5.3). 3D 탭이 없으면 촬영 요청은 120초 뒤 만료되고 사진창은 마지막 저장 사진을 보여 준다. 지금 화면(§5.4)은 같은 브라우저의 탭끼리만 전달된다. 2026-11-13 팀 서버에서 이 구성으로 촬영·분석·경로 갱신과 3D 탭을 닫은 경우를 확인했다 |

**차량 입력과 준비 상태**

| 차량 ID | 입력 전폭·근거 | 현재 범위 |
| --- | --- | --- |
| `vehicle-midsize-pumper-team-v1` | 2.50m. `web/data/vehicle_spec.json`·`src/contracts/navigation.py`, DECISIONS §317의 팀 임시값 | 기존 API 기준. 특정 실차 제원·미러 포함 범위 미확인. 3D 중형 모형의 2.31m와 다름 |
| `vehicle-narrow-pumper-team-v1` | **1.90m**. 소방청 KFS-1-0073-2025-00 §3.3 경형 "전폭 1.9m 이하"의 규격 상한. 넣기 도구가 `sources.yaml`의 `vehicle_profiles.items.pump_light`에서 읽는다(3D 경형 모형과 같은 값). 보조 출처는 [가연의 출처 댓글](https://github.com/woongtopia/fire-lane/issues/346#issuecomment-6407875707)(한국소방산업기술원 「제원(제6조)」 1,900mm 이하). DECISIONS §372 | 동부소방서 차량 실측이 아니며 미러 포함 범위 미확인(`width_basis=unknown`). 2026-10-28 넣기 도구·catalog·경로 접수·사진 분석 접수가 이 ID를 받도록 로컬 커밋했다. **EC2 DB 반영은 아직**이며 재웅이 새 API를 올린 뒤 넣기 도구로 더한다. 반영 전에는 서버에서 이 차량으로 분석·경로를 실행할 수 없다 |

**CCTV와 실제 보유 사진 대응**

`scene3d/cctv/generated/cameras.json`의 첫 네 지점은 아래 GCTV 번호이며 GIS ID·경위도가 `web/data/cctv.geojson`의 해당 feature와 일치한다. 표시 번호 대신 GIS ID로 등록한다. 사진 7장은 `web/assets/demo/cctv/`에 실제 존재하며 `web/demo-photo-sites.json`·`web/demo-road-photos.json`의 연결을 아래처럼 읽는다. 모두 2026-09-23 현장 스마트폰 사진으로 실제 CCTV 영상·실측 시야가 아니다.

| 3D 카메라 | GIS `cctv_site_id` | 위치 | 사진 → 연결 도로 | 시험 역할 |
| --- | --- | --- | --- | --- |
| `gis-cctv-site-56` · GCTV 4 | `CCTV-3e3901698cac531b95efc23c717fac6a` | 동계천로 162 | `photo-4774.jpg` → `DM-193325-283628-1GLE` 백서로(기준 폭 6.77m), 남쪽 방향 | **첫 실행용**. A 원래 경로에 포함되며 이 도로 차단 시 우회 가능 |
| `gis-cctv-site-51` · GCTV 1 | `CCTV-1198976540e158cf8d32e5a83a5ca80e` | 장동로43번길 10 | `photo-4777.jpg`·`photo-4780.jpg` → `DM-193292-283547-YR44`(4.47m), 북쪽·남쪽 방향 | A 우회 경로의 장동로43번길 근거. 원래 경로가 지점 옆 백서로를 지난다는 사실과 사진의 연결 도로를 구분 |
| `gis-cctv-site-54` · GCTV 3 | `CCTV-50e3d34ace375d9198ef46fd5d1ef3b8` | 백서로224번길 2 | `photo-4754.jpg` → `DM-193327-283490-U9HZ`(4.29m), 동쪽. `photo-4757.jpg`·`photo-4760.jpg` → `DM-193322-283550-1GLE`, 북쪽. `photo-4763.jpg` → `DM-193315-283468-1GLE`(5.21m), 남쪽 | A 종단 차단/우회 근거. 같은 CCTV의 네 사진을 모두 224번길 사진으로 취급하지 않음 |
| `gis-cctv-site-52` · GCTV 2 | `CCTV-5ac5e90a6ad75c6796d78b57cc90fda2` | 백서로 219 | 등록 현장 사진 없음. 주변 `DM-193289-283427-1GLE`(12.8m)은 사진 검수 연결이 아님 | A 정적 경로 밖 보조 지점. #345 사진 표시 시험에는 실제 가상 촬영이 먼저 필요 |

현장 사진의 북/남/동 표시는 사진 설명에 따른 화면용 방위이며 실측 카메라 자세가 아니다. 3D는 촬영 JSON의 방향 ID·각도·도로를 확인한다. 이전 GCTV4-3 정상·일반차량 촬영 기록([EXP-20261026-03](../data/field/experiments/EXP-20261026-03/inputs.md))은 ID 전달 검수이며 PNG는 해당 실행 PC에 보관돼 있다. 그 기록을 아래 세 배치의 사진·기하 정답으로 대신하지 않는다.

**경로 후보의 정적 확인 — 실제 통행 판정이나 KPI 결과가 아님**

[EXP-20261026-04 입력](../data/field/experiments/EXP-20261026-04/inputs.md)에 기대 조건을 먼저 기록하고 기존 `tools/db_load_roads.py`의 도로망과 `firelane_api/navigation_engine.py`를 사용했다. 1,290구간·1,144노드에서 모든 미관측 도로를 폭 null·회색으로 유지하고 지정 도로만 시험용 불가로 입력했다. 아래 거리는 이 조건의 관찰값이며 사진 분석 뒤의 차량별 거리·색을 보장하지 않는다. [결과 JSON](../data/field/experiments/EXP-20261026-04/EXP-20261026-04-results.json)에 전체 도로 순서·방향·코드 및 자료 해시를 보관했다.

| 후보·배치 | 실행 전 기대 조건 | 정적 확인 결과 |
| --- | --- | --- |
| A · 정상 | 출발→CCTV56 백서로→`DM-193322-283550-1GLE`→224번길 종단으로 연결 | 1,536.3m, 미확인 포함 |
| A · CCTV56 한 구간 차단 | `DM-193325-283628-1GLE` 제외, 장동로43번길→장동로→백서로 남쪽→같은 224번길 종단으로 우회 | 1,598.4m, +62.1m, 미확인 포함 |
| A · 종단 차단 | `DM-193327-283490-U9HZ` 차단 시 같은 도착 노드로 연결 불가 | `completed` + `unreachable` + `no_passable_route`. 계산 오류와 구분 |
| B · 정상/56 차단 | 원래 경로 연결, 56 차단 뒤 해당 도로를 피하는 더 긴 경로 | 1,397.2m / 1,706.5m(+309.3m), 미확인 포함 |

실제 3D 시험의 **배치별·차량별 기대 조건 초안**은 아래와 같다. 장애물 치수·독립 남은 폭을 받기 전에는 차량별 색이나 성공을 확정하지 않는다. 두 차량 모두 같은 출발·도착 A와 같은 배치 사진을 사용하며, 관제 가능/불가 변경은 원본 AI 결과와 별도 사례로 기록한다.

| 배치 후보 | 2.50m 차량의 기대 조건 | 1.90m 차량의 기대 조건 | 확정에 필요한 입력 |
| --- | --- | --- | --- |
| 정상 | 독립 정답상 원래 경로가 허용되면 해당 정책의 연결 경로 표시 | 같은 조건. 단순히 좁은 차량이라고 초록을 가정하지 않음 | 원래 경로 관련 구간의 독립 폭·기대 색 |
| 56 차단·우회 | 56 도로가 불가이고 우회 구간이 허용되면 56을 제외한 A 경로 | 독립 정답상 56도 불가라면 우회. 좁은 차량만 허용되는 배치는 별도 기대값으로 고정 | 56 및 장동로43번길 우회 구간의 장애물·남은 폭, 각 차량 판정 |
| 54 종단 차단 | 224번길 종단이 불가이면 경로 없음 | 종단이 이 차량에도 불가일 때 경로 없음 | 종단의 독립 남은 폭·촬영 방향. 두 차량 모두 막히는 배치인지 확인 |

**다음 입력과 재현 절차**

- 지혜·가연·재웅: 위 A 선택과 차량 2종을 #346의 공통 시험 세트에 반영한다. 두 번째 차량은 재웅이 서버에 반영한 뒤 `GET /catalog`의 `vehicle_profiles`에 두 ID가 나오는지 확인한다. 사진 하나는 `POST /analysis-jobs` 한 번만 접수한다. 차량은 하나만 보내도 서버가 같은 폭으로 두 차량의 도로 상태를 함께 기록한다(DECISIONS §373, 서버 반영 전). 차량별 결과는 `GET /roads/status?vehicle_profile_id=...`로 본다. 가연은 현장 **평소/주차됨 두 상태 세트**의 실제 파일·촬영 시각·같은 도로 대응을 제공한다. 현재 7장은 방향·구도가 달라 두 상태 세트로 확정할 수 없다.
- 진욱: 정상/56차단/54종단차단 각각의 장면 버전·객체 치수/배치·촬영 PNG·조건 JSON·AI와 독립적인 남은 폭을 제공한다. 지혜는 그 값으로 위 차량별 기대 조건을 실행 전에 확정한다.
- 사진 교체는 해당 데이터셋(`real`/`simulation`)과 CCTV·도로 연결을 유지해 공통 사진 API로 등록/갱신한 뒤 `POST /analysis-jobs`로 새 분석하고, `GET /roads/status`와 새 사진/분석 ID를 확인한다. 파일명이나 과거 결과를 바꾸는 것만으로 새 분석 성공을 만들지 않는다.
- 두 PC에서 같은 커밋·그래프 해시·차량/설정·사진 해시·CCTV/도로·기대값을 맞춘 후 별도 실행 ID로 기록한다. 도로 순서·최종 색·실패 사유가 같은지 비교한다. 이번 정적 진단·모델 파일 존재 확인은 이 재현 검사를 대신하지 않는다.

<a id="simulation-scenario-flow"></a>

### 5.2 가상 CCTV·시나리오와 GIS 경로 연결

**기준과 범위.** [#370](https://github.com/woongtopia/fire-lane/issues/370)과 2026-10-28 사용자 설명을 따른다. GIS 화면 하나에서 토큰 입력 때 선택한 `real`/`simulation` 데이터셋을 사용하고 서버도 두 스키마로 분리한다. real 관제 시연은 팀이 촬영·가림 처리한 현장 사진과 촬영 시각을 표시하며 분석 그림은 숨긴다. simulation은 3D 사진과 분석 그림으로 검증한다. 두 화면의 데이터셋별 표시 정리는 아래 남은 작업이며 실제 CCTV 수신·상시 영상 분석을 추가하지 않는다.

**#421 연결 — 2026-11-08.** 3D는 서버에 장면을 저장한 뒤 응답 `scenario_id`로 `POST /scenarios/{id}/virtual-cameras`를 호출한다. 본문은 `camera_id`, `display_number`, `longitude`, `latitude`, `heading_deg`, `road_segment_id`이며 서버 응답의 `scenario_id`, `display_name`(`가상 CCTV n`), `created_at`과 본문 일치를 확인한다. 모든 카메라 등록이 끝난 저장본의 수동 촬영만 기존 `/photos`·`/analysis-jobs`로 연결한다. 일부 등록 실패는 같은 시나리오·본문·멱등 키로 재시도한다. 11/9 PR #432 재리뷰 후 서버 불러오기는 장면·카메라 목록 GET만 수행하고 누락 카메라도 장면으로 복원한다. 사진 등록은 해당 서버·시나리오의 응답에서 확인한 카메라 ID만 허용하며, 누락 카메라는 사진을 전송하지 않고 서버에 새로 저장하라고 안내한다. 확인 결과는 장면 JSON과 분리한 메모리 상태로 전달한다. 파일 가져오기·브라우저 복원이나 JSON에 덧붙인 값은 서버 등록 확인을 대신하지 않는다.

위경도는 장면의 EPSG:5186 원점과 로컬 동·북 좌표에서 EPSG:4326으로 변환한다. 분석 도로는 폭이 확인된 도로면과 카메라 방향을 대조하되 기존 방향 정책의 45° 범위를 재사용하는 연결 가정이다. 방향 동률·후보 없음·폭 미확정은 null로 남겨 카메라 아이콘만 허용하고 사진 등록은 막는다. 촬영 순간의 카메라·시나리오·도로·API 주소는 고정하며 다른 값으로 전송할 수 없다. 배치·카메라·환경·고장·자료 지문 변경은 새 시나리오 저장을 요구한다. 관찰 시점·선택·패널 상태·날씨 애니메이션 위상만은 이 비교에서 제외하며 저장 실패 후 같은 배치의 재시도에도 적용한다. 이동·회전 확정은 새 설치 ID를 쓰고 표시 번호·촬영 폴더 번호와 Undo 복원은 유지한다.

**GIS 연결 — 2026-11-09 dev 반영 확인.** 시나리오 목록(`GET /scenarios`)에서 고른 ID로 `GET /scenarios/{id}/virtual-cameras`를 호출한다. GIS는 응답의 `camera_id`, `display_name`, `longitude`, `latitude`, `heading_deg`, `road_segment_id`를 사용한다. 아이콘을 누르면 `GET /photos?scenario_id=…&camera_id=…`로 사진을 조회한다. 도로색과 경로에는 선택한 차량의 `GET /roads/status?scenario_id=…&vehicle_profile_id=…` 게시값을 사용한다. 시나리오 전환과 `real` 복귀 시 이전 근거를 해제한다. 서버 API는 [#414](https://github.com/woongtopia/fire-lane/pull/414), GIS 소비부는 [#430](https://github.com/woongtopia/fire-lane/pull/430)으로 dev에 반영됐고 3D의 등록 호출·방향 필터는 [#432](https://github.com/woongtopia/fire-lane/pull/432)에서 진행 중이다. [GIS 사용법](../web/README.md#시뮬레이션에서-설치한-가상-cctv-보기) · [작업 #421](https://github.com/woongtopia/fire-lane/issues/421)

3D는 이 계약의 소비부를 구현했으며 실제 GIS/DB/AI 통합 성공을 뜻하지 않는다. `tools/serve.py` 중계는 `/scenarios`를 지원하지 않아 3D와 공통 API를 같은 출처로 제공해야 한다. `EXP-20261108-02`의 실제 Chromium·합성 API 진단 20건과 최종 소스 불러오기·촬영 8건이 통과했다. 실제 GIS/DB/AI 서버 검수는 별도다. 가상 CCTV를 GIS 도착지 반복 촬영 대상으로 보내는 연결은 이 단건 연결의 범위 밖이다. 2026-11-12 저장 시 일괄 촬영은 하지 않기로 했다(DECISIONS §427). 삭제 UI는 2026-11-12 `part/3d`에서 [#455](https://github.com/woongtopia/fire-lane/issues/455)로 목록의 확인 후 삭제·거절 사유 표시를 연결했다. 현재 사용 중인 저장본을 지우면 서버 연결 ID·등록 확인을 해제하고 로컬 장면은 유지한다. GIS 목록은 `시나리오·카메라 새로고침`으로 다시 조회하며 이번 UI의 dev 반영·팀 서버와 GIS 통합 검수는 별도다. 아래 5번의 삭제 전 사진 수 확인과 삭제 후 GIS 색·경로의 즉시 갱신은 아직 남은 연결 요구다.

**2026-11-09 확인 기준.** GIS에서 저장한 시나리오를 선택하면 그 시나리오의 가상 CCTV가 표시되고, 클릭하면 같은 `scenario_id`·`camera_id`로 등록된 사진을 조회해야 한다. 시나리오 JSON과 대표 미리보기 저장은 CCTV 사진 등록을 대신하지 않는다. `/photos` 등록을 마친 이미지를 기존 파일에서 조회하며 시나리오를 불러온다는 이유로 재촬영·재업로드하지 않는다. 3D 서버 저장본 복원 시 JSONB의 객체 키 순서를 장면 변경으로 오인하던 비교를 수정했다. 당시 검수한 GIS 소비부는 `part/nav 9e071cab`이며 해당 검수에서 GIS 파일은 변경하지 않았다. 두 화면 검수는 `EXP-20261109-02`의 실제 프론트·합성 API 진단과 팀 서버 검수를 구분한다. 클라우드 검수에서는 외부 지도 glyph 요청의 HTTP 403 때문에 가상 CCTV 심볼이 그려지지 않았고, 성공한 시험용 glyph 응답을 공급하면 실제 아이콘 클릭·사진 조회가 이어졌다. GIS 코드 변경 없이 원인을 분리했으며 팀 접속 환경의 글꼴 접근성·실패 시 아이콘 표시 보완은 지혜와 확인한다. 사진 원본 바이트·시나리오 분리는 확인했으나 시험 환경의 팝업 CSS 미적용 원인은 미확정이므로 시각적 표시 완성으로 보고하지 않고 실제 제공 환경에서 재검수한다.

**당시 코드와 남은 연결 — 2026-10-28 `part/infra` 점검 기준.** 아래 표와 순서는 당시 이력·전체 목표이며 최신 구현·병합 상태는 위 3D·GIS 연결 설명을 따른다. 로컬 구현·dev 반영·서버 배포·실제 통합 성공은 각각 확인한다.

| 구분 | 이미 있는 것 | 앞으로 연결할 것 |
| --- | --- | --- |
| 3D | 가상 CCTV 설치·이동·회전·삭제·Undo, 한 장 촬영, 장면 JSON/브라우저 저장·복원 | 서버 시나리오 생성, ~~일괄 촬영·전송~~(2026-11-12 하지 않기로 함, DECISIONS §427), 가상 CCTV 위경도·분석 도로 전달. 로컬 장면 파일 저장은 서버 저장이 아님 |
| 사진·서버 | 등록 GCTV의 GIS ID로 사진 등록·분석. 사용자 설치 CCTV는 클라이언트와 서버에서 등록 차단. 2026-11-05 서버에 가상 CCTV 등록·조회, 시나리오별 사진·도로 상태 조회, 시나리오 전체 삭제를 구현(09 §2.1, DECISIONS §411, part/infra 반영, dev·EC2 반영 전) | 3D의 가상 CCTV 등록 호출과 가상 CCTV 사진 등록, GIS의 시나리오별 조회·삭제 응답 반영, EC2 마이그레이션 적용 |
| 차량·GIS | 사진·도로 상태 조회, GIS 빠른/안전 경로와 탭 임시 판단. 두 차량 서버 판정은 PR #366으로 dev 반영. 2026-10-30 로컬 GIS는 중형 기준 API·촬영을 유지하고, 기존 보유 차량 선택을 바꾸면 서버 측정 폭을 선택 전폭과 재비교해 지도색·경로·탭 판단을 갱신함(DECISIONS §391). 서버 원본색은 보존함 | 안전 경로 하나만 추천(2026-11-06 결정, DECISIONS §415. 기본값은 이미 안전 경로이며 빠른 경로 비교는 뺌), 시나리오 선택·가상 CCTV 표시·판단 격리. 선택 전폭 비교의 dev 반영·배포·실제 전체 실행 검수는 별도. 보유 차량 전체의 서버 등록·판정 지원과 구분함 |

**구현할 순서.** 기존 편집·촬영·사진창·분석·GIS 경로 코드를 재사용한다.

1. **설치·저장 — 진욱.** 가상 CCTV 설치 때 3D가 ID와 위경도를 만든다. 서버는 형식과 중복을 검사하고 simulation 시나리오에 연결한다. 위치를 옮기면 새 CCTV로 취급한다. 저장할 때마다 새 시나리오 ID·자동 이름을 만들고 당시 배치·카메라 조건·장면 버전을 고정한다. 덮어쓰기는 없다. 파일 불러오기는 기록된 ID를 유지하며 서버 등록 완료로 취급하지 않는다. 서버 저장본 불러오기는 장면·카메라 목록을 조회하고 이미 등록된 조건만 확인한다. 미등록 카메라가 있어도 조회 전용으로 장면을 열 수 있지만 해당 카메라의 사진 등록은 막고 서버에 새로 저장하라고 안내한다. 새로 저장하는 쓰기 흐름에서 새 시나리오와 카메라를 등록한다(11/9 PR #432 재리뷰 수정).
2. **촬영 대상 — 진욱.** 이번 대상은 GIS 원천 순번 **51·52·54·56인 GCTV 4곳**(화면 GCTV 1·2·3·4, §5.1)이다. 각 촬영 방향마다 한 장, 해당 시나리오의 가상 CCTV마다 한 장을 찍는다. 현재는 경로를 먼저 계산해 대상을 고르지 않는다. 장면을 넓힌 뒤 경로 후보의 노랑 구간 CCTV를 골라 촬영 요청하는 방식은 발표 뒤이며 그때도 사용자 설치 가상 CCTV는 큰길에 있어도 포함한다. 이슈 #416의 안전 경로 도로 선택 필드는 PR #438로 dev에 반영됐다(DECISIONS §418). 3D 방향 필터는 PR #432에서 구현했다. 이후 #448에서 GIS가 현재 경로와 재확인할 차단 도로를 실제 요청에 넣도록 연결했다. 배포 환경 검수는 §5.3을 따른다. 2026-11-12 정정(DECISIONS §427): 저장할 때 위 대상을 한꺼번에 찍는 일괄 촬영은 하지 않는다. 사진은 도착지를 정한 뒤 §5.3의 촬영 요청으로 찍는다. 대상은 안내 경로가 150m 안에서 지나는 도로와 같은 신고에서 차단된 도로다. 우회한 뒤에도 차단 도로를 다시 찍어 해제를 확인하며, 안내 경로가 없어도 차단 도로는 요청한다(#448). 이번 신고의 사진이 없는 CCTV를 누르면 3D 지금 화면을 보기 전용으로 보여 준다([#459](https://github.com/woongtopia/fire-lane/issues/459), 선택 작업).
3. **사진 연결·전송 — 진욱·재웅·가연.** 사진마다 시나리오 ID·장면 버전·카메라 ID·분석 도로 ID와 배치 기록(카메라 조건·독립 정답 폭/근거)을 연결한다. GCTV는 GIS ID를, 가상 CCTV는 3D가 만든 ID를 쓴다. 등록 GCTV의 촬영 방향→도로 자동 지정을 재사용하되 현재 가상 CCTV의 `lonlat: null`·빈 연결 도로도 채우는 연결이 필요하다. 도로를 정하지 못하면 분석 불가 사유를 표시한다. 사진을 차례로 등록·분석 요청하고 대기 한도 4개로 거절되면 같은 재전송 키로 다시 보낸다. 진행 건수·실패를 표시하며 일부 실패를 전체 완료로 표시하지 않는다.
4. **GIS에서 경로 확인 — 지혜.** simulation 시나리오를 고르면 그 시나리오의 CCTV·사진·선택 차량의 도로 상태를 불러온다. 가상 CCTV는 응답 위경도에 `가상 CCTV n`으로 표시하고 기존 사진창을 연다. 출발·도착·차량을 바꾸며 **GIS 안전 경로**(초록 1·노랑 2·회색 5, 빨강 제외)를 계산한다. 시연과 KPI 기대 경로 모두 같은 GIS 엔진을 쓰며 서버 경로 API는 사용하지 않는다. 탭 임시 판단 키에 데이터셋·시나리오를 포함해 이전 판단이 섞이지 않게 한다. `저장된 시나리오`와 실제 촬영 시각을 표시하며 저장 결과 재조회는 새 분석·KPI 실행·처리시간 측정으로 세지 않는다.
5. **삭제 — 진욱·재웅·지혜.** 3D에서 시나리오 이름·사진 수를 확인한 뒤 삭제한다. 서버는 해당 simulation 시나리오의 가상 CCTV·사진·파일·분석 결과를 실제 삭제하고 삭제 기록을 남긴다. simulation 도로 상태는 남은 최신 분석으로 되돌리고 바뀐 도로 목록을 응답해 GIS 색·경로를 바로 갱신한다. 선택 시나리오의 결과와 다른 시나리오의 결과를 섞지 않으며 real은 이 경로로 지우지 않는다. 사진 보관기간 만료 정책과는 별개다.

**검증 범위.** 정답 폭 자동 계산은 배치 기록을 쓰는 직선 도로 한 구간·서로 겹치지 않는 사각형 장애물·CCTV 가시 범위로 제한한다. 곡선·교차로로 넓히지 않는다. 빈 도로는 진단이고 장애물 배치의 폭 KPI와 구분한다. 경로는 배치 3 × 차량 2 × 출발·도착 3쌍의 18회이며, 촬영 회차 한 번의 GIS 촬영 요청부터 그 회차의 GIS 마지막 결과·경로 표시까지와 사진별 시간을 기록한다(2026-11-12 정정, DECISIONS §427). 정답 계산·전체 통합은 아직 완료하지 않았다. 세부 수용조건은 [PRD §5.5](PRD.md#55-확정-kpi)와 [07 검증 계획](../outputs/07_검증계획서.md)을 따른다.

**서버 계약(2026-11-05).** 11/2~11/3 연결 초안이 따로 남지 않아 재웅이 §6 원칙으로 서버 쪽 기본값을 정해 구현했다. API 경로·요청/응답·ID 형식·오류는 [09 §2.1](../outputs/09_API명세서.md#simulation-scenario-contract)의 "2026-11-05 서버 구현" 표가 정본이며, 3D·GIS가 PR에서 필드 변경을 제안할 수 있다. 시나리오 ID는 서버가 저장 때 만들고 가상 CCTV ID만 3D가 만든다. 도착지 촬영 요청은 §5.3과 09 §2.2의 별도 계약이며 가상 CCTV 저장 사진 조회와 혼동하지 않는다. 미정 연결 값은 §6의 기존 원칙으로 가정을 기록하고, 새 서비스·인프라를 추가하지 않는다. 일정·담당의 상세 표는 #370을 유지한다.

<a id="destination-capture-flow"></a>

### 5.3 도착지 촬영 대상 요청

기본 촬영 요청은 2026-10-29 서버에 구현해 10월 30일 dev·EC2에 반영했다(DECISIONS §383). #430에서는 `camera_ids`로 도착지 150m 안 CCTV를 요청하고 화면 목록을 경로 방향에 맞춰 표시한다. 실제 촬영 대상을 안전 경로 방향으로 좁히는 [#416](https://github.com/woongtopia/fire-lane/issues/416)은 서버의 도로 목록 지원을 PR #438로 dev에 반영했고, 이번 PR #432에 3D 방향 필터를 구현했다. #448의 GIS는 현재 경로와 차단 도로를 요청하고, 출동 응답의 방향별 관측으로 CCTV를, 도로별 확정 색으로 경로를 갱신한다. 현장·배포 환경의 전체 촬영 검증은 별도다. [전달용 요약](../outputs/촬영대상_API_연결안.md)과 [09 §2.2](../outputs/09_API명세서.md#destination-capture-contract)를 함께 사용한다. simulation의 활성 시나리오 하나와 촬영 담당 3D 탭 하나로 첫 회차를 확인하며 시나리오 목록·저장 API는 §5.2의 별도 연결이다.

**2026-11-09 #416 후속.** 기본 회차 API와 3D 수령 연결에 이어, 이번에는 **GIS 안전 경로 하나에 속하고 도착지 150m 안인 도로를 찍는 방향만** 요청하는 연결을 추가한다. 지혜는 대상 CCTV·도로 ID를 선정해 `road_segment_ids`를 보내고, 재웅은 서버에서 보존·응답·보고 대조하며, 진욱은 방향 ID의 대표 도로와 맞는 방향만 촬영한다. CCTV가 4방향 중 2방향으로 해당 도로를 보면 2장만 찍고, 같은 도로를 보는 복수 방향은 유지한다. 경로 재계산과 여러 분석 결과의 판정 집계는 3D가 대신하지 않는다.

3D D1~D3는 이번 PR #432의 `part/3d`에 구현했으며 요청 필드 미지정·null은 기존 전체 방향, `[]`·중복/잘못된 ID는 거부한다. 맞는 방향이 없으면 `no_requested_road`와 null 방향·도로로 실패를 보고한다. 같은 회차의 도로 집합은 고정한다. **서버 계약 반영 — 2026-11-10.** PR #438이 dev에 병합되어 서버가 `road_segment_ids`를 보존·응답하고 요청 밖 도로의 보고를 거절한다. 서버 요청은 중복 없는 1~200개·ID당 200자이며 미지정·null은 기존 전체 방향이다(DECISIONS §418, 09 §2.2). 3D 수신 검사의 상한은 500개지만 서버로 생성하는 요청은 서버 계약의 200개 제한을 따른다. 이전의 서버 필드 미공개 가정은 이 계약으로 대체한다. #448에서 GIS가 이 필드를 사용하며, 실제 배포·팀 회차 검수는 별도다(DECISIONS §383-5·§407-1).

| 담당 | 기존 기능에 연결할 부분 |
| --- | --- |
| 지혜 | 도착지 직선거리 반경 150m 안에서 안전 경로가 지나는 도로를 찍는 CCTV 방향만 골라(2026-11-06 결정 [#416](https://github.com/woongtopia/fire-lane/issues/416), 구현 전에는 150m 안 전부) `POST /api/v1/capture-requests`. 새 `context_id`에 현재 시나리오·차량·지정 탭을 연결하고 진행·사진·결과 조회, 도로색·경로 갱신과 취소 처리. #448에서는 현재 경로 도로를 먼저 `road_segment_ids`에 넣고, 경로에서 빠진 차단 도로도 차례로 재확인한다. 이후 회차는 새로 계산한 경로를 사용한다 |
| 진욱 | 지정 탭·시나리오의 대기 요청을 조회·확보하고 기존 CCTV→방향→도로 매핑으로 촬영. 기존 `/photos` 등록 뒤 사진 ID를 먼저 보고하고 분석 흐름의 진행·완료·실패를 방향별 보고. 회차에 `road_segment_ids`가 있으면 그 도로를 찍는 방향만 촬영 |
| 재웅 | 09 §2.2의 접수·목록·단건·갱신 API, 인증·버전·요청 상태·만료 처리(로컬 구현). 진욱·지혜와 탭 ID 전달 방식과 수령·처리 제한시간(기본값 120초·600초) 확정 |
| 가연 | 새 사진의 내용·조건을 비교해 유효한 성공 결과만 재사용. 변경·비교 불가면 분석하고 실패와 재사용 출처를 보고 |

**2026-11-20 #462 D1 로컬 연결.** 3D는 기존 사진별 `capture_ms`·`registration_ms`·`analysis_ms`를 회차 PUT의 items로 보내고, 서버는 같은 항목에 보존·응답하며 종료·취소 때 `capture_photo_timing` 로그를 남긴다. 선택 정수 ms(0~3,600,000), 미측정 null, 과거 항목의 생략 허용이다. 등록은 사진 선보고 응답까지, 분석은 그 이후 결과 확인까지로 대기·재시도를 포함한다. 세부 규칙은 [09 §2.2](../outputs/09_API명세서.md#destination-capture-contract)와 [공유 시간 계약](../src/contracts/capture_timing.schema.json)을 따른다. 서버 수신부를 먼저 배포하고 3D 송신자를 반영한다. 서버의 10초 KPI·GIS 표시 참고 시간은 유지하며, dev 반영·공용 회차 실측 대조는 아직 별도다.

GIS가 15초 **시험 간격**으로 새 회차를 요청하되 이전 회차가 진행 중이면 건너뛴다. 이 간격은 분석·경로 표시 완료시간 보장이 아니다. 사진 등록 뒤 분석 전에도 사진창을 갱신하며, 내용이 같아도 최신 촬영 시각과 실제 분석 시각·원본 분석 사진을 구분한다. 파일 저장 중복 제거를 새로 구현하는 범위는 아니다.

simulation의 첫 촬영은 팀 추가 CCTV 목록 읽기가 끝난 뒤 대상을 고른다(2026-11-23, PR #514 리뷰 수정). 목록이 늦게 와도 공공 CCTV만으로 대상을 먼저 고정하지 않는다. 읽기는 15초에 시간 초과되며, 실패하면 기존처럼 공공 대장으로 진행하고 콘솔에 실패를 남긴다. 준비 중 연결 변경·종료·일시정지로 무효가 된 설정에서 촬영을 시작하지 않으며, 이미 시작한 회차의 `camera_ids`는 유지한다.

우회 후보를 찾으며 같은 도로를 중복 분석하지 않는 것과 관제 중의 후속 촬영은 별개다. 한 번 분석한 도로도 이후 15초 회차의 촬영 대상이 될 수 있으며, 새 사진의 변화 여부에 따라 기존 분석을 재사용하거나 다시 분석한다. 신고 판단의 유지·재확인 조건은 바꾸지 않는다.

같은 회차의 여러 방향이 같은 도로를 가리킬 때 더 나쁜 결과를 합치는 GIS 동작은 [#430](https://github.com/woongtopia/fire-lane/pull/430)으로 구현됐다. 빨강 우선, 빨강 없이 실패·대기·근거 불일치가 있으면 미확인, 모두 초록·노랑이면 가장 좁은 차감 후 폭의 색을 사용하며 근거 사진을 모두 남긴다. [#448](https://github.com/woongtopia/fire-lane/issues/448)에서는 서버가 한 신고의 방향별 최신 관측과 도로별 확정 색을 함께 보낸다. GIS는 최신 관측으로 CCTV를 표시하고, 도로별 확정 색을 사용해 경로와 다음 촬영 대상을 정한다. 도로 목록 전달과 3D 방향 선택을 로컬에서 연결했으며 팀 배포 환경에서의 전체 촬영 검수는 남아 있다.

도착지·시나리오·차량·모드·분석 설정·촬영 탭 변경 또는 종료 때 기존 타이머와 요청을 취소한다. 늦은 결과는 현재 화면에 적용하지 않으며 이미 접수한 분석의 즉시 중단을 약속하지 않는다. simulation의 `/roads/status`는 `scenario_id`와 `vehicle_profile_id`로 조회한다. 이 조회가 현재 촬영 회차의 계보 확인을 대신하지 않으므로, 현재 `context_id`의 결과·출처와 일치하는 도로 상태만 적용한다. 미수신·분석 실패는 미확인과 사유로 표시한다.

관련 기존 이슈는 [#347](https://github.com/woongtopia/fire-lane/issues/347)과 [#370](https://github.com/woongtopia/fire-lane/issues/370)이다. 원격 #347 본문은 로컬 serve.py 전달을 설명한다. 이 연결의 진행은 #347에 남긴다. 첫 확인은 촬영→분석→경로 한 회차, 무변화 사진 표시, 장애물 변경 뒤 우회/경로 없음, 도착지 변경 뒤 이전 결과 제외다.

#### #484 촬영 탭 자동 연결 규약

2026-11-16 [#484](https://github.com/woongtopia/fire-lane/issues/484)의 GIS·3D 자동 연결을 구현한다(DECISIONS §443). 기존 시나리오 복원과 촬영 처리기를 연결하며 HTTP·DB 계약은 유지한다. 가상 CCTV의 자동 회차 추가(#482)는 포함하지 않는다.

- 주소는 같은 출처의 `/scene3d/integrated/?scenario_id=<시나리오 ID>&executor_tab_id=<촬영 탭 ID>`다. 두 값은 기존 요청 계약의 영문·숫자·밑줄·하이픈 1~128자다. 인증 정보·API 주소·기대 판정은 URL로 전달하지 않는다.
- 새 GIS 문서는 `tab-<UUID>`를 만들고 유지한다. 현재 신고의 담당 탭이 실제 새로고침·뒤로가기로 복원될 때만 세션 저장소의 유효한 촬영 탭 ID를 재사용한다. 새로 연 문서는 복사된 저장소가 있어도 새 ID를 쓴다. 공개 서버의 공용 `tab-demo-1`은 자동 연결에 쓰지 않는다. 수동으로 정한 유효 ID도 보존하며 예시 JSON의 탭 ID는 저장값을 덮지 않는다.
- 같은 출처의 BroadcastChannel `firelane-capture-executor`를 사용한다. 메시지 공통 필드는 `version: 1`, `type: "probe" | "status"`, `scenario_id`, `executor_tab_id`다. `status`에는 실행 페이지별 `instance_id`, `state: "starting" | "waiting" | "running" | "stopped" | "error"`, 선택적인 안내 `message`를 넣는다. 계약은 `src/contracts/capture_executor.schema.json`에 둔다. 다른 시나리오·탭의 응답은 무시한다.
- GIS는 연결이 유효하고 실제 촬영 요청이 시작될 때 먼저 기존 실행 탭을 조회한다. 대기·처리·준비 중인 일치 탭이 있으면 다시 열지 않는다. 없으면 위 주소를 고정된 창 이름으로 연다. 팝업이 차단되거나 다시 열어야 하면 접힌 설정 밖의 **3D 촬영 탭 열기** 버튼을 제공한다. 요청을 멈추거나 real·예시·공유 신고 보기로 바꾸면 새 탭을 열지 않는다.
- URL에 두 값이 모두 없으면 기존 수동 화면으로 시작한다. 자동 연결에서 3D는 장면과 공통 API 준비 → 저장 시나리오 복원 → 기존 요청 처리기 시작 순으로 진행한다. 주소 값이 한쪽만 있거나 비어 있음·중복·형식 오류, 시나리오 조회·복원 실패 때는 자동 요청을 시작하지 않고 수동 화면에 이유를 남긴다. 이미 같은 시나리오·탭의 실행기가 있으면 중복 대기를 시작하지 않는다.
- 실행 탭은 조회에 응답하고 2초마다 상태를 알린다. 창 닫힘 또는 종료 알림은 GIS에 표시한다. 8초 이상 응답이 없으면 연결 확인 필요로 표시하며 백그라운드 탭 지연만으로 닫힘을 확정하거나 자동으로 새 탭을 열지 않는다. 종료·화면 정리 때 채널과 타이머를 해제한다.
- 자동 운영 촬영에는 사전 기대 결과가 없으므로 내부 `expectationMode: "unassessed"`를 사용한다. 사진 부속 기록의 `expected_result`는 기대 판정·폭·근거를 `null`, `declared_before_analysis: false`, `basis_kind: "UNASSESSED_OPERATIONAL_CAPTURE"`로 남긴다. 수동 실험의 기존 기대 결과·근거 필수 입력과 실제 AI 분석·통행 판정은 바꾸지 않는다. 자동 운영 사진을 사전 정답이 있는 KPI 검증으로 보고하지 않는다.

2026-11-17 [PR #487 리뷰](https://github.com/woongtopia/fire-lane/pull/487#pullrequestreview-5931190882) 보완:

- GIS는 입력 중인 값 대신 해당 촬영 문맥에 확정된 시나리오·탭 ID로 3D를 연결한다. 출발지·경로 변경으로 문맥이 바뀌어도 같은 설정으로 이미 연 창은 다시 열지 않고 최초 개방 시각부터 응답을 기다린다. 최초 탐색의 `stopped`·`error` 응답은 재사용 대상으로 보지 않으며, 연결 뒤 사용자가 중지한 탭은 수동 재개 안내를 유지한다.
- 자동 촬영 주소로 연 3D의 장면 초안은 탭의 세션 저장소에 분리한다. 수동 편집기의 브라우저 자동 저장본과 지문 불일치로 보호된 구형 초안을 덮어쓰지 않는다. 자동 연결의 시나리오 ID는 복원 성공 뒤 확정하며 실패·취소한 ID를 수동 촬영에 넘기지 않는다.
- 중복 탭은 촬영 중(`running`) → 대기(`waiting`) → 준비(`starting`) 순서로 우선한다. 같은 상태일 때만 실행 페이지 ID로 하나를 정한다. 대기·촬영 중인 탭은 중지 전에 기존 탐색 간격(300ms) 동안 최신 상태를 다시 받아 비교해, 지연된 촬영 종료 응답으로 양쪽이 모두 중지하지 않도록 한다. 문맥 변경·종료 때 이 확인 예약도 해제하며 서버의 회차 수령 검사는 유지한다.

HTTP·DB 계약과 150m·15초 회차·방향 선택·분석 규칙은 그대로다. 최신 dev의 패널 하단 배치를 유지하며 연결 설정은 접힌 레이어 목록 바로 위에 둔다(DECISIONS §442·§443-2). 새 벽 조건으로 저장한 시나리오를 사용하는 실제 화면·API 통합 검증은 [EXP-20261116-10](../data/field/experiments/EXP-20261116-10/inputs.md#검증-결과)에 계획과 결과를 구분해 남긴다. 검사 통과가 공개 서버 배포·현장 검증을 대신하지 않는다.

#### #494 저장 시나리오와 현재 3D 자료의 호환 확인

2026-11-18 착수, 11-19 GIS 소비부·3D 제공자·배포 준비 로컬 구현. 저장 목록의 `scene_fingerprint`와 현재 통합 3D의 지문이 같은 항목만 자동 선택한다. 마지막 선택이 호환되면 우선하고, 아니면 목록의 첫 호환 항목을 고른다. 수동 입력·담당 신고에서 복원한 ID도 새 촬영 전에 검사하며, 비호환·목록 누락·지문 누락·조회 실패에는 새 촬영과 탭 열기를 보류하고 사유를 표시한다. 기존 신고 ID·판단·저장 사진 조회와 공유 신고 관찰은 유지한다. 목록 새로고침은 지문도 다시 읽으며 확인 중에는 예약된 촬영 회차를 보류한다.

연결 가정은 다음 표와 `src/contracts/scene_version.schema.json`에 둔다. §6에 따라 구현한 접점이며 공용 서버 반영과 전체 실행 결과는 [이슈 #494](https://github.com/woongtopia/fire-lane/issues/494)에서 확인한다.

| 항목 | 연결 가정·책임 |
|---|---|
| 주소 | GIS와 같은 출처의 `GET /scene3d/integrated/scene-version.json` |
| 응답 | `application/json`, 정확히 `format: "firelane.scene3d-version"`, `version: 1`, `scene_fingerprint: "<소문자 SHA-256 64자리>"` 세 필드 |
| 읽기 | GIS는 캐시 없이 읽고 다른 주소로의 리다이렉트를 거부한다. 버전 파일과 시나리오 목록 확인 제한은 15초다. |
| 제공자 | 3D 담당은 실제 배포되는 `site`, `cameraData`, `profiles`, `roadsideWalls`를 현재 통합 화면과 같은 방식으로 계산한다. 인프라 담당은 해당 자료와 버전 파일을 같은 릴리스로 제공한다. |
| 미제공·실패 | 임의 지문이나 저장본의 지문으로 대신하지 않는다. 촬영을 보류하고 서버 준비·목록 새로고침을 안내한다. |

`tools/build_scene_version.mjs`는 통합 화면과 같은 로더·계산 함수로 버전 JSON을 생성한다. `tools/prepare_scene3d.py`가 확장 자료와 함께 준비하므로 로컬 시작과 패키지 생성에는 Node.js 22 이상이 필요하다. 생성 실패·중단 때 이전 생성 파일을 복원한다. `tools/package_ec2_team.py`는 같은 커밋의 소스·자료에서 생성한 버전 파일을 포함하고 입력 변경과 지문 일치를 검사한다. EC2 배포 workflow에도 Node.js 22를 준비했다. GIS·3D 자료·버전 JSON은 함께 배포해야 하며, 버전 파일이 없는 서버에서는 새 simulation 촬영을 보류한다.

신규 공용 연결에서 사용자가 차량을 고르지 않았으면 실제 catalog에 있는 `ANALYSIS_DEFAULTS.vehicleProfileId`를 기준 차량으로 자동 선택한다. 해당 ID·유효한 전폭이 없으면 다른 차량으로 추정하지 않으며, 사용자 선택과 공용 신고에서 복원한 차량은 유지한다. 초기 `/catalog` 조회 실패는 재시도 한 번으로 전체 연결을 다시 준비한다.

같은 촬영 문맥에서는 새 회차 대기·사진 0장 취소·상황 종료에도 마지막으로 받은 사진과 원래 촬영 시각을 표시한다. 이전 사진은 미수신 안내와 함께 표시용으로만 남기며 새 회차의 분석·판단 근거에는 넣지 않는다. 새 사진을 받으면 교체하고 신고 문맥·시나리오·차량/분석 설정이 바뀌면 초기화한다. 호환성 확인 때문에 촬영을 보류한 동안에도 현재 입력을 비교한다. 같은 입력의 재조회는 마지막 사진을 유지하지만 신고·도착지·상황 키·시나리오·차량·분석 설정·촬영 탭이 바뀌면 이전 촬영 문맥과 화면의 사진·판단 연결을 해제한다. 보류 사유가 해소되기 전에는 새 촬영을 시작하지 않으며 저장된 사진·판단 자체를 삭제하지 않는다.

기존 시나리오 4의 지문은 현재 입력에 과거 `roadside-walls-v4` 규격을 적용해 정확히 재현했다. 2026-11-19 공용 3D에서 배치 891건을 현재 미리보기와 함께 시나리오 5로 새 저장하고, 서버 재조회로 원본 보존과 전체 배치·환경·보기 설정 동일성을 확인했다. 실제 실행은 7개 partial 회차에서 사진 14장을 등록했으며 매회 서쪽 분석은 성공하고 북쪽은 `width_unavailable`로 폭을 산출하지 못했다. 원 GIS의 사진 2장 목록·방향별 상태 문구까지 대조했다([EXP-20261118-03](../data/field/experiments/EXP-20261118-03/inputs.md#확인-결과--2026-11-19-이어서-실행)). 이번 재발 방지·사진 유지 코드는 아직 공용 서버에 배포하지 않았고, 실제 이미지 픽셀 표시·종료 후 사진 유지는 미검증이다. 구형 저장본·기존 사진·분석을 보존하며 3D 최종 지문 검사는 유지한다.

<a id="live-view-flow"></a>

### 5.4 simulation CCTV 지금 화면 (GIS 탭 ↔ 3D 탭)

**기준과 범위.** [#459](https://github.com/woongtopia/fire-lane/issues/459), DECISIONS §427. simulation에서 이번 신고의 사진이 없는 CCTV를 GIS에서 누르면, 같은 브라우저에 열린 3D 탭이 그 GCTV의 지금 화면을 보내고 GIS 사진창이 띄운다. 이 화면은 보기 전용이다. 서버에 올리지 않고 분석하지 않으며 가능·불가 판단 버튼을 두지 않는다. real에는 적용하지 않는다. [방식 결정 #458](https://github.com/woongtopia/fire-lane/issues/458)에 따른 선택 작업이다.

**통로.** 브라우저의 BroadcastChannel을 쓴다. 채널 이름은 `firelane-live-view`다. 서버 API가 아니므로 §4의 공통 API 표와 09 명세에는 넣지 않는다. GIS와 3D가 같은 주소 아래에 열려 있어야 하며 팀 서버는 GIS `/`, 3D `/scene3d/integrated/`로 이 조건을 만족한다. 로컬 개발 서버는 두 화면을 다른 포트로 띄우므로 두 화면을 이어서 보는 확인은 dev 병합 뒤 팀 서버에서 한다.

| 메시지 | 방향 | 내용 |
| --- | --- | --- |
| `watch` | GIS → 3D | `type: "watch"`, `scenario_id`, `camera_id`(GIS `cctv_site_id` 또는 `virtual-cctv-…`) |
| `frame` | 3D → GIS | `type: "frame"`, `scenario_id`, `camera_id`, `frames: [{ direction_id, captured_at, image }]`. `image`는 그림 파일(Blob)이다. 보여 줄 수 없으면 `frames` 없이 `message`(안내 문구) |

**주인.** 3D 응답은 진욱, GIS 요청·표시는 지혜다.

- 3D는 `watch`를 받으면 그 CCTV를 기억하고 화면을 한 번 보낸다. 다른 CCTV의 `watch`가 오면 바꿔 기억한다. 차량 배치·이동·회전·삭제를 마치면 기억한 CCTV의 화면을 다시 보낸다. 자동 촬영 회차 중에는 보내지 않고 끝난 뒤 한 번 보낸다.
- 메시지 종류는 `type` 필드로 구분한다. 모르는 `type`은 무시한다.
- GIS는 `frame`의 `scenario_id`·`camera_id`가 지금 사진창의 시나리오·CCTV와 일치하고, 창이 보기 전용 화면을 기다리거나 보여 주는 상태일 때만 화면을 바꾼다. 같은 CCTV의 분석 사진이 이미 떠 있으면 `frame`은 반영하지 않는다. 다음 촬영 회차에 분석 사진이 다시 오므로 오래 어긋나지는 않지만, 그 사이에 AI 값과 판단 버튼이 사라지는 것을 막기 위해서다. 창을 닫거나 real로 전환한 뒤의 응답은 무시한다. 3초(임시값) 안에 받지 못하면 3D 탭 확인 안내를 보여 주고, 같은 CCTV를 계속 보고 있으면 늦게 온 화면도 표시한다.
- 이 표의 이름·필드를 바꾸려면 이 절을 먼저 고친다. 두 사람이 따로 PR을 내도 같은 값을 쓰게 하려는 것이다. 그림 크기처럼 정하지 않은 값은 §6대로 기본값으로 진행하고 PR 본문에 가정 표를 적는다.

**GIS 구현 범위.** GIS는 simulation 촬영 회차의 방향 목록이 정해졌고 선택한 등록 CCTV가 그 목록에 없을 때만 `watch`를 보낸다. 재확인·차단 표시가 있는 CCTV는 이번 신고의 근거 사진을 우선한다. 촬영 대상 CCTV의 새 사진 ID가 회차 응답에 없으면 사진창에서 같은 시나리오·CCTV의 마지막 저장 사진을 원래 촬영 시각과 미수신 안내와 함께 보여 준다([#347](https://github.com/woongtopia/fire-lane/issues/347)). 가상 CCTV 앨범에서는 현재 화면을 요청하지 않으며, 창을 닫을 때는 별도 메시지를 보내지 않는다. GIS 수신은 합성 메시지로 확인했다. 3D 송신부는 아래와 같이 작업 브랜치에 구현했으며 dev 반영·팀 서버의 실제 두 탭 연결 확인은 남아 있다.

**GIS 수신 측의 가정.** 그림 크기는 3D가 정하고 GIS는 PNG·JPEG·WebP 형식의 `Blob`을 받는다. 한 메시지에 같은 `direction_id`가 두 번 나오거나 지원하지 않는 그림이 있으면 그 메시지를 무시한다. `captured_at`은 시간대가 있는 ISO 8601 시각이며, 확인할 수 없으면 사진창에 `미확인`으로 표시한다.

**3D 송신 구현 — 2026-11-18, #459.** 당시 로컬 `part/3d`에서 `live-view.js`·`live-capture.js`를 통합 화면에 연결했다. 서버 저장·불러오기로 확인한 현재 시나리오 ID를 사용하고, 등록 CCTV는 기존 GIS ID 매핑으로, 가상 CCTV는 현재 장면의 ID로 방향을 찾는다. 기존 `getCapture`·`captureCctvFrame`을 재사용해 각 방향의 1920×1080 PNG Blob과 UTC 촬영 시각을 보낸다. 크기·형식은 기존 촬영을 유지하는 구현 기본값이며 서버 등록·AI·도로면 마스크 생성은 호출하지 않는다.

차량·장애물·가상 카메라·환경·고장 조건이 달라지면 공통 장면 변경 알림에서 갱신한다. 편집 이벤트가 끝난 직후 변경을 알리고 마지막 편집부터 송신을 500ms 모으며 관찰 시점·패널·강수 애니메이션 시간만 바뀌면 다시 보내지 않는다. 브라우저 자동 저장 실패도 변경 알림을 막지 않는다. 자동 촬영·일시중단·복원·편집 중에는 보류하고, 안전한 상태가 되면 마지막 요청을 한 번 처리한다. 비동기 PNG 인코딩 중 요청·시나리오·장면이 바뀌면 옛 그림을 버린다. 다른 시나리오·없는 CCTV·촬영 실패는 `frames` 없이 안내한다. 같은 브라우저의 3D 송신 탭 하나를 전제로 하며 여러 송신 탭의 응답 우선순위·다른 PC 연결은 이 규약에 없다. 작업 브랜치 회귀와 팀 EC2의 실제 두 탭 인수 검사는 구분한다.

2026-11-18 최신 dev 반영 후 로컬 검증: [EXP-20261118-05](../data/field/experiments/EXP-20261118-05/inputs.md)에서 실제 Chrome 두 탭의 GCTV3 3방향 PNG 수신·차량 이동 후 자동 갱신·예외 안내·사진/AI 요청 0건을 확인했다. 3D 전체와 관련 GIS Node 1,773개, 문서 검사 13개가 통과했다. 시나리오 API는 합성 응답이며 실제 GIS 사진창·EC2 인수를 대신하지 않는다. 앞선 진단은 EXP-20261118-08·09, 첫 실패는 번호 충돌을 분리한 EXP-20261118-04에 보존했다.

2026-11-19에는 #494의 호환 저장본 선택·버전 JSON 제공과 이 송신부를 같은 작업 브랜치에 합쳤다. #494는 자동 촬영에 쓸 저장본을 고르는 연결이고 #459는 경로 밖 CCTV의 현재 그림을 보는 연결이다. 같은 출처·같은 서버 시나리오를 사용하며 당시에는 dev 반영·공동 배포·실제 GIS 사진창 인수가 남아 있었다. 위 11/18 검사 수치는 당시 코드의 과거 근거다. 2026-11-20 PR #499로 #494 호환 확인과 촬영 보류 중 문맥 정리가 dev에 먼저 반영됐다. PR #497은 그 변경을 보존하며 #459 송신부를 합친다. 송신부의 dev 반영·공동 배포·실제 GIS 사진창 인수는 별도로 남아 있다.

### 5.5 운전자 내비의 차량 위치 (내비 탭 → GIS 탭)

**기준과 범위.** 2026-11-28 사용자 요청. 운전자 내비(`driver/`, PR #524) 창이 자기 차량 위치를 보내고, 같은 브라우저·같은 주소에 열린 GIS가 지도에 차량 아이콘으로 그린다. 내비 창을 여러 개 열면 차량도 여러 대로 보인다. 받은 위치를 보여 주기만 하며 도로 판정·경로 계산·신고 자료에는 쓰지 않는다. PLAN 61번(현재 위치·GPS·실시간 재탐색)의 GPS·스냅·재탐색은 이 절의 범위가 아니다. 이슈 미등록이다.

**통로.** §5.4와 같은 방식으로 브라우저의 BroadcastChannel을 쓴다. 채널 이름은 `firelane-vehicle-position`이다. 서버 API가 아니므로 §4의 공통 API 표와 09 명세에는 넣지 않는다. 다른 기기·다른 브라우저의 내비는 닿지 않는다. 그렇게 하려면 공통 API가 위치를 받아 주어야 하며(재웅과 미합의), 그때도 아래 `position`의 필드를 그대로 쓰는 것을 기본으로 한다. 로컬에서는 내비 개발 서버가 GIS를 같은 주소로 넘겨 주므로 내비 `http://localhost:5173/`와 GIS `http://localhost:5173/gis/`를 함께 열어 확인한다. `http://127.0.0.1:8000/`으로 연 GIS에는 닿지 않는다.

| 메시지 | 방향 | 내용 |
| --- | --- | --- |
| `position` | 내비 → GIS | `type: "position"`, `sender_id`(내비 창마다 다른 UUID), `vehicle_id`(`web/config.js` `fleet`의 `id`, 신고에 연결한 창은 서버 차량 ID), `vehicle_label`, `incident_id`(연결한 신고 UUID 또는 null), `coordinate: [경도, 위도]`, `bearing`(북쪽 0도·시계 방향, 0~360), `position_basis`(`"assumed_speed"` 또는 `"gps"`), `arrived`, `sent_at`(UTC ISO 8601). 1초마다 보낸다 |
| `leave` | 내비 → GIS | `type: "leave"`, `sender_id`. 내비 창을 닫을 때 보낸다 |

**주인.** 내비 송신(`driver/src/positionShare.js`)과 GIS 수신·표시(`web/js/ui/vehicle-positions.js`, `web/js/layers/vehicle-positions.js`) 모두 지혜다.

- GIS는 `sender_id`별로 최근 위치 하나만 기억한다. 좌표가 없거나 범위를 벗어난 메시지는 버리고 임의 값으로 채우지 않는다. 모르는 `type`은 무시한다.
- 표시는 흰 원 안의 빨간 차종 그림, 원 아래의 `차종 · 소속` 태그, 원 밖의 진행 방향 세모다. 차종 그림과 태그는 `vehicle_id`로 `fleet`에서 찾고, 목록에 없으면 `vehicle_label`만 적는다. 빨강은 `web/assets/vehicles`의 소방차 그림과 같은 값이며 판정 색과 다른 뜻이다.
- 마지막 소식 뒤 5초가 지나면 회색·점선과 `연결 끊김`으로 바꾸고, 60초가 지나거나 `leave`를 받으면 지운다. 확대 15 미만에서는 태그와 그림을 숨기고 빨간 점만 남긴다. 5초·60초·15는 화면 표시용 임시값이다.
- 지금 내비의 위치는 GPS가 아니라 시속 30km로 간다고 가정해 어림한 값이다. 내비는 `position_basis: "assumed_speed"`로 그 사실을 함께 보내고 GIS는 아이콘 설명에 적는다.
- 구현하지 않은 것: 겹친 차량을 대수로 묶는 표시, 차량을 눌러 고르는 동작과 그 차량의 경로 표시, 신고 번호로 거르기(지금은 받은 차량을 모두 그린다).

확인: `tests/web_vehicle_positions.test.mjs` 6개 통과(CI 실행 목록에는 아직 없다). 로컬 브라우저에서 내비 두 창(펌프차·구급차)이 GIS에 따로 표시되고, 멀리 볼 때 점으로 바뀌며, 창을 닫으면 `연결 끊김`으로 바뀌는 것을 확인했다. dev 반영·팀 서버 확인·다른 기기 연결은 하지 않았다.

## 6. 막혔을 때 쓰는 기본값

연결 값이 미정이거나 상대가 아직 없을 때 아래 값으로 진행한다. 바꾸고 싶으면 PR에서 제안한다. 판정 숫자(폭·차감·가중치·색 경계)는 여기에 없으며 합의 없이 바꾸지 않는다.

| 항목 | 기본값 |
| --- | --- |
| 주소 | `http://127.0.0.1:8080`의 `/api/v1` |
| EC2 API를 쓸 때 | `web`만 띄우고 `infra/web/compose.remote-api.yml`을 더한다. `.env`의 `FIRELANE_PUBLIC_HOST`는 재웅이 전한 이름. 로컬 `api`와 함께 쓰지 않는다 |
| 데이터셋 | 3D·가상 사진은 `simulation`, 현장 사진은 `real` |
| 차량 | 기본은 `vehicle-midsize-pumper-team-v1`(2.5m). 경로 성공률 KPI의 두 번째 차량은 `vehicle-narrow-pumper-team-v1`(1.9m, DECISIONS §372). 다른 차량을 더하려면 새 ID와 제원 출처를 정하고 재웅이 넣는다 |
| 분석 설정 | `cfg-segformer-b2-corridor-v1` |
| 토큰 역할 | 화면 호출은 `operator`, 관제자 판단 화면은 `reviewer` |
| 재전송 키 | 요청마다 새 UUID, 재시도는 같은 키 |
| 사진 저장 | EC2 팀 서버는 비공개 S3(EC2 역할 권한, DECISIONS §413). 로컬은 서버 폴더(`FIRELANE_LOCAL_OBJECTS_DIR`) |
| 분석 처리 | `POST /analysis-jobs` 1건씩 접수, 결과는 `GET /roads/status`. 데이터셋당 대기 작업 4개 한도. 한 작업이 등록 팀 차량(중형·경형) 모두의 도로 상태를 기록하므로 차량마다 다시 접수하지 않는다(DECISIONS §373) |
| 상대 API가 아직 없을 때 | 09의 요청·응답 형식 그대로 `web/data/` 또는 `scene3d/` 아래 예시 JSON을 두고 그 파일로 화면을 먼저 만든다. 실제 주소로 바꾸는 한 줄만 남긴다 |
| 사람 판단 | 가능/불가 + 선택 사유(비우면 관제자 확인) + 작성자 + 시각. #344의 탭 임시 저장이며 이번 신고에만 유효. simulation은 데이터셋·시나리오별 격리 연결 예정(§5.2). 서버 저장·철회·만료·대체 API는 2026-11-05 서버 구현(§4 표, DECISIONS §410)이며 화면 연결 전 |
| 추천 경로 | GIS 안전 경로(초록 1·노랑 2·회색 5, 빨강 제외). KPI 기대 경로도 같은 엔진·정책. GIS 기본 선택 변경은 아직 할 일 |
| 경로 개수 | 2개(원래·우회). 필요하면 1개로 줄인다 |
| 응답을 기다리는 시간 | 분석 요청 뒤 조회는 2초 간격, 최대 60초. 넘으면 실패 사유를 화면에 적는다 |
| 촬영 요청 회차 | simulation만. 3D는 만든 뒤 120초 안에 수령하고 수령 뒤 600초 안에 끝낸다(`expires_at`). 자동 연결은 §5.3의 고유 탭 ID를 URL로 전달한다. 수동 연결 시험에서는 GIS·3D에 같은 ID를 넣으며 예시 `tab-demo-1`을 자동 공용값으로 쓰지 않는다. 3D 자동 촬영 사진의 `Idempotency-Key`는 회차 ID와 방향 ID로 만들어 같은 방향이 두 번 등록되지 않게 한다(09 §2.2, DECISIONS §383) |
| 경로 도로만 찍는 회차 | GIS는 안전 경로가 150m 안에서 지나는 도로를 `road_segment_ids`로 보내고 `camera_ids`는 그 도로를 찍을 CCTV만 넣는다. 3D는 그 도로를 찍는 방향만 촬영하고, 그런 방향이 없는 CCTV는 `reason_code: "no_requested_road"` 실패 항목 하나로 보고한다. 필드를 빼면 지금처럼 모든 방향이다. **3D가 거르기를 지원한 뒤에 GIS가 이 필드를 보낸다.** 그 전에 보내면 3D가 모든 방향을 수령 보고해 서버가 422로 거절한다(09 §2.2, DECISIONS §418, 이슈 #416) |
| 같은 도로를 여러 방향이 찍은 회차 | 더 나쁜 결과를 쓴다. 하나라도 빨강이면 빨강(나머지를 기다리지 않음), 빨강 없이 하나라도 실패·대기면 미확인, 모두 초록·노랑이면 차감 후 폭이 가장 좁은 쪽의 색. 먼저 접수돼 서버에 `history_only`로 남은 같은 회차 결과도 근거로 쓴다. GIS 집계는 #430으로 구현됐으며 실제 전체 촬영 검증은 별도다(09 §2.2, DECISIONS §418) |

## 7. 붙여넣기용 프롬프트

팀원이 자기 AI 도구에 그대로 붙여 넣는다. 꺾쇠 안만 바꾼다.

```text
docs/CONNECT.md를 먼저 읽어라. 내 파트는 <파트 이름>이고 담당은 <내 이름>이다.
할 일: <예: 3D에서 저장한 사진을 POST /photos로 등록하고 POST /analysis-jobs로 분석을 요청한 뒤 GET /roads/status 결과를 화면에 표시한다>.
규칙:
- 시나리오·가상 CCTV 작업은 §5.2의 현재/예정을 구분하고 이번에 요청한 연결만 구현해라. 구현 예정 API를 이미 있는 것으로 가정하지 마라.
- 주소·ID·필드명·토큰 위치·응답 형식이 미정이면 CONNECT.md §6의 기본값을 쓰고, 가정한 것은 PR 본문에 표로 적어라. 합의를 기다리며 멈추지 마라.
- 폭·차감·가중치·색 경계 같은 판정 숫자는 바꾸지 마라. 필요하면 질문으로 남겨라.
- 상대 API가 아직 없으면 outputs/09_API명세서.md의 요청·응답 형식대로 예시 JSON 파일을 만들어 그 파일로 먼저 연결하고, 실제 주소로 바꾸는 한 줄만 남겨라.
- 토큰 값은 .secrets/clients/<토큰 ID>.token에서 읽어 요청 헤더에만 써라. 화면·로그·커밋·채팅에 출력하지 마라.
- 기존 기능(사진 분석 코어, 경로 계산, 사진창, 검토 UI)을 다시 만들지 말고 연결만 해라.
- 사진을 돌려 결과를 비교하는 실험을 했으면 .claude/agents/experiment-recorder.md 절차대로 data/field/experiments/index.csv에 한 줄 남기고 쓴 사진·결과 JSON을 실험 폴더에 둬라. 기대값은 실행 전에 적어라. 무엇을 했고 결과가 어땠는지는 results-summary.csv에도 한 줄 적고, 큰 원자료는 올리지 말고 PC에 둬라(DECISIONS §401).
- 끝나면 Draft PR을 열고 본문에 바꾼 파일, 가정 표, 실행해 본 명령과 결과, 아직 안 되는 것을 적어라.
```

## 8. 이 파일을 고치는 규칙

값이 바뀌면 바꾼 사람이 같은 PR에서 이 파일을 고친다. 토큰 ID·EC2 주소처럼 재웅만 아는 값은 재웅이 채운다. 비밀 값은 끝까지 넣지 않는다. 이 파일의 길이는 한 화면에서 읽을 수 있게 유지하고, 절차 설명은 [API 실행 안내](../infra/api/README.md)에 둔다.
