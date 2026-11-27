# FireLane 3D 가상환경

동명동 GIS 자료로 만든 3D 장면에 차량·장애물을 놓고 가상 CCTV로 촬영하는 화면이다.
같은 조건을 반복해 사진 AI의 폭 측정, GIS 도로색, 안전 경로가 기대대로 나오는지 검증한다.
가상 촬영은 실제 CCTV 영상이 아니며, 여기서 얻은 수치를 현실 성능으로 주장하지 않는다.
Three.js 0.186.0(CDN)으로 그리며 빌드 도구 없이 ES 모듈을 그대로 읽는다.

## 실행

Python 3.12·uv, Node.js 22 이상, WebGL 브라우저, 인터넷 연결(Three.js CDN)이 필요하다.
설치는 [루트 README의 빠른 시작](../README.md#빠른-시작)을 따르고 저장소 루트에서 실행한다.

```powershell
uv sync --locked --all-extras
uv run --locked python tools/serve.py --scene3d 8011
```

[3D 통합 화면](http://127.0.0.1:8011/scene3d/integrated/)을 연다. 서버 터미널은 켜 두고 `Ctrl+C`로 끈다.
서버는 시작 전에 `tools/prepare_scene3d.py`로 확장 자료를 검사하고, `tools/build_scene_version.mjs`로 장면 버전 파일을 준비한다.
HTML 파일을 직접 더블클릭하지 않는다. 같은 포트에 다른 서버가 있으면 `serve.py`가 이유를 알려 준다.

| 화면 | 주소(8011 기준) |
|---|---|
| 도로·건물·GCTV·차량 통합 화면 | `/scene3d/integrated/` |
| 도로·건물 검토 | `/scene3d/gis/` |
| GCTV 가상 시점 | `/scene3d/cctv/` |
| 차량 모델 미리보기 · 독립 차량 시험 | `/scene3d/vehicles/` · `/scene3d/vehicles/playground/` |
| 합성 장면 편집기(로컬 전용) | `/scene3d/?mode=fixture` |

촬영 파일은 서버를 켠 PC에 저장된다. Windows 기본 위치는 `%USERPROFILE%\Virtual_Environment_Image`이고,
다른 위치나 Linux에서는 `--capture-dir <저장소 밖 절대 경로>`를 붙인다.
공통 API에 사진을 등록·분석하려면 [공통 API 실행](../infra/api/README.md#실행)을 따른다.

## 주요 기능

| 기능 | 한 줄 설명 | 자세히 |
|---|---|---|
| 차량·장애물 배치 | 소방차 3종·일반차량·정육면체를 도로 위에 놓고 이동·회전·삭제·되돌리기 | [로컬 시연 준비](DETAILS.md#3d-로컬-시연-준비) |
| 가상 CCTV 설치·촬영 | CCTV를 도로에 설치하고 1920×1080 PNG·도로 마스크·조건 JSON을 저장 | [촬영 저장](../docs/MASTER.md#21-5a-통합-화면의-객체-도구와-로컬-촬영-저장) |
| 시간대·날씨·고장 | 아침~밤, 맑음~눈·안개, CCTV 고장·오염을 시험 조건으로 적용 | [시간대·날씨](../docs/MASTER.md#21-5c-시간대그림자날씨와-gis-가로등) |
| 시나리오 저장·불러오기 | 장면을 공통 API나 파일로 보관하고 GIS와 같은 시나리오를 사용 | [시나리오 흐름](../docs/CONNECT.md#simulation-scenario-flow) |
| 사진 등록·분석 요청 | 저장한 촬영을 공통 API에 올리고 분석 결과·도로 상태를 확인 | [공통 API 연결](../docs/MASTER.md#21-5d-저장한-3d-사진의-공통-api-연결) |
| GIS 자동 촬영 | GIS가 고른 CCTV·도로를 촬영·등록·분석하고 회차 결과를 보고 | [자동 촬영](DETAILS.md#cctv-id-목록으로-3d-자동-촬영사진-등록) |
| GIS에 지금 화면 전달 | 경로 밖 CCTV의 현재 화면을 GIS 사진창에 보기 전용으로 전송 | [실시간 보기](../docs/CONNECT.md#live-view-flow) |
| 합성 장면 편집기 | 합성 자료로 편집·배치 검사를 확인하는 로컬 화면 | [편집 앱 골격](DETAILS.md#3d-편집-앱-골격-합성-시험) |
| 자료 재생성 | 기준 장면·카메라·차량 모델을 의도적으로 다시 만들 때의 순서 | [자료 재생성](DETAILS.md#자료-재생성) |

## 파일 구성

| 위치 | 내용 |
|---|---|
| `integrated/` | 통합 화면, 시나리오 보관함, 자동 촬영·분석 요청 |
| `vehicles/` | 차량·소방차 모델 생성기, `playground/`(통합 화면이 함께 쓰는 차량 조작 진입점) |
| `gis/` | 도로·건물 장면 생성기와 검토 화면, 외관·외벽 표현 |
| `cctv/` | GCTV·가상 CCTV 시점, 촬영·사진 등록 |
| `lighting/` · `weather/` · `view/` | 시간대·가로등, 날씨·노면, 시점 조작 |
| `index.html` · `app/` · `core/` · `fixtures/` | 합성 장면 편집기와 공용 배치·이력 코드, 합성 시험 장면 |
| `data/` | 건물대장 사본·가로등·교차부 생성 자료 |

## 검사

저장소 루트에서 실행한다. 일부 화면 검사는 jsdom이 필요하다(`npm install --no-save jsdom`).

```powershell
node tools/js_graph_check.mjs scene3d
node --test tests/scene3d_scene_package.test.mjs tests/scene3d_placement.test.mjs tests/scene3d_view_fault.test.mjs tests/scene3d_numeric.test.mjs
$tests3d = Get-ChildItem -LiteralPath 'scene3d/gis', 'scene3d/cctv', 'scene3d/vehicles/playground', 'scene3d/integrated', 'scene3d/view', 'scene3d/lighting' -Filter '*.test.mjs' -File
node --test $tests3d.FullName
uv run --locked python -m unittest discover -s scene3d/gis -p 'test_*.py'
```

자동 검사 통과는 브라우저 시연·현장 검증과 별개다. WebGL 화면은 브라우저에서 직접 확인한다.

## 더 읽기

- [상세 기록 (DETAILS)](DETAILS.md) — 기능별 동작과 변경 이력
- [루트 README](../README.md) — 프로젝트 소개와 빠른 시작
- [MASTER §21 3D 로컬 검토 화면](../docs/MASTER.md#21-3d-로컬-검토-화면) — 현재 구현·출처·임시값
- [화면 설계서](../outputs/06_화면설계서.md) — 공동 가상환경 화면(UI-05)
- [CONNECT](../docs/CONNECT.md) — 3D·GIS·API 연결 주소와 호출 순서
