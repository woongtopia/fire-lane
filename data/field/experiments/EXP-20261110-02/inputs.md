# EXP-20261110-02 — PR #438의 DB 변경 적용과 EC2 배포 복구

- 날짜·담당: 2026-11-10, 재웅(diyon13)·Codex.
- 사용자 요청: `schema_changed_manual_backup_migration_required`로 멈춘 자동 배포를 백업·격리 복원 검증 → DB 변경 적용 → 새 버전 배포 순서로 해결한다.
- 종류·용도: 진단, 해당없음(운영), KPI 없음. 폭·경로·5초 응답시간 평가 표본에 포함하지 않는다.
- 기준 문서: `docs/MASTER.md` §12-8, `infra/dev-deploy/README.md`, `infra/api/README.md`의 DB 백업과 격리 복원 확인. 실험 기록은 `.claude/agents/experiment-recorder.md`, KPI 구분은 `docs/PRD.md` §5.5와 `outputs/07_검증계획서.md`를 따른다.

## 입력과 사전 확인

- 목표 커밋: PR #438이 dev에 병합된 `b43ad672064c6ef3b2be9d824807c08c85b47ae2`.
- 기존 서비스: `4a7f25400655c2d0592026565e52532f07508d38`; 실제 서버 사전 조회의 DB revision은 `8f31c74b6ea2`.
- 목표 DB revision: `e7c41a9d3b52`. `real`·`simulation`의 `capture_request`에 nullable JSONB `road_segment_ids`와 `ck_capture_request_roads`를 각각 추가한다. 기존 행의 새 열은 NULL이며 DaCUP 설정·과거 분석 결과를 삭제하지 않는다.
- 실패 근거: Actions `42761790178`, SSM `f2c12bf9-920b-4422-bf32-acc8ff16edcc`에서 전송 성공 뒤 `event=dev_deploy outcome=failed reason=schema_changed_manual_backup_migration_required`를 확인했다.
- 작업 전 서버 조회: 기존 릴리스와 DB 버전 일치, 디스크 여유 19.16GiB. 실제 변경·배포 결과와 구분한다.
- 재사용 도구: 목표 커밋의 패키저·배포 검사, 기존 검증된 `db_backup.py`, Alembic, `tools/db_check_privileges.py`. 11/9의 준비·전환 절차를 이번 커밋과 단일 마이그레이션에 맞춰 사용하며 실행한 사본·지문은 결과에 남긴다.
- 사진 입력·photo_id: 없음. 기존 업무 행의 지문과 운영 설정을 비교하는 진단이다.

## 실행 전에 정한 기대값

1. 변경 전·후 백업이 각각 `source_stable=true`이고 네트워크 없는 임시 DB의 격리 복원 잔여 불일치가 0이다. 원시 CHECK 표기 차이는 기존 PostgreSQL 보조 비교 결과와 함께 보존한다.
2. DB 변경 후 기존 모든 업무 표의 행 수와 원래 열 순서로 계산한 행 지문이 일치한다. 마이그레이션 번호의 기대 변경은 구분하고, 두 `capture_request`의 새 열은 기존 행에서 모두 NULL이다.
3. DB head는 `e7c41a9d3b52` 한 개이고, 기대한 두 열·두 CHECK 외의 구조·권한 변경이 없다. 권한 검사는 `SUMMARY passed=1100 failed=0`이며 시험 행이 남지 않는다.
4. 기존 DB 컨테이너·DB 볼륨·인증서 볼륨·환경 및 비밀 설정을 보존한다. 모델·기존 S3 업무 객체를 이번 작업에서 변경하지 않는다.
5. 새 API 이미지와 GIS·3D 웹 마운트, 검증 뒤 기록한 배포 state의 commit이 목표 `b43ad672064c6ef3b2be9d824807c08c85b47ae2`와 일치한다. state의 previous는 실제 이전 릴리스를 가리킨다.
6. 기존 `verify_service`로 API·DB·저장소·모델 ready, nginx, 공개 GIS·3D·API 점검 화면과 공개 세션·잘못된 Bearer 거부를 확인한다. 기존 `worker=unknown`에 따른 전체 health 503은 별도로 기록한다.
7. `real`·`simulation` catalog의 새 분석 선택은 `cfg-segformer-b2-corridor-v1` 하나이고, GIS DaCUP 선택과 3D config ID 입력은 제거된다. 과거 DaCUP 설정·결과는 보존된다.
8. 기준 릴리스의 실제 실행·상태 확인 후 자동 배포를 재실행하여 Actions와 해당 SSM이 성공한다. `already_current`는 해당 버전의 재검사이며 새로운 코드 교체 증거와 구분한다.

## 원자료와 범위

- 서비스 자료가 담긴 dump·manifest·원본 진단 로그는 서버의 비공개 백업 폴더에 보존한다. 확정된 경로와 검사 수치·원자료 지문은 실행 후 결과에 기록한다.
- 이 폴더에는 비밀값·서버 주소·원본 DB 행을 넣지 않는다. 실행 근거의 비민감 요약·검사 결과와 검토한 실행 스크립트만 보관한다.
- 관찰값·판정은 사전 등록 때 비워 두었고 실행 뒤 같은 색인 행에 채운다. 실패한 시도와 재시도는 지우지 않는다. 기대를 바꾸는 추가 조정이 필요하면 별도 실행 기록으로 구분한다.
- 브라우저의 도착지 → 실제 촬영 → AI 분석 → 경로 전체 시연과 처리시간 KPI는 이번 배포 진단의 통과만으로 완료 처리하지 않는다.

## 실행 결과와 검증 범위

- [수동 전환 결과](EXP-20261110-02-upgrade-result.json): `outcome=verified`; 변경 전후 격리 복원 각각 잔여 불일치 0(원시 12), 기존 46개 업무 표·14,070행 원래 열 지문 일치, 권한 1,100 통과·0 실패.
- 실제 API 이미지·GIS/3D 마운트와 배포 state는 목표 커밋이며 DB head는 `e7c41a9d3b52`다. DB 컨테이너·DB/인증서 볼륨·환경·비밀 설정과 B2 모델을 보존했다.
- 외부 GIS·3D·API 점검 화면·photo-mode는 200이며 두 dataset catalog의 새 분석 설정은 각각 SegFormer B2 하나다. 이 조회 확인을 실제 브라우저의 촬영·AI·경로 전체 시연으로 해석하지 않는다.
- 비공개 백업 원자료: `/opt/firelane/backups/live-upgrade-pr438`. 기존 S3 객체 목록의 지문은 대조하지 않았다.
- 실제 실행 스크립트: [릴리스 준비](EXP-20261110-02-prepare_release.py), [백업·DB 변경·전환](EXP-20261110-02-upgrade_release.py).
- 자동 배포: [Actions 42761790178의 재실행 2회차](https://github.com/woongtopia/fire-lane/actions/runs/42761790178/attempts/2)와 SSM `8f5af8dd-8086-4c7e-9b6a-454906a66d3f`가 성공했다. 서버는 `already_current commit=b43ad672064c6ef3b2be9d824807c08c85b47ae2`를 반환했다. 이는 수동 배포한 버전의 재검증이며 새로운 서비스 교체를 뜻하지 않는다. [자동 재실행 근거](EXP-20261110-02-automatic-rerun.json)에 보존했고 최초 1회차의 스키마 보호 중단 기록도 유지한다.
- 공개 자산: `/`·`/js/ui/cctv-photos.js`·`/scene3d/integrated/analysis-panel.js`·`/scene3d/integrated/` 모두 HTTP 200이며 목표 커밋의 SHA-256과 일치했다. [조회 결과](EXP-20261110-02-public-assets.json)를 보존한다. 추가 진단 중 `/index.html`은 404였고 정식 GIS 경로 `/`로 재확인했다.
- 정리: 이번 작업의 서버 전송 폴더는 실행 기록을 비공개 백업 폴더로 보존한 뒤 정리했고 정리 SSM이 성공했다. S3 임시 객체 6개를 삭제한 뒤 해당 전송 경로의 `KeyCount=0`을 확인했다. 기존 업무 객체·이전 릴리스·백업은 정리 대상에 포함하지 않았다.
