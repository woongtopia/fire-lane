/* 사진에 연결된 도로 후보만 강조한다. 원본 형상·판정·표시 상태는 바꾸지 않는다. */
const LAYERS = ["cctv-photo-road-halo", "cctv-photo-road-line"];
const ABOVE = new Set(["m-cctv-sign", "od-dot", "od-pin"]);
const roadFilter = roadId => ["==", ["get", "seg_uid"], typeof roadId === "string" ? roadId : ""];

export function addPhotoRoadHighlight(map){
  if(!map?.getSource?.("seg")) return false;
  const before = map.getStyle?.()?.layers?.find(layer => ABOVE.has(layer.id))?.id;
  for(const [index,id] of LAYERS.entries()){
    if(map.getLayer(id)) continue;
    const halo = index === 0;
    map.addLayer({id,type:"line",source:"seg",filter:roadFilter(null),
      layout:{"line-cap":"round","line-join":"round"},
      paint:{"line-color":halo ? "#ffffff" : "#b45bff","line-opacity":1,
        "line-width":["interpolate",["linear"],["zoom"],16,halo ? 12 : 8,20,halo ? 16 : 12]}},before);
  }
  return true;
}

export function setPhotoRoadHighlight(map,roadId=null){
  let updated = false;
  for(const id of LAYERS){
    if(!map?.getLayer?.(id)) continue;
    // 항공 정합 검증이 숨긴 visibility를 선택 변경이나 닫기로 되살리지 않는다.
    map.setFilter(id,roadFilter(roadId));
    updated = true;
  }
  return updated;
}
