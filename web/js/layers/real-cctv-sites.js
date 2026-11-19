/* Fire-Lane · real 전용 추가 CCTV 지점
   ────────────────────────────────────────────────────────────
   공공 CCTV 대장(data/cctv.geojson, 파이프라인 발행)에 없는 팀 추가 지점을
   real 데이터셋(현장 사진)에서만 기존 CCTV와 같은 마커로 보인다(DECISIONS §446).
   simulation에서는 보이지 않는다 — 3D 장면에 그 카메라가 없어 촬영할 수 없다.

   정본은 web/real-cctv-sites.geojson 하나다. 서버도 같은 파일로 real 사진 등록을 받는다.
   S.DATA.cctv 를 「대장 + 추가 지점」으로 바꿔 끼우므로 사진창·경로 CCTV 목록·출동 범위가
   따로 고칠 것 없이 같은 목록을 본다. 파일이 없거나 형식이 틀리면 추가 지점 없이 동작한다.
   ──────────────────────────────────────────────────────────── */
import { CONFIG } from "../config-access.js";
import { S } from "../state.js";
import { coverageData } from "./coverage.js";
import { buildMarkers } from "./markers.js";
import { refreshDispatchScope } from "./dispatch-scope.js";

export const REAL_CCTV_SITES_URL = "./real-cctv-sites.geojson";
const SITE_ID = /^CCTV-[0-9a-f]{32}$/;

/* 추가 지점 목록 검사. 대장과 ID가 겹치거나 좌표·ID 형식이 틀리면 전체를 거절한다
   (일부만 받으면 어느 지점이 빠졌는지 화면에서 알 수 없다). */
export function parseRealCctvSites(value, baseIds = []){
  if(value?.type !== "FeatureCollection" || !Array.isArray(value.features))
    throw new Error("real 추가 CCTV 목록 형식을 확인할 수 없습니다.");
  const seen = new Set(baseIds);
  return value.features.map(feature => {
    const id = feature?.properties?.cctv_site_id, c = feature?.geometry?.coordinates;
    if(feature?.type !== "Feature" || feature.geometry?.type !== "Point" || !Array.isArray(c) || c.length !== 2
      || !c.every(Number.isFinite) || Math.abs(c[0]) > 180 || Math.abs(c[1]) > 90
      || typeof id !== "string" || !SITE_ID.test(id))
      throw new Error("real 추가 CCTV의 좌표 또는 ID 형식이 올바르지 않습니다.");
    if(seen.has(id)) throw new Error("real 추가 CCTV의 ID가 다른 지점과 겹칩니다.");
    seen.add(id);
    return feature;
  });
}

export function createRealCctvSites({state = S, config = CONFIG, fetcher = (...args) => fetch(...args),
  warn = (...args) => console.warn(...args)} = {}){
  let base = null, extra = null, loading = null, wanted = false, shown = false;

  function paint(){
    const map = state.map, data = state.DATA.cctv;
    if(!map?.getSource) return;
    map.getSource("pt-cctv")?.setData(data);
    map.getSource("markers")?.setData(buildMarkers());
    const spec = config.markers.find(marker => marker.data === "cctv" && marker.cover);
    if(spec) map.getSource(spec.id + "-cov")?.setData(coverageData(spec, data));
    refreshDispatchScope();
  }
  function apply(){
    // 다른 코드가 대장을 바꿔 끼웠으면 그 대장을 새 기준으로 삼는다.
    if(!base || (state.DATA.cctv !== base.shown && state.DATA.cctv !== base.source)) {
      if(!state.DATA.cctv?.features) return false;
      base = {source:state.DATA.cctv, shown:null};
    }
    const on = wanted && extra?.length > 0;
    if(on === shown && state.DATA.cctv === (on ? base.shown : base.source)) return false;
    base.shown = on ? {...base.source, features:[...base.source.features, ...extra]} : null;
    state.DATA.cctv = on ? base.shown : base.source;
    shown = on;
    paint();
    return true;
  }
  function load(){
    loading ??= Promise.resolve().then(() => fetcher(REAL_CCTV_SITES_URL)).then(response => {
      if(!response.ok) throw new Error(`real 추가 CCTV 목록을 읽지 못했습니다(${response.status}).`);
      return response.json();
    }).then(value => {
      extra = parseRealCctvSites(value, state.DATA.cctv?.features?.map(f => f.properties?.cctv_site_id));
    }).catch(error => { extra = []; warn("real 추가 CCTV 지점 없이 진행합니다.", error); });
    return loading;
  }
  /* dataset: "real" 이면 추가 지점을 보이고, 그 밖(simulation·연결 전)에는 대장만 보인다. */
  async function setDataset(dataset){
    wanted = dataset === "real";
    if(wanted && extra === null) await load();
    return apply();
  }
  return {setDataset, isShown:() => shown, siteIds:() => (extra || []).map(f => f.properties.cctv_site_id)};
}
