terraform {
  required_version = "~> 1.16.6"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.69.1"
    }
  }
}

# 자격증명은 로컬 AWS 프로필에서 읽는다. 키를 코드·tfvars에 넣지 않는다.
provider "aws" {
  profile             = var.aws_profile
  region              = "ap-northeast-2"
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = {
      Project     = "FireLane"
      Environment = "storage-test"
      ManagedBy   = "Terraform"
      Purpose     = "synthetic-files-only"
    }
  }
}

resource "aws_s3_bucket" "test" {
  bucket        = var.bucket_name
  force_destroy = false

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_public_access_block" "test" {
  bucket                  = aws_s3_bucket.test.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "test" {
  bucket = aws_s3_bucket.test.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "test" {
  bucket = aws_s3_bucket.test.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# 합성 시험에서는 이전 버전을 남기지 않는다. 운영 보관정책(#255)은 별도 결정이다.
resource "aws_s3_bucket_versioning" "test" {
  bucket = aws_s3_bucket.test.id
  versioning_configuration {
    status = "Disabled"
  }
}

resource "aws_s3_bucket_policy" "https_only" {
  bucket = aws_s3_bucket.test.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "DenyUnencryptedTransport"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.test.arn, "${aws_s3_bucket.test.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
  depends_on = [aws_s3_bucket_public_access_block.test]
}

# 현재 운영자의 IAM 사용자만 이 시험 역할을 맡을 수 있다. 장기 키는 새로 만들지 않는다.
resource "aws_iam_role" "test" {
  name = "${var.bucket_name}-access"
  path = "/firelane/"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { AWS = var.operator_arn }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "test" {
  name = "synthetic-file-storage"
  role = aws_iam_role.test.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "InspectTestBucket"
        Effect   = "Allow"
        Action   = ["s3:GetBucketLocation", "s3:ListBucket"]
        Resource = aws_s3_bucket.test.arn
        # 없는 객체의 HEAD가 404를 반환해야 정리 성공을 확인할 수 있다.
        # https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html
      },
      {
        Sid    = "ManageSyntheticPhotoAndManifest"
        Effect = "Allow"
        Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        Resource = [
          "${aws_s3_bucket.test.arn}/real/photo/*",
          "${aws_s3_bucket.test.arn}/real/manifest/*",
          "${aws_s3_bucket.test.arn}/simulation/photo/*",
          "${aws_s3_bucket.test.arn}/simulation/manifest/*",
        ]
      }
    ]
  })
}

output "bucket_name" {
  value = aws_s3_bucket.test.id
}

output "test_role_arn" {
  value = aws_iam_role.test.arn
}
