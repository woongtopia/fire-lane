terraform {
  required_version = "~> 1.16.6"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "= 6.69.1"
    }
  }
}

provider "aws" {
  profile             = "firelane"
  region              = "ap-northeast-2"
  allowed_account_ids = ["458195084488"]
}

data "aws_caller_identity" "current" {}

data "aws_vpc" "existing" {
  default = true
}

data "aws_subnet" "trial" {
  vpc_id            = data.aws_vpc.existing.id
  availability_zone = "ap-northeast-2a"
  default_for_az    = true
}

output "network" {
  value = {
    account_id        = data.aws_caller_identity.current.account_id
    vpc_id            = data.aws_vpc.existing.id
    subnet_id         = data.aws_subnet.trial.id
    availability_zone = data.aws_subnet.trial.availability_zone
  }
}