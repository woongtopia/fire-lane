"""Deployment identity must not acquire data/server lifecycle permissions.

Static guards complement terraform validate/plan; they do not prove AWS setup.
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / "infra" / "dev-deploy"


def test_only_identity_resources_are_managed():
    text = "\n".join(path.read_text(encoding="utf-8") for path in CONFIG.glob("*.tf"))
    resources = re.findall(r'resource\s+"([^"]+)"\s+"([^"]+)"', text)
    assert set(resources) == {
        ("aws_iam_openid_connect_provider", "github"),
        ("aws_iam_role", "github_deploy"),
        ("aws_iam_role_policy", "github_deploy"),
        ("aws_iam_role_policy", "instance_deploy_read"),
    }
    assert 'allowed_account_ids = [var.aws_account_id]' in text


def test_oidc_trust_accepts_only_this_repository_dev_ref():
    text = (CONFIG / "main.tf").read_text(encoding="utf-8")
    trust = text.split("assume_role_policy = jsonencode(", 1)[1].split(
        'resource "aws_iam_role_policy"', 1
    )[0]
    assert '"token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"' in trust
    assert '"token.actions.githubusercontent.com:sub" = "repo:woongtopia@311095118/fire-lane@1317423769:ref:refs/heads/dev"' in trust
    assert "repo:woongtopia/fire-lane:" not in trust
    assert "StringEquals" in trust
    assert "StringLike" not in trust
    assert 'Action = "sts:AssumeRoleWithWebIdentity"' in trust
    assert "*" not in trust


def test_transfer_and_command_permissions_are_narrow():
    text = (CONFIG / "main.tf").read_text(encoding="utf-8")
    assert "${var.bucket_name}/deploy/dev/*" in text
    assert "instance/${var.instance_id}" in text
    assert "document/AWS-RunShellScript" in text
    assert 'Action   = ["ssm:SendCommand"]\n        Resource = [local.instance_arn, local.command_document]' in text
    assert 'Action   = ["ssm:GetCommandInvocation", "ssm:CancelCommand"]\n        Resource = ["*"]' in text
    instance_policy = text.split('resource "aws_iam_role_policy" "instance_deploy_read"', 1)[1]
    assert 'role = var.instance_role_name' in instance_policy
    assert 'Action   = ["s3:GetObject"]' in instance_policy
    assert 'Resource = [local.deploy_objects]' in instance_policy
    github_policy = text.split('resource "aws_iam_role_policy" "github_deploy"', 1)[1].split(
        'resource "aws_iam_role_policy" "instance_deploy_read"', 1)[0]
    assert 'Action   = ["s3:PutObject", "s3:DeleteObject"]' in github_policy
    assert '"s3:GetObject"' not in github_policy
    assert '"s3:ListBucket"' not in text
    for operation in ("s3:*", "iam:PassRole", "ec2:StartInstances", "ec2:TerminateInstances"):
        assert operation not in text


def test_existing_oidc_provider_can_be_reused_without_duplicate_creation():
    text = (CONFIG / "main.tf").read_text(encoding="utf-8")
    assert re.search(r"count\s*= var\.oidc_provider_arn == null \? 1 : 0", text)
    assert "var.oidc_provider_arn == null ? aws_iam_openid_connect_provider.github[0].arn : var.oidc_provider_arn" in text
