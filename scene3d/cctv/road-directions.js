/* 도로 중심선에 맞춘 가상 시점. 원본 CCTV 위치·광학값을 수정하지 않는다.
 * 수치는 현장 설치·통행·가시성 정책이 아니라 이 로컬 화면의 임시 구성값이다.
 * 도로는 선택 구간과 문맥 구간 모두 사용한다. 연결은 GIS의 동일 끝점만 인정한다.
 */
import { headingToward } from "./camera-math.js";
import { pointInClosedPolygon } from "../core/geometry.js";
import { getRoadDisplayPoints } from "../gis/road-width-review.js";
import { createRoadPlacement, projectPointToLine } from "./road-placement.js";

const REVIEW = Object.freeze({
  junction_radius_m: 15, aim_distance_m: 25,
  front_check_m: 35, continuation_turn_deg: 45,
});
const CARDINALS = [
  { key: "north", label: "북쪽" }, { key: "east", label: "동쪽" },
  { key: "south", label: "남쪽" }, { key: "west", label: "서쪽" },
];

// 이 지점은 하나의 사거리로 저장되지 않았다. 가장 가까운 T자와 서쪽 T자를
// 잇는 원본 DM00249만 그룹 내부 연결로 취급한다. 다른 지점으로 자동 확대하지 않는다.
const GROUP_POLICY = Object.freeze({
  site_id: "gis-cctv-site-56", source_feature_index: 56,
  connector_road_id: "DM-193321-283644-JFYG", // DM00249
  north_road_id: "DM-193314-283654-JFYG", // DM02470, DM03261 방향
});
const finitePoint = (p) => Array.isArray(p) && p.length === 2
  && typeof p[0] === "number" && typeof p[1] === "number" && p.every(Number.isFinite);
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const pointKey = (p) => p.join(",");
const samePoint = (a, b) => a[0] === b[0] && a[1] === b[1];
const cardinalIndex = (heading) => Math.floor((heading + 45) / 90) % 4;
const angleDelta = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
const fail = (message) => { throw new TypeError(`CCTV 도로 방향 오류: ${message}`); };

function cleanPoints(input, label) {
  if (!Array.isArray(input) || input.length < 2 || !input.every(finitePoint)) fail(`${label} 좌표가 잘못됐습니다.`);
  const points = input.filter((p, i) => i === 0 || !samePoint(p, input[i - 1])).map((p) => p.slice());
  if (points.length < 2 || points.slice(1).some((p, i) => !Number.isFinite(distance(p, points[i])))) fail(`${label} 길이가 유효하지 않습니다.`);
  return points;
}

function prepareRoads(site) {
  if (!Array.isArray(site?.roads) || !site.roads.length) fail("도로 중심선이 없습니다.");
  const ids = new Set(), nodes = new Map();
  const roads = site.roads.map((road) => {
    if (typeof road?.id !== "string" || !road.id || ids.has(road.id)) fail("도로 ID가 없거나 중복입니다.");
    ids.add(road.id);
    const points = cleanPoints(road.points, "도로");
    const displayed = getRoadDisplayPoints(road);
    const displayPoints = displayed === road.points ? points : cleanPoints(displayed, "표시 도로");
    return { ...road, points, displayPoints };
  }).sort((a, b) => a.id.localeCompare(b.id));
  for (const road of roads) for (const end of ["start", "end"]) {
    const point = end === "start" ? road.points[0] : road.points.at(-1);
    const key = pointKey(point);
    if (!nodes.has(key)) nodes.set(key, { point, branches: [] });
    nodes.get(key).branches.push({ road, end });
  }
  return { roads, nodes };
}

function nearestProjection(point, roads, displayed = false) {
  let best = null;
  for (const road of roads) {
    const points = displayed ? road.displayPoints : road.points;
    const projected = projectPointToLine(point, points);
    if (!best || projected.distance_m < best.distance_m) best = { road, ...projected };
  }
  return best;
}

function buildingIdsAt(point, buildings) {
  return buildings.filter((building) => building.polygons?.some((polygon) =>
    pointInClosedPolygon(point, polygon[0]) && !polygon.slice(1).some((ring) => pointInClosedPolygon(point, ring))))
    .map((building) => building.id);
}

// 원본 건물 순서를 유지하며 닫힌 bbox가 겹치는 후보만 남긴다. 포함·교차 판정은
// 아래의 기존 함수가 맡는다. 복합 면·내부 링 전체를 포함하므로 구멍을 채우거나
// 광선 전체를 둘러싼 건물을 빠뜨리지 않으며, 원본 객체에는 색인 값을 쓰지 않는다.
function createBuildingCandidates(buildings) {
  const boundsOf = (building) => {
    // 산출할 수 없는 입력은 후보에서 버리지 않는다. 기존 포함·교차 함수가
    // 처리하도록 남겨 두어 자료 오류를 정상적인 건물 없음으로 바꾸지 않는다.
    if (!Array.isArray(building?.polygons)) return null;
    const bounds = [Infinity, Infinity, -Infinity, -Infinity];
    for (const polygon of building.polygons) {
      if (!Array.isArray(polygon) || !polygon.length) return null;
      for (const ring of polygon) {
        if (!Array.isArray(ring) || !ring.length) return null;
        for (const point of ring) {
          if (!finitePoint(point)) return null;
          bounds[0] = Math.min(bounds[0], point[0]); bounds[1] = Math.min(bounds[1], point[1]);
          bounds[2] = Math.max(bounds[2], point[0]); bounds[3] = Math.max(bounds[3], point[1]);
        }
      }
    }
    return bounds;
  };
  const entries = buildings.map((building) => ({ building, bounds: boundsOf(building) }));
  return (a, b = a) => {
    const minE = Math.min(a[0], b[0]), minN = Math.min(a[1], b[1]);
    const maxE = Math.max(a[0], b[0]), maxN = Math.max(a[1], b[1]);
    return entries.filter(({ bounds }) => !bounds || (bounds[0] <= maxE && bounds[2] >= minE
      && bounds[1] <= maxN && bounds[3] >= minN)).map(({ building }) => building);
  };
}

function orientedPoints(branch, displayed = false) {
  const points = displayed ? branch.road.displayPoints : branch.road.points;
  return branch.end === "start" ? points : [...points].reverse();
}

// 같은 도로의 두 출구도 별개 가지다. 끝점이 같은 순환 도로는 전체 선형을
// 정방향/역방향으로 비교해 구별하므로, 원본 좌표 배열을 뒤집어도 키가 유지된다.
function branchKey(branch) {
  const points = branch.road.points;
  let forwardFirst = true;
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[points.length - 1 - i];
    const axis = a[0] !== b[0] ? 0 : a[1] !== b[1] ? 1 : null;
    if (axis !== null) { forwardFirst = a[axis] < b[axis]; break; }
  }
  return (branch.end === "start") === forwardFirst ? "a" : "b";
}

function extendPath(branch, initialPoints, nodes, excluded) {
  const points = initialPoints.map((p) => p.slice());
  const roadIds = [branch.road.id];
  const parts = [branch];
  let lastRoad = branch.road;
  // 각 원본 도로를 한 번만 방문한다. 끊긴 context 끝을 실제 막다른 길로 판정하지 않는다.
  while (points.length >= 2) {
    const end = points.at(-1), before = points.at(-2);
    const heading = headingToward(before, end);
    const node = nodes.get(pointKey(end));
    const next = (node?.branches ?? []).filter((candidate) => candidate.road.id !== lastRoad.id
      && !roadIds.includes(candidate.road.id) && !excluded.has(candidate.road.id))
      .map((candidate) => ({ ...candidate, turn: angleDelta(heading, headingToward(...orientedPoints(candidate).slice(0, 2))) }))
      .filter((candidate) => candidate.turn <= REVIEW.continuation_turn_deg)
      .sort((a, b) => a.turn - b.turn || a.road.id.localeCompare(b.road.id))[0];
    if (!next) break;
    points.push(...orientedPoints(next).slice(1).map((p) => p.slice()));
    roadIds.push(next.road.id);
    parts.push(next);
    lastRoad = next.road;
  }
  return parts;
}

// 연결 여부·가지 선택은 원본 GIS에서 결정하고, 렌더러와 같은 선형으로 시점을 만든다.
// 표시만 맞닿은 도로를 새로 연결하거나, 떨어진 표시 끝점 사이에 허구의 선을 만들지 않는다.
function displayedPath(branch, parts) {
  const points = branch.displayPoints.map((p) => p.slice()), roadIds = [branch.road.id];
  for (const part of parts.slice(1)) {
    const next = orientedPoints(part, true);
    if (!samePoint(points.at(-1), next[0])) break;
    points.push(...next.slice(1).map((p) => p.slice()));
    roadIds.push(part.road.id);
  }
  return { points, roadIds };
}

function pointAlong(points, meters) {
  let remaining = meters;
  for (let i = 0; i < points.length - 1; i++) {
    const length = distance(points[i], points[i + 1]);
    if (remaining <= length) return points[i].map((value, axis) => value + (points[i + 1][axis] - value) * remaining / length);
    remaining -= length;
  }
  return points.at(-1).slice();
}

// 지면상의 앞 중심선이 건물 외곽 안으로 들어가는 최초 거리만 검사한다.
// 높이·화각·가림을 포함한 실제 가시영역 검사나 관측 성능 보장은 아니다.
function frontClearance(position, target, checkLength, buildingCandidates) {
  const targetLength = distance(position, target);
  const end = position.map((value, axis) => value + (target[axis] - value) * checkLength / targetLength);
  const buildings = buildingCandidates(position, end);
  const ray = [end[0] - position[0], end[1] - position[1]];
  const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
  const hits = [0, 1];
  for (const building of buildings) for (const polygon of building.polygons ?? []) for (const ring of polygon) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      const edge = [b[0] - a[0], b[1] - a[1]], delta = [a[0] - position[0], a[1] - position[1]];
      const divisor = cross(ray, edge);
      if (divisor === 0) continue;
      const t = cross(delta, edge) / divisor, u = cross(delta, ray) / divisor;
      if (t > 0 && t < 1 && u >= 0 && u <= 1) hits.push(t);
    }
  }
  hits.sort((a, b) => a - b);
  for (let i = 0; i < hits.length - 1; i++) {
    const mid = (hits[i] + hits[i + 1]) / 2;
    const point = position.map((value, axis) => value + ray[axis] * mid);
    if (buildingIdsAt(point, buildings).length) return hits[i] * checkLength;
  }
  return checkLength;
}

function anchoredPose(path, position, buildingCandidates) {
  const lengths = path.slice(1).map((p, i) => distance(path[i], p));
  const total = lengths.reduce((a, b) => a + b, 0);
  const aimed = pointAlong(path, REVIEW.aim_distance_m);
  const targetFallback = samePoint(aimed, position);
  const target = targetFallback ? path.slice(1).find((point) => !samePoint(point, position)) : aimed;
  if (!target) fail("고정한 도로 중앙선 위치에서 바라볼 목표점이 없습니다.");
  const checkLength = Math.min(REVIEW.front_check_m, total + distance(position, path[0]));
  return { position: position.slice(), target_position: target.slice(), heading_deg: headingToward(position, target),
    entry_shift_m: 0, front_check_m: checkLength, front_clearance_m: frontClearance(position, target, checkLength, buildingCandidates),
    target_fallback: targetFallback };
}

/** 반환 Map은 표시 전용이다. 원본의 위치·null 광학값과 ScenePackage 계약은 바꾸지 않는다. */
export function deriveRoadDirections(cameras, site) {
  if (!Array.isArray(cameras)) fail("CCTV 지점 목록이 없습니다.");
  const { roads, nodes } = prepareRoads(site);
  const choosePlacement = createRoadPlacement(roads);
  const buildingCandidates = createBuildingCandidates(Array.isArray(site.buildings) ? site.buildings : []);
  const result = new Map();
  for (const camera of cameras) {
    if (typeof camera?.id !== "string" || !camera.id || result.has(camera.id) || !finitePoint(camera.position)) fail("CCTV ID 또는 위치가 잘못됐습니다.");
    const placement = choosePlacement(camera.position);
    const anchorRoad = roads.find((road) => road.id === placement.road_id);
    const projection = nearestProjection(placement.point, [anchorRoad]);
    // 표시 선의 연속 중복 꼭짓점을 정리한 배열에 맞춰 가지 절단 인덱스를 다시 구한다.
    // 배치 좌표 자체는 재계산 결과로 덮어쓰지 않는다.
    const displayProjection = { ...nearestProjection(placement.point, [anchorRoad], true), point: placement.point.slice() };
    const insideBuildings = buildingIdsAt(camera.position, buildingCandidates(camera.position));
    const junction = [...nodes.values()].filter((node) => node.branches.length >= 3
      && node.branches.some((branch) => branch.road.id === anchorRoad.id))
      .map((node) => ({ node, distance_m: distance(placement.point, node.point) }))
      .sort((a, b) => a.distance_m - b.distance_m || pointKey(a.node.point).localeCompare(pointKey(b.node.point)))[0];
    const useJunction = junction && junction.distance_m <= REVIEW.junction_radius_m;
    const grouped = new Set();
    const excluded = new Set();
    const trialPosition = placement.point.slice();
    const anchorBuildingIds = buildingIdsAt(trialPosition, buildingCandidates(trialPosition));
    const positionReason = placement.reason + (anchorBuildingIds.length
      ? " 표시 도로 중앙선과 건물 외곽이 겹칩니다. 위치는 추가 이동하지 않으며 자료 확인이 필요합니다." : "");
    let branches, connector = null;
    if (useJunction) {
      grouped.add(pointKey(junction.node.point));
      if (camera.id === GROUP_POLICY.site_id && camera.source_feature_index === GROUP_POLICY.source_feature_index) {
        connector = roads.find((road) => road.id === GROUP_POLICY.connector_road_id);
        const north = roads.find((road) => road.id === GROUP_POLICY.north_road_id);
        if (!connector || !north || ![connector.points[0], connector.points.at(-1)].some((p) => grouped.has(pointKey(p)))) {
          fail("지점의 두 교차부 연결도로가 바뀌었습니다. 도로 그룹 기준을 다시 확인해 주세요.");
        }
        for (const p of [connector.points[0], connector.points.at(-1)]) grouped.add(pointKey(p));
        if (![north.points[0], north.points.at(-1)].some((p) => grouped.has(pointKey(p)))) fail("주 북향 도로가 교차부 그룹에 연결되지 않았습니다.");
        excluded.add(connector.id);
      }
      branches = [...grouped].flatMap((key) => nodes.get(key).branches)
        .filter((branch) => !excluded.has(branch.road.id))
        .map((branch) => ({ ...branch, points: orientedPoints(branch), displayPoints: orientedPoints(branch, true) }));
    } else {
      const { road, edge_index: index, point } = projection;
      const { edge_index: displayIndex, point: displayPoint } = displayProjection;
      branches = [
        { road, end: "end", points: [point, ...road.points.slice(0, index + 1).reverse()],
          displayPoints: [displayPoint, ...road.displayPoints.slice(0, displayIndex + 1).reverse()] },
        { road, end: "start", points: [point, ...road.points.slice(index + 1)],
          displayPoints: [displayPoint, ...road.displayPoints.slice(displayIndex + 1)] },
      ].map((branch) => ({ ...branch,
        points: branch.points.filter((p, i) => i === 0 || !samePoint(p, branch.points[i - 1])),
        displayPoints: branch.displayPoints.filter((p, i) => i === 0 || !samePoint(p, branch.displayPoints[i - 1])),
      }))
        .filter((branch) => branch.displayPoints.length >= 2)
        .map((branch) => ({ ...branch, displayPoints: cleanPoints(branch.displayPoints, "표시 도로 방향") }));
    }
    const directions = branches.map((branch) => {
      const path = displayedPath(branch, extendPath(branch, branch.points, nodes, excluded));
      const pose = anchoredPose(path.points, trialPosition, buildingCandidates);
      const cardinal = CARDINALS[cardinalIndex(pose.heading_deg)];
      const entryMoved = !samePoint(pose.position, trialPosition);
      return {
        id: `${camera.id}:${branch.road.id}:${cardinal.key}`, label: `${cardinal.label} · ${branch.road.name || "이름 없는 도로"}`,
        heading_deg: pose.heading_deg, position: pose.position, source_road_ids: path.roadIds,
        position_reason: positionReason,
        evidence: { branch_key: branchKey(branch), entry_shift_m: pose.entry_shift_m, front_check_m: pose.front_check_m,
          front_clearance_m: pose.front_clearance_m, position_override: entryMoved,
          centerline_basis: "RENDERED_ROAD_CENTERLINE", target_position: pose.target_position,
          heading_basis: (branch.road.displayPoints !== branch.road.points ? "화면 표시 보정을 반영한 " : "")
            + (pose.target_fallback ? "짧은 순환 도로의 다음 외향 꼭짓점"
              : "도로 진행 방향 25m 앞 중심선 목표점(남은 길이가 짧으면 끝점)"),
          visibility_status: "PLANAR_CENTER_RAY_ONLY_NOT_FIELD_VISIBILITY" },
      };
    });
    const idCounts = new Map();
    for (const direction of directions) idCounts.set(direction.id, (idCounts.get(direction.id) ?? 0) + 1);
    for (const direction of directions) if (idCounts.get(direction.id) > 1) {
      direction.id += `:branch-${direction.evidence.branch_key}`;
    }
    // 북·동·남·서는 표시·정렬용이다. 방위가 같아도 외향 도로 가지를 합치지 않는다.
    directions.sort((a, b) => cardinalIndex(a.heading_deg) - cardinalIndex(b.heading_deg)
      || ((a.heading_deg + 45) % 360) - ((b.heading_deg + 45) % 360) || a.id.localeCompare(b.id));
    result.set(camera.id, {
      site_id: camera.id, trial_position: trialPosition, position_reason: positionReason, directions,
      evidence: { mode: connector ? "GROUPED_JUNCTION" : useJunction ? "NEAREST_JUNCTION" : "NEAREST_ROAD_PROJECTION",
        source_building_ids: insideBuildings, anchor_building_ids: anchorBuildingIds,
        anchor_road_id: anchorRoad.id, placement: placement.evidence,
        source_to_road_m: placement.distance_m, source_to_trial_m: distance(camera.position, trialPosition),
        grouped_node_count: grouped.size, connector_road_id: connector?.id ?? null,
        connector_length_m: connector ? connector.points.slice(1).reduce((sum, p, i) => sum + distance(p, connector.points[i]), 0) : null,
        excluded_road_ids: [...excluded], exclusion_reason: excluded.size
          ? "묶인 교차부 사이의 내부 연결도로만 제외하고, 바깥으로 갈라지는 도로 가지는 각각 표시합니다. 실제 촬영 방향은 현장 미확인입니다." : null,
        review_parameters: { ...REVIEW }, position_status: "VIRTUAL_ROAD_VIEW_NOT_INSTALLED_CCTV" },
    });
  }
  return result;
}
