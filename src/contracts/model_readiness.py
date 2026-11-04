"""API와 별도 AI Python 사이의 내부 모델 준비 검사 결과.

outputs/09 §8의 model 상태 확인용이다. 실제 모델에 합성 입력을 실행하는
검사이며 사진 정확도·업무 worker·전체 서비스 준비를 나타내지 않는다.
stdout은 schema·bool ready·고정 reason을 담고 성공 시 model의 id·revision·weights_sha256을 추가한다.
API는 이 식별값이 활성 B2 계약과 일치할 때만 ready로 인정한다. 파일 경로·원본 오류는 전달하지 않는다.
공개 HTTP 응답에는 기존 health의 ready/unavailable/unknown만 사용한다.
"""

MODEL_READINESS_SCHEMA = "firelane.model-readiness.v1"

MODEL_READINESS_FAILURE_REASONS = frozenset({
    "model_files_invalid",
    "dependency_missing",
    "image_prepare_failed",
    "inference_failed",
    "image_cleanup_failed",
})
