# Release CI changes container images. Platform changes must retain the images
# of the revision actually served, including after a successful CI rollback.
variable "bootstrap_image_digests" {
  description = "Only for the first creation of a missing service. Remove this override immediately after creation."
  type        = object({ api = string, web = string })
  default     = null
  validation {
    condition     = var.bootstrap_image_digests == null ? true : alltrue([for digest in var.bootstrap_image_digests : can(regex("^sha256:[a-f0-9]{64}$", digest))])
    error_message = "Provide one verified SHA-256 digest for each of the two main repositories."
  }
}

data "aws_ecs_service" "serving" {
  count        = var.bootstrap_image_digests == null ? 1 : 0
  cluster_arn  = data.aws_ecs_cluster.main.arn
  service_name = "firelane-main"
}

data "aws_ecs_task_definition" "serving" {
  count           = var.bootstrap_image_digests == null ? 1 : 0
  task_definition = data.aws_ecs_service.serving[0].task_definition
}

data "aws_ecs_task_definition" "latest" {
  count           = var.bootstrap_image_digests == null ? 1 : 0
  task_definition = "firelane-main"
}

# Refuse a bootstrap override if the existing tagged production service still
# exists (including when it is scaled to zero).
data "aws_resourcegroupstaggingapi_resources" "bootstrap_service" {
  count             = var.bootstrap_image_digests == null ? 0 : 1
  resource_arn_list = [local.main_service]
}

locals {
  serving_images = var.bootstrap_image_digests == null ? {
    for container in jsondecode(data.aws_ecs_task_definition.serving[0].container_definitions) :
    container.name => container.image
  } : {}
  # Reject mutable tags or an image from another repository.
  digests = var.bootstrap_image_digests != null ? var.bootstrap_image_digests : {
    for kind, repo in data.aws_ecr_repository.image :
    kind => regex("^sha256:[a-f0-9]{64}$", trimprefix(local.serving_images[kind], "${repo.repository_url}@"))
  }
}
