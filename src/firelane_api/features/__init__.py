"""기능 라우터를 /api/v1 서버에 꽂는 자리.

기능 담당자는 이 폴더에 자기 모듈을 만들고(예: photos.py) routing.api_router(permission=...)로
라우터를 만든 뒤 FEATURE_ROUTERS에 추가한다. app.create_app은 이 목록을 그대로
포함하며 라우터마다 /api/v1 접두사와 공통 라우트 규칙(ApiRoute)을 확인한다.

현재 등록된 기능 라우터는 없다. 사진·분석은 이가연, 경로·사람 검토는 우지혜의
담당 영역이며(MASTER §8) 이 공통 기반은 기능 API나 기능 표를 만들지 않는다.

IN    없음
OUT   FEATURE_ROUTERS
PARAM 없음
"""
from __future__ import annotations

from fastapi import APIRouter

FEATURE_ROUTERS: tuple[APIRouter, ...] = ()
