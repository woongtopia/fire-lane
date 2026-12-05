# FireLane API 명세서

**현재 분석 설정 — 2026-11-10, [#436](https://github.com/woongtopia/fire-lane/issues/436).** catalog와 새 촬영·분석 접수는 SegFormer 단독 `cfg-segformer-b2-corridor-v1`만 사용한다. DaCUP 설정의 새 접수는 422 `invalid_input`으로 거절한다. 기존 설정 ID·작업/결과 이력·저장 근거 조회와 동일 요청의 재전송은 보존한다. 비활성 설정의 대기·임대 만료 작업은 기존 정리 절차로 실패 처리한다. 아래 11/3의 두 설정 안내와 §3.5b의 구현 기록은 이력이며, 이번 변경은 DaCUP 코드 전체 삭제가 아니다.

2026-11-03 사용자 요청으로 기본 분할 모델을 SegFormer B2로 전환한다. 입력 512×512·CPU·GIS 기준 폭·DaCUP·0.3m 단회 차감은 유지한다. 새 설정은 `cfg-segformer-b2-corridor-v1`과 `cfg-segformer-b2-dacup-corridor-v1`이며 DB migration `c361d57d1805`와 B2 가중치를 먼저 준비해야 한다. 과거 B0 설정·분석 이력은 보존하며 새 작업 접수·catalog는 B2 설정만 사용한다. 같은 설정 ID로 제한된 비교·재사용은 B0 결과를 B2 결과로 승계하지 않는다. 이전 B0 대기/임대 만료 작업은 B2로 실행하지 않고 실패 처리한다. 코드 전환과 서버 배포·정확도 검증은 별개다.
2026-11-03 B2 전환 복구: 같은 키·본문의 촬영 요청은 활성 모델 검사 전에 기존 응답을 재전송하며 새 회차만 현재 설정으로 제한한다. 새 분석 접수 전 B0 대기·임대 만료 작업을 실패 처리해 대기 한도를 회수한다. 실행 중인 유효 임대는 보존한다. 새 B2 추론·저장 시 모델 ID·revision·가중치 해시가 다르면 dependency_unavailable로 실패하며 폭을 게시하지 않는다.


설계 기준: 2026년 10월 11일 · 신규 공통 서버 v1 HTTP 규약 · 공통 기반 구현, 기능별 연결 미완료 · 설계 변경 근거: DECISIONS §263

사진 등록부터 AI 분석, GIS 경로 추천, 사람의 검토와 선택 이력까지 연결하는 HTTP 규약이다. 기능 주담당은 자기 영역의 API·저장 로직과 파트 간 연결을 구현한다. 재웅은 PM·일정 관리·인프라·배포를 맡고 공통 실행·인증·DB/S3 환경을 제공하며 전체 기능 통합을 전담하지 않는다. 공통 서버는 `GET /api/v1/health`를 제공하며 2026-10-22 catalog·관제 세션·경로 라우터를 등록하고 같은 날 DB·근거 파일 저장소에 연결했다(DECISIONS §336). 2026-10-23 작업 브랜치에는 3D 저장 사진용 사진 등록·분석 접수·작업 조회 라우터와 도로 상태 게시를 연결했다. 별도 저장소·모델 설정이 필요하며 실제 Docker·3D 브라우저에서 완료와 도로 반영을 확인했다(docs/ROI_PROGRESS.md §6-18). 공통 서버 배포와 폭 정확도 검증은 남아 있다. 기존 기반과 남은 연결은 10절과 [MASTER §18-9](../docs/MASTER.md#18-9-db-확장)에서 확인한다. 이 명세가 HTTP 규약의 정본이며 [DB 설계](03_데이터베이스설계서.md)와 [시스템 설계](05_시스템및연동설계서.md)를 함께 적용한다.

발표까지는 [PRD §2.2](../docs/PRD.md#22-단계별-범위)·DECISIONS §343·§415와 작업 이슈 #342~350의 연결 범위를 적용한다. 공통 사진·분석 API와 도로 상태를 GIS에 연결하며 파일은 EC2 시연 서버의 비공개 S3에 둔다(로컬 시연은 서버 폴더, DECISIONS §413). §6의 신고별 판단 저장·조회도 발표 범위다. §5 경로 선택의 서버 저장, §6.1~6.2 도로 단위 판단의 기한·철회·대체 운영, §7.1의 일반 표시 이벤트, §9의 S3 운영 정책(마스킹 정식 검증)·파기·백업 복구·운영 재시작 검수는 발표 뒤 설계다. 기존 HTTP 규약·구현·보관 정책을 변경하거나 제거하는 뜻이 아니다.

2026-10-25 PR #352가 dev에 병합돼 §3.2~3.4의 현장/가상 사진 등록·조회·수정과 분석 작업, §4.1 도로 상태 게시의 서버 뼈대가 통합됐다(DECISIONS §346). 남은 화면 연결은 3D의 GIS CCTV ID 전달과 GIS의 `/analysis-jobs`·`/roads/status` 사용이며 전체 실행 완료와 구분한다. 최신 담당별 순서는 [이슈 #342](https://github.com/woongtopia/fire-lane/issues/342)와 [CONNECT §4](../docs/CONNECT.md#4-공통-api-현황)를 따른다.

## 1. 공통 규약

| 항목 | 규약 |
| --- | --- |
| 접속 | HTTPS, 기본 경로 `/api/v1`. 실제 도메인은 배포 때 설정한다. |
| 데이터 | 기본 JSON UTF-8. 사진 등록과 3D 장면 보관(§3.6)은 multipart/form-data다. JSON 숫자에 NaN/Infinity를 허용하지 않는다. |
| 식별자 | 불투명 문자열. 기존 seg_uid·cctv_site_id를 보존하고 road_segment_id·camera_id 대응을 적재 시 확인한다. 예시의 road-001 등은 설명용 가상 값이다. |
| 시각·단위 | UTC ISO 8601, 폭/거리 m, 예상시간 s, 실행시간 ms. 촬영 시각을 모르면 null이며 수신 시각으로 대체하지 않는다. |
| 필수·null | 필수는 키가 있어야 한다는 뜻이다. 표에서 null 허용한 값만 null을 허용한다. 선택 필드 생략은 기본값/미지정이며 0을 뜻하지 않는다. |
| 응답 | 단일 자원은 JSON 객체, 목록은 `{items: [...], next_cursor: null}`. 목록 limit 기본 50, 1~100, cursor는 불투명 값이다. 초기 구현용 API 기본값으로 성능 KPI와 무관하다. |
| 오류 | `error.code`, `message`, `fields`, `request_id` 공통 구조. 실패를 성공 객체/빈 경로로 바꾸지 않는다. |
| 추적 | GIS는 최초 분석 전송 전에 client_run_id를 생성하고 분석 요청·결과·표시/실패 이벤트에 유지한다. 서버의 매 HTTP 요청 X-Request-Id, 접수된 작업 analysis_job.id, 경로 조회 route_query.id와 구분한다. 접수 전 실패도 client_run_id로 추적한다. |
| 재전송 | 공개 API의 상태를 만드는 POST/PUT은 Idempotency-Key 헤더 하나가 필수다. 값은 공백 없는 표시 가능한 ASCII 1~128자이며, 누락·중복·형식 위반은 400 malformed_request다. 주체·데이터셋·메서드·경로·키가 같고 본문이 같으면 기존 결과를 재사용한다. 다른 본문이면 409다. |
| 동시 변경 | 선택은 expected_selection_version, 사람 판단은 expected_status_version으로 비교한다. 오래된 버전이면 409 후 재조회한다. |
| 자료 분리 | 인증 주체가 접근 가능한 X-Dataset-Id 필수. 초기 실제용·가상용 고정 데이터셋 2종을 서버 설정의 고정 스키마 또는 격리된 저장 영역에 연결한다. 헤더 문자열을 SQL 스키마명·S3 경로로 직접 사용하지 않는다. |

같은 테이블 구조의 실제용·가상용 고정 데이터셋 2종만 초기 운영하고 파일 키에도 해당 범위를 포함한다. 개별 가상 시험은 scenario_id·scene_version으로 구분하며 새 시험마다 스키마나 20개 테이블을 생성하지 않는다. 시험 시작 시 가상 현재본과 기준 사진/결과를 대상 시나리오에 맞게 초기화·재구성하고 과거 이력은 유지한다. 다른 시나리오의 사진·결과를 현재 시험에 섞지 않는다. 실제 도로 상태에 가상 실험 결과가 덮어써지는 것을 막기 위한 최소 분리이며 사용자별 다중 테넌트 운영을 요구하지 않는다. 두 데이터셋 연결은 운영 설정으로 제공하고 임의 데이터셋 생성 API는 두지 않는다.

### 1.1 인증과 권한

**선택형 공개 시연(2026-11-03, DECISIONS §402, [#402](https://github.com/woongtopia/fire-lane/issues/402)).** `FIRE_LANE_API_PUBLIC_DEMO=true`인 API에만 적용하며 미설정 기본값은 아래 Bearer·팀 로그인 보호 모드다. 인증 헤더 없는 기능 요청은 고정 작성자 `public-demo`, 역할 `reviewer`, 데이터셋 `real`·`simulation`으로 기존 사진·분석·경로·촬영·시나리오 API를 사용한다. 방문자별 계정·세션·저장 영역은 만들지 않으며 기존 자료와 작성자 소유권 검사는 유지한다. `X-Dataset-Id`·재전송 키·촬영 문맥·시나리오·실행 탭 검증도 그대로다. 명시적인 `Authorization`은 기존 Bearer 검사를 우선하며 잘못된 값은 401로 거절한다. 공개 작성자에게 worker·운영 관리 권한은 주지 않는다.

공개 모드의 인증 헤더 없는 `GET /session`은 200과 `{actor_id:"public-demo", role:"reviewer", datasets:["real","simulation"], expires_at:null, access_mode:"public"}`을 반환한다. 이는 접속 방식 안내이며 `Set-Cookie`나 로그인 세션을 만들지 않는다. `POST /session`은 계정·세션을 만들지 않고 403 `forbidden`이며, `DELETE /session`은 기존 세션·쿠키를 정리하는 204다. 세 경로도 명시적 Authorization 오류를 공개 모드로 대신 승인하지 않는다. EC2 화면은 `/api/photo-mode`의 `{mode:"shared", auth:"public"}`으로 이 방식을 확인하고 `/login.html`은 `/`로 302 이동한다.

공개 모드에서도 유효한 Bearer를 명시한 `GET /session`은 검증한 토큰의 `{actor_id, role, datasets, expires_at}`을 반환한다. 만료 시각은 토큰의 실제 값이며 공용 `access_mode:"public"`을 붙이지 않는다. 이 조회도 쿠키·로그인 세션을 만들지 않는다. GIS의 공개 데이터셋 선택은 연결 실패·재시도 동안 유지하며, 이전 개인 토큰·로그인 정보는 공개 연결 전에 지운다.

아래 팀 로그인 세션 표와 동작은 보호 모드에 해당한다.

운영자가 발급·회수하는 주체별 Bearer 토큰을 초기 연결안으로 사용한다. 회원가입 화면을 만들 필요는 없지만 토큰의 소유 주체·만료·권한은 확인해야 한다. 토큰을 프런트엔드 번들·저장소·로그에 넣지 않는다. 클라이언트의 actor_id 입력을 신뢰하지 않고 인증 결과에서 저장한다. 구체적인 토큰 발급 도구·만료 기간은 배포 전에 정한다.

팀 화면 로그인(2026-10-30 구현, DECISIONS §399): 운영자가 기존 토큰 항목에 로그인 아이디와 비밀번호 지문을 연결하면, 팀원은 같은 주체로 한 번 로그인해 화면과 API를 함께 쓴다. 로그인 세션은 그 토큰의 사용자·역할·데이터셋·만료·폐기를 요청마다 다시 확인하며 worker 토큰은 로그인할 수 없다. 세션 쿠키 요청도 `X-Dataset-Id`·`Idempotency-Key` 규칙과 권한 표를 그대로 따른다. `Authorization`이 있으면 Bearer만 확인한다. 아래 세 경로는 인증 전 요청을 받는 예외이며 `X-Dataset-Id`를 요구하지 않는다.

| 메서드·경로 | 요청·응답 |
| --- | --- |
| POST /session | `application/json` 본문 `{login_id, password}`만 받는다(4KiB 이하). 성공 200은 `{actor_id, role, datasets, expires_at}`과 `firelane_session` 쿠키(HttpOnly·Secure·SameSite=Lax·Path=/, 최대 12시간이며 토큰 만료가 더 이르면 그때까지)를 준다. 아이디·비밀번호 불일치와 만료·폐기 계정은 같은 401이다. 재전송 키는 받지 않는다. |
| GET /session | 현재 세션의 같은 계정 정보 200, 없거나 만료·폐기면 401. 팀 사이트 nginx가 화면 자산 제공 전에 확인한다. |
| DELETE /session | 서버 세션을 지우고 쿠키를 만료시킨다. 세션이 없어도 204다. |

세션 표는 API 프로세스 메모리에 지문으로만 두므로 API를 다시 시작하면 모두 로그아웃된다. 교차 사이트 요청은 SameSite 쿠키와 사용자 정의 헤더(이 API는 CORS를 열지 않음)로 막는다. 공개 시연은 위의 별도 설정으로 기존 전체 시연 API를 사용하며 이 로그인 세션을 발급하지 않는다.

| 권한 | 허용 범위 |
| --- | --- |
| viewer | 권한이 있는 데이터셋의 사진·분석·도로·경로·검토 이력·촬영 요청 회차 읽기 |
| operator | viewer + 사진 등록·분석·경로 요청·촬영 요청 접수·보고·관제 선택·본인 실행의 표시 이벤트 |
| reviewer | operator + 사람의 통행 판단 등록·취소 |
| worker | 내부 작업 수령·해당 작업 사진 읽기·결과 제출. 사용자 선택/검토 수정 불가 |
| 운영 관리 | 데이터셋·토큰·보관/파기·백업/복구. 일반 GIS API와 분리 |

사진은 마스킹 또는 비식별 자료 확인 후 등록하며, EC2 시연 서버는 비공개 S3, 로컬 시연은 서버 폴더에 저장한다(DECISIONS §413). 현재 서버는 이 확인을 시험 기간 예외(DECISIONS §316)로 통과시키며 정식 확인 기준의 적용은 후속이다. 실제 사진의 확인되지 않은 not_required 선언만으로 업로드를 허용하지 않는다. 서버는 허용된 자료 목록/검토 근거를 확인한다. 다운로드는 API가 저장 상태와 권한을 검사한 뒤 파일을 전달하므로 공개 S3 주소나 영구 공개 URL을 응답하지 않는다.

EC2 팀 화면의 `/api/v1` 프록시는 이전 화면 로그인 정보가 브라우저에 남아 있는 경우 Basic 헤더만 제거한다. Bearer와 다른 인증 헤더는 그대로 API에 전달하며 잘못된 값은 공개 요청으로 대신 승인하지 않는다. API 직접 호출의 명시적 Authorization은 모두 기존 검사를 받고, 공개 설정이 없는 API의 Bearer·로그인 검사도 유지한다(DECISIONS §402).

`Authorization` 헤더 생략과 빈 값 명시는 구분한다. 공개 모드에서 생략한 요청은 공용 사용자로 연결하지만, 빈 값이나 공백만 보낸 요청은 API 직접 호출과 EC2 프록시 경유 모두 401 `authentication_required`다.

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

아래 목록은 구현된 API와 후속 설계를 함께 담는다. 발표 화면은 사진·분석·도로 상태와 §6의 신고별 판단 저장·복원 API를 사용한다. 경로 선택의 서버 저장과 §7.1의 일반 표시 이벤트는 후속이다. 구현 상태는 §10·11과 CONNECT §4를 따른다.

모든 경로 앞에 `/api/v1`이 붙는다. 운영 역할의 내부 경로는 9절에 별도로 둔다.

| 메서드·경로 | 기능 | 권한 | 주담당 |
| --- | --- | --- | --- |
| GET /catalog | 사용할 도로/노드 자료 버전·차량·설정 목록 조회 | viewer | 가연·지혜 |
| POST /photos | 마스킹 확인한 사진·실험 이미지 등록 | operator | 가연, 진욱 입력 협업 |
| GET /photos/{photo_id} | 사진 정보 조회 | viewer | 가연 |
| GET /photos/{photo_id}/frame-comparison | 두 사진 버전의 변화·무변화·비교 불가 조회(§6) | viewer | GIS·서버 |
| GET /photos/{photo_id}/content | 사진 파일 전달 | viewer | 가연, S3 접근 환경 재웅 |
| POST /scenarios | 3D 장면·미리보기 새 저장본 생성(simulation) | operator | 진욱, DB·배포 검토 재웅 |
| GET /scenarios · /scenarios/{id}/content · /scenarios/{id}/thumbnail | 장면 목록·원본·미리보기 조회(simulation) | viewer | 진욱, DB·배포 검토 재웅 |
| POST /scenarios/{id}/virtual-cameras | 3D가 설치한 가상 CCTV를 시나리오에 등록(§2.1, simulation) | operator | 재웅, 호출 진욱 |
| GET /scenarios/{id}/virtual-cameras | 시나리오의 가상 CCTV 목록(위경도·방향·연결 도로·표시 이름) | viewer | 재웅, 호출 지혜·진욱 |
| DELETE /scenarios/{id} | 시나리오와 그 가상 CCTV·사진·파일·분석 결과 전체 삭제, 도로 상태 되돌림(§2.1) | operator | 재웅, 호출 진욱 |
| POST /analysis-jobs | 분석 작업 접수 | operator | 가연 |
| GET /analysis-jobs/{job_id} | 작업 상태·결과 조회 | viewer | 가연 |
| GET /analysis-results/{analysis_result_id}/segmentation | 결과 한 건의 SegFormer 분석 그림 자료 조회 | viewer | 재웅, 화면 표시 가연 |
| GET /analysis-results/{analysis_result_id}/measurement | 결과 한 건의 폭 계산 근거(ROI·측정선) 조회 | viewer | 재웅, 화면 표시 가연 |
| GET /analysis-results/{analysis_result_id}/obstacles | SegFormer + DaCUP 결과의 장애물 마스크 조회 | viewer | 재웅, 화면 표시 가연 |
| POST /capture-requests | 도착지 촬영 회차 접수(§2.2) | operator | 재웅, 호출 지혜 |
| GET /capture-requests?executor_tab_id=… | 지정 3D 탭의 회차 목록 | viewer | 재웅, 호출 진욱 |
| GET /capture-requests/{capture_request_id} | 회차의 진행·사진·결과 조회 | viewer | 재웅, 호출 지혜 |
| PUT /capture-requests/{capture_request_id} | 3D의 수령·진행·종료 보고, GIS의 취소 | operator | 재웅, 호출 진욱·지혜 |
| POST /capture-requests/{capture_request_id}/display | GIS의 회차 화면 표시 보고(§7.2). 로그로만 남김 | operator | 재웅, 호출 지혜 |
| GET /roads/status | 차량별 도로 상태·사람 판단 조회 | viewer | 가연·지혜 |
| POST /control-sessions | GIS 작업 세션 생성 | operator | 지혜 |
| POST /route-queries | 경로 추천 계산 접수 | operator | 지혜 |
| GET /route-queries/{query_id} | 후보·근거 또는 도달 불가 조회 | viewer | 지혜 |
| GET /control-sessions/{session_id}/selection | 저장한 현재 선택 조회 | viewer | 지혜 |
| PUT /control-sessions/{session_id}/selection | 후보 선택 저장 | operator | 지혜 |
| POST /roads/{road_id}/manual-judgments | 사람의 판단 등록 | reviewer | 재웅, 화면 지혜 |
| GET /roads/{road_id}/manual-judgments | 판단·취소 이력 조회 | viewer | 재웅, 화면 지혜 |
| POST /manual-judgments/{judgment_id}/revocation | 판단 취소 | reviewer | 재웅, 화면 지혜 |
| POST /client-events | 이전 후속 설계(§7.1). 현재 회차 표시 보고는 `/capture-requests/{id}/display` 사용 | operator | 가연·지혜, 수집 실행 환경 재웅 |
| GET /health | 의존성과 모델 준비 상태 | viewer | 재웅·가연 |
| POST·GET·DELETE /session | 팀 화면 로그인·확인·로그아웃(§1.1) | 인증 전(로그인 가능 토큰) | 재웅 |

목록은 기능별 구현 단위다. 발표까지 catalog→사진→분석→도로 상태→GIS 안전 경로 표시와 신고별 관제 판단 저장·복원을 연결한다. 경로 선택의 서버 저장과 §7.1의 일반 표시 이벤트·운영 검사는 발표 뒤 범위다.

<a id="simulation-scenario-contract"></a>

### 2.1 시나리오·가상 CCTV 연결

2026-10-28 사용자 확인과 [#370](https://github.com/woongtopia/fire-lane/issues/370)의 범위를 문서화한다. 전체 흐름·담당·촬영 대상은 [CONNECT §5.2](../docs/CONNECT.md#simulation-scenario-flow)를 따른다. 아래 표는 2026-10-28의 최소 연결 목록이고, 그 아래 "2026-11-05 서버 구현" 표가 실제 HTTP 계약이다.

**현행(2026-11-05):** 등록 GCTV 사진·분석 API와 §3.6 시나리오 보관함은 dev에 있다. 시나리오 ID는 §3.6대로 서버가 저장 때 만든다(`scenario-<hex>`, 자동 이름 `시나리오 N`). 아래 표의 "3D가 ID를 만든다"는 **가상 CCTV**에만 적용하며, 시나리오 ID를 3D가 만들지는 않는다. 파일을 불러온 뒤 서버에 없으면 새로 저장(새 ID)한다. 가상 CCTV 등록·조회, 시나리오별 사진·도로 상태 조회, 시나리오 삭제는 2026-11-05 서버에 구현했다(DECISIONS §411, part/infra 반영). 로컬 DB에서 마이그레이션 적용 뒤 실제 HTTP로 등록→조회→삭제→도로 상태 복귀를 확인했다(EXP-20261105-07, 분석기는 합성). 이 서버 API는 [PR #414](https://github.com/woongtopia/fire-lane/pull/414)로 dev에 반영됐다. EC2 적용과 3D·GIS 전체 검수는 별도다.

2026-11-07 GIS 읽기 계약. `simulation` 데이터셋에서 `GET /scenarios`로 시나리오를 선택하고 `GET /scenarios/{scenario_id}/virtual-cameras`의 `items`를 표시한다. 각 항목에는 `scenario_id`, `camera_id`, `display_number`, `display_name`, 위경도(`longitude`, `latitude`), 방향(`heading_deg`), 연결 도로(`road_segment_id`, null 가능), `created_at`이 있다. 사진 목록은 `GET /photos`의 `camera_id`와 `scenario_id`를 함께 지정한다. `GET /roads/status`에 같은 `scenario_id`와 `vehicle_profile_id`를 보내면 서버가 그 시나리오의 최근 관측을 도로별로 반환한다.

| 연결할 기능 | 최소 입력·응답과 동작 |
| --- | --- |
| 시나리오 등록·목록 | 3D가 새 저장마다 겹치지 않는 ID와 자동 이름을 만들고 서버에 등록한다. 덮어쓰기는 없다. 파일 불러오기는 기존 ID를 유지하고 서버에 없으면 등록한다. 서버는 ID 형식·중복을 검사한다. |
| 가상 CCTV 등록·조회 | simulation 시나리오에만 속한다. 3D가 설치 시 ID·위경도를 만들며 이동하면 새 CCTV로 취급한다. 목록은 위치·방향·연결 도로·화면 이름을 전달한다. 표시 이름 `가상 CCTV n`과 ID를 구분한다. |
| 사진 등록·분석 | 기존 사진·분석 API를 재사용하되 `camera_id`가 해당 시나리오에 등록된 가상 CCTV ID도 받도록 확장한다. 시나리오·장면 버전·카메라·분석 도로·배치 및 카메라 조건·독립 정답 근거를 연결한다. 분석 도로가 연결되지 않은 사진을 임의 도로에 게시하지 않는다. |
| 시나리오별 조회 | 선택 시나리오의 사진·가상 CCTV·선택 차량의 도로 상태를 돌려준다. 다른 시나리오나 real 결과를 섞지 않는다. 관제 판단은 §6의 신고 API에 저장하고 해당 데이터셋·시나리오의 같은 신고 링크에서 복원한다. |
| 시나리오 삭제 | 3D 확인창 후 해당 simulation 시나리오의 가상 CCTV·사진·파일·분석 결과를 실제 삭제한다. simulation 도로 상태는 남은 최신 분석으로 복구하고 바뀐 도로 목록을 응답해 GIS가 갱신한다. 삭제 기록을 남기며 실패·일부 삭제를 완료로 표시하지 않는다. real은 이 삭제 대상이 아니다. |

사진은 차례로 등록·분석 요청한다. 기존 데이터셋당 분석 대기 한도 4개와 §1의 재전송 규약을 재사용한다. 같은 요청의 재시도는 같은 `Idempotency-Key`를 쓰고, 대기 한도 거절 뒤 기다렸다 재전송한다. 진행·실패 사진을 구분하고 일부 실패를 시나리오 전체 성공으로 표시하지 않는다.

도착지에 따른 촬영 요청의 별도 계약은 §2.2에서 구분한다. 촬영 회차의 `camera_ids`는 아직 GIS 대장의 CCTV만 받으며 가상 CCTV 방향 촬영은 후속이다.

**2026-11-05 서버 구현(DECISIONS §411).** 모두 simulation 데이터셋 전용이며(real은 403 `forbidden`), 공통 인증·오류·`Idempotency-Key` 규약(§1)을 따른다. 11/2~11/3 연결 초안이 따로 남지 않아 CONNECT §6 원칙대로 아래 값을 서버 쪽 기본으로 정했다. 3D·GIS가 PR에서 필드를 바꾸자고 제안할 수 있다.

| 요청 | 입력·결과 |
| --- | --- |
| `POST /scenarios/{scenario_id}/virtual-cameras` (operator) | JSON `{camera_id, display_number, longitude, latitude, heading_deg, road_segment_id}`. `camera_id`는 3D가 설치 때 만든 `virtual-cctv-<설치 세션>-<번호>`(세션 1~128자 `[A-Za-z0-9_.-]`, 번호 1~999999)만 받고 GIS `CCTV-…` ID는 422다. `display_number`는 화면 번호(1~999999), `heading_deg`는 0 이상 360 미만, `road_segment_id`는 도로 대장의 ID 또는 null(도로를 정하지 못한 카메라). 새 등록은 201, 같은 ID·같은 값의 재등록(파일 불러오기 뒤)은 200으로 기존 항목, 같은 ID·다른 위치/방향/도로는 409 `version_conflict`(옮긴 CCTV는 새 ID), 같은 표시 번호는 409, 없는 시나리오는 404, 없는 도로는 422. 같은 카메라 ID는 시나리오마다 따로 등록한다(장면 재저장). 시나리오당 상한은 저장 문서와 같은 1,000개다. |
| `GET /scenarios/{scenario_id}/virtual-cameras` (viewer) | `{items: [...], next_cursor: null}`. 항목은 `camera_id`, `scenario_id`, `display_name`(`가상 CCTV n`), `display_number`, `longitude`, `latitude`, `heading_deg`, `road_segment_id`, `created_at`(UTC). 작성 주체·내부 키는 넣지 않는다. 표시 번호 순서다. |
| `POST /photos` · `PUT /photos/{id}`의 `metadata.camera_id` | §3.2에 더해, `source_kind=simulation`이고 `metadata.scenario_id`의 시나리오에 등록된 가상 CCTV ID를 받는다. 등록되지 않은 가상 ID나 real·현장 사진에 쓴 가상 ID는 422 `invalid_input`(`metadata.camera_id`). GIS 대장 검사는 그대로다. |
| `GET /photos?scenario_id=…` | 그 시나리오 사진만 돌려준다(`camera_id`와 함께 쓸 수 있음). real 데이터셋에서 `scenario_id`를 보내면 422. |
| `GET /roads/status?vehicle_profile_id=…&scenario_id=…` | §4.1 항목 형식 그대로, 도로마다 **그 시나리오 사진의 가장 최근 관측**(게시된 성공, §3.3의 변화 뒤 측정 실패로 관측을 비운 결과 `publication_reason_code=observation_cleared`, 또는 비웠는지 기록되지 않은 2026-11-05 이전 형식 실패 `analysis_failed`) 하나로 `observation_state`·색·폭·`analysis_result_id`를 채운다. 그 관측이 게시 성공이면 `current`, 실패면 공통 조회와 같이 `missing`·`review_required`다(과거 성공을 되살리지 않음, DECISIONS §412). 도로 상태를 바꾸지 않은 실패(`observation_kept`)는 관측으로 세지 않는다. 그 시나리오에 결과가 없는 도로도 `missing`이며 다른 시나리오·real 결과를 섞지 않는다. `version`은 공통 현재본의 번호(시나리오별 번호가 아님). real 데이터셋에서는 422(`query.scenario_id`). 없는 시나리오 ID는 전부 `missing`이다(404가 아님). `manual_judgment`(§6)는 도로에 적용 중인 판단이 **그 시나리오 결과를 보고 내린 것**(`based_on_analysis_result_id`가 같음)일 때만 붙고, 아니면 null이다. |
| `DELETE /scenarios/{scenario_id}` (operator, `Idempotency-Key` 필수) | 한 트랜잭션에서 그 시나리오의 가상 CCTV·사진(이력 포함)·분석 작업·결과·시나리오 행을 지우고, 지운 결과를 현재본으로 쓰던 simulation 도로 상태와, 지운 시나리오의 측정 실패가 관측을 비워 `missing`인 도로 상태를 **남은 결과 중 가장 최근 관측**(다른 시나리오 포함)으로 되돌린다(`version+1`). 그 관측이 게시 성공이면 그 결과, 관측을 비운 측정 실패(`observation_cleared`)나 이전 형식 실패(`analysis_failed`)이거나 남은 관측이 없으면 `missing`이다(시나리오별 조회와 같은 기준, DECISIONS §412). 남은 최근 관측도 실패라 `missing`이 그대로인 도로는 바꾸지 않고 `changed_roads`에도 넣지 않는다. 같은 도로에 결과를 둔 시나리오끼리의 동시 삭제는 그 도로의 상태 행 잠금으로 줄을 서서 둘 다 200이며, 먼저 끝난 삭제가 되살린 결과를 뒤의 삭제가 다시 되돌린다(DECISIONS §416). 응답 200 `{scenario_id, name, deleted_at, deleted: {virtual_cameras, photos, analysis_jobs, analysis_results, objects}, changed_roads: [§4.1 항목…]}`. 사진(교체 전 파일 포함, `photo_revision`의 객체)·manifest·미리보기 파일은 중복 없이 한 번씩 장부를 `discarded`(사유 `scenario_deleted`)로 표시한 뒤 지우며 그 개수가 `deleted.objects`다. 파일 삭제 실패는 장부 `cleanup_failed`와 감사 사건 `scenario_deletion`에 남고 `tools/storage_reconcile.py`가 다시 본다. DB 삭제와 기록(`scenario_deletion` 표)은 같은 트랜잭션이라 일부 삭제가 완료로 남지 않는다. 거절: 그 시나리오 사진의 분석이 queued/running이면 409 `job_not_ready`, 촬영 회차가 만료 전 pending/running이면 409 `job_not_ready`(먼저 취소, 조회가 `expired`로 보이는 회차는 막지 않음), 서버 경로 조회 이력(route_segment)이 결과를 참조하면 409 `policy_unresolved`(발표 범위에서는 서버 경로 API를 쓰지 않음). 없는 시나리오·이미 지운 시나리오는 404. 같은 키 재전송은 같은 200 본문이다. 삭제와 그 시나리오의 사진 등록(`POST /photos`)·분석 접수(`POST /analysis-jobs`)·촬영 회차 접수(`POST /capture-requests`, §2.2)는 같은 시나리오 잠금으로 줄을 선다. 삭제가 먼저 끝나면 뒤의 등록·접수는 404 `not_found`(지운 시나리오), 등록·접수가 먼저면 삭제가 그 사진까지 지우거나 접수된 작업·회차를 보고 409 `job_not_ready`를 돌려준다(DECISIONS §412·§416). 촬영 회차 이력(capture_request)은 지우지 않는다. 되돌린 도로와 관제자 판단 등록·취소(§6)는 `version`만 올리므로 도로 `version`이 가리키는 결과의 `road_status_version`보다 클 수 있다. 서버 경로 계산은 이를 현재본으로 읽는다. "현재" 여부는 `analysis_result_id`가 같고 도로 `version`이 그 결과의 `road_status_version` 이상인지로 판단한다(3D `analysis-api.js`). 되돌린 도로에 적용 중이던 관제자 판단(§6)은 새 분석 게시와 같이 `needs_review`(`new_observation`)로 바뀌고 도로에서 떨어진다. 판단 이력은 지우지 않는다. |

#430에서 simulation 신고의 관제 판단 이력(`incident_judgment`)이 해당 시나리오에 하나라도 있으면 삭제를 `409 policy_unresolved`로 거절해 근거 사진을 보존한다(`incident_judgments`). 가장 최근 판단이 철회됐거나 다른 판단으로 대체된 경우도 포함한다. 판단 없는 신고 정의는 삭제를 막지 않으며, 다른 거절 조건이 없으면 장면을 지워도 기존 신고 GET은 가능하다. 삭제된 시나리오의 새 신고·판단 등록은 404다. 도로 단위 기한제 이력(`manual_judgment`)은 §6.1~6.2의 별도 계약을 따른다.

미정 값은 CONNECT §6에 따라 가정을 적고 기존 공통 규약을 적용한다. DB 변경은 마이그레이션 `d2e3f4a5b6c7`(`virtual_camera`·`scenario_deletion` 표, API 계정의 시나리오 연쇄 삭제 권한은 simulation 표에만)이며 API 재시작 전에 적용한다.

발표·KPI의 경로는 GIS 안전 경로(초록 1·노랑 2·회색 5, 빨강 제외)로 계산한다. §4.3~4.4의 서버 경로 API는 유지하되 이번 시연·KPI에는 쓰지 않는다. 아래 §9의 보관기간 만료 파기·결과 보존은 별도 운영 정책이며, 이 절의 사용자 확인에 따른 시나리오 전체 삭제와 구분한다.

<a id="destination-capture-contract"></a>

### 2.2 도착지 촬영 대상 요청 — 서버 배포, 전체 연결 검수 별도

2026-10-29 사용자 요청에 따른 진욱·지혜의 연결 계약이다. 같은 날 사용자 요청으로 공통 API에 구현했다(DECISIONS §383). 2026-10-30 PR #384로 dev에 반영했고, 같은 날 자동 배포 복구로 dev `2dd8a514`와 DB head `bf8dfba43a6e`를 EC2에 반영했다(MASTER §12-8). 짧은 전달 문서는 [촬영 대상 API 연결안](촬영대상_API_연결안.md)을 따른다. 구현은 서버 접점이며 GIS·3D 연결과 통합 실행 성공을 뜻하지 않는다.

§2.1은 저장한 시나리오의 서버 관리·조회이고, 이 절은 선택한 3D 장면을 새로 촬영해 GIS에 전달하는 회차의 요청·진행·결과다. 기존 `tools/serve.py`의 `/api/scene3d/capture-requests`는 같은 PC용 메모리 큐이며 이 공통 API가 아니다. 현재 EC2는 해당 로컬 경로를 제공하지 않는다. 첫 연결 범위는 **simulation의 단일 활성 시연과 지정한 3D 탭 하나**다. real 사진 유입·상시 영상 수신·여러 시연의 병렬 운영을 추가하지 않는다.

**역할과 한 회차의 흐름**

1. 지혜의 GIS가 선택 도착지에서 수평거리 150m 이내인 CCTV를 기존 GIS 위치로 골라 `camera_ids`를 보낸다. 빈 목록이면 촬영하지 않고 대상 없음을 표시한다. 임의의 최근접 CCTV로 대체하지 않는다. 2026-11-05부터(이슈 #416, DECISIONS §418) GIS가 안전 경로를 먼저 계산했다면 그 경로가 150m 안에서 지나는 도로를 선택 필드 `road_segment_ids`로 함께 보낼 수 있다. 3D는 대상 CCTV 중 요청 도로에 대응하는 방향을 촬영한다.
2. 진욱의 지정 3D 탭은 시나리오 일치를 확인하고 기존 카메라→방향→도로 대응으로 각 CCTV의 촬영 방향을 확장한다. GIS에 새 방향 목록 API를 요구하지 않는다. 한 방향에 분석 도로를 정할 수 없으면 임의 도로로 게시하지 않는다. 회차에 `road_segment_ids`가 있으면 그 도로에 대응하는 방향만 확장한다. 요청 도로를 찍는 방향이 없는 CCTV는 방향·도로가 null인 실패 항목 하나(`reason_code: "no_requested_road"`)로 보고한다.
3. 3D는 현재 배치의 PNG를 새로 촬영하고 기존 `POST /photos`로 등록한 뒤 사진 번호를 먼저 보고한다. GIS는 분석 완료를 기다리지 않고 새 사진과 실제 촬영 시각을 표시한다.
4. 아래 재사용 조건을 만족하지 않으면 기존 `POST /analysis-jobs`·`GET /analysis-jobs/{job_id}`로 분석하고 결과 번호·실패를 보고한다. GIS가 같은 회차·사진 계보의 결과만 색·GIS 경로에 적용한다.
5. GIS는 15초 주기로 다음 회차를 요청하되 이전 촬영·분석 회차가 진행 중이면 건너뛴다. 이미 분석한 도로도 후속 회차에서 새로 촬영할 수 있으며, 새 사진의 변화 여부에 따라 재사용하거나 분석한다. 기존 `/roads/status`의 15초 조회만 반복하는 동작은 새 촬영이 아니다.

공용 GIS는 매 회차 `road_segment_ids`에 도착지 150m 안의 안내 경로 도로를 먼저 담고 이번 출동의 차단 도로를 뒤에 담는다. 3D는 이 순서로 해당하는 방향을 처리한다. 경로가 없어져도 차단 도로는 재확인하고 대상 도로가 하나도 없으면 대기한다. [이슈 #448](https://github.com/woongtopia/fire-lane/issues/448)

**공통 헤더·권한**

모든 호출은 §1의 HTTPS·인증 모드·`X-Dataset-Id: simulation`을 사용한다. POST·PUT은 `Content-Type: application/json`과 `Idempotency-Key`가 필수다. 같은 요청 재전송은 같은 키·본문을 유지하며 새 회차·새 상태 변경은 새 키를 쓴다. 응답의 `X-Request-Id`는 회차 번호와 구분한다. 요청자·수령 주체는 인증 결과에서 서버가 기록하며 본문의 이름을 신뢰하지 않는다.

| 메서드·경로 | 최소 동작·응답 | 권한 |
| --- | --- | --- |
| `POST /api/v1/capture-requests` | GIS의 한 회차 생성, `201 {capture_request_id, context_id, status, version, status_path}`. 같은 재전송은 §1의 기존 결과 재사용. 미종료 회차가 있으면 409 `version_conflict`, `scenario_id`가 이미 지운 시나리오(§2.1 삭제 기록)면 404 `not_found`로 접수하지 않는다(DECISIONS §416) | operator |
| `GET /api/v1/capture-requests?executor_tab_id=…&status=pending` | 단일 활성 simulation 시연에서 지정 3D 탭의 대기 목록 `{items, next_cursor}`. 각 items는 전체 회차 자원이며 §1의 limit/cursor 적용. GET으로 작업을 확보하지 않음 | viewer, 서버의 조회 범위 검사 |
| `GET /api/v1/capture-requests/{capture_request_id}` | GIS의 진행·사진·결과 조회, `200`과 회차 자원 | viewer, 서버의 조회 범위 검사 |
| `PUT /api/v1/capture-requests/{capture_request_id}` | 지정 3D의 원자적 확보·진행·결과 보고 또는 요청 GIS의 취소. `200`과 변경한 회차 자원 | operator, 변경 주체 검사 |
| `POST /api/v1/capture-requests/{capture_request_id}/display` | GIS가 그 회차의 결과·경로를 화면에 표시했는지와 걸린 시간을 보고(§7.2). 회차 자원은 바꾸지 않음. `200 {capture_request_id, outcome, recorded}` | operator |

실행 탭 ID는 잘못된 탭의 수령을 줄이는 값이며 인증·권한을 대신하지 않는다. 서버는 요청자와 지정 실행 탭의 수령 주체를 구분해 조회·변경 범위를 확인한다. viewer의 목록 조회도 단일 활성 simulation 시연·지정 탭 범위로 제한하며 다른 탭·시연의 대기 목록 전체를 노출하지 않는다. 3D는 자기 탭 ID·현재 선택 시나리오가 맞는 요청만 확보한다.

**POST 최소 본문**

| 필드 | 필수·의미 |
| --- | --- |
| `context_id` | 예. GIS가 시나리오·도착지·차량·모드·분석 설정·실행 탭을 선택/변경할 때 만드는 UUID. 같은 조건의 반복 회차는 유지 |
| `executor_tab_id` | 예. 요청을 받을 3D 탭의 식별자. 탭을 새로 열면 새 값 |
| `scenario_id` | 예. 지정 3D가 불러온 시나리오와 대조할 ID. 이 요청이 시나리오 서버 등록을 대신하지 않음 |
| `destination` | 예. `{lon, lat}` 경도·위도 숫자. GIS가 선택한 도착지이며 실측 출입구를 보장하지 않음 |
| `radius_m` | 예. 이번 사용자 지정값 `150`. 분석·통행 판정 숫자가 아니라 촬영 대상 선택 반경 |
| `camera_ids` | 예. 위 반경에서 GIS가 고른 중복 없는 기존 CCTV ID 목록. 화면 번호로 ID를 만들지 않음 |
| `road_segment_ids` | 아니오(DECISIONS §418). 이번 회차에 찍을 도로 대장 ID(중복 없이 1~200개). 안내 경로가 도착지 150m 안에서 지나는 도로를 먼저, 이번 출동의 차단 도로를 다음에 넣는다. 빼거나 null이면 요청 CCTV의 모든 방향을 찍는다. 회차를 만든 뒤에는 바꾸지 않으며, 경로가 바뀌면 다음 회차에 새 목록을 보낸다 |
| `vehicle_profile_id` | 예. `/catalog`에서 확인한 선택 차량 ID |
| `config_id` | 예. `/catalog`에서 확인한 `cfg-segformer-b2-corridor-v1`. 2026-11-10 #436에 따라 DaCUP 설정은 새 촬영 회차·분석 접수에서 422 `invalid_input`으로 거절한다. 기존 요청의 동일 재전송과 저장된 결과 조회는 유지한다 |

```json
{
  "context_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "executor_tab_id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "scenario_id": "scn-example-001",
  "destination": {"lon": 126.926858, "lat": 35.147772},
  "radius_m": 150,
  "camera_ids": ["CCTV-00000000000000000000000000000000"],
  "vehicle_profile_id": "vehicle-midsize-pumper-team-v1",
  "config_id": "cfg-segformer-b2-corridor-v1"
}
```

예시 UUID·카메라·시나리오 번호는 형식 설명용이며 실제 등록·촬영 성공을 뜻하지 않는다. GIS가 보낸 ID와 3D의 기존 대응표가 맞는지는 수령 때 확인한다. 서버·3D가 지원하지 않는 지역, 없는 카메라·방향·도로 대응은 사유를 반환한다. 현재 사용자 설치 가상 CCTV의 공통 사진 등록은 §3.2에서 막히므로 §2.1의 확장 전에는 그 대상으로 성공을 꾸미지 않는다.

**회차 자원·PUT과 원자적 확보**

POST의 201 최소 응답은 아래와 같다. `status_path`는 서버가 만든 같은 API의 회차 GET 상대 경로다. 접수 성공은 촬영·분석 완료가 아니다.

```json
{
  "capture_request_id": "capture-request-example-001",
  "context_id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "status": "pending",
  "version": 1,
  "status_path": "/api/v1/capture-requests/capture-request-example-001"
}
```

GET·PUT의 전체 회차 자원은 위 최소 응답 필드에 POST 입력 전체(보내지 않은 `road_segment_ids`는 null), `created_at`, `updated_at`, `items`를 포함한다. 목록의 각 items도 이 전체 자원이다. 대기·처리 만료 시각은 아래 시간 제한 합의 뒤 서버가 기록한다. 상태는 `pending → running → completed|partial|failed`이고 취소는 `cancelled`, 수령/처리 시간 초과는 `expired`로 구분한다. 사진을 등록했어도 분석이 남으면 `running`이다. version은 양의 정수다.

| PUT 용도 | 최소 본문·규칙 |
| --- | --- |
| 3D 확보 | `{expected_version, executor_tab_id, status:"running", items:[…]}`. 3D가 확장한 전체 방향을 `analysis_status:"pending"` 항목으로 함께 고정. 서버가 현재 pending·버전·지정 탭을 한 번에 검사하고 한 수령 주체만 기록 |
| 사진·분석 진행 보고 | `{expected_version, executor_tab_id, status:"running", items:[…]}`. 고정한 대상의 사진·분석 상태를 갱신. 3D는 새 사진 번호를 먼저 보고한 뒤 분석 결과를 후속 PUT |
| 3D 회차 종료 | `{expected_version, executor_tab_id, status:"completed"|"partial"|"failed", items:[…]}`. 전체 고정 대상을 포함해 결과·사유를 보고 |
| GIS 취소 | `{expected_version, status:"cancelled"}`. 요청자만 허용. 이후 대상 추가·진행/성공 보고와 되살리기를 거부 |

서버는 현재 버전과 `expected_version`, 허용 상태 전이·주체를 한 번에 검사하고 성공할 때만 version을 올린다. 이미 수령됐거나 버전/주체가 다르면 `409 version_conflict` 또는 `403 forbidden`이며 재조회한다. 같은 완료·진행의 응답 유실은 기존 Idempotency-Key로 다시 보내 새 사진·새 작업을 만들지 않는다.

각 요청 카메라의 기존 방향 목록(`road_segment_ids`가 있으면 그 도로를 찍는 방향 전부)을 수령 시 고정하고 누락 없이 보고한다. 한 방향을 두 번 찍어 다른 방향을 대신하지 않는다. 매핑 자체가 없는 카메라는 방향·도로를 null로 둔 실패 항목 하나와 구체적인 사유를 남긴다. 실제 지원 방향을 일부만 보고하거나 실패 항목을 빼고 전체 `completed`로 끝내지 않는다. 회차 결과를 셀 때만 `analysis_status: "failed"`·`reason_code: "no_requested_road"`·`direction_id: null` 세 조건을 모두 만족하는 항목을 건너뜀으로 제외한다(2026-11-18, #477, DECISIONS §446). 제외한 뒤 성공/유효 재사용이 한 건 이상이고 나머지 대상도 모두 성공/유효 재사용이면 completed, 일부만 성공하면 partial, 성공이 없으면 failed다. 건너뜀만 있는 회차도 failed이며, 방향 매핑 불가·촬영·등록·분석 실패는 제외하지 않는다. 건너뛴 항목도 items에 그대로 보존하고 화면에는 실패와 별도로 센다.

**대상별 items·사진 우선 표시**

| 필드 | 의미·null 조건 |
| --- | --- |
| `camera_id`, `direction_id`, `road_segment_id` | 한 촬영 대상의 대응. direction/road는 매핑 불가 또는 요청 도로를 찍는 방향이 없어 건너뛴 항목에서 null이며 임의 값으로 채우지 않음 |
| `client_run_id` | 대상별 새 UUID. 같은 회차라도 다른 방향은 서로 다른 값이며 해당 대상의 재시도·분석 요청에서는 유지 |
| `analysis_status` | `pending`, `succeeded`, `reused`, `failed`. 촬영 전·등록 후 분석 대기 모두 pending이며, 촬영/등록 실패도 failed와 사유로 구분. 요청 도로가 없어 건너뛴 항목도 failed + no_requested_road 형식은 보존하되 위 회차 결과 집계에서 제외 |
| `photo_id`, `captured_at`, `scene_version` | 이번 새 사진·실제 촬영 시각·촬영 당시 배치 버전. photo_id가 null이면 이번 사진 미등록이며, 값이 있으면 분석 대기 중에도 사진 표시 가능. 촬영/등록 전 또는 실패해 없는 값은 null |
| `analysis_photo_id` | 성공 분석이 실제로 읽은 사진 ID. 새 분석 성공은 이번 photo_id, 재사용은 원래 분석 사진 ID. 성공/재사용 전에는 null |
| `job_id`, `analysis_result_id` | 새 분석 또는 재사용 원본 작업·결과 번호. 접수 전/미산출 값은 null이며 실패한 작업의 job_id는 보존 |
| `reason_code`, `reason_message` | 미지원·카메라/방향/도로 매핑 없음·촬영·등록·분석 실패 등 사유. 성공 사유가 없으면 null. 경로·토큰·예외 원문은 제외 |
| `capture_ms` | 선택, null 가능. 촬영 시작부터 프레임 생성 또는 실패 확인까지의 3D 경과 ms |
| `registration_ms` | 선택, null 가능. 사진 등록 시작부터 사진 ID 선보고의 응답 확인까지의 3D 경과 ms. 재시도·대기를 포함 |
| `analysis_ms` | 선택, null 가능. 사진 선보고 뒤 분석 단계 시작부터 결과·도로 게시상태 확인까지의 3D 경과 ms. 대기열·조회·재시도를 포함하며 순수 추론 시간이 아님 |

2026-11-20 #462 D1의 사진별 시간 계약은 [`capture_timing.schema.json`](../src/contracts/capture_timing.schema.json)이다. 세 값은 같은 3D 브라우저의 단조 시계로 재고 전송할 때 정수 ms로 반올림한다(0~3,600,000). 아직 시작하지 않았거나 측정하지 못한 단계는 null이며 0으로 채우지 않는다. 진행 보고는 그 시점까지의 경과값, 종료 보고는 최종 확인값을 보낸다. 실패·재사용도 실제로 실행한 단계만 기록한다. 재사용의 분석 시간은 이번 결과 확인에 걸린 시간이며 원본 추론 시간을 복사하지 않는다. 단계가 겹칠 수 있으므로 합계를 회차 KPI로 쓰지 않는다.

기존 송신자·과거 회차는 시간 키를 생략해도 된다. 새 송신자는 세 키를 null 또는 측정값으로 보낸다. 서버는 기존 `capture_request.items` JSONB에 보존해 GET·PUT 응답으로 돌려준다. 시간 키의 생략과 명시 null은 같은 미측정 요청으로 비교하며, 기존 멱등 키의 재전송을 유지한다. 숫자 문자열·참거짓·음수·소수·상한 초과는 422다. 시간 수신을 지원하는 서버를 먼저 배포한 뒤 3D 송신자를 반영한다. 이 로컬 구현·검사는 dev 반영과 공용 서버 검증 완료를 뜻하지 않는다.

회차 종료·취소가 저장되면 서버는 대상별 `capture_photo_timing` 감사 사건을 남긴다. 회차 번호·대상·사진·결과/사유와 시간으로 연결하며, 미측정 시간 키는 로그에서 생략한다. 취소는 서버가 마지막으로 받은 진행값만 남기므로 단계 완료 시간으로 해석하지 않는다. 만료 후 늦은 보고는 기존처럼 거절하며, 종료 보고가 없는 회차의 사진별 시간은 GET의 마지막 보고와 미수집 상태로 구분한다. 동일 멱등 키 재전송은 로그를 중복 생성하지 않는다. 공식 10초 KPI는 기존 서버 `capture_round.elapsed_ms`이며 사진별 시간과 GIS `capture_display.display_ms`는 참고 지표다.

진행 응답의 항목 예시는 아래와 같다. 나머지 회차 필드는 위 자원 규약대로 함께 반환한다.

```json
{
  "camera_id": "CCTV-00000000000000000000000000000000",
  "direction_id": "direction-example-01",
  "road_segment_id": "road-example-001",
  "client_run_id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  "analysis_status": "pending",
  "photo_id": "photo-new-example-001",
  "captured_at": "2026-10-29T01:00:00.000Z",
  "scene_version": "scene-example-002",
  "analysis_photo_id": null,
  "job_id": null,
  "analysis_result_id": null,
  "reason_code": null,
  "reason_message": null
}
```

GIS는 이번 photo_id의 원본을 먼저 표시하고, 분석 대기·실패는 별도 상태로 보여 준다. analysis_status가 succeeded/reused인 뒤 같은 차량·설정·도로의 작업/결과인지 기존 API로 검증한다. `analysis_photo_id`가 다르면 기존 분석을 재사용했다는 사실과 원본 사진·분석의 촬영 시각을 확인할 수 있게 표시한다. 새 사진을 과거 분석이 직접 읽은 것처럼 설명하지 않는다.

사진별 시간 세 항목만 바뀌었으면 GIS는 같은 사진·분석 결과의 검증 상태를 유지하고 시간값만 갱신한다. 사진·분석 ID·상태·사유가 바뀌면 기존 규칙대로 검증하며, 서버 재조회에서 근거 불일치나 오류가 확인되면 이전 검증을 유지하지 않는다.

**성공한 분석만 재사용**

이번에도 새 촬영마다 `/photos`로 사진·촬영 조건을 등록한다. 파일 중복 저장 최적화나 사진 등록 API 변경은 이 초안의 범위가 아니다. 현재 초안의 동일 이미지 기준은 **원본 PNG 파일 해시의 완전 일치**다. 픽셀·ROI의 유사 비교 정책은 별도 확인 대상이며 적용하지 않는다. 결과를 재사용하려면 이 해시, 카메라·방향·도로, 차량·설정과 관련 모델·도로 기준 자료 버전이 모두 같고 기존 작업이 성공했음을 확인한다. 해시·계보를 확인하지 못했거나 기존 결과가 실패/미산출이면 새 분석한다.

재사용은 원본 성공 작업의 `analysis_photo_id`, `job_id`, `analysis_result_id`를 참조하는 회차 보고이며 기존 분석 결과·사진 계보를 고쳐 이번 사진으로 바꾸지 않는다. `reused`라고 해도 현재 차량·도로에 적용할 수 있는지 확인해야 한다. 이를 새 추론 성공·새 분석 처리시간·KPI 실행으로 세지 않는다. 새 분석은 대상마다 다른 client_run_id로 접수하고 데이터셋당 대기 한도 4개·기존 재전송 규약을 유지한다.

**회차 중복·교체·늦은 결과**

- 단일 활성 simulation 시연에서 미종료 회차는 하나만 허용한다. 이전 회차가 진행 중이면 다음 15초 틱은 새 POST를 보내지 않으며, 서버도 중복 활성 요청을 상태 충돌로 거절한다. 새 탭/새로고침을 이유로 같은 회차를 중복 확보하지 않는다.
- 시나리오·도착지·차량·모드·분석 설정·실행 탭이 바뀌면 GIS는 기존 회차를 취소하고 새 context_id를 만든다. real 모드로 바꾸면 새 simulation 촬영 요청을 보내지 않는다. 3D는 다음 대상 촬영·등록·분석 접수 전에 취소/만료를 확인한다. 취소와 진행이 경합하면 버전 재조회 후 종료 여부를 확인한다.
- 취소는 이미 등록한 사진을 삭제하거나 이미 접수한 AI 작업을 중단시키는 API가 아니다. 서버 작업은 완료될 수 있다. 취소/만료 뒤 늦은 보고는 회차 성공으로 반영하지 않고, GIS도 이전 context·요청의 사진/색/경로를 새 선택에 적용하지 않는다.
- `/roads/status?scenario_id=…`의 시나리오별 조회는 §2.1대로 지원하지만 `context_id`별 촬영 회차의 계보 확인을 대신하지 않는다. 이 응답 전체를 새 회차의 상태로 간주하지 않고, 현재 요청의 검증된 analysis_result_id와 일치하는 결과만 적용한다. 누락·실패를 다른 회차 성공으로 채우지 않는다.
- 같은 회차의 여러 CCTV·방향이 동일 도로를 가리키면 결과의 도착 순서로 최종 색을 고르지 않는다. 현재 서버는 도로·차량마다 마지막으로 접수한 분석 하나만 게시하고, 먼저 접수한 같은 도로의 결과는 `history_only`(`superseded_input`)로 남긴다. 2026-11-05 결정(DECISIONS §418)에 따라 같은 회차의 중복 도로는 **더 나쁜 결과**를 쓴다. 하나라도 빨강이면 나머지를 기다리지 않고 빨강이다. 빨강이 없고 하나라도 분석 실패·대기·근거 불일치면 미확인이다. 모두 초록·노랑이면 차감 후 폭이 가장 좁은 결과의 색을 쓴다. 모든 근거 사진은 함께 표시한다. 다른 회차의 새 사진은 지금처럼 새 회차 결과로 바꾼다. GIS의 이 합성은 [#430](https://github.com/woongtopia/fire-lane/pull/430)으로 구현됐으며, 실제 촬영 요청을 안전 경로 방향으로 좁히는 #416과 구분한다.
- 새 배치의 현재 scene_version·사진 시각을 각 항목에 남기며, 사진부터 표시했더라도 이전 분석의 색을 이번 촬영 성공으로 먼저 표시하지 않는다. 반복 요청·대상별 누락·실패·재사용을 구분한다.

**서버가 검사하는 것(2026-10-29 구현)**

| 경우 | 응답 |
| --- | --- |
| `X-Dataset-Id`가 simulation이 아님 | 422 `invalid_input` |
| `radius_m`이 `src/contracts/cctv.py`의 `DESTINATION_CAPTURE_RADIUS_M`(150)과 다름, `camera_ids` 비었거나 중복·CCTV 대장에 없음, 등록 팀 차량·분석 설정이 아님, `context_id`가 UUID가 아님 | 422 `invalid_input`. 서버는 반경을 다시 계산하지 않고 GIS가 고른 목록을 받는다 |
| `road_segment_ids`가 빈 목록이거나 중복·도로 대장에 없는 ID를 가짐(§418) | 422 `invalid_input`, `fields.road_segment_ids`. 서버는 경로를 다시 계산하지 않고 GIS가 고른 도로를 받는다 |
| 도로 목록이 있는 회차에서 그 밖의 도로를 찍은 방향을 보고(§418) | 422 `invalid_input`, `fields.items`. 방향·도로 null의 실패 항목은 허용한다 |
| 같은 데이터셋에 미종료 회차(pending·running)가 있음 | 409 `version_conflict`, `fields.capture_request_id`·`status` |
| PUT의 `expected_version`이 현재와 다름 | 409 `version_conflict`, `fields.current_version` |
| 이미 끝났거나 취소·만료된 회차의 PUT, 수령 전 종료 보고 | 409 `version_conflict`, `fields.status` |
| 다른 탭의 수령·보고, 수령하지 않은 주체의 진행 보고, 요청하지 않은 주체의 취소 | 403 `forbidden` |
| 요청 CCTV를 빠뜨리거나 밖의 CCTV를 넣음, client_run_id가 UUID가 아님, 같은 방향·client_run_id 중복, 수령 때 고정한 방향·도로·client_run_id를 바꿈, 보고한 사진 번호를 바꿈 | 422 `invalid_input` |
| 사진이 이번 회차 뒤 같은 CCTV·도로로 등록한 simulation 사진이 아님, 작업이 그 사진의 것이 아님, 작업의 요청 차량이 회차 차량과 다름, 새 분석 성공의 작업 client_run_id가 회차 항목과 다름, 결과가 이 CCTV·도로·차량·분석 설정의 성공 결과가 아님 | 422 `invalid_input` |
| 분석이 남은(pending) 방향이 있는데 종료, 또는 위 세 조건의 건너뜀을 제외한 대상 결과와 종료 상태가 다름(completed·partial·failed). 성공+건너뜀을 partial로 보고하거나 건너뜀만 있는 회차를 completed로 보고하는 경우도 포함 | 422 `invalid_input` |

- 만료: 3D는 회차를 만든 뒤 120초 안에 수령해야 하고, 수령한 회차는 600초 안에 끝내야 한다(연결 기본값, CONNECT §6). 응답의 `expires_at`이 지금 단계의 기한이다. 만료는 조회 때 판정하고, 다음 회차를 만들 때 `expired`로 적는다.
- 재사용 판정(같은 PNG 해시 등)은 3D·가연 쪽 몫이다. 서버는 보고한 결과의 계보(같은 CCTV·도로·차량·분석 설정의 성공 결과인지)만 확인한다. 기존 DB 외래키가 분석 작업과 사진의 도로 대응을 유지하며, 서버도 결과의 도로를 현재 사진 연결과 작업에 보존한 `analysis_job.road_segment_id` 양쪽에 직접 대조한다. 과거 결과를 다른 도로의 결과로 보고하면 거절한다. `succeeded`는 작업의 `client_run_id`가 수령 때 고정한 항목과 같아야 하며, `reused`는 과거 작업을 가리키므로 실행 ID 일치를 요구하지 않는다. 잘못된 보고는 회차 상태·버전을 바꾸지 않는다.
- 수령 때부터 각 항목의 `client_run_id`를 UUID 형식으로 검사한다. 작업 조회는 요청 차량의 결과 하나를 돌려주므로, 재사용도 작업의 요청 차량과 회차 차량이 같아야 한다. 다른 차량을 요청한 작업에서 함께 생성된 결과만 골라 보고하면 거절한다. 같은 차량의 과거 작업을 다른 실행 UUID로 재사용하는 것은 허용한다.
- 회차 자원에는 요청자·수령 주체의 이름을 넣지 않는다. 목록은 `executor_tab_id`가 필수이며 오래된 회차부터 준다.

**남은 합의**

- executor_tab_id를 지정 3D 탭에서 GIS로 전달·대조하는 사용 방법과 재접속 동작은 아직 합의 전이다. 현재 탭 간 자동 전달이 있다고 가정하지 않는다. 합의 전에는 GIS·3D에 같은 고정값을 넣고 시험한다(CONNECT §6).
- 위 120초·600초와 재시도 간격은 다방향 촬영·분석을 실측한 뒤 조정한다. 로컬 큐의 30초를 EC2 기본값으로 자동 채택하지 않는다. hash/버전 근거를 주고받는 세부 방식은 가연과 정한다.
- 같은 도로를 여러 방향이 볼 때의 "더 나쁜 결과" 합성과 먼저 접수돼 `history_only`로 남은 같은 회차 결과의 근거 확인은 GIS에 구현됐다(PR #430). #448에서 촬영 요청에 현재 경로와 차단 도로 목록을 연결한다. 실제 환경에서 전체 촬영 흐름을 확인하는 절차는 별도다. 구현과 배포·통합 검증은 구분한다.

## 3. 사진과 분석

### 3.1 GET /catalog

200 응답에 `dataset_id`, `dataset_kind`(real 또는 simulation), `road_graph_version`, `road_data_url`(같은 서버의 허가된 GeoJSON 자원), `vehicle_profiles`, `analysis_configs`를 제공한다. 각 차량에는 id·name·input_width_m·width_basis·source_ref, 설정에는 id·algorithm_version·passage_deduction_m·yellow_upper_m을 포함한다. 입력용 노드/도로 ID는 같은 버전의 GeoJSON에서 선택한다. 현재 구현의 `road_data_url`은 `/api/v1/road-graph`(viewer)이며 DB에 넣은 구간·노드와 `road_graph_version`을 준다(DECISIONS §336). 미확인 차량 제원은 null이며 새 분석의 판정 성공에 사용할 수 없다. 현재 3D 저장 사진 분석의 기준 폭은 등록된 `road_segment.reference_width_m`에서 읽고 ROI는 서버의 기존 AI가 자동으로 정한다.

2026-10-08 신규 설정은 passage_deduction_m=0.3과 yellow_upper_m=0.3을 각각 제공한다. 두 값은 차량 사이드미러를 고려한 단회 차감과 GIS 노랑 상한이라는 별도 항목이다. 제원의 미러 포함 범위와 함께 확인해 사이드미러를 중복 반영하지 않는다. 변경은 새 config_id로 발행하며 기존 설정·결과·경로 근거를 소급 변경하지 않는다. 아래 cfg-001은 이 신규 기준을 설명하는 예시 ID다.

### 3.2 POST /photos — 사진 등록 (현장 사진과 3D 가상 장면 사진)

2026-10-25 통합(DECISIONS §346). 현장 사진·저장 영상 프레임은 `X-Dataset-Id: real`에, 3D 가상 장면 사진은 `X-Dataset-Id: simulation`에 등록한다. 요청은 `multipart/form-data`이며 `file`(JPEG·PNG·WebP, 3D는 PNG만)과 `metadata`(JSON 문자열)가 필수고, 3D 사진은 `experiment_manifest`(JSON 파일)를 함께 보낸다. 현장 사진에 manifest를 보내면 422다.

| metadata 필드 | 타입 | 필수 | 설명 |
| --- | --- | --- | --- |
| road_segment_id | string | 예 | 같은 데이터셋의 road_segment ID(기존 seg_uid) |
| camera_id | string 또는 null | 3D는 예 | 공공 `web/data/cctv.geojson`과 팀 추가 `web/real-cctv-sites.geojson`의 cctv_site_id를 real·simulation 모두에서 받는다(2026-11-23, DECISIONS §459). 3D 사진은 필수, 현장 사진은 생략 가능. 사진 source_kind와 데이터셋 일치는 그대로 검사한다. 가상 CCTV ID(`virtual-cctv-…`)는 §2.1대로 simulation 사진이고 그 `scenario_id`에 등록된 경우만 받는다(2026-11-05) |
| source_kind | string | 아니요 | field_photo(기본) / saved_video_frame / simulation. 데이터셋과 일치해야 한다 |
| label | string | 아니요 | 설명, 최대 2,000자. 생략하면 빈 문자열 |
| captured_at | UTC string 또는 null | 아니요 | 촬영 시각 |
| captured_date | YYYY-MM-DD 또는 null | 아니요 | 날짜만 알 때. captured_at과 날짜가 같아야 한다 |
| masking_status | string | 예 | masked / not_required. 3D 사진은 not_required |
| privacy_review_ref | string | 예 | 사전 마스킹·비식별 검토의 확인 근거 |
| source_photo_ref | string 또는 null | 아니요 | 기존 배포 사진 수정의 원본 참조(현장 사진만). 최초 등록 뒤 불변 |
| scenario_id | string | 3D는 예 | 3D 시나리오 ID. 현장 사진에는 넣지 않는다 |
| scene_version | string | 3D는 예 | 3D 장면 버전. 현장 사진에는 넣지 않는다 |

experiment_manifest는 장면 버전·도로/장애물 배치·카메라 조건·기대 결과의 근거를 담는다. 서버는 JSON 객체 여부만 검사해 별도 객체로 저장하고, 분석(§3.3)은 manifest의 기대값을 읽지 않는다. 기대값은 평가 때 결과와 대조하는 자료다.

3D 사진 metadata 예시:

```json
{
  "road_segment_id": "DM-192892-283592-W4QT",
  "camera_id": "CCTV-46d1bd3bd3915152b3c79e1ca8087a76",
  "source_kind": "simulation",
  "captured_at": "2026-10-27T00:10:00Z",
  "masking_status": "not_required",
  "privacy_review_ref": "simulation-reviewed-001",
  "scenario_id": "scene-blocked-01",
  "scene_version": "capture-20261027001000"
}
```

201 응답은 §3.2a의 사진 항목과 같다. `content_path`는 `/api/v1/photos/{photo_id}/content?version=1`이고 `has_experiment_manifest`는 3D 사진이면 true다. 마스킹 근거 확인 → 비공개 객체 저장·존재 확인 → PostgreSQL `photo`·`photo_revision` 등록 뒤에만 201을 반환하며, 재전송 키가 같은 요청은 기존 결과를 돌려준다. 도로 ID가 없으면 422, 데이터셋이 source_kind와 다르면 422, CCTV 대장에 없는 camera_id는 422다.

### 3.2a 사진 조회·수정과 버전

`GET /photos?camera_id=...&limit=50&cursor=...`는 현재 사진을 photo_id 순서의 `{items, next_cursor}`로 반환한다. 현재 시나리오 조회 조건은 없으며 §2.1에서 연결한다. camera_id를 생략하면 권한 있는 데이터셋 전체다. GIS 화면은 CCTV를 눌렀을 때 이 조회로 그 CCTV의 사진을 가져온다.

`GET /photos/{photo_id}`는 현재 사진 항목을, `GET /photos/{photo_id}/content?version=N`은 파일을 돌려준다. version이 현재와 다르면 409(version_conflict)다. 사진 항목은 photo_id·version·road_segment_id·camera_id·source_kind·label·captured_at·captured_date·received_at·updated_at·media_type·size_bytes·sha256·image_width·image_height·image_orientation·reference_width_m·masking_status·privacy_review_ref·storage_status·retention_until·source_photo_ref·scenario_id·scene_version·has_experiment_manifest·content_path를 담는다. 객체 키와 작성 주체는 내보내지 않는다.

`PUT /photos/{photo_id}`는 multipart metadata에 §3.2 필드와 필수 양의 정수 `expected_version`을 받고 파일은 선택이다. 현재 version과 다르면 409다. 파일을 바꾸면 새 객체 키로 저장하고 이전 파일·revision은 덮어쓰지 않으며, 설명·촬영일만 바꿔도 새 revision을 남긴다. source_kind와 3D 사진의 scenario_id·scene_version·manifest는 바꿀 수 없다. 파일 등록·교체 시점부터 5일 뒤를 retention_until에 기록하고 메타데이터만 수정하면 기한을 연장하지 않는다(PRD §6). 기간 만료의 자동 파기는 아직 구현 전이다.

분석 작업이 한 번이라도 접수된 사진은 `road_segment_id`를 바꿀 수 없다. 작업 상태와 관계없이 422 `invalid_input`과 `fields`의 `metadata.road_segment_id` 안내를 반환하며, 다른 도로에 연결하려면 새 사진으로 등록한다. 분석 접수 전에는 유효한 도로로 변경할 수 있고, 같은 도로의 설명·파일 수정은 기존 버전 규칙을 따른다. 사진 수정과 분석 접수가 겹쳐도 사진 행의 잠금으로 순서를 정해, 먼저 완료한 도로 수정은 뒤의 분석 입력에 반영하고 먼저 접수한 분석이 있으면 도로 수정을 거절한다.

### 3.3 POST /analysis-jobs

| 필드 | 타입 | 필수 | 설명 |
| --- | --- | --- | --- |
| client_run_id | string | 예 | GIS가 최초 전송 전에 생성한 실행 ID. 재시도/재전송에 유지 |
| photo_id | string | 예 | available 사진 |
| config_id | string | 예 | `/catalog`에 있는 `cfg-segformer-b2-corridor-v1`(SegFormer). DaCUP 설정의 새 접수는 422 `invalid_input`으로 거절한다(#436). 기존 작업의 동일 재전송·조회는 유지한다 |
| vehicle_profile_id | string | 예 | 현재 `vehicle-midsize-pumper-team-v1`(2.5m) 또는 `vehicle-narrow-pumper-team-v1`(1.9m, DECISIONS §372). DB 폭이 등록 폭과 다르면 409 policy_unresolved |

현장 사진(field_photo)·저장 영상 프레임(saved_video_frame)은 real, 가상 사진(simulation)은 simulation 데이터셋에서 접수한다. real은 선택 필드 `incident_id`(신고 UUID)와 `direction_id`(영문·숫자·`_.:-` 1~128자)를 함께 지정해 출동에 연결한다. 신고의 차량과 요청의 `vehicle_profile_id`가 일치해야 한다. 같은 CCTV의 북쪽 방향 사진 두 장에는 각각의 `photo_id`와 `client_run_id`, 같은 `incident_id`와 `direction_id`(예: `north`)를 보낸다. 두 필드를 생략하면 독립 분석으로 접수한다. simulation은 완료된 촬영 회차에서 방향을 연결한다. `measurement_input`·ROI·기준 폭·실험 정답을 보내면 422다. 서버는 등록된 사진의 `road_segment.reference_width_m`을 기준 폭으로 사용하고 기존 AI 실행에서 ROI를 자동으로 정한다. 사진과 별도 저장한 `experiment_manifest`는 분석 입력으로 전달하지 않는다.

```json
{
  "client_run_id": "run-001",
  "photo_id": "photo-001",
  "config_id": "cfg-segformer-b2-corridor-v1",
  "vehicle_profile_id": "vehicle-midsize-pumper-team-v1"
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

서버는 사진의 사용 가능 상태·도로·차량·설정·대기 한도를 확인하고 202로 작업을 접수한다. 실제 AI 실행은 접수 뒤 서버에서 진행하며 모델·폭 산출 실패는 작업 조회의 `status=failed`와 `reason_code`로 알린다. 대기 한도 초과는 429다. 같은 재전송은 새 작업을 만들지 않는다. 같은 주체·데이터셋·client_run_id로 다른 내용을 제출하면 409이며, 기존 작업과 같은 내용이면 기존 작업을 반환한다. 접수 때 도로·차량별 input_sequence와 publish_base_version을 저장하고 동일 실행의 재시도에 유지한다. 활성 모델 검사는 새 작업에만 적용한다. B0에서 접수한 실행도 같은 주체·데이터셋·client_run_id·본문이면 Idempotency-Key를 바꾸어 기존 작업을 복구할 수 있다.

같은 CCTV의 직전 성공 사진과 바이트가 같은 새 사진은 AI를 생략할 수 있다(DECISIONS §381). 수정되지 않은 사진(version=1)의 동일 도로·기준 폭을 확인하며, 최신 입력이면 재사용 폭을 새 사진의 결과로 게시하고 `publication_reason_code=same_frame`을 남긴다. 이는 새 추론 성공이 아니며 GIS는 게시 결과 ID 일치 후 대기를 해제한다.

simulation 자동 촬영의 비교 기준은 같은 시나리오·촬영 방향으로 제한한다(2026-11-13, #397·DECISIONS §383-4). 서버에 먼저 보고한 촬영 회차 항목의 사진·실행·CCTV·도로·설정·차량 연결이 유일하고 일치할 때만 방향을 사용한다. 불완전하거나 중복된 보고를 다른 방향 또는 수동 사진으로 대신 해석하지 않는다. 회차 문맥이 없는 수동 simulation 사진끼리는 같은 시나리오 안에서 기존 비교를 유지하고, real은 기존 출동·방향 계약을 따른다. 요청 필드와 DB 스키마는 바꾸지 않으며, 이전에 분석한 같은 사진 ID의 명시적 재분석 규칙도 유지한다.

이 비교 제한은 실패 시 기존 도로 관측을 비울 자격과 별개다. 기존 조건에 맞는 실측정 성공 이력이 있으면, 시나리오·방향이 달라 비교 사진을 선택하지 못해도 새 측정 실패는 최신 입력·차량별 버전 확인 뒤 `observation_cleared`로 남긴다. 다른 문맥의 RGB·폭을 재사용하지 않으면서 §2.1의 시나리오 삭제 뒤 복원 기준을 유지한다. 성공 이력이 없는 첫 사진과 더 새 입력·버전이 있는 경우는 기존대로 `observation_kept`다.

이미 분석을 요청한 사진 ID를 새 `client_run_id`로 다시 접수하면 명시적 재분석으로 처리한다. 중간에 동일 바이트의 다른 사진을 분석했어도 `same_frame`·`frame_unchanged`로 대체하지 않고 AI를 다시 실행한다(DECISIONS §400). 기존 요청의 재전송은 위 접수 규칙대로 기존 작업을 반환한다.

바이트가 다른 새 사진은 수정되지 않은 마지막 실측정 성공 사진과 비교한다(DECISIONS §384). 무변화는 `frame_unchanged`로 새 사진 결과를 게시하되 비교 기준은 유지한다. 변화·비교 불가 뒤 측정 실패는 최신 입력·차량별 버전이 맞을 때 해당 차량의 도로 상태를 missing으로 비우고, 그 실패 결과에 `publication_reason_code=observation_cleared`를 남긴다. 도로 상태를 바꾸지 않은 실패(무효화 대상 성공 이력 없음, 더 새 입력·버전)는 `observation_kept`다. 2026-11-05 이전 코드는 두 경우 모두 `analysis_failed`로 저장했다. 시나리오별 조회와 시나리오 삭제 뒤 복원은 `observation_cleared`와, 비웠는지 알 수 없는 `analysis_failed`를 최신 관측으로 읽어 그 뒤에 과거 성공을 통행 가능으로 확정하지 않는다(§2.1, DECISIONS §412).

2026-10-28부터(DECISIONS §373) 작업 하나가 모델을 한 번 돌려 요청 차량과, 그 도로에 상태 행이 있는 다른 등록 팀 차량을 모두 판정한다. 요청 본문과 202 응답은 그대로이며 차량은 하나만 보낸다. 접수 때 차량마다 자기 input_sequence·publish_base_version을 받고, 대기 한도는 작업 수로 센다. 등록 차량 중 하나라도 DB 폭이 등록값과 다르면 409 policy_unresolved다.

### 3.4 GET /analysis-jobs/{job_id}

200 응답의 필수 필드는 job_id·client_run_id·photo_id·status·requested_at·started_at·finished_at·reason_code·reason_message·result다. 시작/완료 전 시각, 정상 진행의 reason_code, 결과 준비 전 result는 null이다. 작업 status는 queued/running/succeeded/failed/cancelled다.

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
  "reason_message": null,
  "result": {
    "analysis_result_id": "analysis-001",
    "status": "succeeded",
    "publication_status": "published",
    "publication_reason_code": null,
    "road_segment_id": "road-001",
    "vehicle_profile_id": "vehicle-midsize-pumper-team-v1",
    "config_id": "cfg-segformer-b2-corridor-v1",
    "raw_free_width_m": 3.1,
    "passage_deduction_m": 0.3,
    "passage_deduction_state": "applied",
    "free_width_m": 2.8,
    "vehicle_width_m": 2.5,
    "vehicle_width_state": "confirmed",
    "margin_m": 0.3,
    "color": "yellow",
    "road_status_version": 4,
    "reason_code": null,
    "reason_message": null
  }
}
```

현재 설정의 성공 판정은 AI가 산출한 `width_m`을 `raw_free_width_m`으로 두고, 여기서 0.3m를 한 번 차감한 `free_width_m`, 다시 확인된 차량 폭 2.5m를 뺀 `margin_m`을 사용한다. 각 폭은 1e-9m 단위로 반올림한다. margin_m < 0이면 red, 0 ≤ margin_m ≤ 0.3이면 yellow, margin_m > 0.3이면 green이다. 경계 예시 −0.01·0·0.3·0.31m는 각각 red·yellow·yellow·green이며 위 응답의 0.3m도 yellow다. 폭을 산출하지 못하면 작업 `status=failed`, `reason_code=width_unavailable`이고 결과의 `color`·`margin_m`은 null이다. 기존 조건부 ROI 폭만으로 도로 전체 통행을 확인한 것으로 응답하지 않는다.

위 식의 차량 폭은 결과의 `vehicle_profile_id` 차량 폭이다(중형 2.5m·경형 1.9m). 같은 작업이 함께 판정한 다른 차량의 결과는 `result`에 넣지 않고 `GET /roads/status?vehicle_profile_id=...`로 조회한다. 같은 폭에서 차감 전 폭이 2.2m 이상 2.8m 미만이면 경형은 yellow·green, 중형은 red다.

계산 성공과 현재 도로 상태 게시는 다르다. 결과 저장 시 input_sequence가 최신 접수 순서와 같고 현재 road_status.version이 publish_base_version과 같을 때만 게시한다. 이 검사는 함께 판정한 차량마다 자기 road_status 행으로 따로 한다. 더 새 입력이 있거나 기준이 바뀌었으면 publication_status=history_only, publication_reason_code=superseded_input 또는 status_version_changed, road_status_version=null로 반환하며 원본 결과 이력만 보존한다. 오래된 작업의 완료로 기준 사진·사람 판단·경로를 되돌리지 않는다. 작업 소유/시도 검사는 이 서로 다른 사진 간 게시 순서 검사와 함께 적용한다.

### 3.5 GET /analysis-results/{analysis_result_id}/segmentation

결과 한 건을 만든 실행의 SegFormer 기록을 그대로 돌려준다. 형식은 `src/contracts/segmentation_preview.schema.json`의 `firelane.segmentation-preview.v1`이다. 사진 원본(`source.sha256`·크기), 모델 정보, 화소마다 Cityscapes 19개 분류(도로·보도·사람·차량 등)를 적은 RLE 라벨 지도(`mask`, 긴 변 최대 1024px), 라벨 목록(`labels`)을 담는다. 사진 바이트·EXIF·경로는 없지만 사람·차량이 찍힌 자리는 분류로 남는다. `width_m`·`passability`는 항상 null이다. 화면은 사진을 받아 기존 `web/js/segmentation-preview.js`로 마스크를 풀어 겹쳐 그린다. `GET /roads/status`에는 `photo_id`가 없으므로 사진 번호는 작업 조회(`photo_id`)나 촬영 회차의 items(`photo_id`·`analysis_result_id`)에서 얻는다.

- `analysis_result_id`는 `GET /analysis-jobs/{job_id}`의 `result.analysis_result_id`, 촬영 회차 items의 `analysis_result_id`, 또는 `GET /roads/status`의 `analysis_result_id`다.
- 한 실행이 판정한 차량별 결과는 같은 기록을 돌려준다.
- 같은 바이트 사진의 측정값을 재사용한 결과(`same_frame`)는 원본 결과의 기록을 함께 보존한다. 원본 기록이 없으면 새로 만들지 않고 아래 404를 유지한다.
- 바이트가 다른 사진의 폭을 재사용한 결과(`frame_unchanged`)에는 기준 사진의 기록을 복사하지 않는다. 현재 사진에서 새로 추론한 그림이 아니므로 아래 404를 반환한다.
- 폭을 산출하지 못한 결과(`width_unavailable`)도 SegFormer가 끝났으면 기록이 있다. 폭이 없는 이유를 그림으로 확인하기 위해서다.
- real·simulation 모두 저장하고 조회한다. real에서 분석 그림을 숨기는 것은 화면이 정한다.
- `X-Dataset-Id`의 데이터셋 안에서만 찾는다. 없는 결과는 404 `not_found`("분석 결과를 찾을 수 없습니다.")다. 결과는 있지만 기록이 없으면(이 기능 이전 결과, SegFormer·폭 계산 도구 실패나 의존성 없음 같은 실행 오류) 같은 404에 "이 분석 결과에는 저장된 분석 그림이 없습니다."를 준다.

### 3.5a GET /analysis-results/{analysis_result_id}/measurement

2026-10-30 구현(DECISIONS §395, dev·서버 반영 전). 결과 한 건의 폭을 계산한 폭 계산기(`tools/estimate_photo_width.mjs`) 출력을 그대로 돌려준다. 형식은 `src/contracts/photo_width.schema.json`의 `firelane.photo-width.v2`이며 원본(`source.sha256`·크기), GIS 기준 폭, `status`·`width_m`·`ratio`·`reason`, ROI 네 꼭짓점과 검사한 마스크 행(`scan`), 가장 좁은 줄의 기준선·남은 통로 선과 픽셀 길이(`bottleneck`)를 원본 픽셀 좌표로 담는다. 화면은 이 좌표를 그대로 그리며 폭이나 좌표를 다시 계산하지 않는다.

- §3.5와 같은 실행에서 함께 저장하므로 저장·재사용·차량별 동일 기록·데이터셋 범위·404 규칙이 같다. 기록이 없으면 "이 분석 결과에는 저장된 측정 근거가 없습니다."다.
- 폭을 산출하지 못한 결과는 `status=unavailable`·`reason`과 함께 `bottleneck`이 null이다. 화면은 측정선 없이 사유를 표시한다.
- DaCUP 장애물 마스크는 §3.5b로 따로 조회한다. `cfg-segformer-b2-dacup-corridor-v1` 결과의 측정 근거는 그 마스크를 통로에서 뺀 뒤의 좌표다.

### 3.5b GET /analysis-results/{analysis_result_id}/obstacles

2026-11-10 #436: 새 DaCUP 설정 선택·접수는 중단하지만 이 조회 API와 저장된 장애물 마스크는 보존한다. 아래는 기존 결과의 형식과 당시 실행 규칙이다.

2026-10-30 구현(DECISIONS §396, dev·서버 반영 전). SegFormer + DaCUP 설정(`cfg-segformer-b2-dacup-corridor-v1`) 결과가 폭 계산에서 통로로 보지 않은 DaCUP 장애물 마스크를 그대로 돌려준다. 형식은 `src/contracts/obstacle_mask.schema.json`의 `firelane.obstacle-mask.v1`(원본 sha256·크기, SegFormer 마스크와 같은 격자의 0/1 RLE, score > 0.5)이다. 저장·재사용·데이터셋 범위는 §3.5와 같다. SegFormer만 쓴 설정 결과와 실행 오류 결과는 404 "이 분석 결과에는 DaCUP 장애물 마스크가 없습니다."다. DaCUP 실행 자료가 없는 서버에서 이 설정 작업은 `dependency_unavailable`로 실패하며 SegFormer 단독 폭으로 대신하지 않는다.

### 3.6 3D 시나리오 저장·미리보기 목록

2026-10-29 사용자 요청으로 추가한 3D 장면 보관 API다. simulation 데이터셋에서만 사용하며 조회는 READ, 저장은 OPERATE 권한이다. 기존 공통 인증·오류·멱등성 규약을 따른다. #370의 GIS 시나리오 선택·가상 CCTV 등록·전체 촬영·삭제 API까지 구현한 것으로 보지 않는다. 2026-10-30 자동 배포 복구에서 `f6a7b8c9d0e1`을 포함한 DB head `bf8dfba43a6e`와 dev `2dd8a514`를 팀 서버에 반영했다. 실제 장면 저장·GIS 연결 검수는 별도다(MASTER §12-8).

| 요청 | 입력·결과 |
| --- | --- |
| `POST /scenarios` | multipart `document`(firelane.scene3d-scenario v1 JSON 파일, 2MiB 이하), `thumbnail`(PNG, 512KiB 이하, 가로·세로 각 640px 이하). Idempotency-Key 필수. 새 저장본 메타데이터를 201로 반환한다. |
| `GET /scenarios` | 공통 limit·cursor. 최신 저장 순서의 `{items, next_cursor}`. 본문 JSON이나 PNG 바이트는 목록에 넣지 않는다. |
| `GET /scenarios/{scenario_id}/content` | 권한 확인 후 저장한 장면 JSON을 반환한다. |
| `GET /scenarios/{scenario_id}/thumbnail` | 권한·저장 상태를 확인한 뒤 비공개 PNG를 전달한다. |

저장/목록 항목은 `scenario_id`, 자동 이름 `name`(시나리오 N), 서버 UTC 저장 시각 `created_at`, `scene_fingerprint`, `summary`(`object_count`, `virtual_camera_count`, `period`, `weather`), `content_path`, `thumbnail_path`를 담는다. 내부 객체 키·인증 주체·토큰·공개 파일 URL은 노출하지 않는다. 목록은 해당 simulation 데이터셋의 공유 보관함이며 사용자별 독립 보관함을 만들지 않는다.

문서는 기존 v1의 확정 배치·가상 CCTV·환경·시점·고장·선택·패널 값이며 API·인증 필드를 허용하지 않는다. 서버는 형식·유한 숫자·상한을 검사하고, 클라이언트는 불러오기 직전 현재 자료 지문·배치 충돌·도로 이탈·차종 제원을 다시 검사한다. 미리보기는 기존 객체 저장소의 photo 종류를 사용하지만 분석용 photo 표에는 등록하지 않는다. 비식별 검토 근거 `simulation-test`를 기존 검증기로 확인한다. 저장 실패는 기존 객체 보상 처리와 멱등 재시도를 적용하고, 같은 키/다른 본문은 409다. 새 저장은 새 ID이며 수정·삭제 경로는 제공하지 않는다.

## 4. 현재 도로 상태와 경로 추천

### 4.1 GET /roads/status

필수 쿼리 vehicle_profile_id, 선택 road_segment_id(반복 허용), limit/cursor를 받는다. simulation에서는 선택 scenario_id로 그 시나리오 결과만 보는 시나리오별 조회를 할 수 있다(§2.1, 2026-11-05). 응답의 각 항목은 road_segment_id·vehicle_profile_id·version·observation_state·has_cctv·captured_at·updated_at·analysis_result_id·ai_color·raw_free_width_m·free_width_m·manual_judgment·effective_passability·reason_code를 포함한다. 미산출 값은 null이다.

manual_judgment는 없으면 null, 있으면 judgment_id·decision·status·reason·created_at·based_on_analysis_result_id를 포함한다. ai_color는 원본 분석 색상이고 effective_passability는 유효한 사람 판단을 반영한 passable/impassable/review_required다. 사용자 화면에는 AI 근거와 사람이 바꾼 판단을 함께 표시한다.

등록되지 않은 vehicle_profile_id·road_segment_id는 422 invalid_input이며 오류 위치는 `query.<이름>`이다. road_segment_id는 한 번에 100개까지, 비어 있거나 중복된 값은 422다. 목록은 road_segment_id 순서이고 next_cursor는 그대로 다시 보내는 불투명 값이다. 현재 구현은 성공 결과를 게시할 때 `road_status.analysis_result_id`를 연결하고 `observation_state=current`, `version+1`로 저장한다. 사진 분석 한 번이 등록 팀 차량마다 이 행을 따로 갱신한다(DECISIONS §373). 조회는 그 결과의 색상·차감 전후 폭과 사진의 촬영 시각을 돌려준다. 게시 결과가 없는 항목은 `observation_state=missing`, `effective_passability=review_required`, `reason_code=no_observation`이며, 카메라 표가 없어 `has_cctv`는 null이다(DECISIONS §315). `manual_judgment`는 도로 상태가 지금 가리키는 판단(§6)이며 없으면 null이다. 기한 안의 판단만 `effective_passability`에 반영하고, 기한이 지난 판단은 `status=needs_review`로 보이며 `effective_passability`는 AI 기준으로 돌아간다. `ai_color`·폭·`reason_code`는 판단과 무관하게 원본 그대로다(2026-11-05 구현, DECISIONS §410).

GIS의 응답 소비 규칙(2026-11-04 이슈 #401, DECISIONS §406): 정상 연결에서 현재 관측이 없는 도로는 서버의 `missing`·`no_observation` 응답을 그대로 보존하고, 화면·GIS 경로 계산에서는 유효한 정적 도로폭을 선택 차량과 비교한다. 정적 `unknown`·폭 미산출은 회색 가중치 5이고 검증된 `current` AI 결과가 우선한다. GIS가 확인한 분석 대기·실패·촬영 근거 불일치나 잘못된 게시값·연결 실패에는 이 정적 대체를 적용하지 않는다. simulation의 촬영 회차 밖에서도 과거 AI 게시색 대신 같은 정적 바탕을 사용한다. 회차 안에서는 해당 도로의 촬영 항목이 없을 때만 정적 바탕을 허용하며, 항목이 있는 도로의 대기·실패·중복·불일치는 현회차 검증을 따른다. 이는 GIS 내부의 근거 선택이며 HTTP 요청·응답 필드나 서버의 관측 상태를 변경하지 않는다. `/roads/status`만으로 다른 클라이언트에서 발생한 모든 실패를 구별할 수 있다는 뜻은 아니며, 알려진 작업 상태·촬영 회차와 함께 해석한다.

새 분석 게시는 도로 단위 기한제 판단(§6.1)을 `needs_review`로 전환한다. 신고별 판단은 §6의 별도 이력에 저장하며, 후속 사진 두 장에 변화가 지속되고 마지막 분석이 주의·통행 불가일 때 재검토를 요청한다. 판정 근거가 부족한 도로는 `review_required`로 표시한다.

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

노드를 선택하지 않고 건물·도로 밖 좌표를 보내면 422 invalid_endpoint다. 자동 스냅 거리·입구 대응 정책은 별도 확정 후 추가한다. 서버는 계산에 사용할 도로 상태 스냅샷을 고정하고 클라이언트가 전달한 버전과 비교한다. 변경된 상태이면 409로 재조회를 요청한다. 전체 그래프의 누락/미관측 상태를 초록으로 채우지 않는다. 이 규칙은 서버 경로 계산·응답의 관측 상태에 적용되며, §4.1의 GIS 소비 규칙에 따라 현재 관측이 없는 도로를 기존 정적 폭으로 비교하는 것을 금지하지 않는다. #401은 GIS 계산만 수정하고 이 서버 경로 API의 요청·응답·계산 방식은 변경하지 않는다.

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

202 응답은 `{query_id, job_status: "queued", route_status: null, candidates: [], status_path}`다. analysis_job_id가 있으면 같은 데이터셋·차량의 성공 작업인지 확인하고 원래 분석 요청 ID와 client_run_id를 연결해 응답한다. 현재본에 게시되지 않은 과거 분석을 최신 상태로 요구하면 409 stale_analysis로 재조회를 요청한다. 동일 세션·재전송 키는 기존 조회를 돌려준다. 경로 계산에서도 새 10초 예산을 부여하지 않는다.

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

예시는 같은 노드 그래프에 연결된 도로를 가정한다. 실제 후보는 도로 연결·방향·합계 거리를 검사한다. 현재 MVP 후보는 최대 1개이며 fast 호환 슬롯을 사용한다. safe·복수 후보는 후속 확장이다. 기존 fast 명칭은 내부 계약 호환을 위한 것이며 화면에는 거리 기준 우회 경로로 표시한다. 유효한 사람 판단이 없는 AI 빨강을 제외하고 구간 실제 길이 × 상태 가중치(초록 1·노랑 2·회색 5)의 합이 낮은 후보를 선택한다. 초기값은 비교 검증 후 최종 확정하며 순수 거리 최단이나 더 빠른 도착을 주장하지 않는다. distance_m은 실제 길이 합이고 가중 점수가 아니다. 적용 가중치·점수·비교 설정·회색 포함 여부는 policy_version과 기존 평가 근거 로그에 연결한다. 응답 예시의 정책 버전은 초기 비교 설정을 식별하는 설명용 값이다. 노랑·회색 포함 길이와 추가 거리를 비교하며 후보 조합·최종 선정 기준·동점 규칙·우회 한도는 별도 확정한다. 회색의 snapshot_color는 null과 기존 analysis_state를 유지하고 미확인 구간 포함을 UI에 표시한다. 2026-10-23 최종 화면 기준에 따라 유효한 사람의 통행 가능 판단은 최종 표시 초록·관제자 확인과 기존 초록 가중치 1로 반영하고, 불가는 제외한다. 원본 snapshot_color·AI 폭은 보존하며 사람 확인으로 AI 초록을 생성하지 않는다. 목표 정책은 PRD §2.3이고 현재 로컬의 회색 비용 처리는 변경 전 구현이다. 예상시간은 후속이며 현재 duration_s·time_basis는 null이다. geometry는 동일 road_graph_version의 도로 형상과 segments로 구성한다. 기준 그래프 버전도 응답에 포함한다.

진행 중에는 route_status=null, candidates=[]다. 정상 계산에서 접근 가능한 경로가 없으면 job_status=completed, route_status=unreachable, candidates=[], reason_code=no_passable_route로 응답한다. 현재 MVP는 원래 목적지에 접근할 수 없으면 unreachable로 표시하며 임의의 입구로 바꾸지 않는다. 입구 앞 대체 종점은 후속 정책이 확정되면 원래 목적지·실제 종점·사유를 구분해 추가한다. 계산 실패/정책 미정은 job_status=failed와 원인으로 구분한다. 독립 정답과 사전에 고정한 정책상 모든 경로가 차단된 시나리오에서 올바른 unreachable은 KPI 성공이다. 가능한 경로를 누락한 unreachable은 실패다. 현재 MVP에서는 safe 후보를 생성하지 않는다. 초록 1·노랑 2·회색 5 초기 비교 실험은 정책 전체 미정으로 차단하지 않는다. 개별 관측·차량의 적용 조건 등 해당 사례에 꼭 필요한 정보가 없는 경우만 policy_unresolved로 구분한다. 회색 경로의 available은 후보가 있다는 의미이며 통행 확인이나 KPI 성공을 뜻하지 않는다.

## 5. 경로 선택과 저장

GIS 화면의 경로 선택은 발표 범위이며, 이 절의 선택 서버 저장·버전 관리·재조회는 발표 뒤 운영 설계다. 후보가 1개여도 경로 추천과 사용자의 선택 확정을 구분하고 그 이력을 보존한다. 다음 HTTP 규약은 구현을 위한 설계이며 문서 작성만으로 기능이 제공됐다고 기록하지 않는다. 실제 내비 안내·전달은 후속이다. T맵 실차 비교와 발표용 내비 앱도 후순위이며 현재 API 완료 조건에 포함하지 않는다.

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

2026-11-06 신고별 관제 판단. `/api/v1/incidents/{incident_id}`가 같은 신고를 보는 GIS 화면들의 기준이다. 아래 §6.1~6.2는 [PR #414](https://github.com/woongtopia/fire-lane/pull/414)의 도로 단위 기한제 계약이다. 과거 이력에 신고를 추정해 붙이지 않는다.

| 요청 | 권한·입력 | 결과 |
| --- | --- | --- |
| PUT /incidents/{uuid} | operator. 출발·도착 좌표 [경도, 위도], 등록 차량 ID, 시나리오 ID(real은 null). 이름·도로 접근점·아파트 단지와 동 ID는 선택 | 동일 정의의 재접속은 기존 신고를 반환한다. 다른 정의로 같은 UUID를 쓰면 409 |
| GET /incidents/{uuid} | viewer. 링크의 데이터셋과 권한으로 조회 | 출발·도착·차량·시나리오, 도로·차량별 최신 판단, 최신 촬영 회차, 방향별 최신 관측(`direction_observations`), 도로별 확정 색(`confirmed_roads`). 다른 데이터셋은 404 |
| POST /incidents/{uuid}/judgments | reviewer. 도로·차량·사진 ID와 버전, 기준 도로 버전·분석 ID, 직전 판단 ID와 버전(최초 null·0), 가능/불가, 사유·관측 범위·확인 시각. simulation은 촬영 회차와 방향, 출동에 연결한 real 사진은 촬영 방향과 최신 사진·분석 근거도 확인 | 201 active와 새 버전. 기준이 바뀌면 다시 조회한다 |
| POST /incidents/{uuid}/judgments/{id}/revocation | reviewer. 기대 판단 버전과 사유 | 취소한 판단 기록·새 버전 |
| POST /incidents/{uuid}/judgments/{id}/recheck | reviewer. 기대 버전과 두 촬영 회차 ID | 같은 변화가 이어지고 다음 결과가 빨강·노랑인 경우에만 재검토 상태로 바꾼다. 현재 판단의 버전이 다르면 409, 증거가 부족하면 422 |

쓰기는 기존 `Idempotency-Key` 규약을 따른다. `POST /capture-requests`에서 선택 필드 `incident_id`를 보내면 서버가 신고의 목적지·차량·시나리오를 대조하고 회차를 연결한다. 공용 신고의 simulation 회차가 끝나면 서버가 이번 회차 C와 직전 회차 B, 관제자가 판단한 사진 A를 대조해 같은 트랜잭션에서 재검토를 기록한다. 참석 화면은 GET으로 같은 결과를 복원한다. 첫 변화, 비교 불가, 재측정 실패만으로는 판단을 변경하지 않는다. `needs_review`에는 재확인할 회차와 사진 ID·버전, 서버가 확인한 분석 ID(`review_analysis_result_id`), 색(`review_ai_color`), 차감 후 폭(`review_free_width_m`)이 포함된다. 과거 이력에 기록되지 않은 값은 null로 반환한다. 같은 회차에 한 도로의 여러 방향이 있으면 관제자가 선택한 방향의 사진·작업·차량 결과를 확인한다. 다른 방향이 마지막에 게시됐어도 선택한 사진의 분석을 사용한다. 재검토 뒤 더 최신 회차가 도착하면 이번 회차의 같은 방향 사진을 확인해 저장한다.

같은 `GET /incidents/{uuid}` 응답에서 `direction_observations[]`는 `camera_id`, `direction_id`, `road_segment_id`, `photo_id`, `photo_version`, `analysis_result_id`, `free_width_m`, `ai_color`를 반환한다. `confirmed_roads[]`에는 `road_segment_id`, `color`가 있다. 이미 확인하던 북쪽 방향 사진이 처음 빨강으로 바뀌면 그 방향의 `ai_color`는 `red`, 경로에 쓰는 도로 `color`는 `green`일 수 있다. 성공한 색은 `green`, `yellow`, `red`다. 최신 사진의 분석에 실패하면 해당 방향의 색·분석 ID·폭은 null이며, 이전에 확정된 도로 색은 유지한다. 첫 분석부터 실패한 도로에는 확정 색이 없다. 관측이 없으면 두 목록 모두 빈 배열이다.

같은 신고·차량·CCTV 방향의 첫 유효 관측은 그 색으로 확정한다. 빨강이면 GIS는 도로를 제외하고 재촬영한다. 막혔던 방향에 초록 또는 노랑이 한 번 들어오면 해당 색으로 즉시 갱신한다. 한 도로를 여러 방향에서 관측하면 방향별 확정 색 중 통행이 가장 어려운 색을 경로에 사용한다.

같은 방향의 유효 판정이 가능에서 주의·불가로, 또는 주의에서 불가로 나빠지면 서버는 시간순으로 이웃한 두 사진의 전체 장면을 비교한다. 장면 변화가 없고 악화된 판정이 같을 때 `confirmed_roads`를 갱신한다. 장면이 계속 달라지거나 비교할 수 없으면 같은 불가가 이어져도 이전 확정 색을 유지한다. GIS는 해당 방향의 최신 관측 색을 CCTV에 표시한다. 관제자가 사진을 보고 직접 등록한 판단은 `judgments`로 경로에 우선 적용한다.

이전 사진의 분석을 재사용할 때는 원본의 카메라·도로·차량·시나리오와 이번 사진을 대조한다. 이미지 바이트가 다르면 같은 방향에서 분석한 원본인지와 기존 비교기의 무변화 결과를 함께 확인한다. 원본 촬영 기록이 다른 방향이면 같은 바이트여도 거절한다. 재검토 뒤 최신 사진을 열었을 때 아직 재사용 결과를 확인하지 못하면 화면에 통행값을 미확인으로 표시한다.

`GET /photos/{photo_id}/frame-comparison`은 viewer가 현재 사진 버전 `current_version`과 비교할 사진 `reference_photo_id`·`reference_version`을 쿼리로 보낸다. 서버는 두 사진 ID·버전과 `comparison`(`changed`, `unchanged`, `unavailable`)을 반환한다. 다른 데이터셋의 사진은 404, 버전 변경은 409다. 카메라·도로·시나리오·크기 또는 비교 근거를 확인할 수 없으면 비교 불가다. GIS는 수신한 회차의 방향과 비교 응답의 두 사진 버전을 대조한다.

아래 §6.1~6.2는 도로 단위 판단의 기한·철회·대체 계약이다. #344 발표 당시에는 탭 임시 판단을 사용했고, 공용 GIS의 신고별 저장과 재검토는 위 신고 API를 사용한다. 사진창은 사유 입력을 받지 않으며 기본 사유로 `관제자 확인`을 보낸다.

2026-11-23 [#517](https://github.com/woongtopia/fire-lane/issues/517): real 신고의 최신 방향 사진은 분석 실패·폭 미산출인 경우에도 판단을 저장할 수 있다. GIS는 `direction_observations`의 도로·CCTV·방향·사진 ID·버전을 대조하고, 색·분석 ID·폭이 모두 null이면 `based_on_analysis_result_id: null`을 그대로 보낸다. 다른 방향의 도로 게시 분석 ID로 대신 채우지 않는다. 기존 `reason`에는 `관제자 확인 · AI 결과 없이 사람이 사진만 보고 판단함`을 기록한다. 서버는 기존 최신 `incident_frame` 대조로 과거 사진·다른 방향·다른 분석 ID를 거절한다. API 필드·DB 스키마 변경은 없으며 simulation은 성공한 현재 회차 분석 근거를 요구하는 조건을 유지한다.

real 신고에 해당 도로·CCTV의 방향 관측이 아예 없으면 기존 사진·도로 상태 검증 경로를 유지하며 `direction_id: null`로 저장한다(PR #519 리뷰 보완). 관측이 있지만 최신 사진·버전과 맞지 않거나 방향이 모호하면 다른 게시 분석으로 대신하지 않는다. 현장 사진의 판단 근거를 확인하는 GIS는 `GET /photos/{photo_id}?vehicle_profile_id=…`로 사진을 읽는다. 서버가 이 차량의 현재 게시 결과를 현재 사진 버전에 연결할 수 있으면 `published_analysis`에 `analysis_result_id`, `photo_id`, `photo_version`, `road_segment_id`, `vehicle_profile_id`를 담고, 확인할 수 없으면 `null`을 준다. 화면은 같은 도로·차량의 `GET /roads/status` 결과 ID와도 대조한다.

도로 단위 판단은 2026-11-05 구현해 #414로 dev에 반영했다(DECISIONS §410). 서버는 재웅, 화면 연결은 지혜 담당이다. 아래 세 API를 real·simulation 두 데이터셋 모두에 같은 규약으로 구현했고 `GET /roads/status`의 `manual_judgment`·`effective_passability`를 판단 표에 연결했다(§4.1, 응답 필드는 그대로). 공용 GIS의 신고 화면은 위 신고별 API로 판단을 기록한다. 명세가 정하지 않아 고른 구현값은 다음과 같다. 판단 쓰기(등록·취소)는 성공할 때마다 도로 상태 버전을 1 올리며 기한 미정 등록도 같다. 기한 경과는 저장하지 않고 조회 시각으로 `needs_review`·`review_reason=expired`로 보여 주고 다음 쓰기가 기록한다. 재검토 사유는 `validity_unset`·`expired`·`new_observation`이다. 새 분석이 도로 상태에 게시되면 적용 중인 판단은 `needs_review`·`new_observation`이 된다. 경로의 도로·판단이 없으면 404, 등록되지 않은 차량·현재 도로 상태와 다른 기준 분석·지난 기한·공백 문자열은 422, 버전이 다르거나 이미 취소된 판단은 409 `version_conflict`다. 사유·관측 범위는 1,000자, 그 밖의 문자열은 200자까지 받는다. `evidence_ref`는 형식만 검사한다. 공개 시연 모드(§1.1)의 `public-demo` 주체도 reviewer이므로 로그인 없는 방문자도 판단을 등록·취소할 수 있으며, 학생 프로젝트 시연이라 그대로 허용한다(2026-11-05 사용자 결정).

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

발표까지의 KPI는 #350과 07 검증계획서에 따라 서버 기록을 읽어 실험 기록으로 남긴다. 현재 simulation의 10초 KPI는 서버의 촬영 회차 접수부터 종료 보고 처리 시작까지다(DECISIONS §445). GIS 화면 표시까지의 시간은 §7.2의 별도 참고 지표다. 서버의 회차 로그와 GIS 표시 보고는 구현되어 있고, 사진별 시간 연결은 #462 D1에서 추가한다. 저장 결과 재조회는 새 KPI 실행으로 세지 않는다. 아래의 이전 client-events 설계와 현재 회차 계측을 구분하며 측정 구간·경로 18회 기준은 PRD §5.5와 CONNECT §5.2를 따른다.

### 7.1 촬영 회차 기준 계측과 이전 client-events 설계

현재 계측의 연결 키는 `capture_request_id`다. 서버는 `capture_round.elapsed_ms`로 접수부터 종료 보고 처리 시작까지를 기록하고, GIS는 §7.2의 `/capture-requests/{id}/display`로 화면 표시 시간·미표시 사유를 보고한다. 사진별 단계 시간은 §2.2의 items와 `capture_photo_timing`으로 연결한다. DB의 `processing_event`·`route_query`에 GIS 계측을 추가하는 아래 설계는 현재 회차 계측의 저장 경로가 아니다.

아래 `POST /client-events`는 분석 작업·서버 경로 조회를 잇던 이전 후속 설계로 보존한다. 현재 촬영 회차의 계측을 연결하기 위해 이 주소나 서버 경로 API를 새로 구현하지 않는다. 현재 구현·검증 방법은 §2.2·§7.2와 [07 §1.3](07_검증계획서.md#13-gis-결과-응답시간-10초-계측-방법)을 따른다.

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

이 절의 실행 기록은 끝점을 GIS 화면 표시로 두던 2026-11-18 이전 정의의 후속 설계이며, 현재 KPI는 서버의 `capture_round` `elapsed_ms`로 판정한다(DECISIONS §445). 이 설계에서 10초 이내는 elapsed_ms <=10000이며 10초 초과·실패·미계측을 별도 기록한다. 모델 최초 로딩과 사진 사전 준비는 측정 조건으로 남기고 요청 이후 작업 대기·S3 다운로드·AI·경로·통신·폴링·GIS 표시·추가 재시도 최대 2회를 모두 포함한다. 202만 받고 타이머를 멈추지 않는다. 결과 표시가 10초를 넘겨 끝나도 실제 시간을 기록한다.

통행폭 KPI는 차감 전 raw_free_width_m과 독립 정답으로 사진별 `100 − abs(AI 폭 − 정답 폭) / 정답 폭 × 100`을 계산한 뒤 유효 표본의 산술평균을 낸다. 가상환경과 현실사진의 평균 목표는 각각 90% 이상이며 표본·평균을 합산하지 않는다. 현실사진은 별도 실측 남은 통행 폭, 가상환경은 같은 위치·장애물 배치의 장면 기하에서 AI와 독립적으로 구한 남은 통행 폭을 정답으로 사용한다. 환산용 차도 기준 폭을 정답으로 재사용하지 않는다. 각 평가의 전체·유효·미산출 수와 사유를 보존하며 정답 0·음수·누락과 AI 실패를 임의 수치로 채우지 않는다. 30cm는 GIS 노랑의 잔여 여유 상한으로 측정 허용오차가 아니며 통행 판정용 단회 차감 0.3m와도 별개다. 경로 성공률은 3D 가상환경에서 측정하며 목표는 90% 이상이다. 독립 정답과 고정한 차량·경로 정책으로 기대 결과를 사전에 작성한다. 조건에 맞는 정상·우회 경로를 제시하거나 모든 경로 차단 시 경로 없음을 표시하면 성공이다. 통행 불가 구간 추천·가능한 경로 누락·예상하지 못한 분석 실패나 결과 누락은 실패다. 성공률은 `성공 실행 수 / 전체 평가 실행 수(18) × 100`으로 계산한다. 현재 경로 평가는 정상·한 골목 차단·모두 차단의 배치 3종 × 차량 2종 × 출발·도착 3쌍으로 18회이며, GIS 안전 경로와 같은 정책의 기대 경로·비용을 대조한다(PRD §5.5). 가중치 조정용 자료와 최종 평가 자료를 구분한다. API의 성공 응답·displayed를 KPI 성공으로 대체하지 않는다. 정답을 직접 넣은 경로 시험과 이미지부터 처리한 통합 시험도 구분한다. 사전학습된 기존 모델을 사용하며 추가 학습은 하지 않는다.

### 7.2 POST /capture-requests/{capture_request_id}/display

GIS가 촬영 회차 하나의 결과와 경로를 화면에 표시했는지와 그때까지 걸린 시간을 보고한다(DECISIONS §430, [#462](https://github.com/woongtopia/fire-lane/issues/462)). 서버는 DB에 저장하지 않고 `capture_display` 로그 한 줄로 남기며 회차 자원·도로 상태·판정을 바꾸지 않는다. §2.2와 같은 헤더(`X-Dataset-Id: simulation`, `Idempotency-Key` 필수)와 operator 권한을 쓴다.

```json
{
  "outcome": "displayed",
  "gis_displayed_at": "2026-11-13T01:02:04.250Z",
  "elapsed_ms": 4250,
  "results_ms": 4100,
  "route_ms": 4250
}
```

| 필드 | 필수·null | 의미 |
| --- | --- | --- |
| outcome | 필수 | displayed / cancelled / expired / superseded(다음 회차에 밀림) / failed(GIS 표시 실패). 회차의 `status`와 다른 값이며 `status`는 보내지 않는다 |
| gis_displayed_at | 필수, null 가능 | GIS 기준 UTC 표시 시각. displayed일 때만 값이 있고 `capture_display`에 UTC ISO 8601로 남긴다. 그 외에는 null |
| elapsed_ms | 필수, null 가능 | 촬영 요청을 보낸 순간부터 결과 반영과 경로 다시 그리기 중 늦은 쪽까지. displayed에는 필수 |
| results_ms | 필수, null 가능 | 촬영 요청부터 결과를 화면에 반영할 때까지. displayed에는 필수 |
| route_ms | 필수, null 가능 | 촬영 요청부터 경로를 다시 그릴 때까지. 다시 그리지 않았으면 null |

세 시간은 GIS가 촬영 요청을 보낸 순간부터 같은 브라우저 단조 시계(`performance.now()`)로 잰 정수 ms(0 이상 3,600,000 이하)다. 서버 시각과 브라우저 시각을 빼서 만들지 않는다. displayed에서 `elapsed_ms`가 `results_ms`나 `route_ms`보다 작으면 422다. 표시하지 못한 회차도 그만둘 때까지 잰 시간은 보낼 수 있다. 서버는 회차가 있는지만 확인하며(없으면 404) 보고한 outcome을 회차 상태와 대조하지 않는다.

200 응답은 `{capture_request_id, outcome, recorded: true}`다. 같은 키·본문의 재전송은 같은 응답이며 로그를 다시 남기지 않는다. 같은 키에 다른 본문은 409 `idempotency_conflict`다. 다른 키로 같은 회차를 다시 보고하면 로그가 한 줄 더 남으므로 GIS는 회차당 키 하나를 쓴다.

이 보고의 시간은 참고 지표다. 응답시간 KPI는 서버가 회차 종료 때 남기는 `capture_round` 로그의 `elapsed_ms <= 10000`으로 판정한다(2026-11-18 변경, DECISIONS §445). 화면 표시 기준의 10초 이내는 `displayed`의 `elapsed_ms <= 10000`으로 따로 센다. 접수에 성공한 고유 회차마다 최신 표시 보고를 대조해, 표시하지 못했다고 보고한 회차는 미표시로, 보고가 없는 회차는 미확인으로 센다. 둘 다 전체 건수에 포함하며 표시 시간의 평균·최대·10초 초과 건수에는 `displayed`만 넣는다. 로그는 CloudWatch에 30일 보관되므로(DECISIONS §429) 측정 결과는 실험 기록에 옮겨 남긴다.

## 8. 준비 상태

`GET /health`는 status(ready/degraded/unavailable), checked_at, dependencies.api/db/storage/worker/model을 반환한다. 각 dependency 값은 ready/unavailable/unknown이다. 모델 위치·비밀 경로·토큰을 공개하지 않는다. 필수 구성 미준비 시 503, 준비 완료 시 200이다. 가용 상태는 10초 KPI 달성을 뜻하지 않는다. 정적 웹의 생존 확인과 AI 분석 가능 여부는 별도 항목으로 표시한다.

현재 CLI의 S3 설정이 있으면 health 요청마다 `HeadBucket`으로 기대 소유자의 버킷 접근을 확인한다. 성공은 storage `ready`, 권한·인증·통신 실패나 없는 버킷은 `unavailable`, S3 미설정은 `unknown`이다. 버킷 접근 확인은 객체 업로드·삭제 권한 전체나 사진 승인 정책을 검증하지 않는다. 모델은 아래 선택형 검사로 연결하며 미연결 worker와 기존 필수 구성의 503 규칙은 유지한다.

S3 설정의 `profile_name` 필드는 필수이며 PC는 제한 역할 프로필 이름, EC2는 명시적인 null로 SDK 기본 인증 순서를 사용한다. EC2용 Compose는 개인 인증 파일 없이 서버 역할을 사용하며 계정 일치·기대 버킷 소유자 검사와 기존 사진 승인 관문을 유지한다. 실제 EC2 API 이미지의 역할 인증·합성 파일 처리는 확인했으나 정식 사진 HTTP API·DB·웹 통합 배포는 아니다. 구성과 실행 범위는 [README](../infra/api/README.md#ec2-api의-s3-역할-연결)를 따른다.

현재 선택형 AI 실행환경은 고정 모델 파일 검증과 합성 RGB 32×32 이미지의 실제 추론을 별도 프로세스에서 실행해 `model`을 확인한다. 검사를 연결하지 않으면 unknown, 실제 추론 성공과 반환 모델 ID·revision·가중치 해시의 활성 B2 일치를 확인하면 ready, 모델 누락·식별 정보 누락/불일치·실행 실패·시간 초과이면 unavailable이다. 경로·해시·예외 원문은 공개 응답에 넣지 않는다. 성공·실패 결과는 검사 완료 뒤 30초 동안 재사용하므로 환경 변경의 반영이 최대 30초 늦을 수 있다. 모델 검사 한 번의 대기 상한도 30초이며 두 값은 로컬 준비 점검값으로 분석 요청의 10초 KPI와 구분한다. 검사 프로세스는 종료하므로 모델을 다음 분석까지 메모리에 유지하지 않는다. 이 검사는 정확도·통행 판정이나 작업 접수 가능 여부를 확인한 것이 아니다. 현재 사진 분석은 접수 뒤 같은 API 서버에서 실행하며 별도 작업자의 health 상태는 아직 unknown이고 전체 상태는 503일 수 있다. 설정 방법은 [README의 선택형 AI 실행환경](../infra/api/README.md#선택형-ai-docker-실행환경-준비)을 따른다.

## 9. 내부 작업과 운영 규약

준비 검사 실패의 운영 로그는 HTTP 응답과 분리한다. `dependency_check`는 연결된 검사에서 반환한 미준비 상태·예외·잘못된 반환값을 기록하고, `model_check`는 실제 검사 프로세스의 파일 검증·추론·시간 초과 등의 고정 원인 코드만 남긴다. 같은 `request_id`로 추적하며 공개 health 필드와 상태값은 §8을 유지한다. 모델 검사 캐시를 읽는 요청을 새 모델 실행으로 집계하지 않는다.

현재 3D 최소 API는 202 접수 뒤 같은 API 서버의 백그라운드 작업이 사진 객체를 읽고 분석을 실행한다. DB 작업 임대와 시도 번호로 중복 실행·재시도를 조정하며 별도 내부 HTTP 작업자 경로는 등록하지 않았다. AI 실행 위치를 분리할 때도 공개 API는 유지한다. 다른 장비에서 실행하는 아래 내부 HTTPS 경로는 후속 설계이며 인터넷 공개 GIS 토큰으로 호출하지 못하도록 worker 권한과 네트워크 범위를 제한한다.

| 내부 작업 | 요청·반환과 규칙 |
| --- | --- |
| POST /internal/analysis-jobs/claim | 후속 분리형 작업자용. worker_id를 서버 인증에서 확인하고 대기 작업 하나를 확보한다. 작업 없으면 204, 있으면 200과 job_id·attempt_no·claim_token·lease_until·photo/config/vehicle 정보를 준다. 행 잠금과 중복 확보 방지는 DB 트랜잭션으로 처리한다. |
| POST /internal/analysis-jobs/{id}/heartbeat | claim_token·attempt_no를 검증해 임대를 연장한다. 종료/취소/다른 작업자 소유면 409다. lease 기간은 운영 설정이다. |
| POST /internal/analysis-jobs/{id}/result | claim_token·attempt_no·status·reason_code·측정 근거와 원본 결과를 제출한다. 서버가 사진/설정/차량·폭 단위·0.3m 단회 차감·색상 관계를 검증한다. 현재 작업 소유일 때만 결과 이력을 저장한다. 도로 상태 게시에는 추가로 최신 input_sequence·publish_base_version을 검증하며 불일치는 history_only와 미게시 사유를 남긴다. 같은 완료 재전송은 동일 결과, 다른 결과는 409다. |

현재 서버 작업은 등록 사진 객체만 읽고 실험 정답 manifest·사용자 검토 결과를 분석 입력에 포함하지 않는다. 접수 뒤 실패는 작업의 `reason_code`와 감사 사건에 남긴다. 임대가 끝난 실행의 결과는 현재 상태를 덮어쓰지 못하게 한다. 후속 분리형 작업자는 자신이 확보한 작업의 사진만 읽도록 제한한다.

보관기간 파기·S3 삭제·DB 백업/복구·Terraform 원격 state 관리는 발표 뒤 운영 작업이며 일반 사용자 API로 노출하지 않는다. 삭제 대상 사진/근거를 먼저 조회 불가로 표시하고 진행 작업과 조정한 뒤 실제 객체/버전 삭제 결과를 기록한다. 실패·일부 삭제도 남긴다. 사진 보관과 결과·검토 이력 유지는 [PRD §6](../docs/PRD.md#6-자료-취급)을 따른다. 결과·검토 이력은 이번 사진 자동 삭제 대상에서 제외하며 별도 보관기간이나 자동 삭제 기능을 추가하지 않는다. 사진의 기간 만료에 따른 삭제는 구현·적용 전이며 백업 주기·보관기간과 추가 삭제 범위는 임의 값으로 설정하지 않는다.

## 10. 기존 코드와의 적용 차이

| 현재 로컬 API | 현재 의미 | 신규 연결 시 할 일 |
| --- | --- | --- |
| GET /api/local-segmentation/status | 로컬 모델 준비 확인 | 선택형 모델 health는 §8처럼 실제 추론 검사로 연결했다. 분석 작업자 연결은 별도다. |
| POST /api/local-segmentation | 같은 PC에서 선택 사진 바이트를 메모리 분석 | 사진 등록/보관·권한·작업/결과 저장 어댑터 추가 |
| GET /api/road-widths | 등록 사진 폭 분석 상태/결과 조회 | 도로 ID·차량·원본 근거를 새 상태 모델로 검증해 연결 |
| POST /api/road-widths/analyze | 등록한 미완료/실패 사진 분석 실행 | 입력 범위를 유지하며 신규 작업 관리 규약 구현 |

위 경로는 `tools/serve.py`의 loopback 개발용이다. 별도의 `src/firelane_api/`에는 FastAPI 실행·공통 인증·오류·PostgreSQL 중복 요청·비공개 파일 저장 기반과 health를 구현했다. 기능 담당자는 [MASTER §18-9](../docs/MASTER.md#18-9-db-확장)의 공통 기반을 재사용해 사진·분석·도로 상태와 GIS를 연결한다. 공용 GIS는 §6의 신고별 판단을 서버에 저장하고 같은 신고 링크에서 복원한다. 경로 선택 버전의 서버 저장과 §7.1의 일반 표시 이벤트는 후속이다. 기능별 API·저장 연결, 배포와 전체 통합 검증은 남아 있다. 기존 `firelane.photo-width.v2`·분할·ScenePackage 계약을 문서 이름으로 바꾸거나 곧바로 공인 통행 판정으로 취급하지 않는다.

## 11. 구현 전 확인과 수용 검사

아래 표는 정식 운영까지의 수용 검사 목록이다. 발표까지는 계약·권한·같은 사진/차량의 상태·AI 원본 보존·수동 KPI를 실제 연결에서 확인한다. S3 부분 실패·고아 객체 정리, 정식 판단/선택 버전 경합·취소/대체, 파기·복구·자동 계측 검수는 후속이며 이 표 전체 통과를 발표 완료 조건으로 삼지 않는다. 이미 구현된 보호·기존 회귀 검사는 보존한다. 아래 2026-10-22 기록 이후 사진·분석 API는 PR #352로 통합됐으므로 당시 분석 연결 404를 현재 서버 전체 상태로 해석하지 않는다.

2026-10-22 준비 범위: §3.1·§4.2~4.4의 HTTP 처리와 저장소 독립 경로 계산은 구현했다. 같은 날 DB 표·근거 파일 저장·접수 뒤 계산을 연결해 로컬 DB에서 접수부터 결과 조회까지 확인했다(DECISIONS §336). 카메라 표가 없어 경로 구간의 has_cctv는 false이고 분석 작업 연결은 404다. `vehicle-midsize-pumper-team-v1`(임시 2.5m) 한 종류를 사용하고 미등록 분석 설정은 만들지 않는다. 2026-10-28 경로 성공률 KPI를 위해 `vehicle-narrow-pumper-team-v1`(경형 1.9m 규격 상한)을 더해 catalog·경로 접수가 두 차량을 받도록 로컬 커밋했다(DECISIONS §372). 서버 DB 반영 전에는 catalog에 중형만 나온다. 인증·중복 요청·입력·미확정·버전 충돌·경로 결과는 합성 시험으로, DB 표·근거 파일·접수 뒤 계산은 임시 PostgreSQL 시험과 로컬 DB로 확인했다. 멈춘 계산은 API 시작 때와 60초마다 다시 계산한다(재시도 최대 2회, DECISIONS §337). 실제 S3 근거 저장·GIS 표시 연결은 검증 전이다. 아래 수용 검사 전체 완료를 뜻하지 않는다.

| 구분 | 확인/검사 |
| --- | --- |
| 계약 | 필수/null/단위/시간·기존 ID 매핑·동일 사진/차량/설정 계보 |
| 저장 | S3 성공·DB 실패와 반대 상황, 중복 재전송·고아 객체 정리 |
| 권한 | 조회자 쓰기 금지·데이터셋 분리·분석 작업자 읽기 범위·마스킹 미확인 거절 |
| 상태 | 대기/분석 실패/정상 경로 없음/정책 미정/이미지 파기 구분 |
| 동시성 | 작업 중복 수령·늦은 작업자 결과·판단/경로 버전 충돌·선택 응답 유실 |
| 사람이 수정 | AI 원본 보존·사유/주체 기록·새 관측 재검토·취소/대체 후 경로 갱신 |
| KPI | 202와 완료 구분·같은 GIS 시계·10초 초과/미계측 보존·실제/가상 별도 집계 |

운영 미정은 AI 실행 위치·서버 사양/비용, 실제 차량 제원·ID 대응, 폭·경로 KPI 표본 수·반복 횟수·평가 사례 목록과 의도적 회색 시험의 KPI 집계 세부 기준, 관측 TTL/대표 결과, 초기 1·2·5와 비교할 가중치 조합·최종 선정 기준·동점 처리·우회 한도·시간 자료, 사람 판단 유지/승인 정책, 토큰/백업 보관기간이다. 이미 합의한 사진 보관·결과 이력 유지·초기 가중치·회색 후순위·KPI 성공 정의와 미정인 세부 조건을 구분한다. 해당 사례의 필수 정책이 없는 상황만 policy_unresolved로 드러내고 성공 데이터를 임의로 만들지 않는다.


2026-10-26 로컬 구현 보완: 작업 조회의 `reason_message`와 `result.reason_message`는 `analysis_result.reason_message`에 보존한 ROI 상세 실패 설명이다. 정상·대기·기존 결과 및 상세 설명이 없는 실행환경 오류는 null이다. 예외 원문·서버 경로는 넣지 않는다. `reason_code`는 기존 기계 분류를 유지한다. 실패 결과는 `publication_status=history_only`이며 도로 상태를 덮어쓰지 않는다. 화면은 작업 실패의 상세 문구를 우선 표시하고 null이면 reason_code별 문구를 사용한다. 도로 전체를 회색으로 덮는 정책 변경은 포함하지 않는다. DB 추가 마이그레이션 d4e5f6a7b8c9를 API 재시작 전에 적용한다.

2026-10-28 로컬 구현(DECISIONS §373): 사진 분석 한 번이 등록 팀 차량(중형·경형) 모두의 결과와 도로 상태를 기록한다. 요청·응답 형식은 그대로다. DB 추가 마이그레이션 e5f6a7b8c9d0(`analysis_job_vehicle` 표, 결과 유일성 작업·차량별)을 API 재시작 전에 적용한다. 작성 PC에서 API·임시 PostgreSQL 검사는 실행하지 못했다.

2026-10-29 로컬 구현(DECISIONS §382): 분석 결과에 SegFormer 기록을 함께 저장하고 §3.5로 조회한다. 기존 요청·응답 형식은 그대로다. DB 추가 마이그레이션 7c2d91e4a6b8(`analysis_result.segmentation_preview` JSONB, 기존 차량 분석·시나리오 이력의 통합 a7b8c9d0e1f2 다음)을 API 재시작 전에 적용한다. 이전 결과는 채우지 않는다.

2026-10-29 로컬 구현(DECISIONS §383): §2.2 도착지 촬영 요청 API 네 개를 더한다. 기존 사진·분석 API의 요청·응답은 그대로다. DB 추가 마이그레이션 bf8dfba43a6e(`capture_request` 표)를 7c2d91e4a6b8 다음에, API 재시작 전에 적용한다.

2026-10-30 구현(DECISIONS §395): 분석 결과에 폭 계산 근거를 함께 저장하고 §3.5a로 조회한다. 기존 요청·응답 형식은 그대로다. DB 추가 마이그레이션 209d16c24e17(`analysis_result.measurement_evidence` JSONB)을 bf8dfba43a6e 다음에, API 재시작 전에 적용한다. 이전 결과는 채우지 않으며 화면은 재분석 필요로 표시한다.

2026-10-30 구현(DECISIONS §396): SegFormer + DaCUP 설정 `cfg-segformer-b2-dacup-corridor-v1`과 §3.5b를 더한다. 기존 설정의 요청·응답과 계산은 그대로다. DB 추가 마이그레이션 b250c46c0794(설정 행, `analysis_result.obstacle_mask` JSONB)를 209d16c24e17 다음에 적용한다. 서버에 DaCUP 실행 자료를 넣기 전에는 화면 기본값을 바꾸지 않는다.

2026-11-05 구현(DECISIONS §410): §6 사람 판단 API 세 개와 `GET /roads/status`의 판단 연결을 더한다. 기존 API의 요청·응답 형식은 그대로다. DB 추가 마이그레이션 fa99c51b9ed0(`manual_judgment` 표, `road_status.active_manual_judgment_id`)을 c361d57d1805 다음에, API 재시작 전에 적용한다. #430의 통합 head와 수동 배포 절차는 [API README](../infra/api/README.md#신고별-관제-판단을-공용-서버에-연결할-때)를 따른다.

2026-11-05 작성·2026-11-10 part/infra 반영(DECISIONS §418, 이슈 #416): §2.2 촬영 요청 POST에 선택 필드 `road_segment_ids`를 더한다. 보내지 않으면 기존 요청·응답·재전송 비교가 그대로다. 회차 자원에는 같은 이름으로 돌려주며 보내지 않았으면 null이다. DB 추가 마이그레이션 e7c41a9d3b52(`capture_request.road_segment_ids` JSONB)를 8f31c74b6ea2 다음에, API 재시작 전에 적용한다. 이 마이그레이션도 dev에 들어가면 EC2 수동 배포 절차가 필요하다.
