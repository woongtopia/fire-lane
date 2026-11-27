# FireLane 웹 지도(GIS)

동명동 지도에서 소방차가 지나갈 길을 찾는 관제 화면이다. 출발지·신고 지점·차량을 고르면 도로를 4색(초록 통행 가능·노랑 주의·빨강 불가·회색 미확인)으로 칠하고 안전 경로를 안내한다.
CCTV를 누르면 근거 사진과 AI 추정 폭을 보고, 관제자가 통행 가능·불가를 고르면 경로를 다시 계산한다.

경로는 구간별 `실제 거리 × 상태 가중치(초록 1·노랑 2·회색 5)`의 합이 가장 작은 길이며 빨강은 제외한다. 표시 결과는 사진 안의 추정값이며 현장 통과를 보증하지 않는다. 지도는 MapLibre GL JS 5와 V-World·CARTO 배경 타일로 그리며, 빌드 도구 없이 ES 모듈을 그대로 읽는다.

## 실행

설치는 [루트 README의 빠른 시작](../README.md#빠른-시작)을 따른다. 저장소 루트에서 개발 서버를 켠다.

```powershell
uv run python tools/serve.py        # http://127.0.0.1:8000/
```

`index.html`을 더블클릭하면 `file://`에서 자료를 읽지 못하므로 항상 개발 서버로 연다. GitHub Pages처럼 분석 API가 없는 정적 서버에서는 사진 근거를 미연결로 두고 도면 폭으로 비교한다.
공통 API(DB·서버 사진)에 연결하는 방법은 [공통 DB 사진 API](DETAILS.md#선택-실행-공통-db-사진-api)에 있다.

### 로컬 사진 AI 실행

사진 AI는 GIS용 `.venv`와 별도인 Python 환경(torch·transformers)과 SegFormer B2 모델 폴더가 필요하다. AI API는 같은 PC(127.0.0.1) 접속만 받는다.

```powershell
$env:FIRE_LANE_SEGMENT_PYTHON = '<AI용 python.exe>'
$env:FIRE_LANE_SEGFORMER_MODEL = '<segformer-b2-cityscapes 모델 폴더>'
uv run python tools/serve.py 8000 --host 127.0.0.1
```

준비 상태는 `GET /api/local-segmentation/status`, 사진별 결과는 `GET /api/road-widths`로 확인한다. 모델 준비는 [로컬 사진 AI 분석](DETAILS.md#로컬-사진-ai-분석)을 따른다.

### 사진 등록과 로컬 저장

화면에는 사진 등록 버튼이 없다. 등록 사진은 `demo-road-photos.json`(사진↔도로)·`demo-photo-sites.json`(사진↔CCTV)과 `assets/demo/cctv/`의 가림 처리 JPEG으로 정해진다(18장·15구간).
공통 API에 연결하면 서버의 사진을 읽는다. 저장 방식과 분석 흐름은 [사진 등록과 로컬 저장](DETAILS.md#사진-등록과-로컬-저장)에 있다.

## 주요 기능

| 기능 | 한 줄 설명 | 자세히 |
|---|---|---|
| 도로색·안전 경로 | 선택 차량 전폭으로 전체 도로를 비교해 색과 경로를 갱신 | [실행·폭 비교](DETAILS.md#실행) |
| 가상 CCTV 보기 | simulation 시나리오의 가상 CCTV와 저장 사진 표시 | [가상 CCTV](DETAILS.md#시뮬레이션에서-설치한-가상-cctv-보기) |
| 관제자 판단·재검토 | 사진창의 통행 가능·불가 선택을 서버에 저장하고 경로에 반영 | [판단 저장](DETAILS.md#사진-통행-판단-저장과-출동-중-재검토) |
| 도착지 촬영·분석 | simulation은 도착지 150m 안 CCTV 촬영을, real은 등록 사진 분석을 요청해 도로색에 반영 | [공통 DB 사진 API](DETAILS.md#선택-실행-공통-db-사진-api) |
| 도착지 주변 CCTV | 경로 구간을 비추는 CCTV 목록과 한 화면 격자 | [관련 CCTV 찾기](DETAILS.md#추천-경로에서-관련-cctv-찾기) |
| 사진창 | CCTV 사진·상태·촬영 시각·AI 추정 폭 표시 | [마커에서 사진 보기](DETAILS.md#지도-마커에서-사진-보기) |
| 분할·측정선 | simulation 사진의 SegFormer 분할과 측정선, 사진 안 최소 폭 계산 | [분할과 측정선](DETAILS.md#사진별-분할과-측정선-확인) |
| 원룸·건물 검색 | 원룸·건물명·입주업체 검색과 건물 상세 | [원룸 검색](DETAILS.md#원룸-이름위치-검색) |
| 아파트 동별 안내 | 삼성·그랜드센트럴 24동의 접근 후보 경로 | [아파트 안내](DETAILS.md#아파트-동별-접근-안내) |
| 지도 표시·출동 모드 | 패널 접기·너비 조절, 출동 모드, 지형·스코프 가리기 | [지도 표시](DETAILS.md#지도-표시--출동-모드) |

## 파일 구성

| 위치 | 내용 |
|---|---|
| `index.html` · `style.css` · `config.js` | 화면 뼈대, 색·간격, 색상표·임계값 사본(정본은 `src/firelane/seg/params.py`) |
| `js/main.js` · `js/app.js` | 기본 GIS 진입점과 초기화 순서 |
| `js/data.js` · `js/layers/` · `js/ui/` | 자료 읽기, 지도 레이어, 패널·사진창·경로 화면 |
| `js/road-assessment/` · `js/demo/` | 차량 폭 비교, 사진 결과·관제 판단 공유 |
| `assets/` | 로고, 아이콘, 차량 그림, 가림 처리 CCTV 사진(`demo/cctv/`) |
| `data/` | `publish_web` 산출물. 손으로 고치지 않는다 |
| `demo-*.json` · `real-cctv-sites.geojson` | 등록 사진 목록, 팀 추가 CCTV 지점 |
| `workflow.html` · `playbook.html` · `proposal.html` | GitHub Pages용 협업 안내·기획서 |

## 검사

저장소 루트에서 실행한다. CI가 돌리는 전체 목록은 `.github/workflows/contract.yml`에 있다.

```bash
npm install --no-save jsdom                     # 부팅·화면 회귀에 필요(CI와 같은 방식)
node tools/js_graph_check.mjs                   # 문법·미해결 import·순환
node tools/web_boot_check.mjs                   # 실제 부팅
node --test tests/web_route.test.mjs tests/web_od_state.test.mjs tests/web_cctv_photos.test.mjs tests/web_ai_routing.test.mjs
uv run pytest -q tests/test_contract.py         # DOM id·데이터 파일 대조
```

## 더 읽기

- [상세 기록 (DETAILS)](DETAILS.md) — 기능별 동작과 변경 이력
- [루트 README](../README.md) — 프로젝트 소개와 빠른 시작
- [MASTER](../docs/MASTER.md) — 현재 코드·판정·운영
- [화면 설계서](../outputs/06_화면설계서.md) — 관제 화면 흐름
- [CONNECT](../docs/CONNECT.md) — 파트 간 주소·ID·호출 순서
