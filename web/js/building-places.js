/* 건물의 등록 이름·주소와 대표 위치를 지도·검색에서 함께 사용한다.
   이름에 원룸이 명시되면 원룸, 다중·다가구주택은 원룸 후보로 표시한다.
   용도만으로 실제 원룸을 확정하지 않으며 대표점은 출입구가 아니다. */
const normalizeName = value => typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
const nameKey = value => value.toLowerCase().replace(/\s+/g, "");
const ROOM_CANDIDATE_USES = new Map([["01002", "다중주택"], ["01003", "다가구주택"]]);
const isCoordinate = value => Array.isArray(value) && value.length >= 2 &&
  Number.isFinite(value[0]) && Number.isFinite(value[1]) &&
  Math.abs(value[0]) <= 180 && Math.abs(value[1]) <= 90;

export function buildingPlace(feature){
  const p = feature?.properties || {}, names = [], seen = new Set();
  for(const value of [p.BULD_NM, p.POS_BUL_NM]){
    const name = normalizeName(value), key = nameKey(name);
    if(name && !seen.has(key)){ names.push(name); seen.add(key); }
  }
  const explicitName = names.find(name => nameKey(name).includes("원룸"));
  const candidateUse = ROOM_CANDIDATE_USES.get(p.BDTYP_CD);
  const addr = normalizeName(p.road_address);
  // 주소만 있는 일반 건물까지 원룸 대상으로 넓히거나 없는 표시명을 만들지 않는다.
  const name = explicitName || names[0] || (candidateUse ? addr : "");
  if(!name) return null;

  let c = [p.place_lng, p.place_lat];
  if(!isCoordinate(c)){
    // 구형 발행물은 기존 검색에서 사용한 첫 꼭짓점을 유지한다.
    c = feature?.geometry?.coordinates;
    while(Array.isArray(c?.[0])) c = c[0];
    if(!isCoordinate(c)) return null;
  }
  c = c.slice(0, 2);
  return {
    id:`${p.BUL_MAN_NO ?? ""}|${c.join(",")}`,
    kind:explicitName ? "원룸" : candidateUse ? "원룸 후보" : "건물",
    evidence:explicitName ? "등록 이름에 ‘원룸’ 명시" : candidateUse
      ? `주소 전자지도 용도: ${candidateUse} · 실제 원룸 여부 미확인` : "",
    name, names, addr, c,
  };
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
