mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "458195084488"
    }
  }

  mock_data "aws_vpc" {
    defaults = {
      id = "vpc-00000000000000001"
    }
  }

  mock_data "aws_subnet" {
    defaults = {
      id                = "subnet-00000000000000001"
      vpc_id            = "vpc-00000000000000001"
      availability_zone = "ap-northeast-2a"
    }
  }

  mock_data "aws_ami" {
    defaults = {
      id = "ami-06a87fea194ac0452"
    }
  }
}

variables {
  # Keep the synthetic cases independent of local operator auto.tfvars files.
  ssh_source_cidr     = null
  storage_bucket_name = null
}

run "storage_disabled_with_null" {
  command = plan

  assert {
    condition     = length(aws_iam_role_policy.storage) == 0
    error_message = "No S3 permission may be added without an explicit storage bucket."
  }

  assert {
    condition = (
      one(aws_instance.ai_test.metadata_options).http_put_response_hop_limit == 1 &&
      one(aws_instance.ai_test.metadata_options).http_tokens == "required"
    )
    error_message = "The existing IMDSv2 requirement and hop limit must be preserved by default."
  }

  assert {
    condition     = aws_iam_role_policy_attachment.ssm.policy_arn == "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
    error_message = "The existing SSM access policy must remain attached."
  }
}

run "private_storage_with_container_credentials" {
  command = plan

  variables {
    storage_bucket_name = "firelane-s3-test-458195084488-example"
  }

  assert {
    condition = (
      length(aws_iam_role_policy.storage) == 1 &&
      jsondecode(aws_iam_role_policy.storage[0].policy).Version == "2012-10-17" &&
      length(jsondecode(aws_iam_role_policy.storage[0].policy).Statement) == 3
    )
    error_message = "An explicit bucket must create only the three required S3 permission statements (status, photo/manifest, simulation route evidence)."
  }

  assert {
    condition = (
      jsondecode(aws_iam_role_policy.storage[0].policy).Statement[0].Effect == "Allow" &&
      toset(jsondecode(aws_iam_role_policy.storage[0].policy).Statement[0].Action) == toset(["s3:ListBucket"]) &&
      toset(jsondecode(aws_iam_role_policy.storage[0].policy).Statement[0].Resource) == toset(["arn:aws:s3:::firelane-s3-test-458195084488-example"])
    )
    error_message = "Bucket status checks may only list the explicitly configured bucket."
  }

  assert {
    condition = (
      jsondecode(aws_iam_role_policy.storage[0].policy).Statement[1].Effect == "Allow" &&
      toset(jsondecode(aws_iam_role_policy.storage[0].policy).Statement[1].Action) == toset(["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]) &&
      toset(jsondecode(aws_iam_role_policy.storage[0].policy).Statement[1].Resource) == toset([
        "arn:aws:s3:::firelane-s3-test-458195084488-example/real/photo/*",
        "arn:aws:s3:::firelane-s3-test-458195084488-example/real/manifest/*",
        "arn:aws:s3:::firelane-s3-test-458195084488-example/simulation/photo/*",
        "arn:aws:s3:::firelane-s3-test-458195084488-example/simulation/manifest/*",
      ])
    )
    error_message = "Object access must contain exactly Get/Put/Delete within the four photo and manifest prefixes."
  }

  assert {
    condition = (
      one(aws_instance.ai_test.metadata_options).http_endpoint == "enabled" &&
      one(aws_instance.ai_test.metadata_options).http_tokens == "required" &&
      one(aws_instance.ai_test.metadata_options).http_put_response_hop_limit == 2
    )
    error_message = "Container credentials must use IMDSv2 with a hop limit of two."
  }
}

run "reject_wildcard_bucket" {
  command = plan
  variables {
    storage_bucket_name = "firelane-*"
  }
  expect_failures = [var.storage_bucket_name]
}

run "reject_bucket_arn" {
  command = plan
  variables {
    storage_bucket_name = "arn:aws:s3:::firelane-test"
  }
  expect_failures = [var.storage_bucket_name]
}

run "reject_bucket_path" {
  command = plan
  variables {
    storage_bucket_name = "firelane-test/real/photo"
  }
  expect_failures = [var.storage_bucket_name]
}

run "reject_short_bucket_name" {
  command = plan
  variables {
    storage_bucket_name = "ab"
  }
  expect_failures = [var.storage_bucket_name]
}

run "reject_uppercase_bucket_name" {
  command = plan
  variables {
    storage_bucket_name = "FireLane-Test"
  }
  expect_failures = [var.storage_bucket_name]
}
