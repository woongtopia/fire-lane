# 운영 ECS 서비스와 릴리스 역할

이 Terraform 구성은 서울 리전의 기존 `firelane-main` 클러스터, 로드 밸런서, 전용 데이터베이스와 이미지 저장소를 사용한다. 운영 웹·API의 실행 설정과 GitHub 태그 배포 역할을 관리한다.

## 인프라 변경

1. 운영 프로필 `firelane`로 로그인하고 `TF_VAR_aws_account_id`에 팀이 확인한 운영 AWS 계정 번호를 설정한다. 공용 S3 backend 설정 파일의 경로를 사용해 이 디렉터리에서 `terraform init -backend-config="<backend.hcl 경로>" -backend-config="key=main/service.tfstate"`를 실행한다.
2. 실행 중인 GitHub 운영 태그 배포가 끝난 뒤 `terraform plan`으로 변경 범위를 검토한다. 인프라를 적용하는 동안 운영 태그 배포를 시작하지 않는다. 새 릴리스나 롤백이 생기면 계획을 다시 만든다.
3. Terraform은 서비스가 실제 사용하는 태스크 리비전에서 두 이미지 digest를 읽는다. 환경 변수, 헬스체크, 메모리 등 실행 설정을 변경할 때도 이 이미지를 이어 쓴다. 최신 ACTIVE 리비전이 서비스와 다르면 적용을 중단한다. 실패한 배포가 롤백된 경우 서비스와 작업 이력을 확인하고 미사용 리비전을 정리하거나 후속 태그가 정상 배포된 뒤 다시 계획한다.
4. 서비스가 없는 빈 클러스터에 최초 구성할 때만 `bootstrap_image_digests`에 검증된 `api`, `web`의 ECR digest를 제공하고, 성공하면 해당 입력을 제거한다. 기존 서비스가 있으면 현재 서비스에서 읽는 기본 동작을 사용한다.

## GitHub 역할

`firelane-github-main-release`는 이 저장소의 `v*` 태그가 main의 `ecs-main-release.yml` 재사용 워크플로를 호출할 때 사용한다. 기존 GitHub OIDC 제공자와 고유 저장소 ID를 사용한다. 웹과 API 전용 ECR 저장소에 이미지를 올리고 단일 운영 서비스의 태스크 리비전을 바꿀 수 있다. AWS에서 리소스별 제한을 지원하지 않는 `DescribeTaskDefinition`은 서울 리전으로 범위를 제한한다.

API 시작 시 필요한 비밀은 태스크 실행 역할이 받는다. GitHub 역할은 비밀값을 읽을 필요가 없다. RDS 인증서 번들은 [AWS 서울 리전 공개 CA 번들](https://truststore.pki.rds.amazonaws.com/ap-northeast-2/ap-northeast-2-bundle.pem)을 사용한다.
