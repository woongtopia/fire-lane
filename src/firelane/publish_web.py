#!/usr/bin/env python3
"""
publish_web.py — data/processed 산출물을 web/data 경량 사본으로 내보낸다.

    python -m firelane.publish_web --cctv-only   CCTV 지점·캐시 버전·웹 지문만 갱신
    python -m firelane.publish_web --buildings-only   건물 이름·주소·대표점·캐시 버전·웹 지문만 갱신
    python -m firelane.publish_web --building-info-only   건물 상세·모든 층 입주업체·캐시·웹 지문만 갱신
    python -m firelane.publish_web --apartments-only  아파트 후보 통로·동별 접근점만 발행
    python -m firelane.publish_web --fleet-only       관리카드 차량 제원·캐시 버전·웹 지문만 발행

IN    processed/*.geojson · processed/segments.schema.json ·
      processed/route_vehicle.csv · processed/corridor_5186.gpkg ·
      processed/building_5186.gpkg · processed/ngii1k_light_5186.gpkg ·
      sources.yaml의 자료 기준일 · road_link에 등록된 도로명 원천 ZIP ·
      data/field/apartment_candidate_centerlines.json ·
      data/field/fire_vehicle_cards_dongbu_20261006.csv
OUT   web/data/  — 아래 파일. ★ 중괄호 축약을 쓰지 않는다. 선언은
      기계가 대조하는 것이고(tests/test_declaration_reality.py) 축약하면
      그 대조가 이름을 못 찾는다.
        segments.geojson      boundary.geojson
        mask.geojson          mask_soft.geojson    buildings.geojson
        hydrants.geojson      stations.geojson     cctv.geojson
        poi.geojson           streetlights.geojson lightpoles.geojson
        segments.schema.json  vehicle_spec.json    route_vehicle.json
        fleet_vehicles.json   _manifest.json       apartment_candidates.json
        building_info.json
        apartment_ortho/*.jpg
      ★ web/data/view.json 은 terrain·ortho 가 넣어둔 타일 범위를 읽어
        보존하고 다시 쓴다 — writes 가 아니라 **mutates** 다
      ★ markers.geojson 은 **내지 않는다.** 286줄이 남은 것을 지운다 —
        종전에 이 줄이 산출물로 적혀 있었다(2026-09-03 정정)
PARAM 좌표 정밀도(PREC) · web/data 40MB 상한(CI · commit_policy · pipeline)

좌표를 6자리(약 11cm)로 반올림하고 표출에 안 쓰는 컬럼을 버린다.
web/data 는 생성물이다. 직접 수정하지 말 것.
"""
import argparse
import hashlib
import json
import re
import zipfile
from pathlib import PurePosixPath

import geopandas as gpd
import pandas as pd

from contracts.cctv import cctv_site_id
from firelane import building_names, fleet_cards, room_inventory, webmanifest
from firelane.paths import PROCESSED, ROOT

OUT = PROCESSED
P, W = ROOT/"data"/"processed", ROOT/"web"/"data"
EMD_CD = "12210108"
# ★ CCTV_RADIUS 는 삭제했다(2026-08-23). 여기서 0회 참조였고, 커버리지
#   원의 반경 정본은 web/config.js 의 markers[].cover.radius 다.
#   판정 임계(CCTV_RANGE 25.0)의 정본은 seg/params.py 다. 같은 숫자를
#   세 곳에 두면 반드시 한 곳만 고치고 잊는다.
PREC = dict(driver="GeoJSON", COORDINATE_PRECISION=6)

def build_cctv_sites(cctv, scope4):
    """기존 설치 지점 집계와 안정적인 지점 ID를 함께 발행한다."""
    cctv = cctv.to_crs(4326)
    cctv = cctv[cctv.within(scope4)].copy()
    for c, d in (("카메라대수", 1), ("설치연도", 0)):
        cctv[c] = pd.to_numeric(cctv[c], errors="coerce").fillna(d).astype(int)

    # 원본은 설치연도별로 행이 쪼개져 있다. 같은 지점이 여러 줄로 나온다.
    # (동명동 53행 → 고유 좌표 29지점, 카메라 90대)
    # 좌표로 묶어 지점 단위로 만든다. 대수는 합산, 연도는 최초/최신을 둘 다 남긴다.
    # ★ 같은 GeoSeries 의 x, y 라 길이가 같아야 한다.
    cctv["_k"] = list(zip(cctv.geometry.x.round(6),
                          cctv.geometry.y.round(6), strict=True))
    _agg = dict(
        관리기관명=("관리기관명", "first"),
        소재지도로명주소=("소재지도로명주소", "first"),
        카메라대수=("카메라대수", "sum"),
        카메라화소=("카메라화소", "first"),
        촬영방면=("촬영방면", "first"),
        최초설치=("설치연도", "min"),
        최근설치=("설치연도", "max"),
        설치회차=("설치연도", "size"),
        geometry=("geometry", "first"),
    )
    # z 는 terrain.py 산출물이다. DEM 이 없으면 컬럼 자체를 만들지 않는다.
    # 이전 fallback 이 ("카메라대수","size") 였어서 DEM 없이 돌리면
    # 표고 자리에 그룹 행 수(1,2,3...)가 들어갔다. 표고 없음은 결측이지 카운트가 아니다.
    # app.js 는 coalesce(z, 0) 이라 컬럼이 없어도 안전하다.
    if "z" in cctv.columns:
        _agg["z"] = ("z", "first")

    agg = cctv.groupby("_k").agg(**_agg).reset_index()
    # 집계 키 자체를 사용한다. 첫 행의 원좌표를 다시 반올림하면 경계에서
    # pandas와 Python의 부동소수 처리 차이로 행순서에 따라 ID가 바뀔 수 있다.
    site_keys = agg.pop("_k")
    cg = gpd.GeoDataFrame(agg, crs=4326)
    # 발행 좌표도 같은 키를 사용해 GDAL의 반올림 경계와 ID 기준을 일치시킨다.
    cg.geometry = gpd.points_from_xy([lon for lon, _ in site_keys],
                                    [lat for _, lat in site_keys], crs=4326)
    cg["cctv_site_id"] = [cctv_site_id(lon, lat) for lon, lat in site_keys]
    if cg["cctv_site_id"].duplicated().any():
        raise ValueError("CCTV 설치 지점 ID가 중복되었습니다")
    return cg


def building_road_source():
    """도로명 조회도 기존 road_link 대장의 판·입력 계층을 따른다."""
    from firelane import ledger
    from firelane.ingest import paths_for

    entry = ledger.load()["datasets"]["road_link"]
    paths = paths_for("road_link", entry)
    if len(paths) != 1:
        raise ValueError(f"건물 주소용 road_link 원천은 1개여야 합니다: {len(paths)}개")
    return paths[0], entry


def read_building_road_names(source, entry):
    """도로 형상을 재생성하지 않고 등록된 ZIP의 도로명 속성만 읽는다."""
    return read_registered_attributes(source, entry, ["SIG_CD", "RN_CD", "RN"])


def read_registered_attributes(source, entry, columns):
    """같은 원천 ZIP의 전량 속성을 읽어 지도 범위 밖의 중복도 확인한다."""
    with zipfile.ZipFile(source) as archive:
        members = [name for name in archive.namelist()
                   if PurePosixPath(name).name.casefold() == entry["layer"].casefold()]
    if not members:
        raise ValueError(f"건물 주소 대조용 레이어 없음: {entry['layer']}")
    frames = [gpd.read_file(f"zip://{source.as_posix()}!{name}",
                            encoding=entry["encoding"], ignore_geometry=True,
                            columns=columns)
              for name in sorted(members)]
    return pd.concat(frames, ignore_index=True)


def building_name_sources():
    from firelane import ledger
    from firelane.ingest import paths_for

    entry = ledger.load()["datasets"]["building"]
    paths = paths_for("building", entry)
    if len(paths) != 1:
        raise ValueError(f"건물명 대조용 building 원천은 1개여야 합니다: {len(paths)}개")
    name_source, name_entry = building_names.source()
    boundary_entry = ledger.load()["datasets"]["boundary_emd"]
    boundary_paths = paths_for("boundary_emd", boundary_entry)
    if len(boundary_paths) != 1:
        raise ValueError("건물명 대조용 법정동 원천은 1개여야 합니다")
    return paths[0], entry, name_source, name_entry, boundary_paths[0], boundary_entry


def read_building_name_inputs(road_names):
    source, entry, name_source, name_entry, boundary_source, boundary_entry = building_name_sources()
    buildings = read_registered_attributes(source, entry, [
        "BUL_MAN_NO", "BULD_NM", "POS_BUL_NM", "SIG_CD", "EMD_CD", "LI_CD",
        "LNBR_MNNM", "LNBR_SLNO", "MNTN_YN", "RDS_SIG_CD", "RN_CD", "BULD_MNNM", "BULD_SLNO"])
    buildings["road_address"], _ = building_road_addresses(buildings, road_names)
    boundary = read_registered_attributes(boundary_source, boundary_entry, ["EMD_CD", "EMD_KOR_NM"])
    dong_names = {}
    for row in boundary.itertuples(index=False):
        code, name = room_inventory.text(row.EMD_CD), room_inventory.text(row.EMD_KOR_NM)
        if code in dong_names and dong_names[code] != name:
            raise ValueError(f"동일 법정동 코드의 이름이 서로 다릅니다: {code}")
        dong_names[code] = name
    buildings["EMD_KOR_NM"] = [dong_names.get(_fixed_code(row.SIG_CD, 5)
                                               + _fixed_code(row.EMD_CD, 3), "")
                                 for row in buildings.itertuples(index=False)]
    version = str(name_entry["updated"])
    return buildings, building_names.read(name_source, name_entry), version


def _unsigned_integer(value):
    """DBF 정수·정수형 실수만 인정하고 결측·음수·소수는 추정하지 않는다."""
    if pd.isna(value) or isinstance(value, bool):
        return None
    text = str(value).strip()
    return int(text.split(".")[0]) if re.fullmatch(r"[0-9]+(?:\.0+)?", text) else None


def _fixed_code(value, length):
    number = _unsigned_integer(value)
    return str(number).zfill(length) if number is not None and len(str(number)) <= length else ""


def building_road_addresses(buildings, roads):
    """시군구+도로명코드로 조회해 본번[-부번]을 붙인다. 누락 사유도 남긴다."""
    lookup = {}
    if roads is not None:
        missing = {"SIG_CD", "RN_CD", "RN"} - set(roads.columns)
        if missing:
            raise ValueError(f"건물 주소용 도로명 필드 없음: {sorted(missing)}")
        for row in roads.itertuples(index=False):
            key = (_fixed_code(row.SIG_CD, 5), _fixed_code(row.RN_CD, 7))
            name = "" if pd.isna(row.RN) else str(row.RN).strip()
            if not all(key) or not name:
                continue
            if key in lookup and lookup[key] != name:
                raise ValueError(f"동일 도로명 코드에 서로 다른 이름이 있습니다: {key}")
            lookup[key] = name
    addresses, reasons = [], []
    for _, row in buildings.iterrows():
        key = (_fixed_code(row.get("RDS_SIG_CD"), 5), _fixed_code(row.get("RN_CD"), 7))
        main = _unsigned_integer(row.get("BULD_MNNM"))
        sub = _unsigned_integer(row.get("BULD_SLNO"))
        if not all(key):
            address, reason = "", "road_key_missing_or_invalid"
        elif key not in lookup:
            address, reason = "", "road_name_unmatched"
        elif main is None or main == 0 or sub is None:
            address, reason = "", "building_number_missing_or_invalid"
        else:
            number = str(main) + (f"-{sub}" if sub else "")
            address, reason = f"{lookup[key]} {number}", ""
        addresses.append(address)
        reasons.append(reason)
    return addresses, reasons


def dataset_source_date(name):
    """발행 자료의 기준일도 원천 대장 한 곳에서 가져온다."""
    from firelane import ledger

    return str(ledger.load()["datasets"][name]["updated"])


def build_building_places(buildings, scope, road_names=None):
    """건물 형상·높이를 보존하며 이름과 검색·라벨이 공유할 내부 대표점을 낸다.

    scope는 EPSG:5186이다. 대표점은 장소 표시용이며 건물 출입구나 차량
    접근 지점이 아니다. 시군구용 건물명도 원자료의 별도 이름으로 보존한다.
    이름 없는 다중·다가구주택 후보에도 주소와 대표점을 발행한다.
    """
    b = buildings.to_crs(5186)
    b = b[b.intersects(scope)].copy()
    b["flo"] = b.GRO_FLO_CO.fillna(1).astype(float).clip(lower=1)
    b["h"] = (b.flo * 3.3).round(1)
    if "POS_BUL_NM" not in b.columns:
        b["POS_BUL_NM"] = ""
    b["POS_BUL_NM"] = b.POS_BUL_NM.fillna("")
    b["BDTYP_CD"] = (b["BDTYP_CD"].map(lambda value: _fixed_code(value, 5))
                       if "BDTYP_CD" in b.columns else "")
    b["road_address"], b["road_address_reason"] = building_road_addresses(b, road_names)
    named = (b.BULD_NM.fillna("").astype(str).str.strip().ne("")
             | b.POS_BUL_NM.astype(str).str.strip().ne(""))
    located = named | b.BDTYP_CD.isin(["01002", "01003"])
    b["place_lng"] = float("nan")
    b["place_lat"] = float("nan")
    points = b.loc[located].geometry.representative_point().to_crs(4326)
    b.loc[located, "place_lng"] = points.x.round(7)
    b.loc[located, "place_lat"] = points.y.round(7)
    cols = ["BUL_MAN_NO", "BULD_NM", "POS_BUL_NM", "BDTYP_CD",
            "road_address", "road_address_reason", "flo", "h",
            "place_lng", "place_lat"] + (["z"] if "z" in b.columns else [])
    return b[cols + ["geometry"]].to_crs(4326)


def build_poi_places(poi, scope4, *, source_date):
    """모든 층 업체를 검색·입주 목록에 제공한다. 간판 표시는 웹에서 고른다.

    업체 식별자와 건물관리번호는 원문 문자열로 보존한다. 건물관리번호는
    GIS의 BUL_MAN_NO와 다른 체계이므로 숫자 변환이나 임의 결합을 하지 않는다.
    """
    poi = poi.to_crs(4326)
    poi = poi[poi.within(scope4)].copy()
    poi["cat"] = poi["상권업종대분류명"].fillna("기타")
    for name in ("상호명", "상권업종중분류명", "도로명주소"):
        poi[name] = poi[name].map(lambda value: "" if pd.isna(value) else str(value).strip())
    floors = pd.to_numeric(poi["층정보"], errors="coerce")
    poi["floor"] = floors.where(floors.notna() & floors.mod(1).eq(0))
    for original, published in (("상가업소번호", "store_id"), ("건물관리번호", "building_id")):
        poi[published] = poi[original].map(lambda value: "" if pd.isna(value) else str(value).strip())
    poi["source_date"] = source_date
    return poi[["상호명", "cat", "상권업종중분류명", "도로명주소",
                "store_id", "building_id", "floor", "source_date", "geometry"]].rename(
        columns={"상호명": "name", "상권업종중분류명": "sub", "도로명주소": "addr"})


def build_building_info(buildings, scope, road_names, poi, *, building_date, tenant_date,
                        rooms=None, emd_names=None, room_scope=None, room_date=None,
                        name_buildings=None, name_rows=None, name_version=None):
    """기존 지도 형상·POI를 바꾸지 않는 건물 상세와 모든 층 입주업체 사본."""
    places = build_building_places(buildings, scope, road_names)
    source = buildings.to_crs(5186)
    source = source[source.intersects(scope)]
    room_details, room_stats = ({}, {}) if rooms is None else room_inventory.match(
        buildings, rooms, emd_names, district_code=room_scope["code"], source_date=room_date)
    eligible_ids = set()
    for index, place in places.iterrows():
        info = room_details.get(index, {})
        # 현재 화면에 이미 있는 등록명·CSV명은 대장 이름으로 덮어쓰지 않는다.
        registered = info.get("registered_names", [place.BULD_NM, place.POS_BUL_NM])
        if not any(room_inventory.text(name) for name in [*registered, info.get("name", "")]):
            number = _unsigned_integer(place.BUL_MAN_NO)
            if number is not None:
                eligible_ids.add(str(number))
    name_details, name_stats = ({}, {}) if name_rows is None else building_names.match(
        name_buildings, name_rows, eligible_ids=eligible_ids, source_version=name_version)
    details = []
    for (index, place), raw_floor in zip(places.iterrows(), source.GRO_FLO_CO, strict=True):
        number = _unsigned_integer(place.BUL_MAN_NO)
        floor = _unsigned_integer(raw_floor)
        room_info = room_details.get(index)
        if room_info and room_info["name"] and (pd.isna(place.place_lng) or pd.isna(place.place_lat)):
            point = gpd.GeoSeries([source.loc[index].geometry.representative_point()], crs=5186).to_crs(4326).iloc[0]
            room_info = {**room_info, "representative_point": [round(point.x, 7), round(point.y, 7)]}
        name_info = name_details.get(str(number))
        # 원본 전체의 유일 지번과 대조한 도로명이 현재 발행 건물과도 같아야 한다.
        if name_info and name_info["road_address"] != place.road_address:
            name_stats["published_address_mismatch"] = name_stats.get("published_address_mismatch", 0) + 1
            name_info = None
        if name_info:
            point = gpd.GeoSeries([source.loc[index].geometry.representative_point()], crs=5186).to_crs(4326).iloc[0]
            name_info = {**name_info, "representative_point": [round(point.x, 7), round(point.y, 7)]}
        details.append({
            "building_id": str(number) if number is not None else "",
            "road_address": place.road_address,
            "source_floors": floor if floor is not None and floor > 0 else None,
            "source_date": building_date,
            **({"room_info": room_info} if room_info is not None else {}),
            **({"name_info": name_info} if name_info is not None else {}),
        })
    scope4 = gpd.GeoSeries([scope], crs=5186).to_crs(4326).iloc[0]
    tenants = build_poi_places(poi, scope4, source_date=tenant_date)
    if rooms is not None:
        room_stats["published_buildings"] = sum("room_info" in row for row in details)
        room_stats["published_names"] = sum(bool(row.get("room_info", {}).get("name")) for row in details)
    if name_rows is not None:
        name_stats["published_names"] = sum("name_info" in row for row in details)
    return {"schema": "firelane.building-info.v1", "buildings": details,
            "tenants": json.loads(tenants.to_json(drop_id=True)),
            **({"room_inventory_summary": room_stats} if rooms is not None else {}),
            **({"building_name_summary": name_stats} if name_rows is not None else {})}


def write_building_info():
    road_source, road_entry = building_road_source()
    room_source, room_entry, room_scope = room_inventory.source()
    road_names = read_building_road_names(road_source, road_entry)
    name_buildings, name_rows, name_version = read_building_name_inputs(road_names)
    scope = gpd.read_file(P / "scope_5186.gpkg").to_crs(5186).geometry.iloc[0]
    info = build_building_info(
        gpd.read_file(P / "building_5186.gpkg"), scope,
        road_names, gpd.read_file(P / "poi_store.geojson"),
        building_date=dataset_source_date("building"), tenant_date=dataset_source_date("poi_store"),
        rooms=room_inventory.read(room_source, room_entry),
        emd_names=gpd.read_file(P / "boundary_emd.geojson"),
        room_scope=room_scope, room_date=room_entry["updated"],
        name_buildings=name_buildings, name_rows=name_rows, name_version=name_version)
    (W / "building_info.json").write_text(
        json.dumps(info, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8")
    return info


def refresh_web_build():
    """도로·CCTV·건물의 한정 발행에도 이전 지도 자료 캐시를 무효화한다."""
    digest = hashlib.sha256()
    for name in ("segments.geojson", "cctv.geojson"):
        digest.update(name.encode("ascii"))
        digest.update(webmanifest.committed_bytes(W / name))
    # 건물 레이어를 아직 만들지 않은 초기 자료도 구분한다. 생성된 뒤에는
    # 이름이나 대표점만 달라져도 같은 데이터 URL을 재사용하지 않는다.
    buildings_path = W / "buildings.geojson"
    digest.update(b"buildings.geojson")
    digest.update(webmanifest.committed_bytes(buildings_path)
                  if buildings_path.exists() else b"missing")
    info_path = W / "building_info.json"
    if info_path.exists():
        digest.update(b"building_info.json")
        digest.update(webmanifest.committed_bytes(info_path))
    apartments_path = W / "apartment_candidates.json"
    if apartments_path.exists():
        digest.update(b"apartment_candidates.json")
        digest.update(webmanifest.committed_bytes(apartments_path))
    stamp = digest.hexdigest()[:16]
    path = W / "view.json"
    view = json.loads(path.read_text(encoding="utf-8"))
    view["build"] = stamp
    path.write_text(json.dumps(view, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    return stamp


def publish_segment_schema(source_path, target_path, fields):
    """발행하는 필드만 서술하는 웹 스키마를 기록한다."""
    schema = json.loads(source_path.read_text(encoding="utf-8"))
    dropped = sorted(k for k in schema["fields"] if k not in fields)
    schema["fields"] = {k: v for k, v in schema["fields"].items() if k in fields}
    schema["fields"]["seg_no"] = ("int 도로명 안에서의 구간 순번. ★ 표기 전용이고 "
                                  "publish 가 만든다. 노딩이 바뀌면 밀린다 — "
                                  "외부 참조는 seg_uid, 화면 표기는 seg_label")
    schema["scope"] = "web — 표출용 사본. processed 전용 컬럼은 뺐다"
    schema["dropped_from_processed"] = dropped
    target_path.write_text(json.dumps(schema, ensure_ascii=False, indent=2), encoding="utf-8")
    return schema, dropped


def publish_vehicle_routes(source_path, target_path):
    """계산한 차량 비용을 기존 웹 계약으로 발행한다."""
    rows = pd.read_csv(source_path)
    result = {r.seg_uid: {"use": int(r.route_vehicle), "cost": round(float(r.cost), 1),
                          "passable": int(r.passable), "reachable": int(r.reachable)}
              for r in rows.itertuples()}
    target_path.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")),
                           encoding="utf-8")
    return len(result)


def publish_fleet_only():
    """관리카드 차량 제원·웹 지문만 갱신한다. 도로·판정·golden 은 건드리지 않는다.

    ★ 2026-10-22. 정본은 data/field 의 관리카드 CSV(사람이 옮겨 적은 등록 제원)
      이고 화면은 web/data 의 발행 사본만 읽는다. 차량 제원이 바뀌어도 발행
      판정·route_vehicle 은 그대로다 — 화면이 선택 차량 폭으로 다시 비교한다
      (DECISIONS §296 · §330).
    """
    from firelane import lineage
    from firelane.pipeline import STEPS, Step, expand

    if webmanifest.check():
        raise RuntimeError("기존 웹 계보가 불일치합니다. 원인을 확인한 뒤 발행하세요")
    step = Step("publish-fleet", "publish_web", "관리카드 차량 제원 한정 발행",
                W / fleet_cards.PUBLISHED_NAME,
                reads=(fleet_cards.CARDS,),
                writes=(W / fleet_cards.PUBLISHED_NAME, W / "_manifest.json"),
                mutates=(W / "view.json",))
    lineage.verify(P, ROOT, step, expand, [*STEPS, step])
    n = fleet_cards.publish_fleet_vehicles(fleet_cards.CARDS, W / fleet_cards.PUBLISHED_NAME)
    refresh_web_build()
    webmanifest.write()
    lineage.record(P, ROOT, step, expand)
    print(f"관리카드 차량 {n}대 제원 발행 완료")


def publish_cctv_only():
    """CCTV·캐시 버전·웹 지문만 갱신한다. 다른 지도 산출물은 재생성하지 않는다."""
    from firelane import lineage
    from firelane.pipeline import STEPS, Step, expand

    if webmanifest.check():
        raise RuntimeError("기존 웹 계보가 불일치합니다. 원인을 확인한 뒤 발행하세요")
    step = Step("publish-cctv", "publish_web", "CCTV 지점 ID 한정 발행", W / "cctv.geojson",
                reads=(P / "cctv.geojson", P / "scope_5186.gpkg", W / "segments.geojson"),
                writes=(W / "cctv.geojson", W / "_manifest.json"), mutates=(W / "view.json",))
    lineage.verify(P, ROOT, step, expand, [*STEPS, step])
    scope4 = gpd.read_file(P / "scope_5186.gpkg").to_crs(4326).geometry.iloc[0]
    sites = build_cctv_sites(gpd.read_file(P / "cctv.geojson"), scope4)
    sites.to_file(W / "cctv.geojson", **PREC)
    refresh_web_build()
    webmanifest.write()
    lineage.record(P, ROOT, step, expand)
    print(f"CCTV 설치 지점 {len(sites)}개 ID 발행 완료")


def publish_buildings_only():
    """검증된 입력에서 건물·캐시 버전·웹 지문만 발행한다."""
    from firelane import lineage
    from firelane.pipeline import STEPS, Step, expand

    if webmanifest.check():
        raise RuntimeError("기존 웹 계보가 불일치합니다. 원인을 확인한 뒤 발행하세요")
    road_source, road_entry = building_road_source()
    step = Step("publish-buildings", "publish_web", "건물 이름·주소·대표점 한정 발행",
                W / "buildings.geojson",
                reads=(P / "building_5186.gpkg", P / "scope_5186.gpkg", road_source,
                       W / "segments.geojson", W / "cctv.geojson"),
                writes=(W / "buildings.geojson", W / "_manifest.json"),
                mutates=(W / "view.json",))
    lineage.verify(P, ROOT, step, expand, [*STEPS, step])
    scope = gpd.read_file(P / "scope_5186.gpkg").to_crs(5186).geometry.iloc[0]
    buildings = build_building_places(gpd.read_file(P / "building_5186.gpkg"), scope,
                                     read_building_road_names(road_source, road_entry))
    buildings.to_file(W / "buildings.geojson", **PREC)
    refresh_web_build()
    webmanifest.write()
    lineage.record(P, ROOT, step, expand)
    print(f"건물 {len(buildings)}개 이름·주소·대표점 발행 완료")


def publish_building_info_only():
    """상세 보충파일·캐시·웹 지문만 발행한다. 기존 건물/POI 바이트는 보존한다."""
    from firelane import lineage
    from firelane.pipeline import STEPS, Step, expand

    if webmanifest.check():
        raise RuntimeError("기존 웹 계보가 불일치합니다. 원인을 확인한 뒤 발행하세요")
    road_source, _ = building_road_source()
    room_source, _, _ = room_inventory.source()
    building_source, _, name_source, _, boundary_source, _ = building_name_sources()
    step = Step("publish-building-info", "publish_web", "건물 상세·모든 층 입주업체 한정 발행",
                W / "building_info.json",
                reads=(P / "building_5186.gpkg", P / "poi_store.geojson", P / "scope_5186.gpkg",
                       P / "boundary_emd.geojson", road_source, room_source, building_source, name_source, boundary_source,
                       ROOT / "sources.yaml",
                       W / "segments.geojson", W / "cctv.geojson", W / "buildings.geojson"),
                writes=(W / "building_info.json", W / "_manifest.json"), mutates=(W / "view.json",))
    lineage.verify(P, ROOT, step, expand, [*STEPS, step])
    info = write_building_info()
    refresh_web_build()
    webmanifest.write()
    lineage.record(P, ROOT, step, expand)
    print(f"건물 상세 {len(info['buildings'])}개·입주업체 {len(info['tenants']['features'])}개 발행 완료")
    print("원룸 현황 연결 " + json.dumps(info.get("room_inventory_summary", {}), ensure_ascii=False))
    print("건축물대장 명칭 연결 " + json.dumps(info.get("building_name_summary", {}), ensure_ascii=False))


def publish_apartments_only():
    """Use the verified published road snapshot; do not reissue upstream verdicts."""
    from firelane import apartments, lineage
    from firelane.paths import RAW
    from firelane.pipeline import STEPS, Step, expand

    if webmanifest.check():
        raise RuntimeError("기존 웹 계보가 불일치합니다. 원인을 확인한 뒤 발행하세요")
    step = Step("publish-apartments", "publish_web", "아파트 후보 통로 한정 발행",
                W / "apartment_candidates.json",
                reads=(ROOT / apartments.SOURCE_REL, RAW, W / "segments.geojson",
                       W / "mask.geojson", W / "mask_soft.geojson"),
                writes=(W / "apartment_candidates.json", W / "apartment_ortho", W / "_manifest.json"),
                mutates=(W / "view.json",))
    lineage.verify(P, ROOT, step, expand, [*STEPS, step])
    metadata = (W / "view.json", W / "_manifest.json", P / lineage.LINEAGE)
    with apartments.publish_transaction(ROOT, metadata_paths=metadata):
        refresh_web_build()
        webmanifest.write()
        lineage.record(P, ROOT, step, expand)


def main():
    W.mkdir(parents=True, exist_ok=True)
    # z 는 terrain.py 산출물이다. DEM 이 없으면 안 생기므로 선택 컬럼으로 둔다.
    _seg = gpd.read_file(P/"segments.geojson")
    # seg_no — 도로명 안에서의 구간 순번. 화면 표기 전용이다.
    # seg_uid 는 사람이 읽을 정보가 없고(DM-193399-284228-9UPP), seg_id 는
    # 실행 간 유지되지 않아 외부 참조 금지다(MASTER §11). 팝업 머리글에
    # seg_id 를 쓰고 있었던 것은 그 금지를 화면이 어긴 것이다.
    # ★ 순번은 노딩 규칙이 바뀌면 밀린다. 표기용이지 키가 아니다.
    _rep = _seg.geometry.representative_point()
    _seg = _seg.assign(_ox=_rep.x, _oy=_rep.y)
    _seg["seg_no"] = (_seg.sort_values(["road_name", "_oy", "_ox"])
                          .groupby("road_name").cumcount() + 1)

    _cols = ["seg_uid","seg_id","seg_no","width_min_m","width_max_m","verdict","width_verified",
             "midpoint_fallback","inherited","route_usage","length_m",
             "run_length_m","nfa_designated","cctv_dist_m","cv_feasible","width_src","width_disagree_m","width_cov","n_sample","n_try","road_name","seg_label","road_side","road_bt_m","in_emd","light_count",
             "unknown_reason"]
    _cols += [c for c in ("z",) if c in _seg.columns]
    _seg[_cols + ["geometry"]].to_file(W/"segments.geojson", **PREC)

    emd = gpd.read_file(P/"boundary_emd.geojson")
    emd = emd[emd.EMD_CD == EMD_CD]
    emd.to_file(W/"boundary.geojson", **PREC)

    # ★ 2026-09-04. 계산을 `segments._write_scope()` 로 옮겼다.
    #   `ortho` 가 이 결과를 읽는데 STEPS 순서가 … → ortho → publish 라
    #   뒤 단계 산출을 앞 단계가 읽고 있었다.
    #
    #   ★ web/data/scope.geojson 은 **더 이상 내지 않는다.** 처음부터
    #     화면이 읽지 않았다 — web/js 참조가 어느 커밋에도 없고, 최초
    #     커밋 185876d 의 view.json 이 이미 bounds·maxBounds·emdBounds 를
    #     들고 있다. 화면 범위는 view.json 이, 마스킹은 mask·mask_soft 가
    #     맡는다. 이것은 ortho 전용 중간 산출물이었고, 그것을 web/data 에
    #     둔 것이 후진 의존의 원인이었다.
    scope = gpd.read_file(P/"scope_5186.gpkg").to_crs(5186).geometry.iloc[0]
    (W/"scope.geojson").unlink(missing_ok=True)

    # 3단 마스크
    #   tier1 동명동      = 원본 밝기
    #   tier2 접근 회랑   = 살짝 어둡게 (경로는 보이되 주역이 아니다)
    #   tier3 그 밖       = 덮는다
    from shapely.geometry import box
    world = box(-180, -85, 180, 85)
    emd4 = emd.to_crs(4326).geometry.iloc[0]
    scope4 = gpd.GeoSeries([scope], crs=5186).to_crs(4326).iloc[0]
    gpd.GeoDataFrame(geometry=[world.difference(scope4)], crs=4326).to_file(W/"mask.geojson", **PREC)
    gpd.GeoDataFrame(geometry=[scope4.difference(emd4)], crs=4326).to_file(W/"mask_soft.geojson", **PREC)

    # ── 캐시 무효화 스탬프 ──────────────────────────────────────
    # ★ 2026-08-22. 툴팁을 고치고 몇 번을 새로고침해도 옛 화면이 떴다.
    #   개발 중에는 성가신 정도지만 배포에서는 다르다 — 관제사가 옛
    #   segments.geojson 을 보면 **판정 색이 틀린 지도**를 본다.
    #   이 프로젝트가 막으려는 바로 그 종류의 사고다.
    #
    # ★ 타임스탬프를 쓰지 않는다. 같은 입력에 같은 산출물이 나와야 하는
    #   저장소다(golden 지문). 매 실행 값이 달라지면 index.html 이 계속
    #   더러워지고 "재실행했더니 diff 가 떴다" 가 일상이 된다.
    #   내용 해시를 쓴다. 마지막 refresh_web_build()에서 CCTV 지문도 반영하므로
    #   지점 ID만 변경되어도 이전 CCTV 캐시가 남지 않는다.
    _BUILD = hashlib.sha256(
        (W/"segments.geojson").read_bytes()).hexdigest()[:8]

    # 뷰 설정: bbox 를 코드에 하드코딩하지 않고 데이터에서 뽑아 내보낸다.
    # terrain/ortho 가 기록한 타일 범위는 보존한다.
    _vj = W/"view.json"
    _prev = json.loads(_vj.read_text(encoding="utf-8")) if _vj.exists() else {}
    minx, miny, maxx, maxy = gpd.GeoSeries([scope4], crs=4326).total_bounds
    m = 0.002
    (W/"view.json").write_text(json.dumps({
        "center": [round((minx+maxx)/2, 6), round((miny+maxy)/2, 6)],
        "bounds": [[round(minx, 4), round(miny, 4)], [round(maxx, 4), round(maxy, 4)]],
        "maxBounds": [[round(minx-m, 4), round(miny-m, 4)], [round(maxx+m, 4), round(maxy+m, 4)]],
        "minZoom": 13.6, "maxZoom": 20,
        # terrain / ortho 타일의 실제 범위. 지도 소스의 bounds 로 쓴다.
        # 없으면 브라우저가 범위 밖 타일을 요청해 404 가 뜬다.
        # terrain.py / ortho.py 가 채운다. 여기서 새로 쓰면서 지우면 안 된다.
        # ★ 캐시 무효화 스탬프. data.js 가 이 값을 읽어 데이터 URL 에 붙인다.
        #   segments.geojson 은 매 실행 바뀌므로 옛 것을 보면 판정이 틀린다.
        "build": _BUILD,
        "terrainBounds": _prev.get("terrainBounds"),
        "orthoBounds":   _prev.get("orthoBounds"),
        "emdBounds": [[round(*emd.to_crs(4326).total_bounds[:1], 4), round(emd.to_crs(4326).total_bounds[1], 4)],
                      [round(emd.to_crs(4326).total_bounds[2], 4), round(emd.to_crs(4326).total_bounds[3], 4)]],
    }, ensure_ascii=False, indent=2), encoding="utf-8")

    # 건물은 스코프 전체를 덮는다. 동명동만 자르면 안전센터 주변이
    # 길만 남아 3D 가 안 선다. (2,518동 → 5,713동)
    road_source, road_entry = building_road_source()
    build_building_places(gpd.read_file(P / "building_5186.gpkg"), scope,
                          read_building_road_names(road_source, road_entry)).to_file(
        W / "buildings.geojson", **PREC)

    # ── 마커 3종 ────────────────────────────────────────────────
    # 전부 스코프로 자른다. 자르지 않으면 마스크가 덮은 어두운 영역 위에
    # 점이 떠서 "저게 뭐냐"는 오해를 부른다. (소화전 18개 중 스코프 밖이 7개였다)

    # 소화전. ★ 2026-08-31 실측 — processed 524 · 스코프 안 153 · 동명동 41.
    # 종전 주석의 "공개 31개 · 동명동 1개" 는 소스 교체 전 값이고 9개월 낡았다.
    # 희소성 논거를 그 숫자로 쓰면 안 된다(MASTER §3-12 도 같이 고쳤다).
    hyd = gpd.read_file(P/"hydrant_point.geojson")
    # ★ 컬럼을 하드코딩하지 않는다. 2026-08-15 소스 교체 때 여기가
    #   KeyError 로 파이프라인 전체를 세웠다. 있는 것만 싣는다.
    #   결손은 폐기가 아니다 — 0건이어도 빈 레이어로 발행하고 지도는 뜬다.
    #   다만 조용히 넘어가지도 않는다. 없으면 이름을 찍는다.
    # ★ 2026-08-31. 종전 `want` 는 **한글 컬럼명**이었고 실물은 영문
    #   카멜케이스다. 9종 전부 못 찾아 `속성 0종` 으로 발행됐고 지도
    #   팝업이 비어 있었다. "있는 것만 싣는다" 가 **아무것도 안 싣는
    #   것**을 조용히 통과시킨 것이다 — 경고는 매 실행 찍혔지만
    #   0종을 실패로 보는 곳이 없었다.
    #
    #   표시명 ← 원본명 으로 못박는다. MASTER §11-5 가 표시명을 적는다.
    want = {"시설번호": "fcltyNo", "시설유형코드": "fcltySeCode",
            "소재지도로명주소": "rdnmadr", "소재지지번주소": "lnmadr",
            "상세위치": "descLc", "설치연도": "installationYear",
            "보호틀유무": "prtcYn", "관할기관명": "institutionNm",
            "안전센터명": "safeCnterNm"}
    have = {k: v for k, v in want.items() if v in hyd.columns}
    miss = [k for k, v in want.items() if v not in hyd.columns]
    if miss:
        print(f"  ! 소화전 속성 없음 {miss} — 있는 것만 싣는다")
    # ★ 0종은 결손이 아니라 매핑이 통째로 틀어진 것이다. 조용히 넘기지 않는다.
    if not have and len(hyd):
        raise KeyError(
            f"소화전 속성 매핑이 전부 빗나갔다. 실물 컬럼: {list(hyd.columns)[:12]}\n"
            "  publish_web.want 를 실물에 맞춰라. 0종 발행은 팝업을 비운다.")
    hyd = hyd.rename(columns={v: k for k, v in have.items()})
    have = list(have)
    hcols = have + (["z"] if "z" in hyd.columns else [])
    hyd = hyd[hyd.within(scope4)][hcols + ["geometry"]] if len(hyd) else hyd
    print(f"  소화전 {len(hyd)}개 · 속성 {len(have)}종")
    if len(hyd):
        hyd.to_file(W/"hydrants.geojson", **PREC)
    else:
        # 빈 GeoDataFrame 은 드라이버가 거부한다. 빈 FeatureCollection 을 직접 쓴다.
        (W/"hydrants.geojson").write_text(
            '{"type":"FeatureCollection","features":[]}', encoding="utf-8")
        print("    ★ 스코프 안 소화전 0개. 빈 레이어로 발행했다.")

    # 소방서 / 119안전센터.
    # 출동은 안전센터에서 나간다. 동부소방서는 대인안전센터와 주소가 같아(제봉로 210)
    # 좌표가 겹치므로 유형을 나눠 따로 그린다.
    sta = gpd.read_file(P/"fire_station.geojson")
    sta = sta[sta.within(scope4)].copy()
    sta["kind"] = sta["유형"].astype(str).map(
        lambda v: "center" if "안전센터" in v else "station")
    scols = ["소방서 및 안전센터명", "주소", "전화번호", "kind"] + (["z"] if "z" in sta.columns else [])
    sta[scols + ["geometry"]].to_file(W/"stations.geojson", **PREC)

    build_cctv_sites(gpd.read_file(P / "cctv.geojson"), scope4).to_file(W / "cctv.geojson", **PREC)

    # ── 가로등 ──────────────────────────────────────────────
    # 좌표가 지번 대표점이라 실제 폴 위치가 아니다. pos_accuracy_m(50)을
    # 그대로 실어 보내 UI 가 반경 50m 원을 그리게 한다.
    # ★ distinct 금지. streetlight.py 가 group-by + count 로 등 수를 보존했다.
    lp = P / "streetlight_point.geojson"
    if lp.exists():
        lt = gpd.read_file(lp)
        lt = lt[lt.within(scope4)].copy()
        _lc = [c for c in ("n_lights","mgmt_no_sample","addr","pos_accuracy_m","verified")
               if c in lt.columns]
        lt[_lc + ["geometry"]].to_file(W / "streetlights.geojson", **PREC)
        print(f"  가로등 {len(lt)}지점 · {int(lt.n_lights.sum())}등 (스코프 내)")

    # ── 가로등 폴 (수치지형도 C0220000) ─────────────────────
    # 측량 성과라 실제 폴 위치다. 지번 대표점(gjcity)과 중앙 74.1m 어긋난다.
    # ±50m 원 안에 든 것이 30% 뿐이었다 — 원 표기가 진실을 담지 못했다.
    # 위치는 이쪽이 정본이고, 등 수·관리번호는 gjcity 가 정본이다.
    lpp = P / "ngii1k_light_5186.gpkg"
    if lpp.exists():
        lg = gpd.read_file(lpp, layer="ngii1k_light").to_crs(4326)
        lg = lg[lg.within(scope4)].copy()
        lg = lg.rename(columns={"구분": "pole_kind"})
        # ★ 2026-08-23 배선 완료. `web/js/layers/poles.js` 가 읽는다.
        #   그 전까지는 발행만 되고 아무도 안 읽었다 — 브라우저가 요청조차
        #   하지 않는 163KB 였다.
        #
        #   ★ 46지점(streetlights)과 다른 데이터다. 지우지 마라.
        #       streetlights   46지점 · 573등   지번 대표점(±50m). 등 수가 정본
        #       lightpoles  1,143점          실제 폴 위치. 등 수 없음
        #     위치를 보려면 이쪽, 등 수를 보려면 저쪽이다.
        #
        #   `test_web_data_has_no_unintended_orphan` 의 화이트리스트가 이제
        #   비어 있다. 발행하고 안 읽는 레이어가 생기면 그 검사가 잡는다.
        lg[["pole_kind", "geometry"]].to_file(W / "lightpoles.geojson", **PREC)
        print(f"  가로등 폴 {len(lg)}점 (스코프 내) "
              + " · ".join(f"{k} {v}" for k, v in lg.pole_kind.value_counts().items()))
    else:
        print("  ! ngii1k_light_5186.gpkg 없음 — ngii1k.py 먼저")


    # ── 상가 POI ────────────────────────────────────────────
    # 소상공인시장진흥공단 상가(상권)정보. 이미 파이프라인에 있는데 지도에 안 올렸었다.
    # 네이버 지도처럼 상호가 보이면 어느 골목인지 즉시 감이 온다.
    # 업종 대분류로 묶어 색을 나눈다. 층정보가 있으면 1층만 남긴다(간판이 보이는 것).
    poi = gpd.read_file(P/"poi_store.geojson")
    poi = poi[poi.within(scope4)].copy()
    poi["cat"] = poi["상권업종대분류명"].fillna("기타")
    poi["층"] = pd.to_numeric(poi["층정보"], errors="coerce")
    poi = poi[(poi["층"].isna()) | (poi["층"] <= 1)]          # 지상 1층 = 골목에서 보이는 것
    poi[["상호명", "cat", "상권업종중분류명", "도로명주소", "geometry"]].rename(
        columns={"상호명": "name", "상권업종중분류명": "sub", "도로명주소": "addr"}
    ).to_file(W/"poi.geojson", **PREC)
    print(f"  상가 POI {len(poi)}개 (지상 1층 · {poi.cat.nunique()}개 업종)")
    # 상세·검색은 별도 사본으로 모든 층을 제공한다. 기존 GIS/3D의 POI 형식은 보존한다.
    write_building_info()

    # ── 시설 마커 ──────────────────────────────────────────────
    # 형상·색·크기는 표현이다. web/config.js 의 markers[] 가 정본이고
    # app.js 가 런타임에 폴리곤으로 만든다. 위치는 위에서 이미 발행했다
    # (cctv.geojson / hydrants.geojson / stations.geojson).
    # 여기서 형상을 굽지 않는다. 구우면 UI 가 값을 못 바꾼다.
    (W/"markers.geojson").unlink(missing_ok=True)

    # ── 스키마는 그대로 복사하지 않는다 ────────────────────────
    # ★ 2026-08-23. 종전에는 shutil.copy 였다. processed 스키마는 processed
    #   산출물(31필드)을 서술하는데 web 은 27필드다. 그래서 web 스키마가
    #   `merged_n` · `cov_*` · `merge_why` 5개를 **웹 필드처럼** 서술하고,
    #   정작 web 에만 있는 `seg_no` 는 빠져 있었다.
    #   UI 담당이 이 표를 보고 `merged_n` 으로 분기하면 undefined 가 나온다 —
    #   2026-08-18 에 MASTER §11 필드표로 똑같이 겪은 일이다.
    #
    # `test_schema_matches_data` 는 `>=`(부분집합)만 봐서 못 잡았다.
    # MASTER §18-5 R7 은 "컬럼 집합 == 스키마 키 집합" 검사를 넣겠다고
    # 적어놓고 안 넣었다. `pipeline.verify()` 가 이제 그것을 본다.
    _pub = set(_cols) | {"seg_no"} | ({"z"} if "z" in _seg.columns else set())
    _sch, _dropped = publish_segment_schema(
        P / "segments.schema.json", W / "segments.schema.json", _pub)

    # ── 차량 제원 대장 → 화면 ──────────────────────────────────
    # ★ 2026-09-01. 화면이 최소회전반경 7.30m 을 확정값처럼 띄우는데
    #   대장의 `turn_radius_verified` 는 false 이고 `can_turn()` 은 그
    #   플래그를 보고 **아무것도 막지 않는다**(DECISIONS 81). 판정은
    #   "못 믿는 값" 으로 아는데 화면만 몰랐다(DECISIONS 86-5).
    # ★ 값을 config.js 에 손으로 옮겨 적지 않는다. 대장이 정본인데 사본을
    #   만들면 갈린다 — 실제로 갈려 있었다(DECISIONS 87 ③).
    #   `web/config.js` 의 CONFIG.fleet 이 제원 숫자를 안 적는 것과 같은 규칙.
    from firelane import ledger as _ld
    _spec = (_ld.load() if hasattr(_ld, "load") else
             __import__("yaml").safe_load(
                 (ROOT/"sources.yaml").read_text(encoding="utf-8"))
             ).get("vehicle_spec", {})
    # ★ 미검증 값은 아예 안 보낸다. 게이트는 아래 `_keep` 화이트리스트다 —
    #   대장의 `absent` 를 코드가 읽지는 않는다. 종전 주석이 그렇게 적어
    #   없는 의존을 주장하고 있었다(2026-09-02 정정). 대장이 `absent` 로 든
    #   축거·회전반경을 그대로 실으면 대장과 발행물이 어긋난다 —
    #   `doc_fsck ③` 이 그것을 잡았다(2026-09-01). 화면은 그 숫자를 쓰지
    #   않고 **플래그만** 쓰므로 보낼 이유도 없다. 안 보내면 실수로 쓸
    #   위험까지 같이 사라진다.
    _keep = ("kind", "width_m", "length_m", "height_m", "clearance_m",
             "gradeability_pct",
             "verified", "wheelbase_verified", "turn_radius_verified")
    (W/"vehicle_spec.json").write_text(json.dumps(
        {k: _spec[k] for k in _keep if k in _spec}
        | {"_note": ("성격 선언이다. *_verified 가 false 면 그 값으로 "
                     "화면이 말하지 않는다 — DECISIONS 81 · 86-5")},
        ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"  차량 제원 대장 발행 · 회전반경 검증 "
          f"{'O' if _spec.get('turn_radius_verified') else 'X'}")
    # ★ 2026-10-22. 관리카드 차량별 등록 제원. 대표 제원(profiles.json)과
    #   별개의 정본이며 화면이 센터×차종 묶음의 최대 전폭을 계산한다(DECISIONS §330).
    _n_cards = fleet_cards.publish_fleet_vehicles(fleet_cards.CARDS, W / fleet_cards.PUBLISHED_NAME)
    print(f"  관리카드 차량 제원 {_n_cards}대 → {fleet_cards.PUBLISHED_NAME}")
    _missing = sorted(_pub - set(_sch["fields"]))
    print(f"  스키마 {len(_sch['fields'])}필드 · processed 전용 {len(_dropped)} 제외"
          + (f"  ★ 서술 없는 필드 {_missing}" if _missing else ""))

    # ── index.html 에 스탬프 주입 ───────────────────────────────
    # ★ ES 모듈 그래프는 진입점에 쿼리를 붙여도 그 안의 import 까지
    #   전파되지 않는다. 그래서 데이터 URL 은 js/data.js 가 view.json 의
    #   build 를 읽어 따로 붙이고, JS/CSS 파일 자체는 여기서 붙인다.
    # ★ 내용 해시라 데이터가 그대로면 이 파일도 안 바뀐다. 재실행 diff 없음.
    # ── web/data 계보 ──────────────────────────────────────────
    # ★ 2026-08-22. 종전에는 tools/web_manifest.py 를 사람이 따로 기억해서
    #   돌려야 했고, 아무도 안 돌렸다. CI 가 main 에서만 도는 바람에 2주
    #   동안 몰랐고 gis 로 켜자마자 바로 잡혔다.
    #   생산자가 자기 산출물의 계보를 쓴다 — ingest 가 processed/
    #   _manifest.json 을 쓰는 것과 같다. 순서를 기억할 필요가 없어진다.
    # ★ index.html 스탬프보다 **뒤**여야 한다. 스탬프가 web/ 을 바꾸므로
    #   먼저 뜨면 지문이 즉시 낡는다.
    # ★ 2026-08-24. index.html 을 더 이상 고치지 않는다.
    #
    #   이 파일은 CODEOWNERS 상 @marscoolcat @AIMasterFox 공동 소유다.
    #   그런데 여기서 스탬프를 주입하면 **판정이 바뀔 때마다** 그 파일이
    #   바뀌고, GIS 가 파이프라인만 돌려도 UI 리뷰가 걸린다.
    #   스탬프가 내용 해시라 잡음이 아니라 **의미 있는 작업을 한 그
    #   순간에만** 걸린다. 더 나쁘다.
    #
    #   index.html 주석이 이미 정답을 적어놨다 —
    #     "저장소에 커밋된 상태에서는 문자 그대로 BUILD 이고,
    #      그래도 동작한다(쿼리는 파일 조회에 영향 없음)"
    #   저장소는 BUILD 로 두고 **배포 시점에** 찍는다(.github/workflows/
    #   pages.yml). 값은 view.json 의 build 를 그대로 쓴다 — 여기서 이미
    #   썼고 data.js 가 읽는 그 값이다.
    #
    #   ★ 경계는 경로로 갈린다. 생성물은 web/data/ 안에서 끝나야 하고
    #     사람 파일을 코드가 고치면 안 된다.
    #     tests/test_web_ownership.py 가 이 구조를 지킨다.
    # ★ 2026-09-01. 판정 반영 경로를 앱이 읽을 수 있게 낸다(MASTER §20-5).
    #   `route_usage` 는 거리만 본 1차이고 이것이 폭·내륜차·판정을 반영한
    #   2차다. 조인 키는 `seg_uid` — `seg_id` 는 실행 간 유지되지 않는다.
    _rv = P / "route_vehicle.csv"
    if _rv.exists():
        _n_route = publish_vehicle_routes(_rv, W / "route_vehicle.json")
        print(f"  route_vehicle.json {_n_route:,}구간")
    else:
        print("  ! route_vehicle.csv 없음 — 2차 경로를 안 낸다")

    from firelane.apartments import publish as publish_apartment_candidates
    publish_apartment_candidates(ROOT)
    _BUILD = refresh_web_build()
    print(f"  스탬프 {_BUILD} → view.json (index.html 은 배포 시 주입)")

    _wm = webmanifest.write()
    print(f"  web/data 계보 → {_wm['total_mb']}MB · 타일 {_wm['tiles_digest']}")
    for f in sorted(W.iterdir()):
        print(f"  {f.name:26} {f.stat().st_size/1024:7.0f} KB")

if __name__ == "__main__":
    from firelane.guards import warn_direct_call

    parser = argparse.ArgumentParser(description=__doc__)
    only = parser.add_mutually_exclusive_group()
    only.add_argument("--cctv-only", action="store_true", help="CCTV 지점·캐시 버전·웹 지문만 발행")
    only.add_argument("--buildings-only", action="store_true", help="건물 이름·주소·대표점·캐시 버전·웹 지문만 발행")
    only.add_argument("--building-info-only", action="store_true", help="건물 상세·모든 층 입주업체·캐시·웹 지문만 발행")
    only.add_argument("--apartments-only", action="store_true", help="아파트 후보 통로·동별 접근점만 발행")
    only.add_argument("--fleet-only", action="store_true", help="관리카드 차량 제원·캐시 버전·웹 지문만 발행")
    args = parser.parse_args()
    if args.cctv_only:
        publish_cctv_only()
    elif args.fleet_only:
        publish_fleet_only()
    elif args.buildings_only:
        publish_buildings_only()
    elif args.building_info_only:
        publish_building_info_only()
    elif args.apartments_only:
        publish_apartments_only()
    else:
        warn_direct_call(__name__)
        main()
