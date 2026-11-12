# EXP-20261111-02 — PR #450의 DB 변경 적용과 EC2 배포 복구

- 날짜·담당: 2026-11-11, 재웅(diyon13)·Claude.
- 사용자 요청: PR #450 병합 뒤 `schema_changed_manual_backup_migration_required`로 멈춘 자동 배포를 백업·격리 복원 검증 → DB 변경 적용 → 새 버전 배포 순서로 해결한다.
- 종류·용도: 진단, 해당없음(운영), KPI 없음. 폭·경로·5초 응답시간 평가 표본에 포함하지 않는다.
- 기준 문서: `docs/MASTER.md` §12-8, `infra/dev-deploy/README.md`, `infra/api/README.md`의 DB 백업과 격리 복원 확인. 절차와 스크립트는 EXP-20261110-02를 이번 커밋과 마이그레이션에 맞춰 고쳐 썼다.

## 입력과 사전 확인

- 목표 커밋: PR #450이 dev에 병합된 `23de477ecbb1bf6b8c048da3895c1b4049e3c801`.
- 기존 서비스: `d3eb752e0b25dc33f40789a6091df8a85f7e1b1c`; 서버 사전 조회의 DB revision은 `e7c41a9d3b52`, 대기·실행 중인 분석 작업 0.
- 목표 DB revision: `62d54a7c83bf`. `real`·`simulation`에 `incident_frame` 표를 만들고 `analysis_job`에 nullable `incident_id`·`direction_id`와 CHECK·외래 키를 더한다. 마이그레이션은 이전 3D 촬영 회차에서 조건이 맞는 사진을 `simulation.incident_frame`으로 옮긴다.
- 실패 근거: Actions `42975839671` 1회차가 서비스 교체 전에 중단됐다.
- 작업 전 서버 조회: 디스크 여유 18GiB, 기존 백업 도구·수신 도구의 지문 일치, 새 릴리스·출력 폴더 없음.
- 사진 입력·photo_id: 없음. 기존 업무 행의 지문과 운영 설정을 비교하는 진단이다.

## 실행 전에 정한 기대값

색인 행은 실행 뒤에 등록했다. 기대값은 실행 전에 전환 스크립트의 검사 조건으로 고정했고, 하나라도 어긋나면 스크립트가 기존 서비스를 되살리고 실패로 끝난다.

1. 변경 전·후 백업이 각각 `source_stable=true`이고 격리 복원 잔여 불일치가 0이다.
2. DB 변경 후 기존 모든 업무 표의 행 수와 원래 열 기준 행 지문이 일치한다.
3. DB head는 `62d54a7c83bf` 한 개다. 구조 차이는 `analysis_job`의 새 열 둘·CHECK·외래 키와 `incident_frame` 표의 것만 허용한다. 허용 목록은 실행 전에 로컬 임시 DB에서 같은 마이그레이션을 돌려 모두 걸리는 것을 확인했다.
4. `analysis_job`의 새 열은 기존 행에서 모두 NULL이고, `real.incident_frame`은 0행이며, `simulation.incident_frame`의 모든 행은 같은 신고의 촬영 회차 항목에 근거가 있다.
5. 권한 검사는 실패 0이다. 검사 수는 새 표만큼 늘어난다.
6. DB 컨테이너·DB 볼륨·인증서 볼륨·환경·비밀 설정을 보존한다.
7. 새 API 이미지와 GIS·3D 마운트, 배포 state의 commit이 목표 커밋과 일치한다.
8. 자동 배포를 재실행하면 성공한다. 이는 수동 배포한 버전의 재검증이다.

## 실행 결과와 검증 범위

- [수동 전환 결과](EXP-20261111-02-upgrade-result.json): `outcome=verified`; 변경 전후 격리 복원 각각 잔여 불일치 0(원시 12), 기존 46개 업무 표·14,119행 원래 열 지문 일치, 권한 1,144 통과·0 실패.
- 구조 차이 71개가 모두 허용 목록에 걸렸고 분류되지 않은 차이는 없었다. 사라진 항목은 마이그레이션 번호와 `simulation.analysis_job`의 행 지문(새 열 추가)뿐이다.
- 옮겨진 프레임은 `real` 0행, `simulation` 0행이다. 신고에 연결된 촬영 회차 11개가 있었지만 마이그레이션의 조건에 맞는 사진이 없었다. 원인은 따로 조사하지 않았다. 기존 신고의 확정 색은 새 촬영부터 쌓인다.
- 실제 API 이미지·GIS/3D 마운트와 배포 state는 목표 커밋이며 DB head는 `62d54a7c83bf`다. DB 컨테이너·DB/인증서 볼륨·환경·비밀 설정과 B2 모델을 보존했다. downgrade는 하지 않았다.
- 외부 GIS `/`·3D `/scene3d/integrated/`·`/api-check.html`·`/api/photo-mode`는 200이고 `real`·`simulation` catalog도 200이다. 이 조회 확인을 실제 브라우저의 촬영·AI·경로 전체 시연으로 해석하지 않는다. 막힘 → 우회 → 복귀 화면 확인은 하지 않았다.
- 비공개 백업 원자료: 서버 `/opt/firelane/backups/live-upgrade-pr450`. 기존 S3 객체 목록의 지문은 대조하지 않았다.
- 실제 실행 스크립트: [릴리스 준비](EXP-20261111-02-prepare_release.py), [백업·DB 변경·전환](EXP-20261111-02-upgrade_release.py).
- 자동 배포: [Actions 42975839671의 재실행 2회차](https://github.com/woongtopia/fire-lane/actions/runs/42975839671/attempts/2)가 성공했다. 수동 배포한 버전의 재검증이며 새로운 서비스 교체를 뜻하지 않는다.
- 정리: 서버 전송 폴더는 실행 기록을 비공개 백업 폴더로 옮긴 뒤 지웠고, S3 임시 객체 4개를 삭제한 뒤 해당 경로에 남은 객체 0개를 확인했다. 기존 업무 객체·이전 릴리스·백업은 건드리지 않았다.
