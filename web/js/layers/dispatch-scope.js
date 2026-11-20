/* Fire-Lane · 출동 중 표시 범위
   ────────────────────────────────────────────────────────────
   출동 중(상황 active)에는 CCTV·소화전을 도착지 주변 150m 안의 것만 보인다
   (2026-10-30 사용자 요청, DECISIONS §390). 반경은 도착지 촬영 대상 CCTV를 고르는
   CAPTURE_RADIUS_M 과 같은 값을 그대로 쓴다 — 숫자를 두 곳에 두지 않는다.

   건드리는 레이어: 3D 마커(mk-3d, kind 로 시설 구분) · 간판(m-cctv-sign, m-hyd-sign)
   · CCTV 유효범위 원(m-cctv-cov-f/-l) · 소화전 물결(hyd-pulse, hyd-pulse2).
   레이어마다 원래 필터가 있으면 ["all", 원래, 범위] 로 합치고, 범위를 풀면 원래 필터로 되돌린다.
   mk-3d 의 숨긴 마커(S.markerOff) 필터는 toggles.js 가 쓰던 것과 같은 식을 여기서 한 번만 만든다.
   ──────────────────────────────────────────────────────────── */
import { S } from "../state.js";
import { CAPTURE_RADIUS_M } from "../ui/destination-capture.js";

export const DISPATCH_SCOPE_RADIUS_M = CAPTURE_RADIUS_M;

/* 범위를 적용할 시설. key = 원천 GeoJSON 의 고유 속성(둘 다 전체 자료에서 유일함을 확인했다). */
const SCOPED = [
  { kind:"m-cctv", data:"cctv", key:"cctv_site_id", layers:["m-cctv-sign","m-cctv-cov-f","m-cctv-cov-l"] },
  { kind:"m-hyd",  data:"hyd",  key:"시설번호",      layers:["m-hyd-sign","hyd-pulse","hyd-pulse2"] },
];

let scope = null;          // {center:[lon,lat], ids:Map<kind, string[]>} 또는 null
const baseFilters = new Map(); // layerId → 범위 적용 전 필터

export function distanceMeters(a, b){
  const R = 6371008.8, rad = Math.PI/180;
  const dLat = (b[1]-a[1])*rad, dLon = (b[0]-a[0])*rad;
  const h = Math.sin(dLat/2)**2 + Math.cos(a[1]*rad)*Math.cos(b[1]*rad)*Math.sin(dLon/2)**2;
  return 2*R*Math.asin(Math.min(1, Math.sqrt(h)));
}

const validPoint = c => Array.isArray(c) && c.length === 2 && c.every(Number.isFinite)
  && Math.abs(c[0]) <= 180 && Math.abs(c[1]) <= 90;

/* 범위 안 시설 ID. 좌표가 깨진 지점은 포함하지 않는다(보이지 않는 쪽이 안전하다). */
export function scopedIds(features, center, radiusM = DISPATCH_SCOPE_RADIUS_M, key = "cctv_site_id"){
  const ids = new Set();
  for(const f of features || []){
    const id = f?.properties?.[key], c = f?.geometry?.coordinates;
    if(id == null || id === "" || f?.geometry?.type !== "Point" || !validPoint(c)) continue;
    if(distanceMeters(center, c) <= radiusM) ids.add(String(id));
  }
  return [...ids].sort();
}

/* mk-3d 필터. 숨긴 마커와 출동 범위를 합친다. 둘 다 없으면 null(종전과 같다). */
export function markerFilter(){
  const parts = [];
  if(S.markerOff.size) parts.push(["!",["in",["get","kind"],["literal",[...S.markerOff]]]]);
  if(scope) for(const spec of SCOPED)
    parts.push(["any",["!=",["get","kind"],spec.kind],["in",["get",spec.key],["literal",scope.ids.get(spec.kind) || []]]]);
  return parts.length === 0 ? null : parts.length === 1 ? parts[0] : ["all",...parts];
}

export function applyMarkerFilter(){
  if(S.map?.getLayer?.("mk-3d")) S.map.setFilter("mk-3d", markerFilter());
}

function applyLayerFilters(){
  const map = S.map;
  if(!map) return;
  for(const spec of SCOPED){
    const inScope = scope ? ["in",["get",spec.key],["literal",scope.ids.get(spec.kind) || []]] : null;
    for(const id of spec.layers){
      if(!map.getLayer?.(id)) continue;
      if(!baseFilters.has(id)) baseFilters.set(id, map.getFilter?.(id) ?? null);
      const base = baseFilters.get(id);
      map.setFilter(id, !inScope ? base : base ? ["all",base,inScope] : inScope);
    }
  }
  applyMarkerFilter();
}

/* center = 도착지 [lon,lat]. null 이면 범위를 푼다. 같은 중심이면 다시 계산하지 않는다. */
export function setDispatchScope(center, radiusM = DISPATCH_SCOPE_RADIUS_M){
  if(!validPoint(center)){
    if(!scope) return false;
    scope = null; applyLayerFilters(); return true;
  }
  if(scope && scope.center[0] === center[0] && scope.center[1] === center[1] && scope.radiusM === radiusM) return false;
  const ids = new Map(SCOPED.map(spec => [spec.kind, scopedIds(S.DATA?.[spec.data]?.features, center, radiusM, spec.key)]));
  scope = {center:[center[0],center[1]], radiusM, ids};
  applyLayerFilters();
  return true;
}

/* 지점 목록이 바뀐 뒤(real 추가 지점 표시·해제) 같은 중심으로 범위 안 ID를 다시 고른다. */
export function refreshDispatchScope(){
  if(!scope) return false;
  const {center, radiusM} = scope;
  scope = null;
  return setDispatchScope(center, radiusM);
}

export const getDispatchScope = () => scope ? {center:[...scope.center], radiusM:scope.radiusM,
  ids:Object.fromEntries([...scope.ids].map(([kind,list]) => [kind,[...list]]))} : null;
