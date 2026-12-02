# API 컨테이너 로그를 CloudWatch에 쌓는다(DECISIONS §429, 이슈 #462의 S5).
# 도커 로그는 배포로 컨테이너가 바뀌면 사라져서, 응답시간 로그(capture_round)를 집계할 곳이 필요하다.
# 로그 그룹 하나와 그 그룹에 쓰는 권한만 둔다. 대시보드·경보·수집 프로그램은 만들지 않는다.
resource "aws_cloudwatch_log_group" "api" {
  name = "/firelane/ai-test/api"
  # 정하지 않으면 영원히 쌓인다. 최종 발표(12/9)·수료식(12/11)과 그 뒤 정리 기간을 덮는 값이다.
  retention_in_days = 30
  tags              = aws_iam_role.ai_test.tags
}

# 도커의 awslogs 드라이버가 쓰는 두 동작만, 위 로그 그룹의 스트림에만 허용한다.
# 로그 그룹 만들기·읽기·지우기 권한은 서버에 주지 않는다.
locals {
  api_log_actions = ["logs:CreateLogStream", "logs:PutLogEvents"]
}

resource "aws_iam_role_policy" "api_logs" {
  name = "api-container-logs"
  role = aws_iam_role.ai_test.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "WriteApiLogStreams"
      Effect   = "Allow"
      Action   = local.api_log_actions
      Resource = ["${aws_cloudwatch_log_group.api.arn}:log-stream:*"]
    }]
  })
}

output "api_log_group" {
  value = aws_cloudwatch_log_group.api.name
}
