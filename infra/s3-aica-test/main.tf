# 인공지능사관학교 계정 전용 실행 위치. state는 이 폴더에서 별도로 관리한다.
# 기존 계정의 infra/s3-test에서 코드를 재사용하며 그곳의 state/tfvars는 읽지 않는다.
terraform {
  required_version = "~> 1.16.6"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.69.1"
    }
  }
}

module "storage_test" {
  source = "../s3-test"

  aws_profile    = var.aws_profile
  aws_account_id = var.aws_account_id
  bucket_name    = var.bucket_name
  operator_arn   = var.operator_arn
}

output "bucket_name" {
  value = module.storage_test.bucket_name
}

output "test_role_arn" {
  value = module.storage_test.test_role_arn
}
