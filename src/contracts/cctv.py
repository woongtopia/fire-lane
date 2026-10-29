"""설치 지점 식별자. 행 순번·카메라 대수·설치연도와 독립적이다.

IN    EPSG:4326 경도·위도
OUT   없음 (파일 기록 없이 cctv_site_id 문자열 반환)
PARAM 기존 CCTV 집계와 같은 좌표 소수 6자리. 좌표 정정 시 참조 이관 필요.
"""
import math
from numbers import Real
from uuid import NAMESPACE_URL, uuid5

# 도착지 촬영 요청의 대상 CCTV 반경. 도착지 중심 수평거리이며 경계값을 포함한다. GIS가 이 반경으로
# CCTV를 골라 radius_m과 함께 보내고, 서버는 같은 값인지 확인한다(09 §2.2, DECISIONS §382).
# 2026-10-29 팀이 정한 시작값이며 판정 숫자(폭·차감·가중치·색 경계)가 아니다.
DESTINATION_CAPTURE_RADIUS_M = 150


def cctv_site_id(lon: float, lat: float) -> str:
    """같은 6자리 좌표는 항상 같은 지점 ID. 개별 카메라·DB 행 PK가 아니다."""
    values = []
    for value, limit in ((lon, 180), (lat, 90)):
        if isinstance(value, bool) or not isinstance(value, Real):
            raise ValueError("CCTV 좌표는 EPSG:4326 숫자여야 합니다")
        if not math.isfinite(value) or abs(value) > limit:
            raise ValueError("CCTV 좌표가 EPSG:4326 범위를 벗어났습니다")
        rounded = round(float(value), 6)
        values.append(f"{rounded if rounded else 0:.6f}")
    key = "fire-lane:cctv-site:v1:EPSG:4326:" + ",".join(values)
    return "CCTV-" + uuid5(NAMESPACE_URL, key).hex
