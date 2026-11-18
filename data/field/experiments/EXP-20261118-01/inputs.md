# EXP-20261118-01 — 실행 전 기대값

- 목적: #477 자동 촬영 진행 표시의 변경 전후 확인. 진단·튜닝용·KPI 없음.
- 기준: `3e418db4`; 실행 주소 `http://127.0.0.1:8477/scene3d/integrated/`.
- 실제 3D 앱의 onChange 콜백에 실제 capture-batch 모듈의 합성 실행 결과를 전달한다. 촬영·사진 등록·분석 응답만 합성으로 고정한다. 제품 코드 수정 없이 임시 HTTP 응답에 검증용 콜백 접근만 덧붙인다.
- 입력 A: 요청 road-a; 카메라 1은 road-a 1방향 성공; 카메라 2는 road-b만 보므로 no_requested_road.
- 입력 B: A에 road-a의 분석 실패 방향 1개를 추가한다.
- 입력 C: 요청 road-unseen; 카메라 1·2 모두 no_requested_road.
- 기대 A: completed, 등록 1/1, 분석 1/1, 실패 0, 건너뜀 1.
- 기대 B: partial_failed, 등록 2/2, 분석 1/2, 실패 1, 건너뜀 1.
- 기대 C: failed, 촬영 대상 없음, 등록 0/0, 분석 0/0, 실패 0, 건너뜀 2.
- 기준본의 알려진 결함은 A partial_failed·1/2·실패1; B 2/3·1/3·실패2; C 0/2·실패2다. 실패 결과도 보존한다.
- 실제 AI·공통 API·EC2·현장·KPI 검증이 아니다. 지도·CCTV 자료는 저장소 기존 자료를 사용한다.
- 실행 때의 임시 경로: `C:/Users/aica_/AppData/Local/Temp/firelane-477-ui-20261118/`. 화면 12장과 재현 하네스의 동일 바이트 복사본은 현재 원자료 폴더에 실험 ID 접두어로 보관했다.

## 대표 전후 화면

- [수정 전: 성공과 건너뜀을 부분 실패로 표시](EXP-20261118-01-before-success-skip-full.png)
- [수정 후: 완료와 건너뜀을 구분](EXP-20261118-01-after-success-skip-full.png)

## 재현 하네스와 실행 제한

[실행한 하네스](EXP-20261118-01-check-ui.cjs)는 당시 사용한 파일을 그대로 보관한 것으로, 이 폴더만 복사해 바로 실행할 수 있는 독립 패키지가 아니다. 제품 코드를 수정하거나 추가 브라우저 실행을 하지 않고 원자료만 복사했다.

- 작업 폴더는 코드 안의 `root` 값인 `C:/Users/aica_/AppData/Local/Temp/firelane-477-20261118`에 의존한다.
- Playwright는 `C:/Users/aica_/AppData/Local/Temp/firelane-validation-20261111/browser-tests/node_modules/playwright`, Chrome은 `C:/Program Files/Google/Chrome/Application/chrome.exe`에 의존한다.
- `before` 실행은 하네스 옆 `baseline/` 아래 `scene3d/vehicles/playground/main.js`, `scene3d/cctv/capture-batch.js`, `scene3d/integrated/automatic-capture.js`를 읽는다. 당시 파일은 기준 커밋 `3e418db4`의 해당 파일을 `git show`로 임시 폴더에 저장한 것이다. 원자료 폴더에는 기준 소스 복사본을 중복 포함하지 않았다.
- 재실행 전에는 해당 기준 소스를 위 구조로 준비하고, `root`·의존성 경로를 실행 PC에 맞게 지정한 뒤 작업 폴더의 `tools/serve.py --scene3d 8477`을 실행해야 한다. `before`·`after` 인수로 각각 실행하며 결과는 하네스 옆에 저장된다. Three.js CDN 접근도 필요하다.
- 합성 촬영·등록·분석 응답을 사용하는 UI 진단이다. 실제 AI·공통 API·EC2 검증이나 KPI 측정을 대신하지 않는다.
