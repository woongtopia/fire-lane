import test from "node:test";
import assert from "node:assert/strict";
import {createVehiclePositions,readVehicleLeave,readVehiclePosition,VEHICLE_DROP_MS,VEHICLE_POSITION_CHANNEL,
  VEHICLE_STALE_MS} from "../web/js/ui/vehicle-positions.js";
import vm from "node:vm";
import {readFileSync} from "node:fs";

// 지도 표시 모듈은 팀 설정(web/config.js)을 읽는다. 다른 화면 테스트와 같은 방법으로 실제 설정을 먼저 올린다.
globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js",import.meta.url),"utf8")+"\nCONFIG;");
const {attachVehiclePositions,vehicleKind,vehicleKindOf,vehicleTag,VEHICLE_DOT_BELOW_ZOOM} =
  await import("../web/js/layers/vehicle-positions.js");

const message=(extra={})=>({type:"position",sender_id:"tab-1",vehicle_id:"pump-js",vehicle_label:"펌프차 (중형)",incident_id:null,
  coordinate:[126.92,35.15],bearing:90,position_basis:"assumed_speed",arrived:false,sent_at:"2026-11-28T01:00:00.000Z",...extra});
const fleet=[{id:"pump-js",label:"펌프차 (중형)",profile:"pump_medium",at:"지산"},
  {id:"ladder-s",label:"직진형 사다리차 53m",profile:"ladder_33m_plus",at:"대인"},
  {id:"rescue",label:"구조차",profile:"rescue_5t",at:"본서 · 동구 전역"},{id:"light",label:"조연차",profile:null,at:"대인"}];

function channelStub(){
  const made=[];
  class Channel{
    constructor(name){this.name=name;this.listeners=new Set();this.closed=false;made.push(this);}
    addEventListener(type,fn){assert.equal(type,"message");this.listeners.add(fn);}
    removeEventListener(type,fn){this.listeners.delete(fn);}
    close(){this.closed=true;}
    emit(data){for(const fn of [...this.listeners])fn({data});}
  }
  return {Channel,made};
}

test("position 메시지는 형식이 맞을 때만 읽고 없는 값을 지어내지 않는다",()=>{
  assert.deepEqual(readVehiclePosition(message()),{senderId:"tab-1",vehicleId:"pump-js",label:"펌프차 (중형)",incidentId:null,
    c:[126.92,35.15],bearing:90,basis:"assumed_speed",arrived:false,sentAt:"2026-11-28T01:00:00.000Z"});
  assert.equal(readVehiclePosition(message({bearing:undefined})).bearing,null);
  assert.equal(readVehiclePosition(message({bearing:400})).bearing,null);
  for(const bad of [{type:"frame"},{sender_id:""},{vehicle_id:null},{coordinate:[126.92]},{coordinate:[200,35]},
    {coordinate:[126.92,NaN]},{coordinate:["126.92","35.15"]},{coordinate:null}])
    assert.equal(readVehiclePosition(message(bad)),null,JSON.stringify(bad));
  assert.equal(readVehiclePosition(null),null);
  assert.equal(readVehicleLeave({type:"leave",sender_id:"tab-1"}),"tab-1");
  assert.equal(readVehicleLeave(message()),null);
});

test("내비 탭별로 최근 위치를 기억하고 소식이 끊기면 표시를 바꾼 뒤 지운다",()=>{
  const {Channel,made}=channelStub();
  let now=1000,sweep=null,cleared=null;
  const store=createVehiclePositions({Channel,now:()=>now,setTimer:fn=>{sweep=fn;return 7;},clearTimer:id=>{cleared=id;}});
  assert.equal(store.available,true);
  assert.equal(made[0].name,VEHICLE_POSITION_CHANNEL);
  const seen=[];
  const stop=store.subscribe(rows=>seen.push(rows.map(row=>`${row.senderId}:${row.c[0]}:${row.stale}`)));

  made[0].emit(message());
  made[0].emit(message({sender_id:"tab-2",vehicle_id:"amb-js",coordinate:[126.93,35.16]}));
  made[0].emit(message({coordinate:[126.921,35.15]}));
  made[0].emit({type:"position",sender_id:"tab-3"});
  assert.deepEqual(seen.at(-1),["tab-1:126.921:false","tab-2:126.93:false"]);
  assert.equal(seen.length,3,"형식이 틀린 메시지는 알리지 않는다");

  now+=VEHICLE_STALE_MS;sweep();
  assert.deepEqual(seen.at(-1),["tab-1:126.921:true","tab-2:126.93:true"]);
  made[0].emit(message({coordinate:[126.922,35.15]}));
  assert.deepEqual(seen.at(-1),["tab-1:126.922:false","tab-2:126.93:true"]);

  made[0].emit({type:"leave",sender_id:"tab-2"});
  assert.deepEqual(seen.at(-1),["tab-1:126.922:false"]);
  now+=VEHICLE_DROP_MS;sweep();
  assert.deepEqual(seen.at(-1),[]);
  assert.deepEqual(store.list(),[]);

  stop();store.destroy();
  assert.equal(cleared,7);
  assert.equal(made[0].closed,true);
  assert.equal(made[0].listeners.size,0);
});

test("BroadcastChannel이 없으면 조용히 꺼진 상태로 둔다",()=>{
  const store=createVehiclePositions({Channel:null});
  assert.equal(store.available,false);
  assert.deepEqual(store.list(),[]);
  store.destroy();
  const broken=createVehiclePositions({Channel:class{constructor(){throw new Error("blocked");}}});
  assert.equal(broken.available,false);
});

test("태그와 차종 그림은 팀 차량 목록에서 정하고 목록에 없으면 보낸 이름만 쓴다",()=>{
  const position=readVehiclePosition(message());
  assert.equal(vehicleTag(position,fleet),"펌프차 · 지산");
  assert.equal(vehicleTag({...position,vehicleId:"ladder-s"},fleet),"직진형 사다리차 · 대인");
  assert.equal(vehicleTag({...position,vehicleId:"rescue"},fleet),"구조차 · 본서");
  assert.equal(vehicleTag({...position,vehicleId:"vehicle-midsize-pumper-team-v1",label:"중형 펌프차"},fleet),"중형 펌프차");
  assert.equal(vehicleTag({...position,vehicleId:"unknown",label:null},fleet),"차량");
  assert.equal(vehicleKindOf({...position,vehicleId:"ladder-s"},fleet),"ladder");
  assert.equal(vehicleKindOf({...position,vehicleId:"light"},fleet),"light");
  assert.equal(vehicleKindOf({...position,vehicleId:"unknown"},fleet),"pump");
  assert.equal(vehicleKind("ladder_under_33m"),"ladder-bent");
  assert.equal(vehicleKind("ambulance_current_example"),"ambulance");
  assert.equal(vehicleKind("something_else"),"pump");
  // 실제 팀 차량 목록에서도 같은 차종 두 대가 소속으로 구분된다.
  assert.equal(vehicleTag({...position,vehicleId:"pump-js"}),"펌프차 · 지산");
  assert.equal(vehicleTag({...position,vehicleId:"pump-di"}),"펌프차 · 대인");
  assert.equal(vehicleKindOf({...position,vehicleId:"ladder-a"}),"ladder-bent");
});

test("지도에 차량마다 마커를 하나 두고 사라진 차량의 마커를 뗀다",()=>{
  const handlers=new Map(),classes=new Set(),style=new Map();
  let zoom=17;
  const container={classList:{toggle:(name,on)=>on ? classes.add(name) : classes.delete(name),remove:name=>classes.delete(name)},
    style:{setProperty:(name,value)=>style.set(name,value),removeProperty:name=>style.delete(name)}};
  const map={on:(type,fn)=>handlers.set(type,fn),off:(type,fn)=>{if(handlers.get(type)===fn)handlers.delete(type);},
    getZoom:()=>zoom,getBearing:()=>30,getContainer:()=>container};
  const element=()=>{
    const parts=new Map(),own=new Set(),props=new Map();
    return {dataset:{},title:"",className:"",innerHTML:"",props,
      classList:{toggle:(name,on)=>on ? own.add(name) : own.delete(name),has:name=>own.has(name)},
      style:{setProperty:(name,value)=>props.set(name,value)},
      querySelector(selector){if(!parts.has(selector))parts.set(selector,{innerHTML:"",textContent:""});return parts.get(selector);}};
  };
  const markers=[];
  class Marker{
    constructor({element:given}){this.element=given;this.removed=false;markers.push(this);}
    setLngLat(c){this.c=c;return this;}
    addTo(){return this;}
    getElement(){return this.element;}
    remove(){this.removed=true;}
  }
  const original=globalThis.document;
  globalThis.document={createElement:()=>element()};
  try{
    let listener=null,rows=[];
    const store={available:true,list:()=>rows,subscribe(fn){listener=fn;return ()=>{listener=null;};}};
    const detach=attachVehiclePositions(map,store,{Marker});
    assert.equal(style.get("--vp-map-bearing"),"30deg");
    assert.equal(classes.has("vehicle-positions-far"),false);

    rows=[{...readVehiclePosition(message()),stale:false},
      {...readVehiclePosition(message({sender_id:"tab-2",bearing:undefined,arrived:true})),stale:true}];
    listener(rows);
    assert.equal(markers.length,2);
    assert.deepEqual(markers[0].c,[126.92,35.15]);
    assert.equal(markers[0].element.props.get("--vp-bearing"),"90deg");
    assert.equal(markers[0].element.classList.has("is-stale"),false);
    assert.match(markers[0].element.title,/가정 속도로 어림/);
    assert.equal(markers[1].element.classList.has("is-stale"),true);
    assert.equal(markers[1].element.classList.has("no-bearing"),true);
    assert.match(markers[1].element.querySelector(".vp-tag").textContent,/연결 끊김$/);

    listener([{...rows[0],c:[126.93,35.15]}]);
    assert.equal(markers.length,2,"같은 차량은 마커를 다시 만들지 않는다");
    assert.deepEqual(markers[0].c,[126.93,35.15]);
    assert.equal(markers[1].removed,true);

    zoom=VEHICLE_DOT_BELOW_ZOOM-0.1;handlers.get("zoom")();
    assert.equal(classes.has("vehicle-positions-far"),true);

    detach();
    assert.equal(markers[0].removed,true);
    assert.equal(listener,null);
    assert.equal(handlers.size,0);
    assert.equal(classes.has("vehicle-positions-far"),false);
    assert.equal(style.has("--vp-map-bearing"),false);
  }finally{globalThis.document=original;}
});

test("내비 탭 연결을 쓸 수 없으면 지도에 아무것도 붙이지 않는다",()=>{
  const detach=attachVehiclePositions({},{available:false});
  assert.equal(typeof detach,"function");
  detach();
});
