/* 연결 도로의 끝단 폭을 표시에서 완만하게 잇는다. 원본 GIS 폭/판정 보정이 아니다. */
import { getRoadDisplayPoints, getRoadDisplayWidth, hasDisplayWidth } from "./road-width-review.js";

const EPS = 1e-8;
const ENDPOINT_TOLERANCE_M = 0.002; // 입력 좌표의 mm 반올림만 허용한다.
// 서로 거의 일직선인 양 끝 이웃이 모두 확인되고, 연결선보다 폭이 큰 과대 띠만 처리한다.
// 이 보수적인 표시 조건은 실제 도로 폭/광장 여부를 판정하는 기준이 아니다.
const ALIGNMENT_COS = Math.cos(10 * Math.PI / 180);
const EXCESS_WIDTH_RATIO = 1.5;
const MIN_WIDTH_STEP_M = 0.04; // mm 반올림 차이에는 새 면을 만들지 않는다.
const MAX_JOIN_GAP_M = 1; // 같은 원본 노드의 표시 끝점에만 허용하는 짧은 연결.
const delta = (a, b) => [b[0] - a[0], b[1] - a[1]];
const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const distance = (a, b) => Math.hypot(...delta(a, b));
const finitePoint = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const area = (ring) => Math.abs(ring.reduce((sum, a, i) => sum + cross(a, ring[(i + 1) % ring.length]), 0)) / 2;
const side = (p, a, b) => cross(delta(a, b), delta(a, p));

function ends(points) {
  return [points, [...points].reverse()].map((sequence) => {
    const point = sequence[0], next = sequence.find((p) => distance(point, p) > EPS);
    if (!next) return null;
    const direction = delta(point, next), length = Math.hypot(...direction);
    return { point, tangent: direction.map((value) => value / length) };
  });
}

function prepare(road) {
  const width = getRoadDisplayWidth(road), points = getRoadDisplayPoints(road);
  if (!hasDisplayWidth(width) || !Number.isFinite(width.width_m) || width.width_m <= 0
      || !Array.isArray(points) || points.length < 2 || !points.every(finitePoint)
      || distance(points[0], points.at(-1)) <= EPS) return null;
  const endpoints = ends(points);
  if (endpoints.some((end) => !end)) return null;
  return { road, width, points, endpoints,
    length: points.slice(1).reduce((sum, point, i) => sum + distance(points[i], point), 0) };
}

// 실제 거리·각도 판정은 아래 기존 루프에 남기고, 닿을 수 없는 끝점만 제외한다.
// 표시 끝점과 원본 끝점은 별도 색인한다. 표시 보정으로 벌어진 같은 원본 노드도 유지한다.
function createEndpointCandidates(prepared) {
  const displayed = [], original = [];
  prepared.forEach((entry, order) => {
    entry.endpoints.forEach((endpoint, index) => {
      displayed.push({ point: endpoint.point, entry, order });
      const point = originalEndpoint(entry, index);
      if (point) original.push({ point, entry, order });
    });
  });
  const sort = (items) => items.sort((a, b) => a.point[0] - b.point[0] || a.order - b.order);
  sort(displayed); sort(original);
  return (point, origin = null) => {
    const found = new Map();
    const collect = (items, target) => {
      // bbox는 기존 2mm 거리 판정의 상위 집합일 뿐 새 연결 허용치가 아니다.
      const tolerance = ENDPOINT_TOLERANCE_M + EPS;
      const minX = target[0] - tolerance, maxX = target[0] + tolerance;
      let low = 0, high = items.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (items[middle].point[0] < minX) low = middle + 1;
        else high = middle;
      }
      for (let i = low; i < items.length && items[i].point[0] <= maxX; i++) {
        const item = items[i];
        if (Math.abs(item.point[1] - target[1]) <= tolerance) found.set(item.order, item.entry);
      }
    };
    collect(displayed, point);
    if (origin) collect(original, origin);
    // 원래 prepared 순서와 양 끝점 검사 순서를 보존한다. 같은 entry는 한 번만 반환한다.
    return [...found].sort(([a], [b]) => a - b).map(([, entry]) => entry);
  };
}

function alignedNeighbour(entry, endpoint, candidatesAt) {
  const candidates = [];
  for (const other of candidatesAt(endpoint.point)) {
    if (other === entry) continue;
    for (const end of other.endpoints) {
      if (distance(endpoint.point, end.point) <= ENDPOINT_TOLERANCE_M
          && dot(endpoint.tangent, end.tangent) <= -ALIGNMENT_COS) candidates.push({ ...end, entry: other });
    }
  }
  // 갈림길에서 방향이 비슷한 두 도로를 임의로 하나 선택하지 않는다.
  return candidates.length === 1 ? candidates[0] : null;
}

function hull(points) {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const chain = (sequence) => {
    const output = [];
    for (const p of sequence) {
      while (output.length > 1 && cross(delta(output.at(-2), output.at(-1)), delta(output.at(-1), p)) <= EPS) output.pop();
      output.push(p);
    }
    return output;
  };
  return [...chain(sorted).slice(0, -1), ...chain([...sorted].reverse()).slice(0, -1)];
}

function clean(ring) {
  const result = ring.filter((p, i) => !i || distance(p, ring[i - 1]) > EPS);
  if (result.length > 1 && distance(result[0], result.at(-1)) <= EPS) result.pop();
  return result;
}

// 볼록 접속 통로와 기존 면의 교집합. 통로 자체를 도로로 추가하지 않는다.
function clip(ring, corridor) {
  let output = clean(ring);
  for (let i = 0; i < corridor.length && output.length; i++) {
    const a = corridor[i], b = corridor[(i + 1) % corridor.length], input = output;
    output = [];
    for (let j = 0; j < input.length; j++) {
      const p = input[j], q = input[(j + 1) % input.length], ps = side(p, a, b), qs = side(q, a, b);
      const insideP = ps >= -EPS, insideQ = qs >= -EPS;
      if (insideP) output.push(p);
      if (insideP !== insideQ) {
        const t = ps / (ps - qs);
        output.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
      }
    }
    output = clean(output);
  }
  return output;
}

function simple(ring) {
  // 불연속 교집합을 한 고리로 잇게 되는 경우에는 원래 표시를 유지한다.
  const onSegment = (p, a, b) => Math.abs(side(p, a, b)) <= EPS
    && p[0] >= Math.min(a[0], b[0]) - EPS && p[0] <= Math.max(a[0], b[0]) + EPS
    && p[1] >= Math.min(a[1], b[1]) - EPS && p[1] <= Math.max(a[1], b[1]) + EPS;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    for (let j = i + 2; j < ring.length; j++) {
      if (i === 0 && j === ring.length - 1) continue;
      const c = ring[j], d = ring[(j + 1) % ring.length];
      if (side(c, a, b) * side(d, a, b) < -EPS && side(a, c, d) * side(b, c, d) < -EPS) return false;
      // 서로 떨어진 조각을 clip 선을 따라 왕복 연결한 중복 변/접점도 허용하지 않는다.
      if (onSegment(a, c, d) || onSegment(b, c, d) || onSegment(c, a, b) || onSegment(d, a, b)) return false;
    }
  }
  return true;
}

function capOf(entry, endpoint, ring) {
  const normal = [-endpoint.tangent[1], endpoint.tangent[0]];
  const cap = ring.filter((p) => Math.abs(dot(delta(endpoint.point, p), endpoint.tangent)) <= ENDPOINT_TOLERANCE_M
    && distance(endpoint.point, p) <= entry.width.width_m / 2 + ENDPOINT_TOLERANCE_M);
  if (cap.length < 2) return null;
  cap.sort((a, b) => dot(delta(endpoint.point, a), normal) - dot(delta(endpoint.point, b), normal));
  const low = cap[0], high = cap.at(-1), lowOffset = dot(delta(endpoint.point, low), normal), highOffset = dot(delta(endpoint.point, high), normal);
  if (lowOffset >= -EPS || highOffset <= EPS) return null;
  return { low, high, normal, lowOffset, highOffset, width: highOffset - lowOffset };
}

function simpleRing(entry) {
  if (entry.width.polygons?.length !== 1 || entry.width.polygons[0]?.length !== 1) return null;
  const ring = entry.width.polygons[0][0];
  return Array.isArray(ring) && ring.length >= 3 && ring.every(finitePoint) && simple(clean(ring)) ? clean(ring) : null;
}

function stabiliseShortEndTangents(entry) {
  const ring = simpleRing(entry);
  if (!ring) return entry;
  const endpoints = entry.endpoints.map((endpoint, index) => {
    const sequence = index ? [...entry.points].reverse() : entry.points;
    const next = sequence.find((p) => distance(endpoint.point, p) > EPS);
    if (!next || distance(endpoint.point, next) >= 0.1) return endpoint;
    // 수 mm 중심선의 반올림 방향 대신 실제 끝점을 가로지르는 긴 끝단 변을 쓴다.
    // 노드를 가로지르지 않는 옆 변이나 방향이 다른 면을 추측해서 선택하지 않는다.
    const caps = [];
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length], edge = delta(a, b), length = Math.hypot(...edge);
      if (length < entry.width.width_m / 4 || length > entry.width.width_m + 0.004) continue;
      const relative = delta(a, endpoint.point), position = dot(relative, edge) / (length * length);
      if (position <= 0 || position >= 1 || Math.abs(cross(edge, relative)) / length > ENDPOINT_TOLERANCE_M) continue;
      let tangent = [-edge[1] / length, edge[0] / length];
      if (dot(tangent, endpoint.tangent) < 0) tangent = tangent.map((n) => -n);
      if (dot(tangent, endpoint.tangent) >= ALIGNMENT_COS) caps.push(tangent);
    }
    return caps.length === 1 ? { ...endpoint, tangent: caps[0] } : endpoint;
  });
  return { ...entry, endpoints };
}

function originalEndpoint(entry, index) {
  const points = entry.road.points;
  return Array.isArray(points) && points.length >= 2 && finitePoint(points[index ? points.length - 1 : 0])
    ? points[index ? points.length - 1 : 0] : null;
}

function continuation(entry, index, candidatesAt) {
  const endpoint = entry.endpoints[index], origin = originalEndpoint(entry, index), candidates = [];
  for (const other of candidatesAt(endpoint.point, origin)) {
    if (other === entry) continue;
    other.endpoints.forEach((end, otherIndex) => {
      const gap = distance(endpoint.point, end.point), otherOrigin = originalEndpoint(other, otherIndex);
      const sharedNode = gap <= ENDPOINT_TOLERANCE_M;
      const sharedSourceNode = origin && otherOrigin && distance(origin, otherOrigin) <= ENDPOINT_TOLERANCE_M
        && gap <= Math.min(MAX_JOIN_GAP_M, Math.min(entry.width.width_m, other.width.width_m) / 4);
      if ((sharedNode || sharedSourceNode) && dot(endpoint.tangent, end.tangent) <= -ALIGNMENT_COS) {
        candidates.push({ entry: other, endpoint: end, index: otherIndex, gap });
      }
    });
  }
  return candidates.length === 1 ? candidates[0] : null;
}

function straightReach(entry, index) {
  const points = index ? [...entry.points].reverse() : entry.points, endpoint = entry.endpoints[index];
  let reach = 0;
  for (let i = 1; i < points.length; i++) {
    const direction = delta(points[i - 1], points[i]), length = Math.hypot(...direction);
    if (length <= EPS) continue;
    if (dot(direction.map((v) => v / length), endpoint.tangent) < ALIGNMENT_COS) break;
    reach += length;
  }
  return reach;
}

function pointInRing(p, ring) {
  let inside = false;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length], edge = delta(a, b), relative = delta(a, p);
    const length = Math.hypot(...edge);
    if (Math.abs(cross(edge, relative)) <= ENDPOINT_TOLERANCE_M * length
        && dot(relative, edge) >= -ENDPOINT_TOLERANCE_M * length
        && dot(relative, edge) <= length * length + ENDPOINT_TOLERANCE_M * length) return true;
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < a[0] + (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1])) inside = !inside;
  }
  return inside;
}

function edgeInsideRings(a, b, rings) {
  const direction = delta(a, b), squared = dot(direction, direction), cuts = [0, 1];
  if (squared <= EPS) return true;
  for (const ring of rings) for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length], edge = delta(p, q), relative = delta(a, p), determinant = cross(direction, edge);
    if (Math.abs(determinant) <= EPS) {
      if (Math.abs(cross(relative, direction)) <= EPS) {
        for (const vertex of [p, q]) cuts.push(Math.max(0, Math.min(1, dot(delta(a, vertex), direction) / squared)));
      }
      continue;
    }
    const t = cross(relative, edge) / determinant, u = cross(relative, direction) / determinant;
    if (t > EPS && t < 1 - EPS && u >= -EPS && u <= 1 + EPS) cuts.push(t);
  }
  cuts.sort((x, y) => x - y);
  return cuts.slice(1).every((to, i) => {
    const t = (cuts[i] + to) / 2, point = [a[0] + direction[0] * t, a[1] + direction[1] * t];
    return rings.some((ring) => pointInRing(point, ring));
  });
}

// 전역 반평면으로 자르면 굽은 도로의 먼 부분까지 없어질 수 있다. 끝단의 짧은
// 직선 구간에만 꼭짓점을 삽입하고 폭을 바꿔 나머지 면은 정확히 보존한다.
function taperRing(ring, endpoint, cap, targetCap, length) {
  const measure = (p) => dot(delta(endpoint.point, p), endpoint.tangent);
  const targets = [targetCap.low, targetCap.high].sort((a, b) => dot(delta(endpoint.point, a), cap.normal) - dot(delta(endpoint.point, b), cap.normal));
  const levels = [0, length / 4, length / 2, length * 3 / 4, length], split = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length], from = measure(a), to = measure(b);
    split.push(a);
    if (Math.abs(to - from) <= EPS) continue;
    const times = levels.map((level) => (level - from) / (to - from)).filter((t) => t > EPS && t < 1 - EPS).sort((x, y) => x - y);
    for (const t of times) split.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }
  return clean(split.map((p) => {
    const along = measure(p);
    if (along < -ENDPOINT_TOLERANCE_M || along >= length) return p;
    const across = dot(delta(endpoint.point, p), cap.normal);
    if (across < cap.lowOffset - ENDPOINT_TOLERANCE_M || across > cap.highOffset + ENDPOINT_TOLERANCE_M) return p;
    const t = Math.max(0, Math.min(1, along / length));
    const blend = 1 - t * t * (3 - 2 * t), amount = (across - cap.lowOffset) / cap.width;
    const source = [cap.low[0] + (cap.high[0] - cap.low[0]) * amount, cap.low[1] + (cap.high[1] - cap.low[1]) * amount];
    const target = [targets[0][0] + (targets[1][0] - targets[0][0]) * amount, targets[0][1] + (targets[1][1] - targets[0][1]) * amount];
    return [p[0] + (target[0] - source[0]) * blend, p[1] + (target[1] - source[1]) * blend];
  }));
}

function taperConnections(roads) {
  const prepared = roads.map(prepare).filter(Boolean).map(stabiliseShortEndTangents), changed = new Map(), adjustments = [];
  const candidatesAt = createEndpointCandidates(prepared);
  for (const entry of prepared) {
    if (entry.road.width_review || entry.road.junction_display) continue;
    let ring = simpleRing(entry);
    if (!ring) continue;
    const joins = [], originalArea = area(ring);
    for (let index = 0; index < 2; index++) {
      const neighbour = continuation(entry, index, candidatesAt);
      if (!neighbour || continuation(neighbour.entry, neighbour.index, candidatesAt)?.entry !== entry) continue;
      const neighbourRing = simpleRing(neighbour.entry), endpoint = entry.endpoints[index];
      if (!neighbourRing) continue;
      const cap = capOf(entry, endpoint, ring), target = capOf(neighbour.entry, neighbour.endpoint, neighbourRing);
      if (!cap || !target) continue;
      const targetSpan = Math.abs(dot(delta(target.low, target.high), cap.normal));
      const widthStep = cap.width - targetSpan;
      const shortGap = neighbour.gap > ENDPOINT_TOLERANCE_M && cap.width >= targetSpan - MIN_WIDTH_STEP_M;
      if (widthStep < MIN_WIDTH_STEP_M && !shortGap) continue;
      if (cap.width < target.width - MIN_WIDTH_STEP_M) continue;
      if (Math.abs(cap.width - target.width) < MIN_WIDTH_STEP_M && !shortGap
          && String(entry.road.id) > String(neighbour.entry.road.id)) continue;
      const length = Math.min(entry.length * 0.4, straightReach(entry, index), Math.max(4, cap.width, (cap.width - target.width) * 2));
      if (length < 0.5) continue;
      const result = taperRing(ring, endpoint, cap, target, length);
      const allowedAddedArea = shortGap ? neighbour.gap * Math.max(cap.width, target.width) : 0;
      if (result.length < 3 || !simple(result) || area(result) <= EPS || area(result) > area(ring) + allowedAddedArea + EPS) continue;
      // 기존 면과 확인된 끝단 두 개 사이의 작은 접속 쐐기 안에서만 다듬는다.
      // 오목면의 먼 부분을 덧칠하거나 연결 근거 없는 분리면을 잇지 않는다.
      const bridge = hull([cap.low, cap.high, target.low, target.high]);
      const allowedRings = [ring, neighbourRing, ...(bridge.length >= 3 ? [bridge] : [])];
      const safe = result.every((a, i) => edgeInsideRings(a, result[(i + 1) % result.length], allowedRings));
      if (!safe) continue;
      ring = result;
      joins.push({ neighbourId: neighbour.entry.road.id, endpointIndex: index, fromWidthM: cap.width,
        joinWidthM: target.width, transitionLengthM: length, displayGapM: neighbour.gap });
    }
    if (!joins.length) continue;
    const adjustment = { id: entry.road.id, sourceId: entry.road.source_id, kind: "CONTINUOUS_WIDTH_TRANSITION",
      status: "DISPLAY_ONLY", sourceWidthM: entry.width.width_m, neighbourIds: joins.map((join) => join.neighbourId),
      joins, removedAreaM2: originalArea - area(ring) };
    changed.set(entry.road, { ...entry.road, width_display: { ...entry.width, polygons: [[[...ring.map((p) => [...p]), [...ring[0]]]]] }, junction_display: adjustment });
    adjustments.push(adjustment);
  }
  return { roads: roads.map((road) => changed.get(road) ?? road), adjustments };
}

/**
 * { roads, adjustments } 반환. 바뀐 도로의 표시 면만 독립 복사하며 width_m/points/출처는 보존한다.
 * 과대 연결 띠를 먼저 정리하고, 확인된 같은 노드의 연속 도로는 넓은 쪽 끝단을 완만하게 줄인다.
 * 보정 검토 도로, 분리된 면, 구멍, 실제 연결이 없는 교차/T 가지는 그대로 둔다.
 * 소비자는 roads를 외관 렌더링에만 사용하고 원본 데이터 모드/폭 판정에는 사용하지 않는다.
 */
export function buildRoadJunctionDisplay(roads) {
  if (!Array.isArray(roads)) throw new Error("도로 접속 표시 오류: 도로 목록이 필요합니다.");
  const prepared = roads.map(prepare).filter(Boolean), changed = new Map(), adjustments = [];
  const candidatesAt = createEndpointCandidates(prepared);
  for (const entry of prepared) {
    const { road, width, points, endpoints, length } = entry;
    if (road.width_review || length >= width.width_m || width.polygons?.length !== 1
        || width.polygons[0]?.length !== 1) continue;
    const ring = width.polygons[0][0];
    if (!Array.isArray(ring) || ring.length < 3 || !ring.every(finitePoint) || !simple(clean(ring))) continue;
    const neighbours = endpoints.map((endpoint) => alignedNeighbour(entry, endpoint, candidatesAt));
    if (neighbours.some((neighbour) => !neighbour) || neighbours[0].entry === neighbours[1].entry) continue;
    const neighbourWidths = neighbours.map((neighbour) => neighbour.entry.width.width_m);
    if (width.width_m < Math.max(...neighbourWidths) * EXCESS_WIDTH_RATIO) continue;
    const corridor = hull(neighbours.flatMap(({ point, tangent, entry: neighbour }) => {
      const normal = [-tangent[1] * neighbour.width.width_m / 2, tangent[0] * neighbour.width.width_m / 2];
      return [[point[0] + normal[0], point[1] + normal[1]], [point[0] - normal[0], point[1] - normal[1]]];
    }));
    if (corridor.length !== 4 || points.some((p) => corridor.some((a, i) => side(p, a, corridor[(i + 1) % corridor.length]) < -EPS))) continue;
    const result = clip(ring, corridor), beforeArea = area(ring), afterArea = area(result);
    if (result.length < 3 || !simple(result) || afterArea <= EPS || afterArea >= beforeArea - EPS) continue;
    const adjustment = { id: road.id, sourceId: road.source_id, kind: "SHORT_WIDE_CONNECTOR_TRIM",
      status: "DISPLAY_ONLY", sourceWidthM: width.width_m,
      neighbourIds: neighbours.map((neighbour) => neighbour.entry.road.id), neighbourWidthsM: neighbourWidths,
      removedAreaM2: beforeArea - afterArea };
    const polygons = [[[...result.map((p) => [...p]), [...result[0]]]]];
    changed.set(road, { ...road, width_display: { ...width, polygons }, junction_display: adjustment });
    adjustments.push(adjustment);
  }
  const transitions = taperConnections(roads.map((road) => changed.get(road) ?? road));
  return { roads: transitions.roads, adjustments: [...adjustments, ...transitions.adjustments] };
}
