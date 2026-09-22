/* Fire-Lane · 출발 → 도착 경로 표시
   ════════════════════════════════════════════════════════════
   ★ 이것은 정식 경로 탐색이 아니다. PLAN #1(일방통행·회전제한 그래프
     투입)·#2(차량 제약 비용함수 재구현)은 이가연 담당으로 남아 있다.
     여기서 하는 것은 **이미 산출된 값으로 최단 비용 경로를 찾아 그려
     보이는 것**이다. 화면이 새로 판정하지 않는다.

   ★ 비용을 화면에서 만들지 않는다. `web/data/route_vehicle.json` 이
     정본이다(seg/vehicle.py `edge_cost` → processed/route_vehicle.csv →
     publish_web.py). 그 값에 이미 들어 있는 것 —

         통행 불가(blocked)        passable=0 → 그래프에서 뺀다
         필요폭 미만 · 회전 불가    같음
         폭 여유 0~0.5m            ×1.8  (서행)
         폭 모름(needs_cv·unknown)  ×2.5

     기준 차량은 대장의 **중형펌프차**(전폭 2.5m + 여유 0.5m = 통과선 3.0m,
     `web/data/vehicle_spec.json`)다.
   ★ 패널의 「기준 차량」 선택은 이 비용에 반영되지 않는다. 반영하려면
     파이프라인이 차종별로 다시 내야 한다 — 화면이 비용을 다시 계산하면
     그 순간 판정 정본이 둘이 된다(설계 원칙 6). 그래서 화면에 기준을
     적어 둔다. 적지 않은 수치는 뜻을 잃는다(설계 원칙 5).

   ★ 반영되지 않은 것도 화면에 적는다 — 일방통행 · 회전제한 · 실시간 통제.
     그래프는 무방향이다. `route_vehicle.json` 자체가 무방향 그래프에서
     나온 값이라 여기서 방향을 지어낼 근거가 없다.

   ★ 막힌 구간으로 우회하지 않는다. 파이프라인이 2026-08-24 에 같은 결정을
     했다(segments.py 주석) — 막힌 엣지를 빼고 돌리고, 도달하지 못하면
     그것이 사실이다. 여기서도 못 찾으면 사유를 적는다.

   ★ 출발·도착은 각각 가장 가까운 도로 선 위에 투영한다. 연결이 끊겼다고
     다른 도로망으로 재탐색하지 않는다. 도로 밖 접근 경로는 이 데이터로
     검증할 수 없으므로 도달 미확인으로 종료한다(DECISIONS §134).
   ★ 도로 중간에 임시 노드를 넣고 누적 형상 길이 비율로 정본 길이·비용을
     나눈다. GIS 원본·전체 그래프는 수정하지 않는다.
   ════════════════════════════════════════════════════════════ */
import { S } from "../state.js";
import { PXM } from "../layers/segments.js";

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

/* ── 그래프 ──────────────────────────────────────────────────
   끝점 접합은 기존 0.5m 기준을 유지한다. 원본은 이미 노딩된 구간이다.
   차단선도 edges에 남겨 위치 대조에 사용하지만 탐색 간선에는 넣지 않는다.
   그래야 차단선 위의 입력을 옆 통행 가능 도로로 옮기는 오류를 막는다. */
function buildGraph(){
  const feats = (S.DATA && S.DATA.segRaw) || [];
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
    const rv = RV && RV[p.seg_uid];
    const denied = p.verdict === "blocked" || rv?.passable === 0;
    // 발행물 전체가 없을 때만 명시된 거리 모드다. 일부 키 누락은 비용 혼합 금지.
    const cost = RV ? rv?.cost : (p.length_m || total);
    const allowed = !denied && (!RV || rv?.passable === 1) && Number.isFinite(cost) && cost > 0;
    if(!rv) noCost++;
    const edge = { fi, co, cumulative, total, cost, denied, allowed,
      meters:Number.isFinite(p.length_m) && p.length_m > 0 ? p.length_m : total };
    edges.push(edge);
    if(denied) blocked++;
    if(!allowed) return;
    const a = nodeOf(co[0]), b = nodeOf(co[co.length - 1]);
    edge.a = a; edge.b = b;
    link(a, b, edge, 0, total); link(b, a, edge, total, 0);
  });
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
  GRAPH = { pts, adj, edges, comp, parts:nc, blocked, invalidGeometry, features:feats,
            costFromLedger: RV != null && noCost === 0 };
  return GRAPH;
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
function splitAtPoints(g, picks){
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
      cost:edge.cost*Math.abs(b.offset-a.offset)/edge.total });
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
function dijkstra(g, src, dst){
  const dist = new Float64Array(g.pts.length).fill(Infinity);
  const prev = new Int32Array(g.pts.length).fill(-1);
  const prevEdge = new Array(g.pts.length).fill(null);
  const done = new Uint8Array(g.pts.length);
  const heap = [[0, src]];
  dist[src] = 0;

  const push = it => {
    heap.push(it);
    let i = heap.length - 1;
    while(i > 0){
      const p = (i - 1) >> 1;
      if(heap[p][0] <= heap[i][0]) break;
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
        if(l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if(r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if(m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]]; i = m;
      }
    }
    return top;
  };

  while(heap.length){
    const [d, u] = pop();
    if(done[u]) continue;
    done[u] = 1;
    if(u === dst) break;
    for(const e of (g.adj.get(u) || [])){
      const nd = d + e.cost;
      if(nd < dist[e.to]){
        dist[e.to] = nd; prev[e.to] = u; prevEdge[e.to] = e;
        push([nd, e.to]);
      }
    }
  }
  if(!isFinite(dist[dst])) return null;
  const edges = [];
  for(let v = dst; prev[v] !== -1; v = prev[v]) edges.push(prevEdge[v]);
  return edges.reverse();
}

/* ── 그리기 ──────────────────────────────────────────────────
   ★ 판정선(seg-l) **아래**에 깐다. 위에 그리면 경로가 지나는 구간의 판정
     색을 덮는다 — "이 길로 간다"는 알겠는데 "그 길이 통과 가능한가"가
     가려진다. 그 둘은 같이 보여야 한다.
   ★ 굵기는 도로 폭의 1.9배다. 판정선이 실제 폭으로 그려지므로, 그보다
     넓은 띠여야 아래에서 삐져나와 보인다. */
export function initRoute(routeVehicle){
  RV = routeVehicle || null;
  GRAPH = null;
  const map = S.map;
  map.addSource("od-route", { type:"geojson", data:EMPTY });
  map.addLayer({ id:"od-route-l", type:"line", source:"od-route",
    layout:{ "line-cap":"round", "line-join":"round" },
    paint:{ "line-color":"#3d8dff", "line-opacity":.72, "line-blur":.3,
      "line-width":["interpolate",["exponential",2],["zoom"],
        12, ["max", 3.5, ["*",["coalesce",["get","width_min_m"],4], 2.2, PXM(12)]],
        20, ["max", 8, ["*",["coalesce",["get","width_min_m"],4], 2.2, PXM(20)]]] }},
    map.getLayer("seg-l") ? "seg-l" : undefined);
}

function draw(features){
  const src = S.map && S.map.getSource && S.map.getSource("od-route");
  if(src) src.setData({ type:"FeatureCollection", features });
}

export function clearRoute(){ draw([]); }

/* 두 지점으로 경로를 찾고 그린다. 요약을 돌려주고, 화면 문구는 패널이 만든다.
   실패도 사유와 함께 돌려준다 — 빈 결과만 주면 "안 눌렀나" 로 읽힌다. */
export function computeRoute(from, to){
  if(!(from && to)){ clearRoute(); return null; }
  const fail = (code, reason, snap) => { clearRoute(); return { ok:false, code, reason, snap }; };
  if([from.c, to.c].some(c => !Array.isArray(c) || c.length < 2 || !c.slice(0, 2).every(Number.isFinite)))
    return fail("invalid_point", "출발·도착 좌표를 확인할 수 없습니다");
  const g = GRAPH && GRAPH.features === S.DATA?.segRaw ? GRAPH : buildGraph();
  if(g.invalidGeometry || !g.edges.length)
    return fail("invalid_graph", "도로망 형상을 읽지 못했습니다");
  const a = nearestOnRoad(g, from.c), b = nearestOnRoad(g, to.c);
  if(!a || !b) return fail("invalid_graph", "출발·도착을 대조할 도로 선이 없습니다");
  const snap = [a.dist, b.dist];
  for(const [i, pick] of [a, b].entries()){
    const name = i ? "도착지" : "출발지";
    // NODE_TOL은 위치·노드 수치 정밀도일 뿐 도로 밖 진입의 통행 허용치가 아니다.
    if(pick.dist > NODE_TOL)
      return fail("access_unverified", `${name}의 도로 도달 미확인 — 최근접 도로까지 ${Math.round(pick.dist)} m입니다. `
        + "그 사이의 통행은 검증되지 않았습니다. 도로 중심선 위에서 지점을 다시 지정하세요.", snap);
    if(!pick.edge.allowed)
      return fail(pick.edge.denied ? "blocked_endpoint" : "missing_cost",
        `${name}가 놓인 도로는 ${pick.edge.denied ? "기준 차량 통행 불가" : "차량 비용 자료 미확인"}입니다. 다른 도로로 옮겨 연결하지 않습니다.`, snap);
  }
  if(g.comp[a.edge.a] !== g.comp[b.edge.a])
    return fail("disconnected", `통행 불가 ${g.blocked}구간을 제외하면 선택한 두 도로가 이어지지 않습니다. 다른 도로로 옮겨 연결하지 않습니다.`, snap);
  const query = splitAtPoints(g, [a, b]);
  const edges = dijkstra(query, a.node, b.node);
  if(!edges) return fail("disconnected", "선택한 두 도로 사이의 경로가 없습니다", snap);
  const used = edges.map(e => pieceFeature(e, g.features));
  draw(used);

  const vd = { clear:0, needs_cv:0, unknown:0, blocked:0 };
  let meters = 0;
  const counted = new Set();
  used.forEach((f, i) => {
    const p = f.properties || {};
    meters += p.length_m || 0;
    const fi = edges[i].edge.fi;
    if(!counted.has(fi) && vd[p.verdict] != null) vd[p.verdict]++;
    counted.add(fi);
  });
  return { ok:true, meters, segCount:counted.size, verdicts:vd,
           snap, costFromLedger:g.costFromLedger };
}
