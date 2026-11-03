data "aws_ami" "ai_test" {
  owners = ["amazon"]

  filter {
    name   = "image-id"
    values = ["ami-06a87fea194ac0452"]
  }
}

resource "aws_instance" "ai_test" {
  ami           = data.aws_ami.ai_test.id
  instance_type = "m7i.xlarge"

  subnet_id                            = data.aws_subnet.trial.id
  vpc_security_group_ids               = [aws_security_group.ai_test.id]
  iam_instance_profile                 = aws_iam_instance_profile.ai_test.name
  user_data                            = replace(file("${path.module}/bootstrap.sh"), "\r\n", "\n")
  user_data_replace_on_change          = true
  instance_initiated_shutdown_behavior = "stop"
  associate_public_ip_address          = true
  disable_api_termination              = true

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = var.storage_bucket_name == null ? 1 : 2
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 30
    encrypted             = true
    delete_on_termination = true
    tags                  = aws_iam_role.ai_test.tags
  }

  tags = {
    Name        = "firelane-ai-test"
    Project     = "FireLane"
    Environment = "ai-test"
    ManagedBy   = "Terraform"
  }

  depends_on = [
    aws_iam_role_policy_attachment.ssm,
    aws_vpc_security_group_egress_rule.https,
  ]

  # 교체·삭제는 DB 볼륨과 서버 백업이 있는 루트 EBS도 지운다. 교체 계획은 적용 전에 멈춘다.
  lifecycle {
    prevent_destroy = true
  }
}

output "instance_id" {
  value = aws_instance.ai_test.id
}
