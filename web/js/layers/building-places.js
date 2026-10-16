/* 명시 원룸과 용도에 따른 후보를 표시한다. 등록 이름이 없으면 주소를 쓴다. */
import { S } from "../state.js";
import { buildingPlaces } from "../building-places.js";

export function addBuildingPlaces(buildings){
  const features = buildingPlaces(buildings?.features).filter(place => ["원룸", "원룸 후보"].includes(place.kind))
    .map((place, order) => ({type:"Feature", properties:{name:place.name, addr:place.addr,
      kind:place.kind, evidence:place.evidence, order},
      geometry:{type:"Point", coordinates:place.c}}));
  if(!features.length) return;

  const map = S.map;
  map.addSource("building-places", {type:"geojson", data:{type:"FeatureCollection", features}});
  map.addLayer({id:"building-place-dot", type:"circle", source:"building-places", minzoom:16,
    layout:{"circle-sort-key":["-", 0, ["get", "order"]]},
    paint:{"circle-radius":3.5, "circle-color":"#c4b5fd",
      "circle-stroke-color":"#151a25", "circle-stroke-width":1}});
  map.addLayer({id:"building-place-label", type:"symbol", source:"building-places", minzoom:17,
    layout:{"text-field":["get", "name"], "text-size":12,
      "text-offset":[0, 0.9], "text-anchor":"top", "text-allow-overlap":false,
      "text-padding":3, "symbol-sort-key":["get", "order"]},
    paint:{"text-color":"#e9ddff", "text-halo-color":"#151a25", "text-halo-width":1.5}});

  let popup = null;
  const showName = event => {
    const feature = event.features?.[0];
    if(!feature?.properties?.name) return;
    popup?.remove();
    const p = feature.properties;
    const detail = [p.name, p.kind, p.evidence, p.addr !== p.name ? p.addr : "",
      "건물 대표점 · 출입구 미확인"].filter(Boolean).join(" · ");
    popup = new maplibregl.Popup({closeButton:false, maxWidth:"300px"})
      .setLngLat(feature.geometry.coordinates)
      .setText(detail).addTo(map);
  };
  for(const id of ["building-place-dot", "building-place-label"]){
    map.on("click", id, showName);
    map.on("mouseenter", id, () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", id, () => { map.getCanvas().style.cursor = ""; });
  }
}
