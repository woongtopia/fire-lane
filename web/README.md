# web — 동명동 진입판정 지도

MapLibre GL JS 5 + deck.gl 9 (interleaved) + V-World.

## 실행

```bash
uv run python tools/serve.py        # 캐시 없는 개발 서버
# http://localhost:8000
```

기본 지도는 `/index.html`(또는 `/`), 경로 비교 발표는 `/demo.html`을 연다. 예를 들어 서버를 `8001` 포트로 실행하면 데모 주소는 `http://localhost:8001/demo.html`이다. 이전 기본 페이지의 `?demo=station-detour`는 데모를 실행하지 않는다.

데모는 **① 동명동 전체 도로**에서 시작한다. **기준 차량 · 폭 시연**에서 차종을 고르거나 전폭을 입력하면 동명동 소속(`in_emd === true`)인 현재 416구간의 비교색이 즉시 바뀐다. 주변 연결 도로를 포함한 원자료 1,281구간의 범례·통계와 구분한다. 슬라이더와 선택 차량 제원 복원 버튼도 제공한다.

이어서 **② 선택 경로 비교**를 누르면 같은 차량 폭과 출발·도착으로 일반 내비 방식과 소방차 우회 경로를 함께 보여 준다. 이 단계에서 폭을 바꾸면 비교색과 소방차 경로를 재계산하며 일반 내비는 거리 기준을 유지한다. 전체 도로 단계로 돌아가도 입력값을 유지한다. 대인센터 예시의 관제 가정은 경로 비교에서만 서쪽 차단·동쪽 폭 조건 확인으로 적용하며, 전체 도로의 폭 시연에는 적용하지 않는다.

도면 폭을 빈 통로로 가정한 발표 기능이며 실제 CCTV 분석·주차 장애물·회전 조건·노랑/회색 회피 가중치는 반영하지 않는다. 기본 GIS 판정·발행 데이터·golden은 그대로다. 다음 사진 연동은 관제실 사람이 장애물 유무를 확인하는 용도다. 이미지·촬영지점 매칭·촬영 시각을 받아 연결하며 수치 폭은 필수 입력이 아니다. 아직 사진은 연동하지 않았고 사진만으로 자동 통행 판정도 하지 않는다.

`index.html` 을 더블클릭하면 안 된다. `file://` 에서는 `fetch()` 가 CORS 로 막힌다.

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
| `js/data.js` | **이가연** | ★ 데이터 접근 단일 지점 |
| `js/layers/` | **이가연** | 레이어·판정 렌더링 |
| `js/icons/` | 공동 | 표지판 캔버스 그림 |
| `js/ui/` | 공동 | 범례·검색·테마·토글·미니맵 |
| `data/` | 생성물 | `publish_web.py` 산출. 손으로 고치지 말 것 |

현재 역할에 맞춰 CODEOWNERS를 개정했다. 사용자 문서 확인 뒤 main 릴리즈와 main→dev 동기화를 마쳤으며 새 파트의 생성·보호 상태는 MASTER §12-1a를 따른다. 조직 팀도 nav·roi·3d로 정리했으며 개인 계정 권한은 유지했다.

단순 UI 값은 `style.css`와 `config.js`에서 바꾼다. 이가연의 인수 범위에는 `js/data.js`·`js/layers/` 등 GIS 로직도 포함된다. 경로 데이터·후보 비교 변경은 우지혜와 계약을 확인한다. PR #187로 dev `97140a7`에 통합된 웹은 `route_vehicle.json`을 읽어 출발·도착의 단일 경로를 계산·표시한다. 새 ROI 반복 판정·후보 비교·같은 경로의 내비 전달은 잔여 작업이다. 현재 중형펌프차 고정 비용·접근 연결 미확인·방향 및 회전제한 미반영 범위는 `docs/MASTER.md` §20-5를 따른다. 예전 CV·관측 API를 제거한 뒤에도 이 지도는 정적 GIS 파일을 읽는다. 새 ROI 결과나 API가 연결된 것으로 표시하지 않는다.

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


## 모듈 구조 (2026-09-21)

2026-08-21의 지도 모듈 분리 이후 출발·도착과 경로 등을 추가했다. `app.js`는 두 진입점의 초기화 순서만 공유하며 로직을 합치지 않는다. 모듈 수의 정본은 `node tools/js_graph_check.mjs` 출력이다.

```
js/
  main.js            기본 GIS 진입점
  app.js             공통 부트스트랩. 순서만 정한다. 로직을 여기 쓰지 마라
  demo/              main · controller · route-comparison · route-overlay · minimap · vehicle-width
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
| `tests/web_tools.test.mjs` | Windows 경로와 실제 JS 모듈 검사 |

★ `node --check` 는 ES 모듈 문법 오류를 **못 잡는다**. `.js` 를 CommonJS 로
읽다 `export` 에서 실패하면 조용히 넘어간다(실측: `export const a=1;
const b={{{;` → 종료코드 0). 그래서 `js_graph_check` 가 `--input-type=module`
로 다시 본다. `node --check` 만 믿으면 검사가 죽은 채 초록불이 뜬다.
