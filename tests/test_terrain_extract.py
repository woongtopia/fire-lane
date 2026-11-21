"""DEM ZIP은 디렉터리 전체가 아니라 승인된 IMG 한 파일만 임시로 푼다."""
import hashlib
import json
import tempfile
import zipfile
from contextlib import contextmanager, nullcontext
from pathlib import Path

import geopandas as gpd
import numpy as np
import pytest
import rasterio
from shapely.geometry import LineString

from firelane import terrain
from firelane.seg.report import write_schema
from firelane.terrain import _dem_image


@contextmanager
def _zip(names):
    temporary = tempfile.NamedTemporaryFile(suffix=".zip", delete=False)
    path = Path(temporary.name)
    temporary.close()
    try:
        with zipfile.ZipFile(path, "w") as zipped:
            for name in names:
                zipped.writestr(name, f"payload:{name}".encode())
        yield path
    finally:
        path.unlink(missing_ok=True)


def test_dem_image_materializes_nested_member_and_removes_it():
    with _zip(["35616/35616.img"]) as archive, _dem_image(archive) as image:
        assert image.read_bytes() == b"payload:35616/35616.img"
        materialized = image
    assert not materialized.exists()


@pytest.mark.parametrize("members", [[], ["a.img", "nested/b.img"]])
def test_dem_image_rejects_missing_or_ambiguous_img(members):
    with _zip(members) as archive, pytest.raises(RuntimeError, match="정확히 1개"):
        with _dem_image(archive):
            pass


def test_terrain_refreshes_schema_after_rewriting_segment_elevations(tmp_path, monkeypatch):
    """합성 DEM으로 z를 다시 쓴 뒤 스키마가 최종 GeoJSON의 해시를 가리킨다."""
    frame = gpd.GeoDataFrame(
        {"seg_uid": ["synthetic-a", "synthetic-b"],
         "width_min_m": [4.0, 8.0], "verdict": ["needs_cv", "clear"],
         "z": [999.0, 999.0]},
        geometry=[LineString([(949300, 1940300), (949400, 1940400)]),
                  LineString([(949300, 1940500), (949400, 1940600)])],
        crs=5179,
    ).to_crs(5186)
    frame.to_file(tmp_path / "segments_5186.gpkg", driver="GPKG", layer="segments")
    geojson_path = tmp_path / "segments.geojson"
    schema_path = tmp_path / "segments.schema.json"
    frame.to_crs(4326).to_file(geojson_path, driver="GeoJSON")
    provenance = [{"addition_id": "synthetic-reviewed-link", "centerline_ids": ["NC-TEST"]}]
    write_schema(frame, geojson_path, schema_path, centerline_additions=provenance)
    before_schema = json.loads(schema_path.read_text(encoding="utf-8"))
    before_data = json.loads(geojson_path.read_text(encoding="utf-8"))
    (tmp_path / "_manifest.json").write_text("{}", encoding="utf-8", newline="\n")

    dem_path = tmp_path / "synthetic-dem.tif"
    with rasterio.open(
        dem_path, "w", driver="GTiff", width=8, height=8, count=1,
        dtype="float32", crs="EPSG:5179",
        transform=rasterio.transform.from_origin(949000, 1940800, 100, 100),
    ) as dem:
        dem.write(np.arange(64, dtype="float32").reshape(8, 8), 1)
    monkeypatch.setattr(terrain, "OUT", tmp_path)
    monkeypatch.setattr(terrain, "ZOOM", 1)
    monkeypatch.setattr(terrain, "LAYERS", ["segments"])
    monkeypatch.setattr(terrain, "_dem_zip", lambda: dem_path)
    monkeypatch.setattr(terrain, "_dem_image", lambda image: nullcontext(image))
    monkeypatch.setattr(terrain, "build_terrain_tiles", lambda *_: 0)

    terrain.main()

    after_schema = json.loads(schema_path.read_text(encoding="utf-8"))
    after_data = json.loads(geojson_path.read_text(encoding="utf-8"))
    actual_hash = hashlib.sha256(geojson_path.read_bytes()).hexdigest()
    assert actual_hash != before_schema["sha256"]
    assert after_schema == {**before_schema, "sha256": actual_hash}
    assert after_schema["centerline_additions"] == provenance
    assert any(feature["properties"]["z"] != 999 for feature in after_data["features"])
    for before, after in zip(before_data["features"], after_data["features"], strict=True):
        assert {k: v for k, v in after["properties"].items() if k != "z"} == {
            k: v for k, v in before["properties"].items() if k != "z"
        }
