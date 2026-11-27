# dev 자동 배포 (팀 EC2)

`dev`에 push한 커밋이 `contract` 검사를 통과하면 [`ec2-dev.yml`](../../.github/workflows/ec2-dev.yml)이 그 커밋을 팀 EC2(Docker Compose)에 배포한다.
이 폴더의 Terraform은 기존 EC2·S3 버킷을 그대로 두고, 배포에 쓰는 GitHub OIDC와 배포 IAM 역할만 관리한다.
`main` 릴리스 태그(v0.11~v0.13)는 별도 workflow([`ecs-main-tag.yml`](../../.github/workflows/ecs-main-tag.yml))로 ECS(https://firelane.co.kr)에 배포하며 이 문서의 범위가 아니다.

## 실행

배포는 자동으로 돈다. 사람이 쓰는 명령은 중지·재시도와 로컬 검사뿐이다. 저장소 루트에서 실행한다.

```powershell
# 다음 배포 중지 / 다시 켜기 / 현재 dev의 성공한 검사로 재시도
gh workflow disable ec2-dev.yml --repo woongtopia/fire-lane
gh workflow enable ec2-dev.yml --repo woongtopia/fire-lane
gh workflow run ec2-dev.yml --ref dev --repo woongtopia/fire-lane

# 배포 도구 로컬 검사
uv run pytest tests/test_ec2_dev_workflow.py tests/test_deploy_ec2_release.py tests/test_dev_deploy_iam.py tests/test_package_ec2_team.py tests/test_ec2_team_site.py tests/test_api_compose_https.py -q
```

중지는 다음 배포만 막고, 이미 진행 중인 교체를 취소하지 않는다.

## 배포 흐름

| 단계 | 하는 일 | 자세히 |
|---|---|---|
| 1. 검사 확인 | 같은 저장소 `dev` push의 `contract.yml` 성공만 배포한다. 현재 dev와 다른 오래된 실행은 건너뛴다 | [흐름과 보호 조건](DETAILS.md#흐름과-보호-조건) |
| 2. 묶기 | [`package_ec2_team.py`](../../tools/package_ec2_team.py)가 커밋 파일과 3D 자료 버전 파일을 묶는다. `.env`·비밀·모델·DB·Terraform은 넣지 않는다 | [흐름과 보호 조건](DETAILS.md#흐름과-보호-조건) |
| 3. 전달 | GitHub OIDC 임시 권한으로 비공개 S3에 잠시 올리고, EC2가 자기 역할로 받는다 | [최초 연결](DETAILS.md#최초-연결) |
| 4. 교체·확인 | Compose의 `api`·`edge`만 교체하고 API·DB·저장소·모델 상태와 화면 경로를 확인한다 | [흐름과 보호 조건](DETAILS.md#흐름과-보호-조건) |
| 5. 실패 시 복구 | 이전 이미지·화면으로 되돌리고 실행을 실패로 남긴다 | [중지와 실패 확인](DETAILS.md#중지와-실패-확인) |

DB 마이그레이션 파일이 바뀌면 서비스 교체 전에 멈춘다(`schema_changed_manual_backup_migration_required`).
이때는 백업·격리 복원 확인 뒤 수동으로 마이그레이션하고 기준 릴리스를 기록한 다음 자동 배포를 다시 돌린다.
순서는 [MASTER §12-8](../../docs/MASTER.md#12-8-배포)과 [중지와 실패 확인](DETAILS.md#중지와-실패-확인)을 따른다.

## 이 폴더

| 파일 | 내용 |
|---|---|
| [`main.tf`](main.tf) · [`variables.tf`](variables.tf) | GitHub OIDC 공급자(없을 때만)·배포 IAM 역할·EC2 역할의 배포 묶음 읽기 권한과 저장소 Variables 출력 |
| [`terraform.tfvars.example`](terraform.tfvars.example) | 입력 예시. 실제 값·state는 Git에 넣지 않는다 |
| [`DETAILS.md`](DETAILS.md) | 서버 설정 파일·시간 제한·비용·날짜별 배포 기록 |

서버 쪽 도구는 [`deploy_ec2_release.py`](../../tools/deploy_ec2_release.py)(교체·복구)와 [`fetch_dev_release.py`](../../tools/fetch_dev_release.py)(묶음 받기)다.
처음 연결할 때의 Actions Variables·서버 설정 파일 형식은 [최초 연결](DETAILS.md#최초-연결)에 있다.

## 더 읽기

- [상세 기록](DETAILS.md) — 보호 조건, 최초 연결, [비용과 보관](DETAILS.md#비용과-보관), [로컬 확인](DETAILS.md#로컬-확인), 날짜별 수동 배포 기록
- [MASTER §12-8 배포](../../docs/MASTER.md#12-8-배포) — 실제 배포 결과와 운영 절차
- [루트 README](../../README.md) — 프로젝트 전체 구성과 바로 보기 주소
