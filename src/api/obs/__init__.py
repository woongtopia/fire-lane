"""관측 프레임 S3 파이프라인.

    적재  raw_upload   미마스킹 원본 → RAW 임시 버킷
    반입  process fetch    RAW → 로컬 작업 폴더
    게시  process finalize 검증 → 마스킹본 → RAW 파기 → READY
    조회  ../obsapi.py     VERIFIED 세션만 presigned URL

── 모듈 하나에 책임 하나 ───────────────────────────────────────
    keys      S3 키 배치의 정본. ★ 다른 어디에서도 키를 조립하지 않는다
    clock     시각. 시간대 없는 값이 저장물에 들어가지 못하게 한다
    frames    프레임 파일의 번호·크기·해시. S3 를 모른다
    ledger    관측점 대장(CSV) 읽기
    s3io      S3 객체 하나의 읽기·쓰기. 암호화·태그를 빠뜨릴 수 없게 한다
    locks     세션 잠금
    privacy   privacy report 서명·검증. **게시해도 되는가**의 판단
    purge     미마스킹 원본 파기와 잔존 0건 확인
    publish   게시 기록의 조립과 재검증
    log       로깅·감사 정본

    raw_upload · process · lock_admin · report_sign · upload   진입점(CLI)

★ 종전에는 `common.py` 564줄이 위의 일곱을 한꺼번에 했고, S3 키 배치는
  네 모듈에 흩어져 `raw_manifest_key` 가 두 번 정의돼 있었다.
  **정본이 둘이면 반드시 어긋난다**(MASTER §18-3).
"""
