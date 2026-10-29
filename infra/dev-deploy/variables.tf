variable "aws_profile" {
  description = "Local operator AWS profile used only for Terraform setup."
  type        = string
  default     = "firelane"
}

variable "aws_region" {
  type    = string
  default = "ap-northeast-2"
}

variable "aws_account_id" {
  type    = string
  default = "458195084488"

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "Specify one 12-digit AWS account ID."
  }
}

variable "instance_id" {
  description = "The existing team EC2 instance. This module cannot create/replace it."
  type        = string

  validation {
    condition     = can(regex("^i-[0-9a-f]{17}$", var.instance_id))
    error_message = "Specify one existing EC2 instance ID."
  }
}

variable "instance_role_name" {
  description = "Existing EC2 role to receive one read-only deployment-prefix policy."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9+=,.@_-]{1,64}$", var.instance_role_name))
    error_message = "Specify an IAM role name, not an ARN or wildcard."
  }
}

variable "bucket_name" {
  description = "Existing private bucket. Only deploy/dev/* is used; photo permissions are unchanged."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$", var.bucket_name))
    error_message = "Specify an existing S3 bucket name without a path or wildcard."
  }
}

variable "oidc_provider_arn" {
  description = "Reuse an existing GitHub OIDC provider when present; null creates it in this state."
  type        = string
  default     = null

  validation {
    condition = var.oidc_provider_arn == null ? true : can(regex(
      "^arn:aws:iam::[0-9]{12}:oidc-provider/token[.]actions[.]githubusercontent[.]com$", var.oidc_provider_arn
    ))
    error_message = "Specify the exact GitHub OIDC provider ARN, or null."
  }
}
