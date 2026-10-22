"""Python 경로의 공유 초기 가중치 정본.

PRD FL 04, outputs/09_API명세서.md §4.4, DECISIONS §263의 초기 실험값이다.
거리와 상태를 절충하는 점수이며 통행 확인·위험 확률·예상시간을 뜻하지 않는다.
GIS 차량 비용과 API는 이 값을 함께 쓰고, 브라우저 사본은 기존 guards가 대조한다.
"""

STATUS_WEIGHT = {"green": 1.0, "yellow": 2.0, "gray": 5.0}
ROUTE_POLICY_VERSION = "route-policy-initial-1-2-5"
