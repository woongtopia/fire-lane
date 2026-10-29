/* Fire-Lane · 장소 색인
   ════════════════════════════════════════════════════════════
   관제사는 "동명로 25번길 화재" 같은 말을 듣고 시작한다. 지도를 눈으로
   뒤지게 두면 관제 화면이 아니다.

   ★ 2026-09-15. 패널 위쪽의 단순 검색창을 없앴다(사용자 결정). 검색은
     출발·도착 칸이 직접 받는다 — 입구가 둘이면 "찾아보기" 와 "지정" 이
     헷갈린다. 이 파일에는 **색인과 질의만** 남는다. 화면은 ui/od.js 다.

   색인은 이미 있는 데이터로만 만든다. 새 파일을 받지 않는다.
     상호 · 주소 · 건물명(시군구용 이름 포함) · 도로명
   ★ 원룸 후보는 등록 이름이 없으면 도로명주소로 표시·검색한다.
   ★ 도로명은 세그먼트가 여러 개라 대표점 하나로 접는다. 선택한 대표점은
     출발·도착과 경로 계산에 쓰며 지도 시야는 이동하지 않는다.

   ★ S.DATA.poiRaw / bldRaw / segRaw 는 이미 읽은 피처의 별칭이다.
     data.js 가 캐시하므로 네트워크를 다시 타지 않는다.
   ════════════════════════════════════════════════════════════ */
import { S } from "../state.js";
import { buildingPlaces, buildingAddressKey, buildingsByAddress, tenantFloorLabel } from "../building-places.js";
import { apartmentPlaces } from "../apartment-candidates.js";

/* ★ 처음 부를 때 만든다. 부팅 시점에 만들면 화면이 뜨기 전에
   2,400여 건을 도는데, 검색은 그보다 늦게 쓰인다. */
let INDEX = null;
let INDEX_DATA = null;

function buildIndex(){
    const DATA = S.DATA;
    const idx = [], seen = new Set();
    const push = (kind, name, addr, lnglat, aliases = [], identity = "", extra = {}) => {
      if(!name) return;
      const k = identity ? kind + "|" + identity : kind + "|" + name + "|" + addr;
      if(seen.has(k)) return;
      seen.add(k);
      idx.push({kind, name, addr: addr || "", c: lnglat, ...extra,
                key: [name, ...aliases, addr||""].join(" ").toLowerCase().replace(/\s+/g,"")});
    };
    /* 전체 층 입주업체를 검색한다. 보충 자료가 없으면 기존 상가 검색을 유지한다.
       1층 외 업체만 단일 건물의 실제 발행 대표점에 연결한다. 기존 1층 상가 좌표는 보존한다. */
    const byAddress = buildingsByAddress(DATA.bldRaw || []);
    const stores = DATA.tenantRaw ?? DATA.poiRaw ?? [];
    stores.forEach(f => {
      const p = f.properties || {};
      const matches = byAddress.get(buildingAddressKey(p.addr)) || [];
      const floor = Number.isInteger(p.floor) && p.floor !== 0 ? p.floor : null;
      const nonGroundFloor = floor !== null && floor !== 1;
      const building = nonGroundFloor && matches.length === 1 && matches[0].hasRepresentativePoint ? matches[0] : null;
      const coordinates = building ? building.c : f.geometry?.coordinates;
      if(f.geometry?.type !== "Point" || !Array.isArray(coordinates) || coordinates.length < 2 ||
        !Number.isFinite(coordinates[0]) || !Number.isFinite(coordinates[1]) ||
        Math.abs(coordinates[0]) > 180 || Math.abs(coordinates[1]) > 90) return;
      const detail = [p.addr, tenantFloorLabel(floor), p.sub].filter(Boolean).join(" · ");
      push("상가", p.name, p.addr, coordinates, [],
        p.store_id ? `store:${p.store_id}` : "", {
          floor, detail, sourceDate:p.source_date || "", locateOnSelect:nonGroundFloor,
          locationBasis:building ? "건물 대표점 · 출입구 미확인" : "업체 등록 위치 · 출입구·건물동 미확인",
        });
    });
    const apartments = apartmentPlaces(DATA.apartments);
    apartments.forEach(place =>
      push(place.kind, place.name, place.addr, place.c, place.names,
        `apartment:${place.complexId}:${place.apartmentId}`, {
          roadC:place.roadC, complexId:place.complexId, apartmentId:place.apartmentId,
          roadSelection:place.roadSelection, dong:place.dong,
        }));
    /* 같은 이름의 다른 건물은 유지하고 등록 이름·도로명주소로 찾는다. */
    const mappedBuildings = new Set(apartments.map(place => place.buildingId).filter(Boolean));
    buildingPlaces((DATA.bldRaw || []).filter(f => !mappedBuildings.has(String(f.properties?.BUL_MAN_NO)))).forEach(place =>
      push(place.kind, place.name, place.addr, place.c,
        [...place.names, place.roomInfo?.lot_address || "", place.nameInfo?.lot_address || "",
          ...(["원룸", "원룸 후보"].includes(place.kind) ? ["원룸"] : [])], place.id));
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
    if(!INDEX || INDEX_DATA !== S.DATA){ INDEX = buildIndex(); INDEX_DATA = S.DATA; }
    const q = (raw||"").trim().toLowerCase().replace(/\s+/g,"");
    if(q.length < 1) return [];
    const hit = [];
    for(const it of INDEX){
      const at = it.key.indexOf(q);
      if(at < 0) continue;
      /* 정렬 점수 — 앞에서 걸릴수록, 이름이 짧을수록(=정확할수록) 위로.
         도로명은 신고 접수 어휘라 살짝 가산한다. */
      hit.push([at * 4 + it.name.length - (["도로", "아파트"].includes(it.kind) ? 12 : 0), it]);
      if(hit.length > 400) break;
    }
    hit.sort((a,b) => a[0] - b[0]);
    return hit.slice(0, limit).map(h => h[1]);
}
