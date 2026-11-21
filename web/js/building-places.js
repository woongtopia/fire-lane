/* 건물의 등록 이름·주소와 대표 위치를 지도·검색에서 함께 사용한다.
   이름에 원룸이 명시되면 원룸, 다중·다가구주택은 원룸 후보로 표시한다.
   용도만으로 실제 원룸을 확정하지 않으며 대표점은 출입구가 아니다. */
const normalizeName = value => typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
const nameKey = value => value.toLowerCase().replace(/\s+/g, "");
const ROOM_CANDIDATE_USES = new Map([["01002", "다중주택"], ["01003", "다가구주택"]]);
const BUILDING_USES = new Map([["01001", "단독주택"], ...ROOM_CANDIDATE_USES,
  ["02001", "아파트"], ["02002", "연립주택"], ["02003", "다세대주택"]]);
const isCoordinate = value => Array.isArray(value) && value.length >= 2 &&
  Number.isFinite(value[0]) && Number.isFinite(value[1]) &&
  Math.abs(value[0]) <= 180 && Math.abs(value[1]) <= 90;

/* 서로 다른 지역이나 본번·부번을 합치지 않는다. 현재 GIS는 동구 주소다. */
export function buildingAddressKey(value){
  return normalizeName(value)
    .replace(/^(?:광주광역시|광주|전남광주통합특별시)\s+동구\s+/, "")
    .replace(/\s*\([^)]*\)\s*$/, "").replace(/\s+/g, "");
}

/* 출처는 HTTPS 문서만 연다. 자격증명이 든 URL이나 실행 URL은 거부한다. */
export function buildingNameSourceUrl(value){
  if(typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function tenantFloorLabel(floor){
  if(!Number.isInteger(floor) || floor === 0) return "층 미제공";
  return floor < 0 ? `지하 ${Math.abs(floor)}층` : `${floor}층`;
}

/* 클릭 상세는 무명 일반 건물에도 제공한다. 장소 검색/라벨 후보는 아래에서 제한한다. */
export function buildingDetails(feature){
  const p = feature?.properties || {}, names = [], seen = new Set();
  const roomInfo = p.room_info && typeof p.room_info === "object" ? p.room_info : null;
  const nameInfo = p.name_info && typeof p.name_info === "object" ? p.name_info : null;
  const registeredValues = Array.isArray(roomInfo?.registered_names)
    ? roomInfo.registered_names : [p.BULD_NM, p.POS_BUL_NM];
  for(const value of registeredValues){
    const name = normalizeName(value), key = nameKey(name);
    if(name && !seen.has(key)){ names.push(name); seen.add(key); }
  }
  const registeredNames = [...names];
  const registeredNameExcluded = Array.isArray(roomInfo?.registered_names) && !registeredNames.length &&
    [p.BULD_NM, p.POS_BUL_NM].some(value => Boolean(normalizeName(value)));
  const explicitName = names.find(name => nameKey(name).includes("원룸"));
  // CSV 명칭은 발행 단계에서 선별한다. 기존 원장의 이름과 출처는 따로 보존한다.
  const roomName = normalizeName(roomInfo?.name);
  if(roomName && !seen.has(nameKey(roomName))){ names.push(roomName); seen.add(nameKey(roomName)); }
  const confirmedName = normalizeName(nameInfo?.name);
  if(confirmedName && !seen.has(nameKey(confirmedName))) names.push(confirmedName);
  const candidateUse = ROOM_CANDIDATE_USES.get(p.BDTYP_CD);
  const addr = normalizeName(p.road_address);
  // 클릭 상세에서는 주소로 식별하되 원룸 후보 여부와 등록 이름은 따로 보존한다.
  const name = explicitName || registeredNames[0] || roomName || confirmedName || addr;

  let c = [p.place_lng, p.place_lat];
  if(!isCoordinate(c) && isCoordinate(roomInfo?.representative_point)) c = roomInfo.representative_point;
  if(!isCoordinate(c) && isCoordinate(nameInfo?.representative_point)) c = nameInfo.representative_point;
  const hasRepresentativePoint = isCoordinate(c);
  if(!hasRepresentativePoint){
    // 구형 발행물은 기존 검색에서 사용한 첫 꼭짓점을 유지한다.
    c = feature?.geometry?.coordinates;
    while(Array.isArray(c?.[0])) c = c[0];
    if(!isCoordinate(c)) return null;
  }
  c = c.slice(0, 2);
  // 이전 flo는 결측·0을 1로 보정했으므로 1층을 확인된 원자료로 사용하지 않는다.
  const hasSourceFloors = Object.hasOwn(p, "source_floors");
  const floorValue = hasSourceFloors ? p.source_floors : p.flo;
  const floors = Number.isInteger(floorValue) && floorValue > (hasSourceFloors ? 0 : 1)
    ? floorValue : null;
  const use = BUILDING_USES.get(p.BDTYP_CD) || "용도 미확인";
  const floorLabel = floors == null ? "층수 미확인" : `${floors}층`;
  return {
    id:`${p.BUL_MAN_NO ?? ""}|${c.join(",")}`,
    kind:explicitName ? "원룸" : candidateUse ? "원룸 후보" : "건물",
    evidence:explicitName ? "등록 이름에 ‘원룸’ 명시" : candidateUse
      ? `주소 전자지도 용도: ${candidateUse} · 실제 원룸 여부 미확인` : "",
    name, names, registeredNames, registeredNameExcluded, roomInfo, nameInfo, addr, c,
    hasRepresentativePoint, use, floors, floorLabel,
    label:[name, use, floorLabel].filter(Boolean).join(" · "),
    floorNote:!hasSourceFloors && p.flo === 1
      ? "기존 화면의 1층은 결측·0 보정값일 수 있어 확정하지 않습니다." : "",
    sourceDate:normalizeName(p.source_date),
  };
}

export function buildingPlace(feature){
  const detail = buildingDetails(feature);
  if(!detail?.name || (!detail.names.length && detail.kind !== "원룸 후보")) return null;
  return detail;
}

export function buildingsByAddress(features = []){
  const index = new Map(), seen = new Set();
  for(const feature of features){
    const detail = buildingDetails(feature), key = buildingAddressKey(detail?.addr);
    if(!key || seen.has(detail.id)) continue;
    seen.add(detail.id);
    const entries = index.get(key) || [];
    entries.push(detail); index.set(key, entries);
  }
  return index;
}

export function buildingPlaces(features = []){
  const places = [], seen = new Set();
  for(const feature of features){
    const place = buildingPlace(feature);
    if(!place || seen.has(place.id)) continue;
    seen.add(place.id);
    places.push(place);
  }
  return places;
}
