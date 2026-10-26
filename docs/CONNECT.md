# CONNECT — 파트 연결 한 장

파트를 서로 연결할 때 필요한 주소·ID·토큰 위치·호출 순서·기본값을 한 곳에 둔다. 사람과 AI 도구가 연결 작업 전에 이 파일을 먼저 읽는다. 값이 비어 있거나 미정이면 §6의 기본값으로 진행하고 PR 본문에 가정 표를 적는다(AGENTS.md §4, DECISIONS §344). 토큰 원문·비밀번호·EC2 접속 키는 이 파일에 적지 않는다.

2026-10-23 작성. 정본 관계: HTTP 계약은 [09 API 명세서](../outputs/09_API명세서.md), 실행 명령은 [API 실행 안내](../infra/api/README.md#기능-담당자의-공통-api-연결-순서), 최종 화면 흐름은 [PRD §2.3](PRD.md#final-control-screen), 남은 연결 도식은 [06 §2.1](../outputs/06_화면설계서.md#21-최종-관제-화면의-기본-흐름)이다. 이 파일은 그 문서들의 값을 모아 둔 것이며 값이 다르면 정본을 따르고 이 파일을 고친다.

## 1. 주소

| 대상 | 주소 | 비고 |
| --- | --- | --- |
| 화면과 공통 API(로컬) | `http://127.0.0.1:8080` | Compose `web`. 화면과 `/api/v1`이 같은 주소에서 만난다. nginx가 `/api/v1`을 `api`로 넘긴다 |
| 공통 API 직접 호출(로컬) | `http://127.0.0.1:8001` | Compose `api`. `python -m firelane_api`로 직접 띄워도 같은 포트 |
| PostgreSQL(로컬) | `127.0.0.1:15432` | Compose `db`. 계정·권한은 [API 실행 안내](../infra/api/README.md#공통-api를-로컬-docker에서-실행) |
| 로컬 사진 분석·3D 촬영 저장 | `http://127.0.0.1:8000` 기본, 시연은 `--scene3d 8011` | `tools/serve.py`. `/api/local-segmentation`·`/api/road-widths`는 같은 PC용 개발 경로이며 공통 API가 아니다. 촬영 저장은 nginx `/api/scene3d/`가 여기로 넘긴다 |
| EC2 시험 서버(HTTPS) | `https://<재웅이 전달한 이름>/api/v1` | 2026-10-26부터 학교·집에서 SSH 터널 없이 쓴다. 헤더는 §2와 같다(`Authorization: Bearer <본인 토큰>`, `X-Dataset-Id`). 주소·공인 IP·SSH 키는 저장소·채팅에 붙이지 않는다. 발급·갱신은 [API 안내의 HTTPS 절](../infra/api/README.md#팀원-https-api-주소ec2), 결정은 DECISIONS §352. GIS·3D 화면은 각자 PC의 Compose 웹을 `infra/web/compose.remote-api.yml`로 띄워 `http://127.0.0.1:8080`에서 쓰고, 그 웹이 `/api/v1`을 이 주소로 넘긴다([덧판 절](../infra/api/README.md#팀원-pc에서-ec2-api로-화면-연결web-프록시-덧판), DECISIONS §354) |

공통 API 경로 접두사는 `/api/v1`이다. 화면 코드는 `web/js/api-client.js`의 `apiFetch("/roads/status", {query})`처럼 접두사 없이 부른다.

## 2. 토큰과 헤더

토큰은 `tools/api_tokens.py`로 각자 발급받고 원문은 `.secrets/clients/<토큰 ID>.token`에만 둔다. `.secrets/`는 Git에서 제외된다. 원문을 채팅·DM·이슈·로그·화면에 붙이지 않는다. 화면에서는 토큰 입력 폼이 탭의 sessionStorage에만 보관한다.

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

모든 요청에 붙이는 헤더는 `Authorization: Bearer <토큰>`과 `X-Dataset-Id: real|simulation`이다. POST·PUT에는 `Idempotency-Key`를 붙이고 같은 요청을 다시 보낼 때는 처음 키를 그대로 쓴다. 응답의 `X-Request-Id`로 서버 로그의 같은 `request_id`를 찾는다. 공통 오류는 `{error: {code, message, fields, request_id}}` 형식이며 코드와 HTTP 상태는 `src/contracts/api_v1.py`의 `ERROR_STATUS`를 따른다.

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
| 차량 `vehicle_profile_id` | `vehicle-midsize-pumper-team-v1` | 시연용 임시 차량 1대. 두 번째 차량(좁은 차)은 §6 기본값 참고 |
| 분석 설정 `config_id` | `cfg-segformer-b0-corridor-v1` | 3D 클라이언트 기본값(`scene3d/cctv/analysis-input.js`). 0.3m 차감·노랑 상한 0.3m는 이 설정에 묶인다 |
| GIS CCTV 지점 `cctv_site_id` | `CCTV-46d1bd3bd3915152b3c79e1ca8087a76` (`CCTV-` + 32자리) | `web/data/cctv.geojson` 104개, 동구 90개 |
| 3D 카메라 | 등록 GCTV `gis-cctv-site-<n>`, 가상 카메라 표시명 `가상 CCTV n` | `scene3d/cctv/generated/cameras.json`. `<n>`과 `source_feature_index`는 `web/data/cctv.geojson`의 feature 순번이고 그 feature의 `cctv_site_id`가 GIS ID다. 표를 손으로 만들지 않는다(§5 시험 구간) |
| 실행 추적 `client_run_id` | 화면이 만드는 UUID | 09 §7.1. 사진 등록부터 경로 표시까지 같은 값을 유지 |
| 재전송 키 `Idempotency-Key` | 화면이 만드는 UUID, 요청마다 하나 | 09 §1 |

## 4. 공통 API 현황

2026-10-26 확인: 문서·CI PR #341(514da8f)와 사진 API 통합 PR #352(994a830)는 dev에 병합됐다. #328의 분석 작업도 #352를 통해 반영됐다. 남은 GIS·3D 연결과 첫 전체 실행은 [이슈 #342](https://github.com/woongtopia/fire-lane/issues/342)에서 확인하며 서버 병합을 전체 실행 성공으로 보지 않는다.

| 주소 | 코드 상태(2026-10-26) | 제공 | 호출 |
| --- | --- | --- | --- |
| `GET /health` | 있음. worker·model이 `unknown`이면 전체 503 | 재웅 | 전원(실행 확인) |
| `GET /catalog` | 있음(`src/firelane_api/features/navigation.py`) | 지혜·재웅 | 가연·진욱(도로·차량·설정 목록) |
| `GET /roads/status?vehicle_profile_id=…` | 있음(`src/firelane_api/features/roads.py`). #352의 게시된 분석 결과·사진을 조회하며 미관측 도로는 `observation_state: missing`으로 반환 | 지혜(조회) · 가연(분석 결과 게시) | 화면·3D |
| `GET /road-graph` | 있음 | 지혜 | 경로 계산 |
| `POST /control-sessions` → 201 | 있음 | 지혜 | 화면(신고 시작) |
| `POST /route-queries` → 202 · `GET /route-queries/{id}` | 있음. 저장소 독립 경로 계산까지 로컬 DB에서 확인(DECISIONS §336) | 지혜 | 화면 |
| `POST /photos` · `GET /photos?camera_id=` · `GET /photos/{id}` · `GET /photos/{id}/content` · `PUT /photos/{id}` | dev 반영(#352, DECISIONS §346). #335 구현 기반에 3D simulation 입력을 더함. **3D 사진은 camera_id(GIS cctv_site_id)·scenario_id·scene_version·experiment_manifest 필수**, 데이터셋은 source_kind와 일치 | 재웅(뼈대) · 가연(분석 쪽) · 지혜(조회 쪽) | 3D(등록), 화면(CCTV별 조회) |
| `POST /analysis-jobs` · `GET /analysis-jobs/{id}` | dev 반영(#352에 #328 구현 통합). 결과는 `GET /roads/status`에 게시. #335의 `/photos/{id}/analyze`·`/photo-road-widths`는 쓰지 않는다 | 가연(통합 분석·건너뛴 등록 검사 확인) | 3D(이미 호출), 화면(지혜가 `/analysis-jobs`·`/roads/status`로 바꿈) |
| `PUT /control-sessions/{id}/selection` | 명세만. 발표까지 범위 밖(#262 종료) | 없음 | 없음 |
| `POST /roads/{id}/manual-judgments` | 명세만. 발표까지는 탭 임시 판단·선택 사유 기록(#344), 서버 판단 저장은 후속 | 지혜 | 화면 |
| `POST /client-events` | 명세만. 발표까지 범위 밖(#264 종료) | 없음 | 없음 |
| `POST /api/scene3d/capture-requests` → 201 · `GET …?status=pending` · `PATCH …/{id}` | 있음(`tools/serve.py --scene3d`, #347 재웅 몫, 메모리 저장). GIS가 `{camera_id, road_segment_id, requested_by, client_run_id}`를 넣으면 3D가 목록을 보고 찍은 뒤 `{status:"done", photo_path}`로 보고. 30초 안에 보고가 없으면 `expired`. 공통 API(/api/v1)가 아니라 이 PC의 serve.py 주소이며 로컬 선택 구성의 nginx가 8080에서 8011로 넘긴다 | 재웅 | 지혜(넣기), 진욱(보기·완료) |

2026-10-26 3D_TEST의 3D 클라이언트는 촬영 시 카메라 자료의 `source_properties.cctv_site_id`를 조건 JSON의 `camera.cctv_site_id`에 고정하고, 사진 등록의 `metadata.camera_id`로 전달한다(DECISIONS §349). `source_feature_index`와 내부 지점 ID의 대응·GIS ID 형식·중복도 검사하며 GCTV 표시 번호로 ID를 만들어내지 않는다. 촬영 후 다른 등록 GCTV를 선택해도 촬영 사진의 ID를 유지한다. GIS ID가 없는 사용자 설치 CCTV는 로컬 촬영을 유지하되 `등록 GCTV만 공통 API로 보낼 수 있음`을 표시하고 공통 등록을 막는다. GIS ID가 기록되지 않은 이전 촬영분은 다시 촬영해야 한다.

서버 구현의 dev 반영(DECISIONS §346·§347, #352·#357)과 3D 클라이언트 수정만으로 #342의 전체 연결을 완료로 보지 않는다. GIS 화면(#335의 cctv-photo-api.js·route-review.js)은 분석 요청을 `POST /analysis-jobs`로, 도로색을 `GET /roads/status`로 읽고 같은 `simulation` 데이터셋의 CCTV 사진을 조회해야 한다(지혜). 현재 기본 GIS의 사진 분석은 `tools/serve.py`의 로컬 개발 경로를 쓴다. 실제 공통 API에 3D 사진을 등록해 GIS에서 조회하는 검증은 팀 실행 환경에서 함께 확인한다.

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

끄는 쪽이 주인이다. 제공하는 쪽은 예시 요청·응답 한 쌍과 ID 목록만 책임진다. 선행 작업이 끝나지 않았어도 §6 기본값과 09의 응답 형식으로 시작한다. 첫 연결은 #342의 기존 3D 촬영·등록·분석 버튼을 사용하고, 신고 시 즉시 촬영 요청은 선택 이슈 #347로 구분한다. 시험 구간·CCTV 대응표·사진 세트는 #346에서 고정하며 표의 아직 비어 있는 값을 완료로 간주하지 않는다.

| 번호 | 연결 | 주인 | 제공 | 끝났다고 보는 기준 |
| --- | --- | --- | --- | --- |
| 1 | 신고 시작 → 시험 구간의 검토 대상 CCTV 목록 | 지혜 | 진욱(촬영·등록 방법) | #342 첫 연결은 기존 3D 버튼으로 촬영·등록·분석한다. GIS 요청이 3D에 도착해 새로 촬영하는 동작은 선택 이슈 #347에서 확인한다 |
| 2 | 3D GCTV ↔ GIS `cctv_site_id` ↔ `road_segment_id` 대응표와 사진 전달 | 진욱 | 지혜(시험 구간 CCTV 목록) | 시험 구간 CCTV마다 번호·촬영 방향·도로 ID가 표에 있고, 찍은 사진이 `POST /photos`로 들어간다 |
| 3 | 사진·판정 → 신고별 검토 목록과 팝업 | 가연 | 지혜(팝업·목록 자리) | 이번 신고 사진만 팝업에 뜨고 제외된 도로의 사진도 열린다 |
| 4 | 관제자 "가능" → 초록·가중치 1 → 재계산 | 지혜 | 가연(최종 상태 의미 확인) | 가능 입력 뒤 지도색이 초록, 경로가 다시 계산되고 AI 원본 값은 그대로다 |

실행 순서는 [API 안내의 로컬 시연 순서](../infra/api/README.md#로컬-시연-순서db--api--웹--분석-작업자)를 따른다. 토큰·로컬 저장 폴더·`serve.py --scene3d 8011`을 먼저 준비한다.

### 5.1 시험 구간 (2026-10-26 재웅 초안, #346에서 확정)

출발은 동부소방서(`web/data/stations.geojson`, 가장 가까운 도로 노드 `RN-1922625-2842561`), 도착 후보는 백서로224번길 안쪽 `RN-1933350-2834914`(CCTV 56·51·54 구간을 모두 지남)와 장동로43번길 `RN-1933245-2836114`다. 차량은 `vehicle-midsize-pumper-team-v1` 하나이며 두 번째 차량은 §6 기본 이름으로 제원이 오면 재웅이 `vehicle_profile`에 넣는다. 3D 가상 카메라 4대는 GIS CCTV 자리를 그대로 옮긴 것이라(0~7m) 같은 지점으로 본다.

| 3D 카메라 | GIS `cctv_site_id` | 위치 | 연결 도로 (기준 폭) | 현장 사진 | 역할 |
| --- | --- | --- | --- | --- | --- |
| gis-cctv-site-56 (GCTV 4) | `CCTV-3e3901698cac531b95efc23c717fac6a` | 동계천로 162, 동계천로·백서로 교차 | `DM-193325-283628-1GLE` 백서로 159-239 (6.77m) | 1장 | **첫 실행용**. 동명동행 경로가 모두 지나고 막으면 우회 +62~309m |
| gis-cctv-site-51 (GCTV 1) | `CCTV-1198976540e158cf8d32e5a83a5ca80e` | 장동로43번길 10 | `DM-193292-283547-YR44` 장동로43번길 (4.47m) · 옆 `DM-193322-283550-1GLE` 백서로 1-237 | 2장 | 두 번째. 백서로 1-237은 막으면 우회 +62m |
| gis-cctv-site-54 (GCTV 3) | `CCTV-50e3d34ace375d9198ef46fd5d1ef3b8` | 백서로224번길 2 | `DM-193327-283490-U9HZ` 백서로224번길 (4.29m) · 옆 `DM-193315-283468-1GLE` 백서로 1-223 (5.21m) | 4장 | 빨강 사례. 224번길은 막다른 길이라 "모두 막힘" 배치용 |
| gis-cctv-site-52 (GCTV 2) | `CCTV-5ac5e90a6ad75c6796d78b57cc90fda2` | 백서로 219 | `DM-193289-283427-1GLE` 백서로 45-219 (12.8m) | 없음 | 경로 밖 CCTV. 사진만 표시 사례 |

GCTV 번호는 cameras.json 순서 기준 표시 번호이며 3D 화면의 주소 표시로 확인한다. 현장 사진별 자동 ROI 폭과 우회로 계산 근거는 [#346 본문](https://github.com/woongtopia/fire-lane/issues/346)에 있고, 서버 흐름 1회 실행 결과는 [#342 댓글](https://github.com/woongtopia/fire-lane/issues/342)과 DECISIONS §347에 있다.

## 6. 막혔을 때 쓰는 기본값

연결 값이 미정이거나 상대가 아직 없을 때 아래 값으로 진행한다. 바꾸고 싶으면 PR에서 제안한다. 판정 숫자(폭·차감·가중치·색 경계)는 여기에 없으며 합의 없이 바꾸지 않는다.

| 항목 | 기본값 |
| --- | --- |
| 주소 | `http://127.0.0.1:8080`의 `/api/v1` |
| EC2 API를 쓸 때 | `web`만 띄우고 `infra/web/compose.remote-api.yml`을 더한다. `.env`의 `FIRELANE_PUBLIC_HOST`는 재웅이 전한 이름. 로컬 `api`와 함께 쓰지 않는다 |
| 데이터셋 | 3D·가상 사진은 `simulation`, 현장 사진은 `real` |
| 차량 | `vehicle-midsize-pumper-team-v1`. 두 번째 차량이 필요하면 `vehicle-narrow-pumper-team-v1`로 이름을 정하고 제원 출처는 가연·지혜가 적는다 |
| 분석 설정 | `cfg-segformer-b0-corridor-v1` |
| 토큰 역할 | 화면 호출은 `operator`, 관제자 판단 화면은 `reviewer` |
| 재전송 키 | 요청마다 새 UUID, 재시도는 같은 키 |
| 사진 저장 | 서버 폴더(`FIRELANE_LOCAL_OBJECTS_DIR`). S3는 발표 뒤 |
| 분석 처리 | `POST /analysis-jobs` 1건씩 접수, 결과는 `GET /roads/status`. 데이터셋당 대기 작업 4개 한도 |
| 상대 API가 아직 없을 때 | 09의 요청·응답 형식 그대로 `web/data/` 또는 `scene3d/` 아래 예시 JSON을 두고 그 파일로 화면을 먼저 만든다. 실제 주소로 바꾸는 한 줄만 남긴다 |
| 사람 판단 | 가능/불가 + 선택 사유(비우면 관제자 확인) + 작성자 + 시각. #344의 탭 임시 저장이며 이번 신고에만 유효. 서버 저장·철회·만료·대체는 발표 뒤 |
| 경로 개수 | 2개(원래·우회). 필요하면 1개로 줄인다 |
| 응답을 기다리는 시간 | 분석 요청 뒤 조회는 2초 간격, 최대 60초. 넘으면 실패 사유를 화면에 적는다 |

## 7. 붙여넣기용 프롬프트

팀원이 자기 AI 도구에 그대로 붙여 넣는다. 꺾쇠 안만 바꾼다.

```text
docs/CONNECT.md를 먼저 읽어라. 내 파트는 <파트 이름>이고 담당은 <내 이름>이다.
할 일: <예: 3D에서 저장한 사진을 POST /photos로 등록하고 POST /analysis-jobs로 분석을 요청한 뒤 GET /roads/status 결과를 화면에 표시한다>.
규칙:
- 주소·ID·필드명·토큰 위치·응답 형식이 미정이면 CONNECT.md §6의 기본값을 쓰고, 가정한 것은 PR 본문에 표로 적어라. 합의를 기다리며 멈추지 마라.
- 폭·차감·가중치·색 경계 같은 판정 숫자는 바꾸지 마라. 필요하면 질문으로 남겨라.
- 상대 API가 아직 없으면 outputs/09_API명세서.md의 요청·응답 형식대로 예시 JSON 파일을 만들어 그 파일로 먼저 연결하고, 실제 주소로 바꾸는 한 줄만 남겨라.
- 토큰 값은 .secrets/clients/<토큰 ID>.token에서 읽어 요청 헤더에만 써라. 화면·로그·커밋·채팅에 출력하지 마라.
- 기존 기능(사진 분석 코어, 경로 계산, 사진창, 검토 UI)을 다시 만들지 말고 연결만 해라.
- 사진을 돌려 결과를 비교하는 실험을 했으면 .claude/agents/experiment-recorder.md 절차대로 data/field/experiments/index.csv에 한 줄 남기고 쓴 사진·결과 JSON을 실험 폴더에 둬라. 기대값은 실행 전에 적어라.
- 끝나면 Draft PR을 열고 본문에 바꾼 파일, 가정 표, 실행해 본 명령과 결과, 아직 안 되는 것을 적어라.
```

## 8. 이 파일을 고치는 규칙

값이 바뀌면 바꾼 사람이 같은 PR에서 이 파일을 고친다. 토큰 ID·EC2 주소처럼 재웅만 아는 값은 재웅이 채운다. 비밀 값은 끝까지 넣지 않는다. 이 파일의 길이는 한 화면에서 읽을 수 있게 유지하고, 절차 설명은 [API 실행 안내](../infra/api/README.md)에 둔다.
