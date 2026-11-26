/* 경로 계산과 장소 검색. 이 앱에서 다시 만들지 않고 팀 GIS 의 코드(web/js/ui/route.js, places.js)를
   주소로 불러 그대로 쓴다. 그래서 관제 화면과 같은 도로·같은 규칙·같은 검색 결과가 나온다.

   도로를 지나갈 수 있는지는 관제 화면과 같이 기준 차량의 전폭으로 도로마다 따진다
   (팀 web/js/road-assessment/width-policy.js). 차량 전폭도 팀 코드(web/js/ui/vehicle.js)가
   관리카드·제원표에서 고른 값을 그대로 쓴다. 이 앱에 폭이나 판정 숫자를 적지 않는다.

   신고에 연결하면(openIncident) 그 신고에서 확정된 도로 색(사진 AI)과 관제자 판단도 같은 계산에 넣는다.
   신고 조회·검증(web/js/shared-incident.js)과 API 호출(web/js/api-client.js)도 팀 코드를 쓴다.

   한계(팀 코드의 설명 그대로): 정식 내비게이션이 아니다. 일방통행·회전제한·실시간 통제는
   반영되지 않는다. 신고에서 아직 확정되지 않은 도로는 도면 폭으로만 비교한다
   (관제 화면은 서버의 도로 상태도 참고하므로 그 도로에서는 판정이 다를 수 있다). */
import { CONFIG, GIS_URL } from "./gis.js";
import { vehicleKind } from "./components/VehicleIcon.jsx";

let ready = null;

/* 연결한 신고. store: 팀의 신고 저장소, snapshot: 가장 최근에 받은 신고 내용. 연결하지 않았으면 null. */
let incident = null;

/* 팀 자료에 전폭이 없는 차량(지금은 조연차)에 대신 쓰는 폭(m). 2026-11-24 사용자 결정으로 넣은 가정이다.
   그 차의 실제 폭이 아니다. 도로를 달리는 자동차가 넘을 수 없는 법정 최대 너비
   (「자동차 및 자동차부품의 성능과 기준에 관한 규칙」 제4조, 너비 2.5m)를 쓴다.
   실제 차는 이보다 좁거나 같으므로, 이 값으로 지나갈 수 있다고 나온 길은 실제로도 폭이 모자라지 않는다.
   팀 자료에 실제 전폭이 들어오면 이 값은 쓰이지 않는다. */
const ASSUMED_MAX_WIDTH_M = 2.5;
const ASSUMED_WIDTH_BASIS = `전폭 자료 없음 · 법정 최대 너비 ${ASSUMED_MAX_WIDTH_M}m 로 가정(실제 차량 폭 아님)`;

/* 기준 차량과 판정에 쓸 전폭. 팀 자료에 전폭이 없으면 가정 폭을 쓰고 assumed 로 표시한다. */
function currentVehicle(S) {
  const vehicle = S.vehicle;
  if (!vehicle) return null;
  if (vehicle.width != null) return { ...vehicle, assumed: false };
  return { ...vehicle, width: ASSUMED_MAX_WIDTH_M, widthBasis: ASSUMED_WIDTH_BASIS, assumed: true };
}

async function loadTeamCode(data) {
  const team = name => import(/* @vite-ignore */ `${GIS_URL}/js/${name}`);
  const [{ S }, { applyBuildingInfo }, route, places, { buildingPlaces }, vehicle, widthPolicy,
    sharedIncident, api, apartments] = await Promise.all([
    team("state.js"), team("data.js"), team("ui/route.js"), team("ui/places.js"), team("building-places.js"),
    team("ui/vehicle.js"), team("road-assessment/width-policy.js"),
    team("shared-incident.js"), team("api-client.js"), team("apartment-candidates.js"),
  ]);
  /* 팀 GIS(web/js/app.js)가 검색·경로용으로 올려 두는 자료와 같은 이름으로 채운다. */
  const { buildings, buildingInfo } = applyBuildingInfo(data.buildings, data.buildingInfo);
  S.DATA = {
    segRaw: data.segments.features,
    bldRaw: buildings.features,
    poiRaw: data.poi.features,
    tenantRaw: buildingInfo?.tenants.features ?? null,
    apartments: data.apartments,
  };
  /* initRoute 는 차량별 통행 자료를 등록하면서 관제 화면용 경로 레이어도 만든다.
     이 앱은 경로를 직접 그리므로 레이어 요청만 받아 넘기는 빈 지도를 준다. */
  S.map = { addSource() {}, addLayer() {}, addImage() {}, hasImage: () => true, getSource: () => null };
  route.initRoute(data.routeVehicle);
  /* 기준 차량과 그 전폭을 팀 코드로 정한다(S.vehicle). 팀 코드는 차량 선택란(#veh)에 목록을 그리면서
     제원을 읽으므로, 화면에 보이지 않는 빈 칸을 하나 만들어 준다. 이 앱에는 차량 선택 화면이 없다. */
  if (!document.getElementById("veh")) {
    const host = document.createElement("div");
    host.id = "veh";
    host.hidden = true;
    document.body.append(host);
  }
  await vehicle.initVehicleSelect();
  /* 이름이 있는 건물만 남긴다. 이름이 없어 주소로만 식별되는 건물은 지도에 글자를 띄우지 않는다. */
  const namedBuildings = buildingPlaces(buildings.features).filter(place => place.names.length);
  return { route, places, namedBuildings, S, widthPolicy, vehicle, sharedIncident, api, apartments };
}

/* 폭 비교에 함께 넣을 신고 근거. 신고에 연결하지 않았으면 빈 값이고 도면 폭으로만 비교한다.
   - 확정 색: 이번 신고에서 사진 AI 로 확정된 도로별 색.
   - 관제자 판단: 이 신고의 기준 차량에 대해 지금 유효한(active) 판단만. 팀 관제 화면과 같은 기준이다. */
function incidentEvidence({ sharedIncident }) {
  const snapshot = incident?.snapshot;
  if (!snapshot) return {};
  const judgments = new Map(snapshot.judgments
    .filter(row => row.status === "active" && row.vehicle_profile_id === snapshot.vehicle_profile_id)
    .map(row => [row.road_segment_id, { id: row.judgment_id, decision: row.decision, reason: row.reason }]));
  return { confirmedRoadColors: sharedIncident.incidentRoadColors(snapshot), manualReview: { get: roadId => judgments.get(roadId) ?? null } };
}

/* 기준 차량의 전폭으로 도로 하나를 따지는 계산. 팀 관제 화면(web/js/ui/map-assessment.js)과 같은 규칙이다:
   도로는 팀의 폭 비교 그대로, 아파트 단지 안 통로 후보는 폭을 확인하지 않은 길이라 '미확인' 가중치로만 잇는다. */
function vehiclePolicy(team) {
  const { S, widthPolicy } = team;
  const { widthEdgePolicy, demoPassLine, STATUS_WEIGHT } = widthPolicy;
  const width = currentVehicle(S)?.width ?? null;
  const roads = widthEdgePolicy(width, incidentEvidence(team));
  const widthKnown = demoPassLine(width) != null;
  return (properties, context) => {
    const evaluated = roads(properties, context);
    if (properties.kind !== "apartment_candidate" || !widthKnown) return evaluated;
    return { denied: false, cost: context.meters * STATUS_WEIGHT.unknown,
      properties: { ...evaluated.properties, demo_verdict: "unknown", demo_effective_verdict: "unknown",
        demo_weight: STATUS_WEIGHT.unknown, demo_effective_weight: STATUS_WEIGHT.unknown,
        demo_reason: "아파트 내부 통로 후보 · 폭·차량 통행 미확인", demo_width_source: "apartment_candidate" } };
  };
}

/* 기준 차량({ label, width(m), widthBasis, assumed })을 돌려준다. assumed 가 true 면 전폭이 가정 값이다. */
export async function referenceVehicle(data) {
  const { S } = await teamCode(data);
  return currentVehicle(S);
}

/* 고를 수 있는 차량 목록. 팀 설정의 보유 차량(CONFIG.fleet)에 팀 코드가 정한 전폭과 근거를 붙인다.
   팀 자료에 전폭이 없는 차량은 가정 폭을 붙이고 assumed 로 표시한다. */
export async function vehicleChoices(data) {
  const { vehicle } = await teamCode(data);
  return (CONFIG.fleet || []).map(entry => {
    const { width, basis } = vehicle.widthInfo(entry);
    const assumed = width == null;
    return { id: entry.id, label: entry.label, group: entry.group || "그 외", count: entry.count, kind: vehicleKind(entry.profile),
      width: assumed ? ASSUMED_MAX_WIDTH_M : width, basis: assumed ? ASSUMED_WIDTH_BASIS : basis, assumed };
  });
}

/* 기준 차량을 바꾼다. 이 뒤의 경로 계산과 도로 판정은 새 차량의 전폭으로 한다. 바뀐 기준 차량을 돌려준다. */
export async function selectVehicle(data, id) {
  const { vehicle, S } = await teamCode(data);
  vehicle.setVehicle(id);
  return currentVehicle(S);
}

/* 지도에 칠할 도로. 도로마다 기준 차량 전폭으로 따진 판정을 붙여 돌려준다(경로 계산과 같은 판정).
   segments 를 주지 않으면 지금 경로 계산에 쓰는 도로(가장 최근에 받은 판정)를 쓴다. */
export async function assessedSegments(data, segments = null) {
  const team = await teamCode(data);
  const features = segments?.features ?? team.S.DATA.segRaw;
  const { evaluatedFeatures } = team.widthPolicy.evaluateWidthOverview(features, currentVehicle(team.S)?.width ?? null,
    incidentEvidence(team));
  return { type: "FeatureCollection", features: evaluatedFeatures };
}

const teamCode = data => (ready ??= loadTeamCode(data));

/* from, to: 장소({ name, c:[경도, 위도], ... }). 검색에서 고른 장소를 그대로 넘긴다
   (아파트는 진입 도로 정보가 함께 들어 있다). 실패하면 ok:false 와 사유(reason)가 들어 있다.

   이 앱은 경로를 하나만 안내한다(2026-11-21 결정). 팀 코드는 거리만 따지는 후보(fast)와
   도로 폭 판정을 우선하는 후보(safe)를 함께 주는데, 그중 폭 판정을 우선하는 쪽만 쓴다.
   화면에서는 '안전 경로'라고 따로 부르지 않고 그냥 '경로'라고 한다.
   폭 판정은 기준 차량의 전폭으로 한다(2026-11-24 결정). 좁아서 못 지나가는 도로는 빼고,
   여유가 적거나 확인되지 않은 도로는 덜 고른다. */
export async function findRoute(data, from, to) {
  const team = await teamCode(data);
  return team.route.computeRouteChoices(from, to, { edgePolicy: vehiclePolicy(team) }).safe;
}

/* 새 도로 판정으로 경로 계산 자료를 바꾼다. 이 뒤의 findRoute 는 새 판정으로 계산한다.
   update: gis.js 의 loadRoadUpdate 결과. */
export async function applyRoadUpdate(data, update) {
  const { route, S } = await teamCode(data);
  S.DATA.segRaw = update.segments.features;
  route.initRoute(update.routeVehicle);
}

/* 기준 차량이 못 지나가는 도로 구간 번호들. 경로 계산과 같은 폭 비교로 가린다.
   update 를 주면 그 새 판정에서, 주지 않으면 지금 경로 계산에 쓰는 도로에서 찾는다. */
export async function blockedSegUids(data, update = null) {
  const team = await teamCode(data);
  const policy = vehiclePolicy(team);
  const blocked = new Set();
  for (const feature of update?.segments.features ?? team.S.DATA.segRaw) {
    const properties = feature.properties || {};
    if (properties.seg_uid != null && policy(properties, { meters: properties.length_m ?? 0 }).denied) blocked.add(properties.seg_uid);
  }
  return blocked;
}

/* ── 신고 연결 ─────────────────────────────────────────────
   공통 API 의 신고(출발·도착·차량, 확정된 도로 색, 관제자 판단)를 읽어 관제 화면과 같은 근거로 안내한다.
   이 앱은 신고를 읽기만 한다. 신고를 만들거나 판단을 저장하지 않는다. */

/* 공통 API 에 어떻게 붙는지 알아본다. 팀 GIS 서버가 /api/photo-mode 로 알려 주는 방식 그대로다.
   - 서버가 토큰을 들고 있는 방식(로컬 serve.py): 서버가 정한 데이터셋만 쓸 수 있다.
   - 공개 시연 방식(팀 서버): 로그인 없이 데이터셋 헤더만 붙인다.
   돌려주는 request 는 팀 apiFetch 를 그 방식에 맞춰 부르는 함수다. */
async function connectApi({ api }, dataset) {
  let settings = null;
  try {
    const response = await fetch("/api/photo-mode", { cache: "no-store" });
    if (response.ok) settings = await response.json();
  } catch { settings = null; }
  if (settings?.mode !== "shared") throw new Error("공통 API 에 연결된 서버가 아닙니다. 신고를 열 수 없습니다.");
  if (settings.auth === "login") throw new Error("로그인이 필요한 서버입니다. 이 앱은 아직 로그인 방식을 지원하지 않습니다.");
  if (settings.auth === "public") {
    api.usePublicAccess(await api.readPublicAccess(), undefined, dataset);
    return (path, options) => api.apiFetch(path, options);
  }
  if (settings.dataset !== dataset) throw new Error(`이 서버는 ${settings.dataset} 자료에 연결돼 있어 ${dataset} 신고를 열 수 없습니다.`);
  return (path, options) => api.apiFetch(path, { ...options, serverSession: true });
}

/* 신고의 출발지·도착지를 경로 계산에 넘길 장소로 바꾼다. 팀 관제 화면이 신고를 복원할 때와 같은 방식이다
   (아파트 동은 팀 자료의 진입 도로 정보를 붙이고, 직접 지정한 도로 지점이 있으면 그대로 쓴다). */
function incidentPlace({ S, apartments }, snapshot, prefix) {
  const c = snapshot[prefix];
  const roadC = snapshot[`${prefix}_road`];
  const name = snapshot[`${prefix}_name`] || (prefix === "origin" ? "신고 출발지" : "신고 지점");
  const complexId = snapshot[`${prefix}_complex_id`];
  const apartmentId = snapshot[`${prefix}_apartment_id`];
  if (complexId || apartmentId) {
    const place = apartments.apartmentPlaces(S.DATA.apartments).find(candidate =>
      String(candidate.apartmentId) === String(apartmentId) && candidate.complexId === complexId
      && candidate.c[0] === c[0] && candidate.c[1] === c[1]);
    if (!place) throw new Error("이 신고의 아파트 동과 지도 자료가 일치하지 않습니다.");
    return { ...place, name, roadC: roadC ?? place.roadC };
  }
  return { kind: "신고", name, c, ...(roadC ? { roadC, roadSelection: "manual" } : {}) };
}

/* 신고에 연결한다. 신고의 차량을 기준 차량으로 삼고, 출발지·도착지와 기준 차량을 돌려준다.
   이 뒤의 경로 계산과 도로 판정은 이 신고의 확정 색과 관제자 판단을 함께 쓴다. */
export async function openIncident(data, id, dataset) {
  const team = await teamCode(data);
  const request = await connectApi(team, dataset);
  const store = team.sharedIncident.createSharedIncident({ request });
  const snapshot = await store.open(id, dataset);
  const catalog = await request("/catalog", { signal: AbortSignal.timeout(15000) });
  if (catalog.dataset_id !== snapshot.dataset
    || !catalog.vehicle_profiles?.some(profile => profile.id === snapshot.vehicle_profile_id && profile.input_width_m > 0))
    throw new Error("이 신고의 차량이 서버의 차량 목록에 없습니다.");
  team.vehicle.setServerVehicleProfiles(catalog.vehicle_profiles);
  team.vehicle.setVehicle(snapshot.vehicle_profile_id);
  incident = { store, snapshot };
  return { from: incidentPlace(team, snapshot, "origin"), to: incidentPlace(team, snapshot, "destination"),
    vehicle: currentVehicle(team.S) };
}

/* 신고를 다시 읽는다. 확정 색이나 관제자 판단이 바뀌었으면 true 를 돌려주고, 이 뒤의 계산은 새 내용을 쓴다.
   읽지 못하면 던진다(직전 내용은 그대로 둔다). */
export async function refreshIncident() {
  if (!incident) return false;
  const evidence = snapshot => JSON.stringify([snapshot.confirmed_roads ?? [], snapshot.direction_observations ?? [], snapshot.judgments]);
  const before = evidence(incident.snapshot);
  const snapshot = await incident.store.refresh();
  if (!snapshot) return false;
  incident.snapshot = snapshot;
  return evidence(snapshot) !== before;
}

/* 지도에 띄울 건물 이름 점. 이름과 대표 위치는 팀 GIS(web/js/building-places.js)가 고른 것을 그대로 쓴다.
   대장·보충 자료에 등재된 이름이며 대표 위치는 출입구가 아니다. */
export async function buildingNamePoints(data) {
  const { namedBuildings } = await teamCode(data);
  return {
    type: "FeatureCollection",
    features: namedBuildings.map((place, order) => ({
      type: "Feature", properties: { name: place.name, order },
      geometry: { type: "Point", coordinates: place.c },
    })),
  };
}

const compact = text => (text || "").toLowerCase().replace(/\s+/g, "");

/* 안전센터를 장소로. 대장 이름 "동부소방서_광주-지산-119 안전센터"에서 뒷부분만 쓴다(팀 GIS 와 같은 표기). */
export function stationPlace(feature) {
  const properties = feature.properties || {};
  const full = properties["소방서 및 안전센터명"] || "119안전센터";
  return { kind: "119", name: full.split("_").pop(), addr: properties["주소"] || "", c: feature.geometry.coordinates };
}

/* 장소 검색. 안전센터를 먼저, 이어서 팀 GIS 색인(상호·주소·건물·아파트·도로명)의 결과를 준다. */
export async function searchPlaces(data, query, limit = 8) {
  const key = compact(query);
  if (!key) return [];
  const { places } = await teamCode(data);
  const stations = data.stations.features.map(stationPlace)
    .filter(place => compact(`${place.name} ${place.addr}`).includes(key));
  return [...stations, ...places.searchPlaces(query, limit)].slice(0, limit);
}
