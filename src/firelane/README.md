# src/firelane — 데이터 파이프라인

김재웅은 신고별 관제 판단을 저장하는 서버 API와 테이블을 맡는다. 우지혜는 GIS에서 관제 판단을 입력·조회하고 같은 신고 링크로 복원해 경로에 반영한다. 발표 화면에는 안전 경로 하나와 거리를 표시한다. 이가연은 사진에서 통행폭을 추정하고 차량별 통행 여부와 근거를 제공한다. 차량 내비와 복수 경로 비교는 후속 범위다. [현재 역할](../../docs/MASTER.md#8-역할) · [제품 범위](../../docs/PRD.md#22-단계별-범위) · [남은 작업](../../docs/PLAN.md)

파일별 역할은 [MASTER §5-4](../../docs/MASTER.md#5-4-저장소-구조)를 따른다.
이 문서는 원천 데이터 실행·획득과 대장에 데이터를 추가하는 방법을 다룬다.

<details>
<summary>GIS 인수와 브랜치 정리 이력</summary>

당시 이가연의 인수 범위에는 GIS 원천·좌표·폭·차량별 판정·배치가, 우지혜의 범위에는 공통 경로·재탐색·후보 비교·내비가 포함됐다. 문서 검토·main 릴리즈와 dev 동기화 뒤 `part/roi`·`part/nav`·`part/3d`를 생성했고 이후 이전 네 part 브랜치를 정리했다. PR #187의 GIS 변경은 dev `97140a7`에 통합됐다. 현재 브랜치와 보호 설정은 [MASTER §12-1a](../../docs/MASTER.md#12-1a-예외와-회수)를 따른다.

</details>

## 원천 데이터 파이프라인

원천 데이터를 처리할 때 실제 자료 폴더를 지정한다. 개발 환경 설치나 기존 웹 확인과는 별도 작업이며, 없는 자료를 빈 폴더로 대신하지 않는다. 아래 경로는 실제 `raw` 상위 폴더로 바꾼다.

PowerShell:

```powershell
$env:FIRE_LANE_DATA = "<raw 상위 폴더 경로>"
Test-Path -LiteralPath $env:FIRE_LANE_DATA
```

Git Bash:

```bash
export FIRE_LANE_DATA="<raw 상위 폴더 경로>"
test -d "$FIRE_LANE_DATA"
```

폴더 존재 확인만으로 입력이 준비된 것은 아니다. [대장 등록 안내](#새-데이터를-추가할-때)와 실제 필요한 입력 파일을 확인한다. 다음 명령은 두 셸에서 공통으로 사용한다.

```
ingest → segments → streetlight → terrain → ortho → publish → 계약 테스트 → 지문 대조
```

```bash
uv run fire-lane --check          # 실행 없이 상태만
uv run fire-lane                  # 입력·덮어쓰기 범위를 확인한 뒤 전체 처리
uv run fire-lane --from segments  # 그 단계부터
uv run fire-lane --only publish
```

★ `uv run` 을 빼면 `command not found` 다. 진입점은 `.venv/bin/fire-lane` 에
설치되고 그 폴더는 PATH 에 없다. `uv sync` 가 editable 로 깔아주지만
**셸에 노출하지는 않는다** — 이것 때문에 파이프라인이 안 돌았고, 그 상태로
`golden.py check` 를 돌려 **통과했다.** 옛 산출물을 옛 지문과 비교한 것이라
아무것도 증명하지 않는다. 가장 위험한 종류의 초록불이다.

기존 전량 재실행 관찰은 약 285초이며 새 PC의 소요시간을 보장하지 않는다. **`processed`를 백업하지 않는 근거는 재생성 가능성이다.**
raw + 코드 + 대장이 있으면 결정론적으로 재생성된다.

**단계를 하나씩 손으로 치지 않는다.** 순서가 중요하고 빠뜨리기 쉽다.

★ **단계를 직접 부르지 않는다.** `python -m firelane.ingest` 는 돌기는 하나
`pipeline` 이 세우는 `FIRE_LANE_STAGE` 가 없어 계보가 빠진다.
`guards.warn_direct_call()` 이 그때 경고한다 — 막지는 않는다. 디버깅에는
필요하고, 정상 경로를 막으면 사람이 우회를 습관으로 만든다(MASTER §18-13).

    ingest → segments → streetlight → terrain → ortho → publish

상세는 `MASTER §14-2`. 게이트와 계층은 `MASTER §18` 이 정본이다.

## 데이터 계층

```
landing      SSD/landing/     다운로드 원본. 규칙 없음. ★ 백업 제외
raw          SSD/raw/         제공기관 10폴더. 절대 수정 안 함
norm         파일명·인코딩·확장자만 통일. 값은 안 바꾼다. 텍스트 14종 이관 완료
interim      탐색·대조 산출물. 대장에 없고 지워도 된다
processed    저장소 안. 4개만 커밋하고 나머지는 재생성
field        실측 원자료. ★ 재생성 불가. raw 와 같은 등급
_quarantine  대장에 없는 파일. 삭제하지 않고 격리
web/data     표출용. 커밋한다. 40MB 상한
scene3d/data/junction-display  GIS와 공유하는 표시 전용 교차부 면의 3D 생성 사본. 커밋한다
data/baseline  ★ 예외. 원본이 소실돼 재생성 불가가 된 산출물만 봉인
```

제공기관 폴더 — `juso` `its` `ngii` `vworld` `safety` `gjcity` `sbiz` `eais` `nsdi` `nfa`.
정본은 `sources.yaml` 의 `layers.raw.providers` 이고 `firelane.providers` 가 읽는다.
**같은 수치지형도라도 원천이 다르면 폴더가 다르다.**

계층 선언의 정본은 `sources.yaml` 의 `layers` 블록이고 경로 해석은
`src/firelane/paths.py` 다. 둘이 어긋나면 `datalog fsck` 가 잡는다.

### 획득과 검증 게이트

```bash
uv run python -m firelane.contract        대장 선언 ↔ raw 실물. ingest 앞에 선다
uv run python -m firelane.datalog check   대장 정합성
uv run python -m firelane.datalog fsck    계층 선언 ↔ 실물
```

획득은 여덟 단계인데 **한때 명령이 넷이었다.** 그중 `--prune-landing` 은 `--verify`
없이도 돈다 — 편입이 성공했다는 확인 없이 원본을 지운다. 그것이 소실이다.

```bash
uv run python tools/pull_data.py            관측만
uv run python tools/pull_data.py --yes       이관 → 편입 → 검증 → 사본삭제
                                             → 격리 → 판정 → norm 이관 → 정합
uv run python tools/pull_data.py --yes --all 위 + 파이프라인 + golden
```

★ **삭제는 검증에 매달려 있다.** `③ verify` 가 0 이 아니면 `④` 는 실행되지
않고 landing 원본이 그대로 남는다. 순서를 주석이 아니라 자료구조로 들고 있고
`tests/test_intake_rules.py` 의 `test_prune_needs_verify` 외 다섯이 그것을 강제한다 —
게이트를 뚫는 · None 을 0 으로 읽는 · 통과 경로를 막는 세 방향 전부 본다.

단계별로 손으로 치고 싶으면 `intake.py` · `acquire.py` 를 직접 쓴다.
pull_data 는 그 둘을 부를 뿐 판정을 다시 쓰지 않는다.

`contract.py` 가 보는 것 — 인코딩 · 컬럼 소실 · 건수 · zip 안 레이어 ·
**스코프 안 유효 건수(`scope_min`)**. 마지막 항목이 핵심이다. 소스 교체 때
소화전이 파싱은 되고 스코프에서 전멸해 `OK 0건` 으로 통과한 적이 있다.
조용한 0건이 제일 나쁘다.

**`raw` 를 저장소에 두지 않는다.** 심링크도 쓰지 않는다 — 심링크를 git 이
추적했다가 원본 수 GB 가 두 번 소실된 적이 있다.

계층 정책은 [MASTER §18](../../docs/MASTER.md#18-데이터-관리)와 `sources.yaml`의 `layers`를 따른다.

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
