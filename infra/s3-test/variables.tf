variable "aws_profile" {
  description = "자원을 준비하는 로컬 AWS 프로필 이름"
  type        = string
  default     = "default"
}

variable "aws_account_id" {
  description = "접속 오류를 막기 위한 예상 AWS 계정 번호"
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "AWS account ID must contain 12 digits."
  }
}

variable "bucket_name" {
  description = "서울 리전 합성 시험 전용 버킷 이름"
  type        = string
  validation {
    condition     = can(regex("^firelane-s3-test-[a-z0-9-]+[a-z0-9]$", var.bucket_name)) && length(var.bucket_name) <= 50
    error_message = "Use a firelane-s3-test- name with lowercase letters, digits and hyphens, at most 50 characters."
  }
}

variable "operator_arn" {
  description = "시험 역할을 맡을 수 있는 현재 계정의 IAM 사용자 ARN"
  type        = string
  validation {
    condition     = startswith(var.operator_arn, "arn:aws:iam::${var.aws_account_id}:user/")
    error_message = "The test operator must be an IAM user in the expected AWS account."
  }
}
