terraform {
  required_version = ">= 1.16.6, < 2.0.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "= 6.69.1"
    }
  }
  backend "s3" {}
}

variable "aws_account_id" {
  description = "Expected production AWS account. Set TF_VAR_aws_account_id before planning."
  type        = string
  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "Set the 12-digit production AWS account ID."
  }
}

provider "aws" {
  region              = "ap-northeast-2"
  profile             = "firelane"
  allowed_account_ids = [var.aws_account_id]
  default_tags {
    tags = { Project = "FireLane", Environment = "main", ManagedBy = "Terraform" }
  }
}

data "aws_caller_identity" "current" {}
data "aws_resourcegroupstaggingapi_resources" "storage" {
  resource_type_filters = ["s3:bucket"]
  tag_filter {
    key    = "Project"
    values = ["FireLane"]
  }
  tag_filter {
    key    = "Environment"
    values = ["production"]
  }
  tag_filter {
    key = "FireLaneMigration"
  }
}
data "aws_lb" "main" {
  name = "firelane-main-alb"
}
data "aws_lb_target_group" "web" {
  name = "firelane-main-web"
}
data "aws_ecs_cluster" "main" {
  cluster_name = "firelane-main"
}
data "aws_security_group" "task" {
  name   = "firelane-main-task"
  vpc_id = data.aws_lb.main.vpc_id
}
data "aws_security_group" "db_client" {
  name   = "firelane-main-db-client"
  vpc_id = data.aws_lb.main.vpc_id
}
data "aws_db_instance" "main" {
  db_instance_identifier = "firelane-main-pg18"
}
data "aws_secretsmanager_secret" "db" {
  name = "firelane/main/db-api"
}
data "aws_ecr_repository" "image" {
  for_each = toset(["api", "web"])
  name     = "firelane/main-${each.key}"
}
data "aws_ecr_image" "release" {
  for_each        = data.aws_ecr_repository.image
  repository_name = data.aws_ecr_repository.image[each.key].name
  image_digest    = local.digests[each.key]
}

locals {
  region        = "ap-northeast-2"
  account       = data.aws_caller_identity.current.account_id
  storage_param = "arn:aws:ssm:${local.region}:${local.account}:parameter/firelane/main/storage-config"
  bucket_arn = one([for resource in data.aws_resourcegroupstaggingapi_resources.storage.resource_tag_mapping_list :
  resource.resource_arn if can(regex("^arn:aws:s3:::firelane-prod-media-[0-9a-f]{18}$", resource.resource_arn))])
  trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = local.account }
        ArnLike      = { "aws:SourceArn" = "arn:aws:ecs:${local.region}:${local.account}:*" }
      }
    }]
  })
}

resource "aws_cloudwatch_log_group" "service" {
  name              = "/firelane/main/ecs"
  retention_in_days = 14
}
resource "aws_iam_role" "execution" {
  name               = "firelane-main-ecs-execution"
  assume_role_policy = local.trust
}
resource "aws_iam_role" "task" {
  name               = "firelane-main-ecs-task"
  assume_role_policy = local.trust
}
resource "aws_iam_role_policy" "execution" {
  name = "pull-release-inject-settings-and-write-logs"
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["ecr:GetAuthorizationToken"], Resource = "*" },
      { Effect = "Allow", Action = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
      Resource = [for repo in data.aws_ecr_repository.image : repo.arn] },
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"],
      Resource = "${aws_cloudwatch_log_group.service.arn}:log-stream:release/*" },
      { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = data.aws_secretsmanager_secret.db.arn },
      { Effect = "Allow", Action = ["ssm:GetParameters"], Resource = local.storage_param }
    ]
  })
}
resource "aws_iam_role_policy" "storage" {
  name = "read-production-media"
  role = aws_iam_role.task.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:ListBucket"], Resource = local.bucket_arn },
      { Effect = "Allow", Action = ["s3:GetObject", "s3:GetObjectVersion"],
      Resource = [for prefix in ["real/photo", "real/manifest", "simulation/photo", "simulation/manifest", "simulation/evidence"] : "${local.bucket_arn}/${prefix}/*"] }
    ]
  })
}
