# FireLane 비공개 S3 시험 환경

#251의 실제 저장소 확인에 쓸 서울 리전 비공개 버킷과 시험 역할이다.
사진 API·서버·DB 배포는 포함하지 않는다. 기본 입력은 합성 자료이며,
2026-10-16에는 사용자가 지정하고 번호판 마스킹을 확인한 현장 사진 1장을 일회 시험했다.
이 허용을 다른 실제 사진이나 운영 자료의 업로드 허용으로 확대하지 않는다.
기준은 `outputs/05_시스템및연동설계서.md` §7과 `docs/MASTER.md` §18-9다.

실행 위치는 계정별로 구분한다. `infra/s3-test`의 기존 state·tfvars·plan은 이전 시험
계정의 기록이다. **인공지능사관학교 계정은 `infra/s3-aica-test`에서 실행한다.**
새 실행 위치는 이 폴더의 코드만 모듈로 재사용하며 기존 계정의 관리 기록은 읽지 않는다.

## 만드는 것과 이유

| 구성 | 역할 |
| --- | --- |
| S3 버킷 1개 | 합성 자료와 별도로 허용·검토한 사진의 저장·조회·실패 정리 시험 |
| 공개 차단 4개, ACL 비활성화 | 파일이나 버킷이 공개 접근으로 바뀌는 경로 제한 |
| SSE-S3 암호화, HTTPS 강제 | 저장 파일과 전송 연결 보호 |
| 버전 관리 Disabled | 이번 시험의 삭제 확인을 단순하게 유지. 운영 버전·보관정책(#255)과 구분 |
| 시험 IAM 역할 1개 | 지정한 현재 계정의 IAM 사용자만 임시로 맡는 제한된 권한 |

시험 역할은 이 버킷의 `real/photo/*`, `real/manifest/*`,
`simulation/photo/*`, `simulation/manifest/*`만 저장·조회·삭제한다.
기본은 합성 파일로 검사하며, 이번 마스킹한 현장 사진은 `real/photo/`에 넣었다.
이 역할은 API 저장 기능 시험용이며 viewer·worker 역할을 대신하지 않는다.
버킷 목록 권한은 없는 파일의 HEAD 요청이 404로 돌아 정리 완료를 확인하는 데 필요하다.
다른 버킷, evidence 파일, 버킷 관리, 버전 삭제 권한은 부여하지 않는다.

## 이전 시험 계정의 준비와 계획 검토

Terraform 1.16.6, AWS provider 6.69.1을 사용한다. provider 잠금 파일은 공유하고
실제 계정 값·state·plan·provider 실행 파일은 Git에서 제외한다.
접근 키는 기존 AWS 프로필에서 읽으며 코드·tfvars에 넣지 않는다.

저장소 루트에서 실행한다. PowerShell에서는 점이 들어가는 옵션도 문자열로 묶는다.

```powershell
Copy-Item infra/s3-test/terraform.tfvars.example infra/s3-test/terraform.tfvars
# tfvars의 계정·버킷 이름·운영자 ARN을 실제 값으로 고친다.
terraform '-chdir=infra/s3-test' init
terraform '-chdir=infra/s3-test' fmt -check -recursive
terraform '-chdir=infra/s3-test' validate
terraform '-chdir=infra/s3-test' test
terraform '-chdir=infra/s3-test' plan '-out=review.tfplan'
```

예상 계정과 프로필을 확인하고 **8개 추가·0개 변경·0개 삭제** 계획을 검토한다.
8개는 버킷·역할과 그 보안 설정이며 버킷 8개가 아니다. 승인한 계획만 적용한다.

```powershell
terraform '-chdir=infra/s3-test' apply review.tfplan
terraform '-chdir=infra/s3-test' output
```

이번 PC에는 공식 ZIP과 SHA-256을 확인한 Terraform 실행 파일을
`$env:TEMP\firelane-terraform-1.16.6\terraform.exe`에 두었다.
임시 도구가 없어지면 [공식 다운로드](https://releases.hashicorp.com/terraform/1.16.6/)에서
같은 버전을 준비한다. state는 임시 폴더가 아닌 이 디렉터리에 남긴다.

## 이전 시험 계정의 역할로 접속

자원을 만드는 `default` 프로필과 파일을 시험하는 `firelane-s3-test` 프로필을 구분한다.
새 프로필에는 역할 ARN·원본 프로필 이름·리전만 저장하며 새 접근 키는 만들지 않는다.

```powershell
$testRoleArn = terraform '-chdir=infra/s3-test' output -raw test_role_arn
aws configure set role_arn $testRoleArn --profile firelane-s3-test
aws configure set source_profile default --profile firelane-s3-test
aws configure set region ap-northeast-2 --profile firelane-s3-test
aws sts get-caller-identity --profile firelane-s3-test
```

후속 파일 시험은 이 역할을 사용해야 최소 권한의 허용·거부를 실제로 검증할 수 있다.
공통 저장 코드의 `s3_client_from_environment()`에는 리전과 시험용 제한시간·시도 횟수를
명시하고 `S3ObjectStore`에는 Terraform의 버킷 출력을 전달한다.
로컬 API CLI에는 `--storage-config` 연결 옵션을 추가했다. 계정·프로필·버킷·제한값을
명시하는 방법은 [API 실행 안내](../api/README.md#로컬-api의-s3-연결-준비)를 따른다.
이 디렉터리의 기존 state·tfvars·plan은 이전 시험 계정의 것이다. 인공지능사관학교
계정으로 바꾸려면 별도 실행 위치와 state를 준비하며 기존 파일에 프로필만 덮어쓰지 않는다.
버킷 생성이나 CLI 설정만으로 `/photos`·마스킹 정책·S3 health가 완성되지는 않는다.

## 인공지능사관학교 계정의 생성 계획

`infra/s3-aica-test/main.tf`는 `../s3-test`를 단일 모듈로 호출한다. 버킷·권한 코드를
복제하지 않고, 실제 입력·state·plan·provider 초기화 자료를 새 실행 위치에 분리한다.
`.terraform.lock.hcl`도 새 위치에 두어 같은 provider 버전을 사용한다. 기존 폴더의
state·tfvars·plan·`.terraform`을 복사하거나 새 계정 값으로 덮어쓰지 않는다.

처음 준비할 때 `infra/s3-aica-test/terraform.tfvars.example`을 같은 폴더의
`terraform.tfvars`로 복사하고 실제 조회한 계정·사용자 ARN·버킷 이름을 넣는다.
이미 작성한 tfvars는 예시로 덮어쓰지 않는다. `aws_profile`은 현재 자원 준비용
`firelane`을 사용하며 API 파일 시험용 제한 역할 프로필과 구분한다.
Terraform 1.16.6·AWS provider 6.69.1에서 이 로그인 프로필을 직접 사용해 계획을 확인했다.
별도 접근 키나 인증 중계 프로필은 추가하지 않았다.

```powershell
# 저장소 루트에서, 위의 계정별 입력을 준비한 뒤 실행
terraform '-chdir=infra/s3-aica-test' init '-lockfile=readonly'
terraform '-chdir=infra/s3-aica-test' fmt -check
terraform '-chdir=infra/s3-aica-test' validate
terraform '-chdir=infra/s3-test' test # 공통 구성의 기존 모의 검사, 실제 AWS 자원 생성 없음
terraform '-chdir=infra/s3-aica-test' plan -input=false '-out=review.tfplan'
terraform '-chdir=infra/s3-aica-test' show review.tfplan
```

현재 PC의 Terraform 실행 파일은 앞 절의 임시 도구 경로에 있다. 최초 초기화에서는
기존 provider 캐시를 `-plugin-dir=../s3-test/.terraform/providers`로 재사용하고
새 위치의 잠금 파일로 일치 여부를 검사했다. 다른 PC는 위의 일반 `init`을 사용한다.

2026-10-19 로그인·계정 조회와 S3 버킷 목록 조회(0개)를 확인한 뒤 새 위치에서
**8개 추가·0개 변경·0개 삭제** 계획을 저장했다. 이어 사용자 승인으로 저장한 계획을
적용해 같은 수의 자원을 생성했다. 8개는 버킷 1개, 버킷 설정 5개, IAM 역할 1개와
권한 정책 1개다. 기존 계정의 state·tfvars·plan·잠금 파일은 적용 전후에도 SHA-256이 같았다.

```powershell
# 검토·승인한 계획을 적용한 명령. 이번 review.tfplan은 이미 적용한 기록이다.
terraform '-chdir=infra/s3-aica-test' apply -input=false review.tfplan
# 적용 후 실제 자원과 코드가 같은지 확인: 이번 결과는 No changes, 종료 코드 0
terraform '-chdir=infra/s3-aica-test' plan -input=false -detailed-exitcode
terraform '-chdir=infra/s3-aica-test' output
```

적용한 계획을 다시 사용하지 않는다. 다음 설정 변경은 새 계획을 만들고 변경·삭제 범위를
검토한다. 현재 버킷 이름·역할 ARN은 위 `output`으로 확인하며 새 state는 이 실행 폴더에
보존한다. 실제 입력·state·plan은 Git 제외 대상이다.

실제 AWS 조회로 기대 계정·서울 리전, 공개 차단 4개와 비공개 정책 상태,
`BucketOwnerEnforced`, AES256 암호화, 버전 관리 미활성을 확인했다. 새 버킷의
버전 관리 응답에 `Status`가 없는 것은 [한 번도 활성화하지 않은 상태](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetBucketVersioning.html)다.
계획에서 미확정이던 HTTPS 거절 정책과 역할 권한 정책도 실제 최종 JSON을 조회했다.
지정 사용자 한 명만 역할을 맡을 수 있으며, 해당 버킷의 조회 동작 2개와
네 사진·manifest 경로의 파일 동작 3개만 있는지 확인했다. 추가 관리형 정책은 0개,
인라인 정책은 예정한 1개이고 버킷의 객체 수는 0개였다.

### 제한 역할 접속과 실제 파일 시험

2026-10-19 `firelane-storage` 프로필을 새로 만들고 `firelane`에서 시험 역할을 맡도록
설정했다. 기존 다른 계정의 프로필은 보존한다. 아래는 최초 준비 명령이며 같은 이름의
프로필이 이미 있으면 대상 역할과 원본 프로필을 먼저 확인한다.

```powershell
$testRoleArn = terraform '-chdir=infra/s3-aica-test' output -raw test_role_arn
aws configure set role_arn $testRoleArn --profile firelane-storage
aws configure set source_profile firelane --profile firelane-storage
aws configure set region ap-northeast-2 --profile firelane-storage
aws sts get-caller-identity --profile firelane-storage
```

실제 STS 응답의 계정과 assumed-role을 확인한 뒤 기존 `new_object_key`와
`S3ObjectStore`로 네 허용 경로의 합성 PNG·JSON 저장, 크기·SHA-256·형식·전체 바이트 조회,
삭제 후 부재를 확인했다. 같은 키의 중복 쓰기와 익명 파일 조회는 거절됐다.
제한 역할의 evidence 쓰기·조회·삭제와 버킷 정책 조회도 AccessDenied였다.

첫 거부 시험은 없는 evidence의 GET을 403으로 기대해 실패했으나 실제 응답은 404였다.
목록 권한이 있는 요청의 [없는 객체 조회는 404가 될 수 있으므로](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html),
관리자가 무작위 키에 합성 시험 파일 하나를 준비하고 제한 역할로 기존 파일의 조회·삭제
거부를 검사하도록 고쳤다. 보정한 전체 시험은 통과했고 관리자가 그 시험 파일만 정리했다.
권한 정책이나 제품 코드는 바꾸지 않았다.

같은 역할의 임시 인증을 선택형 Compose로 전달해 실제 API·DB를 시작했다. UID 10001의
컨테이너에서 `load_object_storage`와 `prepare_manifest`를 재사용해 43바이트 합성 JSON의
저장·조회·삭제를 확인했다. 파일 동작은 공통 S3 어댑터 시험이며 DB 장부를 쓰지 않았다.
무인증 health는 401, 임시 viewer 토큰의 health는 API/DB ready와
storage/worker/model unknown인 503이었다. 설정·임시 인증 파일은 읽기 전용 연결이며
호스트의 전체 AWS 폴더는 제공하지 않았다.

실행은 OS 임시 폴더의 `firelane_aica_s3_trial_20261019.py`와
`firelane_aica_docker_verify.py`로 각각 종료 코드 0을 확인했다. 두 번째 도구는
`firelane_aica_container_s3_trial.py`를 컨테이너 표준입력으로 전달한다.
일회성 실제 AWS 시험으로 상시 CI나 사진 API 통합 시험이 아니다.
시험용 설정은 사진 69바이트·manifest 43바이트와 연결/읽기 5초/30초·총 2회이며
운영 상한(#243)은 확정하지 않았다. 마지막 목록 조회는 KeyCount 0·IsTruncated false였다.
시험 토큰 설정을 복원하고 API·DB를 원래 중지 상태로 돌렸으며 내보낸 임시 인증 파일을
제거했다. 로컬 제한 역할 프로필과 저장 설정은 다음 시험을 위해 보존했다.

### 공통 DB 장부와 실제 S3 통합 시험

2026-10-19 이어서 인공지능사관학교 S3와 별도 PostgreSQL 시험 DB를 함께 연결했다.
기존 `tools/test_api_postgres.py`가 만든 `firelane_api_test_<UUID>` DB와
`tests/test_api_postgres.py`의 마이그레이션·합성 참조 표를 재사용했다.
입력은 `simulation/manifest/`에 저장하는 합성 JSON이며 사진 승인 검증기를 추가하지 않았다.
`ObjectStorage`·`execute_idempotent_with_objects`·`S3ObjectStore`는 실제 공통 코드다.

| 검사 | 실제 확인 결과 |
| --- | --- |
| 정상 저장 | S3 크기·형식·해시·전체 바이트, DB 참조·장부 linked·요청 completed/201·요청번호 일치 |
| 재전송·충돌 | 같은 키/본문은 201 응답 재사용·업로드 1회·DB 행 1개, 다른 본문은 409 |
| DB 부분 실패·재시도 | S3 저장 뒤 실제 PostgreSQL NOT NULL 위반으로 500, 업무 행·요청 기록 롤백, S3 자동 삭제와 discarded/registration_failed 기록, 같은 키 재시도 201 |

부분 실패 검사는 시험 종료 정리 전에 S3 객체가 사라졌는지 확인했다. 테스트가 나중에
지운 결과를 공통 코드의 자동 보상 성공으로 세지 않는다. HTTP 호출은 프로세스 내부
TestClient의 시험 라우터이며 정식 `POST /photos`나 실행 중 Docker API를 통과한 검사가 아니다.
기존 합성 `test_photo` 표는 파일 참조 확인용으로만 사용했고 정식 photo DDL을 만들지 않았다.

이번 PC에서 사용한 일회성 모듈은 OS 임시 폴더의
`test_firelane_aica_storage_integration.py`다. 해당 파일과 AWS 로그인·제한 역할,
실행 중인 로컬 DB가 있어야 다음 명령을 재현할 수 있다. 다른 PC의 상시 검사 명령은 아니다.

```powershell
$previousPytestAddopts = $env:PYTEST_ADDOPTS
$previousLiveTrial = $env:FIRELANE_RUN_LIVE_STORAGE_TRIAL
try {
    $trialFile = Join-Path $env:TEMP 'test_firelane_aica_storage_integration.py'
    $env:PYTEST_ADDOPTS = '-p no:cacheprovider -k aica_storage_integration -s "' + $trialFile + '"'
    $env:FIRELANE_RUN_LIVE_STORAGE_TRIAL = '1'
    uv run --no-sync python tools/test_api_postgres.py
} finally {
    $env:PYTEST_ADDOPTS = $previousPytestAddopts
    $env:FIRELANE_RUN_LIVE_STORAGE_TRIAL = $previousLiveTrial
}
```

결과는 **3 passed, 67 deselected**였다. 기존 67개를 이번에 다시 통과한 것으로 세지 않는다.
이번 실행의 S3 객체 4개와 임시 DB를 정리했고, 최종 객체 수와 남은 시험 DB 수는 모두 0개였다.
DB는 원래 중지 상태로 돌리고 기존 업무 DB와 볼륨을 보존했다. 시험값은 합성 JSON의 실제
바이트 수를 상한으로 사용했으며 운영값을 확정하거나 로컬 API의 저장 설정을 바꾸지 않았다.

정식 사진 HTTP API·photo 행 저장/조회 연결·마스킹 승인 정책·S3 health·운영 버전/보관 정책,
실제 S3 장애·삭제 실패 후 재처리·프로세스 종료·백업 복구 시험은 남아 있다.

## 비용과 정리 범위

비용은 tfvars에 지정하고 plan에서 확인한 AWS 계정에 청구된다.
2026-10-16 확인한 [AWS 서울 리전 공식 가격표](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/ap-northeast-2/index.json)의
S3 Standard 첫 구간은 저장 $0.025/GB-월, PUT·LIST 등 $0.0045/1,000회,
GET 등 $0.0035/10,000회다. 예를 들어 0.01GB를 한 달 저장하고 PUT 100회·GET 100회면
저장·요청 요금 합계 약 $0.000735다. 전송료·세금·추가 요청은 별도이며 이 예시는 비용 상한이 아니다.
시험 파일은 해당 실행에서 만든 키만 지우고
없는 상태를 확인한다. 임의 보관 일수나 자동 Lifecycle은 추가하지 않는다.

`force_destroy=false`로 파일을 강제로 비우지 않고, `prevent_destroy`로 이 구성에서
버킷 삭제 계획을 막는다. 리소스 블록 자체를 지우거나 AWS 콘솔에서 삭제하는 행위까지
막는 보호는 아니다. state를 잃거나 버킷을 수동으로 다시 만들지 말고 기존 자원을 확인한다.

## 검증의 구분

`terraform test`는 모의 provider로 공개 차단·암호화·HTTPS·권한 범위·다른 계정 거부를 확인한다.
적용 후에는 실제 버킷 설정, 역할 접속과 허용·거부, Terraform 변경 사항 없음을 별도로 확인한다.
실제 파일 시험은 아래처럼 별도로 실행했으며 Terraform 구성 검사와 구분한다.

2026-10-16, `part/infra`의 `0903b406`에서 사용자 제공 사진의 번호판 세 곳을 가린
4284×5712 PNG(32,465,656바이트)로 임시 시험 2개를 통과했다. 원본과 마스킹 밖 픽셀을
보존하고 메타데이터를 제거했다. 시험 라우터는 눈으로 확인한 사본의 SHA-256과
주체·`real` 데이터셋·검토 근거를 묶어 확인하며 다른 바이트는 S3 저장 전에 거절했다.

- 정상: S3 저장·크기/해시/형식·전체 바이트 조회 일치, DB 장부 연결, 같은 요청의 중복 저장 방지, 삭제 후 부재 확인.
- 실패: S3 저장 직후 실제 PostgreSQL NOT NULL 오류를 발생시켜 DB 롤백·S3 자동 삭제·실패 장부를 확인. 시험 정리 코드 실행 전에 자동 삭제 여부를 판정했다.
- 정리: 두 시험이 생성한 객체 2개 모두 삭제 확인, 버킷 0개→0개, 임시 DB 제거, 원본 불변.

기존 `tools/test_api_postgres.py`가 별도 시험 DB를 만들고 제거하도록 사용했다.
OS 임시 폴더의 `test_firelane_reviewed_photo_s3_trial.py`를 `PYTEST_ADDOPTS`로 추가하고
`-k reviewed_photo_s3_trial -s`로 선택해 **2 passed, 67 deselected**였다.
기존 67개 회귀 검사를 이번 실행에서 다시 통과한 것으로 세지 않는다. 사진·검토 해시·객체 키
기록과 일회성 시험 모듈은 Git에 넣지 않았으며, 이 실행은 상시 CI 검사가 아니다.

사진 상한은 확인한 사본 크기, 연결/읽기 제한시간은 5초/30초, 전체 시도는 2회인 시험 조건이다.
운영 값(#243), 사진 API·multipart·파일 전달 API, 일반 자료의 마스킹 승인 정책,
manifest·simulation 경로의 실제 시험, S3 장애·프로세스 강제 종료·백업 복구는 별도로 남아 있다.
