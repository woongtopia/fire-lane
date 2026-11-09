# EXP-20261109-06 사전 등록

목적: 사용자 최종 요청인 적벽돌 색상 변경의 실제 촬영 회귀 확인. 최초 흰색 제안은 실행 전에 적벽돌로 정정되었다.

- 종류: 진단 / 평가용 / KPI 없음. 실제 AI 인식 성능은 미검증.
- baseline: c1ef5b4a 회백색 roadside-walls-v3. 원본 roadview-materials.js와 roadside-walls.js 두 파일을 /tmp/firelane-red-brick-baseline에서 브라우저 응답에만 제공한다.
- after: 현재 제품 roadside-walls-v4/red-brick-v1/#a6523d·회색 줄눈.
- 조건: 실제 통합 3D GCTV3-1, 맑음·낮·추가 객체 없음, 동일 카메라 기본 설정, 1920×1080 PNG·도로 마스크·JSON.
- 실행 전 기대: 벽 RGB가 적벽돌색으로 변경; 벽 좌표·높이10m·폭6m미만조건 불변; 같은 사진 도로0/255마스크 완전 동일; 제품 메타데이터 v4; JS 예외0.
- 원본 PNG·실행 스크립트·전체 로그는 /workspace/firelane-evidence/red-brick-wall-20261109 보존. 제품 코드와 Git을 수정하지 않는다.
