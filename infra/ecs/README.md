# 운영 버전 배포

팀원 승인과 검사를 마친 dev → main 릴리스에 사람이 새 버전 태그를 붙인다. 버전은 `v0.12`, `v0.12.1` 형태를 쓴다. 운영 대상은 서울 리전의 `firelane-main` 서비스다. 개발 EC2는 기존의 dev 검사 성공 이벤트로 배포한다. [팀 릴리스 절차](../../docs/MASTER.md#12-8b-릴리즈-절차)

## 배포 시작

GitHub에서 릴리스 PR이 main에 병합된 것을 확인한다. 로컬에서 아래와 같이 병합된 커밋과 선택한 버전 번호를 확인한 뒤 태그 하나를 올린다. 예시의 버전 번호는 사용할 새 버전으로 바꾼다.

```bash
git fetch origin main --tags
git log -1 --oneline origin/main
git tag -a v0.12 origin/main -m "FireLane v0.12"
git push origin refs/tags/v0.12
```

GitHub Actions의 **운영 버전 태그 배포**에서 결과를 확인한다. 워크플로는 GitHub의 현재 태그, 이벤트 커밋과 main의 병합 이력을 대조한다. 웹은 태그의 GIS·3D 자료를 생성하고, API는 태그의 코드와 체크섬이 고정된 모델을 사용한다. 두 이미지를 `firelane/main-web`과 `firelane/main-api`에 올린 뒤, 현재 태스크 정의의 배포 설정을 복사해 두 이미지 주소만 새 다이제스트로 교체한다.

ECS가 목표 리비전에 안정화되면 실행 중인 컨테이너의 이미지, 운영 HTTPS의 GIS·3D 문서와 시나리오 API를 확인한다. UI에서 장면을 복원하는 전체 브라우저 검증은 버전별 시연 검수에서 수행한다. 운영 데이터베이스 마이그레이션이 필요한 릴리스는 기존 서비스와 호환되도록 별도로 준비한다.

## 재시도와 복구

운영 3D 자료는 태그 소스와 잠금 파일을 사용해 Windows에서 생성한다. 같은 자료를 Linux에서 생성했을 때 표시 좌표 한 곳이 1mm 달라져 저장 시나리오의 지문이 바뀐 사례가 있다. Linux는 같은 실행에서 받은 웹 빌드 파일의 SHA-256을 검증하고 이미지를 만든다. GitHub의 중간 빌드 파일 보관 기간은 하루다. 보관 기간이 지난 실패 건은 전체 작업을 다시 실행한다.

생성 결과가 [운영 장면 지문](release/scene-fingerprint.txt)과 다르면 ECS 갱신 전에 중단한다. 장면 자료를 의도적으로 바꾸는 버전은 기존 시나리오의 호환본을 확인한 뒤 태그 소스에 새 기준을 반영한다. 배포 후에는 운영 도메인의 실제 지문도 빌드 결과와 대조한다.

이미지 빌드 중 하나가 실패하면 ECS는 기존 버전을 계속 제공한다. 실패한 실행을 GitHub에서 재실행하면 이미 올라간 이미지의 Git 커밋·버전 라벨을 확인하고 남은 작업을 진행한다. ECR의 운영 태그는 덮어쓸 수 없다. 실행 중인 서비스보다 낮은 버전의 재배포는 거부한다.

ECS는 새 태스크의 상태 검사가 실패하면 이전 정상 배포로 복구한다. 배포 스크립트도 실제 태스크와 운영 HTTPS를 확인하고, 검사가 실패하면 이전 리비전으로 복구를 요청한 뒤 상태를 확인한다. GitHub 실행 로그에서 복구 결과를 확인하고 원인을 수정한 후 재시도한다. [태그 이벤트](../../.github/workflows/ecs-main-tag.yml) · [배포 작업](../../.github/workflows/ecs-main-release.yml) · [검증·복구 코드](release/deploy.py)

## AWS 연결

GitHub에는 기존 저장소 변수 `AWS_DEPLOY_ACCOUNT_ID`를 사용한다. AWS는 저장소의 버전 태그와 보호된 main에 있는 재사용 워크플로가 일치할 때만 `firelane-github-main-release` 역할의 임시 권한을 발급한다. 개발 역할과 운영 역할은 별도로 관리한다. 서비스 주소는 [운영 GIS](https://firelane.co.kr/)와 [3D 보관함](https://firelane.co.kr/scene3d/integrated/)이다.
