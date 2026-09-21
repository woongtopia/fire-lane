/* Fire-Lane · 장소 색인
   ════════════════════════════════════════════════════════════
   관제사는 "동명로 25번길 화재" 같은 말을 듣고 시작한다. 지도를 눈으로
   뒤지게 두면 관제 화면이 아니다.

   ★ 2026-09-15. 패널 위쪽의 단순 검색창을 없앴다(사용자 결정). 검색은
     출발·도착 칸이 직접 받는다 — 입구가 둘이면 "찾아보기" 와 "지정" 이
     헷갈린다. 이 파일에는 **색인과 질의만** 남는다. 화면은 ui/od.js 다.

   색인은 이미 있는 데이터로만 만든다. 새 파일을 받지 않는다.
     상호 2,077 · 주소 1,260 · 건물명 189 · 도로명 94
   ★ 건물은 3%만 이름이 있다. 나머지는 검색으로 못 찾는다 —
     그래서 상호와 도로명이 실질적인 진입로다.
   ★ 도로명은 세그먼트가 여러 개라 대표점 하나로 접는다. 신고는 보통
     "○○로 몇번길"로 오므로 도로 전체로 날아가면 충분하다.

   ★ S.DATA.poiRaw / bldRaw / segRaw 는 이미 읽은 피처의 별칭이다.
     data.js 가 캐시하므로 네트워크를 다시 타지 않는다.
   ════════════════════════════════════════════════════════════ */
import { S } from "../state.js";

/* ★ 처음 부를 때 만든다. 부팅 시점에 만들면 화면이 뜨기 전에
   2,400여 건을 도는데, 검색은 그보다 늦게 쓰인다. */
let INDEX = null;

function buildIndex(){
    const DATA = S.DATA;
    const idx = [], seen = new Set();
    const push = (kind, name, addr, lnglat) => {
      if(!name) return;
      const k = kind + "|" + name + "|" + addr;
      if(seen.has(k)) return;
      seen.add(k);
      idx.push({kind, name, addr: addr || "", c: lnglat,
                key: (name + " " + (addr||"")).toLowerCase().replace(/\s+/g,"")});
    };
    /* 상가 — 상호와 주소 둘 다 검색어에 들어간다 */
    (DATA.poiRaw||[]).forEach(f =>
      push("상가", f.properties.name, f.properties.addr, f.geometry.coordinates));
    /* 건물 — 이름 있는 것만. 폴리곤이라 첫 좌표를 대표점으로 쓴다 */
    (DATA.bldRaw||[]).forEach(f => {
      const nm = f.properties.BULD_NM; if(!nm) return;
      let c = f.geometry.coordinates;
      while(Array.isArray(c[0])) c = c[0];
      push("건물", nm, "", c);
    });
    /* 도로명 — 같은 이름의 세그먼트를 모아 길이 가중 중심점을 잡는다.
       단순 평균을 쓰면 짧은 파편이 많은 쪽으로 중심이 끌려간다. */
    const roads = {};
    (DATA.segRaw||[]).forEach(f => {
      const rn = f.properties.road_name; if(!rn) return;
      const w = f.properties.length_m || 1;
      let c = f.geometry.coordinates;
      if(Array.isArray(c[0][0])) c = c[0];
      const mid = c[Math.floor(c.length/2)];
      const r = roads[rn] || (roads[rn] = {x:0, y:0, w:0, n:0});
      r.x += mid[0]*w; r.y += mid[1]*w; r.w += w; r.n++;
    });
    Object.entries(roads).forEach(([rn, r]) =>
      push("도로", rn, `${r.n}구간`, [r.x/r.w, r.y/r.w]));
    return idx;
}

/* 검색 실행. 공백을 지운 부분일치이고, 앞에서 일치할수록 위로 올린다.
   ★ 이 화면에서 장소를 찾는 유일한 경로다. */
export function searchPlaces(raw, limit = 12){
    if(!INDEX) INDEX = buildIndex();
    const q = (raw||"").trim().toLowerCase().replace(/\s+/g,"");
    if(q.length < 1) return [];
    const hit = [];
    for(const it of INDEX){
      const at = it.key.indexOf(q);
      if(at < 0) continue;
      /* 정렬 점수 — 앞에서 걸릴수록, 이름이 짧을수록(=정확할수록) 위로.
         도로명은 신고 접수 어휘라 살짝 가산한다. */
      hit.push([at * 4 + it.name.length - (it.kind === "도로" ? 12 : 0), it]);
      if(hit.length > 400) break;
    }
    hit.sort((a,b) => a[0] - b[0]);
    return hit.slice(0, limit).map(h => h[1]);
}
