# 비공개 S3 버킷 (Terraform 모듈)

서울 리전 비공개 S3 버킷 1개와, 사진·manifest 경로만 다루는 제한 IAM 역할을 만드는 Terraform 구성이다.
사진 저장 시험(#251)으로 시작했고, 2026-10-19 [`infra/s3-aica-test`](../s3-aica-test/main.tf)가 이 폴더를 모듈로 불러 실제 버킷을 만들었다.
**그 비공개 버킷을 팀 EC2가 지금도 사진 저장에 쓴다.** main(ECS)은 별도 버킷을 쓰며 이 구성과 관계없다.

## 실행

실제 계정의 실행 위치는 `infra/s3-aica-test`다. 이 폴더(`infra/s3-test`)에는 모듈 코드와 모의 검사만 있다.
Terraform 1.16.6을 [공식 다운로드](https://releases.hashicorp.com/terraform/1.16.6/)에서 받아 PATH에 두고 저장소 루트에서 실행한다.

```powershell
terraform '-chdir=infra/s3-test' test                              # 모의 provider 검사, AWS 자원을 만들지 않는다
terraform '-chdir=infra/s3-aica-test' init '-lockfile=readonly'
terraform '-chdir=infra/s3-aica-test' validate
terraform '-chdir=infra/s3-aica-test' plan -input=false -detailed-exitcode   # 실제 자원과 코드가 같으면 No changes
terraform '-chdir=infra/s3-aica-test' output                       # 버킷 이름·시험 역할 ARN
```

state·tfvars·plan은 Git에 넣지 않으며 담당자 PC에만 있다. state 없이 다른 PC에서 apply하면 같은 이름의 자원을 새로 만들려 하므로 실행하지 않는다.
처음 준비할 때는 `infra/s3-aica-test/terraform.tfvars.example`을 `terraform.tfvars`로 복사해 계정·사용자 ARN·버킷 이름을 넣는다.

## 만드는 것

| 구성 | 역할 |
| --- | --- |
| S3 버킷 1개 | 사진·manifest 파일 저장 |
| 공개 차단 4개, ACL 비활성화 | 파일이나 버킷이 공개로 바뀌는 경로를 막는다 |
| SSE-S3 암호화, HTTPS 강제 | 저장 파일과 전송 연결 보호 |
| 버전 관리 Disabled | 삭제 확인을 단순하게 유지한다 |
| 제한 IAM 역할 1개 | 지정한 사용자 한 명만 맡는다. `real/`·`simulation/`의 `photo/*`·`manifest/*`만 저장·조회·삭제 |

`force_destroy=false`와 `prevent_destroy`로 이 구성에서 버킷 삭제 계획을 막는다. AWS 콘솔의 직접 삭제까지 막지는 않는다.

## 확인한 것

| 확인 | 결과 | 자세히 |
|---|---|---|
| 생성 | 2026-10-19 8개 자원 생성, 적용 뒤 plan은 No changes | [인공지능사관학교 계정의 생성 계획](DETAILS.md#인공지능사관학교-계정의-생성-계획) |
| 제한 역할 | 네 허용 경로의 저장·조회·삭제 성공, 금지 경로·익명 조회·버킷 정책 조회는 거부 | [제한 역할 접속과 실제 파일 시험](DETAILS.md#제한-역할-접속과-실제-파일-시험) |
| DB 장부와 함께 | 정상 저장·중복 방지·DB 오류 뒤 S3 자동 삭제·재시도 3개 통과 | [공통 DB 장부와 실제 S3 통합 시험](DETAILS.md#공통-db-장부와-실제-s3-통합-시험) |
| 현장 사진 1장 | 번호판을 가린 사진 1장의 저장·조회·삭제 시험 2개 통과(2026-10-16, 이전 시험 계정) | [검증의 구분](DETAILS.md#검증의-구분) |

이후 사진 API(`POST /photos`)와 S3 상태 확인은 구현했다. 마스킹 정식 검증·사진 기간 만료 파기·백업 복구는 구현하지 않았다.

## 더 읽기

- [상세 기록](DETAILS.md) — 계정별 실행 위치, 역할 프로필 설정, [비용과 정리 범위](DETAILS.md#비용과-정리-범위), 시험별 조건
- [공통 API 실행 안내](../api/README.md) — API가 S3에 연결하는 설정
- [루트 README](../../README.md) — 프로젝트 전체 구성
