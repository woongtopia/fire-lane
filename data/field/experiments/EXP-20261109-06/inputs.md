# EC2 dev 자동 배포 실패 해소·최신 dev 4a7f2540 수동 전환

- 사용자 요청: 2026-11-05 마지막 성공(dev 51c0a7ae) 뒤 dev에 마이그레이션 4개(91d4e68c0a2f, fa99c51b9ed0, d2e3f4a5b6c7, 8f31c74b6ea2)가 추가되어 EC2 dev 자동 배포가 `schema_changed_manual_backup_migration_required`로 멈춤(Actions 42572551352, 42577084632, 42578831341). 11/5 EXP-20261105-08과 같은 수동 절차로 해소.
- 기준: 목표 dev 4a7f25400655c2d0592026565e52532f07508d38. 현재 서비스 51c0a7ae / DB revision c361d57d1805.
- 도구: 11/3 검증기 db_backup.py(sha 57a0f623…, 서버 /var/tmp 보존본) 재사용; 배포 헬퍼 deploy_ec2_release.py(sha ee978197…); 수동 단계 스크립트 prepare_release.py·upgrade_release.py(서버 /var/tmp/firelane-dev-deploy.20261109, 사본은 이 폴더). 모델 폴더 /opt/firelane/shared/model-b2 유지.
- 종류·용도: 진단(운영 작업). 평가용/튜닝용 해당 없음, KPI 없음. KPI 표본에 세지 않는다.
- 사전 기대(실행 전):
  1. 변경 전 백업의 격리 복원 불일치 0
  2. 마이그레이션 뒤 기존 표의 행 지문 보존
  3. 권한 검사 SUMMARY failed=0
  4. API·edge 교체 뒤 health 통과
  5. 배포 state가 commit=4a7f2540, previous=51c0a7ae로 기록
- 보존 확인: DB 컨테이너·볼륨·인증서 볼륨·.env/.secrets·토큰 파일 변경 없음. 실패 시 이전 이미지로 롤백하고 추가된 DB 변경은 되돌리지 않음(downgrade 미지원).
- 원자료 위치: 서버 /opt/firelane/backups/live-upgrade-20261109 (upgrade-result.json, before/after-restore.json, migration-differences.json, privileges.log, 백업 2개). 저장소에는 요약 JSON·스크립트 사본·upgrade 실행 출력만 둔다.
- 토큰·자격증명·개인정보와 큰 원자료는 이 폴더에 넣지 않는다.
- 2026-11-10 PR 검사 보완: 저장소의 upgrade 스크립트 사본에서 권한 변경·파일 교체 호출 2줄을 같은 동작의 `Path` 메서드로 정리했다. 11/9 실제 실행 당시 사본은 커밋 `660a6f6f`에 보존되어 있으며, 이 정리 후 운영 스크립트를 다시 실행하지 않았다.
