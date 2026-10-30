# Existing EC2/S3 only. This state manages deployment identity, never the server/data.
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
  profile             = var.aws_profile
  region              = var.aws_region
  allowed_account_ids = [var.aws_account_id]
}

data "aws_partition" "current" {}

locals {
  oidc_provider_arn = var.oidc_provider_arn == null ? aws_iam_openid_connect_provider.github[0].arn : var.oidc_provider_arn
  deploy_objects    = "arn:${data.aws_partition.current.partition}:s3:::${var.bucket_name}/deploy/dev/*"
  instance_arn      = "arn:${data.aws_partition.current.partition}:ec2:${var.aws_region}:${var.aws_account_id}:instance/${var.instance_id}"
  command_document  = "arn:${data.aws_partition.current.partition}:ssm:${var.aws_region}::document/AWS-RunShellScript"
  tags = {
    Project     = "FireLane"
    Environment = "dev-deploy"
    ManagedBy   = "Terraform"
  }
}

resource "aws_iam_openid_connect_provider" "github" {
  count          = var.oidc_provider_arn == null ? 1 : 0
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
  tags           = local.tags
}

resource "aws_iam_role" "github_deploy" {
  name                 = "firelane-github-dev-deploy"
  max_session_duration = 3600
  tags                 = local.tags

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = "sts:AssumeRoleWithWebIdentity"
      Principal = {
        Federated = local.oidc_provider_arn
      }
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = "repo:woongtopia@311095118/fire-lane@1317423769:ref:refs/heads/dev"
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "github_deploy" {
  name = "deploy-existing-dev-server"
  role = aws_iam_role.github_deploy.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "TemporaryDeploymentObjects"
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:DeleteObject"]
        Resource = [local.deploy_objects]
      },
      {
        Sid      = "DeployOnlyExistingInstance"
        Effect   = "Allow"
        Action   = ["ssm:SendCommand"]
        Resource = [local.instance_arn, local.command_document]
      },
      {
        # These two API actions do not support resource-level permissions.
        # https://docs.aws.amazon.com/service-authorization/latest/reference/list_ssm.html
        Sid      = "ReadAndCancelCommand"
        Effect   = "Allow"
        Action   = ["ssm:GetCommandInvocation", "ssm:CancelCommand"]
        Resource = ["*"]
      },
    ]
  })
}

resource "aws_iam_role_policy" "instance_deploy_read" {
  name = "read-dev-deployment-objects"
  role = var.instance_role_name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "ReadTemporaryDeploymentObjects"
      Effect   = "Allow"
      Action   = ["s3:GetObject"]
      Resource = [local.deploy_objects]
    }]
  })
}

output "github_repository_variables" {
  description = "Set these repository variables; no AWS access keys are stored in GitHub."
  value = {
    AWS_DEPLOY_ROLE_ARN    = aws_iam_role.github_deploy.arn
    AWS_DEPLOY_REGION      = var.aws_region
    AWS_DEPLOY_ACCOUNT_ID  = var.aws_account_id
    EC2_DEPLOY_INSTANCE_ID = var.instance_id
    EC2_DEPLOY_BUCKET      = var.bucket_name
  }
}
