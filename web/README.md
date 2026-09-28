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

도면 폭을 빈 통로로 가정한 발표 기능이며 실제 CCTV 분석·주차 장애물·회전 조건·노랑/회색 회피 가중치는 반영하지 않는다. 기본 GIS 판정·발행 데이터·golden은 그대로다. 다음 사진 연동은 관제실 사람이 장애물 유무를 확인하는 용도다. 이미지·촬영지점 매칭·촬영 시각을 받아 연결하며 수치 폭은 필수 입력이 아니다. 이 발표 데모에는 아직 관제 사진을 연동하지 않았고 사진만으로 자동 통행 판정도 하지 않는다. 아래의 로컬 사진 AI 분석은 별도 검토 기능이며, 그 결과를 이 데모의 색상·경로에 자동 반영하지 않는다.

`index.html` 을 더블클릭하면 안 된다. `file://` 에서는 `fetch()` 가 CORS 로 막힌다.

## 로컬 사진 AI 분석

Windows 저장소 루트에서 기존 가상환경으로 실행한다.

```powershell
.venv\Scripts\python.exe tools\serve.py 8000 --host 127.0.0.1
```

서버 코드를 갱신했다면 실행 중인 터미널에서 `Ctrl+C`로 종료한 뒤 위 명령으로 다시 켠다. `(캐시 없음)`은 정상 안내이며, 서버 터미널을 켜 둔 채 브라우저를 사용한다.

1. [기본 GIS](http://127.0.0.1:8000/) 왼쪽 메뉴에서 **사진 AI 분석**을 누르고 사진이 바라보는 도로 후보를 선택·확인한다. 분석 화면의 **기본 지도**로 돌아갈 수 있다. [도로 후보가 지정된 바로가기](http://127.0.0.1:8000/?roi-photo=1&road=DM-193327-283490-U9HZ)도 유지하며 URL의 `road`는 예시일 뿐 촬영 위치를 확정하지 않는다. 메뉴는 현재 서버의 주소·포트를 그대로 사용한다. 8001은 같은 개발 코드를 확인했던 테스트 포트이며 별도 시스템이 아니다.
2. **이 컴퓨터에서 사진 열기**로 촬영 원본을 선택한다. JPEG·MPO·PNG·WebP를 지원하며 PNG로 미리 변환할 필요가 없다. 40 MiB·4,000만 픽셀 이하 한 장을 사용한다.
3. **AI로 분석하기**를 누른다. SegFormer 분할 결과를 사진에 자동 연결하고 도로 경계, 7개 측정선, 연결된 통로 후보를 초안으로 만든다. 첫 실행은 모델을 읽는 시간이 추가된다.
4. **AI가 자동으로 찾은 통로 · 미확인 초안** 표에서 측정선별 비율과 GIS 기준의 조건부 폭을 확인한다. 대표선은 검토를 시작할 위치이며 전체 최소 폭이 아니다. 후보가 모호하거나 GIS 폭이 없으면 해당 값은 미산출로 남긴다.
5. **사진에서 경계·통로 확인하기**로 원본과 대조한다. 경계가 잘못 잡혔다면 모서리를 수정하고, 차도 전체 경계와 선택한 통로를 직접 확인한다. **분석 결과 JSON 저장**은 나중에 다시 열어볼 때 선택해서 사용한다.

사진·GIS 기준 폭 → 도로·장애물 분할 → 경계·연결 통로 초안 → 검토 후 픽셀 비율 환산까지 로컬에서 연결했다. 주차·소방차 보정과 통행 판정, GIS·경로 결과 반영은 후속 단계다. 기본 기준 폭은 GIS이며 같은 측정 위치의 실측값은 선택 비교에 사용한다(DECISIONS §170). 차량 유형 선택은 필수가 아니다.

사진은 브라우저에서 열고, 분석 버튼을 누를 때 같은 컴퓨터의 `POST /api/local-segmentation`으로 파일 바이트를 보낸다. 서버와 추론 작업자는 메모리에서만 처리하며 외부 전송·사진 파일 저장·DB 등록·원본 수정은 하지 않는다. 결과 JSON은 저장 버튼을 눌렀을 때만 브라우저 다운로드로 저장된다. 이 개발용 로컬 연결은 정식 관측·게시 API가 아니다.

AI는 도로로 분류된 영역의 연결을 따라 후보를 제안한다. 떨어진 틈이나 작은 장애물 구간을 합치지 않으며, 분기 등으로 연결이 모호하면 추정을 보류한다. 가려진 차도 끝은 복원하지 못하고, 보이는 도로 마스크의 근사 경계를 사용한다. **AI 초안 표는 사용자 확인 전 조건부 결과**이며, 경계·통로 확인 체크를 자동으로 켜지 않는다. 실제 통로가 이어지는지, GIS 구간 폭과 사진 단면이 맞는지, 오분류가 없는지는 원본과 현장에서 확인해야 한다.

기존 편집은 그대로 사용할 수 있다. **AI 경계 초안 만들기** 또는 **직접 네 모서리 지정**으로 A–D를 고치며 순서는 먼쪽 왼끝 → 먼쪽 오른끝 → 가까운 오른끝 → 가까운 왼끝이다. 경계를 확인하면 7개 측정선 중 한 선과 그 통로 후보를 검토한다. 자동 초안의 경계를 그대로 확인한 경우 같은 대표선과 추천 후보를 이어받지만, 장애물 없는 통로라는 확인은 별도로 직접 해야 한다. **비교: 차도 양 끝을 직접 선택**과 **비교: 네 점을 직접 선택**도 유지한다.

기본 GIS 기준은 선택 구간의 `width_min_m`이 양수의 유한한 숫자일 때 사용한다. 값이 없거나 유효하지 않으면 픽셀 비율만 표시하며 실측값으로 자동 대체하지 않는다. 실측 기준으로 직접 전환한 경우에만 해당 측정선에서 잰 차도 전체 폭을 사용한다. AI 초안 표는 GIS 기준을 유지하고, 사람이 확인한 한 선의 계산은 선택한 GIS/실측 출처와 계산식을 함께 표시한다. 확인 전의 기존 측정 결과는 `—`로 유지한다.

GIS 폭은 구간의 최소 표본 폭이며 사진 단면의 실제 폭과 다를 수 있다. GIS 검증 표시도 사진 속 단면의 실측을 뜻하지 않는다. 자동 측정선은 영상의 비교 위치이며 실제 지면에 직각인 단면이나 등거리를 보장하지 않는다. 물리적으로 같은 통로인지의 검증, 골목 전체 최소 폭, 독립 실측 정확도, 주차·소방차 보정과 통행 판정은 아직 완료되지 않았다.

사진·도로·분할 결과 교체와 실패는 이전 자동 초안·선택·확인을 제거한다. 사진 변경 시 진행 중 요청을 취소하고 늦은 응답은 적용하지 않는다. 경계를 수정하면 이전 자동 추정값을 버리고 수정한 경계를 다시 확인한다. 측정선 변경 시 통로 확인과 실측 입력을 초기화한다. **분석 크게 보기**는 원본과 분할 사진을 넓게 비교하는 기능이다. 새로고침하면 사진과 설정은 사라지며 고정 카메라 영역의 저장·재사용은 아직 없다.

제조사 제원표와 GIS 폭을 사용한 계산은 기본적으로 접힌 '별도 참고 실험: 차량 제원으로 비교하기'에 둔다. 차량 유형을 직접 선택하면 `web/js/vehicle-width-catalog.js`의 제원 표본에서 중앙값과 범위를 계산한다. GIS 폭 적용 가정, 벽 쪽 틈·제원에 빠진 추가 점유 폭을 직접 입력하고 적용 조건을 확인한 한쪽 평행 주차 차량의 계산이다. 표본 범위는 실제 오차 범위나 전체 차급의 한계가 아니며, 이 값은 주 흐름의 픽셀 측정·판정·경로에 반영하지 않는다. 미입력은 0으로 채우지 않고 사진·도로 변경 시 이전 입력과 결과를 초기화한다.

로컬 사진 선택부터 SegFormer 실행·결과 연결·연결 통로 초안까지 구현했다. 물리적 통로 연결 검증·전체 최소 폭·보정·통행 색상·정식 API·DB 저장·게시·경로 반영은 미완료이며 실측 정확도나 개인정보 게시 게이트를 검증한 것이 아니다. 미러 포함 범위가 불명확한 제조사 전폭은 출처와 함께 표시하고 고정 보정값을 자동 적용하지 않는다. 일회성 로컬 확인은 적재·보관·공개 정책의 완화를 뜻하지 않고 사용자의 원본 파일을 삭제하지 않는다. 기존 GIS 판정·지도 파일·경로 비용은 유지한다.


### 선택: 터미널 실행과 저장한 결과 불러오기

브라우저의 AI 버튼 대신 터미널에서 직접 실행할 수도 있다. `tools/segment_photo.py`는 원본을 로컬 메모리로 읽고 CPU에서 추론한다. 결과 JSON에는 원본 파일 SHA-256, EXIF 방향 적용 후 크기, 모델 설정, 행 우선 라벨 RLE만 넣으며 사진 바이트·파일명·경로·EXIF는 넣지 않는다. CLI는 원본을 수정·복사·업로드하지 않고 결과의 저장소 내부 출력과 기존 파일 덮어쓰기를 거부한다. 결과 파일도 공개하지 않고 로컬 검토에만 사용한다.

torch·transformers·safetensors·Pillow가 있는 Python 환경과 검증된 모델 파일을 사용한다. 이 PC의 환경은 Python 3.12, torch 2.5.1+cpu, transformers 4.57.3이며 GIS용 `.venv`에는 모델 패키지가 없다. 개발 서버는 Windows에서 기본으로 `py -3.12` 작업자를 따로 실행하므로 GIS 환경에 모델 패키지를 추가하지 않아도 된다.

기본 모델 폴더는 `%LOCALAPPDATA%\FireLane\models\segformer-b0-cityscapes`다. 이 PC에는 아래에 명시한 고정 버전의 `config.json`, `preprocessor_config.json`, `model.safetensors`가 보관돼 있다. 서버 실행 전에 `FIRE_LANE_SEGFORMER_MODEL` 환경 변수 또는 `tools/serve.py --model-dir "모델 폴더"`로 다른 검증된 경로를 지정할 수 있다. 다른 Python 환경을 사용하려면 `FIRE_LANE_SEGMENT_PYTHON`에 그 환경의 `python.exe` 경로 하나를 지정한다. 서버 실행 시점의 설정을 사용하므로 변경 후 서버를 다시 켠다.

MPO 사진은 첫 번째 주 프레임을 사용하고 EXIF 방향을 적용한다. WebP도 같은 입력 처리를 거치며 결과의 SHA-256은 변환 이미지가 아닌 선택한 원본 파일 바이트를 기준으로 한다.

아래 예시의 사진과 모델 경로를 실제 로컬 경로로 바꾼다. 모델 폴더에는 `config.json`, `preprocessor_config.json`, `model.safetensors` 세 파일이 필요하다.

```powershell
$photoPath = "사진의 절대경로.JPG"
$modelPath = Join-Path $env:LOCALAPPDATA "FireLane\models\segformer-b0-cityscapes"
$resultPath = Join-Path $env:TEMP ("firelane-segmentation-" + [guid]::NewGuid().ToString("N") + ".json")
py -3.12 tools/segment_photo.py --photo $photoPath --model-dir $modelPath --output $resultPath
$resultPath
```

화면에서 같은 원본 사진을 고른 뒤 **3. AI 도로·장애물 분할 확인 → 저장한 결과 불러오기 → 이 사진의 분석 결과 열기**에서 생성한 JSON을 선택한다. 사진 SHA-256·방향 적용 크기·라벨·RLE 길이가 일치해야 표시한다. 재저장·압축한 사진은 같은 장면이어도 원본 파일과 달라 거부될 수 있다. 과거 변환 PNG로 만든 JSON을 다시 열 때는 촬영 JPG가 아니라 분석에 실제 사용한 정확한 `*_input.png`를 함께 선택해야 한다. 새 AI 버튼으로 분석할 때는 현재 선택한 사진과 결과가 자동으로 연결된다. 넓은 화면은 나란히, 좁은 화면은 위아래로 비교하며 겹침 정도 0%는 원본, 100%는 분할 색상이다. 마스크 표시에는 최근접 방식을 사용한다. 사진·도로 교체, 사진 삭제, 늦게 완료되는 이전 결과는 기존 오버레이를 제거한다.

모델은 [NVIDIA SegFormer B0](https://huggingface.co/nvidia/segformer-b0-finetuned-cityscapes-1024-1024)의 [SFconvertbot 변환 PR #4](https://huggingface.co/nvidia/segformer-b0-finetuned-cityscapes-1024-1024/discussions/4), revision `a8df754056355c08d3d8c9c4f5b5988e4bd2f676`이다. main에 병합된 가중치로 표현하지 않는다. safetensors SHA-256은 `1ed65f56d8c76fc7e11988ed5b7b4302e1c78706ea86583a54c1c9e07133c1d5`이며 CLI가 확인한다. 네트워크 다운로드·원격 코드 실행·pickle 가중치 로딩을 하지 않는다. [NVIDIA 라이선스](https://github.com/NVlabs/SegFormer/blob/master/LICENSE)의 연구·평가 및 비상업 범위에서 실험하며 운영·재배포 허가를 확보했다는 뜻이 아니다.

실제 모델 입력은 512×512이고 출력 마스크는 원본 종횡비를 유지하며 최장 1024px이다. 모델 이름의 1024를 이번 입력 크기로 오해하지 않는다. logits를 bilinear 보간한 뒤 argmax하며 도로 라벨 0을 보존한다. 표시 시간은 전처리·모델 로딩을 제외한 추론과 마스크 변환 시간이므로 전체 5초 목표의 검증값이 아니다. 파일 형식은 `src/contracts/segmentation_preview.schema.json`의 로컬 미리보기 계약이며 정식 관측·서버 API 계약이 아니다.

실제 골목 사진 한 장으로 CLI 실행과 브라우저 원본 일치·오버레이 표시를 확인했다. 쓰레기 전용 클래스가 없고 주차 승용차를 트럭, 쓰레기를 사람·표지로 구분하는 오류가 있어 폭 계산의 정확도 검증으로 사용할 수 없다. `width_m`과 `passability`는 항상 null이다.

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

단순 UI 값은 `style.css`와 `config.js`에서 바꾼다. 이가연의 인수 범위에는 `js/data.js`·`js/layers/` 등 GIS 로직도 포함된다. 경로 데이터·후보 비교 변경은 우지혜와 계약을 확인한다. PR #187로 dev `97140a7`에 통합된 웹은 `route_vehicle.json`을 읽어 출발·도착의 단일 경로를 계산·표시한다. 새 ROI 반복 판정·후보 비교·같은 경로의 내비 전달은 잔여 작업이다. 현재 중형펌프차 고정 비용·접근 연결 미확인·방향 및 회전제한 미반영 범위는 `docs/MASTER.md` §20-5를 따른다. 예전 CV·관측 API를 제거한 뒤에도 이 지도는 정적 GIS 파일을 읽는다. 실제 ROI 결과·공통 서버 연결은 잔여 작업이며 위 로컬 사진 AI 분석과 구분한다.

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


## 모듈 구조 (2026-09-28)

2026-08-21의 지도 모듈 분리 이후 출발·도착과 경로 등을 추가했다. `app.js`는 두 진입점의 초기화 순서만 공유하며 로직을 합치지 않는다. 모듈 수의 정본은 `node tools/js_graph_check.mjs` 출력이다.

```
js/
  main.js            기본 GIS 진입점
  app.js             공통 부트스트랩. 순서만 정한다. 로직을 여기 쓰지 마라
  demo/              main · controller · route-comparison · route-overlay · minimap · vehicle-width
  data.js            ★ 데이터 접근 단일 지점. 현재는 정적 GIS 파일 조회
  config-access.js   전역 CONFIG 를 만지는 유일한 곳
  state.js           공유 가변 상태. import 없음(그래프 뿌리)
  segmentation-line.js  한 측정선의 도로 구간 분리·선택 후보 폭 환산
  road-roi.js           도로 경계 초안·영역 검증·측정선·연결 통로 초안
  segmentation-preview.js  로컬 분할 결과 검증·라벨·색상 변환
  vehicle-width.js    평행 주차 한 차량의 표본 기반 통로 계산
  vehicle-width-catalog.js  제조사 전폭 표본과 출처
  map.js  basemap.js  verdict.js  dom.js
  icons/   size · truck · ops119 · hydrant · cctv · odpin
  layers/  segments · mask · hydrants · markers · coverage · signs · poi · poles
  ui/      tooltip · od · route · places · legend · stats · minimap · theme
           toggles · vehicle · ortho-validation · roi-photo · roi-segmentation
```

다음 검사가 CI에서 실행된다:

| 도구 | 잡는 것 |
|---|---|
| `tools/js_graph_check.mjs` | ESM 문법 · 미해결 import · 순환 의존 |
| `tools/web_boot_check.mjs` | 실제 부팅. 모듈 최상단 부수효과 등 |
| `tests/test_contract.py` | DOM id · 토글 · 데이터 파일 · 도로명 호버 대조 |
| `tests/web_route.test.mjs` · `tests/web_od_state.test.mjs` | 도로 접합 · 부분 경로 · 실패 사유 · 출발·도착 선택 상태 |
| `tests/web_vehicle_width.test.mjs` · `tests/web_vehicle_width_ui.test.mjs` | 제원 범위 계산 · 빈칸/명시 0 · 사진·도로 변경 시 초기화 |
| `tests/web_segmentation_line.test.mjs` · `tests/web_segmentation_line_ui.test.mjs` | 분리된 틈 비합산 · 픽셀 경계 · 명시 후보 선택 · 미확인·기준 폭 누락 · 초기화 |
| `tests/web_segmentation_preview.test.mjs` · `tests/web_segmentation_preview_ui.test.mjs` | 라벨 0 · RLE · 원본 일치 · 결과 초기화·경쟁 처리 |
| `tests/web_tools.test.mjs` | Windows 경로와 실제 JS 모듈 검사 |

★ `node --check` 는 ES 모듈 문법 오류를 **못 잡는다**. `.js` 를 CommonJS 로
읽다 `export` 에서 실패하면 조용히 넘어간다(실측: `export const a=1;
const b={{{;` → 종료코드 0). 그래서 `js_graph_check` 가 `--input-type=module`
로 다시 본다. `node --check` 만 믿으면 검사가 죽은 채 초록불이 뜬다.
