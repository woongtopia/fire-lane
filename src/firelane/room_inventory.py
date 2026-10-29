"""원룸·오피스텔 현황을 정확한 지번 하나·건물 하나에만 연결한다.

명칭 정제는 이 모듈 한 곳에서 수행한다. 원자료는 수정하지 않고 공사명·
개인명 성격의 명칭을 웹에 복제하지 않는다. 세대수는 0과 결측을 구분한다.
"""
from __future__ import annotations

import re
from collections import Counter, defaultdict
from datetime import date

import pandas as pd

DATASET = "room_inventory"
COLUMNS = ("원룸및오피스텔명", "소재지지번주소", "세대수", "건축연도", "용도", "데이터기준일자")


def text(value):
    return "" if pd.isna(value) else re.sub(r"\s+", " ", str(value)).strip()


def integer(value):
    value = text(value)
    return int(value.split(".")[0]) if re.fullmatch(r"\d+(?:\.0+)?", value) else None


def display_name(value):
    """간판명으로 볼 수 없는 명백한 표현은 사유와 함께 제외한다."""
    name = text(value)
    compact = re.sub(r"\s+", "", name)
    if not name:
        return "", "empty"
    if not re.search(r"[가-힣A-Za-z0-9]", compact):
        return "", "placeholder_label"
    if name.count("(") != name.count(")"):
        return "", "incomplete_label"
    if re.fullmatch(r"(?:제?\d+호|(?:제?\d+|[가나다라마바사아자차카타파하a-z])동)"
                    r"(?:\(.*\))?", compact, re.I):
        return "", "unit_label"
    if re.search(r"공사|신축|증축|개축|재축|대수선", compact):
        return "", "construction_label"
    if re.search(r"단독주택|다가구주택|다중주택|근린생활시설|판매시설|소매점|창고시설", compact):
        return "", "building_use_label"
    if re.search(r"근생(?:시설)?$", compact):
        return "", "building_use_label"
    if compact in {"주택", "원룸", "오피스텔", "건물"}:
        return "", "building_use_label"
    if re.search(r"(?:동|가|리)\s*\d", name):
        return "", "address_label"
    if re.search(r"氏|씨(?:주택|건물)|(?:OO|00)(?:건물|주택)|건축물|외\d", compact):
        return "", "personal_or_placeholder_label"
    # 이 항목은 짧다는 이유로 제외하지 않는다. 원본의 단독 인명형 표현은
    # 실제 건물명인지 확인하지 못했으므로 이번 판에서만 검토 대상으로 남긴다.
    if name == "이돈":
        return "", "name_needs_verification"
    return name, "accepted"


def source():
    from firelane import ledger
    from firelane.ingest import paths_for

    catalog = ledger.load()
    entry = catalog["datasets"][DATASET]
    paths = paths_for(DATASET, entry)
    if len(paths) != 1:
        raise ValueError(f"원룸 현황 원천은 1개여야 합니다: {len(paths)}개")
    return paths[0], entry, catalog["scopes"][entry["scope"]]


def read(source_path, entry):
    from firelane.ingest import read_csv_any

    rows = read_csv_any(source_path, entry["encoding"], dtype=str, keep_default_na=False)
    if set(COLUMNS) - set(rows.columns):
        raise ValueError("원룸 현황 CSV의 필수 열이 없습니다")
    expected = entry.get("contract", {}).get("rows")
    if expected is not None and len(rows) != expected:
        raise ValueError(f"원룸 현황 CSV 행수 불일치: {len(rows)} != {expected}")
    return rows


def match(buildings, rooms, emd_names, *, district_code, source_date):
    """(건물 원본 행 인덱스→보충값, 사유별 건수). 공간 근접 매칭은 안 한다."""
    required = {"SIG_CD", "EMD_CD", "LI_CD", "LNBR_MNNM", "LNBR_SLNO", "MNTN_YN"}
    if required - set(buildings.columns):
        raise ValueError("건물 지번 필드가 없어 원룸 현황을 연결할 수 없습니다")
    if {"EMD_CD", "EMD_KOR_NM"} - set(emd_names.columns):
        raise ValueError("법정동 이름 필드가 없습니다")
    if set(COLUMNS) - set(rooms.columns):
        raise ValueError("원룸 현황 CSV의 필수 열이 없습니다")
    source_date = str(source_date)
    if date.fromisoformat(source_date).isoformat() != source_date:
        raise ValueError("원룸 현황 기준일 형식이 잘못되었습니다")
    district_code = str(district_code)
    dong_codes = defaultdict(set)
    for row in emd_names.itertuples(index=False):
        code = text(row.EMD_CD)
        if len(code) == 8 and code.startswith(district_code):
            dong_codes[text(row.EMD_KOR_NM)].add(code)
    stats = Counter(csv_rows=len(rooms))
    by_address = defaultdict(list)
    address_pattern = re.compile(
        r"^(?:전남광주통합특별시|광주광역시) 동구 (?P<dong>\S+) (?P<mountain>산\s*)?"
        r"(?P<main>\d+)(?:\s*-\s*(?P<sub>\d+))?$")
    for row in rooms.to_dict(orient="records"):
        if text(row["데이터기준일자"]) != source_date:
            raise ValueError("원룸 현황 CSV와 대장의 기준일이 다릅니다")
        name, name_reason = display_name(row["원룸및오피스텔명"])
        stats[f"name_{name_reason}"] += 1
        address = text(row["소재지지번주소"])
        parsed = address_pattern.fullmatch(address)
        codes = dong_codes.get(parsed["dong"], set()) if parsed else set()
        if not parsed or len(codes) != 1 or int(parsed["main"]) == 0:
            stats["invalid_or_unknown_address"] += 1
            continue
        key = (next(iter(codes)), int(bool(parsed["mountain"])),
               int(parsed["main"]), int(parsed["sub"] or 0))
        households = integer(row["세대수"])
        if text(row["세대수"]) and households is None:
            stats["invalid_households"] += 1
        number = str(key[2]) + (f"-{key[3]}" if key[3] else "")
        canonical_address = f"{parsed['dong']} {'산 ' if key[1] else ''}{number}"
        info = {"name": name, "households": households,
                "lot_address": canonical_address, "source_date": source_date}
        # 표출값이 같아도 원자료의 서로 다른 행이면 한 건으로 합치지 않는다.
        raw = tuple(text(row[column]) for column in COLUMNS)
        by_address[key].append((raw, info))
    building_addresses = defaultdict(list)
    for index, row in buildings.iterrows():
        sig, emd, li = integer(row.SIG_CD), integer(row.EMD_CD), integer(row.LI_CD)
        main, sub, mountain = integer(row.LNBR_MNNM), integer(row.LNBR_SLNO), integer(row.MNTN_YN)
        if (sig is None or str(sig) != district_code or emd is None or emd > 999
                or li != 0 or main is None or main == 0 or sub is None or mountain not in (0, 1)):
            continue
        key = (f"{sig}{emd:03}", mountain, main, sub)
        building_addresses[key].append(index)
    result = {}
    for key, rows in by_address.items():
        unique = {raw: info for raw, info in rows}
        stats["duplicate_identical_rows"] += len(rows) - len(unique)
        if len(unique) != 1:
            stats["conflicting_csv_addresses"] += 1
            continue
        candidates = building_addresses.get(key, [])
        if not candidates:
            stats["unmatched_addresses"] += 1
            continue
        if len(candidates) != 1:
            stats["ambiguous_building_addresses"] += 1
            continue
        info = next(iter(unique.values()))
        existing = buildings.loc[candidates[0]]
        names = [display_name(existing.get(column))[0] for column in ("BULD_NM", "POS_BUL_NM")]
        info = {**info, "registered_names": list(dict.fromkeys(name for name in names if name))}
        result[candidates[0]] = info
        stats["matched_buildings"] += 1
        if info["name"]:
            stats["matched_names"] += 1
        if info["households"] is not None:
            stats["matched_households"] += 1
    return result, dict(stats)
