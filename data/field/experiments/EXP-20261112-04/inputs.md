# EXP-20261112-04 — #455 GIS 목록 반영 검증

등록: 2026-11-12T06:11:45.115081+00:00

기존 #455 로컬 구현을 보존하며 실제 HTTP·전용 PostgreSQL·실제 GIS 시나리오 UI를 연결합니다. 신규 합성 시나리오 2개만 사용하고 API 응답 모의 처리는 하지 않습니다. 전체 지도와 GIS 모듈 검사 범위는 실행 후 구분합니다. AI·KPI·팀 서버 배포 검증이 아닙니다.

## 실행 전 기대값

- GIS 목록에 신규 2개 표시
- 삭제 취소: DELETE 0건·2개 유지
- 확인 삭제: 선택한 1개만 삭제·남은 1개 유지
- GIS 실제 새로고침 조작 후 삭제 ID 없음·나머지 ID 유지
- 실패/오류 기록, 임시 서버·DB 정리, 기존 자료 보존

## 결과

- 관찰값: 신규 시나리오 2개를 실제 API로 저장하고 GIS 목록에서 확인했다. 삭제 취소 시 DELETE 요청 0건, 확인 삭제 시 DELETE 1건·HTTP 200이었다. GIS의 실제 ‘시나리오·카메라 새로고침’ 버튼을 누른 뒤 삭제한 ID가 제외되고 나머지 ID와 선택이 유지됐다. 전용 DB에는 시나리오 1행·삭제 기록 1행이 남았고, 삭제한 PNG만 사라졌다. 예상 밖 브라우저·HTTP·네트워크 오류는 0건이었다.
- 판정: 로컬 집중 통합검사 통과. pytest 1개 통과·실패 0·건너뜀 0. 원형 제품 모듈 8개의 SHA256은 실행 전후 동일하다. 임시 HTTP 서버와 이 실험에서 새로 만든 PostgreSQL 컨테이너 정리를 확인했다.

## 실행과 증거

- 실행 전 계획: [plan.json](plan.json), 원형 모듈 지문: [freeze.json](freeze.json)
- 최초 준비 실패: [preflight-failure-01.json](preflight-failure-01.json). 기존 임시 Python 환경에서 `typing_extensions`를 가져오지 못해 DB·브라우저 시작 전에 종료했다. 실패를 지우지 않고, 별도 임시 환경에 저장소 잠금 파일대로 의존성을 설치한 후 실행했다.
- 최종 실행: `run_postgres_check.py --live-http --output-dir data/field/experiments/EXP-20261112-04/run-01`
- [pytest 로그](run-01/postgres-tests.txt) · [종료·정리 결과](run-01/postgres-results.json) · [HTTP·DB·파일 결과](run-01/live-http/results.json) · [브라우저 요청·검사 결과](run-01/live-http/browser-results.json)
- 사진: [3D 삭제 전](run-01/live-http/01-library-two.png) · [GIS 삭제 전](run-01/live-http/02-gis-two.png) · [3D 삭제 후](run-01/live-http/03-library-one.png) · [GIS 새로고침 후](run-01/live-http/04-gis-refreshed-one.png)

## 확인 범위와 한계

실제 제품의 3D 보관함과 GIS 선택 패널 모듈을 두 탭의 시험 페이지에 연결했다. HTTP API 응답은 모의 처리하지 않았다. GIS 사진 하단의 흰 목록은 제품 datalist의 내용을 읽어 보여 주는 증거용 표시다. 선택·새로고침 자체는 원형 제품 UI로 조작했다. 전체 지도·3D 렌더러·로그인 화면·팀 서버·S3의 종합 검수는 아니다.

검사한 것은 **삭제 후 사용자가 GIS 목록을 새로고침했을 때의 반영**이다. 삭제 즉시 다른 탭 목록을 자동 갱신하거나, 현재 GIS에서 선택 중인 시나리오 자체를 삭제하는 동작을 증명하지 않는다. 보존할 시나리오를 선택한 상태에서 다른 시나리오를 삭제했다.

새 합성 시나리오와 시험 PNG만 썼다. 실제 AI 모델 추론은 0회이며, 실행 환경에 연결한 합성 분석기는 도로 인식 품질 근거가 아니다. 이 결과는 #455의 남은 로컬 목록 연결 근거이고, dev 반영·이슈 종료·원격 게시를 뜻하지 않는다. 기존 EXP-20261112-06의 취소·거절·재시도·API 삭제 검사를 대체하지 않는다.

## Git 보관 범위 (2026-11-12)

Git에는 이 기록, 작은 결과·입력·지문, 재현 보조 코드와 일부 대표 이미지만 보관한다. 전체 사진·마스크·로그·당시 소스 사본은 같은 로컬 원자료 폴더에 남아 있으므로, 원격 저장소만으로 모든 과거 실행을 재현할 수 있다는 뜻은 아니다. 커밋 대상 텍스트는 저장소 규약에 맞게 UTF-8·LF·마지막 개행을 정리했으며 결과 값은 바꾸지 않았다.

커밋 준비 과정에서 Python 보조 코드의 정적 검사 위반을 정리했다. 실행 당시 원본은 `C:/Users/aica_/AppData/Local/Temp/firelane-push-audit-jb4n6qdw/original-before-commit-cleanup/`에 경로별로 바이트 그대로 보존했다. 실험 재실행·결과 수치 변경은 하지 않았으며 기존 해시는 당시 버전의 근거다.
