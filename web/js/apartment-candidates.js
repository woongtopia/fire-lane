/* 도면·항공사진에서 작성한 아파트 통로 후보. 연결 허용과 차량 통행 판정을
   구분하며, 선택한 아파트 동에 대해서만 정본 도로의 복사본과 연결한다. */
const point = c => Array.isArray(c) && c.length === 2 && c.every(Number.isFinite)
  && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90;
const features = collection => collection?.type === "FeatureCollection" && Array.isArray(collection.features)
  ? collection.features : [];
const line = f => f?.geometry?.type === "LineString" && f.geometry.coordinates.length >= 2
  && f.geometry.coordinates.every(point);

// 검증된 접속에서 만든 분할표만 참조한다. 원자료의 임의 부모 ID는 사진·판단의 근거가 아니다.
export function evidenceRoadId(graph, properties){
  const id = properties?.seg_uid;
  return graph.splitParents && Object.hasOwn(graph.splitParents,id) ? graph.splitParents[id] : id;
}

export function candidateSegments(bundle){
  return features(bundle?.segments).filter(f => {
    const p = f.properties || {};
    return line(f) && p.kind === "apartment_candidate" && p.status === "candidate" && p.review_status !== "rejected"
      && p.routing_eligible === true && p.width_m === null && p.vehicle_access === "unknown"
      && p.verdict === "unknown" && typeof p.complex_id === "string"
      && typeof p.seg_uid === "string" && Number.isFinite(p.route_cost) && p.route_cost > 0;
  });
}

export function apartmentPlaces(bundle){
  return features(bundle?.places).filter(f => f.geometry?.type === "Point" && point(f.geometry.coordinates)
    && f.properties?.status === "candidate" && point(f.properties.approach_coordinate)
    && f.properties.name && f.properties.complex_id).map(f => ({
      kind:"아파트", name:f.properties.name, addr:f.properties.address || "단지 내부 통로 후보 · 폭·차량 통행 미확인",
      c:f.geometry.coordinates, roadC:f.properties.approach_coordinate,
      complexId:f.properties.complex_id, apartmentId:f.properties.id || f.properties.bul_man_no,
      buildingId:f.properties.bul_man_no == null ? null : String(f.properties.bul_man_no),
      roadSelection:"apartment", names:[...(f.properties.aliases || []), f.properties.name.replace(/아파트/g, "")],
      dong:f.properties.dong,
    }));
}

/* 발행 시 사용한 외부 도로와 현재 자료가 같을 때만 분할한다. 새 복사본의
   판정·비용은 현재 정본에서 상속하므로 차단 도로가 후보 등록으로 열리지 않는다. */
export function composeApartmentGraph(originals, vehicleCosts, bundle, complexIds = []){
  const active = new Set(complexIds.filter(Boolean));
  if(!bundle || !active.size) return {features:originals, costs:vehicleCosts, candidateCount:0};
  const candidates = candidateSegments(bundle).filter(f => active.has(f.properties.complex_id));
  if(!candidates.length) return {features:originals, costs:vehicleCosts, candidateCount:0};
  const parents = new Map(originals.map(f => [f.properties?.seg_uid, f]));
  const replacements = new Map(), splitParents = Object.create(null), costs = {...vehicleCosts};
  const ids = new Set(parents.keys());
  const fail = () => ({features:originals, costs:vehicleCosts, candidateCount:0,
    error:"아파트 접속 도로 자료가 현재 도로망과 다릅니다. 후보 자료를 다시 발행해야 합니다."});
  for(const group of bundle.public_splits || []){
    if(group.complex_ids?.length && !group.complex_ids.some(id => active.has(id))) continue;
    const parent = parents.get(group.parent_seg_uid), pieces = group.features;
    if(!parent || replacements.has(group.parent_seg_uid) || !Array.isArray(pieces) || !pieces.length
      || JSON.stringify(parent.geometry.coordinates) !== JSON.stringify(group.source_coordinates)
      || pieces.some(f => !line(f) || !Number.isFinite(f.properties?.length_fraction)
        || f.properties.length_fraction <= 0 || typeof f.properties.seg_uid !== "string")
      || Math.abs(pieces.reduce((sum, f) => sum + f.properties.length_fraction, 0)-1) > 1e-7)
      return fail();
    for(const f of pieces){
      if(ids.has(f.properties.seg_uid)) return fail();
      ids.add(f.properties.seg_uid);
    }
    const inherited = pieces.map(f => {
      const p = {...parent.properties, seg_uid:f.properties.seg_uid, parent_seg_uid:group.parent_seg_uid,
        length_m:parent.properties.length_m*f.properties.length_fraction};
      if(p.kind !== "apartment_candidate" && typeof group.parent_seg_uid === "string")
        splitParents[p.seg_uid] = group.parent_seg_uid;
      const rv = vehicleCosts?.[group.parent_seg_uid];
      if(rv) costs[p.seg_uid] = {...rv, cost:Number.isFinite(rv.cost) ? rv.cost*f.properties.length_fraction : rv.cost};
      return {...parent, geometry:f.geometry, properties:p};
    });
    replacements.set(group.parent_seg_uid, inherited);
  }
  for(const f of candidates){
    if(ids.has(f.properties.seg_uid)) return fail();
    ids.add(f.properties.seg_uid);
    // passable is a graph eligibility flag here; the physical property remains unknown.
    costs[f.properties.seg_uid] = {cost:f.properties.route_cost, passable:1};
  }
  return {features:originals.flatMap(f => replacements.get(f.properties?.seg_uid) || [f]).concat(candidates),
    costs, splitParents, candidateCount:candidates.length};
}
