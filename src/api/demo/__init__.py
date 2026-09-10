"""로컬 MVP 표출. **보여주는 것**만 한다. 판정도 경로도 여기서 만들지 않는다.

    render.py   GeoJSON 과 자립 HTML 조립
    index.html  주입식 서식. 데이터를 넣어 `demo.html` 로 나간다

★ `web/` 을 건드리지 않는다. 그쪽은 GIS 소관이고(CODEOWNERS §5) 발표용
  화면의 결선은 별건이다. 여기는 이 MVP 를 보여주는 한 장이다.

IN    없음
OUT   없음 (형)
PARAM 없음
"""
from __future__ import annotations

from .render import route_feature, write_all

__all__ = ["route_feature", "write_all"]
