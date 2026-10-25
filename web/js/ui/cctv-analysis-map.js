/* CCTV 첨부 사진의 대상 도로를 원래 GIS에 표시하고 지도 클릭으로 연결한다.
   기존 도로 판정·사진 강조·경로·출발/도착을 변경하지 않는다. */
import {segWidth} from "../layers/segments.js";

export const CCTV_ANALYSIS_ROAD_LAYERS = [
  "cctv-analysis-road-candidates", "cctv-analysis-road-halo", "cctv-analysis-road-line",
];
const emptyFilter = () => ["==",["get","seg_uid"],""];

export function createCctvAnalysisMap({map,getFeatures,isOdPicking=()=>false,
  onRoadPick=()=>false,onPickCancel=()=>{},keyTarget=globalThis.document}={}){
  let picking=false,destroyed=false,previousCursor="";
  // photo-road.js와 같은 선택적 호출. 부팅 검사의 가짜 map처럼 getStyle이 없으면 맨 위에 올린다.
  const before=map.getStyle?.()?.layers?.find(layer=>["m-cctv-sign","od-dot","od-pin"].includes(layer.id))?.id;
  const gap=segWidth();
  // A gap leaves the original red/yellow/green road centre visible.
  for(const [index,id] of CCTV_ANALYSIS_ROAD_LAYERS.entries()){
    if(map.getLayer(id)) continue;
    map.addLayer({id,type:"line",source:"seg",filter:emptyFilter(),
      layout:{"line-cap":"round","line-join":"round"},paint:{
        "line-color":index===1?"#102632":"#67d7ff",
        "line-gap-width":gap,"line-width":index===1?5:2,
        "line-opacity":index===0?.55:1,
        ...(index===0?{"line-dasharray":[2,2]}:{}),
      }},before);
  }
  function setPicking(active){
    if(destroyed) return;
    const next=Boolean(active);
    if(next && isOdPicking()){onPickCancel();return;}
    if(next===picking) return;
    const canvas=map.getCanvas();
    if(next){previousCursor=canvas.style.cursor;picking=true;canvas.style.cursor="crosshair";}
    else {picking=false;canvas.style.cursor=previousCursor;}
  }
  function cancelPick(){setPicking(false);onPickCancel();}
  // OD handles map clicks before this panel; observe the gesture before OD
  // consumes its picking flag so the same click cannot connect another road.
  function onGesture(){if(picking && isOdPicking()) cancelPick();}
  function onClick(event){
    if(!picking || destroyed) return;
    if(isOdPicking()){cancelPick();return;}
    if(!map.getLayer("seg-l")) return;
    // Six pixels widen only the mouse hit target; they do not alter road geometry.
    const point=event.point,box=[[point.x-6,point.y-6],[point.x+6,point.y+6]];
    const validIds=new Set(getFeatures().map(feature=>feature.properties?.seg_uid));
    const hit=map.queryRenderedFeatures(box,{layers:["seg-l"]}).find(feature=>
      typeof feature.properties?.seg_uid==="string" && validIds.has(feature.properties.seg_uid));
    if(hit && onRoadPick(hit.properties.seg_uid)!==false) setPicking(false);
  }
  function onKey(event){
    if(picking && event.key==="Escape"){event.preventDefault();cancelPick();}
  }
  map.on("click",onClick);
  map.on("mousedown",onGesture);map.on("touchstart",onGesture);
  keyTarget?.addEventListener("keydown",onKey);
  return {
    setPicking,isPicking:()=>picking,
    selectionChanged({roadId=null,candidateRoadIds=[]}={}){
      if(destroyed) return;
      const ids=new Set(getFeatures().map(feature=>feature.properties?.seg_uid));
      const candidates=[...new Set(candidateRoadIds)].filter(id=>ids.has(id) && id!==roadId);
      map.setFilter(CCTV_ANALYSIS_ROAD_LAYERS[0],candidates.length?
        ["in",["get","seg_uid"],["literal",candidates]]:emptyFilter());
      const selected=ids.has(roadId)?["==",["get","seg_uid"],roadId]:emptyFilter();
      for(const id of CCTV_ANALYSIS_ROAD_LAYERS.slice(1)) map.setFilter(id,selected);
    },
    destroy(){
      if(destroyed) return;
      setPicking(false);destroyed=true;
      map.off("click",onClick);map.off("mousedown",onGesture);map.off("touchstart",onGesture);
      keyTarget?.removeEventListener("keydown",onKey);
    },
  };
}
