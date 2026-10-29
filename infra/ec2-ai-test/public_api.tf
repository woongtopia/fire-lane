# 2026-10-26 팀원 HTTPS API 공유. 학교·집에서 SSH 터널 없이 HTTPS 주소와 개인 토큰으로
# 공통 API를 부르게 한다. 여기서는 고정 공인 IP(EIP)와 443(인증서 발급용 80) 수신 규칙만 더한다.
# EC2·루트 디스크·22번 SSH 규칙·IAM 역할·SSM은 바꾸지 않는다. 인증서·nginx는 서버의 Compose 덧판이 맡는다.
# 임시 이름은 <EIP를 대시로 쓴 값>.sslip.io 이며 도메인을 산 뒤 A 레코드와 인증서만 바꾼다.

resource "aws_eip" "api" {
  domain = "vpc"

  tags = {
    Name        = "firelane-api"
    Project     = "FireLane"
    Environment = "ai-test"
    ManagedBy   = "Terraform"
  }
}

# 실행 중인 EC2에 그대로 붙는다. 붙는 순간 자동 배정 공인 IP가 EIP로 바뀌므로 SSH 접속 주소도 바뀐다.
resource "aws_eip_association" "api" {
  instance_id   = aws_instance.ai_test.id
  allocation_id = aws_eip.api.id
}

# 팀원 IP가 학교·집마다 바뀌므로 전체 공개로 연다. 인증은 API 토큰이 맡고 토큰 없는 요청은 401이다.
resource "aws_vpc_security_group_ingress_rule" "https_api" {
  security_group_id = aws_security_group.ai_test.id
  description       = "HTTPS API for team members; the API requires a bearer token"

  cidr_ipv4   = "0.0.0.0/0"
  ip_protocol = "tcp"
  from_port   = 443
  to_port     = 443
}

# Let's Encrypt HTTP-01 발급·갱신과 HTTPS로의 이동 안내만 받는다. API는 80으로 넘기지 않는다.
resource "aws_vpc_security_group_ingress_rule" "http_acme" {
  security_group_id = aws_security_group.ai_test.id
  description       = "HTTP for certificate issuance (ACME HTTP-01) and redirect to HTTPS"

  cidr_ipv4   = "0.0.0.0/0"
  ip_protocol = "tcp"
  from_port   = 80
  to_port     = 80
}

output "public_api" {
  description = "팀원에게 알릴 HTTPS 주소 재료. 공인 IP는 채팅·문서에 붙이지 않는다."
  value = {
    public_ip = aws_eip.api.public_ip
    host      = "${replace(aws_eip.api.public_ip, ".", "-")}.sslip.io"
  }
}
