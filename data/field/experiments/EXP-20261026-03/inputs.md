# CCTV ID 연결 최종 코드 재검수 입력

- 실행 전 기대값: GCTV4-3 정상·일반차량 1대 촬영에서 GIS ID CCTV-3e3901698cac531b95efc23c717fac6a와 source_feature_index 56이 유지된다.
- 원본 PNG 1920×1080, 도로 마스크 0/255, JSON 촬영 조건의 대응을 확인한다.
- 다른 등록 GCTV 선택 후에도 이전 촬영 사진은 원래 CCTV ID로 공통 API에 전달된다.
- USER_PLACED_VIRTUAL 선택 시 기존 등록 사진이 있어도 공통 등록·재시도를 막고 이유를 표시한다. 새 가상 사진의 PNG·마스크·JSON 로컬 저장은 허용한다.
- API 예시 응답으로 multipart·분석 네 필드와 결과 화면을 검사한다. 실제 DB·AI·GIS 최종 조회 성공을 주장하지 않는다.
- 생산 코드 동결 후의 진단·튜닝용 검사이며 KPI 평가가 아니다.
- PNG는 로컬 보존, 조건 JSON·manifest·사진 목록·검수 결과만 Git에 기록한다.
