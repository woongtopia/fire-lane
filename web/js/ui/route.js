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

   ★ 노드 접합 허용오차는 파이프라인과 같은 0.5m 를 쓴다
     (`src/firelane/seg/params.py` NODE_TOL). 다르게 잡으면 같은 데이터에서
     다른 위상이 나온다.
   ════════════════════════════════════════════════════════════ */
import { S } from "../state.js";
import { PXM } from "../layers/segments.js";

/* 정본은 src/firelane/seg/params.py 의 NODE_TOL. 여기 값은 그 사본이며
   바뀌면 같이 고쳐야 한다(같은 위상을 만들기 위한 값이다). */
const NODE_TOL = 0.5;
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
   끝점을 0.5m 안에서 한 노드로 묶는다. 격자 칸만 보고 묶으면 0.4m 떨어진
   두 점이 다른 칸에 떨어져 갈라지므로, 이웃 9칸을 훑어 실제 거리로 판정한다.
   (파이프라인은 STRtree + union-find 로 같은 일을 한다) */
function buildGraph(){
  const feats = (S.DATA && S.DATA.segRaw) || [];
  const pts = [], cells = new Map(), adj = new Map();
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
  const link = (a, b, cost, fi) => {
    if(!adj.has(a)) adj.set(a, []);
    adj.get(a).push({ to:b, cost, fi });
  };

  let blocked = 0, noCost = 0;
  feats.forEach((f, fi) => {
    let co = f.geometry && f.geometry.coordinates;
    if(!co || !co.length) return;
    if(Array.isArray(co[0][0])) co = co[0];              // MultiLineString 방어
    const p = f.properties || {};
    const rv = RV && RV[p.seg_uid];

    /* 통행 불가는 아예 뺀다. 비싸게 두면 다른 길이 없을 때 Dijkstra 가
       그것을 쓴다 — "막힌 길로라도 도달" 은 답이 아니다. */
    if(rv ? rv.passable === 0 : p.verdict === "blocked"){ blocked++; return; }
    const cost = rv ? rv.cost : (p.length_m || mdist(co[0], co[co.length-1]));
    if(!rv) noCost++;
    if(!(cost > 0) || !isFinite(cost)) return;

    const a = nodeOf(co[0]), b = nodeOf(co[co.length - 1]);
    if(a === b) return;                                   // 고리는 경로에 쓸모없다
    link(a, b, cost, fi); link(b, a, cost, fi);
  });
  /* 연결 요소. 통행 불가를 빼면 도로망이 여러 조각으로 갈린다 —
     실측(2026-09-15): 노드 751 · 엣지 807 · 조각 17개, 큰 것이 706노드다.
     조각 번호를 미리 매겨 두고 아래에서 "같은 조각에 있는 노드" 를 고른다. */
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
  GRAPH = { pts, adj, comp, parts:nc, blocked,
            costFromLedger: RV != null && noCost === 0 };
  return GRAPH;
}

/* 조각마다 제일 가까운 노드를 하나씩 모은다.
   ★ 그냥 최근접 노드를 쓰면 안 된다. 실측(2026-09-15) — 지산119안전센터는
     24m 앞의 **3노드짜리 고립 조각**에 붙었고, 목적지는 706노드 본망에
     있어서 "경로 없음" 이 나왔다. 길이 없는 게 아니라 **붙인 자리가 틀린**
     것이다. 그래서 조각별 후보를 모아 두고, 두 지점이 함께 들어 있는
     조각 중 끌어온 거리의 합이 제일 작은 것을 고른다.
   ★ 끌어온 거리는 화면에 밝힌다. 말없이 30m 옆 골목에서 출발시키면
     "내가 찍은 곳에서 출발한다" 로 읽힌다. */
const SNAP_MAX = 400;   // m. 이보다 먼 도로는 후보로 보지 않는다

function nearestPerPart(g, c){
  const best = new Map();
  for(let i = 0; i < g.pts.length; i++){
    const d = mdist(g.pts[i], c);
    if(d > SNAP_MAX) continue;
    const k = g.comp[i], cur = best.get(k);
    if(!cur || d < cur.dist) best.set(k, { node:i, dist:d });
  }
  return best;
}

/* 두 지점이 같이 들어 있는 조각 중 가장 가까운 짝. 없으면 null. */
function pairNodes(g, from, to){
  const A = nearestPerPart(g, from), B = nearestPerPart(g, to);
  let pick = null;
  for(const [k, a] of A){
    const b = B.get(k);
    if(!b) continue;
    const score = a.dist + b.dist;
    if(!pick || score < pick.score) pick = { score, a, b, part:k };
  }
  return pick;
}

/* ── Dijkstra ────────────────────────────────────────────────
   노드 2천여 개 · 엣지 1천여 개라 이진 힙이면 즉시 끝난다. */
function dijkstra(g, src, dst){
  const dist = new Float64Array(g.pts.length).fill(Infinity);
  const prev = new Int32Array(g.pts.length).fill(-1);
  const prevEdge = new Int32Array(g.pts.length).fill(-1);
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
        dist[e.to] = nd; prev[e.to] = u; prevEdge[e.to] = e.fi;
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
  const g = GRAPH || buildGraph();
  if(!g.pts.length){ clearRoute(); return { ok:false, reason:"도로망을 읽지 못했습니다" }; }

  const pick = pairNodes(g, from.c, to.c);
  if(!pick){
    clearRoute();
    return { ok:false, reason:`통행 불가 ${g.blocked}구간을 빼면 두 지점이 같은 도로망에 `
      + `있지 않습니다(도로망 조각 ${g.parts}개)` };
  }
  const a = pick.a, b = pick.b;
  if(a.node === b.node){
    clearRoute();
    return { ok:false, reason:"두 지점이 같은 도로 지점에 붙습니다", snap:[a.dist, b.dist] };
  }
  const edges = dijkstra(g, a.node, b.node);
  if(!edges){
    clearRoute();
    return { ok:false, snap:[a.dist, b.dist],
      reason:`통행 불가 ${g.blocked}구간을 빼면 두 지점이 이어지지 않습니다` };
  }

  const feats = (S.DATA.segRaw || []);
  const used = edges.map(i => feats[i]);
  draw(used);

  const vd = { clear:0, needs_cv:0, unknown:0, blocked:0 };
  let meters = 0;
  used.forEach(f => {
    const p = f.properties || {};
    meters += p.length_m || 0;
    if(vd[p.verdict] != null) vd[p.verdict]++;
  });
  return { ok:true, meters, segCount:used.length, verdicts:vd,
           snap:[a.dist, b.dist], costFromLedger:g.costFromLedger };
}
