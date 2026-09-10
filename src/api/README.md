# src/api — 인프라 파트

FastAPI 조회 API와 관측 프레임 S3 파이프라인. 김재웅이 입력 API·⑥ 차량별 통행 판정·DB·PM·Infra·통합을 맡으며 백진욱의 CV 측정·마스킹·원본 파기 결과, 우지혜의 GIS 화면, 이가연의 경로 결과와 계약으로 연결한다. CV는 폭·오차·품질을 생산하고 차량 임계값과 판정 정책은 별도 단계에서 적용한다. 원설계 소요폭+(편향+k×σ)와 현재 코드의 차이는 `MASTER §19-1b`, 구현 과제는 `PLAN #87·#90`에 남는다. 기존 `@woongtopia/infra` 파트와 브랜치를 유지한다. 제품 요구는 `docs/PRD.md` FL-06·08·09, 세부 잔여 작업은 `docs/PLAN.md`를 본다.

★ **이 문서는 규약이 아니라 실행 안내다.** `src/firelane/README.md` 와 같은
성격이다. 버킷 구조 · 보존 기간 · 권한 방침의 정본은 `MASTER §12-8a` 이고,
남은 일은 `PLAN` 이 든다. 여기에 복사하지 않는다.

★ **아직 `MASTER §12-8a` 와 어긋나 있다.** 그 절은 "마스킹은 업로드 전에
끝난다 · 어느 버킷에도 미마스킹 프레임을 두지 않는다" 라고 적고 있고, 이
구현은 후처리 마스킹이다. **DECISIONS §115에서 적재 전 마스킹·로컬 원본 파기 방침을 이미 정했지만 구현 전환은 완료되지 않았다.** 아래는 현재 코드 실행 안내다. 차이를 해소하고 검수할 때까지 이 코드는 합성·승인된 데이터에만 쓴다. 현장 촬영본을 올리지 않는다. 정책 결정 대기와 코드 미전환을 구분한다.

---

## 1. 무엇이 어디에 있나

```
src/api/
  obsapi.py     조회 API. VERIFIED 마스킹본에만 presigned URL
  obs/
    keys.py     ★ S3 키 배치의 정본. 다른 어디에서도 키를 조립하지 않는다
    clock.py    시각. 시간대 없는 값이 저장물에 들어가지 못하게 한다
    frames.py   프레임 파일의 번호·크기·해시. S3 를 모른다
    ledger.py   관측점 대장(CSV) 읽기
    s3io.py     S3 객체 하나의 읽기·쓰기. 암호화·태그를 빠뜨릴 수 없게 한다
    locks.py    세션 잠금
    privacy.py  privacy report 서명·검증. **게시해도 되는가**의 판단
    intake.py   RAW 반입과 무결성 대조
    purge.py    미마스킹 원본 파기와 잔존 0건 확인
    publish.py  게시 기록의 조립과 재검증
    log.py      ★ 로깅·감사 정본
    raw_upload.py · process.py · upload.py · lock_admin.py · report_sign.py
                진입점(CLI). 인자 파싱만 하고 판단은 위 모듈이 한다
  mvp_demo.py   로컬 MVP 진입점(CLI). 장애물 하나 → 우회 경로
  decision/
    policy.py   차량 제원과 정책 계수. **계수 하나에 출처 하나**
    judge.py    ★ ⑥ 차량별 통행 판정의 정본. 근거 8종을 함께 낸다
  route/
    graph.py    web/data 산출물 → 통행 그래프. 비용은 GIS 가 발행한 값이다
    detour.py   Dijkstra · 장애물 주입 · 우회
  demo/
    history.py  측정 기록 보존 · 정책 재판정 · 계산 없는 이력 조회
    render.py   GeoJSON 과 자립 HTML 조립
    index.html  주입식 서식
src/contracts/
  decision.py   공통 Measurement · Decision · 측정 기록 검증
  route_graph.py 발행 그래프 입력 · manifest/차량 사본 대조
infra/
  raw_bucket_lifecycle.json   RAW 1일 만료 · multipart 정리 최후 안전망
  iam-policies.json           ★ 역할별 최소 권한의 정본. 코드와 대조된다
tests/
  test_obs_s3.py              moto 가짜 S3 위 전체 흐름 + 유지보수 강제자
  test_decision_judge.py      판정 규칙. 막는 쪽과 통과 쪽의 비대칭
  test_route_detour.py        장애물이 생기면 다른 길로 가는가
  test_mvp_demo.py            진입점 회귀. 없는 구간·NaN 폭·시간대 없는 시각
```

★ **모듈 하나에 책임 하나다.** 종전에는 `common.py` 564줄이 위의 일곱을
한꺼번에 했고, S3 키 배치가 네 모듈에 흩어져 `raw_manifest_key` 가 두 번
정의돼 있었다. 강제자 셋이 되돌아가는 것을 막는다 —
`test_s3_key_layout_has_exactly_one_source` ·
`test_modules_stay_small_enough_to_read` · `test_finalize_steps_are_named_functions`.

★ `src/api/` 는 `src/firelane/` 을 import 하지 않는다. 파트 간 접점은
`src/contracts/` 하나뿐이다(MASTER §19). 강제자는
`tests/test_obs_s3.py::test_api_package_does_not_import_firelane` 이다.

## 2. 공개 조건 — 문이 하나다

```
촬영 원본 → RAW 임시 버킷 → fetch → 마스킹·검증 → 마스킹본 게시
         → RAW 전량 삭제 → 잔존 0건 확인 → published/meta.json → API 공개
```

`masked/frames/` 에 파일이 올라간 것만으로는 공개되지 않는다.
`published/meta.json` 이 **유일한 READY 마커**이고, 다음을 전부 만족해야 쓰인다.

    privacy_status = VERIFIED
    raw_delete_status = DELETED
    raw_remaining_count = 0
    observed_at 에 시간대 오프셋이 있을 것
    마스킹·검증 버전과 세 가지 SHA-256

삭제나 검증이 실패하면 READY 를 쓰지 않으므로 API 에 나타나지 않는다.
`process/verification.json` · `process/raw-delete.json` · `published/meta.json`
은 최초 기록 뒤 덮어쓰지 않는 세션 종결 기록이다.

### 시간대는 하드 강제다

`observed_at` 은 `2026-09-01T14:00:00+09:00` 처럼 오프셋을 달고 저장된다.
CLI 입력은 KST 분 단위(`2026-09-01T14:00`)이고 변환은 `parse_observed_at()`
이 한다. **문이 셋이다** — 적재(`build_raw_manifest`) · 반입
(`load_raw_manifest`) · 공개(`_validate_published_meta`). 한 곳만 막으면 옛
객체가 다른 문으로 들어온다.

이유는 `contracts/vision.py::VisionResult._tz_aware` 다. 시간대가 없으면
관측 신선도가 9시간 어긋난 채 조용히 들어간다(MASTER §19).

## 3. S3 구조

```
s3://<raw-bucket>/obs/{obs_key}/{stamp}/raw/
  frames/0000.jpg …
  manifest.json                RAW 업로드 완료 마커. 마지막에 쓴다

s3://<masked-bucket>/obs/{obs_key}/{stamp}/
  masked/frames/0000.jpg …
  process/lock.json            실행 중에만 존재하는 조건부 세션 잠금
  process/verification.json
  process/raw-delete.json
  published/meta.json          ★ API 공개의 유일한 READY 마커
```

`obs_id` 의 `#` 은 S3·URL 에서 `_` 로 바꾼다. 세션 stamp 는 `YYYYMMDDTHHMM` 다.

## 4. 실행

```bash
uv sync --extra api          # boto3 · fastapi. 없으면 ImportError 다
uv run pytest tests/test_obs_s3.py -q
```

완료 판정선은 **31 passed** 다. 실제 AWS 계정·인증키·비용을 쓰지 않는다.

환경변수는 `.env.example` 의 마지막 블록을 `.env` 로 복사해 채운다.

```bash
# ① RAW 임시 업로드 (동영상이면 fps 생략 시 ffprobe 가 읽는다)
uv run --env-file .env fire-lane-obs-upload 답사/AZHT_2_1400.mp4 \
  --obs-id "DM-194227-283721-AZHT#2" --observed-at 2026-09-01T14:00

# ② 서버 분석용 반입
uv run --env-file .env fire-lane-obs fetch \
  --obs-id "DM-194227-283721-AZHT#2" --observed-at 2026-09-01T14:00 \
  --output work/AZHT_2_1400/raw

#    → 팀 분석·마스킹 프로그램이 work/AZHT_2_1400/masked/ 와
#      privacy_report.json 을 만든다. 로컬 서명은 fire-lane-obs-sign.

# ③ 검증본 게시 + RAW 삭제
uv run --env-file .env fire-lane-obs finalize work/AZHT_2_1400/masked/ \
  --obs-id "DM-194227-283721-AZHT#2" --observed-at 2026-09-01T14:00 \
  --privacy-report work/AZHT_2_1400/privacy_report.json

# ④ 조회 API
uv run --env-file .env uvicorn --app-dir src api.obsapi:app --reload
```

★ `uv run` 을 빼면 `command not found` 다. 진입점은 `.venv/bin/` 에 깔리고
그 폴더는 PATH 에 없다 — `fire-lane` 과 같은 이유다(README).

★ **단계를 건너뛰지 마라.** `finalize` 는 RAW manifest 가 있어야 돌고,
RAW 삭제가 끝나야 READY 를 쓴다. 순서가 자료구조로 잡혀 있다.

### 로컬 MVP — 장애물 우회

**S3·AWS·CV를 호출하지 않는 수동 연결 시연이다.** 저장소의 `web/data/`
산출물과 `sources.yaml`을 읽고 폭은 인자로 받는다. 사진·프레임은 받지
않는다. 자유입력 품질 사유는 제한된 코드로 바꿔 원문을 보존하지 않는다.
실측 성과나 적재 전 마스킹 전환의 완료 증거로 사용하지 않는다.

```bash
# 폭 1.8m -> blocked -> 우회 경로가 나온다
uv run python -m api.mvp_demo --seg-uid DM-192402-284287-JFYG \
  --width 1.8 --hard-width 3.2 --at-offset 12.0

# 폭 3.5m -> needs_cv(통과 보류) -> 경로는 그대로다
uv run python -m api.mvp_demo --seg-uid DM-192402-284287-JFYG --width 3.5

# 저장한 측정을 그대로 두고 정책만 바꿔 새 결과를 만든다
uv run python -m api.mvp_demo --replay "<이전 폴더>/decision.json" \
  --policy dynamic-v1 --out "<새 빈 폴더>"

# 계산과 대장 로드 없이 저장된 결과를 시간순으로 조회한다
uv run python -m api.mvp_demo --history "<실행 폴더들의 상위 폴더>"
```

마지막 줄이 찍는 `demo.html` 을 브라우저로 열면 원경로·우회경로·판정 근거가
보인다. 파일 하나에 데이터가 들어 있어 서버도 인터넷도 필요 없다.

기본 출력은 **실행마다 다른 OS 임시 폴더**다. 지정한 `--out`이 비어 있지
않으면 거절해 이전 결과를 보존한다. 저장소의 `.work/` 는 파이프라인 압축 해제
자리이고 `tools/tidy.py --yes` 가 정리 대상으로 들기 때문에 보관용으로
부적합하다. 남기려면 `--out` 을 준다.

생략한 `--hard-width`와 `--at-offset`은 null과 미확인 사유로 남긴다.
`--observed-at` 생략 시 입력을 받은 시각을 쓰고 `time_source=demo_clock`으로
표시한다. `--expires-at`을 제공하면 만료 시 unknown이며 재판정에서도
유효기한을 연장하지 않는다. 생략 시 임의 TTL을 만들지 않는다. 운영 관측의
유효기한 산출·게시 게이트 통합은 PLAN #87·#90에 남아 있다.

`decision.json`의 meta에 측정 기록·지문 기반 analysis_run_id·적용 정책과
차량·result_id/snapshot_id/route_id·부모 결과를 보존한다. 재판정은 원래
측정 기록을 재사용하고 결과 식별자를 새로 만든다. 로컬 파일 연결이며 CV
분석 실행 이력이나 운영 DB 스키마의 완성으로 보지 않는다. 기본 두 정책은
실측 k·편향·보류 범위가 없어 통과를 확정하지 않는다. 검증된 계수의 교체에
따른 판정 변화는 합성 단위 검사로 확인하며 실제 정확도와 구분한다.

그래프는 발행 파일 4개의 manifest 해시와 현재 차량 대장·발행 제원을
대조한다. 과거 비용 계산 당시의 정책 지문은 없어 `route_policy_ver=null`과
한계를 남긴다. 이 검사만으로 과거 비용의 생성 정책이 입증되지는 않는다.
접합 반경의 호환 사본과 생산자 단일화 잔여 범위는 MASTER §20-6을 따른다.

★ 출발지 기본값이 대인119안전센터인 이유는 **지산이 통행 불가 415구간을
빼면 3노드짜리 섬에 갇히기 때문이다.** 대인은 최대 성분(587노드)에 그대로
붙는다. 섬이면 CLI 가 최대 성분으로 옮기되 옮긴 거리를 경고로 남긴다
(지산 125m). `--from 지산` 으로 확인할 수 있다.

## 5. 로그

```bash
FIRE_LANE_LOG_LEVEL=DEBUG     # 기본 INFO
FIRE_LANE_LOG_FORMAT="..."    # 기본 "시각 레벨 로거 | 메시지"
```

두 층이다.

    firelane.obs.*        사람이 읽는 진행 상황. 실패 원인을 좁히는 데 쓴다
    firelane.obs.audit    ★ 기계가 읽는 사건. key=value 한 줄 = 한 사건

배포에서 `firelane.obs.audit` 만 따로 떼어 별도 로그 그룹으로 보내면
개인정보 파기 기록이 분리 보관된다. 제일 중요한 줄은 이것이다.

    obs.raw.deleted obs_id=... session=... deleted=6 remaining=0

**S3 의 `raw-delete.json` 은 성공했을 때만 쓰인다.** 실패·부분 진행의 유일한
흔적이 이 로그다. 파기 시각과 건수는 나중에 증명해야 하는 값이다.

★ 서명 · HMAC 키 · presigned URL 은 로그에 넣지 않는다. `log.redact()` 가
이름으로 가리고 `test_audit_never_leaks_secrets` 가 그것을 강제한다.
해시는 앞 12자만 남긴다.

★ **로그가 프로그램을 죽이지 않는다.** 팀 기계가 Windows(cp949)이고 로그가
한글인데 `—` 같은 기호는 cp949 에 없다. 실제로 RAW 파기 실패를 보고하려다
`UnicodeEncodeError` 로 죽었다. `test_log_messages_survive_cp949_console` 이
막는다.

## 6. AWS 준비

두 버킷 모두 — Block Public Access 전체 · Bucket owner enforced ·
기본 서버측 암호화 · 비 TLS 요청 거부 · 미완료 multipart 자동 중단.

```bash
aws s3api put-bucket-lifecycle-configuration \
  --bucket "$FIRE_LANE_S3_RAW_BUCKET" \
  --lifecycle-configuration file://infra/raw_bucket_lifecycle.json
```

배포 확인에서 `expire-firelane-raw-temp` 와
`abort-incomplete-firelane-raw-uploads` 가 **둘 다** 있는지 보고, 하나라도
없으면 배포를 중단한다.

★ lifecycle 은 최후의 안전망이지 SLA 가 아니다. S3 의 일수 기반 만료는
다음 UTC 자정으로 올림되고 비동기로 돈다 — `Days=1` 로 24시간 이내 물리
삭제가 보장되지 않는다. 정상 흐름에서는 `finalize` 가 먼저 지우고 잔존
0건을 확인한다.

### 역할을 넷으로 가른다

정본은 **`infra/iam-policies.json`** 이다. 여기 산문으로 옮겨 적지 않는다 —
설명은 검증되지 않고, 실제로 어긋나 있었다(조회 API 가 `ListObjectsV2` 를
부르는데 문서에는 `GetObject` 만 적혀 있어서 그대로 주면 죽는다).

    raw_uploader        RAW prefix Put/List · 세션 잠금 · 게시 마커 확인용 Get
    processing_worker   RAW Get/Delete(버전 포함) · List · masked Put · 잠금 해제
    read_api            masked 의 프레임·published meta Get + prefix 제한 ListBucket
    lock_admin          lock.json Get/Delete + lock-cleanup Put

★ **조회 API 역할에 RAW 버킷 권한 · Put · Delete 를 주지 않는다.**
프로젝트 데모라도 RAW 와 조회 API 에 같은 Access Key 를 쓰지 않는다.

강제자 `test_iam_policy_covers_every_s3_call` 이 코드가 부르는 S3 API 를
전부 찾아 이 파일의 Action 목록과 대조한다. 새 호출을 추가하면 정책도 같이
고쳐야 테스트가 통과한다.

## 7. 만료 잠금 정리

잠금은 15분이면 만료된다. 자동으로 탈취하지 않는다 — 운영자가 실행 로그와
`process/lock.json` 의 owner 를 확인한 뒤 부른다. 활성 잠금 · owner 불일치 ·
`--confirm` 없는 요청은 전부 거부한다.

```bash
uv run --env-file .env fire-lane-obs-lock \
  --obs-id "DM-194227-283721-AZHT#2" --observed-at 2026-09-01T14:00 \
  --owner "<lock.json 의 owner UUID>" --confirm
```

## 8. 아직 아닌 것

| 항목 | 상태 |
|---|---|
| 적재 전 마스킹 · 같은 실행 원본 파기 전환 | 방침은 MASTER §12-8a·DECISIONS §115에 확정. 코드 전환·검증은 PLAN #84~85 |
| API 인증 (JWT / IAM Authorizer) | 없음. 현장 데이터 전에 필수 |
| `contracts/vision.py` 의 `OBS_ID_RE` | `OBS-001` 형식이라 실물과 어긋난다 |
| `GET /obs/{obs_id}` 라우트 | MASTER §19-2 가 같은 URL 을 쓴다. 하나를 옮겨야 한다 |
| ★ **마스킹 프레임의 불변성** | **미해결.** 아래 참조 |
| 마스킹 모델 · 2차 검증기 | 이 묶음에 없다. CV 파트 |
| DB 연동 | 지금은 S3 JSON 이 감사 기록이다. MASTER §18-9 |

★ **불변성이 제일 무겁다.** `published/meta.json` 의 `masked_manifest_sha256`
은 게시 후 **한 번도 다시 대조되지 않는다.** 처리 역할의 `PutObject` 로
`masked/frames/*` 를 덮어쓰면 API 가 그 바이트를 그대로 내보낸다. 재현됨.
고치는 방향은 셋이다 — 프레임을 `IfNoneMatch="*"` 조건부 쓰기로 올리거나,
S3 체크섬·VersionId 를 verification receipt 에 묶고 READY 직전에 재대조하거나,
버킷 정책으로 덮어쓰기를 거부한다.

★ 아래 줄도 중요하다 — `privacy_report` 를 사람이 손으로 쓰는 것은
검증이 아니다. 운영 전에는 마스킹 모델과 **별도의** 서버 2차 검증기가 그
보고서를 만들고, verifier 만 KMS Sign, finalize 역할은 KMS Verify 만 갖도록
권한을 가른다.
