# FireLane API 명세서

설계 기준: 2026년 10월 11일 · 신규 공통 서버 v1 HTTP 규약 · 2026-10-23 사진 저장·수정·자동 AI 초안 구현 반영 · 정식 분석·도로 상태 게시 연결 미완료 · 설계 변경 근거: DECISIONS §263

사진 등록부터 AI 분석, GIS 경로 추천, 사람의 검토와 선택 이력까지 연결하는 HTTP 규약이다. 기능 주담당은 자기 영역의 API·저장 로직과 파트 간 연결을 구현한다. 재웅은 PM·일정 관리·인프라·배포를 맡고 공통 실행·인증·DB/S3 환경을 제공하며 전체 기능 통합을 전담하지 않는다. 공통 서버는 `GET /api/v1/health`를 제공하며 2026-10-22 catalog·관제 세션·경로를 DB·근거 파일 저장소에 연결했다(DECISIONS §336). 2026-10-23에는 현장 사진 등록·교체·촬영일/설명 수정과 버전별 자동 AI 초안을 PostgreSQL·비공개 저장소에 연결했다. 사진 저장 응답 뒤 브라우저가 별도 분석을 요청하며 결과는 §3.2b의 초안이다. §3.3~3.4의 정식 분석·analysis_result·road_status 게시와 전체 서비스 통합은 남아 있다. 필요한 저장소·모델이 미설정이면 해당 동작은 503이다. 기존 기반과 남은 연결은 10절과 [MASTER §18-9](../docs/MASTER.md#18-9-db-확장)에서 확인한다. 이 명세가 HTTP 규약의 정본이며 [DB 설계](03_데이터베이스설계서.md)와 [시스템 설계](05_시스템및연동설계서.md)를 함께 적용한다.

## 1. 공통 규약

| 항목 | 규약 |
| --- | --- |
| 접속 | HTTPS, 기본 경로 `/api/v1`. 실제 도메인은 배포 때 설정한다. |
| 데이터 | 기본 JSON UTF-8. 사진 등록·파일 교체는 multipart/form-data다. JSON 숫자에 NaN/Infinity를 허용하지 않는다. |
| 식별자 | 불투명 문자열. 기존 seg_uid·cctv_site_id를 보존하고 road_segment_id·camera_id 대응을 적재 시 확인한다. 예시의 road-001 등은 설명용 가상 값이다. |
| 시각·단위 | UTC ISO 8601, 폭/거리 m, 예상시간 s, 실행시간 ms. 촬영 시각을 모르면 null이며 수신 시각으로 대체하지 않는다. |
| 필수·null | 필수는 키가 있어야 한다는 뜻이다. 표에서 null 허용한 값만 null을 허용한다. 선택 필드 생략은 기본값/미지정이며 0을 뜻하지 않는다. |
| 응답 | 단일 자원은 JSON 객체, 목록은 `{items: [...], next_cursor: null}`. 목록 limit 기본 50, 1~100, cursor는 불투명 값이다. 초기 구현용 API 기본값으로 성능 KPI와 무관하다. |
| 오류 | `error.code`, `message`, `fields`, `request_id` 공통 구조. 실패를 성공 객체/빈 경로로 바꾸지 않는다. |
| 추적 | GIS는 최초 분석 전송 전에 client_run_id를 생성하고 분석 요청·결과·표시/실패 이벤트에 유지한다. 서버의 매 HTTP 요청 X-Request-Id, 접수된 작업 analysis_job.id, 경로 조회 route_query.id와 구분한다. 접수 전 실패도 client_run_id로 추적한다. |
| 재전송 | 공개 API의 상태를 만드는 POST/PUT은 Idempotency-Key 헤더 하나가 필수다. 값은 공백 없는 표시 가능한 ASCII 1~128자이며, 누락·중복·형식 위반은 400 malformed_request다. 주체·데이터셋·메서드·경로·키가 같고 본문이 같으면 기존 결과를 재사용한다. 다른 본문이면 409다. |
| 동시 변경 | 사진 수정·초안 분석은 expected_version, 선택은 expected_selection_version, 사람 판단은 expected_status_version으로 비교한다. 오래된 버전이면 409 후 재조회한다. |
| 자료 분리 | 인증 주체가 접근 가능한 X-Dataset-Id 필수. 초기 실제용·가상용 고정 데이터셋 2종을 서버 설정의 고정 스키마 또는 격리된 저장 영역에 연결한다. 헤더 문자열을 SQL 스키마명·S3 경로로 직접 사용하지 않는다. |

같은 테이블 구조의 실제용·가상용 고정 데이터셋 2종만 초기 운영하고 파일 키에도 해당 범위를 포함한다. 개별 가상 시험은 scenario_id·scene_version으로 구분하며 새 시험마다 스키마나 20개 테이블을 생성하지 않는다. 시험 시작 시 가상 현재본과 기준 사진/결과를 대상 시나리오에 맞게 초기화·재구성하고 과거 이력은 유지한다. 다른 시나리오의 사진·결과를 현재 시험에 섞지 않는다. 실제 도로 상태에 가상 실험 결과가 덮어써지는 것을 막기 위한 최소 분리이며 사용자별 다중 테넌트 운영을 요구하지 않는다. 두 데이터셋 연결은 운영 설정으로 제공하고 임의 데이터셋 생성 API는 두지 않는다.

### 1.1 인증과 권한

운영자가 발급·회수하는 주체별 Bearer 토큰을 초기 연결안으로 사용한다. 회원가입 화면을 만들 필요는 없지만 토큰의 소유 주체·만료·권한은 확인해야 한다. 토큰을 프런트엔드 번들·저장소·로그에 넣지 않는다. 클라이언트의 actor_id 입력을 신뢰하지 않고 인증 결과에서 저장한다. 구체적인 토큰 발급 도구·만료 기간은 배포 전에 정한다.

| 권한 | 허용 범위 |
| --- | --- |
| viewer | 권한이 있는 데이터셋의 사진·분석·도로·경로·검토 이력 읽기 |
| operator | viewer + 사진 등록·분석·경로 요청·관제 선택·본인 실행의 표시 이벤트 |
| reviewer | operator + 사람의 통행 판단 등록·취소 |
| worker | 내부 작업 수령·해당 작업 사진 읽기·결과 제출. 사용자 선택/검토 수정 불가 |
| 운영 관리 | 데이터셋·토큰·보관/파기·백업/복구. 일반 GIS API와 분리 |

사진은 마스킹 또는 비식별 자료 확인 후 S3에 등록한다. 실제 사진의 확인되지 않은 not_required 선언만으로 업로드를 허용하지 않는다. 서버는 허용된 자료 목록/검토 근거를 확인한다. 다운로드는 API가 저장 상태와 권한을 검사한 뒤 파일을 전달하므로 공개 S3 주소나 영구 공개 URL을 응답하지 않는다.

### 1.2 공통 오류

```json
{
  "error": {
    "code": "version_conflict",
    "message": "도로 상태가 바뀌었습니다. 최신 결과를 확인해 주세요.",
    "fields": {"expected_status_version": 3, "current_status_version": 4},
    "request_id": "req-example-001"
  }
}
```

| HTTP | 대표 code | 의미 |
| --- | --- | --- |
| 400 | malformed_request | JSON/필수 헤더 형식 오류 |
| 401 | authentication_required | 인증 없음·만료 |
| 403 | forbidden | 확인된 주체의 권한 부족 |
| 404 | not_found | 접근 범위 안에서 자원 없음. 다른 데이터셋 자원도 노출하지 않음 |
| 409 | version_conflict / idempotency_conflict / policy_unresolved / job_not_ready | 버전·중복 요청·미정 정책·상태 충돌 |
| 410 | photo_deleted | 접근 권한이 있는 사진의 파기 확인 |
| 413 | payload_too_large | 설정한 업로드 용량 초과 |
| 415 | unsupported_media_type | 지원하지 않는 파일/본문 형식 |
| 422 | invalid_input / invalid_endpoint / masking_unverified | 값·도로 대응·시작/목적지·마스킹 확인 실패 |
| 429 | capacity_exceeded | 작업 한도 초과. 새 작업을 접수하지 않음 |
| 500 | internal_error | 예상하지 못한 서버 실패 |
| 503 | dependency_unavailable | DB/S3/모델 등 필수 의존성 미준비 |

503/429를 짧게 반환해도 성공 실행이 아니다. 이미 접수한 작업에서 발생한 분석 실패는 작업 조회 200의 status=failed와 reason_code로 전달한다. HTTP 통신 성공과 업무 성공을 구분한다.

## 2. API 목록과 주담당

모든 경로 앞에 `/api/v1`이 붙는다. 운영 역할의 내부 경로는 9절에 별도로 둔다.

| 메서드·경로 | 기능 | 권한 | 주담당 |
| --- | --- | --- | --- |
| GET /catalog | 사용할 도로/노드 자료 버전·차량·설정 목록 조회 | viewer | 가연·지혜 |
| POST /photos | 현장 사진·저장 영상 프레임 등록. 실험 이미지 등록은 후속 | operator | 가연, 진욱 입력 협업 |
| GET /photos | CCTV별 현재 사진 목록 조회 | viewer | 가연·지혜 |
| GET /photos/{photo_id} | 사진 정보 조회 | viewer | 가연 |
| PUT /photos/{photo_id} | 파일 교체·촬영일·설명 수정, 버전 이력 보존 | operator | 가연·지혜 |
| GET /photos/{photo_id}/content | 버전을 확인한 비공개 사진 파일 전달 | viewer | 가연, 저장 환경 재웅 |
| POST /photos/{photo_id}/analyze | 저장된 사진 버전의 자동 AI 초안 접수 | operator | 가연 |
| GET /photos/{photo_id}/analysis | 현재 사진 버전의 자동 AI 초안 상태 | viewer | 가연·지혜 |
| GET /photo-analysis-jobs/{job_id} | 자동 AI 초안 작업 이력 조회 | viewer | 가연 |
| GET /photo-road-widths | DB 사진의 현재 초안·대기·실패를 도로별로 공유 | viewer | 가연·지혜 |
| POST /analysis-jobs | 분석 작업 접수 | operator | 가연 |
| GET /analysis-jobs/{job_id} | 작업 상태·결과 조회 | viewer | 가연 |
| GET /roads/status | 차량별 도로 상태·사람 판단 조회 | viewer | 가연·지혜 |
| POST /control-sessions | GIS 작업 세션 생성 | operator | 지혜 |
| POST /route-queries | 경로 추천 계산 접수 | operator | 지혜 |
| GET /route-queries/{query_id} | 후보·근거 또는 도달 불가 조회 | viewer | 지혜 |
| GET /control-sessions/{session_id}/selection | 저장한 현재 선택 조회 | viewer | 지혜 |
| PUT /control-sessions/{session_id}/selection | 후보 선택 저장 | operator | 지혜 |
| POST /roads/{road_id}/manual-judgments | 사람의 판단 등록 | reviewer | 지혜 |
| GET /roads/{road_id}/manual-judgments | 판단·취소 이력 조회 | viewer | 지혜 |
| POST /manual-judgments/{judgment_id}/revocation | 판단 취소 | reviewer | 지혜 |
| POST /client-events | GIS 표시·실패·실제 경과시간 기록 | operator | 가연·지혜, 수집 실행 환경 재웅 |
| GET /health | 의존성과 모델 준비 상태 | viewer | 재웅·가연 |

목록은 기능별 구현 단위다. 최초 통합은 catalog→사진→분석→도로 상태→경로→표시 기록 순서로 연결하고 관제 선택·저장, 사람 검토·운영 검사를 이어서 구현한다. 선택 저장 API는 이번 개발 범위에 포함한다.

## 3. 사진과 분석

### 3.1 GET /catalog

200 응답에 `dataset_id`, `dataset_kind`(real 또는 simulation), `road_graph_version`, `road_data_url`(같은 서버의 허가된 GeoJSON 자원), `vehicle_profiles`, `analysis_configs`를 제공한다. 각 차량에는 id·name·input_width_m·width_basis·source_ref, 설정에는 id·algorithm_version·passage_deduction_m·yellow_upper_m을 포함한다. 입력용 노드/도로 ID는 같은 버전의 GeoJSON에서 선택한다. 현재 구현의 `road_data_url`은 `/api/v1/road-graph`(viewer)이며 DB에 넣은 구간·노드와 `road_graph_version`을 준다(DECISIONS §336). 미확인 차량 제원은 null이며 새 분석의 판정 성공에 사용할 수 없다. 사진별 측정 ROI·기준 폭은 작업 입력으로 전달한다.

2026-10-08 신규 설정은 passage_deduction_m=0.3과 yellow_upper_m=0.3을 각각 제공한다. 두 값은 차량 사이드미러를 고려한 단회 차감과 GIS 노랑 상한이라는 별도 항목이다. 제원의 미러 포함 범위와 함께 확인해 사이드미러를 중복 반영하지 않는다. 변경은 새 config_id로 발행하며 기존 설정·결과·경로 근거를 소급 변경하지 않는다. 아래 cfg-001은 이 신규 기준을 설명하는 예시 ID다.

### 3.2 POST /photos

목표 입력은 CCTV에서 추출한 단일 프레임이며 이번 현실 실험은 field_photo로 등록한 현장 촬영 사진으로 대체한다. 실제 CCTV 연속 영상 수신은 이번 API의 필수 입력이 아니다. multipart/form-data의 file(사진 한 장), metadata(JSON 문자열)는 필수다. JPEG/PNG/WebP의 실제 내용·바이트 크기·픽셀 수·EXIF 방향을 검사하며 여러 프레임의 움직이는 이미지는 거절한다. 바이트 상한은 공통 저장소 설정, 픽셀 상한은 `--photo-max-pixels`로 정한다. 로컬 기본값 20,000,000픽셀은 업로드 제한이며 정확도·성능 KPI가 아니다.

현재 구현은 `X-Dataset-Id: real`의 field_photo·saved_video_frame만 등록·수정한다. simulation 자료 또는 simulation 데이터셋의 사진 저장은 422다. 아래 표는 현재 요청 형식이다. 가상 자료의 scenario_id·scene_version·experiment_manifest(JSON 파일) 검증·저장은 후속 목표로 남기며, 지원하는 것처럼 필드를 무시하지 않는다.

| metadata 필드 | 타입 | 필수 | 설명 |
| --- | --- | --- | --- |
| road_segment_id | string | 예 | 적재된 도로 ID |
| camera_id | string 또는 null | 아니요 | 실제 `web/data/cctv.geojson`의 cctv_site_id. 생략하면 null |
| source_kind | string | 아니요 | field_photo / saved_video_frame, 생략하면 field_photo |
| label | string | 아니요 | 설명, 최대 2,000자. 생략하면 빈 문자열 |
| captured_at | string 또는 null | 아니요 | 확인한 UTC 촬영 시각. 생략하면 null |
| captured_date | string 또는 null | 아니요 | 날짜만 알면 YYYY-MM-DD. 생략하면 null. captured_at도 있으면 UTC 날짜가 같아야 함 |
| masking_status | string | 예 | masked / not_required |
| privacy_review_ref | string | 예 | 사전 마스킹·비식별 검토의 확인 근거 |
| source_photo_ref | string 또는 null | 아니요 | 기존 배포 사진 수정의 원본 참조. 실제 사진 대장과 camera_id 검증, 최초 등록 후 불변 |

도로 ID는 같은 데이터셋의 road_segment FK로 확인한다. 카메라 표가 아직 없어 camera_id는 실제 CCTV 대장으로 검증하며 camera FK가 구현된 것으로 설명하지 않는다. 촬영일만 아는 사진에 임의의 자정 시각을 만들지 않는다. 향후 experiment_manifest는 장면 버전·도로/장애물 배치·카메라 조건·기대 결과의 근거를 담고 별도 비공개 키로 저장하며 정답 근거를 AI 입력에서 분리해야 한다.

metadata 예시:

```json
{
  "road_segment_id": "road-001",
  "camera_id": null,
  "source_kind": "field_photo",
  "label": "골목 입구 사진",
  "captured_at": "2026-10-08T01:00:00Z",
  "captured_date": "2026-10-08",
  "masking_status": "masked",
  "privacy_review_ref": "review-source-001"
}
```

201 응답의 주요 필드 예시(수치·ID는 계약 설명용):

```json
{
  "photo_id": "photo-001",
  "version": 1,
  "road_segment_id": "road-001",
  "camera_id": null,
  "source_kind": "field_photo",
  "label": "골목 입구 사진",
  "captured_at": "2026-10-08T01:00:00Z",
  "captured_date": "2026-10-08",
  "received_at": "2026-10-08T01:01:00Z",
  "updated_at": "2026-10-08T01:01:00Z",
  "masking_status": "masked",
  "storage_status": "available",
  "retention_until": "2026-10-13T01:01:00Z",
  "content_path": "/api/v1/photos/photo-001/content?version=1"
}
```

응답에는 위 필드와 privacy_review_ref·media_type·size_bytes·sha256·image_width·image_height·image_orientation·reference_width_m도 포함한다. 치수는 원본 픽셀, 방향은 EXIF 1~8이며 분석은 방향 적용 후 치수를 별도로 검증한다. 기준 폭은 저장 시 road_segment.reference_width_m을 고정하며 미확인은 null이다. 사용자가 업로드 metadata로 폭을 덮어쓰지 않는다. 장동로43번길의 사용자 보고 4.47m도 도로 폭 정본에서 DB로 적재된 값을 읽으며 모든 사진에 적용하는 기본값이 아니다.

마스킹 확인→공통 비공개 객체 저장/존재 확인→PostgreSQL 현재 사진·버전 이력 등록 뒤에만 201을 반환한다. 저장소는 기존 S3 또는 승인된 로컬 저장 어댑터를 사용하며 시험용 privacy_review 설정은 DECISIONS §316을 따른다. 중간 실패는 공통 장부·보상·재전송으로 처리한다. 파일 이름·사용자 경로·외부 URL로 저장 객체를 지정하지 못하며 객체 키·자격증명은 응답하지 않는다. 사진 저장과 분석은 별도 트랜잭션이므로 분석 환경이 없거나 실패해도 저장한 사진은 유지된다.

### 3.2a 사진 조회·수정과 버전

`GET /photos?camera_id=...&limit=50&cursor=...`는 현재 사진을 photo_id 순서의 `{items, next_cursor}`로 반환한다. camera_id를 생략하면 권한 있는 데이터셋 전체이며 목록 제한은 §1을 따른다. `GET /photos/{photo_id}`는 현재 버전의 동일 메타데이터를 반환한다. 다른 데이터셋의 사진 ID는 404다.

`PUT /photos/{photo_id}`는 multipart metadata에 §3.2 필드와 필수 양의 정수 `expected_version`을 받는다. 이는 부분 패치가 아니므로 유지할 선택 필드도 현재 값으로 보낸다. file은 선택이며 생략하면 기존 파일을 유지한다. 서버가 현재 행을 잠그고 버전을 비교하며 불일치는 409 version_conflict, 성공은 증가한 version과 메타데이터를 200으로 반환한다. 같은 재전송 키의 같은 입력은 기존 응답을 재사용하며 파일 지문이 바뀌면 409다. 파일을 생략한 수정에서 masking_status·privacy_review_ref를 바꾸려면 파일을 함께 보내야 한다.

`source_photo_ref`는 `assets/demo/cctv/photo-4777.jpg`처럼 실제 배포 사진 대장에 있는 상대 경로만 허용하며 서버가 외부 주소를 가져오는 용도로 쓰지 않는다. 동일 원본의 중복 등록은 409이며 PUT에서 원본 연결 변경은 거절한다. 현재 사진과 revision에서 참조를 반환해 새로고침 후에도 DB 수정본이 원본 한 장을 대체한다.

파일 교체는 새 객체 키를 만들고 이전 파일·photo_revision을 덮어쓰지 않는다. 설명·촬영일만 바꿔도 새 revision을 남긴다. content_path의 `?version=N`은 메타데이터와 파일이 다른 버전으로 섞이지 않게 하며 현재 버전과 다르면 409다. version을 생략한 `GET .../content`는 현재 파일을 전달한다. 실제 Content-Type과 `Cache-Control: private, no-store`를 사용한다. 파기 확인은 410, 파기 진행/실패는 409 storage_unavailable다.

파일 등록·교체 시점부터 5일 뒤를 retention_until에 기록하고 메타데이터만 수정하면 기한을 연장하지 않는다. 기간 만료의 자동 물리 파기는 아직 구현하지 않았다. 분석 접수·실행은 보관 기한 경과 시 거부하고 §3.2b의 공유 초안 목록에서도 제외한다. 기한 기록을 원본·브라우저 복사본의 파기 완료 증거로 보지 않는다.

### 3.2b 저장 사진의 자동 AI 초안

사진 저장 응답 뒤 브라우저는 `POST /photos/{photo_id}/analyze`에 JSON `{"expected_version": 1, "client_run_id": "run-001"}`과 별도 Idempotency-Key를 보낸다. client_run_id는 1~128자의 영문·숫자·점·밑줄·하이픈이다. 이 경로는 사진 버전·SHA-256·DB에 고정한 차도 기준 폭을 사용하는 자동 초안이며, §3.3의 ROI·설정·차량 입력을 받는 정식 분석 API와 구분한다. 모델/저장 환경 미준비는 503이며 저장한 사진은 유지한다.

202 응답은 job_id·photo_id·version·current_version·is_current·status·attempts·client_run_id·reason·reason_code·created_at·finished_at·result·status_path·review_required를 포함한다. status는 queued/running/succeeded/failed, 최초 attempts는 0이다. status_path는 `/api/v1/photo-analysis-jobs/{job_id}`다. 202는 접수 응답이며 완료 또는 폭 산출 성공을 뜻하지 않는다.

`GET /photos/{photo_id}/analysis`는 현재 버전의 작업을 반환하고 요청 전에는 status=not_requested·job_id=null·result=null을 반환한다. `GET /photo-analysis-jobs/{job_id}`는 버전에 고정된 작업 이력을 반환한다. 현재 버전과 일치하고 succeeded인 작업만 result를 노출하며 사진 교체·수정 뒤 이전 작업은 is_current=false·result=null이다. 이전 완료가 새 사진 결과를 덮어쓰지 않는다.

결과는 기존 `firelane.photo-width.v2`의 자동 ROI 추정이며 human_confirmed=false·review_required=true·passability=null·whole_road_minimum_width_m=null을 유지한다. 작업 succeeded에도 측정 결과 status=unavailable일 수 있으므로 작업 완료와 미터 폭 산출을 구분한다. 성공 결과 또는 실패 사유는 photo_analysis_job에 보존한다. 기존 `tools/road_width_service.py`·분할·폭 계산을 재사용하며 원본 바이트 지문·방향 적용 치수·기준 폭을 대조한다.

사진 버전당 작업은 하나이며 같은 버전의 재요청은 이를 재사용한다. 실패 재시도는 새 Idempotency-Key로 요청하며 최초 1회+추가 최대 2회다. 재전송 키를 그대로 쓰면 이전 접수 응답을 재사용한다. 서버는 시작 때와 60초마다 대기 작업을 확인하고 10분 이상 중단된 실행은 토큰을 바꾸어 남은 횟수 안에서 회수한다. 이 복구 설정은 GIS 5초 KPI 달성 근거가 아니다.

`GET /photo-road-widths`는 `{"schema":"firelane.road-widths.v2","running":false,"roads":[...]}`를 반환한다. roads의 각 항목은 road_id·road_name·status·observations를 담고, 관측마다 photo_id·photo_version·버전 고정 photo_url·site_id·label·captured_at·source_sha256·reference_width_m·status·width_m·reason과 검토 상태를 제공한다. 현재 사진의 사용 가능한 보관 기한 내 자료만 포함한다. 대기·실행·실패도 pending/analyzing/failed와 null 폭으로 남겨 GIS가 도면 폭이나 과거 성공값으로 바꾸지 않게 한다. 결과 지문·기준 폭 불일치도 실패로 표시한다. 이는 DB 초안 공유이며 정식 analysis_result 저장·road_status 게시·정식 경로 상태 입력까지 완료한 기능이 아니다.

### 3.3 POST /analysis-jobs

아래는 정식 분석의 목표 계약이다. 현재 구현한 §3.2b 자동 초안 API가 이를 대신하지 않으며 이 접수·게시 경로는 아직 연결하지 않았다.

| 필드 | 타입 | 필수 | 설명 |
| --- | --- | --- | --- |
| client_run_id | string | 예 | GIS가 최초 전송 전에 생성한 실행 ID. 재시도/재전송에 유지 |
| photo_id | string | 예 | available 사진 |
| config_id | string | 예 | 불변 분석 설정 버전 |
| vehicle_profile_id | string | 예 | 적용 차량 제원 버전 |
| measurement_input | object | 예 | 해당 사진의 ROI/측정선·환산 기준 폭과 출처 |

measurement_input은 `reference_width_m`(유한한 양수), `reference_source`(gis/measured), `reference_ref`(근거 식별자), `roi`(원본 방향 적용 픽셀 좌표의 다각형), `image_width`·`image_height`(양의 정수)를 필수로 받는다. 다각형은 배열 `[[x,y], ...]`, 3점 이상이며 영상 범위 안에 있어야 한다. 기존 ROI/폭 계약과 어댑터가 같은 방향·좌표·기준 폭을 검증한다. 독립 검증용 실측 통행폭은 이 입력에 넣지 않는다.

```json
{
  "client_run_id": "run-001",
  "photo_id": "photo-001",
  "config_id": "cfg-001",
  "vehicle_profile_id": "vehicle-001",
  "measurement_input": {
    "reference_width_m": 4.3,
    "reference_source": "gis",
    "reference_ref": "road-001:graph-version-001",
    "image_width": 1280,
    "image_height": 720,
    "roi": [[320, 300], [900, 300], [1100, 700], [120, 700]]
  }
}
```

202 응답:

```json
{
  "job_id": "job-001",
  "client_run_id": "run-001",
  "photo_id": "photo-001",
  "status": "queued",
  "requested_at": "2026-10-08T01:02:00Z",
  "result": null,
  "status_path": "/api/v1/analysis-jobs/job-001"
}
```

서버는 사진·도로·차량·설정·픽셀 범위를 확인하고 모델/작업자 준비 상태를 검사한다. 준비되지 않았으면 503으로 반환한다. 대기열을 무제한 누적하지 않고 한도 초과는 429다. 같은 재전송은 새 작업을 만들지 않는다. 같은 주체·데이터셋·client_run_id로 다른 내용을 제출하면 409이며, 기존 작업과 같은 내용이면 기존 작업을 반환한다. 접수 때 도로·차량별 input_sequence와 publish_base_version을 저장하고 동일 실행의 재시도에 유지한다.

### 3.4 GET /analysis-jobs/{job_id}

200 응답의 필수 필드는 job_id·client_run_id·photo_id·status·requested_at·started_at·finished_at·reason_code·result다. 시작/완료 전 시각, 정상 진행의 reason_code, 결과 준비 전 result는 null이다. 작업 status는 queued/running/succeeded/failed/cancelled다.

성공 예시의 수치는 계약 설명용이며 실측 결과나 달성 성능을 뜻하지 않는다.

```json
{
  "job_id": "job-001",
  "client_run_id": "run-001",
  "photo_id": "photo-001",
  "status": "succeeded",
  "requested_at": "2026-10-08T01:02:00Z",
  "started_at": "2026-10-08T01:02:00.100Z",
  "finished_at": "2026-10-08T01:02:02.900Z",
  "reason_code": null,
  "result": {
    "analysis_result_id": "analysis-001",
    "status": "succeeded",
    "publication_status": "published",
    "publication_reason_code": null,
    "road_segment_id": "road-001",
    "vehicle_profile_id": "vehicle-001",
    "config_id": "cfg-001",
    "raw_free_width_m": 3.1,
    "passage_deduction_m": 0.3,
    "passage_deduction_state": "applied",
    "free_width_m": 2.8,
    "vehicle_width_m": 2.5,
    "vehicle_width_state": "confirmed",
    "margin_m": 0.3,
    "color": "yellow",
    "road_status_version": 4,
    "reason_code": null
  }
}
```

성공 색상은 차감 전후 폭·확인된 제원·여유가 모두 유효할 때만 제공한다. 신규 설정의 색상은 margin_m < 0이면 red, 0 ≤ margin_m ≤ 0.3이면 yellow, margin_m > 0.3이면 green이다. 경계 예시 −0.01·0·0.3·0.31m는 각각 red·yellow·yellow·green이며 위 응답의 0.3m도 yellow다. 0.3m는 차량 사이드미러를 고려해 사진 대표 AI 통행폭에서 단 한 번 차감하며 제원의 미러 포함 범위와 중복되지 않게 확인한다. 제원 미확인/폭 미산출이면 status=failed, reason_code를 제공하고 result가 있더라도 판정의 color·margin_m은 null이다. 부분 산출한 raw_free_width_m은 근거로 보존할 수 있다. 기존 조건부 ROI 폭만으로 도로 전체 통행을 확인한 것으로 응답하지 않는다.

계산 성공과 현재 도로 상태 게시는 다르다. 결과 저장 시 input_sequence가 최신 접수 순서와 같고 현재 road_status.version이 publish_base_version과 같을 때만 게시한다. 더 새 입력이 있거나 기준이 바뀌었으면 publication_status=history_only, publication_reason_code=superseded_input 또는 status_version_changed, road_status_version=null로 반환하며 원본 결과 이력만 보존한다. 오래된 작업의 완료로 기준 사진·사람 판단·경로를 되돌리지 않는다. 작업 소유/시도 검사는 이 서로 다른 사진 간 게시 순서 검사와 함께 적용한다.

## 4. 현재 도로 상태와 경로 추천

### 4.1 GET /roads/status

필수 쿼리 vehicle_profile_id, 선택 road_segment_id(반복 허용), limit/cursor를 받는다. 응답의 각 항목은 road_segment_id·vehicle_profile_id·version·observation_state·has_cctv·captured_at·updated_at·analysis_result_id·ai_color·raw_free_width_m·free_width_m·manual_judgment·effective_passability·reason_code를 포함한다. 미산출 값은 null이다.

manual_judgment는 없으면 null, 있으면 judgment_id·decision·status·reason·created_at·based_on_analysis_result_id를 포함한다. ai_color는 원본 분석 색상이고 effective_passability는 유효한 사람 판단을 반영한 passable/impassable/review_required다. 사용자 화면에는 AI 근거와 사람이 바꾼 판단을 함께 표시한다.

등록되지 않은 vehicle_profile_id·road_segment_id는 422 invalid_input이며 오류 위치는 `query.<이름>`이다. road_segment_id는 한 번에 100개까지, 비어 있거나 중복된 값은 422다. 목록은 road_segment_id 순서이고 next_cursor는 그대로 다시 보내는 불투명 값이다. 2026-10-22 1단계 구현은 분석·판단 표가 없어 모든 항목이 observation_state=missing, effective_passability=review_required, reason_code=no_observation이며 has_cctv는 카메라 표 전까지 null이다(DECISIONS §315).

새 분석 게시 시 사람 판단을 자동으로 유지하지 않고 needs_review로 전환하는 방식을 초기 상세 설계안으로 둔다. 재검토 전 적용 방식·시간 만료·추가 승인 정책은 팀 확인 항목이다. 현재 판정 조건이 미정이거나 자료가 부족하면 review_required이며 임의의 초록을 만들지 않는다.

### 4.2 POST /control-sessions

요청 `{}`. 201 응답은 `{session_id, selection_version: 0, selection_status: "unselected", created_at}`다. 세션은 GIS의 여러 경로 조회와 선택을 묶는다. 초기 API 인증 주체가 만든 세션이며 다른 데이터셋의 세션을 사용할 수 없다. Android 연결이 없어도 활용한다.

### 4.3 POST /route-queries

| 필드 | 타입 | 필수 | 설명 |
| --- | --- | --- | --- |
| control_session_id | string | 예 | GIS 관제 세션 |
| origin_node_id | string | 예 | 도로 그래프에 등록된 출발 노드 |
| destination_node_id | string | 예 | 원래 목적지 노드 |
| vehicle_profile_id | string | 예 | 분석/판정에 사용한 차량 |
| analysis_job_id | string 또는 null | 예 | 최초 분석 요청 연결. 경로만 조회하면 null |
| expected_road_versions | array | 예 | 화면이 사용한 도로별 road_segment_id·version |

노드를 선택하지 않고 건물·도로 밖 좌표를 보내면 422 invalid_endpoint다. 자동 스냅 거리·입구 대응 정책은 별도 확정 후 추가한다. 서버는 계산에 사용할 도로 상태 스냅샷을 고정하고 클라이언트가 전달한 버전과 비교한다. 변경된 상태이면 409로 재조회를 요청한다. 전체 그래프의 누락/미관측 상태를 초록으로 채우지 않는다.

```json
{
  "control_session_id": "session-001",
  "origin_node_id": "node-a",
  "destination_node_id": "node-b",
  "vehicle_profile_id": "vehicle-001",
  "analysis_job_id": "job-001",
  "expected_road_versions": [{"road_segment_id": "road-001", "version": 4}]
}
```

202 응답은 `{query_id, job_status: "queued", route_status: null, candidates: [], status_path}`다. analysis_job_id가 있으면 같은 데이터셋·차량의 성공 작업인지 확인하고 원래 분석 요청 ID와 client_run_id를 연결해 응답한다. 현재본에 게시되지 않은 과거 분석을 최신 상태로 요구하면 409 stale_analysis로 재조회를 요청한다. 동일 세션·재전송 키는 기존 조회를 돌려준다. 경로 계산에서도 새 5초 예산을 부여하지 않는다.

### 4.4 GET /route-queries/{query_id}

200 응답:

```json
{
  "query_id": "query-001",
  "control_session_id": "session-001",
  "analysis_job_id": "job-001",
  "client_run_id": "run-001",
  "job_status": "completed",
  "road_graph_version": "graph-version-001",
  "route_status": "available",
  "reason_code": null,
  "candidates": [
    {
      "route_candidate_id": "candidate-001",
      "route_type": "fast",
      "status": "ready",
      "guidance_end_node_id": "node-b",
      "distance_m": 120.0,
      "policy_version": "route-policy-initial-1-2-5",
      "duration_s": null,
      "time_basis": null,
      "segments": [
        {
          "sequence_no": 1,
          "road_segment_id": "road-001",
          "direction": "forward",
          "analysis_result_id": "analysis-001",
          "road_status_version": 4,
          "snapshot_color": "yellow",
          "analysis_state": "succeeded",
          "has_cctv": false,
          "manual_judgment_id": null,
          "effective_passability": "passable"
        }
      ]
    }
  ]
}
```

예시는 같은 노드 그래프에 연결된 도로를 가정한다. 실제 후보는 도로 연결·방향·합계 거리를 검사한다. 현재 MVP 후보는 최대 1개이며 fast 호환 슬롯을 사용한다. safe·복수 후보는 후속 확장이다. 기존 fast 명칭은 내부 계약 호환을 위한 것이며 화면에는 거리 기준 우회 경로로 표시한다. 유효한 사람 판단이 없는 AI 빨강을 제외하고 구간 실제 길이 × 상태 가중치(초록 1·노랑 2·회색 5)의 합이 낮은 후보를 선택한다. 초기값은 비교 검증 후 최종 확정하며 순수 거리 최단이나 더 빠른 도착을 주장하지 않는다. distance_m은 실제 길이 합이고 가중 점수가 아니다. 적용 가중치·점수·비교 설정·회색 포함 여부는 policy_version과 기존 평가 근거 로그에 연결한다. 응답 예시의 정책 버전은 초기 비교 설정을 식별하는 설명용 값이다. 노랑·회색 포함 길이와 추가 거리를 비교하며 후보 조합·최종 선정 기준·동점 규칙·우회 한도는 별도 확정한다. 회색의 snapshot_color는 null과 기존 analysis_state를 유지하고 미확인 구간 포함을 UI에 표시한다. 유효한 사람 판단의 우선 적용은 유지하되 AI 빨강을 사람 판단으로 허용한 구간의 비용 상태 매핑은 별도 확정한다. 예상시간은 후속이며 현재 duration_s·time_basis는 null이다. geometry는 동일 road_graph_version의 도로 형상과 segments로 구성한다. 기준 그래프 버전도 응답에 포함한다.

진행 중에는 route_status=null, candidates=[]다. 정상 계산에서 접근 가능한 경로가 없으면 job_status=completed, route_status=unreachable, candidates=[], reason_code=no_passable_route로 응답한다. 현재 MVP는 원래 목적지에 접근할 수 없으면 unreachable로 표시하며 임의의 입구로 바꾸지 않는다. 입구 앞 대체 종점은 후속 정책이 확정되면 원래 목적지·실제 종점·사유를 구분해 추가한다. 계산 실패/정책 미정은 job_status=failed와 원인으로 구분한다. 독립 정답과 사전에 고정한 정책상 모든 경로가 차단된 시나리오에서 올바른 unreachable은 KPI 성공이다. 가능한 경로를 누락한 unreachable은 실패다. 현재 MVP에서는 safe 후보를 생성하지 않는다. 초록 1·노랑 2·회색 5 초기 비교 실험은 정책 전체 미정으로 차단하지 않는다. 사람 판단 적용 구간의 비용 매핑 등 해당 사례에 꼭 필요한 별도 조건이 없는 경우만 policy_unresolved로 구분한다. 회색 경로의 available은 후보가 있다는 의미이며 통행 확인이나 KPI 성공을 뜻하지 않는다.

## 5. 경로 선택과 저장

GIS 관제에서 추천받은 단일 경로를 선택·저장하고 재조회하는 기능은 이번 개발 범위다. 후보가 1개여도 경로 추천과 사용자의 선택 확정을 구분하고 그 이력을 보존한다. 다음 HTTP 규약은 구현을 위한 설계이며 문서 작성만으로 기능이 제공됐다고 기록하지 않는다. 실제 내비 안내·전달은 후속이다. T맵 실차 비교와 발표용 내비 앱도 후순위이며 현재 API 완료 조건에 포함하지 않는다.

### 5.1 PUT /control-sessions/{session_id}/selection

```json
{
  "query_id": "query-001",
  "route_candidate_id": "candidate-001",
  "expected_selection_version": 0
}
```

세 필드는 필수이며 버전은 0 이상의 정수다. 서버는 세션·조회·후보·차량 일치, 후보 ready, 현재 도로 버전과 적용 판정을 확인한다. 트랜잭션에서 선택을 기록하고 버전을 1 증가시킨다. 200 응답은 session_id·query_id·route_candidate_id·selection_version·selection_status·selected_at이다. 실패한 선택을 화면에서 저장된 선택으로 표시하지 않는다.

`GET .../selection`은 같은 객체를 반환하며 최초 선택 전에는 query_id·route_candidate_id·selected_at=null, 버전 0, selection_status=unselected다. 재계산이 필요하면 needs_refresh다. 응답 유실은 재조회 또는 동일 키 재전송으로 처리한다. 늦게 도착한 과거 버전으로 현재 화면을 되돌리지 않는다.

## 6. 사람의 검토

### 6.1 POST /roads/{road_id}/manual-judgments

```json
{
  "vehicle_profile_id": "vehicle-001",
  "expected_status_version": 4,
  "based_on_analysis_result_id": "analysis-001",
  "decision": "passable",
  "reason": "해당 차량 조건으로 현재 사진과 현장 확인 내용을 검토함",
  "evidence_ref": "photo-001",
  "observation_scope": "사진에 보이는 입구 구간, 중간 구간은 직접 확인하지 않음",
  "observed_at": "2026-10-08T01:02:00Z",
  "expires_at": "2026-10-08T01:10:00Z"
}
```

모든 키는 필수이고 based_on_analysis_result_id·observed_at·expires_at는 null을 허용한다. decision은 passable/impassable, reason·observation_scope는 공백을 제외한 내용이 있어야 한다. evidence_ref는 권한 범위의 사진/근거 ID 또는 확인 가능한 현장 기록을 가리켜야 한다. observed_at는 실제 확인 시각이고 모르면 null이다. expires_at를 지정하면 미래의 UTC 시각이어야 하며 지나면 needs_review로 전환해 적용을 중단한다. null은 기한 미정이므로 needs_review·review_reason=validity_unset으로 저장하고 경로 적용에서 제외한다. 명시한 유효 기한·관측 범위·현재 버전이 있는 판단만 active로 반영하고 새 관측/분석·취소에 따른 무효화도 적용한다. 예시의 기한은 요청 형식을 보여주는 값이며 기본 유효기간이나 확정 정책이 아니다. 일률적인 유효기간·승인 정책은 팀이 확정한다. 원본 분석 ID와 버전은 현재 도로·차량 상태와 맞아야 한다. 201 응답은 judgment_id·road_segment_id·vehicle_profile_id·decision·reason·evidence_ref·observation_scope·observed_at·expires_at·status·review_reason·actor_id·created_at·road_status_version이다. status는 적용 조건 충족 시 active, 기한 미정이면 needs_review다. 도로 상태 버전은 증가하며 영향을 받는 후보/선택은 갱신 필요가 된다. 새 판단이 active로 적용될 때 기존 active 판단은 superseded로 남긴다. 기한 미정인 새 기록은 기존의 유효 판단을 자동 대체하지 않는다.

원본 AI 폭·색상·검증 점수는 수정하지 않는다. 사람 판단을 통행폭 추정의 정답이나 AI 성공으로 집계하지 않는다. 사람 판단으로 원본 AI 빨강을 통과 처리한 경로는 해당 판단 ID와 사유를 보존한다.

### 6.2 조회와 취소

`GET /roads/{road_id}/manual-judgments?vehicle_profile_id=...`는 최신 순의 판단·취소 이력을 반환한다. 각 행은 등록 응답 필드 외에 based_on_analysis_result_id·based_on_status_version·revoked_at·revoke_reason·revoked_by·review_reason을 포함하며 해당 사항이 없는 값은 null이다.

`POST /manual-judgments/{judgment_id}/revocation` 요청은 `{expected_status_version, reason}`이며 둘 다 필수다. 대상 도로·차량의 최신 버전과 비교해 취소를 저장하고 현재 판단을 재산출한다. 200 응답은 judgment_id·status=revoked·revoked_at·revoked_by·revoke_reason·road_status_version이다. 같은 재전송은 같은 결과를 반환한다. 이미 대체/재검토된 판단의 이력은 취소 기록을 남길 수 있지만 과거 판단을 다시 활성화하지 않는다.

## 7. GIS 표시 기록과 KPI

### 7.1 POST /client-events

```json
{
  "client_run_id": "run-001",
  "analysis_job_id": "job-001",
  "query_id": "query-001",
  "outcome": "displayed",
  "analysis_requested_at": "2026-10-08T01:02:00Z",
  "gis_displayed_at": "2026-10-08T01:02:04.250Z",
  "elapsed_ms": 4250,
  "reason_code": null
}
```

| 필드 | 필수·null | 의미 |
| --- | --- | --- |
| client_run_id | 필수 | GIS가 최초 분석 전송 전에 생성한 실행 ID |
| analysis_job_id | 필수, null 가능 | 최초 분석 작업. 접수 전 실패·접수 여부 미확인은 null |
| query_id | 필수, null 가능 | 분석/경로 실패로 생성 전이면 null |
| outcome | 필수 | displayed / failed / cancelled / not_displayed |
| analysis_requested_at | 필수 | GIS가 기록한 요청 추적 시각 |
| gis_displayed_at | 필수, null 가능 | displayed일 때 필수 값, 그 외 null |
| elapsed_ms | 필수, null 가능 | 같은 GIS 단조 시계의 실제 경과 ms. 미계측만 null |
| reason_code | 필수, null 가능 | 실패·취소·미계측의 사유. 정상일 때 null |

displayed는 같은 실행의 분석 결과와 경로 결과가 모두 실제로 표시된 경우다. displayed에는 작업/경로 ID가 모두 필요하다. 서버는 인증 주체·데이터셋·client_run_id·작업/경로 계보와 성공 상태를 확인해 논리적으로 불가능한 displayed를 거절한다. 503·429·통신 실패로 작업 ID가 없으면 failed/cancelled/not_displayed를 두 ID 모두 null로 수집한다. 세션마다 분리된 클라이언트 실행을 추적하며 서버 시각과 브라우저 시각을 뺀 값으로 elapsed_ms를 만들지 않는다. 201 응답은 `{event_id, accepted: true}`다. processing_event의 client_run_id·actor_id·stage=gis_display·client_outcome·duration_ms로 원래 값을 보존하고 query_id가 있으면 route_query의 계측 필드에도 연결한다. outcome은 displayed→succeeded, failed→failed, cancelled/not_displayed→stopped로 대응한다. 서버가 응답한 속도나 이 수집 API의 왕복시간은 원래 KPI 측정값이 아니다.

접수 전 실패 예시:

```json
{
  "client_run_id": "run-002",
  "analysis_job_id": null,
  "query_id": null,
  "outcome": "failed",
  "analysis_requested_at": "2026-10-08T01:03:00Z",
  "gis_displayed_at": null,
  "elapsed_ms": 1200,
  "reason_code": "network_error"
}
```

GIS는 요청 전 실행 기록을 만들고 이벤트 전송이 실패하면 원래 ID·시각·경과시간·사유를 보존해 연결 복구 후 같은 키로 재전송한다. 끝내 수집되지 않은 실행도 로컬 평가 기록에 미수집으로 남겨 전체 시도 수에서 빠지지 않게 한다. 작업 생성 후 응답만 유실된 경우 동일 분석 요청 키로 조회/재전송해 작업을 복구하되 기록한 client_run_id를 바꾸거나 재전송을 새 평가 실행으로 중복 집계하지 않는다.

5초 이내는 elapsed_ms <=5000이며 5초 초과·실패·미계측을 별도 기록한다. 모델 최초 로딩과 사진 사전 준비는 측정 조건으로 남기고 요청 이후 작업 대기·S3 다운로드·AI·경로·통신·폴링·GIS 표시·추가 재시도 최대 2회를 모두 포함한다. 202만 받고 타이머를 멈추지 않는다. 결과 표시가 5초를 넘겨 끝나도 실제 시간을 기록한다.

통행폭 KPI는 차감 전 raw_free_width_m과 독립 정답으로 사진별 `100 − abs(AI 폭 − 정답 폭) / 정답 폭 × 100`을 계산한 뒤 유효 표본의 산술평균을 낸다. 가상환경과 현실사진의 평균 목표는 각각 95% 이상이며 표본·평균을 합산하지 않는다. 현실사진은 별도 실측 남은 통행 폭, 가상환경은 같은 위치·장애물 배치의 장면 기하에서 AI와 독립적으로 구한 남은 통행 폭을 정답으로 사용한다. 환산용 차도 기준 폭을 정답으로 재사용하지 않는다. 각 평가의 전체·유효·미산출 수와 사유를 보존하며 정답 0·음수·누락과 AI 실패를 임의 수치로 채우지 않는다. 30cm는 GIS 노랑의 잔여 여유 상한으로 측정 허용오차가 아니며 통행 판정용 단회 차감 0.3m와도 별개다. 경로 성공률은 3D 가상환경에서 측정하며 목표는 95% 이상이다. 독립 정답과 고정한 차량·경로 정책으로 기대 결과를 사전에 작성한다. 조건에 맞는 정상·우회 경로를 제시하거나 모든 경로 차단 시 경로 없음을 표시하면 성공이다. 통행 불가 구간 추천·가능한 경로 누락·예상하지 못한 분석 실패나 결과 누락은 실패다. 성공률은 `성공 시나리오 수 / 전체 평가 시나리오 수 × 100`으로 계산한다. 의도적 회색 시험의 KPI 집계 세부 기준·표본 수·반복 횟수는 추가 확정하며 가중치 조정용 자료와 최종 평가 자료를 구분한다. API의 성공 응답·displayed를 KPI 성공으로 대체하지 않는다. 정답을 직접 넣은 경로 시험과 이미지부터 처리한 통합 시험도 구분한다. 사전학습된 기존 모델을 사용하며 추가 학습은 하지 않는다.

## 8. 준비 상태

`GET /health`는 status(ready/degraded/unavailable), checked_at, dependencies.api/db/storage/worker/model을 반환한다. 각 dependency 값은 ready/unavailable/unknown이다. 모델 위치·비밀 경로·토큰을 공개하지 않는다. 필수 구성 미준비 시 503, 준비 완료 시 200이다. 가용 상태는 5초 KPI 달성을 뜻하지 않는다. 정적 웹의 생존 확인과 AI 분석 가능 여부는 별도 항목으로 표시한다.

현재 CLI의 S3 설정이 있으면 health 요청마다 `HeadBucket`으로 기대 소유자의 버킷 접근을 확인한다. 성공은 storage `ready`, 권한·인증·통신 실패나 없는 버킷은 `unavailable`, S3 미설정은 `unknown`이다. 버킷 접근 확인은 객체 업로드·삭제 권한 전체나 사진 승인 정책을 검증하지 않는다. 모델은 아래 선택형 검사로 연결하며 미연결 worker와 기존 필수 구성의 503 규칙은 유지한다.

S3 설정의 `profile_name` 필드는 필수이며 PC는 제한 역할 프로필 이름, EC2는 명시적인 null로 SDK 기본 인증 순서를 사용한다. EC2용 Compose는 개인 인증 파일 없이 서버 역할을 사용하며 계정 일치·기대 버킷 소유자 검사와 기존 사진 승인 관문을 유지한다. 실제 EC2 API 이미지의 역할 인증·합성 파일 처리는 확인했으나 정식 사진 HTTP API·DB·웹 통합 배포는 아니다. 구성과 실행 범위는 [README](../README.md#ec2-api의-s3-역할-연결)를 따른다.

현재 선택형 AI 실행환경은 고정 모델 파일 검증과 합성 RGB 32×32 이미지의 실제 추론을 별도 프로세스에서 실행해 `model`을 확인한다. 검사를 연결하지 않으면 unknown, 성공하면 ready, 모델 누락·실행 실패·시간 초과이면 unavailable이다. 경로·해시·예외 원문은 공개 응답에 넣지 않는다. 성공·실패 결과는 검사 완료 뒤 30초 동안 재사용하므로 환경 변경의 반영이 최대 30초 늦을 수 있다. 모델 검사 한 번의 대기 상한도 30초이며 두 값은 로컬 준비 점검값으로 분석 요청의 5초 KPI와 구분한다. 검사 프로세스는 종료하므로 모델을 다음 분석까지 메모리에 유지하지 않는다. 이 검사는 정확도·통행 판정이나 작업 접수 가능 여부를 확인한 것이 아니다. 분석 작업자는 아직 연결하지 않아 worker는 unknown이고 전체 상태는 503을 유지한다. 설정 방법은 [README의 선택형 AI 실행환경](../README.md#선택형-ai-docker-실행환경-준비)을 따른다.

## 9. 내부 작업과 운영 규약

준비 검사 실패의 운영 로그는 HTTP 응답과 분리한다. `dependency_check`는 연결된 검사에서 반환한 미준비 상태·예외·잘못된 반환값을 기록하고, `model_check`는 실제 검사 프로세스의 파일 검증·추론·시간 초과 등의 고정 원인 코드만 남긴다. 같은 `request_id`로 추적하며 공개 health 필드와 상태값은 §8을 유지한다. 모델 검사 캐시를 읽는 요청을 새 모델 실행으로 집계하지 않는다.

AI 위치를 바꿔도 공개 API는 유지한다. 같은 서버면 내부 함수/프로세스 연결, 다른 장비면 다음 내부 HTTPS 규약을 사용할 수 있다. 인터넷 공개 GIS 토큰으로 호출하지 못하도록 worker 권한과 네트워크 범위를 제한한다.

| 내부 작업 | 요청·반환과 규칙 |
| --- | --- |
| POST /internal/analysis-jobs/claim | worker_id를 서버 인증에서 확인하고 대기 작업 하나를 확보한다. 작업 없으면 204, 있으면 200과 job_id·attempt_no·claim_token·lease_until·photo/config/vehicle/measurement_input. 행 잠금과 중복 확보 방지는 DB 트랜잭션으로 처리한다. |
| POST /internal/analysis-jobs/{id}/heartbeat | claim_token·attempt_no를 검증해 임대를 연장한다. 종료/취소/다른 작업자 소유면 409다. lease 기간은 운영 설정이다. |
| POST /internal/analysis-jobs/{id}/result | claim_token·attempt_no·status·reason_code·측정 근거와 원본 결과를 제출한다. 서버가 사진/설정/차량·폭 단위·0.3m 단회 차감·색상 관계를 검증한다. 현재 작업 소유일 때만 결과 이력을 저장한다. 도로 상태 게시에는 추가로 최신 input_sequence·publish_base_version을 검증하며 불일치는 history_only와 미게시 사유를 남긴다. 같은 완료 재전송은 동일 결과, 다른 결과는 409다. |

worker는 자신이 확보한 작업의 `/photos/{id}/content`만 읽는다. 실험 정답 manifest·사용자 검토 결과는 사진 분석 입력에 포함하지 않는다. 내부 작업 실패는 processing_event에 남기고 현재 구현의 모델/폭 계약을 검증해 연결한다. 임대가 끝난 작업자의 결과가 최신 상태를 덮어쓰지 못하게 한다.

보관기간 설정·S3 삭제·DB 백업/복구·Terraform 적용은 운영 작업이며 일반 사용자 API로 노출하지 않는다. 삭제 대상 사진/근거를 먼저 조회 불가로 표시하고 진행 작업과 조정한 뒤 실제 객체/버전 삭제 결과를 기록한다. 실패·일부 삭제도 남긴다. 사진 보관과 결과·검토 이력 유지는 [PRD §6](../docs/PRD.md#6-자료-취급)을 따른다. 결과·검토 이력은 이번 사진 자동 삭제 대상에서 제외하며 별도 보관기간이나 자동 삭제 기능을 추가하지 않는다. 사진의 기간 만료에 따른 삭제는 구현·적용 전이며 백업 주기·보관기간과 추가 삭제 범위는 임의 값으로 설정하지 않는다.

## 10. 기존 코드와의 적용 차이

| 현재 로컬 API | 현재 의미 | 신규 연결 시 할 일 |
| --- | --- | --- |
| GET /api/local-segmentation/status | 로컬 모델 준비 확인 | 선택형 모델 health는 §8처럼 실제 추론 검사로 연결했다. 분석 작업자 연결은 별도다. |
| POST /api/local-segmentation | 같은 PC에서 선택 사진 바이트를 메모리 분석 | 사진 등록/보관·권한·작업/결과 저장 어댑터 추가 |
| GET /api/road-widths | 등록 사진 폭 분석 상태/결과 조회 | 도로 ID·차량·원본 근거를 새 상태 모델로 검증해 연결 |
| POST /api/road-widths/analyze | 등록한 미완료/실패 사진 분석 실행 | 입력 범위를 유지하며 신규 작업 관리 규약 구현 |

위 네 경로는 `tools/serve.py`의 loopback 개발용이다. 별도의 `src/firelane_api/`에는 FastAPI 실행·공통 인증·오류·PostgreSQL 중복 요청·비공개 파일 저장 기반과 health를 구현했다. 2026-10-23 사진 기능은 이 기반을 재사용해 현재본·revision·자동 초안 작업을 DB에 저장하고 `/photo-road-widths`로 GIS에 공유한다. 기존 등록 데모 사진의 로컬 API와 새로 업로드한 DB 사진을 구분한다. 정식 분석/도로 상태 게시·사람 검토·선택 버전·KPI 기록과 배포·전체 통합 검증은 남아 있다. 기존 `firelane.photo-width.v2`·분할·ScenePackage 계약을 문서 이름으로 바꾸거나 곧바로 공인 통행 판정으로 취급하지 않는다.

## 11. 구현 전 확인과 수용 검사

2026-10-22 준비 범위: §3.1·§4.2~4.4의 HTTP 처리와 저장소 독립 경로 계산은 구현했다. 같은 날 DB 표·근거 파일 저장·접수 뒤 계산을 연결해 로컬 DB에서 접수부터 결과 조회까지 확인했다(DECISIONS §336). 카메라 표가 없어 경로 구간의 has_cctv는 false이고 정식 분석 작업 연결은 404다. `vehicle-midsize-pumper-team-v1`(임시 2.5m) 한 종류를 사용하고 미등록 분석 설정은 만들지 않는다. 인증·중복 요청·입력·미확정·버전 충돌·경로 결과는 합성 시험으로, DB 표·근거 파일·접수 뒤 계산은 임시 PostgreSQL 시험과 로컬 DB로 확인했다. 멈춘 계산은 API 시작 때와 60초마다 다시 계산한다(재시도 최대 2회, DECISIONS §337). 실제 S3 근거 저장·GIS 표시 연결은 검증 전이다. 아래 수용 검사 전체 완료를 뜻하지 않는다.

2026-10-23 사진 추가 범위: §3.2~3.2b와 migration `4e91a6b7c201`의 사진 3개 표를 구현했다. 사진 입력·권한·날짜·해상도 검사 21개, 기존 공통 회귀를 포함한 실제 임시 PostgreSQL 검사 113개(사진 10·초안 분석 5 포함)를 통과했다. 후자는 합성 이미지·모델 응답으로 저장·재전송·파일 교체·버전 경합·데이터셋 격리·보상·열 권한·오래된 결과 차단을 확인한 것이며 모델 정확도·현장 검증·전체 KPI 성능을 증명하지 않는다. 실제 모델 실행과 화면 통합의 추가 근거는 MASTER의 해당 작업 기록을 따른다.

| 구분 | 확인/검사 |
| --- | --- |
| 계약 | 필수/null/단위/시간·기존 ID 매핑·동일 사진/차량/설정 계보 |
| 저장 | S3 성공·DB 실패와 반대 상황, 중복 재전송·고아 객체 정리 |
| 권한 | 조회자 쓰기 금지·데이터셋 분리·분석 작업자 읽기 범위·마스킹 미확인 거절 |
| 상태 | 대기/분석 실패/정상 경로 없음/정책 미정/이미지 파기 구분 |
| 동시성 | 작업 중복 수령·늦은 작업자 결과·판단/경로 버전 충돌·선택 응답 유실 |
| 사람이 수정 | AI 원본 보존·사유/주체 기록·새 관측 재검토·취소/대체 후 경로 갱신 |
| KPI | 202와 완료 구분·같은 GIS 시계·5초 초과/미계측 보존·실제/가상 별도 집계 |

운영 미정은 AI 실행 위치·서버 사양/비용, 실제 차량 제원·ID 대응, 폭·경로 KPI 표본 수·반복 횟수·평가 사례 목록과 의도적 회색 시험의 KPI 집계 세부 기준, 관측 TTL/대표 결과, 초기 1·2·5와 비교할 가중치 조합·최종 선정 기준·동점 처리·우회 한도·시간 자료, 사람 판단으로 AI 색상을 대체한 구간의 비용 상태 매핑·판단 유지/승인 정책, 토큰/백업 보관기간이다. 이미 합의한 사진 보관·결과 이력 유지·초기 가중치·회색 후순위·KPI 성공 정의와 미정인 세부 조건을 구분한다. 해당 사례의 필수 정책이 없는 상황만 policy_unresolved로 드러내고 성공 데이터를 임의로 만들지 않는다.
