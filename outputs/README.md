# FireLane 기획·설계 문서

문서 내용 기준: 2026-09-08 리뷰 반영본.

| 문서 | 편집 원본 | 열람·제출용 |
|---|---|---|
| 프로젝트 기획서 | [Markdown](FireLane_프로젝트기획서_4인개정.md) | [PDF](FireLane_프로젝트기획서_4인개정.pdf) |
| 제품 요구사항 PRD | [Markdown](FireLane_PRD_페르소나기반_4인.md) | [PDF](FireLane_PRD_페르소나기반_4인.pdf) |
| 1.3 요구사항 정의서 | [Markdown](1.3_요구사항_정의서_FireLane.md) | [PDF](1.3_요구사항_정의서_FireLane.pdf) |
| 2.1 DB 요구사항 분석서 | [Markdown](2.1_데이터베이스_요구사항_분석서_FireLane.md) | [PDF](2.1_데이터베이스_요구사항_분석서_FireLane.pdf) |
| 2.4 빅데이터 분석 정의서 | [Markdown](2.4_빅데이터_분석_정의서_FireLane.md) | [PDF](2.4_빅데이터_분석_정의서_FireLane.pdf) |
| 일정·담당·공수 WBS | [Excel](FireLane_WBS_2026_4인개정_리뷰반영.xlsx) | 같은 파일 |
| 화면설계서 v0.8 | [PowerPoint](FireLane_화면설계서_v0_8_리뷰반영.pptx) | 같은 파일 |

함께 보는 기획 자료:

- [기획 요약](FireLane_프로젝트기획서_요약_리뷰반영.md), [기획발표 설명](FireLane_기획발표_설명_리뷰반영.md), [DB 이해·발표 가이드](FireLane_DB_이해와발표_리뷰반영.md)
- [WBS 공수 배분 근거](FireLane_WBS_리뷰반영_배분근거.md), [팀 확인사항](FireLane_팀확인사항.md)
- [유스케이스 도식](diagrams/1.3_usecases.svg), [DB 관계도](diagrams/2.1_erd.svg), [DB 관계도 편집 원본](2.1_데이터베이스_요구사항_분석서_FireLane_ERD.mermaid)

본문은 Markdown에서 수정하고 PDF는 열람·제출에 사용한다. HWP 양식을 반영한
문서는 PDF·Markdown으로 제공하며 실제 HWP 파일은 포함하지 않는다.
실제 개발 상태와 실행 계획은 프로젝트의 [MASTER](../docs/MASTER.md)와
[PLAN](../docs/PLAN.md)을 확인한다.

이 묶음은 `origin/dev`의 `424b596` 시점 제출 스냅샷이다. 그 뒤 `part/gis`와
병합하면서 DECISIONS 번호 충돌을 해소해, 묶음 안의 §115는 현재 정본 §128에,
§118은 현재 정본 §131에 대응한다. 묶음 본문과 PDF·PPTX·XLSX의 짝을 유지하기
위해 내부 번호는 당시 값으로 보존한다.

현재 문서와 편집 원본은 이 디렉터리에서 Git으로 함께 관리한다. 공개 기획서
페이지는 아직 이전 `docs/proposal.docx`를 배포하므로 이 파일들을 올리는 것만으로
갱신되지 않는다. 배포 연결은 `.github/workflows/proposal.yml`과
`tools/stage_pages.py`를 확인한다.

화면설계서 PPTX는 저장소의 파일당 5MB 제한에 맞춰 내장 이미지를 고품질
JPEG로 압축했다. 이미지 해상도와 슬라이드 텍스트·배치는 유지했다.
