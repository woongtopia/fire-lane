# A Standard execution starts one fixed, non-listening task. Only the package digest
# is supplied by the caller. The public ECS service and its roles are independent.
locals {
  registration_name           = "firelane-main-scenario-registration"
  registration_states_arn     = "arn:aws:states:${local.region}:${local.account}"
  registration_machine_arn    = "${local.registration_states_arn}:stateMachine:${local.registration_name}"
  registration_cluster_tasks  = "${local.ecs_arn}:task/${data.aws_ecs_cluster.main.cluster_name}/*"
  registration_package_object = "${local.bucket_arn}/operator/scenarios/${join("", [for i in range(64) : "?"])}.json"
  registration_photo_object   = "${local.bucket_arn}/simulation/photo/${join("", [for i in range(32) : "?"])}"
}

resource "aws_cloudwatch_log_group" "scenario_registration" {
  name              = "/firelane/main/scenario-registration"
  retention_in_days = 14
}

resource "aws_security_group" "scenario_registration" {
  name        = local.registration_name
  description = "Outbound HTTPS for the one-off registration task"
  vpc_id      = data.aws_lb.main.vpc_id
  ingress     = []
  egress {
    description = "ECR, S3, settings and CloudWatch Logs"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

data "aws_vpc_security_group_rules" "registration_db" {
  filter {
    name   = "group-id"
    values = [data.aws_security_group.db_client.id]
  }
}

data "aws_vpc_security_group_rule" "registration_db" {
  for_each               = toset(data.aws_vpc_security_group_rules.registration_db.ids)
  security_group_rule_id = each.value
}

resource "aws_iam_role" "registration_execution" {
  name               = "${local.registration_name}-execution"
  assume_role_policy = local.trust
}

resource "aws_iam_role_policy" "registration_execution" {
  name = "pull-api-inject-settings-and-log"
  role = aws_iam_role.registration_execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "ecr:GetAuthorizationToken", Resource = "*",
      Condition = { StringEquals = { "aws:RequestedRegion" = local.region } } },
      { Effect = "Allow", Action = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
      Resource = data.aws_ecr_repository.image["api"].arn },
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"],
      Resource = "${aws_cloudwatch_log_group.scenario_registration.arn}:log-stream:job/register/*" },
      { Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = data.aws_secretsmanager_secret.db.arn },
      { Effect = "Allow", Action = "ssm:GetParameters", Resource = local.storage_param }
    ]
  })
}

resource "aws_iam_role" "registration_task" {
  name               = "${local.registration_name}-task"
  assume_role_policy = local.trust
}

resource "aws_iam_role_policy" "registration_task" {
  name = "read-package-create-and-verify-simulation-thumbnail"
  role = aws_iam_role.registration_task.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "s3:GetObject", Resource = local.registration_package_object },
      { Effect = "Allow", Action = "s3:PutObject", Resource = local.registration_photo_object,
      Condition = { StringEquals = { "s3:if-none-match" = "*" } } },
      { Effect = "Allow", Action = ["s3:GetObject", "s3:GetObjectVersion"], Resource = local.registration_photo_object }
    ]
  })
}

resource "aws_ecs_task_definition" "scenario_registration" {
  family                   = local.registration_name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "1024"
  memory                   = "2048"
  execution_role_arn       = aws_iam_role.registration_execution.arn
  task_role_arn            = aws_iam_role.registration_task.arn
  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }
  container_definitions = jsonencode([{
    name       = "register"
    image      = local.image.api
    essential  = true
    entryPoint = ["/app/.venv/bin/python", "-c", file("${path.module}/register_scenario.py")]
    command    = []
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.scenario_registration.name
        awslogs-region        = local.region
        awslogs-stream-prefix = "job"
      }
    }
    environment = [
      { name = "SCENARIO_BUCKET", value = trimprefix(local.bucket_arn, "arn:aws:s3:::") },
      { name = "FIRELANE_DB_HOST", value = data.aws_db_instance.main.address },
      { name = "FIRELANE_DB_PORT", value = tostring(data.aws_db_instance.main.port) },
      { name = "FIRELANE_API_IDEMPOTENCY_WAIT_MS", value = "1000" },
      { name = "FIRELANE_RDS_CA_PEM", value = file("${path.module}/ap-northeast-2-bundle.pem") },
      { name = "PGSSLMODE", value = "verify-full" },
      { name = "PGSSLROOTCERT", value = "/run/firelane/rds-ca.pem" }
    ]
    secrets = [
      { name = "FIRELANE_DB_PASSWORD", valueFrom = data.aws_secretsmanager_secret.db.arn },
      { name = "FIRELANE_STORAGE_CONFIG_JSON", valueFrom = local.storage_param }
    ]
  }])
  lifecycle {
    create_before_destroy = true
    precondition {
      condition = !data.aws_db_instance.main.publicly_accessible && length(data.aws_vpc_security_group_rule.registration_db) > 0 && alltrue([
        for rule in data.aws_vpc_security_group_rule.registration_db : rule.is_egress && rule.ip_protocol == "tcp" &&
        rule.from_port == data.aws_db_instance.main.port && rule.to_port == data.aws_db_instance.main.port &&
        contains(data.aws_db_instance.main.vpc_security_groups, coalesce(rule.referenced_security_group_id, "none"))
      ])
      error_message = "Registration requires the private main DB and a DB-client group with only PostgreSQL egress to that DB's security group."
    }
  }
}

resource "aws_iam_role" "registration_workflow" {
  name = "${local.registration_name}-workflow"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "states.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        ArnEquals    = { "aws:SourceArn" = local.registration_machine_arn }
        StringEquals = { "aws:SourceAccount" = local.account }
      }
    }]
  })
}

resource "aws_iam_role_policy" "registration_workflow" {
  name = "run-and-observe-fixed-registration-task"
  role = aws_iam_role.registration_workflow.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "ecs:RunTask", Resource = aws_ecs_task_definition.scenario_registration.arn,
      Condition = { ArnEquals = { "ecs:cluster" = data.aws_ecs_cluster.main.arn } } },
      { Effect = "Allow", Action = "iam:PassRole", Resource = [aws_iam_role.registration_execution.arn, aws_iam_role.registration_task.arn],
      Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } } },
      { Effect = "Allow", Action = "ecs:TagResource", Resource = local.registration_cluster_tasks,
      Condition = { StringEquals = { "ecs:CreateAction" = "RunTask", "aws:RequestTag/FireLaneJob" = "scenario-registration" } } },
      { Effect = "Allow", Action = "ecs:DescribeTasks", Resource = local.registration_cluster_tasks },
      { Effect = "Allow", Action = "ecs:StopTask", Resource = local.registration_cluster_tasks,
      Condition = { StringEquals = { "aws:ResourceTag/FireLaneJob" = "scenario-registration" } } },
      { Effect = "Allow", Action = ["events:PutTargets", "events:PutRule", "events:DescribeRule"],
      Resource = "arn:aws:events:${local.region}:${local.account}:rule/StepFunctionsGetEventsForECSTaskRule" }
    ]
  })
}

resource "aws_sfn_state_machine" "scenario_registration" {
  name     = local.registration_name
  role_arn = aws_iam_role.registration_workflow.arn
  type     = "STANDARD"
  definition = jsonencode({
    StartAt        = "CheckPackage"
    TimeoutSeconds = 1200
    States = {
      CheckPackage = {
        Type          = "Choice"
        QueryLanguage = "JSONata"
        Choices = [{
          Condition = "{% $type($states.input) = 'object' and $count($keys($states.input)) = 1 and $type($states.input.sha256) = 'string' and $length($states.input.sha256) = 64 and $contains($states.input.sha256, /^[0-9a-f]{64}$/) %}"
          Next      = "Register"
        }]
        Default = "InvalidPackage"
      }
      InvalidPackage = { Type = "Fail", Error = "InvalidPackage", Cause = "Supply one lowercase SHA-256 digest in sha256." }
      Register = {
        Type           = "Task"
        Resource       = "arn:aws:states:::ecs:runTask.sync"
        TimeoutSeconds = 1140
        Parameters = {
          Cluster              = data.aws_ecs_cluster.main.arn
          TaskDefinition       = aws_ecs_task_definition.scenario_registration.arn
          LaunchType           = "FARGATE"
          PlatformVersion      = "1.4.0"
          EnableExecuteCommand = false
          NetworkConfiguration = {
            AwsvpcConfiguration = {
              Subnets        = sort(tolist(data.aws_lb.main.subnets))
              SecurityGroups = [aws_security_group.scenario_registration.id, data.aws_security_group.db_client.id]
              AssignPublicIp = "ENABLED"
            }
          }
          Tags = [{ Key = "FireLaneJob", Value = "scenario-registration" }]
          Overrides = {
            ContainerOverrides = [{
              Name        = "register"
              Environment = [{ Name = "SCENARIO_PACKAGE_SHA256", "Value.$" = "$.sha256" }]
            }]
          }
        }
        ResultSelector = { "exitCode.$" = "$.Containers[0].ExitCode" }
        Catch          = [{ ErrorEquals = ["States.ALL"], ResultPath = null, Next = "Failed" }]
        Next           = "CheckExitCode"
      }
      CheckExitCode = {
        Type    = "Choice"
        Choices = [{ Variable = "$.exitCode", NumericEquals = 0, Next = "Registered" }]
        Default = "Failed"
      }
      Failed     = { Type = "Fail", Error = "RegistrationFailed", Cause = "The registration task did not complete successfully." }
      Registered = { Type = "Succeed" }
    }
  })
  depends_on = [aws_iam_role_policy.registration_workflow, aws_iam_role_policy.registration_task, aws_iam_role_policy.registration_execution]
}

# An administrator can assign this document to designated operators. Creating
# this module does not attach a policy to an existing user or deployment role.
output "scenario_registration_operator_policy" {
  description = "Policy document for uploading a new package, starting registration, and checking its status."
  value = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "s3:PutObject", Resource = local.registration_package_object,
      Condition = { StringEquals = { "s3:if-none-match" = "*" } } },
      { Effect = "Allow", Action = "states:StartExecution", Resource = aws_sfn_state_machine.scenario_registration.arn },
      { Effect = "Allow", Action = "states:DescribeExecution", Resource = "${local.registration_states_arn}:execution:${local.registration_name}:*" }
    ]
  })
}
