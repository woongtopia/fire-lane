"""건축물대장 등록명을 주소가 유일하게 일치하는 무명 건물에 보충한다.

원본 전체의 지번 중복을 먼저 확인한다. 지도 범위 밖 동이나 부속건물을
제외한 뒤 유일하다고 판단하지 않으며 도로명주소도 별도로 대조한다.
"""
from __future__ import annotations

import json
import re
from collections import Counter, defaultdict
from datetime import date

import pandas as pd

from firelane.room_inventory import display_name, integer, text

DATASET = "building_ledger_dm_reference"
SOURCE = "건축물대장 표제부"
SOURCE_URL = "https://www.data.go.kr/data/15044720/fileData.do"
FIELDS = {
    "SGG_CD": "시군구코드", "STDG_CD": "법정동코드", "PLOT_SE_CD": "대지구분코드",
    "MNO": "번", "SNO": "지", "BDRG_SN": "관리건축물대장PK", "BLDG_NM": "건물명",
    "PLOT_PSTN": "대지위치", "ROAD_NM_PLOT_PSTN": "도로명대지위치",
    "MANX_SE_CD": "주부속구분코드", "MANX_SE_CD_NM": "주부속구분코드명",
    "LDGR_SE_CD": "대장구분코드", "LDGR_SE_CD_NM": "대장구분코드명",
    "LDGR_KIND_CD": "대장종류코드", "LDGR_KIND_CD_NM": "대장종류코드명",
}
BUILDING_COLUMNS = {
    "BUL_MAN_NO", "SIG_CD", "EMD_CD", "LI_CD", "MNTN_YN", "LNBR_MNNM",
    "LNBR_SLNO", "road_address", "EMD_KOR_NM",
}
REGION = r"(?:전남광주통합특별시|광주광역시|광주)\s+동구\s+"
ROAD = re.compile(r"(?P<road>[가-힣A-Za-z0-9·.]+(?:대로|로|길))\s*(?P<main>[1-9]\d*)"
                  r"(?:\s*-\s*(?P<sub>[1-9]\d*))?")
LOT = re.compile(r"(?P<dong>[가-힣0-9]+(?:동|가|리))\s+(?P<mountain>산\s*)?"
                 r"(?P<main>\d+)(?:\s*-\s*(?P<sub>\d+))?(?:번지)?")


def source():
    from firelane import ledger
    from firelane.ingest import paths_for

    entry = ledger.load()["datasets"][DATASET]
    paths = paths_for(DATASET, entry)
    if len(paths) != 1:
        raise ValueError(f"건축물대장 명칭 원천은 1개여야 합니다: {len(paths)}개")
    return paths[0], entry


def read(path, entry):
    """Description/Data 구조와 식별자를 확인하고 원문 값을 그대로 읽는다."""
    raw = json.loads(path.read_text(encoding=entry["encoding"]))
    if not isinstance(raw, dict) or not isinstance(raw.get("Description"), dict):
        raise ValueError("건축물대장 JSON의 Description 구조가 잘못되었습니다")
    if any(raw["Description"].get(key) != label for key, label in FIELDS.items()):
        raise ValueError("건축물대장 필드 설명이 다릅니다")
    rows = raw.get("Data")
    if not isinstance(rows, list) or not rows:
        raise ValueError("건축물대장 Data는 비어 있지 않은 행 목록이어야 합니다")
    expected = entry.get("contract", {}).get("rows")
    if expected is not None and len(rows) != expected:
        raise ValueError(f"건축물대장 행수 불일치: {len(rows)} != {expected}")
    for row in rows:
        if not isinstance(row, dict) or set(FIELDS) - row.keys():
            raise ValueError("건축물대장 행의 필수 필드가 없습니다")
        if any(value is not None and not isinstance(value, str)
               for key, value in row.items() if key in FIELDS):
            raise ValueError("건축물대장 필드 값은 원문 문자열 또는 null이어야 합니다")
    identifiers = [row["BDRG_SN"] for row in rows]
    if any(not isinstance(value, str) or not re.fullmatch(r"[0-9]+", value)
           for value in identifiers) or len(set(identifiers)) != len(identifiers):
        raise ValueError("건축물대장 PK가 비었거나 중복·잘못된 값입니다")
    return pd.DataFrame(rows)


def road_key(value):
    """지역 접두어·동 괄호·공백만 정리한다. 호실·산·본번과 부번은 합치지 않는다."""
    value = re.sub(rf"^{REGION}", "", text(value))
    value = re.sub(r"\s*\([가-힣0-9]+(?:동|가|리)\)$", "", value)
    match = ROAD.fullmatch(value)
    if not match:
        return None
    return match["road"], int(match["main"]), int(match["sub"] or 0)


def _building_key(row):
    values = [integer(row.get(column)) for column in
              ("SIG_CD", "EMD_CD", "LI_CD", "MNTN_YN", "LNBR_MNNM", "LNBR_SLNO")]
    sig, emd, li, mountain, main, sub = values
    if (None in values or not 10000 <= sig <= 99999 or not 0 <= emd <= 999
            or li != 0 or mountain not in (0, 1) or main == 0):
        return None
    return tuple(values)


def _ledger_key(row):
    sig, code = integer(row.get("SGG_CD")), integer(row.get("STDG_CD"))
    mountain = integer(row.get("PLOT_SE_CD"))
    main, sub = integer(row.get("MNO")), integer(row.get("SNO"))
    # 이번 원천의 대지구분은 전부 0(일반지번)이다. 다른 코드의 의미를 추정하지 않는다.
    if (None in (sig, code, mountain, main, sub) or not 10000 <= sig <= 99999
            or not 0 <= code <= 99999 or code % 100 != 0 or mountain != 0 or main == 0):
        return None
    return sig, code // 100, code % 100, mountain, main, sub


def _lot_label(row, key, dong_name):
    value = re.sub(rf"^{REGION}", "", text(row.get("PLOT_PSTN")))
    parsed = LOT.fullmatch(value)
    if (not parsed or parsed["dong"] != text(dong_name)
            or bool(parsed["mountain"]) != bool(key[3])
            or int(parsed["main"]) != key[4] or int(parsed["sub"] or 0) != key[5]):
        return None
    number = str(key[4]) + (f"-{key[5]}" if key[5] else "")
    return f"{parsed['dong']} {number}"


def match(buildings, rows, *, eligible_ids: set[str], source_version: str):
    """지도에서 이름 없는 대상 중 지번·도로명·주건축물 기록이 유일한 명칭만 반환한다."""
    if BUILDING_COLUMNS - set(buildings.columns) or set(FIELDS) - set(rows.columns):
        raise ValueError("건축물대장 명칭 연결의 필수 필드가 없습니다")
    if date.fromisoformat(source_version).isoformat() != source_version:
        raise ValueError("건축물대장 파일판 날짜 형식이 잘못되었습니다")
    identifiers = rows.BDRG_SN.tolist()
    if (any(not isinstance(value, str) or not re.fullmatch(r"[0-9]+", value)
            for value in identifiers) or len(set(identifiers)) != len(identifiers)):
        raise ValueError("건축물대장 PK가 비었거나 중복·잘못된 값입니다")
    stats = Counter(ledger_rows=len(rows))
    by_lot, ledger_lots = defaultdict(list), defaultdict(list)
    id_counts = Counter()
    for row in buildings.to_dict(orient="records"):
        number = integer(row["BUL_MAN_NO"])
        bid = str(number) if number is not None and number > 0 else ""
        id_counts[bid] += 1
        key = _building_key(row)
        if key is not None:
            by_lot[key].append((bid, row))
    for row in rows.to_dict(orient="records"):
        key = _ledger_key(row)
        if key is None:
            stats["invalid_or_unsupported_parcel"] += 1
        else:
            ledger_lots[key].append(row)
    result = {}
    for key, records in ledger_lots.items():
        if len(records) != 1:
            stats["multiple_ledger_records"] += 1
            continue
        row = records[0]
        name, reason = display_name(row["BLDG_NM"])
        stats[f"name_{reason}"] += 1
        if not name:
            continue
        if (text(row["MANX_SE_CD"]) != "0"
                or text(row["MANX_SE_CD_NM"]) != "주건축물"):
            stats["not_primary_building"] += 1
            continue
        kind = tuple(text(row[field]) for field in
                     ("LDGR_SE_CD", "LDGR_SE_CD_NM", "LDGR_KIND_CD", "LDGR_KIND_CD_NM"))
        if kind not in {("1", "일반", "2", "일반건축물"), ("2", "집합", "3", "표제부")}:
            stats["unsupported_ledger_kind"] += 1
            continue
        candidates = by_lot.get(key, [])
        if len(candidates) != 1:
            stats["unmatched_parcel" if not candidates else "multiple_buildings_at_parcel"] += 1
            continue
        bid, building = candidates[0]
        if not bid or id_counts[bid] != 1:
            stats["invalid_or_duplicate_building_id"] += 1
            continue
        if bid not in eligible_ids:
            stats["not_eligible"] += 1
            continue
        address = road_key(row["ROAD_NM_PLOT_PSTN"])
        if address is None or address != road_key(building["road_address"]):
            stats["road_address_mismatch"] += 1
            continue
        lot_address = _lot_label(row, key, building["EMD_KOR_NM"])
        if lot_address is None:
            stats["parcel_text_mismatch"] += 1
            continue
        result[bid] = {
            "name": name, "lot_address": lot_address,
            "road_address": text(building["road_address"]), "source": SOURCE,
            "source_url": SOURCE_URL, "source_date": None,
            "source_version": f"{source_version} (파일명 · 실제 갱신일 미확인)",
            "record_id": row["BDRG_SN"],
        }
        stats["matched_names"] += 1
    return result, dict(stats)
