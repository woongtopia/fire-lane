#!/usr/bin/env python3
"""FireLane 업로드 호환 진입점.

팀의 후처리 마스킹 결정에 따라 기본 업로드는 미마스킹 원본을 격리된 RAW
버킷에 임시 적재한다. 구현은 `raw_upload.py`에 있으며, 이 파일명은
기존 실행 명령과의 호환성을 위해 유지한다.

주의: 이 단계의 파일은 조회 API에 공개되지 않는다. 분석·마스킹 후
`fire-lane-obs finalize`가 검증본 게시와 RAW 삭제를 완료해야 한다.
"""

from __future__ import annotations

from api.obs.raw_upload import main

if __name__ == "__main__":
    main()
