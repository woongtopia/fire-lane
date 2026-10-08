"""설치 지점 식별자. 행 순번·카메라 대수·설치연도와 독립적이다.

IN    EPSG:4326 경도·위도
OUT   없음 (파일 기록 없이 cctv_site_id 문자열 반환)
PARAM 기존 CCTV 집계와 같은 좌표 소수 6자리. 좌표 정정 시 참조 이관 필요.
"""
import math
from numbers import Real
from uuid import NAMESPACE_URL, uuid5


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
