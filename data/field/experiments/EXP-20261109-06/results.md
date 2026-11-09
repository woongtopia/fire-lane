# EXP-20261109-06 결과

실행: 통합 3D 로컬 촬영 `http://127.0.0.1:8046/scene3d/integrated/` · part/3d@c1ef5b4a+적벽돌 변경. Linux Chromium154.0.8037.57 / SwiftShader.

화면: 통과 — GCTV3-1을 낮·맑음·추가 배치 없음 조건에서 회백색과 적벽돌로 각각 실제 촬영. 1920×1080 PNG·0/255 도로 마스크·JSON 두 세트를 로컬 저장 API로 저장(HTTP201). 벽돌이 붉은 갈색으로 바뀌고 회색 줄눈과 굴곡을 유지했다.

검사: baseline 8/8, 변경 후 11/11. 벽714도로·7007경계의 기하 SHA가 같고 높이10m·6m미만 조건 동일. mesh/material1개·텍스처2개 유지. 전후 도로 마스크 SHA 완전 동일, RGB SHA는 다름. 촬영 JSON은 v3/off-white-brick-v1에서 v4/red-brick-v1으로 갱신됐다. 실행 중 JavaScript 제품 파일 지문 변동 없음.

콘솔·네트워크: JavaScript 예외0. 각 실행에서 `/scene3d/deployment.json` HTTP404 1건이 기록됐다. 로컬 개발 서버에 배포 설정 파일이 없어 기본 로컬 촬영 방식으로 실행된 예상 상태이며 촬영 저장은 HTTP201로 성공했다. 공통 API·AI는 연결하지 않았으며 실제 AI 인식 개선은 미검증이다. 서버는 이번 시험용8046만 종료했다.

검수 스크립트 최초 after 실행은 material.color를 벽돌색과 직접 비교하여 중단됐다. material.color는 텍스처 곱셈용 흰색이며 실제 색상은 map 텍스처와 spec.color에 있으므로 검사 대상 필드만 수정했다. 제품·기대결과는 변경하지 않았다. 실패 결과를 attempt-01-check-field.json과 외부 원본 로그로 보존했다.

기준 원본: c1ef5b4a의 roadside-walls.js·roadview-materials.js 두 파일을 baseline 브라우저 응답에만 제공. after는 디스크 제품 파일 그대로. main.js에는 읽기 전용 검사 export만 브라우저 응답에 추가했다. 다른 제품 코드·Git 조작 없음.

원본 증거 위치: `/workspace/firelane-evidence/red-brick-wall-20261109`.

- 전: `captures/GCTV3/GCTV3-1_0001.png`
- 후: `captures/GCTV3/GCTV3-1_0002.png`
- 해당 이름의 `.json`·도로 마스크, `baseline/`·`current/`의 화면 PNG와 전체 결과, `browser_check.py`·로그.
- 파일별 SHA와 경로는 이 실험 폴더의 artifact-manifest.json에 기록했다.
