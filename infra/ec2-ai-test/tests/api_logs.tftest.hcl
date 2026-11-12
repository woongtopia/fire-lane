mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "458195084488"
    }
  }

  mock_data "aws_vpc" {
    defaults = {
      id = "vpc-00000000000000001"
    }
  }

  mock_data "aws_subnet" {
    defaults = {
      id                = "subnet-00000000000000001"
      vpc_id            = "vpc-00000000000000001"
      availability_zone = "ap-northeast-2a"
    }
  }

  mock_data "aws_ami" {
    defaults = {
      id = "ami-06a87fea194ac0452"
    }
  }
}

variables {
  # Keep the synthetic cases independent of local operator auto.tfvars files.
  ssh_source_cidr     = null
  storage_bucket_name = null
}

run "api_logs_stay_in_one_group_with_retention_and_write_only_access" {
  command = plan

  assert {
    condition     = aws_cloudwatch_log_group.api.name == "/firelane/ai-test/api"
    error_message = "The API container logging option and this log group must use the same name."
  }

  assert {
    condition     = aws_cloudwatch_log_group.api.retention_in_days == 30
    error_message = "API logs need a retention period; an unset value keeps logs forever."
  }

  assert {
    condition = toset(flatten([
      for statement in jsondecode(aws_iam_role_policy.api_logs.policy).Statement : statement.Action
    ])) == toset(["logs:CreateLogStream", "logs:PutLogEvents"])
    error_message = "The server role may only create streams and put events; no read, delete or group creation."
  }
}
