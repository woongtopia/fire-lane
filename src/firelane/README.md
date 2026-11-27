# 데이터 파이프라인 (src/firelane)

공공 원천 데이터(도로·건물·CCTV·지형 등)를 읽어 도로 구간·폭·판정을 만들고 GIS 화면용 `web/data`로 발행한다.
어떤 원천을 쓰는지는 코드가 아니라 데이터 대장 [`sources.yaml`](../../sources.yaml)이 정한다.
담당과 브랜치는 [MASTER §8](../../docs/MASTER.md#8-역할)·§12, 파일별 역할은 [MASTER §5-4](../../docs/MASTER.md#5-4-저장소-구조)를 따른다.

## 실행

원천 자료(`raw`) 상위 폴더를 지정한 뒤 저장소 루트에서 실행한다. `uv run`을 빼면 진입점을 찾지 못한다.

```bash
export FIRE_LANE_DATA="<raw 상위 폴더 경로>"   # PowerShell: $env:FIRE_LANE_DATA = "<raw 상위 폴더 경로>"
uv run fire-lane --check          # 실행 없이 상태만
uv run fire-lane                  # 입력·덮어쓰기 범위를 확인한 뒤 전체 처리
uv run fire-lane --from segments  # 그 단계부터
uv run python -m firelane.datalog check   # 대장 정합성
```

단계는 `ingest → segments → streetlight → terrain → ortho → publish` 순서로 한 명령에서 돌며, 단계 모듈을 직접 부르면 계보가 빠진다. 없는 자료를 빈 폴더로 대신하지 않는다. 원천 받기(`tools/pull_data.py`)와 검증 게이트는 [획득과 검증 게이트](DETAILS.md#획득과-검증-게이트)에 있다.

| 알아야 할 것 | 자세히 |
|---|---|
| 단계 순서·직접 호출 금지 이유 | [원천 데이터 파이프라인](DETAILS.md#원천-데이터-파이프라인) |
| `raw`·`norm`·`processed`·`field` 등 데이터 계층 | [데이터 계층](DETAILS.md#데이터-계층) |
| `raw` 파일 이름 형식·좌표계·불변 원본 등 지킬 것 | [파일 명명 규칙](DETAILS.md#파일-명명-규칙) · [규칙](DETAILS.md#규칙) |

## 새 데이터를 추가할 때

코드를 고치지 않고 `sources.yaml`에 항목을 추가한다. 필수 필드 검사는 `ledger.py`의 `check_entry()`가 정본이다. 필드 설명은 [상세 기록](DETAILS.md#새-데이터를-추가할-때)에 있다.
`kind`의 정본은 `ingest.py`의 `build()`이며, 아래 표 밖의 `kind`는 `unknown kind`로 실패한다.

```yaml
  새키:
    what: 한 줄 설명
    kind: shp_zip | shp_zip_multi | shp_dir | csv_points | csv_points_in_zip
        | dbf_in_zip | json_points | csv_table | csv_table_multi
        | raw_only
    scope: jngj-donggu           # 공간 범위. 전국이면 kr
    updated: '2026-08-09'        # 데이터 갱신일이지 다운로드일이 아니다
    stem: safety_cctv_jngj       # 파일명 어간. ext 와 합쳐 실물을 찾는다
    ext: [csv]
    feeds: [data/processed/cctv_5186.gpkg]   # 무엇을 먹이나
    feeds_note: '[]'
    layer: XXX.shp               # zip 안의 레이어 (shp 계열만)
    crs_native: EPSG:5179        # probe.py crs 로 검증한 실제값
    encoding: cp949 | utf-8
    x_col: 경도                  # csv 계열만
    y_col: 위도
    schema: {columns: [컬럼명]}  # 실물의 컬럼 또는 layers 구조
    contract: {rows: 5002}       # 같음. 건수·컬럼 계약
    feeds_why: 왜 이것을 먹이나   # feeds 가 비어 있으면 사유를 여기 적는다
    note: 믿으면 안 되는 것
```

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

## 더 읽기

- [상세 기록](DETAILS.md) — 획득 단계, 계층 정책, 필드 검사 규칙, `kind` 별칭과 사고 이력
- [MASTER §14-2](../../docs/MASTER.md#14-2-파이프라인은-한-명령이다) · [MASTER §18 데이터 관리](../../docs/MASTER.md#18-데이터-관리) — 파이프라인과 계층의 정본 · [루트 README](../../README.md)
