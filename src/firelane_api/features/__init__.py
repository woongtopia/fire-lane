"""기능 라우터를 /api/v1 서버에 꽂는 자리.

기능 담당자는 이 폴더에 자기 모듈을 만들고(예: photos.py) routing.api_router(permission=...)로
라우터를 만든 뒤 FEATURE_ROUTERS에 추가한다. app.create_app은 이 목록을 그대로
포함하며 라우터마다 /api/v1 접두사와 공통 라우트 규칙(ApiRoute)을 확인한다.

사진·분석은 이가연, 경로·사람 검토는 우지혜의 담당 영역이다(MASTER §8).
roads.py(GET /roads/status)는 #250의 1단계로 공통 기반 담당이 도로·차량 기준 표와 함께
먼저 연결한 조회다(DECISIONS §315). 분석 게시·사람 판단이 상태를 채우는 부분은 각 담당
이슈(#258·#263)가 소유한다.
catalog·관제 세션·경로 조회 라우터를 등록한다. 도로/저장 공급자가 연결되지
않았으면 503이며 실제 DB 연동 완료를 뜻하지 않는다.

IN    없음
OUT   FEATURE_ROUTERS
PARAM 없음
"""
from __future__ import annotations

from fastapi import APIRouter

from firelane_api.features import photo_analysis, photos, roads
from firelane_api.features.navigation import read_router, write_router

FEATURE_ROUTERS: tuple[APIRouter, ...] = (
    roads.router, read_router, write_router, photos.router, photos.write_router,
    photo_analysis.read_router, photo_analysis.write_router,
)
