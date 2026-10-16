"""신규 공통 HTTP API v1에서 파트들이 함께 쓰는 이름과 값.

정본은 outputs/09_API명세서.md §1·§1.1·§1.2·§3.2·§8과 저장 상태를 정한
outputs/03_데이터베이스설계서.md §3.6·§3.15다. 이 파일은 명세의 표를 코드로
옮겨 Python 서버(src/firelane_api)와 기능 라우터가 재사용한다. 브라우저는 Python을
import하지 않고 명세와 HTTP 요청·응답을 통해 같은 이름을 사용한다.

명세 표에 없는 값은 출처를 나눠 적는다. 명세 본문에만 나온 오류 코드와 공통 기반이
추가한 오류 코드다. 고정 데이터셋 ID는 명세가 값을 정하지 않아 공통 기반이 정했다.

IN    없음
OUT   없음 (상수만 정의한다)
PARAM 없음
"""

API_PREFIX = "/api/v1"

# 요청·응답 헤더 (09 §1)
REQUEST_ID_HEADER = "X-Request-Id"  # 서버가 매 HTTP 요청에 붙이는 번호. 클라이언트 값은 쓰지 않는다
DATASET_HEADER = "X-Dataset-Id"  # 인증 주체가 접근할 고정 데이터셋
IDEMPOTENCY_KEY_HEADER = "Idempotency-Key"  # 상태를 만드는 공개 POST·PUT의 재전송 키

# 고정 데이터셋 2종 (09 §1 자료 분리). X-Dataset-Id 값 → dataset_kind.
# 서버는 이 목록으로만 헤더를 해석하고 헤더 문자열을 SQL 스키마명·S3 경로로 쓰지 않는다.
DATASETS = {
    "real": "real",
    "simulation": "simulation",
}

# 권한 단위. 라우트는 이 중 하나를 요구한다.
READ = "read"  # 사진·분석·도로·경로·검토 이력 읽기
OPERATE = "operate"  # 사진 등록·분석·경로 요청·관제 선택·본인 실행의 표시 이벤트
REVIEW = "review"  # 사람의 통행 판단 등록·취소
WORK = "work"  # 내부 작업 수령·결과 제출

# 역할별 허용 범위 (09 §1.1). 운영 관리 역할은 일반 API와 분리하므로 여기에 두지 않는다.
# worker는 READ가 없다. 확보한 작업의 사진만 별도 확인을 거쳐 읽는다(09 §9).
ROLE_PERMISSIONS = {
    "viewer": frozenset({READ}),
    "operator": frozenset({READ, OPERATE}),
    "reviewer": frozenset({READ, OPERATE, REVIEW}),
    "worker": frozenset({WORK}),
}

# 공통 오류 코드 → HTTP 상태. 09 §1.2 표의 대표 코드다.
SPEC_TABLE_ERRORS = {
    "malformed_request": 400,
    "authentication_required": 401,
    "forbidden": 403,
    "not_found": 404,
    "version_conflict": 409,
    "idempotency_conflict": 409,
    "policy_unresolved": 409,
    "job_not_ready": 409,
    "photo_deleted": 410,
    "payload_too_large": 413,
    "unsupported_media_type": 415,
    "invalid_input": 422,
    "invalid_endpoint": 422,
    "masking_unverified": 422,
    "capacity_exceeded": 429,
    "internal_error": 500,
    "dependency_unavailable": 503,
}

# 09 본문(§3.2·§4.3)에만 나온 기능 오류 코드
SPEC_TEXT_ERRORS = {
    "storage_unavailable": 409,
    "stale_analysis": 409,
}

# 공통 기반이 추가한 코드. 명세 표에 오르면 위 표로 옮긴다.
FOUNDATION_ERRORS = {
    "method_not_allowed": 405,  # 주소는 있으나 그 메서드를 받지 않음
    "request_in_progress": 409,  # 같은 재전송 키의 같은 요청이 아직 처리 중
}

ERROR_STATUS = {**SPEC_TABLE_ERRORS, **SPEC_TEXT_ERRORS, **FOUNDATION_ERRORS}

# 사진 등록의 마스킹 상태 (03 §3.6, 09 §3.2). 실제 사진은 확인된 근거가 있어야 한다
MASKING_STATUSES = ("masked", "not_required")

# 사진 등록이 받는 실제 파일 형식 (09 §3.2 JPEG/PNG/WebP). 확장자가 아니라 내용으로 판별한다
PHOTO_MEDIA_TYPES = ("image/jpeg", "image/png", "image/webp")

# 사진·근거 파일의 저장 상태 (03 §3.6·§3.15 storage_status). photo·evidence 표가 같은 값을 쓴다
STORAGE_STATUSES = ("available", "deletion_pending", "deleted", "deletion_failed")

# 파일 조회에서 저장 상태 → 오류 코드 (09 §3.2). available만 파일을 전달한다
STORAGE_STATUS_ERRORS = {
    "deletion_pending": "storage_unavailable",
    "deletion_failed": "storage_unavailable",
    "deleted": "photo_deleted",
}

# 준비 상태 (09 §8)
HEALTH_STATUSES = ("ready", "degraded", "unavailable")
DEPENDENCY_STATUSES = ("ready", "unavailable", "unknown")
HEALTH_DEPENDENCIES = ("api", "db", "storage", "worker", "model")
