import { S } from "../state.js";
import { apartmentPlaces, candidateSegments } from "../apartment-candidates.js";

export const APARTMENT_LAYERS = ["apartment-footprints", "apartment-footprint-outline",
  "apartment-candidate-casing", "apartment-candidate-lines", "apartment-access", "apartment-dong-label"];
const collection = features => ({type:"FeatureCollection", features});
const imagery = bundle => (bundle?.imagery || []).filter(item => /^[a-z0-9-]+$/.test(item.id)
  && typeof item.url === "string" && item.url.startsWith("./data/apartment_ortho/")
  && Array.isArray(item.coordinates) && item.coordinates.length === 4
  && item.coordinates.every(c => Array.isArray(c) && c.length === 2 && c.every(Number.isFinite)));
export const apartmentImageryLayers = bundle => imagery(bundle).map(item => `apartment-ortho-${item.id}`);

export function apartmentView(view, bundle){
  // ImageSource는 attribution을 허용하지 않는다. 지도 기본 출처 컨트롤로
  // 전달하며 customAttribution은 HTML을 받으므로 원천의 텍스트를 이스케이프한다.
  const escape = text => String(text).replace(/[&<>"']/g,
    c => ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"}[c]));
  const sources = [...new Set(imagery(bundle).map(item => escape(item.source || "국토지리정보원 항공정사영상")))];
  const result = sources.length ? {...view, apartmentAttribution:sources} : view;
  const b = bundle?.viewBounds;
  if(!Array.isArray(b) || b.length !== 2 || b.some(c => !Array.isArray(c)
    || c.length !== 2 || !c.every(Number.isFinite))) return result;
  return {...result, maxBounds:[
    [Math.min(view.maxBounds[0][0], b[0][0]), Math.min(view.maxBounds[0][1], b[0][1])],
    [Math.max(view.maxBounds[1][0], b[1][0]), Math.max(view.maxBounds[1][1], b[1][1])],
  ]};
}

export function addApartmentCandidates(bundle){
  const segments = candidateSegments(bundle), places = apartmentPlaces(bundle);
  if(!segments.length) return;
  const map = S.map;
  for(const item of imagery(bundle)){
    const id = `apartment-ortho-${item.id}`;
    // JSON만 새로 받아도 이전 크롭 JPEG를 새 좌표에 붙이지 않도록 이미지별 캐시 키를 쓴다.
    const url = /^[a-f0-9]{64}$/i.test(item.image_sha256 || "")
      ? `${item.url}${item.url.includes("?") ? "&" : "?"}v=${item.image_sha256}` : item.url;
    map.addSource(id, {type:"image", url, coordinates:item.coordinates});
    map.addLayer({id, type:"raster", source:id, layout:{visibility:S.orthoValidation ? "visible" : "none"},
      paint:{"raster-opacity":0.95, "raster-fade-duration":0}}, "bld-3d");
  }
  map.addSource("apartments", {type:"geojson", data:collection(segments)});
  map.addSource("apartment-footprints", {type:"geojson", data:bundle.buildings || collection([])});
  map.addSource("apartment-places", {type:"geojson", data:collection(places.map(p => ({
    type:"Feature", geometry:{type:"Point", coordinates:p.c},
    properties:{id:String(p.apartmentId), complex_id:p.complexId, name:p.name, dong:p.dong},
  })))});
  map.addSource("apartment-access", {type:"geojson", data:collection(places.map(p => ({
    type:"Feature", geometry:{type:"Point", coordinates:p.roadC},
    properties:{name:p.name},
  })))});
  map.addLayer({id:"apartment-footprints", type:"fill", source:"apartment-footprints",
    paint:{"fill-color":"#617286", "fill-opacity":0.22}});
  map.addLayer({id:"apartment-footprint-outline", type:"line", source:"apartment-footprints",
    paint:{"line-color":"#b8c6d5", "line-width":1.2}});
  map.addLayer({id:"apartment-candidate-casing", type:"line", source:"apartments",
    paint:{"line-color":"#202936", "line-width":6}});
  map.addLayer({id:"apartment-candidate-lines", type:"line", source:"apartments",
    paint:{"line-color":"#c5ced8", "line-width":3, "line-dasharray":[2, 1]}});
  map.addLayer({id:"apartment-access", type:"circle", source:"apartment-access", minzoom:15,
    paint:{"circle-radius":3.5, "circle-color":"#c5ced8", "circle-stroke-color":"#202936", "circle-stroke-width":1}});
  map.addLayer({id:"apartment-dong-label", type:"symbol", source:"apartment-places", minzoom:15,
    layout:{"text-field":["get", "dong"], "text-size":13, "text-allow-overlap":false, "text-padding":2},
    paint:{"text-color":"#ffffff", "text-halo-color":"#202936", "text-halo-width":2}});
  let popup;
  for(const layer of ["apartment-candidate-lines", "apartment-dong-label"]){
    map.on("click", layer, e => {
      if(S.od?.picking) return;
      const p = e.features?.[0]?.properties;
      if(!p) return;
      popup?.remove();
      popup = new maplibregl.Popup({closeButton:true, maxWidth:"260px"}).setLngLat(e.lngLat)
        .setText(`${p.name || p.road_name || "아파트 내부 통로"} · 통로 후보 · 폭·차량 통행 미확인`).addTo(map);
    });
    map.on("mouseenter", layer, () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", layer, () => { map.getCanvas().style.cursor = ""; });
  }
}
