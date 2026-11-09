/* Fire-Lane · 출발 → 도착 경로 표시
   ════════════════════════════════════════════════════════════
   ★ 이것은 정식 내비게이션이 아니다. PLAN #1(일방통행·회전제한 그래프
     투입)·#2(차량 제약 비용함수 재구현)은 이가연 담당으로 남아 있다.
     발행 통행 조건 또는 명시적으로 전달한 폭 평가 정책으로 경로를 계산한다.
     화면의 폭 비교는 정식 현장 통행 판정을 대신하지 않는다.

   ★ 명시적 edgePolicy가 없는 기존 호출의 차량 통행 허용·단일 경로 비용은
     `web/data/route_vehicle.json`이
     정본이다(seg/vehicle.py `edge_cost` → processed/route_vehicle.csv →
     publish_web.py). 여기서는 발행된 passable·cost를 그대로 읽는다.

         통행 불가(blocked)        passable=0 → 그래프에서 뺀다
         필요폭 미만 · 회전 불가    같음

     현재 생성 규칙은 폭 여유 0~0.3m 노랑 ×2, 초록 ×1, 폭 모름 회색 ×5다.
     기존 발행 비용은 재생성 전까지 이전 값이며 화면이 새 배수를 덧씌우지 않는다.
     상태 가중치는 주행시간이나 위험 확률의 배수가 아니다.

     기준 차량은 대장의 **중형펌프차**(전폭 2.5m + 여유 0.5m = 통과선 3.0m,
     `web/data/vehicle_spec.json`)다.
   ★ 정책을 전달하지 않은 기존 두 후보는 같은 허용 그래프와 도로 종점을 공유한다.
     빠른 경로는 거리 최단, 안전 경로는 비초록 거리 우선·전체 거리 차순의
     사전식 Dijkstra다. 시간 자료나 새 통행 판정을 만들지 않는다.
   ★ 기존 대장 경로에서 패널의 「기준 차량」 선택은 통행 조건·비용에 반영되지 않는다.
     선택 차량을 적용하는 기본 GIS는 아래 edgePolicy를 명시적으로 전달하고
     발행 정본과 별개인 비교값을 사용한다. 화면에는 적용 기준을 함께 적는다.

   ★ 반영되지 않은 것도 화면에 적는다 — 일방통행 · 회전제한 · 실시간 통제.
     그래프는 무방향이다. `route_vehicle.json` 자체가 무방향 그래프에서
     나온 값이라 여기서 방향을 지어낼 근거가 없다.

   ★ 막힌 구간으로 우회하지 않는다. 파이프라인이 2026-08-24 에 같은 결정을
     했다(segments.py 주석) — 막힌 엣지를 빼고 돌리고, 도달하지 못하면
     그것이 사실이다. 여기서도 못 찾으면 사유를 적는다.

   ★ 시설 위치와 도로상의 출발·도착을 분리한다. 직접 지정한 도로 지점이
     없으면 최근접 도로 연결 후보를 쓴다. 도로 밖 접근은 미확인으로 따로
     표시하며 도로 경로의 거리·비용에는 넣지 않는다(DECISIONS §147).
     자동 후보의 도로가 차단되면 그 차단 도로들과 연결된 입구까지만
     경로를 제안한다. 무관한 옆 도로로 이동시키지 않는다(§148).
   ★ 도로 중간에 임시 노드를 넣고 누적 형상 길이 비율로 정본 길이·비용을
     나눈다. GIS 원본·전체 그래프는 수정하지 않는다.
   ★ 명시적 edgePolicy가 있으면 현재 차량·사진·사람 판단으로 복사본을 평가한다.
     두 후보 모두 평가된 허용 그래프를 쓰며 빠른 경로는 거리 최소,
     안전 경로는 평가 비용 합 최소다. 옵션 없는 호출은 위 기존 규칙을 유지한다.
     이 경우의 비용은 vehicle-width-demo로 구분하고, 정본·기본 경로와
     독립인 그래프를 만든다. 기존 비용이나 통행 허용 가정을 자동 상속하지 않는다.
   ════════════════════════════════════════════════════════════ */
import { S } from "../state.js";
import { segColor } from "../layers/segments.js";
import { composeApartmentGraph, evidenceRoadId } from "../apartment-candidates.js";
import { sharedVertexCuts } from "../route-junctions.js";

/* 정본은 src/firelane/seg/params.py 의 NODE_TOL. 여기 값은 그 사본이며
   바뀌면 같이 고쳐야 한다(같은 위상을 만들기 위한 값이다). */
const NODE_TOL = 0.5;
const EPS = 1e-6;      // 부동소수점 비교용 m. 통행·접근 허용 거리 아님
const EMPTY = { type:"FeatureCollection", features:[] };

let GRAPH = null;      // {pts, adj} — 처음 쓸 때 만든다
let RV = null;         // route_vehicle.json (없으면 거리 기준으로 떨어진다)

/* ── 좌표 도우미 ─────────────────────────────────────────────
   동명동 1km 안에서만 쓰므로 위도 상수를 고정한 등거리 근사로 충분하다.
   경로 거리는 이 값이 아니라 구간의 length_m(파이프라인 산출)을 더해서 낸다. */
const LAT0 = 35.151;
const MPD_LAT = 111320;
const MPD_LNG = 111320 * Math.cos(LAT0 * Math.PI / 180);
const mdist = (a, b) => {
  const dx = (a[0] - b[0]) * MPD_LNG, dy = (a[1] - b[1]) * MPD_LAT;
  return Math.sqrt(dx*dx + dy*dy);
};
const validPoint = c => Array.isArray(c) && c.length >= 2 && c.slice(0, 2).every(Number.isFinite);
const graph = (...places) => {
  const complexIds = [...new Set(places.map(p => p?.complexId).filter(Boolean))].sort();
  const key = complexIds.join("|");
  return GRAPH && GRAPH.originalFeatures === S.DATA?.segRaw && GRAPH.bundle === S.DATA?.apartments
    && GRAPH.apartmentKey === key ? GRAPH : (GRAPH = buildGraph({complexIds}));
};

/* 지도에서 도로 지점을 직접 고를 때도 같은 투영을 쓴다. 최근접 도로가
   차단되어 있더라도 통행 가능한 옆 도로로 자동 이동시키지 않는다. */
export function projectRoadPoint(c){
  if(!validPoint(c)) return null;
  const g = graph(S.od?.from, S.od?.to);
  if(g.invalidGeometry) return null;
  return nearestOnRoad(g, c)?.coordinate || null;
}

/* ── 그래프 ──────────────────────────────────────────────────
   측정 구간 안의 공유 정점도 경로 접속으로 복원한다. 측정 단위와 판정은
   그대로 두고 경로 간선만 나누며 끝점 접합은 기존 0.5m 기준을 유지한다.
   차단선도 edges에 남겨 위치 대조에 사용하지만 탐색 간선에는 넣지 않는다.
   그래야 차단선 위의 입력을 옆 통행 가능 도로로 옮기는 오류를 막는다. */
function buildGraph({ distanceOnly = false, scenario = null, edgePolicy = null, complexIds = [] } = {}){
  const originals = (S.DATA && S.DATA.segRaw) || [];
  const composed = composeApartmentGraph(originals, RV, S.DATA?.apartments, complexIds);
  const routeVehicle = composed.costs;
  // 명시적 정책은 복사본만 평가한다. 정책 없는 기존 호출은 정본 판정·비용을 쓴다.
  const feats = edgePolicy ? composed.features.map(f => ({ ...f, properties:{ ...f.properties } })) : composed.features;
  const junctionCuts = sharedVertexCuts(feats);
  const pts = [], cells = new Map(), adj = new Map(), edges = [];
  const cx = c => Math.round(c[0] * MPD_LNG / NODE_TOL);
  const cy = c => Math.round(c[1] * MPD_LAT / NODE_TOL);

  const nodeOf = c => {
    const x = cx(c), y = cy(c);
    for(let i = -1; i <= 1; i++) for(let j = -1; j <= 1; j++){
      const bucket = cells.get(`${x+i},${y+j}`);
      if(!bucket) continue;
      for(const n of bucket) if(mdist(pts[n], c) <= NODE_TOL) return n;
    }
    const n = pts.push(c) - 1;
    const k = `${x},${y}`;
    if(!cells.has(k)) cells.set(k, []);
    cells.get(k).push(n);
    return n;
  };
  const link = (a, b, edge, start, end) => {
    if(!adj.has(a)) adj.set(a, []);
    adj.get(a).push({ to:b, cost:edge.cost, edge, start, end });
  };

  let blocked = 0, noCost = 0, invalidGeometry = false;
  feats.forEach((f, fi) => {
    const co = f.geometry && f.geometry.coordinates;
    // 현재 발행물은 LineString이다. 미지원 형상을 첫 조각으로 잘라 쓰지 않는다.
    if(f.geometry?.type !== "LineString" || !co || co.length < 2 ||
       co.some(c => !Array.isArray(c) || c.length < 2 || !c.slice(0, 2).every(Number.isFinite))){
      invalidGeometry = true; return;
    }
    const cumulative = [0];
    for(let i = 1; i < co.length; i++) cumulative.push(cumulative[i-1] + mdist(co[i-1], co[i]));
    const total = cumulative[cumulative.length-1];
    if(!(total > EPS)){ invalidGeometry = true; return; }
    const p = f.properties || {};
    const rv = routeVehicle && routeVehicle[p.seg_uid];
    const meters = Number.isFinite(p.length_m) && p.length_m > 0 ? p.length_m : total;
    const opened = Boolean(scenario?.openedUids.has(p.seg_uid));
    const scenarioBlocked = Boolean(scenario?.blockedUids.has(p.seg_uid));
    let denied = !distanceOnly && (scenarioBlocked ||
      (!opened && (p.verdict === "blocked" || rv?.passable === 0)));
    // 발행물 전체가 없을 때만 명시된 거리 모드다. 일부 키 누락은 비용 혼합 금지.
    // 발표 가정은 별도 그래프에서만 적용한다. 통행 허용은 폭 측정값을 만들지 않는다.
    let cost = distanceOnly || opened ? meters : p.kind === "apartment_candidate" || RV ? rv?.cost : (p.length_m || total);
    if(edgePolicy){
      // blocked/opened는 가정 입력일 뿐이다. 차량별 시험 정책이 폭 부족과
      // 가정의 우선순위를 함께 판단하며 기존 opened 무조건 허용을 상속하지 않는다.
      const roadId = evidenceRoadId(composed,p);
      const evaluated = edgePolicy({ ...p }, { meters, blocked:scenarioBlocked, opened,
        ...(roadId !== p.seg_uid ? {evidenceRoadId:roadId} : {}) });
      denied = evaluated?.denied === true;
      cost = typeof evaluated?.denied === "boolean" ? evaluated.cost : null;
      Object.assign(p, demoProperties(evaluated?.properties));
    }
    const allowed = !denied && (edgePolicy || distanceOnly || opened || !RV || rv?.passable === 1)
      && Number.isFinite(cost) && cost > 0;
    if(!rv) noCost++;
    if(denied) blocked++;
    const cuts = junctionCuts[fi];
    for(let i = 1; i < cuts.length; i++){
      const start = cuts[i-1], end = cuts[i], partTotal = cumulative[end]-cumulative[start];
      // 반복 좌표는 새 거리나 비용을 만들지 않는다.
      if(!(partTotal > 0)) continue;
      const partCo = co.slice(start, end+1), ratio = partTotal/total;
      const edge = { fi, co:partCo,
        cumulative:cumulative.slice(start, end+1).map(value => value-cumulative[start]),
        total:partTotal, cost:Number.isFinite(cost) ? cost*ratio : cost,
        denied, allowed, meters:meters*ratio };
      edges.push(edge);
      if(!allowed) continue;
      const a = nodeOf(partCo[0]), b = nodeOf(partCo.at(-1));
      edge.a = a; edge.b = b;
      link(a, b, edge, 0, partTotal); link(b, a, edge, partTotal, 0);
    }
  });
  /* 통행 가능한 그래프를 먼저 고정한다. 차단 끝점을 먼저 넣으면 근처의
     서로 다른 통행 가능 노드가 차단점 하나를 통해 합쳐질 수 있다.
     아래 인접표는 입구 탐색용이며 차량 탐색 인접표에는 넣지 않는다. */
  const deniedAdj = new Map(), entranceNodes = new Set();
  for(const edge of edges.filter(e => e.denied)){
    edge.a = nodeOf(edge.co[0]); edge.b = nodeOf(edge.co.at(-1));
    for(const [a, b, start, end] of [[edge.a, edge.b, 0, edge.total], [edge.b, edge.a, edge.total, 0]]){
      if(!deniedAdj.has(a)) deniedAdj.set(a, []);
      deniedAdj.get(a).push({ to:b, edge, start, end, cost:edge.meters });
      if(adj.has(a)) entranceNodes.add(a);
    }
  }
  /* 연결 요소는 실패 사유용이다. 연결 요소를 바꿔 입력점을 이동시키지 않는다. */
  const comp = new Int32Array(pts.length).fill(-1);
  let nc = 0;
  for(let i = 0; i < pts.length; i++){
    if(comp[i] !== -1) continue;
    const stack = [i]; comp[i] = nc;
    while(stack.length){
      const u = stack.pop();
      for(const e of (adj.get(u) || [])) if(comp[e.to] === -1){ comp[e.to] = nc; stack.push(e.to); }
    }
    nc++;
  }
  const assumed = scenario && (scenario.blockedUids.size || scenario.openedUids.size);
  const costFromLedger = !composed.candidateCount && !edgePolicy && !distanceOnly && !assumed && RV != null && noCost === 0;
  return { pts, adj, deniedAdj, entranceNodes, edges, comp, parts:nc, blocked, invalidGeometry, features:feats,
    originalFeatures:originals, bundle:S.DATA?.apartments, apartmentKey:complexIds.slice().sort().join("|"),
    apartmentError:composed.error, splitParents:composed.splitParents,
    costFromLedger, costMode:edgePolicy ? "vehicle-width-demo" : distanceOnly ? "distance" : assumed ? "presentation-scenario"
      : composed.candidateCount ? "apartment-candidate" : RV ? "vehicle-ledger" : "distance-fallback" };
}

// 발표용 추가 정보만 허용한다. 콜백이 정본 verdict·폭·길이·식별자를
// 반환하더라도 원본 속성이나 부분 경로의 길이를 덮지 않는다.
function demoProperties(properties){
  if(!properties || typeof properties !== "object" || Array.isArray(properties)) return {};
  return Object.fromEntries(Object.entries(properties).filter(([key]) => key.startsWith("demo_")));
}

/* 선의 각 직선 조각에 수직 투영한다. 굽은 도로의 위치는 누적길이로 보존한다.
   각 입력의 최근접 선은 상대 지점이나 연결성에 영향받지 않는다. */
function nearestOnRoad(g, c){
  let best = null;
  for(const edge of g.edges){
    for(let i = 1; i < edge.co.length; i++){
      const a = edge.co[i-1], b = edge.co[i];
      const dx = (b[0]-a[0])*MPD_LNG, dy = (b[1]-a[1])*MPD_LAT;
      const square = dx*dx + dy*dy;
      if(square <= EPS*EPS) continue;
      const t = Math.max(0, Math.min(1,
        (((c[0]-a[0])*MPD_LNG)*dx + ((c[1]-a[1])*MPD_LAT)*dy) / square));
      const coordinate = [a[0]+t*(b[0]-a[0]), a[1]+t*(b[1]-a[1])];
      const dist = mdist(c, coordinate);
      // 같은 거리의 공유 교차점에서만 통행 가능한 쪽을 택한다. 옆 도로 재탐색은 아니다.
      if(!best || dist < best.dist-EPS ||
         (Math.abs(dist-best.dist) <= EPS && edge.allowed && !best.edge.allowed)){
        best = { edge, dist, coordinate, offset:edge.cumulative[i-1]+t*Math.sqrt(square) };
      }
    }
  }
  return best;
}

/* 질의마다 선택 간선만 임시 분할한다. 동일 선의 두 지점도 한 번에 잘라
   직접 부분 경로를 만들며, 반복 검색이 정본 그래프에 노드를 쌓지 않는다. */
function splitAtPoints(g, picks, costOf = e => e.cost){
  const pts = g.pts.slice(), adj = new Map([...g.adj].map(([n, es]) => [n, es.slice()]));
  const byEdge = new Map();
  for(const pick of picks){
    const edge = pick.edge;
    if(!byEdge.has(edge)) byEdge.set(edge, [
      { offset:0, node:edge.a }, { offset:edge.total, node:edge.b }]);
    const cuts = byEdge.get(edge);
    let cut = cuts.find(v => Math.abs(v.offset-pick.offset) <= EPS);
    if(!cut){ cut = { offset:pick.offset, node:pts.push(pick.coordinate)-1 }; cuts.push(cut); }
    pick.node = cut.node;
  }
  const link = (a, b, edge) => {
    if(!adj.has(a.node)) adj.set(a.node, []);
    adj.get(a.node).push({ to:b.node, edge, start:a.offset, end:b.offset,
      cost:costOf(edge)*Math.abs(b.offset-a.offset)/edge.total });
  };
  for(const [edge, cuts] of byEdge){
    for(const n of new Set([edge.a, edge.b]))
      adj.set(n, (adj.get(n)||[]).filter(e => e.edge !== edge));
    cuts.sort((a, b) => a.offset-b.offset);
    for(let i = 1; i < cuts.length; i++){
      link(cuts[i-1], cuts[i], edge); link(cuts[i], cuts[i-1], edge);
    }
  }
  return { pts, adj };
}

function pointAt(edge, offset){
  if(offset <= EPS) return edge.co[0].slice(0, 2);
  if(offset >= edge.total-EPS) return edge.co[edge.co.length-1].slice(0, 2);
  for(let i = 1; i < edge.co.length; i++){
    const length = edge.cumulative[i]-edge.cumulative[i-1];
    if(length <= EPS || edge.cumulative[i] < offset) continue;
    const t = (offset-edge.cumulative[i-1])/length;
    return edge.co[i-1].slice(0, 2).map((v, k) => v+t*(edge.co[i][k]-v));
  }
}

function pieceFeature(piece, features){
  const { edge, start, end } = piece;
  const lo = Math.min(start, end), hi = Math.max(start, end);
  const coordinates = [pointAt(edge, lo)];
  edge.co.forEach((c, i) => {
    if(edge.cumulative[i] > lo+EPS && edge.cumulative[i] < hi-EPS) coordinates.push(c.slice(0, 2));
  });
  coordinates.push(pointAt(edge, hi));
  if(start > end) coordinates.reverse();
  const original = features[edge.fi];
  return { ...original, geometry:{ type:"LineString", coordinates },
    properties:{ ...original.properties, length_m:edge.meters*(hi-lo)/edge.total } };
}

/* ── Dijkstra ────────────────────────────────────────────────
   노드 2천여 개 · 엣지 1천여 개라 이진 힙이면 즉시 끝난다. */
function dijkstra(g, src, dst = null, metric = e => [e.cost, 0], tolerance = 0){
  const dist = new Float64Array(g.pts.length).fill(Infinity);
  const secondary = new Float64Array(g.pts.length).fill(Infinity);
  const prev = new Int32Array(g.pts.length).fill(-1);
  const prevEdge = new Array(g.pts.length).fill(null);
  const done = new Uint8Array(g.pts.length);
  const heap = [[0, 0, src]];
  dist[src] = 0;
  secondary[src] = 0;
  // 비초록 거리와 전체 거리를 따로 비교한다. 임의 배율이나 큰 상수를
  // 쓰지 않으며, 초록 간선도 양의 전체 거리가 있어 우회 순환을 보상하지 않는다.
  const less = (a, b) => a[0] < b[0]-tolerance ||
    (Math.abs(a[0]-b[0]) <= tolerance && a[1] < b[1]-tolerance);

  const push = it => {
    heap.push(it);
    let i = heap.length - 1;
    while(i > 0){
      const p = (i - 1) >> 1;
      if(!less(heap[i], heap[p])) break;
      [heap[p], heap[i]] = [heap[i], heap[p]]; i = p;
    }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if(heap.length){
      heap[0] = last;
      let i = 0;
      for(;;){
        const l = 2*i + 1, r = l + 1;
        let m = i;
        if(l < heap.length && less(heap[l], heap[m])) m = l;
        if(r < heap.length && less(heap[r], heap[m])) m = r;
        if(m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]]; i = m;
      }
    }
    return top;
  };

  while(heap.length){
    const [d, s, u] = pop();
    if(done[u]) continue;
    done[u] = 1;
    if(u === dst) break;
    for(const e of (g.adj.get(u) || [])){
      const [primaryCost, secondaryCost] = metric(e);
      const nd = d + primaryCost, ns = s + secondaryCost;
      if(less([nd, ns], [dist[e.to], secondary[e.to]])){
        dist[e.to] = nd; secondary[e.to] = ns;
        prev[e.to] = u; prevEdge[e.to] = e;
        push([nd, ns, e.to]);
      }
    }
  }
  return { dist, secondary, prev, prevEdge };
}

function pathTo({ dist, prev, prevEdge }, dst){
  if(!isFinite(dist[dst])) return null;
  const edges = [];
  for(let v = dst; prev[v] !== -1; v = prev[v]) edges.push(prevEdge[v]);
  return edges.reverse();
}

// 승인된 한 구간을 지나는 경로는 그 양 끝에서 출발지와 도착지로 이어지는 두 갈래다.
// 두 갈래가 노드를 공유하면 같은 길로 되돌아가는 왕복이 생긴다. 노드마다 한 번만
// 통과할 수 있게 나눠 기존 Dijkstra로 두 갈래를 찾는다. 두 번째 탐색은 첫 갈래의
// 선택을 되돌릴 수 있어, 첫 최단 접근로가 다른 쪽 출구를 선점해도 대안을 찾는다.
function throughRoad(query, start, finish, entry, crossing){
  if(start===finish || entry===crossing.to)return null;
  const size=query.pts.length*2, source=size, sink=size+1;
  const network={pts:Array(size+2),adj:new Map()};
  function add(a,b,cost,piece=null){
    const forward={to:b,cost,capacity:1,original:true,piece}, back={to:a,cost:-cost,capacity:0};
    forward.reverse=back;back.reverse=forward;
    if(!network.adj.has(a))network.adj.set(a,[]);
    if(!network.adj.has(b))network.adj.set(b,[]);
    network.adj.get(a).push(forward);network.adj.get(b).push(back);
  }
  for(let i=0;i<query.pts.length;i++)add(2*i,2*i+1,0);
  for(const [node,pieces] of query.adj){
    for(const p of pieces){
      if(p.edge===crossing.edge && ((p.start===crossing.start && p.end===crossing.end)
        || (p.start===crossing.end && p.end===crossing.start)))continue;
      add(2*node+1,2*p.to,p.cost,p);
    }
  }
  add(source,2*entry,0);add(source,2*crossing.to,0);
  add(2*start+1,sink,0);add(2*finish+1,sink,0);
  let potential=new Float64Array(size+2);
  for(let arm=0;arm<2;arm++){
    // 한 번 쓴 간선의 역방향은 비용을 돌려준다. 이미 찾은 거리로 보정하면 모든
    // 잔여 간선의 탐색 비용이 음이 아니어서 같은 Dijkstra를 그대로 쓸 수 있다.
    const paths=dijkstra(network,source,null,p=>[p.capacity ? Math.max(0,p.cost+potential[p.reverse.to]-potential[p.to]) : Infinity,0]);
    const path=pathTo(paths,sink);
    if(!path)return null;
    for(const p of path){p.capacity=0;p.reverse.capacity=1;}
    potential=paths.dist;
  }
  function armFrom(node){
    const pieces=[];
    let current=2*node;
    while(current!==sink){
      const used=network.adj.get(current).find(p=>p.original && !p.capacity);
      if(used.to===sink)return {pieces,endpoint:Math.floor(current/2)};
      if(used.piece)pieces.push(used.piece);
      current=used.to;
    }
  }
  const left=armFrom(entry),right=armFrom(crossing.to);
  const reverse=p=>({...p,start:p.end,end:p.start});
  return left.endpoint===start
    ? [...left.pieces.reverse().map(reverse),crossing,...right.pieces]
    : [...right.pieces.reverse().map(reverse),reverse(crossing),...left.pieces];
}

// 앞서 실제로 그렸던 조각만 같은 그래프의 통행 가능 간선과 다시 대조한다.
// 모양이나 연결·차량 조건이 바뀐 앞부분을 이전 결과에서 복사하지 않는다.
function replayRoads(g,query,start,previous,stopAt){
  if(!previous?.ok)return null;
  const edges=[],visited=new Set([start]);
  let node=start;
  for(const feature of previous.features){
    const line=feature.geometry.coordinates;
    const piece=(query.adj.get(node) || []).find(p=>{
      if(visited.has(p.to) || g.features[p.edge.fi].properties.seg_uid!==feature.properties.seg_uid)return false;
      const coords=pieceFeature(p,g.features).geometry.coordinates;
      return coords.length===line.length && coords.every((c,i)=>mdist(c,line[i])<=EPS);
    });
    if(!piece)return null;
    node=piece.to;edges.push(piece);visited.add(node);
    if(stopAt?.(piece))return {edges,node,visited};
  }
  return stopAt ? null : {edges,node,visited};
}

function reviewedChoices(g,from,to,normal,selection,{review,previous,preferred,defer,hold}){
  const picks=selection.candidates.map(c=>({...c.pick}));
  const query=splitAtPoints(g,picks),[start,finish]=picks.map(p=>p.node);
  const approvedProperties=props=>evidenceRoadId(g,props)===review.roadId && (
    props.demo_manual_decision==="passable" && props.demo_manual_id===review.judgmentId
    || hold && props.demo_guidance_judgment_id===review.judgmentId);
  const approved=p=>approvedProperties(g.features[p.edge.fi].properties);
  const choice=edges=>describeChoice(describeRoute(g,from,to,{...selection,edges,
    cost:edges.reduce((sum,p)=>sum+p.cost,0)}),"safe",true);
  const replay=replayRoads(g,query,start,previous);
  const fallback=replay?.node===finish ? choice(replay.edges) : normal.safe;
  const base={...normal,safe:fallback,sameRoute:false,reviewStatus:"pending"};
  if(hold && previous) return {...base,reviewStatus:replay?.node===finish ? "awaiting" : "unavailable"};
  if(hold && !review) return {...normal,reviewStatus:"awaiting"};
  const finishReview=()=>{
    const prefix=replayRoads(g,query,start,preferred,approved);
    let best=null;
    if(prefix){
      const tail=pathTo(dijkstra(query,prefix.node,finish,p=>[prefix.visited.has(p.to) ? Infinity : p.cost,0]),finish);
      if(tail)best=[...prefix.edges,...tail];
    }
    if(!best && normal.safe.features.some(f=>approvedProperties(f.properties)))
      return {...normal,reviewStatus:"applied"};
    if(!best){
      let cost=Infinity;
      for(const [node,pieces] of query.adj){
        for(const p of pieces){
          if(node>=p.to || !approved(p))continue;
          const path=throughRoad(query,start,finish,node,p);
          if(!path)continue;
          const total=path.reduce((sum,edge)=>sum+edge.cost,0);
          if(total<cost){best=path;cost=total;}
        }
      }
    }
    return best ? {...base,safe:choice(best),reviewStatus:"applied"}
      : {...base,reviewStatus:"unreachable"};
  };
  if(hold){
    const restored=finishReview();
    return {...restored,reviewStatus:restored.reviewStatus==="applied" ? "awaiting" : "unavailable"};
  }
  return defer ? {...base,finishReview} : finishReview();
}

/* 차단 골목 내부에서 경계까지의 거리만 조사한다. 이 선들은 차량 경로가
   아니다. 다른 도로로 건너뛰거나 비용 미확인 도로를 차단도로처럼 잇지 않는다. */
function roadCandidates(g, place, nearest){
  if(place.roadC != null || !nearest.edge.denied) return [{ pick:nearest }];
  const start = { ...nearest };
  const query = splitAtPoints({ pts:g.pts, adj:g.deniedAdj }, [start], e => e.meters);
  const paths = dijkstra(query, start.node);
  const candidates = [];
  for(const node of g.entranceNodes){
    const path = pathTo(paths, node);
    if(!path) continue;
    // 노드에 접한 통행 가능 간선 위의 정확한 끝점을 사용한다.
    const edge = g.adj.get(node)[0].edge;
    const offset = edge.a === node ? 0 : edge.total;
    const coordinate = pointAt(edge, offset);
    candidates.push({ pick:{ edge, offset, coordinate },
      entrance:{ blockedRoadName:g.features[nearest.edge.fi].properties?.road_name || "도로명 없음",
        remainingRoadMeters:paths.dist[node], gapDistance:nearest.dist,
        projectedCoordinate:nearest.coordinate,
        entrancePath:path.slice().reverse().map(p => pieceFeature(
          { ...p, start:p.end, end:p.start }, g.features)) } });
  }
  return candidates;
}

function describeAccess(g, places, candidates){
  return candidates.map((candidate, i) => {
    const { pick, entrance } = candidate, p = places[i];
    const distance = mdist(p.c, pick.coordinate);
    return { role:i ? "to" : "from", placeCoordinate:p.c, roadCoordinate:pick.coordinate,
      distance, unverified:Boolean(entrance) || distance > NODE_TOL,
      selection:p.roadSelection === "apartment" ? "apartment" : p.roadC != null ? "manual" : entrance ? "entrance" : "nearest",
      roadName:g.features[pick.edge.fi].properties?.road_name || "도로명 없음", ...entrance };
  });
}

/* 입구 후보 중 차단 도로를 따라 남는 거리가 짧은 조합을 먼저 고른다.
   같은 거리면 기존 차량 경로 비용, 좌표 순으로 고정한다. 접근 거리와
   차량 비용을 임의 가중치로 합치지 않는다. 직접 지정한 지점은 대체하지 않는다. */
function selectRoadRoute(g, fromCandidates, toCandidates, metric){
  const pairs = [];
  for(const a of fromCandidates) for(const b of toCandidates){
    if(g.comp[a.pick.edge.a] !== g.comp[b.pick.edge.a]) continue;
    pairs.push({ candidates:[a, b], remaining:(a.entrance?.remainingRoadMeters || 0)
      + (b.entrance?.remainingRoadMeters || 0) });
  }
  const coordinateOrder = (a, b) => {
    const ac = a.candidates.flatMap(c => c.pick.coordinate), bc = b.candidates.flatMap(c => c.pick.coordinate);
    for(let i = 0; i < ac.length; i++) if(ac[i] !== bc[i]) return ac[i]-bc[i];
    return 0;
  };
  pairs.sort((a, b) => a.remaining-b.remaining || coordinateOrder(a, b));
  let best = null;
  for(const pair of pairs){
    if(best && pair.remaining > best.remaining+EPS) break;
    const picks = pair.candidates.map(c => ({ ...c.pick }));
    const query = splitAtPoints(g, picks);
    const paths = dijkstra(query, picks[0].node, picks[1].node, metric, metric ? EPS : 0);
    const edges = pathTo(paths, picks[1].node);
    if(!edges) continue;
    const cost = paths.dist[picks[1].node];
    if(!best || cost < best.cost-EPS) best = { ...pair, edges, cost };
  }
  return best;
}

/* ── 그리기 ──────────────────────────────────────────────────
   판정선(seg-l) 위에 파란 실선·흰 외곽·흰 진행방향 화살표를 그린다.
   빠른/안전 선택과 무관한 표시이며 시설 표지판과 출발·도착 핀은 그 위에 둔다.
   app.js에서 판정선 다음·시설 마커 전에 초기화한다. */
const ROUTE_COLOR = "#0788f5";
const ROUTE_ARROW_IMAGE = "od-route-arrow";
const routeWidth = (extra = 0) => ["interpolate",["linear"],["zoom"],12,6+extra,20,10+extra];

// 선의 진행 방향인 +x를 향하는 흰 삼각형. 2배 해상도와 가장자리 알파로
// 작은 크기에서도 매끈하게 표시하며 외부 아이콘·글꼴을 기다리지 않는다.
function routeArrowImage(){
  const width = 32, height = 32, data = new Uint8Array(width*height*4);
  for(let y = 0; y < height; y++) for(let x = 0; x < width; x++){
    const edge = Math.min(x-6, (26-x)*0.4-Math.abs(y-16));
    const alpha = Math.max(0, Math.min(1, edge+0.5));
    const i = (y*width+x)*4;
    data[i] = data[i+1] = data[i+2] = 255;
    data[i+3] = Math.round(255*alpha);
  }
  return { width, height, data };
}

export function initRoute(routeVehicle){
  RV = routeVehicle || null;
  GRAPH = null;
  const map = S.map;
  map.addSource("od-route", { type:"geojson", data:EMPTY });
  map.addSource("od-route-arrows", { type:"geojson", data:EMPTY });
  // 선택 경로의 원래 판정을 구간별로 표시한다. 실제 도로 폭과 별개인
  // 표시용 색띠로, 흰 테두리 양옆에 4px씩 남겨 좁은 길도 읽을 수 있게 한다.
  map.addLayer({ id:"od-route-verdict", type:"line", source:"od-route",
    layout:{ "line-cap":"butt", "line-join":"round" },
    paint:{ "line-color":segColor(), "line-opacity":1, "line-width":routeWidth(12) }});
  // 연결된 표시 형상을 공유해 도로 조각마다 둥근 끝단이 생기지 않게 한다.
  map.addLayer({ id:"od-route-casing", type:"line", source:"od-route-arrows",
    layout:{ "line-cap":"round", "line-join":"round" },
    // 파란 실선 양옆에 흰 테두리가 2px씩 보이도록 한다.
    paint:{ "line-color":"#ffffff", "line-opacity":1, "line-width":routeWidth(4) }});
  map.addLayer({ id:"od-route-l", type:"line", source:"od-route",
    layout:{ "line-cap":"round", "line-join":"round" },
    paint:{ "line-color":ROUTE_COLOR, "line-opacity":1, "line-width":routeWidth() }});
  if(!map.hasImage?.(ROUTE_ARROW_IMAGE))
    map.addImage?.(ROUTE_ARROW_IMAGE, routeArrowImage(), { pixelRatio:2 });
  map.addLayer({ id:"od-route-arrows-l", type:"symbol", source:"od-route-arrows",
    layout:{ "symbol-placement":"line", "symbol-spacing":72,
      "icon-image":ROUTE_ARROW_IMAGE, "icon-size":["interpolate",["linear"],["zoom"],12,.65,20,1],
      "icon-rotation-alignment":"map", "icon-pitch-alignment":"map", "icon-keep-upright":false,
      "icon-allow-overlap":true, "icon-ignore-placement":true } });
  map.addSource("od-access", { type:"geojson", data:EMPTY });
  map.addLayer({ id:"od-access-l", type:"line", source:"od-access",
    paint:{ "line-color":"#ffab2e", "line-width":2.5, "line-dasharray":[2, 2] } });
  map.addSource("od-road-points", { type:"geojson", data:EMPTY });
  map.addLayer({ id:"od-road-points-dot", type:"circle", source:"od-road-points",
    paint:{ "circle-radius":6, "circle-color":["match",["get","role"],"from","#3d8dff","#23ba80"],
      "circle-stroke-color":"#fff", "circle-stroke-width":2 } });
  map.addLayer({ id:"od-road-points-label", type:"symbol", source:"od-road-points",
    layout:{ "text-field":["get","label"], "text-size":11, "text-anchor":"top",
      "text-offset":[0, 1], "text-allow-overlap":true },
    paint:{ "text-color":"#fff", "text-halo-color":"#141c28", "text-halo-width":2 } });
}

function draw(features, source = "od-route"){
  const src = S.map && S.map.getSource && S.map.getSource(source);
  if(src) src.setData({ type:"FeatureCollection", features });
}

/* 경로 조각 순서·방향은 계산 결과 그대로다. 맞닿는 조각만 화살표용으로
   합쳐 짧은 도로마다 화살표가 겹치지 않게 한다. 0.5m 그래프 접합 범위는
   그림에 적용하지 않으며 실제 선 사이의 틈을 새 안내선으로 잇지 않는다. */
function drawRoute(features){
  draw(features);
  const arrows = [];
  let current = null;
  for(const feature of features){
    const geometry = feature.geometry;
    if(geometry?.type !== "LineString" || geometry.coordinates.length < 2){ current = null; continue; }
    const coordinates = geometry.coordinates.map(c => c.slice(0, 2));
    if(current && mdist(current.at(-1), coordinates[0]) <= EPS){
      current.push(...coordinates.slice(1));
    } else {
      current = coordinates;
      arrows.push({ type:"Feature", properties:{}, geometry:{ type:"LineString", coordinates } });
    }
  }
  draw(arrows, "od-route-arrows");
}

function drawAccess(access){
  // 입구 안쪽의 차단 도로 형상과 시설 위치 차이를 구분한다. 둘 다 차량 경로에서 제외한다.
  const features = [];
  for(const a of access){
    if(a.entrancePath) features.push(...a.entrancePath.map(f => ({ ...f,
      properties:{ role:a.role, status:"vehicle_excluded" } })));
    if((a.gapDistance ?? a.distance) > NODE_TOL) features.push({ type:"Feature",
      properties:{ role:a.role, status:"unverified" },
      geometry:{ type:"LineString", coordinates:[a.placeCoordinate, a.projectedCoordinate || a.roadCoordinate] },
    });
  }
  draw(features, "od-access");
  draw(access.map(a => ({ type:"Feature", properties:{ role:a.role,
    label:`${a.selection === "apartment" ? "동 접근점" : a.selection === "entrance" ? "골목 입구" : "도로"} ${a.role === "from" ? "출발" : "도착"}${a.selection === "manual" ? " · 지정" : a.unverified || a.selection === "apartment" ? " · 후보" : ""}` },
    geometry:{ type:"Point", coordinates:a.roadCoordinate },
  })), "od-road-points");
}

export function clearRoute(){
  drawRoute([]); draw([], "od-access"); draw([], "od-road-points");
}

/* 후보 계산은 지도를 건드리지 않는다. 선택한 후보를 그릴 때만 호출하며
   실패·입력 해제 시에는 이전 경로와 접근 보조선도 함께 지운다. */
export function showRoute(result){
  if(!result?.ok){ clearRoute(); return; }
  drawRoute(result.features);
  drawAccess(result.access);
}

/* 두 지점으로 경로를 찾고 그린다. 요약을 돌려주고, 화면 문구는 패널이 만든다.
   실패도 사유와 함께 돌려준다 — 빈 결과만 주면 "안 눌렀나" 로 읽힌다. */
export function computeRoute(from, to){
  if(!(from && to)){ clearRoute(); return null; }
  const result = calculateRoute(graph(from, to), from, to);
  drawRoute(result.features);
  drawAccess(result.access);
  return result;
}

function fail(code, reason, access = []){
  return { ok:false, code, reason, access, snap:access.map(a => a.distance),
    accessUnverified:access.some(a => a.unverified), features:[], cost:null };
}

/* 지도·전역 그래프를 변경하지 않는 계산. 일반 경로와 비교 경로가 같은
   투영·입구 선택·부분 간선·다익스트라를 사용하도록 한 곳에 둔다. */
function prepareRoute(g, from, to){
  if(g.apartmentError) return {failure:fail("stale_apartment_connection", g.apartmentError)};
  if([from, to].some(p => !p || !validPoint(p.c) || (p.roadC != null && !validPoint(p.roadC))))
    return { failure:fail("invalid_point", "출발·도착 좌표를 확인할 수 없습니다") };
  if(g.invalidGeometry || !g.edges.length)
    return { failure:fail("invalid_graph", "도로망 형상을 읽지 못했습니다") };
  const a = nearestOnRoad(g, from.roadC ?? from.c), b = nearestOnRoad(g, to.roadC ?? to.c);
  if(!a || !b) return { failure:fail("invalid_graph", "출발·도착을 대조할 도로 선이 없습니다") };
  const originalAccess = describeAccess(g, [from, to], [{ pick:a }, { pick:b }]);
  for(const [i, pick] of [a, b].entries()){
    const name = i ? "도착지" : "출발지";
    // 직접 지정한 도로 좌표가 데이터 교체 등으로 도로 밖이 되면 재지정한다.
    if((i ? to : from).roadC != null && pick.dist > NODE_TOL)
      return { failure:fail("invalid_road_point", `${name}의 지정 도로 지점이 현재 도로 선과 맞지 않습니다. 도로 지점을 다시 지정하세요.`) };
    if(!pick.edge.allowed && ((i ? to : from).roadC != null || !pick.edge.denied))
      return { failure:fail(pick.edge.denied ? "blocked_endpoint" : "missing_cost",
        `${name}의 도로 지점은 ${pick.edge.denied ? "기준 차량 통행 불가" : g.costMode === "vehicle-width-demo" ? "도로 폭 자료 미확인" : "차량 비용 자료 미확인"}입니다. 직접 지정한 도로를 확인하거나 자동 후보로 되돌려 주세요.`, originalAccess) };
  }
  const candidates = [roadCandidates(g, from, a), roadCandidates(g, to, b)];
  for(const [i, list] of candidates.entries()) if(!list.length)
    return { failure:fail("no_entrance", `${i ? "도착지" : "출발지"}의 진입 제한 골목과 통행 가능한 도로가 연결되는 입구 후보를 찾지 못했습니다.`, originalAccess) };
  return { candidates, originalAccess };
}

function unreachableRoute(g, { candidates, originalAccess }){
  const hasEntrance = candidates.some(list => list.some(c => c.entrance));
  return fail(hasEntrance ? "entrance_unreachable" : "disconnected", hasEntrance
    ? "골목 입구 후보는 있지만 선택한 출발·도착 도로 사이에서 차량 경로가 이어지지 않습니다."
    : g.costMode === "distance"
      ? "선택한 두 도로 사이의 도로망이 이어지지 않습니다. 다른 도로로 자동 이동하지 않습니다."
      : `통행 불가 ${g.blocked}구간을 제외하면 선택한 두 도로가 이어지지 않습니다. 다른 도로로 자동 이동하지 않습니다.`, originalAccess);
}

function describeRoute(g, from, to, selected){
  const { edges } = selected;
  const access = describeAccess(g, [from, to], selected.candidates);
  const snap = access.map(a => a.distance);
  const used = edges.map(e => pieceFeature(e, g.features));

  const vd = { clear:0, needs_cv:0, unknown:0, blocked:0 };
  let meters = 0;
  const counted = new Set();
  let apartmentMeters = 0;
  const apartmentSegments = new Set();
  used.forEach((f, i) => {
    const p = f.properties || {};
    meters += p.length_m || 0;
    const fi = edges[i].edge.fi;
    const verdict = effectiveVerdict(p);
    if(!counted.has(fi) && Object.hasOwn(vd, verdict)) vd[verdict]++;
    counted.add(fi);
    if(p.kind === "apartment_candidate"){
      apartmentMeters += p.length_m || 0;
      apartmentSegments.add(p.seg_uid);
    }
  });
  return { ok:true, meters, segCount:counted.size, verdicts:vd,
    ...(g.splitParents ? {splitParents:g.splitParents} : {}),
    snap, access, accessUnverified:access.some(a => a.unverified), costFromLedger:g.costFromLedger,
    features:used, cost:selected.cost, costMode:g.costMode,
    apartmentMeters, apartmentSegCount:apartmentSegments.size };
}

function calculateRoute(g, from, to){
  const prepared = prepareRoute(g, from, to);
  if(prepared.failure) return prepared.failure;
  const selected = selectRoadRoute(g, ...prepared.candidates);
  return selected ? describeRoute(g, from, to, selected) : unreachableRoute(g, prepared);
}

const pieceMeters = piece => piece.edge.meters*Math.abs(piece.end-piece.start)/piece.edge.total;
const effectiveVerdict = properties => properties.demo_effective_verdict ?? properties.demo_verdict ?? properties.verdict;

function describeChoice(result, policy, assessmentActive = false){
  const verdictMeters = { clear:0, needs_cv:0, unknown:0, blocked:0 };
  if(result.ok) for(const feature of result.features){
    const { length_m } = feature.properties;
    const verdict = effectiveVerdict(feature.properties);
    const key = Object.hasOwn(verdictMeters, verdict) ? verdict : "unknown";
    verdictMeters[key] += length_m;
  }
  return { ...result, policy, costMode:policy === "fast" ? "distance-fast" : assessmentActive ? "assessment-weighted" : "green-first",
    costFromLedger:false, eligibilityFromLedger:!assessmentActive && RV != null,
    ...(assessmentActive ? {assessmentActive:true} : {}),
    endpointPolicy:"shared-fast", verdictMeters:result.ok ? verdictMeters : null,
    nonClearMeters:result.ok ? verdictMeters.needs_cv+verdictMeters.unknown+verdictMeters.blocked : null };
}

/* 기본 호출은 거리 최소와 비초록 거리 우선 후보를 유지한다(DECISIONS §206).
   명시적 평가 정책이 있으면 같은 평가 그래프에서 거리 최소와 비용 합 최소를 구한다.
   입구 후보는 남은 차단골목 거리→빠른 경로 거리→좌표 순으로 한 번 고르고
   두 후보가 공유한다. 다른 종점까지의 거리를 경로 대안처럼 비교하지 않는다. */
export function computeRouteChoices(from, to, {edgePolicy = null, reviewedRoad=null, previousRoute=null,
  preferredRoute=null, deferReview=false, holdGuidance=false} = {}){
  if(!(from && to)) return { fast:null, safe:null, sameRoute:false };
  const assessmentActive = typeof edgePolicy === "function";
  const complexIds = [...new Set([from, to].map(place => place?.complexId).filter(Boolean))].sort();
  const g = assessmentActive ? buildGraph({edgePolicy, complexIds}) : graph(from, to);
  const assessment = assessmentActive ? {assessmentActive:true, evaluatedFeatures:g.features} : {};
  const prepared = prepareRoute(g, from, to);
  const fastMetric = piece => [pieceMeters(piece), 0];
  const safeMetric = piece => {
    if(assessmentActive) return [piece.cost, 0];
    const meters = pieceMeters(piece);
    return [g.features[piece.edge.fi].properties?.verdict === "clear" ? 0 : meters, meters];
  };
  const fastSelection = prepared.failure ? null : selectRoadRoute(g, ...prepared.candidates, fastMetric);
  if(!fastSelection){
    const failure = prepared.failure || unreachableRoute(g, prepared);
    return { fast:describeChoice(failure, "fast", assessmentActive),
      safe:describeChoice(failure, "safe", assessmentActive), sameRoute:false, ...assessment };
  }
  const [fromCandidate, toCandidate] = fastSelection.candidates;
  const safeSelection = selectRoadRoute(g, [fromCandidate], [toCandidate], safeMetric);
  const fast = describeChoice(describeRoute(g, from, to, fastSelection), "fast", assessmentActive);
  const safe = describeChoice(safeSelection ? describeRoute(g, from, to, safeSelection)
    : unreachableRoute(g, prepared), "safe", assessmentActive);
  // 구간 집합만 같아도 순서·방향·부분 끝점이 다를 수 있으므로 실제 주행 조각을 비교한다.
  const sameRoute = Boolean(safeSelection && fastSelection.edges.length === safeSelection.edges.length &&
    fastSelection.edges.every((piece, i) => {
      const other = safeSelection.edges[i];
      return piece.edge === other.edge && Math.abs(piece.start-other.start) <= EPS &&
        Math.abs(piece.end-other.end) <= EPS;
    }));
  const normal={ fast, safe, sameRoute, ...assessment };
  if(assessmentActive && safe.ok && (holdGuidance || reviewedRoad?.roadId && reviewedRoad.judgmentId))
    return reviewedChoices(g,from,to,normal,fastSelection,{review:reviewedRoad,previous:previousRoute,
      preferred:preferredRoute,defer:deferReview,hold:holdGuidance});
  return normal;
}

/* 발표 가정은 명시된 UID에만 적용한다. 잘못된 선택을 조용히 무시하면
   화면이 실제와 다른 시나리오를 설명하므로 계산 전에 오류를 돌려준다. */
function validateScenario(scenario){
  if(scenario == null) return { scenario:null };
  if(typeof scenario !== "object" || Array.isArray(scenario))
    return { error:"발표 가정은 차단·허용 구간 목록이어야 합니다." };
  const known = new Set(((S.DATA && S.DATA.segRaw) || []).map(f => f.properties?.seg_uid));
  const result = {};
  for(const key of ["blockedUids", "openedUids"]){
    const values = scenario[key] ?? [];
    if(!Array.isArray(values) || values.some(uid => typeof uid !== "string" || !uid.trim()))
      return { error:"발표 가정의 구간 번호 목록을 확인해 주세요." };
    const missing = values.filter(uid => !known.has(uid));
    if(missing.length) return { error:`발표 가정에 현재 도로망에 없는 구간이 있습니다: ${missing.join(", ")}` };
    result[key] = new Set(values);
  }
  const overlap = [...result.blockedUids].filter(uid => result.openedUids.has(uid));
  if(overlap.length)
    return { error:`같은 구간을 차단과 통행 허용으로 동시에 지정할 수 없습니다: ${overlap.join(", ")}` };
  return { scenario:result };
}

/* 빨간 도로도 포함하는 거리 우선 비교 경로는 상용 내비 결과가 아니다.
   두 그래프를 독립 생성하므로 발표 가정이 일반 경로나 정본 자료에 남지 않는다.
   blocked/opened는 vehicle에만 적용하며 baseline은 원래 거리 기준을 유지한다.
   edgePolicy가 있으면 데모 정책으로 차량 그래프만 평가하고 demo_* 메타만
   양쪽 결과에 더한다. 평가 함수는 도로별 denied·cost를 모두 반환해야 한다. */
export function computeRouteComparison(from, to, scenario = null, { edgePolicy = null } = {}){
  const validated = validateScenario(scenario);
  if(validated.error) return {
    baseline:fail("invalid_scenario", validated.error),
    vehicle:fail("invalid_scenario", validated.error),
    assumedFeatures:[], evaluatedFeatures:[],
  };
  const vehicleGraph = buildGraph({ scenario:validated.scenario, edgePolicy });
  const baseline = calculateRoute(buildGraph({ distanceOnly:true }), from, to);
  const vehicle = calculateRoute(vehicleGraph, from, to);
  if(edgePolicy){
    const evaluated = new Map(vehicleGraph.features.map(f => [f.properties?.seg_uid,
      demoProperties(f.properties)]));
    // 거리 비교의 선택·형상·부분 길이는 그대로 두고, 동일 차량 조건의
    // 시험 판정만 실어 두 경로 아래 색과 제외 길이가 같은 평가를 참조한다.
    baseline.features = baseline.features.map(f => ({ ...f,
      properties:{ ...f.properties, ...evaluated.get(f.properties?.seg_uid) } }));
  }
  // 차량 제외 정책은 여기서만 해석한다. UI가 원본 폭·비용으로 재판정하지 않는다.
  // 비용 미확인 간선은 denied가 아니므로 통행 불가 거리로 잘못 합산하지 않는다.
  const excludedUids = new Set(vehicleGraph.edges.filter(e => e.denied)
    .map(e => vehicleGraph.features[e.fi].properties?.seg_uid));
  baseline.excludedMeters = baseline.ok ? baseline.features.reduce((sum, f) => sum +
    (excludedUids.has(f.properties.seg_uid) ? f.properties.length_m : 0), 0) : null;
  // 가정 범위의 형상도 계산 결과에 싣는다. UI에서 내부 조인 키를 다시 해석하지 않는다.
  const assumedFeatures = validated.scenario ? vehicleGraph.features.filter(f =>
    validated.scenario.blockedUids.has(f.properties?.seg_uid) ||
    validated.scenario.openedUids.has(f.properties?.seg_uid)) : [];
  // 두 경로에 겹친 구간은 한 번만 센다. 표시는 내부 조인 키를 받지 않는다.
  const displayed = new Map([baseline,vehicle].flatMap(r => r.ok ? r.features : [])
    .map(f => [f.properties.seg_uid,f.properties.demo_effective_verdict ?? f.properties.demo_verdict]));
  const displayVerdicts = {blocked:0,needs_cv:0,clear:0,unknown:0};
  displayed.forEach(v => { if(v in displayVerdicts) displayVerdicts[v]++; });
  return { baseline, vehicle, assumedFeatures,
    displayVerdicts,
    evaluatedFeatures:edgePolicy ? vehicleGraph.features : [] };
}
