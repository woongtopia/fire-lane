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

이 색과 경로는 사진 분석 영역 안의 추정값으로 만든 시연이며 정식 통행 판정이 아니다. 차량 등 도로가 아닌 라벨을 통로에서 제외하지만 가려진 공간을 복원하거나 주차 차량 폭을 직접 빼는 방식은 아니다. 회전 조건·노랑/회색 회피 가중치·주차 보정과 독립 실측 검증은 미완료다. 기본 GIS 판정·발행 데이터·golden은 그대로다. 기본 GIS의 로컬 사진 AI 분석 패널은 개발 검토용으로 별도 유지한다.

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

## 데모 도로의 이미지 추정 통행 폭

Windows 개발 폴더에서 서버를 켜 두고 `http://127.0.0.1:8000/demo.html`을 연다.

```powershell
Set-Location 'C:\dev\fire-lane'
.\.venv\Scripts\python.exe .\tools\serve.py 8000 --host 127.0.0.1
```

데모가 열리면 현재 등록한 공개용 사진 7장·도로 5구간의 분석 상태를 조회하고, 대기 중인 사진과 이전에 실패한 사진을 백엔드에서 순서대로 분석한다. **② 선택 경로 비교**에서 경로 아래 도로 색 선에 마우스를 올리면 기존 도면 도로 폭·차량 통과선 아래에 **최소 통행 폭(추정)**이 추가된다. **① 전체 도로 폭 판정**의 같은 도로에서도 볼 수 있다. 분석 중에는 대기/분석 중을 표시하고, 열린 정보창은 결과가 도착하면 갱신한다. CCTV 클릭은 기존 사진 보기 동작을 유지하며 마스크·경계·측정선은 이 관제 화면에 표시하지 않는다.

사진은 기존 `assets/demo/cctv/`의 공개용 JPEG 사본만 사용한다. 폴더에 다른 사진을 넣는 것만으로 분석 대상이 되지 않는다. `demo-road-photos.json`의 사진 URL·도로 ID 대응과 `demo-photo-sites.json`의 방향·촬영일을 확인해 등록하며, 기준 폭은 대응한 `data/segments.geojson`의 `width_min_m`이다. 현재 대응은 사용자 도로명·방향 설명과 지도 형상에 근거한 **후보**이며 현장 확정 매칭은 아니다. 2026-09-23 현장 촬영 사진의 결과를 현재 실시간 CCTV 관측으로 표시하지 않는다.

같은 도로에 방향이 다른 사진이 있으면 각각 표시한다. 예를 들어 장동로43번길의 동계천로 방향과 반대 방향은 별도 값이다. 값은 **사진 분석 영역 안에서 선택한 연속 통로의 최소 폭**이다. 가까운 쪽 중앙 출발 후보에서 먼 쪽 끝까지 이어지는 경로를 탐색하고, 모든 마스크 행의 통로 폭과 인접 행 통로의 교집합 폭을 함께 검사한다. 분기에서는 끝까지 이어지는 경로 중 병목이 가장 넓은 경로를 선택하며, 각 행에서 무관한 가장 넓은 틈만 이어 붙이지 않는다. **사진 밖을 포함한 전체 도로의 최소 통행 폭이나 실차 통행 가능 판정은 아니다**. 사진에 연결되지 않은 도로는 미분석, 기준 폭·통로 후보가 없는 사진은 산출 불가, 작업 실패는 분석 실패, 서버/API 연결 실패는 서버 미연결로 표시한다. 0 m나 과거 성공값으로 대신하지 않는다. 최소 위치는 사진 위쪽에서의 높이 비율, 분석 범위는 사진 ROI의 위·아래 비율로 표시한다. 여러 완주 경로가 있으면 분기 우회 후보·차량 통행 미검증을 표시한다. 실제 도로의 미터 위치로 환산하지 않는다. 데모의 사진 AI 비교는 이 사진별 근거를 색상·예상 경로에 사용하며, 원자료 GIS 판정·도면 폭은 바꾸지 않는다.

`tools/serve.py`의 `GET /api/road-widths`는 상태와 사진별 결과를 조회한다. `POST /api/road-widths/analyze`에 빈 JSON 객체 `{}`를 보내면 등록 사진의 대기·이전 실패 작업만 시작하며 실행 중인 작업은 중복 시작하지 않는다. 같은 컴퓨터·같은 출처의 요청만 받으며 임의 경로·사진 업로드를 이 API로 받지 않는다. Python의 기존 SegFormer 처리 뒤 `tools/estimate_photo_width.mjs`가 DOM과 분리된 `road-minimum.js` 계산을 실행한다. 이 독립 실행기는 표준입력 JSON `{preview, reference_width_m}`을 받아 `firelane.photo-width.v2` 결과 하나를 표준출력으로 반환하므로 지도 없이도 계산할 수 있다. 상태 조회는 `firelane.road-widths.v2`다. 최소폭 근거에는 분석한 마스크 행 범위·개수와 원본 사진 ROI 좌표, 병목 단면/인접 행의 기준선·통로선·비율을 함께 남긴다. v1의 대표선 결과는 최소값으로 재사용하지 않는다. 버전이나 최소폭 방식·사진 크기·좌표 근거가 맞지 않으면 수치를 숨기고 재분석 필요를 알린다.

서버 결과는 메모리 캐시다. 사진·등록 목록·모델·GIS 입력 파일의 수정 시각/크기 변경을 다음 조회에서 감지하면 이전 결과를 무효화하며 서버를 재시작해도 결과는 남지 않는다. 브라우저는 라이브 API 진입 때 한 번 분석을 요청하고 실행 중에는 1초 간격으로 최대 10분 조회한다. 완료 뒤에도 15초 간격으로 상태를 확인하며, 기록 결과 모드에서는 분석 요청과 주기 조회를 하지 않는다. hover나 지도 이동으로 재추론하지 않는다. 조회 제한 이후에도 분석 중이면 새로고침해 상태를 다시 확인한다. 실패 사진은 조회 중 자동 반복하지 않는다. 실행 환경을 고친 뒤 페이지를 새로 열거나 새로고침하면 해당 사진을 한 번 다시 요청한다.

아래 로컬 AI 분석과 동일한 검증 모델·Python 작업 환경에 더해 Node.js가 필요하다. Node 실행 파일은 기본 PATH의 `node`를 사용하며 `FIRE_LANE_NODE`로 경로를 지정할 수 있다. 순수 정적 서버·GitHub Pages에서는 Python/Node 분석 API를 실행하지 않는다. 최초 API 404일 때 위의 저장 결과를 사용하며, 해당 기록이 없거나 유효하지 않으면 미확인으로 표시한다. 사진 보기는 유지하고 AI 비교를 끄면 도면 폭으로 시연할 수 있다. 정식 관측 저장·게시·실시간 영상·경로 판정 연동과 현장 정확도 검증은 후속 범위다.

## CCTV 설치 지점 ID

`data/cctv.geojson`의 각 설치 지점에는 `properties.cctv_site_id`가 있다. 현재 104지점 모두 중복 없는 `CCTV-` + 32자리 식별자를 사용하며 원본·데모의 CCTV 정보창에는 ID를 표시하지 않는다. 사진을 연결할 때는 이 값을 그대로 전달한다. 한 지점에 여러 카메라가 있을 수 있으므로 개별 카메라 번호나 DB PK 생성 완료를 뜻하지 않는다.

ID는 `src/contracts/cctv.py`가 기존 집계와 같은 EPSG:4326 소수 6자리 좌표로 결정한다. 행 순서·설치연도·카메라 대수와 무관하게 유지한다. 6자리 기준 좌표를 정정하면 ID가 달라지므로 기존 사진·외부 참조의 이관을 확인해야 한다. 데모 현장 사진의 설치 지점 연결은 아래 목록을 사용한다. 개별 카메라 영상 식별과 실제 관측 결과 연동은 별도 작업이다.

기존 입력·계보가 준비된 경우 `uv run python -m firelane.publish_web --cctv-only`로 CCTV·`view.json`의 캐시 버전·웹 지문만 갱신한다. 다른 지도 산출물은 재생성하지 않으며 전용 부분 계보를 기록한다.

## 로컬 사진 AI 분석

이 절은 기본 GIS의 개발 검토용 패널이다. 7개 측정선과 중앙 대표선 초안을 유지하며, 위 데모의 v2 전행 최소폭 계산과 구분한다. Windows 저장소 루트에서 기존 가상환경으로 실행한다.

```powershell
.venv\Scripts\python.exe tools\serve.py 8000 --host 127.0.0.1
```

서버 코드를 갱신했다면 실행 중인 터미널에서 `Ctrl+C`로 종료한 뒤 위 명령으로 다시 켠다. `(캐시 없음)`은 정상 안내이며, 서버 터미널을 켜 둔 채 브라우저를 사용한다.

1. [기본 GIS](http://127.0.0.1:8000/) 왼쪽 메뉴에서 **사진 AI 분석**을 누르고 사진이 바라보는 도로 후보를 선택·확인한다. 분석 화면의 **기본 지도**로 돌아갈 수 있다. [도로 후보가 지정된 바로가기](http://127.0.0.1:8000/?roi-photo=1&road=DM-193327-283490-U9HZ)도 유지하며 URL의 `road`는 예시일 뿐 촬영 위치를 확정하지 않는다. 메뉴는 현재 서버의 주소·포트를 그대로 사용한다. 8001은 같은 개발 코드를 확인했던 테스트 포트이며 별도 시스템이 아니다.
2. **이 컴퓨터에서 사진 열기**로 촬영 원본을 선택한다. JPEG·MPO·PNG·WebP를 지원하며 PNG로 미리 변환할 필요가 없다. 40 MiB·4,000만 픽셀 이하 한 장을 사용한다.
3. **AI로 분석하기**를 누른다. SegFormer 분할 결과를 사진에 자동 연결하고 도로 경계, 7개 측정선, 연결된 통로 후보를 초안으로 만든다. 첫 실행은 모델을 읽는 시간이 추가된다.
4. **AI가 자동으로 찾은 통로 · 미확인 초안** 표에서 측정선별 비율과 GIS 기준의 조건부 폭을 확인한다. 대표선은 검토를 시작할 위치이며 전체 최소 폭이 아니다. 후보가 모호하거나 GIS 폭이 없으면 해당 값은 미산출로 남긴다.
5. **사진에서 경계·통로 확인하기**로 원본과 대조한다. 경계가 잘못 잡혔다면 모서리를 수정하고, 차도 전체 경계와 선택한 통로를 직접 확인한다. **분석 결과 JSON 저장**은 나중에 다시 열어볼 때 선택해서 사용한다.

사진·GIS 기준 폭 → 도로·장애물 분할 → 경계·연결 통로 초안 → 검토 후 픽셀 비율 환산까지 로컬에서 연결했다. 주차·소방차 보정과 통행 판정, 경로·색상 반영은 후속 단계다. 등록 데모 사진의 수치 호버·색상·예상 경로 비교는 위 별도 기능을 사용한다. 기본 기준 폭은 GIS이며 같은 측정 위치의 실측값은 선택 비교에 사용한다(DECISIONS §170). 차량 유형 선택은 필수가 아니다.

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
| `js/segmentation-preview.js` · `js/segmentation-line.js` · `js/road-roi.js` · `js/road-minimum.js` | 공동 | 분할 마스크·측정선·연결 통로의 사진 폭 계산 |
| `js/data.js` | **이가연** | ★ 데이터 접근 단일 지점 |
| `js/layers/` | **이가연** | 레이어·판정 렌더링 |
| `js/icons/` | 공동 | 표지판 캔버스 그림 |
| `js/ui/` | 공동 | 범례·검색·테마·토글·미니맵 |
| `data/` | 생성물 | `publish_web.py` 산출. 손으로 고치지 말 것 |

현재 역할에 맞춰 CODEOWNERS를 개정했다. 사용자 문서 확인 뒤 main 릴리즈와 main→dev 동기화를 마쳤으며 새 파트의 생성·보호 상태는 MASTER §12-1a를 따른다. 조직 팀도 nav·roi·3d로 정리했으며 개인 계정 권한은 유지했다.

단순 UI 값은 `style.css`와 `config.js`에서 바꾼다. 이가연의 인수 범위에는 `js/data.js`·`js/layers/` 등 GIS 로직도 포함된다. 경로 데이터·후보 비교 변경은 우지혜와 계약을 확인한다. PR #187로 dev `97140a7`에 통합된 웹은 `route_vehicle.json`을 읽어 출발·도착의 단일 경로를 계산·표시한다. 새 ROI 반복 판정·후보 비교·같은 경로의 내비 전달은 잔여 작업이다. 현재 중형펌프차 고정 비용·접근 연결 미확인·방향 및 회전제한 미반영 범위는 `docs/MASTER.md` §20-5를 따른다. 예전 CV·관측 API를 제거한 뒤에도 이 지도는 정적 GIS 파일을 읽는다. 정식 ROI 관측·공통 서버 연결은 잔여 작업이며, 등록 사진의 로컬 수치 호버 API와 개발 검토용 사진 AI 패널을 구분한다.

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

2026-08-21의 지도 모듈 분리 이후 출발·도착과 경로 등을 추가했다. 현재 `web/js/`는 52개 모듈이다. `app.js`는 두 진입점의 초기화 순서만 공유하며 로직을 합치지 않는다. 모듈 수의 정본은 `node tools/js_graph_check.mjs` 출력이다.

```
js/
  main.js            기본 GIS 진입점
  app.js             공통 부트스트랩. 순서만 정한다. 로직을 여기 쓰지 마라
  demo/              main · controller · route-comparison · route-overlay · minimap · vehicle-width
                     cctv-photos · photo-zoom · road-widths
  data.js            ★ 데이터 접근 단일 지점. 현재는 정적 GIS 파일 조회
  config-access.js   전역 CONFIG 를 만지는 유일한 곳
  state.js           공유 가변 상태. import 없음(그래프 뿌리)
  segmentation-line.js  한 측정선의 도로 구간 분리·선택 후보 폭 환산
  road-roi.js           도로 경계 초안·영역 검증·개발용 7개 측정선 초안
  road-minimum.js       관제 v2: 사진 ROI 전행·인접행 교집합의 연속 경로 최소폭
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
| `tests/web_ai_routing.test.mjs` · `tests/web_road_widths.test.mjs` | 사진별 근거·실패·서버 단절과 예상 경로 갱신 |
| `tests/web_cctv_photos.test.mjs` · `tests/web_photo_zoom.test.mjs` · `tests/web_route_overlay.test.mjs` | 사진창·확대·여백 닫기·정보 버튼·마커와 안내선 |
| `tests/web_vehicle_width.test.mjs` · `tests/web_vehicle_width_ui.test.mjs` | 제원 범위 계산 · 빈칸/명시 0 · 사진·도로 변경 시 초기화 |
| `tests/web_segmentation_line.test.mjs` · `tests/web_segmentation_line_ui.test.mjs` | 분리된 틈 비합산 · 픽셀 경계 · 명시 후보 선택 · 미확인·기준 폭 누락 · 초기화 |
| `tests/web_segmentation_preview.test.mjs` · `tests/web_segmentation_preview_ui.test.mjs` | 라벨 0 · RLE · 원본 일치 · 결과 초기화·경쟁 처리 |
| `tests/web_tools.test.mjs` | Windows 경로와 실제 JS 모듈 검사 |

★ `node --check` 는 ES 모듈 문법 오류를 **못 잡는다**. `.js` 를 CommonJS 로
읽다 `export` 에서 실패하면 조용히 넘어간다(실측: `export const a=1;
const b={{{;` → 종료코드 0). 그래서 `js_graph_check` 가 `--input-type=module`
로 다시 본다. `node --check` 만 믿으면 검사가 죽은 채 초록불이 뜬다.


### 공개 dev의 사진 분석 화면

공개 Pages의 `?roi-photo=1`에서는 사진과 저장한 분석 결과 JSON을 열어 비교할 수 있다.
새 SegFormer 추론은 모델을 준비한 로컬 서버에서만 가능하다. 공개 주소에서는 실행 버튼이 비활성화된다.
개발 배포는 `tools/stage_dev_pages.py`가 화면에서 참조하는 `roi-photo.css`, `cctv-photos.css`,
`demo-photo-sites.json`을 함께 복사한다. 이 참조 자산이 원본에서 빠지면 배포 준비가 실패한다.
`demo-road-photos.json`은 로컬 Python 서버의 사진 등록 자료로 정적 Pages에서 실행할 API를 대신하지 않는다.
