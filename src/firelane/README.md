# src/firelane — 데이터 파이프라인

**새 업무 책임:** 이가연이 GIS 원천·좌표·폭·차량별 판정·배치를 인수하고 우지혜가 공통 경로·재탐색·후보 비교·내비를 맡는다. 문서 검토·main 릴리즈와 dev 동기화를 마치고 `part/roi`·`part/nav`·`part/3d`를 생성했다. 이후 사용자 지시로 이전 네 part 브랜치를 정리했다. 현재 브랜치·보호 설정은 `docs/MASTER.md` §12-1a를 따른다. PR #187의 GIS 변경은 dev `97140a7`에 통합됐다. 제품 요구는 `docs/PRD.md`, 현재 구현은 `docs/MASTER.md`, 인수·미정 사항은 `docs/PLAN.md`를 따른다. 아래는 기존 데이터 파이프라인 안내이며 새 ROI·경로 기능의 구현 완료를 뜻하지 않는다.

파일별 역할은 루트 `README.md` 의 **구조** 절이 든다. 이 문서는 **대장에
데이터를 추가하는 방법**이 본체다.

## 실행 — 진입점은 하나다

```bash
uv run fire-lane                  # 전량. ingest → … → publish → 계약 → 지문
uv run fire-lane --check          # 실행 없이 상태만
uv run fire-lane --from segments  # 그 단계부터
uv run fire-lane --only publish
```

★ **`uv run` 을 빼면 `command not found` 다.** 진입점은 `.venv/bin/fire-lane`
에 설치되고 그 폴더는 PATH 에 없다.

★ **단계를 직접 부르지 않는다.** `python -m firelane.ingest` 는 돌기는 하나
`pipeline` 이 세우는 `FIRE_LANE_STAGE` 가 없어 계보가 빠진다.
`guards.warn_direct_call()` 이 그때 경고한다 — 막지는 않는다. 디버깅에는
필요하고, 정상 경로를 막으면 사람이 우회를 습관으로 만든다(MASTER §18-13).

    ingest → segments → streetlight → terrain → ortho → publish

상세는 `MASTER §14-2`. 게이트와 계층은 `MASTER §18` 이 정본이다.

## 새 데이터를 추가할 때

**코드를 고치지 않는다. `sources.yaml` 에 항목을 추가한다.**

```yaml
  새키:
    what: 한 줄 설명
    kind: shp_zip | shp_zip_multi | shp_dir | csv_points | csv_points_in_zip
        | dbf_in_zip | json_points | csv_table | csv_table_multi
        | raw_only
    scope: jngj-donggu           # 공간 범위. 전국이면 kr
    updated: '2026-08-09'        # ★ 데이터 갱신일이지 다운로드일이 아니다
    stem: safety_cctv_jngj       # 파일명 어간. ext 와 합쳐 실물을 찾는다
    ext: [csv]
    feeds: [data/processed/cctv_5186.gpkg]   # 무엇을 먹이나
    feeds_note: '[]'
    layer: XXX.shp               # zip 안의 레이어 (shp 계열만)
    crs_native: EPSG:5179        # ★ probe.py crs 로 검증한 실제값
    encoding: cp949 | utf-8
    x_col: 경도                  # csv 계열만
    y_col: 위도
    schema: {columns: [컬럼명]}  # 실물의 컬럼 또는 layers 구조
    contract: {rows: 5002}       # 같음. 건수·컬럼 계약
    feeds_why: 왜 이것을 먹이나   # feeds 가 비어 있으면 사유를 여기 적는다
    note: 믿으면 안 되는 것
```

원천 항목 검사의 정본은 `ledger.py`의 `check_entry()`다. 공통 필드는
`what` · `scope` · `updated` · `kind` · `schema` · `feeds`이며,
`raw_only`는 ingest가 구조를 읽지 않으므로 `schema`를 요구하지 않는다.
실물 조회에는 `stem` 또는 `stems`와 파일 확장자가 필요하고 `files`는 예외다.
텍스트 형식에는 `encoding`, ingest가 공간 형식으로 읽는 입력에는
`crs_native`가 필요하다. 표·문서에 검사 통과용 좌표계를 넣지 않는다.
`raw_only`인 정사영상·DEM처럼 별도 공간 처리를 하는 자료의 좌표계와
`note`의 명시·추정 근거는 보존한다.

`provider` · `acquired` · `license`는 2026-08-30 대장 개편에서 제거된 필드이고,
`vintage` 대신 `updated`, `crs` 대신 `crs_native`를 사용한다. 제거된 필드를
검사 통과용으로 복원하지 않는다. 출처·취득 근거·이용 조건은 기존 `note`와
취득 기록에서 확인하며, 대장 검사 통과는 이용 허가나 정확도 검증을 뜻하지 않는다.

★ 이 예시는 2026-09-01 에 실물 41개와 맞췄다. 그전까지 `desc` `file`
`crs` `url` `license` `retrieved` 를 들고 있었는데 **실제로 그 여섯을 쓰는
항목이 0건**이었고, 그 예시를 보고 대장 초안을 쓰면 어긋났다.
`tests/test_doc_fsck.py::test_ledger_schema_doc_matches_reality` 가 지킨다.

`uv run python -m firelane.datalog check`는 같은 원천 스키마 검사를 사용하고,
산출물의 `inputs` 참조·필수 설명·`consumers` 키·선언 파일 존재도 검사한다.
`consumers: []`는 아직 소비자가 없다는 뜻으로 허용한다. `inputs: []`는 저장소 밖 원천(관리카드 PDF 등)에서 사람이 옮겨 적은 산출물에만 허용하며, 그때는 `external_source`에 그 원천을 적어야 한다(없으면 누락으로 실패). `verified: false`는
미검증 경고로 유지하며, 이 명령은 자료나 산출물을 생성·수정하지 않는다.

위 예시는 재취득하는 원천 데이터용이다. `data/field/`의 수동 판독·조사 기록·수집 서식은 기존 `sources.yaml`의 `outputs`, 관련 자료의 `note`, `layers.field.caveats`에서 용도와 검증 상태를 기록한다. 입력 계보가 확인된 산출물은 `outputs`에 연결하되, 작성자·입력이 미확인인 빈 서식에 가짜 계보를 붙이지 않는다. 헤더만 있는 서식은 측정 자료가 아니며, 과거 조사 기록은 현재 제원·판정의 정본으로 간주하지 않는다.

### `kind` — 정본은 `ingest.py` 의 `build()` 다

| kind | 무엇 |
|---|---|
| `shp_zip` | zip 안 SHP 한 장 |
| `shp_zip_multi` | 도엽 여러 zip 을 병합 |
| `shp_dir` | 중첩 zip → 도엽 묶음. `ngii1k.py` 가 파싱한다 |
| `csv_points` | 위경도 컬럼이 있는 CSV |
| `csv_points_in_zip` | zip 안 대용량 CSV. 청크로 읽는다 |
| `dbf_in_zip` | 지오메트리 없는 DBF (회전제한) |
| `json_points` | 표준데이터 JSON. CSV 로 오다 바뀌는 경우 |
| `csv_table` | 좌표 없는 표. 그대로 복사 |
| `csv_table_multi` | 좌표 없는 표 여러 판. 이어붙인다. 컬럼이 다르면 FAIL · `_src` 에 원본 파일명 |
| `raw_only` | 읽지 않는다. 존재만 기록(SKIP) |

`prep`도 `raw_only`는 정규화하지 않는다. 건축물대장 JSON처럼 보관·대조만
하는 텍스트는 raw에 보존한다. 공통 ingest의 표로 편입할 때는 해당 형식의
핸들러와 구조 검사를 연결한 뒤 kind를 변경한다. 건물명 보충처럼 별도 조회기가
직접 읽는 경우에는 feeds와 자체 구조·주소 검사를 명시한다.
정규명 `.json`의 landing → raw 반입은 지원한다.

**새 형식이면 핸들러를 먼저 추가하고 대장을 쓴다.** 목록 밖의 `kind` 는
`unknown kind` 로 FAIL 한다.

★ 별칭이 넷 살아 있다 — `ngii1k` · `ngii_1k` 는 `shp_dir` 의 옛 이름이고
`csv_point` 는 `csv_points` 의 오타판이다. 2026-08-13 에 `kind: csv_point`
가 핸들러 이름(`csv_points`)과 달라 `streetlight` 가 두 겹으로 막혀 있던
사고가 있었고, 그때 받아주기로 한 것이다. **새 대장 항목에는 쓰지 않는다.**
`tests/test_guards.py::test_ingest_kinds_are_documented` 가 이 표를 지킨다.

## 파일 명명 규칙

`data/raw/`에 새 파일을 넣을 때는 반드시 이 형식이다.

```
{기관}_{데이터}_{범위}_{기준일}.{zip|csv}
예) juso_road_geom_jngj_20260701.zip
    safety_cctv_jngj_20260630.csv
```

한글·공백·괄호·대문자 금지, CSV는 UTF-8.
제공기관 폴더와 계층 규칙은 `docs/MASTER.md` §18-1 · §18-2 가 정본이다.

★ **이 규칙은 `raw` 전용이다.** 계층마다 `sources.yaml` 의 `layers.<계층>.naming`
이 정본이고, `landing` · `interim` · `field` · `processed` 는 `null`(규칙 없음)
이다. `norm` 은 별도 규칙을 갖는다.

## 규칙

1. **`data/raw`는 불변.** 어떤 코드도 여기에 쓰지 않는다.
2. **좌표계는 정의(`set_crs`) 후 변환(`to_crs`).** 순서 바뀌면 전부 어긋난다.
3. **거리·면적·버퍼는 `*_5186.gpkg`로.** 4326에서 `buffer(3)`은 반경 330km 원이다.
4. **실행 기록은 `data/processed/_manifest.json`에 자동 축적된다.** 원본 SHA-256 포함.
