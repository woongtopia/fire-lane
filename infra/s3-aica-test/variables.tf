# 실제 계정 입력은 Git 제외 대상 terraform.tfvars에 둔다.
# 계정·버킷·운영자 검사는 재사용하는 s3-test 모듈의 규칙을 따른다.
variable "aws_profile" {
  description = "인공지능사관학교 계정의 자원 준비용 로컬 AWS 프로필"
  type        = string
}

variable "aws_account_id" {
  description = "실제 로그인 조회로 확인한 예상 AWS 계정 번호"
  type        = string
}

variable "bucket_name" {
  description = "서울 리전의 비공개 합성 시험 버킷 이름"
  type        = string
}

variable "operator_arn" {
  description = "시험 역할을 맡을 수 있는 현재 계정의 IAM 사용자 ARN"
  type        = string
}
