mock_provider "aws" {}

variables {
  aws_account_id = "123456789012"
  bucket_name    = "firelane-s3-test-123456789012-example"
  operator_arn   = "arn:aws:iam::123456789012:user/example"
}

override_resource {
  target          = aws_s3_bucket.test
  override_during = plan
  values = {
    id  = "firelane-s3-test-123456789012-example"
    arn = "arn:aws:s3:::firelane-s3-test-123456789012-example"
  }
}

run "private_synthetic_storage" {
  command = plan

  assert {
    condition = alltrue([
      aws_s3_bucket_public_access_block.test.block_public_acls,
      aws_s3_bucket_public_access_block.test.block_public_policy,
      aws_s3_bucket_public_access_block.test.ignore_public_acls,
      aws_s3_bucket_public_access_block.test.restrict_public_buckets,
    ])
    error_message = "The test bucket must block all public access."
  }

  assert {
    condition     = one(aws_s3_bucket_ownership_controls.test.rule).object_ownership == "BucketOwnerEnforced"
    error_message = "Object ACLs must be disabled."
  }

  assert {
    condition     = one(one(aws_s3_bucket_server_side_encryption_configuration.test.rule).apply_server_side_encryption_by_default).sse_algorithm == "AES256"
    error_message = "Files must use SSE-S3 encryption."
  }

  assert {
    condition     = one(aws_s3_bucket_versioning.test.versioning_configuration).status == "Disabled" && !aws_s3_bucket.test.force_destroy
    error_message = "Synthetic tests must not retain versions or force-delete stored data."
  }

  assert {
    condition = alltrue([
      for statement in jsondecode(aws_s3_bucket_policy.https_only.policy).Statement :
      statement.Effect == "Deny" && statement.Condition.Bool["aws:SecureTransport"] == "false"
    ])
    error_message = "The bucket policy must deny HTTP and must not grant public access."
  }

  assert {
    condition     = one(jsondecode(aws_iam_role.test.assume_role_policy).Statement).Principal.AWS == var.operator_arn
    error_message = "Only the named operator may assume the test role."
  }

  assert {
    condition = alltrue(flatten([
      for statement in jsondecode(aws_iam_role_policy.test.policy).Statement : [
        for action in statement.Action : contains([
          "s3:GetBucketLocation", "s3:ListBucket", "s3:GetObject", "s3:PutObject", "s3:DeleteObject"
        ], action)
      ]
    ]))
    error_message = "The test role must not grant administration or unrelated actions."
  }

  assert {
    condition = alltrue([
      for resource in jsondecode(aws_iam_role_policy.test.policy).Statement[1].Resource :
      can(regex("^arn:aws:s3:::firelane-s3-test-123456789012-example/(real|simulation)/(photo|manifest)/\\*$", resource))
    ])
    error_message = "Object access must stay inside this test bucket's photo/manifest prefixes."
  }
}

run "reject_other_account_operator" {
  command = plan
  variables {
    operator_arn = "arn:aws:iam::999999999999:user/other"
  }
  expect_failures = [var.operator_arn]
}
