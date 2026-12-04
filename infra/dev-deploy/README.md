# 기존 EC2의 dev 자동 배포

`dev` push의 `검사`가 성공하면 `PR 관리·개발 배포`가 `dev`에서 EC2 작업을 실행해 그 커밋을 기존 팀 시험 EC2에 배포한다. [운영 GIS](https://firelane.co.kr/)는 [ECS 버전 태그 배포](../api/README.md#운영-ecs-버전-태그-배포)로 갱신한다. GitHub Pages는 [main 정적 지도](https://woongtopia.github.io/fire-lane/)와 [dev 정적 지도](https://woongtopia.github.io/fire-lane/dev/)를 제공한다. 구현·원격 설정·dev 반영·실제 첫 배포는 [이슈 #365](https://github.com/woongtopia/fire-lane/issues/365)의 근거로 구분한다. 현재 변경에는 기존 EC2 팀 화면의 HTTPS·인증 구성과 커밋 패키저를 재사용하기 위한 선행 파일, dev에 없던 3D 공통 API 촬영 분기가 포함된다. 최신 dev의 시나리오 저장·복원을 보존하며 3D 담당의 지정 승인을 거쳐 반영한다.

마지막으로 확인한 실제 배포 기록은 2026-11-11의 dev `23de477e`·DB head `62d54a7c83bf`다([EXP-20261111-02](../../data/field/experiments/EXP-20261111-02/inputs.md)). PR #450의 DB 변경을 백업·격리 복원 확인 뒤 수동 적용하고 같은 커밋의 API 이미지·GIS/3D 마운트·배포 state를 검증했다. [Actions `42975839671`의 2회차](https://github.com/woongtopia/fire-lane/actions/runs/42975839671/attempts/2) 성공은 이 수동 배포 버전의 재검증이다.

PR #432 자동 배포 당시 기록(2026-11-10 15:18 KST)은 dev `2b01bbce`다. PR #432 병합 후 자동 배포가 `outcome=deployed`로 완료됐다([배포 로그](https://github.com/woongtopia/fire-lane/actions/runs/42767465713/job/129667208329)). DB 마이그레이션 변경은 없으며 DB head는 `e7c41a9d3b52`를 유지한다.

PR #438의 DB 복구·배포 당시 기록(2026-11-10)은 dev `b43ad672`·DB `e7c41a9d3b52`다(EXP-20261110-02, [MASTER §12-8](../../docs/MASTER.md#12-8-배포)). PR #438의 새 열을 백업·격리 복원 검증 뒤 적용하고 같은 커밋의 API·GIS·3D를 반영했다. 로그인 없는 공통 공개 시연 모드를 유지하며 양쪽 dataset catalog는 SegFormer B2만 새 분석 선택으로 제공한다. 자동 배포 재실행은 `already_current`로 같은 버전의 재검증에 성공했다. 현재 실행 버전은 서버의 배포 state·이미지와 대조하며, 아래 날짜별 기록은 각 작업 당시 상태로 읽는다. 실제 브라우저의 사진→AI→경로 전체 흐름은 미검증이다.

2026-11-11 개발 도구 분리([#451](https://github.com/woongtopia/fire-lane/issues/451), DECISIONS §423): API 점검 페이지와 3D 합성 편집기는 저장소·로컬 실행에 남기고 새 EC2 릴리스의 공개 경로와 배포 파일에서 제외한다. GIS·3D 통합 화면에 필요한 공용 코드는 계속 배포한다. 아래 설명은 작업 브랜치 구현 기준이며 dev 반영·실제 EC2 배포는 이슈의 완료 조건으로 별도 확인한다.

## 흐름과 보호 조건

1. 같은 저장소·`dev` push·`contract.yml` 성공 기록을 확인한다. 수동 실행도 현재 dev의 성공한 검사만 선택한다.
2. 현재 dev와 SHA가 달라진 오래된 실행은 건너뛴다. 배포 중 실행은 취소하지 않고 직렬 처리한다. 새 커밋이 생긴 뒤 다음 성공 이벤트가 최신 버전을 배포한다.
3. `package_ec2_team.py`가 커밋 파일과 3D 생성 자료를 검증한다. 같은 커밋의 격리된 작업 폴더에서 `prepare_scene3d.py`가 GIS·카메라 확장 자료를 만든 뒤 `build_scene_version.mjs`로 `scene3d/integrated/scene-version.json`을 생성한다. 패키징 환경에는 Node.js 22가 필요하며 서버는 생성된 JSON을 정적으로 제공한다. 저장소 안의 건축물 대장 경로는 저장소 상대 경로로 기록하여 같은 커밋의 재패키징 결과를 같게 유지한다. 실패 후 재시도에서도 남아 있는 릴리스와 파일 바이트가 같아야 한다. `.env`·`.secrets`·모델·DB·Terraform·원천 대장은 묶지 않는다. 로컬 개발용 API 점검 HTML과 합성 편집기의 전용 진입 파일·시험 장면도 EC2 실행 묶음에서 제외하며 로컬 원본은 보존한다.
4. GitHub OIDC로 기존 계정의 임시 권한을 받고 기존 비공개 S3 `deploy/dev/<sha>/<run-attempt>/`에 암호화한 파일만 잠시 둔다. EC2는 자신의 기존 역할로 받는다. 계정·버킷 소유자를 확인하며 장기 AWS 키·GitHub 토큰을 서버에 전달하지 않는다.
5. 기존 Compose 프로젝트의 `api`·`edge`만 `--no-deps --no-build`로 교체한다. API 이미지 입력이 바뀌면 먼저 해당 SHA 이미지로 빌드한다. DB·인증서 볼륨, 모델, 기존 `.env`·`.secrets`는 보존한다.
6. 마이그레이션 파일·`alembic.ini`가 달라지면 **서비스 교체 전에 중단**한다. `MASTER §12-8`에 따라 백업·격리 복원 대조 → 수동 마이그레이션·기존 자료 보존 대조·권한 검사 → 해당 구조를 쓰는 기준 릴리스의 실제 실행·상태 확인 → 확인한 릴리스·이미지의 state 기록 → 최신 dev 자동 배포 순서로 진행한다. 무인 DB 변경은 지원하지 않는다.
7. 기존 컨테이너 안에서 운영 `HealthService`·DB·S3·모델 probe를 재사용한다. API·DB·저장·모델은 ready여야 하며 기존 worker=unknown은 별도로 유지한다. 새 공개 시연 릴리스는 nginx 설정, GIS `/`·3D `/scene3d/integrated/`의 무인증 200과 로컬 전용 두 화면의 404, 공개 모드·세션 메타데이터와 실제 API 조회 성공, 명시적인 잘못된 Bearer의 401을 확인한다. 사전 점검·같은 버전 재검증·복구는 검증 대상 릴리스의 점검 HTML 포함 여부로 화면 검사 조건을 고른다. 이전 공개 릴리스의 점검 페이지 200과 보호 릴리스의 무인증 401 조건은 보존한다. 자동 검사에 쓸 원문 토큰·웹 비밀번호를 복사하지 않는다. 실제 브라우저·WebGL·사진 분석·경로 전체 실행은 별도 검수다.
8. 교체나 검증이 실패하면 이전 이미지·화면으로 복구하고 실행을 실패로 남긴다. 시간 초과·중단 시 독립 실행한 CLI와 하위 Compose 프로세스 묶음을 먼저 종료하고 회수한다. 정리가 5초 안에 끝나지 않으면 `command_cleanup_failed_manual_recovery_required`로 중단하여 복구 명령이 기존 작업과 겹치지 않게 한다. 복구 자체도 실패하면 `rollback_failed_manual_recovery_required`로 알린다. 기존 DB 구조를 자동 변경하지 않으므로 코드 복구와 DB 복원을 혼동하지 않는다.

복구 전에 SSM이 종료되지 않도록 전송·빌드·확인·교체·복구의 대기를 함께 제한한다. 프로세스 정리 여유 60초를 포함한 구성별 최악 대기 합은 1,440초이고 SSM은 1,560초다. 상태 확인은 전체 60초 제한을 공유하며 최대 3회, 빌드는 최대 600초다. 시간 합과 SSM·Actions 상한의 여유는 회귀 검사에서 함께 대조한다.

자료 버전 파일은 브라우저와 같은 장면 로더·차량 프로필·고정 환경 설정으로 계산하며 [3필드 계약](../../src/contracts/scene_version.schema.json)을 따른다. 패키저는 생성 직후 같은 커밋의 도구로 재계산해 대조하고, 두 확장 자료와 함께 `manifest.json`의 `generated` 파일로 넣는다. 로컬에 남은 JSON은 복사하지 않는다. 생성기 실패나 저장 실패 시 준비 도구는 이전 확장 자료와 버전 파일을 복원한다. 이 생성은 과거 시나리오의 배치나 지문을 바꾸지 않는다. GIS 소비부·3D 제공자·자료 버전 파일을 함께 배포해야 하며, 제공자가 없는 서버에 소비부만 먼저 반영하면 새 촬영을 보류한다. 실제 목적지 입력 → 호환 시나리오 복원 → 새 촬영·분석 → GIS 사진 표시 검수는 별도로 수행한다([#494](https://github.com/woongtopia/fire-lane/issues/494)).

## 최초 연결

서버에서 `docker compose version`과 `docker buildx version`을 함께 확인한다. 현재 Compose 빌드는 buildx 0.17.0 이상을 요구한다. 2026-10-29 기존 EC2의 buildx 0.12.1로는 빌드가 시작되지 않아 Docker 공식 v0.38.1 Linux amd64 배포본을 SHA-256 `e25d5cd675092bb5d1d03632fdc46cdf3fede7b514dc5f023a105e00d3ce5ad4`로 확인해 시스템 CLI 플러그인 경로에 설치했다([공식 설치 안내](https://github.com/docker/buildx#manual-download)). 기존 OS 패키지·컨테이너·고정한 `bootstrap.sh`는 보존했다. 새 서버에서도 이 사전 확인이 필요하다.

`infra/dev-deploy`의 Terraform은 기존 인스턴스·버킷을 입력받아 GitHub OIDC와 배포 IAM만 관리하는 별도 state다. 기존 `infra/ec2-ai-test`의 EC2·네트워크 state를 옮기지 않는다. `terraform.tfvars.example`을 참고해 Git 제외 설정을 만들고 계획이 IAM/OIDC 추가만 포함하는지 확인한 뒤 적용한다. state·실제 계정 연결값은 Git에 넣지 않는다. 기존 OIDC가 있으면 `oidc_provider_arn`으로 재사용한다.

출력 `github_repository_variables`의 여섯 값을 저장소 Actions Variables에 설정한다. 이 값은 대상·역할 식별자이며 비밀키가 아니다. workflow에 environment를 추가하면 OIDC subject가 바뀌므로 현재 dev ref 전용 신뢰 정책도 함께 검토해야 한다.

IAM 신뢰 조건은 저장소의 실제 OIDC 형식과 일치해야 한다. `gh api repos/woongtopia/fire-lane/actions/oidc/customization/sub`로 확인하며, 현재 저장소는 `use_immutable_subject=true`이므로 소유자·저장소 고유 ID가 포함된 `repo:woongtopia@311095118/fire-lane@1317423769:ref:refs/heads/dev`만 허용한다. ID 없는 예전 형식은 인증에 실패한다([GitHub 공식 안내](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws#configuring-the-role-and-trust-policy)). 다른 저장소·브랜치까지 허용하는 와일드카드로 넓히지 않는다. `configure-aws-credentials@v4`에는 지원하지 않는 `allowed-account-ids`를 전달하지 않으며 전송 도구의 STS 계정 확인으로 다른 계정의 S3·SSM 실행을 차단한다.

서버에는 root 전용 `/etc/firelane/dev-deploy.json`과 `/etc/firelane/dev-deploy-state.json`, `tools/fetch_dev_release.py`의 고정 사본 `/usr/local/lib/firelane/fetch_dev_release.py`를 설치한다. 설정에는 실제 기존 경로를 넣는다.

```json
{
  "account_id": "<기존 계정 ID>",
  "bucket": "<기존 비공개 버킷>",
  "project": "<현재 Compose 프로젝트>",
  "release_root": "/opt/firelane/releases",
  "state_file": "/etc/firelane/dev-deploy-state.json",
  "env_file": "/opt/firelane/releases/<현재 SHA>/code/.env",
  "secrets_dir": "/opt/firelane/releases/<현재 SHA>/code/.secrets",
  "public_host": "<기존 HTTPS 호스트>",
  "min_free_bytes": 6442450944
}
```

최초 state는 Docker로 확인한 실제 현재 릴리스·이미지를 기록한다. 경로는 release_root 안이어야 하고 원본 `.env`·`.secrets`가 든 기준 릴리스는 계속 보존한다.

```json
{
  "commit": "<현재 전체 커밋 SHA>",
  "release": "/opt/firelane/releases/<현재 SHA>/code",
  "image": "firelane-api-ai:<현재 전체 커밋 SHA>"
}
```

GitHub Actions는 매번 정확한 커밋의 서버 배포 도구를 전달하고 해시를 확인한다. 고정 fetch helper의 변경은 인프라 담당이 같은 경로에 별도 설치한다. 실제 첫 성공 전에는 자동 배포가 완료됐다고 기록하지 않는다.

## 비용과 보관

공개 시연은 2026년 12월 11일까지 제공한 뒤 종료할 계획이다(DECISIONS §402). 공개 설정이 서버·S3·디스크의 자동 종료나 비용 0을 보장하지 않는다. 종료 예약·자원 정리·보관 여부는 별도 운영 작업이며 이번 코드에는 자동 종료를 추가하지 않는다.

새 EC2·S3 버킷·ECR·CodeBuild·CodePipeline은 만들지 않는다. EC2의 SSM Run Command와 IAM/OIDC 자체는 추가 이용료가 없다([AWS SSM](https://docs.aws.amazon.com/systems-manager/latest/userguide/run-command.html), [AWS IAM](https://docs.aws.amazon.com/IAM/latest/UserGuide/introduction.html)). 기존 EC2·디스크·S3 사용량은 기존 요금 기준이며 임시 객체의 요청·보관 비용은 발생할 수 있다. 전송 객체와 서버의 전송 임시 폴더는 완료·실패 후 정리한다. S3 버전 관리가 켜지면 삭제 뒤 버전 보관 비용을 별도 확인한다.

이 저장소는 비공개이므로 GitHub Actions는 계정의 무료 할당량을 사용하고 초과하면 GitHub 비용이 발생할 수 있다([공식 안내](https://docs.github.com/en/billing/concepts/product-billing/github-actions)). 기존 contract를 재사용하고 중복 검사·주기적 polling workflow를 추가하지 않는다. UV 캐시와 기존 EC2 Docker 캐시를 사용하며 API 입력이 같으면 재빌드하지 않는다.

2026-10-27 조회에서 조직의 기존 Actions 과금 예산은 월 10달러이며 `prevent_further_usage=true`였다. 이 상한은 변경하지 않았다. 한도에 도달하면 Actions 검사·배포가 중단될 수 있으며 EC2는 마지막 성공 버전을 유지한다. 실제 사용료는 GitHub Billing에서 확인한다.

과거 릴리스·Docker 이미지 자동 삭제는 승인 검토에서 거부되어 구현하지 않았다. 보관량이 계속 늘 수 있으므로 담당자가 확인하며, 빌드 전 기본 6GiB 미만이면 중단한다. 디스크를 자동 확장하거나 새 서버를 만들지 않는다. 삭제·보관 정책을 추가하려면 대상·보존 범위를 따로 검토한다.

## 중지와 실패 확인

```powershell
gh variable set EC2_DEV_DEPLOY_PAUSED --body true --repo woongtopia/fire-lane
# EC2 배포 재개 후 현재 dev의 검증된 커밋으로 재시도
gh variable set EC2_DEV_DEPLOY_PAUSED --body false --repo woongtopia/fire-lane
gh workflow run pr-conflict.yml --ref dev -f operation=ec2 --repo woongtopia/fire-lane
```

이 저장소 변수는 다음 EC2 배포부터 적용되며, 지정 승인과 Pages 작업은 계속 실행된다. 이미 진행 중인 서비스 교체를 강제로 취소하지 않는다. Actions 실행 로그에서 게이트·배포 결과를 보고, 상세 단계는 해당 EC2의 비공개 SSM 명령 결과와 `/etc/firelane/dev-deploy-state.json`의 `commit`·`release`·`image`·`previous`를 확인한다. 배포 로그에 `.env`·Compose 확장 설정·토큰·서명 URL을 출력하지 않는다. 현재 API가 정상인지를 먼저 확인하고, 수동 복구가 필요하면 state의 이전 릴리스·이미지와 동일한 Compose 프로젝트·기존 env 파일로 api·edge만 재생성한다. `docker compose down -v`나 새로운 project name을 사용하지 않는다.

`schema_changed_manual_backup_migration_required`는 state가 가리키는 릴리스와 새 묶음의 마이그레이션 파일 지문이 다르면 발생한다. 실제 DB revision은 별도로 확인한다. DB만 올리고 이전 state를 유지하면 같은 차단이 반복된다. 기존 릴리스 파일을 덮어 지문을 맞추거나 실행·검증 전 새 SHA로 state를 앞당기지 않는다. 위 순서로 실제 기준 릴리스를 확인한 뒤 최신 dev를 자동 배포하고, Actions·SSM 성공과 state·실행 이미지·화면 경로의 일치를 대조한다. `already_current`는 현재 버전의 상태 확인이며 새 SHA로 교체됐다는 증거는 아니다. 이 수동 기준 갱신 순서는 운영 절차이며 자동 검사가 대신 수행하지 않는다.

2026-10-30 변경 후 복원 대조에서는 `real`·`simulation`의 `ck_scenario_counts`·`ck_capture_request_destination` 네 CHECK가 괄호 묶음만 다르게 출력돼 원시 불일치 8건이 발생했다. 실패 기록을 보존하고 해당 네 원문 쌍만 고정해 경계값 404개·SQL 삼값 논리 81개에서 차이 0, 그 밖의 snapshot 차이 0을 별도로 확인했다. 이 사례의 수동 동등성 확인이며 복원 비교기·스키마 보호 조건을 완화하거나 다른 불일치를 허용한 것은 아니다.

2026-11-03 복원 비교 보완은 DECISIONS §408와 [DB 백업 안내](../api/README.md#db-백업과-격리-복원-확인)를 따른다. 새 백업의 PostgreSQL 보조 비교값으로 확인한 CHECK 표현 차이만 구분하며, 위 마이그레이션 지문 보호 조건은 유지한다. `schema_changed_manual_backup_migration_required`는 백업·복원 실행 결과가 아니라 서비스 교체 전 중단 사유다. 같은 배포만 재실행하지 말고 실제 DB revision과 준비한 기준 릴리스를 함께 확인한다.

팀 로그인 전환을 포함한 릴리스를 올릴 때는 기존 사용자 토큰과 로그인 ID의 대응·비밀번호 전달 준비도 먼저 확인한다. 구 API가 모르는 로그인 필드를 운영 토큰 파일에 미리 추가하지 않는다. 원본을 보존한 별도 후보 파일에서 준비하고 최신 API·edge 전환과 함께 적용하며, 되돌릴 때도 구 API와 구 토큰 설정을 함께 복구한다. 기존 공유 Basic 계정을 임의의 개인 권한에 연결하지 않는다. 이 순서는 운영 권고이며 자동 배포가 계정 준비를 대신하지 않는다.

2026-11-03 실제 수동 적용(EXP-20261103-04): 위 보호 조건에서 중단된 최신 dev `6c1f0770`을 사용자 승인 아래 배포했다. 변경 전후 백업·격리 복원 잔여 불일치 0과 기존 업무 행 보존을 확인하고 DB를 `b250c46c0794`까지 적용했으며 권한 검사 924개를 통과했다. 팀 로그인 전환 후 실제 API 이미지·GIS/3D 경로와 인증 동작을 검증한 뒤 state를 해당 커밋으로 갱신했다. 기존 DB 컨테이너·DB/인증서 볼륨·로그인 외 설정은 보존했다. 이는 SSM의 실제 수동 배포 성공 기록이며 앞서 실패한 Actions 실행을 성공으로 바꾸거나 자동 재배포 성공을 대신하지 않는다. 세부 결과는 [MASTER §12-8](../../docs/MASTER.md#12-8-배포)을 따른다.

2026-11-09 실제 수동 적용(EXP-20261109-06): PR #414·#430의 마이그레이션 4개로 멈춘 최신 dev `4a7f2540`을 사용자 승인 아래 같은 순서로 반영했다. 릴리스 파일을 직접 쓸 때는 기존 릴리스와 같은 권한(디렉터리 755·파일 644)이어야 한다. 0600으로 쓰면 Docker 빌드의 비관리자 단계가 폭 계산기를 읽지 못해 빌드가 실패한다. 변경 전후 백업·격리 복원 불일치 0, 기존 행 보존, 권한 검사 1,096개 통과 뒤 state를 갱신했고 Actions 수동 재실행은 `already_current`로 성공했다. 세부는 [MASTER §12-8](../../docs/MASTER.md#12-8-배포)을 따른다.

2026-11-10 실제 수동 적용(EXP-20261110-02): PR #438의 `e7c41a9d3b52`로 멈춘 dev `b43ad672`를 사용자 승인 아래 반영했다. 변경 전후 백업의 격리 복원은 각각 잔여 불일치 0(원시 12는 기존 PostgreSQL CHECK 표기 차이)이었고 기존 46개 업무 표·14,070행의 원래 열 지문과 권한 검사 1,100개 통과를 확인했다. DB·인증서 볼륨·환경·비밀 설정을 보존하고 새 API 이미지·웹 마운트·상태 검증 뒤 state를 갱신했다. 외부 GIS·3D·API 점검 화면과 photo-mode는 200, 두 catalog는 B2 한 개를 반환했다. [Actions `42761790178`의 재실행 2회차](https://github.com/woongtopia/fire-lane/actions/runs/42761790178/attempts/2)와 SSM이 성공했다. 서버의 `already_current`는 수동 배포한 버전의 재검증이며 새로운 서비스 교체는 아니다. 공개 GIS·3D와 변경 JS 자산의 SHA-256이 목표 커밋과 일치했고 이번 서버 전송 폴더·S3 임시 객체 정리도 확인했다. 실제 촬영·AI·경로 전체 시연은 미검증이며 세부는 [MASTER §12-8](../../docs/MASTER.md#12-8-배포)을 따른다.

2026-11-03 당시 dev EC2는 팀원 4명의 로그인만 허용하는 개발 환경이었고, 같은 날 PR #403의 공개 시연 모드가 자동 배포된 뒤 11/5 dev `02494eb2`까지 로그인 없는 공개 모드로 운영한 기록이 있다. 당시 사용자 요청으로 멘토 계정을 제거한 뒤 해당 로그인 401과 팀원 4명의 정상 로그인을 재확인했다. main은 이후 누구나 도착지 입력·촬영·AI 분석·경로 결과의 같은 흐름을 사용하게 하는 방향이며 공개 기능을 조회만으로 제한하지 않는다. 이 임시 개발용 접근 제한을 main 공개 정책으로 확정하지 않는다. 앞의 11/3 수동 배포 자체에는 공개 모드 전환·DaCUP 런타임·브라우저 전체 시연 검증이 포함되지 않았다.

## 로컬 확인

```powershell
uv run pytest tests/test_ec2_dev_workflow.py tests/test_deploy_ec2_release.py tests/test_dev_deploy_iam.py tests/test_package_ec2_team.py tests/test_ec2_team_site.py tests/test_api_compose_https.py -q
node --test scene3d/cctv/capture-mode.test.mjs scene3d/integrated/cctv-capture.test.mjs scene3d/integrated/scenario-session.test.mjs
```

Linux에서는 `test_child_process_stops_before_rollback`이 실제 부모·자식 프로세스를 띄워 시간 초과·중단 뒤 복구 전후에 자식의 지연 작업이 실행되지 않는지 확인한다. Windows에서는 해당 POSIX 검사가 건너뛰어진다. 패키징 검사는 실제 GIS 생성기를 거쳐 같은 커밋의 두 패키지 바이트를 비교하고 첫 모의 배포 실패 뒤 재시도가 성공하는지 확인한다.

모의 실패·복구 검사는 실제 AWS 장애 복구를 대신하지 않는다. 실제 배포 SHA·Actions 실행·인증된 조회 근거는 이슈와 PR에 남긴다.
