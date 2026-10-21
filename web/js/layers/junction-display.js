/* 검토한 교차부의 표시 면. 폭·판정·경로 입력과 분리한다. */
import { CONFIG } from "../config-access.js";
import { S } from "../state.js";
import { vColor } from "../verdict.js";
import { JUNCTION_DISPLAY } from "../../data/junction-display.generated.js";

export const JUNCTION_DISPLAY_LAYERS = ["junction-display-fill", "junction-display-outline"];
const SOURCE = "junction-display";
const sessions = new WeakMap();
const collection = features => ({type:"FeatureCollection", features});
const equal = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const position = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
const sameLine = (actual, expected) => Array.isArray(actual) && Array.isArray(expected)
  && actual.length >= 2 && actual.length === expected.length
  && actual.every((p, i) => position(p) && position(expected[i])
    && p.every((value, axis) => Math.abs(value - expected[i][axis]) <= 1e-7));
const ring = points => Array.isArray(points) && points.length >= 4
  && points.every(position) && equal(points[0], points.at(-1));
const polygon = rings => Array.isArray(rings) && rings.length > 0 && rings.every(ring);
const validGeometry = geometry => geometry?.type === "Polygon"
  ? polygon(geometry.coordinates)
  : geometry?.type === "MultiPolygon" && Array.isArray(geometry.coordinates)
    && geometry.coordinates.length > 0 && geometry.coordinates.every(polygon);

export function junctionDisplayFeatures(segments, bundle = JUNCTION_DISPLAY){
  if(bundle?.kind !== "JUNCTION_DISPLAY_ONLY" || bundle.version !== 1
    || !Array.isArray(bundle.patches)) return collection([]);
  const originals = Array.isArray(segments?.features) ? segments.features : [];
  const features = [];
  for(const patch of bundle.patches){
    if(!patch || typeof patch.seg_uid !== "string") continue;
    const matches = originals.filter(f => f.properties?.seg_uid === patch.seg_uid);
    if(matches.length !== 1 || bundle.patches.filter(p => p?.seg_uid === patch.seg_uid).length !== 1)
      continue;
    const original = matches[0], p = original.properties;
    if(p.width_min_m !== null || p.verdict !== "unknown" || p.unknown_reason !== "width"
      || patch.width_status !== "UNKNOWN" || patch.display_only !== true
      || original.geometry?.type !== "LineString"
      || !sameLine(original.geometry.coordinates, patch.expected_centerline_wgs84)
      || !validGeometry(patch.geometry)) continue;
    features.push({type:"Feature", id:patch.id,
      geometry:structuredClone(patch.geometry),
      properties:{...p, junction_display_only:true, junction_display_label:patch.label}});
  }
  return collection(features);
}

export function syncJunctionDisplay(map = S.map){
  const session = map && sessions.get(map);
  if(!session || session.syncing || !map.getLayer("seg-l")) return;
  session.syncing = true;
  try {
    const visibility = S.orthoValidation ? "none" : map.getLayoutProperty("seg-l", "visibility") || "visible";
    const filter = map.getFilter("seg-l") || null;
    const color = `rgb(${vColor("unknown")})`;
    const opacity = S.dispatchMode ? CONFIG.dispatch.dimAlpha / 255 : 0.58;
    for(const id of JUNCTION_DISPLAY_LAYERS){
      if(!map.getLayer(id)) continue;
      if((map.getLayoutProperty(id, "visibility") || "visible") !== visibility)
        map.setLayoutProperty(id, "visibility", visibility);
      if(!equal(map.getFilter(id), filter)) map.setFilter(id, filter);
      const kind = id.endsWith("fill") ? "fill" : "line";
      for(const [key, value] of [[`${kind}-color`, color], [`${kind}-opacity`, opacity]])
        if(!equal(map.getPaintProperty(id, key), value)) map.setPaintProperty(id, key, value);
    }
    if(visibility === "none" || S.off.has("unknown")) session.popup?.remove();
  } finally { session.syncing = false; }
}

export function addJunctionDisplay(segments){
  const map = S.map, data = junctionDisplayFeatures(segments);
  if(!data.features.length) return;
  const color = `rgb(${vColor("unknown")})`;
  map.addSource(SOURCE, {type:"geojson", data});
  // 기존 판정선이 위에 남아 이웃 도로의 폭·색과 원래 피킹을 보존한다.
  map.addLayer({id:JUNCTION_DISPLAY_LAYERS[0], type:"fill", source:SOURCE,
    paint:{"fill-color":color, "fill-opacity":0.58}}, "seg-l");
  map.addLayer({id:JUNCTION_DISPLAY_LAYERS[1], type:"line", source:SOURCE,
    paint:{"line-color":color, "line-opacity":0.58, "line-width":1.2,
      "line-dasharray":[3, 2]}}, "seg-l");
  const session = {syncing:false, popup:null};
  sessions.set(map, session);
  // 범례·테마·데모가 기존 seg-l을 바꿀 때 같은 표시 상태를 따른다.
  map.on("styledata", () => syncJunctionDisplay(map));
  map.on("click", JUNCTION_DISPLAY_LAYERS[0], e => {
    if(S.od?.picking || e.originalEvent?.defaultPrevented) return;
    const foreground = map.queryRenderedFeatures(e.point);
    if(foreground.some(f => f.layer?.id === "seg-l"
      || ["symbol", "circle", "fill-extrusion"].includes(f.layer?.type))) return;
    const p = e.features?.[0]?.properties;
    if(!p?.junction_display_only) return;
    session.popup?.remove();
    session.popup = new maplibregl.Popup({closeButton:true, maxWidth:"260px"})
      .setLngLat(e.lngLat)
      .setText(`${p.junction_display_label || "교차로"} · 도로 폭 미확정 · 통행 미확인. 교차로 영역은 지도 연결 표시용입니다.`)
      .addTo(map);
  });
  syncJunctionDisplay(map);
}
