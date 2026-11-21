/* 사진 연결 도로와 CCTV에 가까운 도로 구간을 강조한다. 원본 형상·판정·표시 상태는 바꾸지 않는다. */
/* 사진 도로 강조선 색. 선택한 CCTV 원판(icons/cctv.js)과 사진 창의 「사진 도로」
   표식(cctv-photos.css)이 같은 보라를 쓴다 — 선택한 CCTV 와 그 사진이 찍은 도로가
   한 색으로 묶여 보이게 한다. 바꿀 때 cctv-photos.css 도 함께 본다. */
export const PHOTO_ROAD_COLOR = "#b45bff";
export const PHOTO_ROAD_LAYERS = ["cctv-photo-road-halo", "cctv-photo-road-line"];
const NEARBY_CCTV_ROAD_SOURCE = "cctv-nearby-road";
export const NEARBY_CCTV_ROAD_LAYERS = ["cctv-nearby-road-halo", "cctv-nearby-road-line"];
const ABOVE = new Set(["m-cctv-sign", "od-dot", "od-pin"]);
const roadFilter = roadId => ["==", ["get", "seg_uid"], typeof roadId === "string" ? roadId : ""];
const emptyCollection = () => ({type:"FeatureCollection",features:[]});

export function addPhotoRoadHighlight(map){
  if(!map?.getSource?.("seg")) return false;
  const before = map.getStyle?.()?.layers?.find(layer => ABOVE.has(layer.id))?.id;
  if(!map.getSource(NEARBY_CCTV_ROAD_SOURCE))
    map.addSource(NEARBY_CCTV_ROAD_SOURCE,{type:"geojson",data:emptyCollection()});
  for(const [source,ids] of [["seg",PHOTO_ROAD_LAYERS],[NEARBY_CCTV_ROAD_SOURCE,NEARBY_CCTV_ROAD_LAYERS]]){
    for(const [index,id] of ids.entries()){
      if(map.getLayer(id)) continue;
      const halo = index === 0;
      map.addLayer({id,type:"line",source,...(source === "seg" ? {filter:roadFilter(null)} : {}),
        layout:{"line-cap":"round","line-join":"round"},
        paint:{"line-color":halo ? "#ffffff" : PHOTO_ROAD_COLOR,"line-opacity":1,
          "line-width":["interpolate",["linear"],["zoom"],16,halo ? 12 : 8,20,halo ? 16 : 12]}},before);
    }
  }
  return true;
}

export function setPhotoRoadHighlight(map,roadId=null){
  let updated = false;
  for(const id of PHOTO_ROAD_LAYERS){
    if(!map?.getLayer?.(id)) continue;
    // 항공 정합 검증이 숨긴 visibility를 선택 변경이나 닫기로 되살리지 않는다.
    map.setFilter(id,roadFilter(roadId));
    updated = true;
  }
  return updated;
}

export function setNearbyCctvRoadHighlight(map,collection=null){
  const source = map?.getSource?.(NEARBY_CCTV_ROAD_SOURCE);
  if(!source?.setData) return false;
  // 검증 모드가 숨긴 레이어를 다시 만들거나 켜지 않고, 현재 선택 형상만 교체한다.
  source.setData(collection ?? emptyCollection());
  return true;
}
