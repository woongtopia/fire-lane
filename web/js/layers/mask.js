/* Fire-Lane · 지도 범위 밖 가리개
   mask.geojson은 전체 세계에서 지도 스코프를 뺀 영역이다.
   동명동과 안전센터 접근 회랑을 포함한 지도 내부에는 음영을 더하지 않는다. */
import { S } from "../state.js";
import { addBuildingPlaces } from "./building-places.js";

export function addMask(mask){
  S.map.addSource("mask",{type:"geojson",data:mask});
  S.map.addLayer({id:"mask-l",type:"fill",source:"mask",
    paint:{"fill-color":"#05070b","fill-opacity":.9}});
}

/* 동 경계 */
export function addBoundary(bnd){
  S.map.addSource("bnd",{type:"geojson",data:bnd});
  S.map.addLayer({id:"bnd-l",type:"line",source:"bnd",
    paint:{"line-color":"#5c6b82","line-width":1.4,"line-dasharray":[3,2],"line-opacity":.75}});
}

/* 건물 3D — MapLibre 자체 fill-extrusion */
export function addBuildings(bld){
  S.map.addSource("bld",{type:"geojson",data:bld});
  S.map.addLayer({id:"bld-3d",type:"fill-extrusion",source:"bld",
    paint:{
      "fill-extrusion-color":["interpolate",["linear"],["get","flo"],
        1,"#1d2430", 3,"#2b3545", 6,"#3b4759", 12,"#4d5a6f"],
      "fill-extrusion-height":["interpolate",["linear"],["zoom"],13.6,0,14.4,["get","h"]],
      "fill-extrusion-opacity":.88,
      "fill-extrusion-vertical-gradient":true}});
  addBuildingPlaces(bld);
}
