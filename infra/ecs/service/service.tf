locals {
  image = { for kind, digest in local.digests : kind => "${data.aws_ecr_repository.image[kind].repository_url}@${digest}" }
  logs = {
    logDriver = "awslogs"
    options = {
      awslogs-group         = aws_cloudwatch_log_group.service.name
      awslogs-region        = local.region
      awslogs-stream-prefix = "release"
    }
  }
}

resource "aws_ecs_task_definition" "main" {
  family                   = "firelane-main"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "4096"
  memory                   = "8192"
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  skip_destroy             = true
  track_latest             = true
  runtime_platform {
    cpu_architecture        = "X86_64"
    operating_system_family = "LINUX"
  }
  container_definitions = jsonencode([
    {
      name             = "api"
      image            = local.image.api
      essential        = true
      cpu              = 3840
      entryPoint       = ["/app/.venv/bin/python", "-c", file("${path.module}/db_tls.py")]
      startTimeout     = 120
      stopTimeout      = 30
      logConfiguration = local.logs
      environment = [
        { name = "FIRELANE_DB_HOST", value = data.aws_db_instance.main.address },
        { name = "FIRELANE_DB_PORT", value = tostring(data.aws_db_instance.main.port) },
        { name = "FIRELANE_API_IDEMPOTENCY_WAIT_MS", value = "1000" },
        { name = "FIRE_LANE_API_PUBLIC_DEMO", value = "true" },
        { name = "FIRELANE_RDS_CA_PEM", value = file("${path.module}/ap-northeast-2-bundle.pem") },
        { name = "PGSSLMODE", value = "verify-full" },
        { name = "PGSSLROOTCERT", value = "/run/firelane/rds-ca.pem" },
      ]
      secrets = [
        { name = "FIRELANE_DB_PASSWORD", valueFrom = data.aws_secretsmanager_secret.db.arn },
        { name = "FIRELANE_STORAGE_CONFIG_JSON", valueFrom = local.storage_param },
      ]
      healthCheck = {
        command     = ["CMD", "/app/.venv/bin/python", "-c", file("${path.module}/api_health.py")]
        startPeriod = 120
        interval    = 55
        timeout     = 45
        retries     = 3
      }
    },
    {
      name             = "web"
      image            = local.image.web
      essential        = true
      cpu              = 256
      memory           = 384
      logConfiguration = local.logs
      dependsOn        = [{ containerName = "api", condition = "HEALTHY" }]
      entryPoint       = ["/bin/sh", "-ec"]
      command = [<<-SH
        printf '%s\n' 'map_hash_bucket_size 128;' 'server_names_hash_bucket_size 128;' > /etc/nginx/conf.d/00-alb-hostname.conf
        exec /docker-entrypoint.sh nginx -g 'daemon off;'
      SH
      ]
      environment = [
        { name = "FIRELANE_PUBLIC_HOST", value = "firelane.co.kr" },
        { name = "FIRELANE_ALB_HOST", value = data.aws_lb.main.dns_name },
      ]
      portMappings = [{ containerPort = 80, hostPort = 80, protocol = "tcp" }]
      healthCheck = {
        command     = ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1/healthz"]
        startPeriod = 10
        interval    = 30
        timeout     = 5
        retries     = 3
      }
    }
  ])
  lifecycle {
    create_before_destroy = true
    precondition {
      condition     = alltrue([for kind, image in data.aws_ecr_image.release : image.image_digest == local.digests[kind] && data.aws_ecr_repository.image[kind].image_tag_mutability == "IMMUTABLE"])
      error_message = "The main ECR repositories must retain the exact release digests and immutable tags."
    }
    precondition {
      condition = var.bootstrap_image_digests != null ? (
        length(data.aws_resourcegroupstaggingapi_resources.bootstrap_service[0].resource_tag_mapping_list) == 0 &&
        data.aws_ecs_cluster.main.running_tasks_count == 0 && data.aws_ecs_cluster.main.pending_tasks_count == 0
        ) : (
        data.aws_ecs_service.serving[0].task_definition == data.aws_ecs_task_definition.latest[0].arn &&
        length(data.aws_ecs_service.serving[0].deployments) == 1 &&
        data.aws_ecs_service.serving[0].running_count == data.aws_ecs_service.serving[0].desired_count &&
        data.aws_ecs_service.serving[0].pending_count == 0
      )
      error_message = "The serving ECS revision must be stable and the latest active revision. Wait for the release or reconcile an unpromoted revision. Bootstrap is only valid for a missing service on an empty cluster."
    }
    precondition {
      condition     = !data.aws_db_instance.main.publicly_accessible && data.aws_lb_target_group.web.target_type == "ip" && local.bucket_arn != null
      error_message = "Require the private main database, dedicated media bucket and IP target group."
    }
  }
}

resource "aws_ecs_service" "main" {
  name                               = "firelane-main"
  cluster                            = data.aws_ecs_cluster.main.arn
  desired_count                      = 1
  launch_type                        = "FARGATE"
  platform_version                   = "1.4.0"
  task_definition                    = aws_ecs_task_definition.main.arn
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = 180
  wait_for_steady_state              = true
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets          = data.aws_lb.main.subnets
    security_groups  = [data.aws_security_group.task.id, data.aws_security_group.db_client.id]
    assign_public_ip = true
  }
  load_balancer {
    target_group_arn = data.aws_lb_target_group.web.arn
    container_name   = "web"
    container_port   = 80
  }
  depends_on = [aws_iam_role_policy.execution, aws_iam_role_policy.storage]
  timeouts {
    create = "25m"
    update = "25m"
  }
}
