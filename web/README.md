# web — 동명동 진입판정 지도

MapLibre GL JS 5 + deck.gl 9 (interleaved) + V-World.

## 실행

```bash
uv run python tools/serve.py        # 캐시 없는 개발 서버
# http://localhost:8000
```

기본 지도는 `/index.html`(또는 `/`), 경로 비교 발표는 `/demo.html`을 연다. 예를 들어 서버를 `8001` 포트로 실행하면 데모 주소는 `http://localhost:8001/demo.html`이다. 이전 기본 페이지의 `?demo=station-detour`는 데모를 실행하지 않는다.

데모는 **① 전체 도로 폭 판정**에서 시작한다. **기준 차량 · 폭 시연**에서 차종을 고르거나 전폭을 입력하면 원본 지도와 같은 전체 도로(주변 연결 도로 포함, 현재 1,281구간)의 비교색이 즉시 바뀐다. 행정동 소속으로 표시 범위를 제한하지 않는다. 데모의 폭 비교색·집계와 원자료 판정 범례·통계는 구분한다. ▲/▼ 버튼은 0.5m씩, 슬라이더와 그 방향키는 고정된 0.2m 눈금으로 움직인다. 버튼으로 3.5m가 된 뒤 슬라이더 증가는 3.6→3.8→4.0m, 감소는 3.4m다. 선택 차량 제원 복원 버튼도 제공한다.

이어서 **② 선택 경로 비교**를 누르면 같은 차량 폭과 출발·도착으로 일반 내비 방식과 소방차 예상 경로를 함께 보여 준다. 두 단계 모두 현재 차량 통과선으로 비교하며 서쪽 차단·동쪽 허용 가정을 자동 적용하지 않는다. 폭을 줄여 통과 조건을 충족한 도로는 색과 경로 후보가 함께 바뀌며, 해당 길이 최단이면 다시 사용한다. 폭 부족일 때는 그 도로를 제외해 경로를 다시 찾는다. 일반 내비는 거리 기준을 유지하고 전체 도로 단계로 돌아가도 입력값을 유지한다. AI 비교를 끈 도면 폭 모드의 대인센터 예시는 기본 전폭 2.5m에서 두 경로 모두 서쪽 골목을 지나는 약 1,539.67m다.

**사진 AI 폭 비교**는 기본으로 켜진다. 등록 사진 7장과 연결 후보 도로 5개의 사진별 추정 폭을 각각 비교해 하나라도 부족하면 예상 경로에서 제외한다. 모두 유효하고 충분할 때만 시연 색을 표시하며 일부 실패·미완료는 미확인으로 제외한다. 라이브 API 또는 아래 기록 결과를 읽은 뒤 등록 사진이 없는 도로는 도면 폭을 사용한다. 두 근거를 읽지 못한 경우 도면 폭으로 자동 대체하지 않는다. 체크를 끄면 전체 도로를 도면 폭으로 비교한다. 결과와 차량 폭이 바뀌면 현재 화면·열린 도로 설명을 갱신한다.

이 색과 경로는 사진 분석 영역 안의 추정값으로 만든 시연이며 정식 통행 판정이 아니다. 차량 등 도로가 아닌 라벨을 통로에서 제외하지만 가려진 공간을 복원하거나 주차 차량 폭을 직접 빼는 방식은 아니다. 회전 조건·노랑/회색 회피 가중치·주차 보정과 독립 실측 검증은 미완료다. 기본 GIS 판정·발행 데이터·golden은 그대로다.

`index.html` 을 더블클릭하면 안 된다. `file://` 에서는 `fetch()` 가 CORS 로 막힌다.

### 로컬 사진 AI 실행

지도와 AI API를 같은 개발 폴더의 `tools/serve.py`로 실행한다. 별도로 검증하던 `fire-lane-demo`의 기능은 기존 `fire-lane` 변경과 합쳤으므로 이제 `fire-lane`에서 실행·수정한다. 폴더 통합은 Git 브랜치 병합이나 배포 완료를 뜻하지 않는다. 이미 모델과 Python 환경을 준비한 Windows PC에서는 다음처럼 기존 사용자 환경을 재사용한다.

```powershell
$flPython = Join-Path $env:LOCALAPPDATA 'FireLane\photo-ai-venv\Scripts\python.exe'
$env:FIRE_LANE_SEGMENT_PYTHON = $flPython
$env:FIRE_LANE_SEGFORMER_MODEL = Join-Path $env:LOCALAPPDATA 'FireLane\models\segformer-b0-cityscapes'
& $flPython .\tools\serve.py 8000 --host 127.0.0.1
# http://127.0.0.1:8000/demo.html
```

설치 위치가 다르면 두 환경변수를 실제 Python 실행 파일·모델 폴더로 지정한다. 모델 경로는 `--model-dir`로도 지정할 수 있다. 폭 계산에는 Node.js도 필요하며 PATH에 없으면 `FIRE_LANE_NODE`를 실행 파일 경로로 설정한다. 모델 파일은 시작할 때 고정 해시를 확인하고 실행 중 내려받지 않는다. `GET /api/local-segmentation/status`는 모델·Python 준비 여부, `GET /api/road-widths`는 사진별 분석 상태·근거를 확인한다. 모델 준비 응답만으로 7장 분석 성공을 판단하지 않는다.

로컬 데모는 미분석 사진의 분석을 시작하고 결과를 조회한다. 결과는 서버 메모리에 있으므로 서버를 다시 시작하면 다시 분석한다. `8000`의 위 서버는 지도와 분석 API를 함께 제공한다. AI API는 같은 PC의 loopback 접속만 허용하며 `--host 0.0.0.0` 공유 모드에서는 제공하지 않는다.

`5500` Live Server나 GitHub Pages에서는 최초 `/api/road-widths` 조회가 404인 경우에만 같은 페이지 경로의 `demo-road-widths.json`을 읽는다. 이 파일은 로컬 AI API의 사진별 결과를 저장한 시연 자료이며 `snapshot.kind=recorded_demo`와 `snapshot.captured_at`에 기록 종류·저장 시각을 남긴다. 저장 당시와 같은 결과·차량 폭·출발/도착으로 비교색과 예상 경로를 재현하며, 화면에는 기록 결과와 저장 시각을 표시한다. 분석을 다시 요청하거나 주기적으로 결과를 조회하지 않는다. 라이브 API가 있는 로컬에서는 해당 API를 우선 사용한다. 네트워크·권한·서버 오류나 유효하지 않은 기록 자료를 도면 폭 또는 이전 성공값으로 대체하지 않으며 미확인을 유지한다.

기록 결과의 산출 불가·분석 실패도 그대로 보존한다. 연결 사진 중 일부만 유효하면 `연결 사진 2장 중 1장 산출 불가`처럼 미확인 원인을 표시하고 해당 구간은 예상 경로에서 제외한다. 정적 시연은 AI의 재실행이나 현재 현장 상태 검증을 뜻하지 않는다.

## 데모 CCTV 사진

`demo.html`에서 경로 주변 CCTV 마커를 누르면 현장 사진이 바로 열린다. 같은 지점·제목별 대표 사진 한 장씩만 남겨 백서로224번길 접점 4장, 동계천로·백서로 교차로 1장, 장동로43번길 2장, 총 7장이다. 이전·다음 버튼, 촬영 방향 선택, 키보드 ←/→로 사진을 바꾼다. 사진 아래 +/− 버튼이나 마우스 휠로 100~400% 확대·축소하고 확대 후 드래그로 이동한다. `맞춤`은 화면에 맞는 크기로 돌아가며 사진을 바꾸면 확대·이동이 초기화된다. 실제 사진 왼쪽의 흰 원형 `i` 버튼으로 위치·촬영 정보 패널을 열고 닫는다. 이 버튼은 확대·이동·창 크기 변경에도 사진 위치를 따라간다. 별도 닫기 버튼 없이 사진 바깥 검은 여백 클릭 또는 Esc로 닫으며, 사진 이동 드래그는 닫기 동작으로 처리하지 않는다. 다른 CCTV와 원본 GIS는 기존 시설 정보창을 유지한다.

사진은 사용자가 제공한 팀원 촬영 자료(2026-09-23)이며 실제 CCTV 프레임이 아니다. 사용자의 공개 시연 요청에 따라 번호판·얼굴을 가린 JPEG 사본만 `assets/demo/cctv/`에 둔다. 원본은 복사하거나 업로드하지 않는다. 이 고정 시연 자산의 제공은 자동 업로드·개인정보 검수 시스템이 구현됐다는 뜻이 아니다.

`demo-photo-sites.json`이 사진과 고정 CCTV ID를 연결하는 목록이다. CCTV 주소·설치 좌표와 사진의 촬영 GPS·위치 오차를 구분해 보존한다. 촬영 위치는 GPS 추정이며 마커 위치와 동일한 카메라 촬영임을 뜻하지 않는다. 공개 JPEG에서는 위치 정보를 포함한 원본 EXIF와 숨은 축소판을 제거하고, 필요한 위치는 이 목록과 사진창에서 제공한다.

`demo-road-photos.json`은 AI 분석 사진과 GIS 도로의 연결 후보를 별도로 기록한다. 도로 호버에는 사진별 최소 추정 폭·분석 범위·최소 위치를 표시하며 여러 사진의 값을 도로 전체의 확정 최소 폭으로 합치지 않는다. CCTV·출발/도착 핀의 실제 아이콘 영역에서는 안내선을 가려 마커와 사진 클릭을 유지한다.

코드·목록·가림 처리 사진·`demo-road-widths.json` 기록 결과를 함께 커밋하면 GitHub Pages에서도 폴더 선택 없이 표시된다. 상대 주소를 사용하므로 저장소 및 `/dev/` 하위 배포에서도 동작한다. `tools/stage_dev_pages.py`는 사진 CSS·목록·기록 결과도 함께 복사하며, 화면에서 참조하는 파일이 빠졌으면 배포 준비를 중단한다. 실제 배포에는 해당 배포 브랜치 반영이 별도로 필요하다.

## CCTV 설치 지점 ID

`data/cctv.geojson`의 각 설치 지점에는 `properties.cctv_site_id`가 있다. 현재 104지점 모두 중복 없는 `CCTV-` + 32자리 식별자를 사용하며 원본·데모의 CCTV 정보창에는 ID를 표시하지 않는다. 사진을 연결할 때는 이 값을 그대로 전달한다. 한 지점에 여러 카메라가 있을 수 있으므로 개별 카메라 번호나 DB PK 생성 완료를 뜻하지 않는다.

ID는 `src/contracts/cctv.py`가 기존 집계와 같은 EPSG:4326 소수 6자리 좌표로 결정한다. 행 순서·설치연도·카메라 대수와 무관하게 유지한다. 6자리 기준 좌표를 정정하면 ID가 달라지므로 기존 사진·외부 참조의 이관을 확인해야 한다. 데모 현장 사진의 설치 지점 연결은 아래 목록을 사용한다. 개별 카메라 영상 식별과 실제 관측 결과 연동은 별도 작업이다.

기존 입력·계보가 준비된 경우 `uv run python -m firelane.publish_web --cctv-only`로 CCTV·`view.json`의 캐시 버전·웹 지문만 갱신한다. 다른 지도 산출물은 재생성하지 않으며 전용 부분 계보를 기록한다.

## 파일 구조

GIS·지도 주책임은 이가연이며 우지혜가 공통 경로·내비 인터페이스를 연결한다. 역할과 FL-01~FL-09 정본은 `docs/MASTER.md` §8 및 `docs/PRD.md`다. 파일 계층을 나눠 변경 지점을 분명히 한다.

기존 GIS는 **오창준의 GIS 데이터 기반 지도 시각화**와 **우지혜의 UI·사이드바 구현**을 바탕으로 함께 구축했다. 현재 역할은 앞으로의 개발·인수 책임이며, 오창준의 졸업 이후에도 기존 기여 이력을 보존한다. [기여 기록](../docs/MASTER.md#8-역할)을 따른다. 아래 파일 표와 CODEOWNERS는 현재 유지보수·검토 담당을 나타낸다.

| 파일 | 현재 담당 | 내용 |
|---|---|---|
| `index.html` | 공동 | 뼈대. 패널 마크업. 거의 안 바뀐다 |
| `style.css` | **@marscoolcat** | 색·간격·타이포·레이아웃 |
| `config.js` | **공동** | 색상표·임계값·마커 형상·카메라 |
| `js/main.js` | **이가연** | 기본 GIS 진입점 |
| `js/app.js` | **이가연** | 공통 부트스트랩. 초기화 순서만 |
| `demo.html` · `demo.css` · `js/demo/` | 공동 | 발표 전용 진입점·스타일·비교 표시. 기본 GIS에서 읽지 않음 |
| `js/segmentation-preview.js` · `js/segmentation-line.js` · `js/road-roi.js` · `js/road-minimum.js` | 공동 | 분할 마스크·측정선·연결 통로의 사진 폭 계산 |
| `js/data.js` | **이가연** | ★ 데이터 접근 단일 지점 |
| `js/layers/` | **이가연** | 레이어·판정 렌더링 |
| `js/icons/` | 공동 | 표지판 캔버스 그림 |
| `js/ui/` | 공동 | 범례·검색·테마·토글·미니맵 |
| `data/` | 생성물 | `publish_web.py` 산출. 손으로 고치지 말 것 |

현재 역할에 맞춰 CODEOWNERS를 개정했다. 사용자 문서 확인 뒤 main 릴리즈와 main→dev 동기화를 마쳤으며 새 파트의 생성·보호 상태는 MASTER §12-1a를 따른다. 조직 팀도 nav·roi·3d로 정리했으며 개인 계정 권한은 유지했다.

단순 UI 값은 `style.css`와 `config.js`에서 바꾼다. 이가연의 인수 범위에는 `js/data.js`·`js/layers/` 등 GIS 로직도 포함된다. 경로 데이터·후보 비교 변경은 우지혜와 계약을 확인한다. PR #187로 dev `97140a7`에 통합된 웹은 `route_vehicle.json`을 읽어 출발·도착의 단일 경로를 계산·표시한다. 새 ROI 반복 판정·후보 비교·같은 경로의 내비 전달은 잔여 작업이다. 현재 중형펌프차 고정 비용·접근 연결 미확인·방향 및 회전제한 미반영 범위는 `docs/MASTER.md` §20-5를 따른다. 기본 GIS는 정적 파일을 읽으며 사진 AI API는 위 로컬 데모에서만 사용한다. 이 API를 새 공통 서버·저장·정식 판정 연동으로 표시하지 않는다.

## 차량 아이콘과 제원

`assets/vehicles/`의 SVG는 북쪽을 향한 차량을 위에서 내려다본 투명 배경 아이콘이다. 파일별 차종은 다음과 같다.

| 파일 | 차종 |
|---|---|
| `pump.svg` | 펌프차 |
| `tanker.svg` | 물탱크차 |
| `ladder.svg` | 사다리차 |
| `rescue.svg` | 구조공작차 |
| `chemical.svg` | 화학·포 소방차 |
| `ambulance.svg` | 119 구급차 |

`profiles.json`의 치수는 공공 소방·조달 문서에서 모은 대표 제원이며 모든 차량에 공통인 규격이 아니다. 실제 운용에는 참여 소방서 차량의 길이·폭·높이·축거·회전반경·앞뒤 돌출 길이를 확인해야 한다. 폭 비교 시연은 회전 궤적·돌출부·높이 제한·노변 장애물·측정 오차·안전 여유를 포함한 실제 통행 검증을 대신하지 않는다.

제원 출처는 [소방청 소방차량 표준규격](https://www.nfa.go.kr/nfa/releaseinformation/0010/0001/), [강원 소방 건축 검토 지침의 차량 치수·회전반경](https://inje119.gwd.go.kr/egf/bp/board/article/download?fileSeq=1222463), [5톤 구조공작차 조달 제원](https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=R26BK01327034&bidPbancOrd=000&fileSeq=4&fileType=&prcmBsneSeCd=01), [소방서 설계의 펌프차·물탱크차·구급차 치수 사례](https://www.g2b.go.kr/pn/pnp/pnpe/UntyAtchFile/downloadFile.do?bidPbancNo=R26BK01452564&bidPbancOrd=000&fileSeq=2&fileType=&prcmBsneSeCd=03)다.

## 출동 모드 · 미니맵

`@marscoolcat` 기여(faf9774). 파일 분리 과정에서 새 구조로 옮겼다.

| 기능 | 위치 |
|---|---|
| 출동 모드 토글 · FAB 버튼 | `index.html` + `style.css` + `js/ui/toggles.js` |
| 미니맵 (줌 16↑ 표시, 뷰박스·현위치 동기화) | `js/ui/minimap.js` + `style.css` |
| 소화전 물결 (출동 모드에서만) | `js/layers/hydrants.js` |
| 출동 시 통과 구간 강조 · 나머지 흐림 | `js/layers/segments.js` + `config.js` |

조정값은 `config.js` 의 `dispatch` 와 `minimap` 에 있다.

```js
dispatch: { clearWidthScale: 1.6, dimAlpha: 102, pulseMs: 1200 }
minimap : { showFromZoom: 16 }
```

소화전 물결은 지면에 링이 퍼지고 그 위에 3D 기둥이 서는 구조다.
원본은 2D 원 마커 위에 그렸는데, 마커가 3D 로 바뀌면서 링만 지면에 남겼다.

## 값을 바꿀 때

판정 임계값(3.0 / 7.0 / 25.0)의 **정본은 `src/firelane/seg/params.py`** 다.
`config.js` 의 같은 숫자는 화면 설명용 사본이라 바꿔도 판정은 안 바뀐다.
파이프라인을 먼저 고치고 `config.js` 를 맞출 것.

## V-World 배경

`config.js` 의 `vworld.enabled` 를 `true` 로 바꾼다. 그 전에 V-World 에
서비스 URL(`http://localhost:8000`) 을 등록해야 한다. `&domain=` 이 등록 문자열과
정확히 같아야 타일이 나온다.

## 지형

`config.js` 의 `terrain.exaggeration` 으로 기복을 조절한다. 1.0 이 실제 비율이다.

**공개DEM 90m 를 8배 보간한 표현용 값이다.** 판정에는 쓰지 않는다.
90m 격자는 골목 20개를 한 픽셀로 덮으므로 구간별 경사 산출이 불가능하다.


## 모듈 구조 (2026-09-29)

2026-08-21의 지도 모듈 분리 이후 출발·도착과 경로 등을 추가했다. 현재 `web/js/`는 47개 모듈이다. `app.js`는 두 진입점의 초기화 순서만 공유하며 로직을 합치지 않는다. 모듈 수의 정본은 `node tools/js_graph_check.mjs` 출력이다.

```
js/
  main.js            기본 GIS 진입점
  app.js             공통 부트스트랩. 순서만 정한다. 로직을 여기 쓰지 마라
  demo/              main · controller · route-comparison · route-overlay · minimap · vehicle-width
                     cctv-photos · photo-zoom · road-widths
  segmentation-preview.js · segmentation-line.js · road-roi.js · road-minimum.js
  data.js            ★ 데이터 접근 단일 지점. 현재는 정적 GIS 파일 조회
  config-access.js   전역 CONFIG 를 만지는 유일한 곳
  state.js           공유 가변 상태. import 없음(그래프 뿌리)
  map.js  basemap.js  verdict.js  dom.js
  icons/   size · truck · ops119 · hydrant · cctv · odpin
  layers/  segments · mask · hydrants · markers · coverage · signs · poi · poles
  ui/      tooltip · od · route · places · legend · stats · minimap · theme
           toggles · vehicle · ortho-validation
```

다음 검사가 CI에서 실행된다:

| 도구 | 잡는 것 |
|---|---|
| `tools/js_graph_check.mjs` | ESM 문법 · 미해결 import · 순환 의존 |
| `tools/web_boot_check.mjs` | 실제 부팅. 모듈 최상단 부수효과 등 |
| `tests/test_contract.py` | DOM id · 토글 · 데이터 파일 · 도로명 호버 대조 |
| `tests/web_route.test.mjs` · `tests/web_od_state.test.mjs` | 도로 접합 · 부분 경로 · 실패 사유 · 출발·도착 선택 상태 |
| `tests/web_ai_routing.test.mjs` · `tests/web_road_widths.test.mjs` | 사진별 근거·실패·서버 단절과 예상 경로 갱신 |
| `tests/web_cctv_photos.test.mjs` · `tests/web_photo_zoom.test.mjs` · `tests/web_route_overlay.test.mjs` | 사진창·확대·여백 닫기·정보 버튼·마커와 안내선 |
| `tests/web_tools.test.mjs` | Windows 경로와 실제 JS 모듈 검사 |

★ `node --check` 는 ES 모듈 문법 오류를 **못 잡는다**. `.js` 를 CommonJS 로
읽다 `export` 에서 실패하면 조용히 넘어간다(실측: `export const a=1;
const b={{{;` → 종료코드 0). 그래서 `js_graph_check` 가 `--input-type=module`
로 다시 본다. `node --check` 만 믿으면 검사가 죽은 채 초록불이 뜬다.
