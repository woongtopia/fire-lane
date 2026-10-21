/* 사진 도로 강조는 기존 seg 형상을 읽고 자체 필터만 바꾼다. WebGL은 대체한다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";
import {addPhotoRoadHighlight,setPhotoRoadHighlight,NEARBY_CCTV_ROAD_LAYERS} from "../web/js/layers/photo-road.js";
import {APARTMENT_LAYERS,apartmentView} from "../web/js/layers/apartments.js";

const read = path => readFileSync(new URL(`../web/${path}`,import.meta.url),"utf8");
const CONFIG = vm.runInNewContext(read("config.js")+"\nCONFIG;");
const IDS = ["cctv-photo-road-halo","cctv-photo-road-line"];
const feature = (id,verdict) => ({type:"Feature",properties:{seg_uid:id,verdict,width_min_m:3},
  geometry:{type:"LineString",coordinates:[[126.92,35.15],[126.921,35.151]]}});

function setup(){
  const data={type:"FeatureCollection",features:[feature("road-a","blocked"),feature("road-b","clear")]};
  const sources=new Map([["seg",{type:"geojson",data}]]);
  const layers=["bg","base","ortho","seg-l","od-route-verdict","mk-3d","m-cctv-sign","od-dot","od-pin"]
    .map(id=>({id,layout:{visibility:"visible"},paint:{}}));
  layers.find(layer=>layer.id==="seg-l").filter=["!=",["get","verdict"],"clear"];
  const events=new Map(), changes=[];
  const map={
    getSource:id=>sources.get(id), getLayer:id=>layers.find(layer=>layer.id===id),
    getStyle:()=>({layers}),
    addSource(id,source){
      assert.ok(!sources.has(id));
      sources.set(id,{...source,setData(data){this.data=data;}});
    },
    addLayer(layer,before){
      assert.ok(!this.getLayer(layer.id),`레이어 ${layer.id}를 중복 등록하지 않는다`);
      const index=before ? layers.findIndex(item=>item.id===before) : layers.length;
      assert.ok(index>=0,`삽입 기준 ${before}가 존재한다`);
      layers.splice(index,0,layer);
    },
    moveLayer(id,before){
      const index=layers.findIndex(layer=>layer.id===id);
      assert.ok(index>=0);
      this.addLayer(layers.splice(index,1)[0],before);
    },
    setFilter(id,value){changes.push([id,"filter"]);this.getLayer(id).filter=value;},
    getLayoutProperty(id,key){return this.getLayer(id)?.layout?.[key];},
    setLayoutProperty(id,key,value){changes.push([id,key]);this.getLayer(id).layout[key]=value;},
    setPaintProperty(id,key,value){changes.push([id,key]);this.getLayer(id).paint[key]=value;},
    on(event,layer,handler){events.set(event,handler || layer);return this;}, off(){return this;},
    getCenter:()=>({lng:126.92,lat:35.15}), getZoom:()=>18, getPitch:()=>45, getBearing:()=>90,
    setTerrain(){}, easeTo(){},
  };
  const shownRoads=id=>{
    const layer=map.getLayer(id), filter=layer.filter;
    if(layer.layout.visibility==="none") return [];
    return data.features.filter(item=>item.properties[filter[1][1]]===filter[2]).map(item=>item.properties.seg_uid);
  };
  return {map,data,sources,layers,events,changes,shownRoads};
}

function assertOrder(ui){
  const index=id=>ui.layers.findIndex(layer=>layer.id===id);
  for(const pair of [IDS,NEARBY_CCTV_ROAD_LAYERS]){
    assert.ok(index("seg-l")<index(pair[0]));
    assert.ok(index("od-route-verdict")<index(pair[0]));
    assert.ok(index(pair[0])<index(pair[1]),"흰 외곽 위에 보라색 중심선을 그린다");
    for(const id of ["m-cctv-sign","od-dot","od-pin"])
      assert.ok(index(pair[1])<index(id),`${id}를 CCTV 도로 강조가 덮지 않는다`);
  }
}

test("사진 도로는 기존 지형 추종 seg 소스에 빈 필터로 등록하고 판정선 위·CCTV와 OD 표지 아래에 둔다",()=>{
  const ui=setup(), source=ui.sources.get("seg");
  assert.equal(addPhotoRoadHighlight(ui.map),true);
  assert.equal(ui.sources.size,2,"사진 도로는 seg를 재사용하고 근접 구간 전용 소스만 추가한다");
  assert.deepEqual(ui.sources.get("cctv-nearby-road").data,{type:"FeatureCollection",features:[]});
  assert.equal(ui.sources.get("seg"),source);
  assert.equal(source.data,ui.data);
  assertOrder(ui);
  for(const id of IDS){
    const layer=ui.map.getLayer(id);
    assert.equal(layer.type,"line","DOM이나 화면 SVG가 아닌 네이티브 선으로 지형을 따른다");
    assert.equal(layer.source,"seg");
    assert.deepEqual(ui.shownRoads(id),[]);
  }
  const halo=ui.map.getLayer(IDS[0]).paint, line=ui.map.getLayer(IDS[1]).paint;
  assert.equal(halo["line-color"],"#ffffff");
  assert.equal(line["line-color"],"#b45bff");
  assert.deepEqual(line["line-width"].slice(3),[16,8,20,12]);
  for(const index of [4,6]) assert.equal(halo["line-width"][index]-line["line-width"][index],4);
});

test("사진 선택·해제는 해당 후보 도로 필터만 바꾸며 판정 필터·원본 형상·표시 상태를 유지한다",()=>{
  const ui=setup();
  ui.map.getLayer("seg-l").layout.visibility="none";
  const data=structuredClone(ui.data), original=structuredClone(ui.map.getLayer("seg-l"));
  addPhotoRoadHighlight(ui.map);
  for(const roadId of ["road-a","road-b",null]){
    assert.equal(setPhotoRoadHighlight(ui.map,roadId),true);
    for(const id of IDS) assert.deepEqual(ui.shownRoads(id),roadId ? [roadId] : []);
  }
  assert.deepEqual(ui.data,data);
  assert.deepEqual(ui.map.getLayer("seg-l"),original,"데모가 원래 판정선을 숨겨도 사진 강조는 독립적이다");
  assert.ok(ui.changes.every(([id,key])=>IDS.includes(id) && key==="filter"));
});

test("지도·seg 소스·강조 레이어가 없으면 안전하게 건너뛰며 재등록은 기존 선택을 지우지 않는다",()=>{
  assert.equal(addPhotoRoadHighlight(null),false);
  assert.equal(addPhotoRoadHighlight({getSource:()=>undefined}),false);
  assert.equal(setPhotoRoadHighlight(null,"road-a"),false);
  assert.equal(setPhotoRoadHighlight({getLayer:()=>undefined},"road-a"),false);
  const ui=setup();
  addPhotoRoadHighlight(ui.map);
  setPhotoRoadHighlight(ui.map,"road-a");
  addPhotoRoadHighlight(ui.map);
  assert.equal(ui.layers.filter(layer=>IDS.includes(layer.id)).length,2);
  assert.deepEqual(ui.shownRoads(IDS[1]),["road-a"]);
});

test("항공 정합 검증 중 사진 변경은 강조를 다시 켜지 않고 종료 후 현재 선택·해제를 복원한다",()=>{
  const ui=setup();
  addPhotoRoadHighlight(ui.map);
  setPhotoRoadHighlight(ui.map,"road-a");
  const classes=new Set();
  const source=read("js/ui/ortho-validation.js").replace(/^import .+;\r?$/gm,"").replace(/^export /gm,"");
  const setOrtho=vm.runInNewContext(source+"\nsetOrthoValidation;",{
    CONFIG,S:{map:ui.map,orthoValidation:false},restyleSegments:()=>{},console,
    APARTMENT_LAYERS,syncTerrain:()=>{},
    document:{body:{classList:{add:value=>classes.add(value),remove:value=>classes.delete(value)}}},
  });
  setOrtho(true);
  setPhotoRoadHighlight(ui.map,"road-b");
  for(const id of IDS){
    assert.equal(ui.map.getLayer(id).layout.visibility,"none");
    assert.deepEqual(ui.shownRoads(id),[]);
  }
  setOrtho(false);
  for(const id of IDS) assert.deepEqual(ui.shownRoads(id),["road-b"]);
  setOrtho(true);
  setPhotoRoadHighlight(ui.map);
  setOrtho(false);
  for(const id of IDS){
    assert.equal(ui.map.getLayer(id).layout.visibility,"visible");
    assert.deepEqual(ui.shownRoads(id),[],"검증 중 사진창을 닫았으면 오래된 도로 강조를 복원하지 않는다");
  }
});

test("데모 비교 레이어가 나중에 추가돼도 사진 강조 순서와 선택은 유지한다",()=>{
  const ui=setup();
  addPhotoRoadHighlight(ui.map);
  setPhotoRoadHighlight(ui.map,"road-a");
  const source=read("js/demo/route-comparison.js").replace(/^import .+;\r?$/gm,"").replace(/^export /gm,"");
  const {initComparison,clearComparison}=vm.runInNewContext(source+"\n({initComparison,clearComparison});",{
    S:{map:ui.map},roadWidths:{subscribe:()=>()=>{}},createRouteOverlay:()=>null,NEARBY_CCTV_ROAD_LAYERS,
    demoVerdictColor:()=>"#444444",demoVerdictOpacity:()=>.92,PXM:()=>1,
    document:{getElementById:()=>null,querySelector:()=>null,body:{classList:{remove(){}}}},
  });
  initComparison();
  assertOrder(ui);
  for(const id of ["demo-overview-line","compare-verdicts-line"])
    for(const highlight of [IDS[0],NEARBY_CCTV_ROAD_LAYERS[0]])
      assert.ok(ui.layers.findIndex(layer=>layer.id===id)<ui.layers.findIndex(layer=>layer.id===highlight));
  clearComparison();
  for(const id of IDS) assert.deepEqual(ui.shownRoads(id),["road-a"],"경로 비교 정리는 사진 도로 선택을 지우지 않는다");
});

test("공통 지도는 기존 레이어와 OD 초기화 뒤·onMapReady 전에 사진 강조를 등록한다",async()=>{
  const ui=setup(), order=[], noop=()=>{};
  const empty={type:"FeatureCollection",features:[]};
  const context={
    S:{DATA:{}},CONFIG:{markers:[]},loadInitial:async()=>({poi:empty,buildings:empty,segments:ui.data}),
    createMap:()=>ui.map,addMask:noop,addHydrantPulse:noop,addBoundary:noop,addBuildings:noop,
    apartmentView,addApartmentCandidates:noop,
    addSegments:noop,addCoverage:noop,initRoute:noop,addMarkers:noop,bindMarkerPopups:noop,
    addSigns:noop,placeSigns:noop,syncCctv:noop,bindTooltip:noop,addPoles:noop,bindPolePopups:noop,
    addPoi:noop,initDefaultOD:()=>order.push("od"),buildVerdictLegend:noop,renderStats:noop,
    buildToggleRows:noop,bindToggles:noop,
    addPhotoRoadHighlight:map=>{order.push("photo-road");addPhotoRoadHighlight(map);},
  };
  const source=read("js/app.js").replace(/^import .+;\r?$/gm,"").replace(/^export /gm,"");
  const startMap=vm.runInNewContext(source+"\nstartMap;",context);
  await startMap({onMapReady:()=>{order.push("ready");assert.ok(ui.map.getLayer(IDS[1]));}});
  ui.events.get("load")();
  assert.deepEqual(order,["od","photo-road","ready"]);
});
