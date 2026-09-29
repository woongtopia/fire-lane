"""
contracts — 파트 간 계약을 둘 공통 패키지.

구 CV·API 전용 영상 스키마는 2026-09-21 정리했다. 새 네비·ROI·3D 계약은
기획 합의 후 이 경계에서 정의하며, 기존 스키마를 새 계약으로 간주하지 않는다.
현재 GIS 생성·웹 지도 계약은 firelane.contract와 tests/test_contract.py가 확인한다.
CCTV 설치 지점 식별자는 cctv.py의 cctv_site_id가 정의한다.
개별 카메라·사진·DB 모델 전체가 구현된 것은 아니다.

scene_package_draft.json 은 3D 기반(VE-B) → 조작(VE-A) ScenePackage의 합의 전
초안이다(DECISIONS §173). status DRAFT_UNAGREED 이며 확정 계약이 아니다.
scene3d/core 가 이 파일을 읽어 합성 시험 장면을 검증한다.
placement_policy_draft.json 은 3D 차량 배치 판정 규칙(허용오차·검사 방식)의 합의 전
초안이다(DECISIONS §175). agreed 가 null 이라 실제 자료 모드는 추가를 확정하지 않는다.

IN    없음
OUT   scene_package_draft.json (ScenePackage 초안, 합의 전)
      placement_policy_draft.json (배치 정책 초안, 합의 전). 그 밖의 새 계약 미정
PARAM 없음
"""
