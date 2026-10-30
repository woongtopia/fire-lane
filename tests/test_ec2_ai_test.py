"""infra/ec2-ai-test의 서버 보존 설정. Terraform을 실행하지 않고 파일만 본다.

EC2를 교체하면 DB 볼륨과 서버 백업이 있는 루트 EBS도 함께 지워진다
(delete_on_termination). 중지 상태의 공인 IP 차이나 bootstrap.sh 바이트 변경
(user_data_replace_on_change)으로 생기는 교체 계획은 적용 전에 멈춰야 한다.
실제 차단은 terraform plan이 확인하며, 이 검사는 보호 설정이 지워지지 않았는지만 본다.
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_ec2_instance_refuses_replacement_that_would_delete_the_db_disk():
    text = (ROOT / "infra" / "ec2-ai-test" / "instance.tf").read_text(encoding="utf-8")
    block = text[text.index('resource "aws_instance" "ai_test"'):]
    assert re.search(r"lifecycle\s*\{\s*prevent_destroy\s*=\s*true\s*\}", block), (
        "aws_instance.ai_test의 prevent_destroy가 없다. 서버 폐기는 이 보호를 지우는 변경을 따로 검토한다.")


def test_ec2_instance_rejects_accidental_console_or_api_termination():
    text = (ROOT / "infra" / "ec2-ai-test" / "instance.tf").read_text(encoding="utf-8")
    block = text[text.index('resource "aws_instance" "ai_test"'):text.index('output "instance_id"')]
    assert re.search(r"^\s*disable_api_termination\s*=\s*true\s*$", block, re.M), (
        "EC2 termination protection must block console/API termination as well as Terraform replacement.")


def test_ec2_storage_adds_only_simulation_route_evidence_object_permissions():
    text = (ROOT / "infra" / "ec2-ai-test" / "iam.tf").read_text(encoding="utf-8")
    statement = re.search(r'\{\s*Sid\s*=\s*"SimulationRouteEvidence"(?P<body>.*?)\n\s*\},', text, re.S)
    assert statement, "The simulation route snapshot needs an explicit, limited S3 statement."
    body = statement.group("body")
    assert re.search(r'Effect\s*=\s*"Allow"', body)
    actions = re.search(r"Action\s*=\s*\[([^\]]+)\]", body)
    resources = re.search(r"Resource\s*=\s*\[([^\]]+)\]", body)
    assert actions and resources
    assert set(re.findall(r'"([^\"]+)"', actions.group(1))) == {
        "s3:GetObject", "s3:PutObject", "s3:DeleteObject",
    }
    assert re.findall(r'"([^\"]+)"', resources.group(1)) == [
        "arn:aws:s3:::${var.storage_bucket_name}/simulation/evidence/*",
    ]
    assert "real/evidence" not in text
    assert text.count("/simulation/evidence/*") == 1
    assert '["real/photo", "real/manifest", "simulation/photo", "simulation/manifest"]' in text
