data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

locals {
  github_issuer = "token.actions.githubusercontent.com"
  github_repo   = "woongtopia/fire-lane"
  ecs_arn       = "arn:aws:ecs:${local.region}:${local.account}"
  main_family   = "${local.ecs_arn}:task-definition/firelane-main:*"
  main_service  = "${local.ecs_arn}:service/firelane-main/firelane-main"
}

resource "aws_iam_role" "release" {
  name                 = "firelane-github-main-release"
  max_session_duration = 3600
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = data.aws_iam_openid_connect_provider.github.arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "${local.github_issuer}:aud"                 = "sts.amazonaws.com"
          "${local.github_issuer}:repository_id"       = "1317423769"
          "${local.github_issuer}:repository_owner_id" = "311095118"
          "${local.github_issuer}:job_workflow_ref"    = "${local.github_repo}/.github/workflows/ecs-main-release.yml@refs/heads/main"
        }
        StringLike = {
          "${local.github_issuer}:sub" = "repo:woongtopia@311095118/fire-lane@1317423769:ref:refs/tags/v*"
          "${local.github_issuer}:ref" = "refs/tags/v*"
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "release" {
  name = "publish-main-images-and-roll-out-main-service"
  role = aws_iam_role.release.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "RegionalRegistryLoginAndTaskDefinitionRead"
        Effect    = "Allow"
        Action    = ["ecr:GetAuthorizationToken", "ecs:DescribeTaskDefinition"]
        Resource  = "*"
        Condition = { StringEquals = { "aws:RequestedRegion" = local.region } }
      },
      {
        Sid    = "PublishImages"
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:CompleteLayerUpload",
          "ecr:DescribeImages", "ecr:GetDownloadUrlForLayer", "ecr:InitiateLayerUpload",
          "ecr:PutImage", "ecr:UploadLayerPart"
        ]
        Resource = [for repo in data.aws_ecr_repository.image : repo.arn]
      },
      {
        Sid      = "ReadService"
        Effect   = "Allow"
        Action   = ["ecs:DescribeServices"]
        Resource = local.main_service
      },
      {
        Sid      = "ListRunningTasksInMain"
        Effect   = "Allow"
        Action   = ["ecs:ListTasks"]
        Resource = "*"
        Condition = {
          ArnEquals = { "ecs:cluster" = data.aws_ecs_cluster.main.arn }
        }
      },
      {
        Sid      = "InspectRunningTasksInMain"
        Effect   = "Allow"
        Action   = ["ecs:DescribeTasks"]
        Resource = "${local.ecs_arn}:task/firelane-main/*"
      },
      {
        Sid      = "RegisterMainRevisionAndReadTags"
        Effect   = "Allow"
        Action   = ["ecs:RegisterTaskDefinition", "ecs:ListTagsForResource"]
        Resource = local.main_family
      },
      {
        Sid       = "CopyTagsDuringRegistration"
        Effect    = "Allow"
        Action    = ["ecs:TagResource"]
        Resource  = local.main_family
        Condition = { StringEquals = { "ecs:CreateAction" = "RegisterTaskDefinition" } }
      },
      {
        Sid       = "RollOutMainRevision"
        Effect    = "Allow"
        Action    = ["ecs:UpdateService"]
        Resource  = local.main_service
        Condition = { ArnLike = { "ecs:task-definition" = local.main_family } }
      },
      {
        Sid       = "PassMainTaskRolesToECS"
        Effect    = "Allow"
        Action    = ["iam:PassRole"]
        Resource  = [aws_iam_role.execution.arn, aws_iam_role.task.arn]
        Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      }
    ]
  })
}
