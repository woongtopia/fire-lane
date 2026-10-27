/* 실제 부트스트랩·토글을 실행하며 타일 완료 이벤트가 없는 지도를 대체한다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import vm from "node:vm";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
const read = path => readFileSync(new URL(`../web/${path}`,import.meta.url),"utf8");
const script = path => read(path).replace(/^import .+;\r?$/gm,"").replace(/^export /gm,"");
const CONFIG = vm.runInNewContext(read("config.js")+"\nCONFIG;");
const cameras = JSON.parse(read("data/cctv.geojson"));

for(const state of [
  {name:"일반 모드",dispatchMode:false,lightTheme:false,orthoValidation:false,hidden:[]},
  {name:"밝은 출동 모드·CCTV 숨김",dispatchMode:true,lightTheme:true,orthoValidation:false,hidden:["m-cctv"]},
  {name:"항공 정합 확인",dispatchMode:true,lightTheme:false,orthoValidation:true,hidden:[]},
]){
  test(`타일이 끝나지 않아도 스타일 준비 후 CCTV·도로·UI를 한 번 초기화한다 · ${state.name}`,async t=>{
    const dom = new JSDOM(read("index.html"));
    t.after(()=>dom.window.close());
    const document=dom.window.document, callbacks=new Map(), layers=new Map(), counts=new Map(), themes=[];
    const count=name=>counts.set(name,(counts.get(name)||0)+1);
    const initialLayers=["bg","base","base-tint","sat","ortho"];
    initialLayers.forEach(id=>layers.set(id,{id,layout:{visibility:"visible"}}));
    const map={
      loaded:()=>false,
      on(event,callback){
        if(!callbacks.has(event)) callbacks.set(event,[]);
        callbacks.get(event).push(callback);
        return this;
      },
      once(event,callback){
        const once=(...args)=>{this.off(event,once);callback(...args);};
        return this.on(event,once);
      },
      off(event,callback){callbacks.set(event,(callbacks.get(event)||[]).filter(item=>item!==callback));return this;},
      fire(event){for(const callback of [...(callbacks.get(event)||[])]) callback();},
      getLayer:id=>layers.get(id),
      addLayer(layer){assert.ok(!layers.has(layer.id),`${layer.id} 중복 등록`);layers.set(layer.id,layer);},
      setLayoutProperty(id,key,value){layers.get(id).layout[key]=value;},
      moveLayer(){},
    };
    const S={DATA:{},map,markerOff:new Set(state.hidden),...state};
    const empty={type:"FeatureCollection",features:[]};
    const data={...Object.fromEntries(CONFIG.markers.map(marker=>[marker.data,empty])),
      poi:empty,buildings:empty,segments:empty,cctv:cameras};
    const add=id=>()=>map.addLayer({id,layout:{visibility:"visible"}});
    const noop=()=>{};
    const context=vm.createContext({S,CONFIG,document,
      initVehicleSelect:()=>count("vehicle"),restyleSegments:noop,setOrthoValidation:noop,
      setTheme:noop,syncOrthoView:noop,apartmentImageryLayers:()=>[],
      loadInitial:async()=>data,createMap:()=>map,apartmentView:view=>view,
      addMask:add("mask-l"),addBoundary:add("bnd-l"),addBuildings:add("bld-3d"),
      addHydrantPulse:noop,addSegments:add("seg-l"),addApartmentCandidates:noop,addCoverage:noop,
      initRoute:add("route"),addMarkers:add("mk-3d"),bindMarkerPopups:()=>count("marker-popups"),
      addSigns:()=>{add("m-cctv-sign")();add("m-hyd-sign")();},
      placeSigns:()=>count("place-signs"),syncCctv:light=>themes.push(light),bindTooltip:()=>count("tooltip"),
      addPoles:noop,bindPolePopups:noop,addPoi:noop,
      initDefaultOD:()=>{count("od");const panel=document.createElement("div");panel.className="startup-od";document.body.append(panel);},
      buildVerdictLegend:()=>count("legend"),renderStats:()=>count("stats"),addPhotoRoadHighlight:add("photo-road"),
      initClock:()=>{count("clock");return {stop:noop};},
    });
    vm.runInContext(script("js/ui/toggles.js"),context);
    const startMap=vm.runInContext(script("js/app.js")+"\nstartMap;",context);
    await startMap({onMapReady:()=>count("ready")});
    assert.equal(S.DATA.cctv,cameras);
    assert.deepEqual([...layers.keys()],initialLayers,"스타일 준비 전에는 업무 레이어를 추가하지 않는다");
    const toggleRows=document.querySelectorAll("#mk-toggles .row").length;
    assert.ok(toggleRows>0);
    map.fire("style.load");
    assert.ok(map.getLayer("m-cctv-sign"),"배경 타일 load를 기다리지 않고 CCTV 레이어를 추가한다");
    assert.ok(map.getLayer("seg-l"));
    assert.ok(map.getLayer("photo-road"));
    assert.equal(map.loaded(),false,"타일이 아직 미완료인 조건을 유지한다");
    assert.equal(map.getLayer("m-cctv-sign").layout.visibility,
      state.orthoValidation || state.hidden.includes("m-cctv") ? "none" : "visible");
    assert.equal(map.getLayer("m-hyd-sign").layout.visibility,
      state.dispatchMode && !state.orthoValidation ? "visible" : "none");
    assert.deepEqual(themes,[state.lightTheme],"현재 테마로 CCTV를 초기화한다");
    map.fire("style.load");
    map.fire("load");
    for(const name of ["vehicle","marker-popups","tooltip","od","legend","stats","ready","place-signs","clock"])
      assert.equal(counts.get(name),1,`${name}을 중복 초기화하지 않는다`);
    assert.equal(document.querySelectorAll(".startup-od").length,1);
    assert.equal(document.querySelectorAll("#mk-toggles .row").length,toggleRows);
    map.fire("move");
    assert.equal(counts.get("place-signs"),2,"초기화 이후 지도 이동의 표지 위치 갱신을 유지한다");
  });
}
