variable "ssh_source_cidr" {
  description = "관리자 PC의 공인 IPv4/32. 미설정(null)이면 SSH 수신 규칙을 만들지 않는다."
  type        = string
  default     = null

  validation {
    condition = var.ssh_source_cidr == null ? true : (
      can(cidrnetmask(var.ssh_source_cidr)) && endswith(var.ssh_source_cidr, "/32")
    )
    error_message = "SSH source must be one IPv4 /32 address, or null to disable SSH."
  }
}

variable "storage_bucket_name" {
  description = "Optional existing private S3 bucket for API photo and manifest storage."
  type        = string
  default     = null

  validation {
    condition = var.storage_bucket_name == null ? true : (
      can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.storage_bucket_name))
    )
    error_message = "Storage bucket must be 3-63 lowercase letters, digits or hyphens, starting and ending with a letter or digit; use null to disable storage access."
  }
}
