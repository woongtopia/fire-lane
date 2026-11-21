# #343 수정 후 실제 API·GIS 진단 사전 기록

EXP-20261027-02의 등록 4장을 그대로 사용한다. 원본·촬영일·차량·설정·정답 없음·KPI 제외 조건은 해당 inputs.md와 registrations.json을 따른다.
기대: 비동기 공유 목록 수신 후 분석 버튼 활성화. 실제 모델 3D 정상 초록·차량 가림 노랑, 현장4763 빨강·4757 실패 회색과 구체적인 사유. 0.3m 단회 차감. 색 변경 후 경로 재계산 및 화면 갱신.
수정: main.js 목록 구독, cctv-photo-support.js 실패 사유 전달. 독립 평가가 아닌 동일 입력 재검증(튜닝용).

## 관찰 결과

- health: API·DB·storage·worker·model 모두 ready. catalog 설정·차량 ID 일치, 차량 폭 2.5m.
- GCTV4-3_0001: 4.968247280m → 4.668247280m, 초록.
- GCTV4-3_0002: 3.011918711m → 2.711918711m, 노랑(여유 0.211918711m).
- 현장 photo-4763: 1.337233333m → 1.037233333m, 빨강.
- 현장 photo-4757: width_unavailable, 폭·색 null, history_only. UI 미확인(회색), 상세 실패 사유 표시. roads-real.json의 DM-193322-283550-1GLE도 missing이며 성공을 만들지 않았다.
- 실패 문구: 사진 가장자리에서 잘리지 않은 도로 경계 단서가 부족합니다. 전체 도로 영역을 직접 지정해 주세요.
- 경로: 출발 광주-지산-119 안전센터 → 검색 결과 백서로(14구간), 안전 경로 선택. 초록 때 1.45km·39구간·초록 1구간, 노랑 때 같은 경로의 주의 1구간으로 갱신. 재분석 중 회색 전환 때 1.43km·34구간으로 바뀌고 완료 후 1.45km·39구간으로 복귀. 화면 상태 및 PNG 보존.
- 브라우저에서 AI 다시 분석을 눌러 실제 모델 요청. API job JSON은 그 작업 ID를 읽기 전용으로 찾아 조회한 응답이다. 재분석 반복 2회도 같은 입력·기대값으로 수행했다.
- 등록 전 검증 요청에서 인증/데이터셋 헤더 누락과 3D manifest 미첨부로 거절되었고 정상 규약으로 수정 후 등록했다. 이 설정 실수를 제품 성공 결과로 계산하지 않았다.

## 검사·범위

- Node 핵심 6개 파일 159개 통과(road_minimum, dacup_mask, web_cctv_photo_api, web_cctv_photo_support, web_shared_photo_widths, web_original_cctv_entry).
- 경로·차량·폭 관련 추가 5개 파일 116개 통과(web_vehicle_assessment, web_ai_routing, web_route_choices, web_od_state, web_road_widths).
- js_graph_check: 69모듈·174 import·순환/미해결 0.
- 이슈에 적힌 web_cctv_analysis.test.mjs는 최신 dev에 없다. 현재 공유 분석 API·UI·폭 검사로 대체하여 실제 파일명을 기록했다.
- 이번 수정은 분석 목록 버튼과 상세 실패 사유 표시다. 모델·차감·색 경계·경로 알고리즘은 변경하지 않았다.
- 기존 경로 설명의 GIS 차량 폭 2.41m 문구와 공통 API 시연 기준 2.50m 표시가 함께 나오는 현상은 별도 통합 UI 정리 대상으로 남긴다. 실제 판정은 catalog의 2.50m이며 API margin과 지도 tooltip로 확인했다.
- 실제 입력 재사용 진단이며 정확도 평가·실차 통행·다른 PC 재현·dev 병합 완료를 뜻하지 않는다. 원본 모델 서버는 기존 firelane-api-ai:local 이미지로 실행했으며 웹은 dev f15f096 기반 수정본이다.

- 문서 검사: test_doc_style·test_docref·test_reproducibility 94통과·52조건부 skip. 화면 접근성 텍스트는 UTF-8 LF 및 줄 끝 공백만 정리했다.
