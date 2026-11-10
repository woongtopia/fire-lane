# EXP-20261109-02 — 가상 CCTV 시나리오와 GIS 사진 연결

실행 전 기대값: 3D에서 설치·저장한 시나리오 A의 가상 CCTV가 GIS에 같은 ID·좌표 아이콘으로 나타나고, 클릭하면 해당 시나리오에 등록된 원본 PNG가 표시된다. 사진이 없는 시나리오 B로 바꾸면 A의 사진이 보이지 않는다. 시나리오를 불러오기만 해서는 사진 POST가 추가되지 않는다.

실제 프론트: `part/3d` 9a8c454b + 미커밋 JSONB 객체 키 순서 비교 수정(실행 소스 SHA로 식별), 읽기 전용 `origin/part/nav` 9e071cab. 외부 디렉터리에 git archive로 내보내며 작업 브랜치/GIS 파일은 수정하지 않는다. Cloud Linux Chromium/SwiftShader, 합성 공통 API·스토리지. 실제 공통 서버 DB·AI·EC2·KPI 검증이 아니다.

원본 PNG·화면·스크립트는 `/workspace/firelane-evidence/scenario-gis-20261109/`에 보존한다.

추가 실행 전 기대값: 서버 JSONB를 본떠 객체 키를 재귀적으로 재정렬한 시나리오 A를 3D에서 불러와도 같은 ID로 촬영·등록 가능해야 한다. 배열 순서·장면 값은 바꾸지 않는다.
