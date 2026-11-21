#!/bin/bash
set -euo pipefail

shutdown -P +60

systemctl enable --now amazon-ssm-agent

dnf install -y docker awscli-2
systemctl enable --now docker

docker version
aws --version

echo "FIRELANE_BOOTSTRAP_READY"