#!/usr/bin/env python3
"""FireLane 업로드 호환 진입점.

현재 구현은 미마스킹 원본을 격리된 RAW 버킷에 임시 적재한다.
MASTER §12-8a의 적재 전 마스킹·같은 실행 로컬 원본 파기 방침으로의
전환은 미완료다(PLAN #84). 전환·검수 전에는 합성·승인된 데이터에만 쓴다.
구현은 `raw_upload.py`에 있으며 기존 실행 명령과의 호환성을 유지한다.

주의: 이 단계의 파일은 조회 API에 공개되지 않는다. 분석·마스킹 후
`fire-lane-obs finalize`가 검증본 게시와 RAW 삭제를 완료해야 한다.
"""

from __future__ import annotations

from api.obs.raw_upload import main

if __name__ == "__main__":
    main()
