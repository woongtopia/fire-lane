# EXP-20261109-05 결과

실제 통합 3D 페이지에서 18/18 검사 통과. Linux Chromium 154.0.8037.57·SwiftShader, 1600×1000 화면. 기준 `46dcc154` + 리뷰 수정이며 실행 중 scene3d JavaScript 지문 변경 없음.

1. UI로 가상 CCTV 2대를 설치하고 시나리오 1을 서버 저장한 뒤, 합성 서버의 카메라 목록을 비웠다. 다시 불러와도 2대가 유지되며 “가상 CCTV 2대는 서버 등록을 확인하지 못했습니다 … 새로 저장” 안내가 나타났다.
2. 각 CCTV를 선택하고 실제 촬영 버튼을 눌렀다. 둘 다 “서버 등록 목록에서 확인되지 않았습니다 … 새로 저장한 뒤 다시 촬영” 사유로 차단됐고 사진 등록 창은 열리지 않았다.
3. 서버 목록을 첫 CCTV 한 대만 포함하도록 바꾸고 다시 불러왔다. 누락 1대 안내가 나타났고 첫 CCTV는 실제 촬영 후 등록 창을 열어 `scenario-1`을 사용했다. 두 번째 CCTV 촬영은 계속 차단됐다.
4. 현재 장면을 새로 서버 저장했다. 두 카메라 등록 POST가 각각 성공한 뒤, 두 번째 CCTV의 새 촬영이 등록 창을 열었고 `scenario-2`가 들어갔다.

두 불러오기에서 API 요청은 GET만 사용했다. 전체 요청은 시나리오 POST 2건, 카메라 POST 4건(저장당 2대), 조회 GET 8건이며 사진·분석 POST는 0건이다. 사진 등록 버튼 자체는 누르지 않았으므로 실제 서버 저장·분석 성공을 뜻하지 않는다. JavaScript 예외 0건.

- 증거: 이 폴더의 PNG 4장·browser-results.json·browser-run.log·실행 스크립트·저장 문서 2개.
- 재현: `UV_CACHE_DIR=/workspace/.cache/uv uv run --locked python tools/serve.py --scene3d 8045`를 실행하고 runtime Python의 Playwright로 browser_check.py 실행. CDN은 기존 외부 증거 캐시를 이용한다. 종료 후 8045 서버 중지.
- 시험 설정: 모의 API는 브라우저 요청 가로채기로 응답. main.js 응답에 읽기 전용 상태 export만 추가하고 디스크 제품 코드에는 적용하지 않았다. 설치·저장·불러오기·촬영은 실제 UI, 카메라 변경은 기존 객체 select의 change 이벤트를 사용했다.
- 한계: 실제 팀 서버·DB·AI·GIS·EC2·KPI 검증은 미실행. 브라우저 API 요청 권한은 합성 응답이며 실제 viewer 인증 권한 검증은 단위 테스트 범위다.
- 환경 실패 보존: 첫 uv 실행의 캐시 쓰기 불가 및 샌드박스 소켓 제한 이후 workspace 캐시·로컬 네트워크 권한으로 서버 시작. 첫 .venv Python에는 Playwright가 없어 runtime Python으로 변경했다. 제품 변경 없이 본 브라우저 실행 1회 성공. Python 환경 실패 로그는 외부 evidence의 attempt-00-python.log에 보존.
