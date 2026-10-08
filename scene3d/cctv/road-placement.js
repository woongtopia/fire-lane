/* 표시 도로에 둔 가상 GCTV 위치. 원본 좌표·도로 폭·실제 설치값은 바꾸지 않는다. */
import { pointInClosedPolygon } from "../core/geometry.js";
import { buildRoadJunctionDisplay } from "../gis/road-junctions.js";
import { getRoadDisplayPoints, getRoadDisplayWidth, hasDisplayWidth } from "../gis/road-width-review.js";

// 사용자의 '가까운 큰 도로'를 위한 임시 화면 선택값. 현장 설치·통행 기준이 아니다.
export const ROAD_PLACEMENT_REVIEW_PARAMETERS = Object.freeze({
  nearby_margin_m: 5,
  nearby_max_edge_distance_m: 15,
});
const point2 = (p) => Array.isArray(p) && p.length === 2 && p.every((value) => typeof value === "number" && Number.isFinite(value));
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const samePoint = (a, b) => a[0] === b[0] && a[1] === b[1];
const fail = (message) => { throw new TypeError(`GCTV 도로 배치 오류: ${message}`); };
const idOrder = (a, b) => a.id.localeCompare(b.id);

function onSegment(point, a, b) {
  return (b[0] - a[0]) * (point[1] - a[1]) - (b[1] - a[1]) * (point[0] - a[0]) === 0
    && point[0] >= Math.min(a[0], b[0]) && point[0] <= Math.max(a[0], b[0])
    && point[1] >= Math.min(a[1], b[1]) && point[1] <= Math.max(a[1], b[1]);
}

function segmentProjection(position, a, b) {
  if (onSegment(position, a, b)) return { point: position.slice(), distance_m: 0 };
  const length = distance(a, b);
  if (!Number.isFinite(length)) fail("선분 길이가 계산 범위를 벗어났습니다.");
  if (length === 0) return { point: a.slice(), distance_m: distance(position, a) };
  const dx = (b[0] - a[0]) / length, dy = (b[1] - a[1]) / length;
  const along = Math.max(0, Math.min(length, (position[0] - a[0]) * dx + (position[1] - a[1]) * dy));
  const point = along === 0 ? a.slice() : along === length ? b.slice()
    : [a[0] + along * dx, a[1] + along * dy];
  const distanceM = distance(position, point);
  if (!Number.isFinite(distanceM)) fail("도로까지 거리가 계산 범위를 벗어났습니다.");
  return { point, distance_m: distanceM };
}

/** 기하상 이미 선 위인 점은 계산으로 흔들지 않고 입력 좌표의 복사본을 반환한다. */
export function projectPointToLine(position, points) {
  if (!point2(position) || !Array.isArray(points) || points.length < 2 || !points.every(point2)) {
    fail("중앙선 투영에는 유한한 [동, 북] 좌표와 두 점 이상의 선이 필요합니다.");
  }
  let best = null;
  for (let i = 0; i < points.length - 1; i++) {
    if (samePoint(points[i], points[i + 1])) continue;
    const projected = segmentProjection(position, points[i], points[i + 1]);
    if (!best || projected.distance_m < best.distance_m) best = { ...projected, edge_index: i };
  }
  if (!best) fail("중앙선 길이가 0입니다.");
  return best;
}

function ringBoundary(point, ring) {
  return ring.some((a, i) => onSegment(point, a, ring[(i + 1) % ring.length]));
}

function contains(point, polygons) {
  return polygons.some((rings) => pointInClosedPolygon(point, rings[0])
    && !rings.slice(1).some((hole) => pointInClosedPolygon(point, hole) && !ringBoundary(point, hole)));
}

function edgeDistance(position, polygons) {
  let nearest = Infinity;
  for (const rings of polygons) for (const ring of rings) for (let i = 0; i < ring.length; i++) {
    nearest = Math.min(nearest, segmentProjection(position, ring[i], ring[(i + 1) % ring.length]).distance_m);
  }
  return nearest;
}

function copyPolygons(polygons) {
  if (polygons === undefined || polygons === null) return [];
  if (!Array.isArray(polygons)) fail("표시 도로면 목록이 잘못됐습니다.");
  return polygons.map((rings) => {
    if (!Array.isArray(rings) || !rings.length) fail("표시 도로면의 바깥 고리가 없습니다.");
    return rings.map((ring) => {
      if (!Array.isArray(ring) || ring.length < 3 || !ring.every(point2)
          || new Set(ring.map((point) => point.join(","))).size < 3) fail("표시 도로면 고리가 잘못됐습니다.");
      return ring.map((point) => point.slice());
    });
  });
}

function reviewParameters(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) fail("표시 배치 설정이 잘못됐습니다.");
  for (const key of Object.keys(options)) if (!Object.hasOwn(ROAD_PLACEMENT_REVIEW_PARAMETERS, key)) fail(`알 수 없는 배치 설정: ${key}`);
  const policy = { ...ROAD_PLACEMENT_REVIEW_PARAMETERS, ...options };
  if (Object.values(policy).some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
    fail("표시 배치 거리는 0 이상의 유한한 수여야 합니다.");
  }
  return policy;
}

/** 현실감 도로 접속 면은 한 번 준비한다. 반환 함수는 등록 좌표를 읽고 별도 가상 위치를 만든다. */
export function createRoadPlacement(roads, options = {}) {
  const policy = reviewParameters(options);
  if (!Array.isArray(roads) || !roads.length) fail("표시 도로 목록이 없습니다.");
  const ids = new Set();
  for (const road of roads) {
    if (typeof road?.id !== "string" || !road.id || ids.has(road.id)) fail("도로 ID가 없거나 중복입니다.");
    ids.add(road.id);
    const points = getRoadDisplayPoints(road);
    projectPointToLine(points?.[0], points);
    copyPolygons(getRoadDisplayWidth(road)?.polygons);
  }
  const prepared = buildRoadJunctionDisplay(roads).roads.map((road) => {
    const width = getRoadDisplayWidth(road);
    const validWidth = hasDisplayWidth(width) && Number.isFinite(width.width_m) && width.width_m > 0;
    const polygons = validWidth ? copyPolygons(width.polygons) : [];
    return { id: road.id, points: getRoadDisplayPoints(road).map((point) => point.slice()), polygons,
      width_m: validWidth ? width.width_m : null, width_status: width?.status ?? "MISSING_WIDTH",
      surface_known: validWidth && polygons.length > 0,
      junction_adjustment: road.junction_display?.kind ?? null };
  }).sort(idOrder);
  const widerFirst = (a, b) => (b.width_m ?? -Infinity) - (a.width_m ?? -Infinity)
    || a.edge_distance_m - b.edge_distance_m || a.distance_m - b.distance_m || idOrder(a, b);
  const nearestCenter = (a, b) => a.distance_m - b.distance_m
    || (b.width_m ?? -Infinity) - (a.width_m ?? -Infinity) || idOrder(a, b);
  const nearestEdge = (a, b) => a.edge_distance_m - b.edge_distance_m
    || a.distance_m - b.distance_m || (b.width_m ?? -Infinity) - (a.width_m ?? -Infinity) || idOrder(a, b);

  return (position) => {
    if (!point2(position)) fail("등록 위치는 유한한 [동, 북] 좌표여야 합니다.");
    const candidates = prepared.map((road) => {
      const projection = projectPointToLine(position, road.points);
      const inside = road.surface_known && contains(position, road.polygons);
      return { ...road, ...projection, inside,
        edge_distance_m: road.surface_known ? inside ? 0 : edgeDistance(position, road.polygons) : null };
    });
    const central = candidates.filter((candidate) => candidate.distance_m === 0).sort(nearestCenter);
    const containing = candidates.filter((candidate) => candidate.inside).sort(nearestCenter);
    const centers = [...candidates].sort(nearestCenter);
    const surfaces = candidates.filter((candidate) => candidate.surface_known).sort(nearestEdge);
    const closestSurface = surfaces[0];
    const nearby = surfaces.filter((candidate) => candidate.edge_distance_m <= policy.nearby_max_edge_distance_m
      && candidate.edge_distance_m <= closestSurface.edge_distance_m + policy.nearby_margin_m).sort(widerFirst);
    let selected, mode, membership, compared, reason;
    if (central.length) {
      selected = central[0]; compared = central; mode = "CENTRAL_UNCHANGED";
      membership = selected.surface_known ? (selected.inside ? "ON_ROAD" : "OFF_ROAD") : "UNKNOWN_WIDTH";
      reason = "이미 표시 중앙선 위에 있어 등록 위치를 그대로 사용하는 가상 시점입니다.";
    } else if (containing.length) {
      selected = containing[0]; compared = containing; mode = "SAME_ROAD_CENTERLINE"; membership = "ON_ROAD";
      reason = "등록 위치를 포함하는 같은 표시 도로의 가장 가까운 중앙선에 맞춘 가상 시점입니다.";
    } else if (!centers[0].surface_known) {
      selected = centers[0]; compared = [selected, ...nearby]; mode = "UNKNOWN_WIDTH_CENTERLINE"; membership = "UNKNOWN_WIDTH";
      reason = "가장 가까운 도로의 폭 또는 표시 면이 미확인이라 큰 도로로 추정하지 않고 그 중앙선을 사용하는 가상 시점입니다.";
    } else if (nearby.length) {
      selected = nearby[0]; compared = nearby; mode = "NEARBY_WIDER_ROAD"; membership = "OFF_ROAD";
      reason = "등록 위치가 표시 도로 밖에 있어 가까운 범위에서 표시 폭이 가장 큰 도로의 중앙선에 둔 가상 시점입니다.";
    } else {
      selected = closestSurface; compared = [selected]; mode = "NEAREST_ROAD_FALLBACK"; membership = "OFF_ROAD";
      reason = "가까운 범위에 비교할 도로가 없어 경계가 가장 가까운 표시 도로의 중앙선에 둔 가상 시점입니다.";
    }
    const comparedIds = new Set();
    const evidenceCandidates = compared.filter((candidate) => {
      if (comparedIds.has(candidate.id)) return false;
      comparedIds.add(candidate.id); return true;
    }).map((candidate) => ({ road_id: candidate.id, width_m: candidate.width_m, width_status: candidate.width_status,
      surface_status: candidate.surface_known ? "KNOWN_DISPLAY_SURFACE" : "UNKNOWN_WIDTH_OR_SURFACE",
      edge_distance_m: candidate.edge_distance_m, centerline_distance_m: candidate.distance_m,
      contains_position: candidate.inside, junction_adjustment: candidate.junction_adjustment }));
    return { road_id: selected.id, point: selected.point.slice(), edge_index: selected.edge_index,
      distance_m: selected.distance_m, reason,
      evidence: { placement_mode: mode, road_membership: membership,
        matched_road_ids: [...new Set([...central, ...containing].map((candidate) => candidate.id))].sort(),
        selected_road_id: selected.id, width_m: selected.width_m, width_status: selected.width_status,
        edge_distance_m: selected.edge_distance_m, centerline_distance_m: selected.distance_m,
        candidates: evidenceCandidates, review_parameters: { ...policy } } };
  };
}
