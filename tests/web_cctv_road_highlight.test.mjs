import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";
import {addPhotoRoadHighlight,setPhotoRoadHighlight,setNearbyCctvRoadHighlight,
  PHOTO_ROAD_COLOR,NEARBY_CCTV_ROAD_LAYERS} from "../web/js/layers/photo-road.js";

const SOURCE = "cctv-nearby-road";
const PHOTO_LAYERS = ["cctv-photo-road-halo","cctv-photo-road-line"];
const collection = (roadId="road-a",offset=0) => ({type:"FeatureCollection",features:[{
  type:"Feature",properties:{seg_uid:roadId,verdict:"blocked"},
  geometry:{type:"LineString",coordinates:[[126.92+offset,35.15],[126.921+offset,35.151]]},
}]});

function setup(){
  const roadData=collection(), sources=new Map([["seg",{type:"geojson",data:roadData}]]);
  const layers=["bg","base","ortho","seg-l","od-route-verdict","m-cctv-sign","od-dot","od-pin"]
    .map(id=>({id,layout:{visibility:"visible"},paint:{}}));
  layers.find(layer=>layer.id==="seg-l").filter=["!=",["get","verdict"],"clear"];
  const changes=[], registrations=[];
  const map={
    getSource:id=>sources.get(id),getLayer:id=>layers.find(layer=>layer.id===id),getStyle:()=>({layers}),
    addSource(id,source){
      assert.ok(!sources.has(id),`${id} 소스를 중복 등록하지 않는다`);
      registrations.push(["source",id]);
      sources.set(id,{...source,setData(data){changes.push([id,"data"]);this.data=data;}});
    },
    addLayer(layer,before){
      assert.ok(!this.getLayer(layer.id),`${layer.id} 레이어를 중복 등록하지 않는다`);
      assert.ok(sources.has(layer.source));
      const index=before ? layers.findIndex(item=>item.id===before) : layers.length;
      assert.ok(index>=0);
      registrations.push(["layer",layer.id]);layers.splice(index,0,layer);
    },
    setFilter(id,filter){changes.push([id,"filter"]);this.getLayer(id).filter=filter;},
    getLayoutProperty(id,key){return this.getLayer(id)?.layout?.[key];},
    setLayoutProperty(id,key,value){changes.push([id,key]);this.getLayer(id).layout[key]=value;},
    getCenter:()=>({lng:126.92,lat:35.15}),getZoom:()=>18,getPitch:()=>45,getBearing:()=>90,easeTo(){},
  };
  return {map,roadData,sources,layers,changes,registrations};
}

test("공통 지도 초기화는 CCTV 근처 도로용 빈 소스와 사진 도로와 같은 강조선을 표지 아래에 둔다",()=>{
  const ui=setup(), originalSource=ui.sources.get("seg"), originalData=structuredClone(ui.roadData);
  assert.equal(addPhotoRoadHighlight(ui.map),true);
  assert.deepEqual(ui.sources.get(SOURCE).data,{type:"FeatureCollection",features:[]});
  assert.equal(ui.sources.get(SOURCE).type,"geojson");
  assert.equal(ui.sources.get("seg"),originalSource);
  assert.deepEqual(ui.roadData,originalData);
  assert.equal(ui.sources.size,2);
  const index=id=>ui.layers.findIndex(layer=>layer.id===id);
  for(const [position,id] of NEARBY_CCTV_ROAD_LAYERS.entries()){
    const nearby=ui.map.getLayer(id),photo=ui.map.getLayer(PHOTO_LAYERS[position]);
    assert.equal(nearby.type,"line");assert.equal(nearby.source,SOURCE);
    assert.deepEqual(nearby.paint,photo.paint);
    assert.deepEqual(nearby.layout,photo.layout);
    assert.equal(nearby.filter,undefined,"잘린 도로 형상을 별도 seg 필터 없이 표시한다");
    assert.ok(index("od-route-verdict")<index(id));
    for(const marker of ["m-cctv-sign","od-dot","od-pin"])
      assert.ok(index(id)<index(marker),`${marker}가 강조선 위에 남는다`);
  }
  assert.ok(index(NEARBY_CCTV_ROAD_LAYERS[0])<index(NEARBY_CCTV_ROAD_LAYERS[1]));
  assert.equal(ui.map.getLayer(NEARBY_CCTV_ROAD_LAYERS[0]).paint["line-color"],"#ffffff");
  assert.equal(ui.map.getLayer(NEARBY_CCTV_ROAD_LAYERS[1]).paint["line-color"],PHOTO_ROAD_COLOR);
});

test("재초기화는 소스·레이어를 중복 생성하거나 현재 사진·근처 도로 선택을 지우지 않는다",()=>{
  const ui=setup(), nearby=collection("road-b",.001);
  addPhotoRoadHighlight(ui.map);
  setPhotoRoadHighlight(ui.map,"road-a");
  setNearbyCctvRoadHighlight(ui.map,nearby);
  const source=ui.sources.get(SOURCE),registrations=structuredClone(ui.registrations);
  addPhotoRoadHighlight(ui.map);
  assert.equal(ui.sources.get(SOURCE),source);
  assert.equal(source.data,nearby);
  assert.deepEqual(ui.registrations,registrations);
  for(const id of PHOTO_LAYERS) assert.deepEqual(ui.map.getLayer(id).filter,["==",["get","seg_uid"],"road-a"]);
});

test("CCTV 근처 도로 선택·변경·해제는 데이터만 갱신하며 원본 seg와 사진 강조를 보존한다",()=>{
  const ui=setup();
  addPhotoRoadHighlight(ui.map);
  setPhotoRoadHighlight(ui.map,"road-a");
  const originalData=structuredClone(ui.roadData),originalLayers=structuredClone(ui.layers);
  ui.changes.length=0;
  for(const value of [collection(),collection("road-b",.001),null,undefined]){
    const before=value && structuredClone(value);
    assert.equal(setNearbyCctvRoadHighlight(ui.map,value),true);
    if(value){
      assert.equal(ui.sources.get(SOURCE).data,value);
      assert.deepEqual(value,before,"호출자가 제공한 잘린 형상과 속성을 변경하지 않는다");
    } else assert.deepEqual(ui.sources.get(SOURCE).data,{type:"FeatureCollection",features:[]});
  }
  assert.deepEqual(ui.roadData,originalData);
  assert.deepEqual(ui.layers,originalLayers,"판정 필터·사진 필터·표시 상태를 모두 보존한다");
  assert.deepEqual(ui.changes,Array.from({length:4},()=>[SOURCE,"data"]));
});

test("항공 정합 검증 중 선택·해제는 숨김을 유지하며 종료 후 마지막 형상만 남는다",()=>{
  const ui=setup();
  addPhotoRoadHighlight(ui.map);
  const source=readFileSync(new URL("../web/js/ui/ortho-validation.js",import.meta.url),"utf8")
    .replace(/^import .+;\r?$/gm,"").replace(/^export /gm,"");
  const setOrtho=vm.runInNewContext(source+"\nsetOrthoValidation;",{
    S:{map:ui.map,orthoValidation:false},APARTMENT_LAYERS:[],restyleSegments(){},syncTerrain(){},
    document:{body:{classList:{add(){},remove(){}}}},
  });
  for(const value of [collection("road-b",.001),null]){
    setOrtho(true);
    const registrations=structuredClone(ui.registrations);
    ui.changes.length=0;
    setNearbyCctvRoadHighlight(ui.map,value);
    assert.deepEqual(ui.registrations,registrations,"검증 중 새 레이어를 만들지 않는다");
    assert.deepEqual(ui.changes,[[SOURCE,"data"]]);
    for(const id of NEARBY_CCTV_ROAD_LAYERS) assert.equal(ui.map.getLayer(id).layout.visibility,"none");
    setOrtho(false);
    for(const id of NEARBY_CCTV_ROAD_LAYERS) assert.equal(ui.map.getLayer(id).layout.visibility,"visible");
    assert.deepEqual(ui.sources.get(SOURCE).data,value ?? {type:"FeatureCollection",features:[]});
  }
});

test("지도·조회 함수·근처 도로 소스가 없으면 안전하게 건너뛰고 선택 시 초기화하지 않는다",()=>{
  for(const map of [null,{}, {getSource:()=>undefined},{getSource:()=>({})}])
    assert.equal(setNearbyCctvRoadHighlight(map,collection()),false);
  assert.equal(addPhotoRoadHighlight({}),false);
  const ui=setup();
  assert.equal(setNearbyCctvRoadHighlight(ui.map,collection()),false);
  assert.deepEqual(ui.registrations,[]);
});
