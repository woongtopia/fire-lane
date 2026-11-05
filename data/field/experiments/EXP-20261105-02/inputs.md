# EXP-20261105-02

사전 기대값: 최초 방향별 새사진·새분석; 미변경 다음회차 새사진·기존성공분석 재사용 및 분석POST0; 변경입력 새분석; 미완료분석≤4;429대기재시도;중지후추가보고없음.

실제 자료: `scene3d/gis/generated/site.json`, `scene3d/cctv/generated/cameras.json`, `web/data/cctv.geojson`. 목적지 [126.92676,35.14899]에서 기존 GIS와 같은 150m 직선거리 규칙으로 선택한다. 현재 후보 7개.

실제 Chromium/WebGL(SwiftShader)의 1920×1080 PNG와 제품 자동 촬영·API 클라이언트·요청 실행기를 사용한다. 서버 분석 응답과 지연·429는 격리 합성 전송 계층이다. 실제 DB·AI 모델·공유 서버·로그인 비밀값은 사용하지 않는다. 실행 환경 수치는 EC2 KPI 5초/15초의 측정이 아니다.

원본 PNG·브라우저 화면·재현 스크립트 위치: `/workspace/firelane-evidence/capture-pipeline-20261105` (Git 외부). 저장소에는 compact 결과 JSON 및 매니페스트만 보관한다. 최초 7 CCTV/21방향을 시도하며 자원 한계시 GCTV3 3방향 축소를 명시한다.

로컬 기존 ignored 확장 생성물의 기준 장면 SHA가 현재 tracked 입력과 불일치하여 최초 진단은 로딩 전 실패했다. 기존 `tools/prepare_scene3d.py`의 생성기를 읽기 전용 입력으로 사용해 저장소 밖 `asset-overrides`에 갱신한 결과만 브라우저 route로 제공한다. 원천/제품/GIS 파일은 수정하지 않는다.
