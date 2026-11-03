resource "aws_iam_role" "ai_test" {
  name_prefix = "firelane-ai-test-"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = "sts:AssumeRole"
      Principal = {
        Service = "ec2.amazonaws.com"
      }
    }]
  })

  tags = {
    Project     = "FireLane"
    Environment = "ai-test"
    ManagedBy   = "Terraform"
  }
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.ai_test.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "storage" {
  count = var.storage_bucket_name == null ? 0 : 1

  name = "private-photo-storage"
  role = aws_iam_role.ai_test.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "BucketStatus"
        Effect   = "Allow"
        Action   = ["s3:ListBucket"]
        Resource = ["arn:aws:s3:::${var.storage_bucket_name}"]
      },
      {
        Sid    = "PhotoAndManifestObjects"
        Effect = "Allow"
        Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = [
          for prefix in ["real/photo", "real/manifest", "simulation/photo", "simulation/manifest"] :
          "arn:aws:s3:::${var.storage_bucket_name}/${prefix}/*"
        ]
      },
      {
        Sid      = "SimulationRouteEvidence"
        Effect   = "Allow"
        Action   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = ["arn:aws:s3:::${var.storage_bucket_name}/simulation/evidence/*"]
      },
    ]
  })
}

resource "aws_iam_instance_profile" "ai_test" {
  name_prefix = "firelane-ai-test-"
  role        = aws_iam_role.ai_test.name
  tags        = aws_iam_role.ai_test.tags
}
