"""기능 라우터를 /api/v1 서버에 꽂는 자리.

기능 담당자는 이 폴더에 자기 모듈을 만들고(예: photos.py) routing.api_router(permission=...)로
라우터를 만든 뒤 FEATURE_ROUTERS에 추가한다. app.create_app은 이 목록을 그대로
포함하며 라우터마다 /api/v1 접두사와 공통 라우트 규칙(ApiRoute)을 확인한다.

사진·분석은 이가연, 경로·사람 검토는 우지혜의 담당 영역이다(MASTER §8).
사진 등록·분석 작업·게시 결과 조회와 기존 도로 상태 조회를 연결한다. 관제 세션·경로
조회·도착지 촬영 요청(09 §2.2)·시나리오 보관(09 §3.6)·사람 판단(09 §6)도 등록하며 필요한
DB/저장소/모델 연결이 없으면 503 또는 작업 실패로 드러낸다.

IN    없음
OUT   FEATURE_ROUTERS
PARAM 없음
"""
from __future__ import annotations

from fastapi import APIRouter

from firelane_api.features import (
    analysis_jobs,
    capture_requests,
    incidents,
    manual_judgments,
    photos,
    roads,
    scenarios,
)
from firelane_api.features.navigation import read_router, write_router

FEATURE_ROUTERS: tuple[APIRouter, ...] = (
    roads.router, photos.router, photos.write_router,
    analysis_jobs.write_router, analysis_jobs.read_router,
    read_router, write_router,
    scenarios.read_router, scenarios.write_router,
    capture_requests.write_router, capture_requests.read_router,
    incidents.read_router, incidents.operate_router, incidents.review_router,
    manual_judgments.review_router, manual_judgments.read_router,
)
