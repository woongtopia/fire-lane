"""공개용 데모 사진의 배포 파일·위치 연결·숨은 원본 메타데이터를 확인한다."""

import hashlib
import json
from pathlib import Path

from PIL import Image

WEB = Path(__file__).resolve().parents[1] / "web"


def test_public_photo_assets_and_locations():
    manifest = json.loads((WEB / "demo-photo-sites.json").read_text(encoding="utf-8"))
    cctv = json.loads((WEB / "data/cctv.geojson").read_text(encoding="utf-8"))
    # 팀 추가 지점(DECISIONS §448)에도 등록 사진을 둘 수 있다(§456).
    added = json.loads((WEB / "real-cctv-sites.geojson").read_text(encoding="utf-8"))
    sites = {f["properties"]["cctv_site_id"]: f for f in cctv["features"] + added["features"]}
    assets = []
    assert [len(group["photos"]) for group in manifest["groups"]] == [2, 4, 3, 3, 2, 4]
    for group in manifest["groups"]:
        site = sites[group["siteId"]]
        assert group["coordinates"] == site["geometry"]["coordinates"]
        assert group["address"] == site["properties"]["소재지도로명주소"]
        labels = [photo["label"] for photo in group["photos"]]
        assert len(labels) == len(set(labels)), "같은 지점의 같은 제목은 대표 사진 한 장만 제공한다"
        for photo in group["photos"]:
            assert photo["url"].startswith("./assets/demo/cctv/photo-")
            asset = (WEB / photo["url"]).resolve()
            assert asset.parent == (WEB / "assets/demo/cctv").resolve()
            assert asset.is_file(), asset.name
            assert photo["viewBearingSha256"] == hashlib.sha256(asset.read_bytes()).hexdigest()
            assets.append(asset)
            lon, lat = photo["captureCoordinates"]
            assert 126.9 < lon < 127 and 35.1 < lat < 35.2
            assert photo["captureAccuracyM"] > 0
            with Image.open(asset) as image:
                assert image.format == "JPEG"
                assert image.mode == "RGB"
                assert max(image.size) <= 1600
                assert not image.getexif(), "위치는 목록에 보존하고 원본 EXIF/축소판은 배포하지 않는다"
                assert not image.info.get("xmp")
    assert len(assets) == len(set(assets)) == 18
    assert set(assets) == {path.resolve() for path in (WEB / "assets/demo/cctv").iterdir()}, (
        "배포 폴더에는 목록에 연결된 대표 사진만 남겨야 한다"
    )
