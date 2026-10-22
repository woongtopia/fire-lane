resource "aws_security_group" "ai_test" {
  name_prefix = "firelane-ai-test-"
  description = "Security group for temporary AI test"
  vpc_id      = data.aws_vpc.existing.id

  tags = {
    Name        = "firelane-ai-test"
    Project     = "FireLane"
    Environment = "ai-test"
    ManagedBy   = "Terraform"
  }
}

resource "aws_vpc_security_group_egress_rule" "https" {
  security_group_id = aws_security_group.ai_test.id
  description       = "Outbound HTTPS for SSM and downloads"

  cidr_ipv4   = "0.0.0.0/0"
  ip_protocol = "tcp"
  from_port   = 443
  to_port     = 443
}

resource "aws_vpc_security_group_ingress_rule" "ssh" {
  count = var.ssh_source_cidr == null ? 0 : 1

  security_group_id = aws_security_group.ai_test.id
  description       = "SSH from one operator public IPv4 address"

  cidr_ipv4   = var.ssh_source_cidr
  ip_protocol = "tcp"
  from_port   = 22
  to_port     = 22
}
