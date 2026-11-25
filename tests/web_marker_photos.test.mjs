/* 공통 마커 클릭 확장과 실제 데모 사진 목록의 지점 연결을 확인한다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import test from "node:test";
import vm from "node:vm";

const read = path => readFileSync(new URL(`../web/${path}`,import.meta.url),"utf8");
const {JSDOM} = createRequire(import.meta.url)("jsdom");
globalThis.CONFIG = vm.runInNewContext(read("config.js")+"\nCONFIG;");
const {S} = await import("../web/js/state.js");
const {bindMarkerPopups} = await import("../web/js/layers/markers.js");
const {CONFIG:signConfig} = await import("../web/js/config-access.js");
const {addSigns,placeSigns,setCctvSignHighlight} = await import("../web/js/layers/signs.js");
const {CCTV_SELECTED_COLOR,makeCctvImage,makeCctvSelectedImage,getCctvIconUrl} = await import("../web/js/icons/cctv.js");
const manifest = JSON.parse(read("demo-photo-sites.json"));

test("실제 사진 목록은 고유한 CCTV 설치 지점과 파일명에 연결된다",() => {
  const ids = new Set([...JSON.parse(read("data/cctv.geojson")).features,...JSON.parse(read("real-cctv-sites.geojson")).features].map(f => f.properties.cctv_site_id));
  const names = new Set();
  assert.equal(manifest.groups.length,6);
  assert.deepEqual(manifest.groups.map(group => group.photos.length),[2,4,3,3,2,4]);
  for(const group of manifest.groups){
    assert.ok(ids.has(group.siteId),group.label);
    assert.equal(new Set(group.photos.map(photo => photo.label)).size,group.photos.length,
      "같은 지점의 같은 제목은 대표 사진 한 장만 제공한다");
    for(const photo of group.photos){
      assert.ok(!names.has(photo.filename),"중복 파일명을 조용히 선택하지 않는다");
      names.add(photo.filename);
      assert.match(photo.filename,/^[^/\\]+\.JPG$/);
      if(photo.url.includes("/photo-frame-")){
        assert.equal(photo.capturedAt,null);
        assert.equal(photo.demoRecordedOn,"2026-11-19");
      }else{
        assert.match(photo.capturedAt,/^\d{4}-\d{2}-\d{2}$/);
        assert.equal(photo.demoRecordedOn,undefined);
      }
    }
  }
  assert.equal(names.size,18);
});

test("사진 확장은 CCTV 표지판·3D 마커 모두 받고 기본/미등록 팝업을 보존한다",() => {
  const events = new Map(), popups = [];
  S.map = {on:(type,layer,fn) => events.set(`${type}:${layer}`,fn)};
  globalThis.maplibregl = {Popup:class {
    setLngLat(){return this;}
    setHTML(html){this.html=html;return this;}
    addTo(){popups.push(this.html);return this;}
  }};
  const seen=[];
  bindMarkerPopups({onMarkerClick:ctx => {
    seen.push(ctx);
    return ctx.spec?.id === "m-cctv" && ctx.properties.cctv_site_id === manifest.groups[0].siteId;
  }});
  const fire = (layer,properties) => events.get(`click:${layer}`)({features:[{properties}],lngLat:{lng:126.92,lat:35.15}});
  fire("m-cctv-sign",{cctv_site_id:manifest.groups[0].siteId});
  fire("mk-3d",{kind:"m-cctv",cctv_site_id:manifest.groups[0].siteId});
  assert.equal(seen.length,2);
  assert.equal(popups.length,0,"사진 모달과 기본 팝업을 겹치지 않는다");
  fire("m-cctv-sign",{카메라대수:3});
  fire("m-hyd-sign",{시설번호:"H-1"});
  assert.equal(popups.length,2);
  bindMarkerPopups();
  fire("m-cctv-sign",{cctv_site_id:manifest.groups[0].siteId,카메라대수:3});
  assert.equal(popups.length,3,"확장이 없는 원본 GIS는 기존 팝업 사용");
});

test("CCTV 정보는 도로폭처럼 제목과 항목·값을 구분하고 실제 시설 속성을 보존한다",() => {
  const popup=CONFIG.markers.find(m => m.id==="m-cctv").popup;
  const cctv=JSON.parse(read("data/cctv.geojson"));
  const before=structuredClone(cctv);
  for(const {properties:p} of cctv.features){
    const fragment=JSDOM.fragment(popup(p));
    assert.equal(fragment.querySelector(".pop-title")?.textContent,"CCTV");
    const details=fragment.querySelector("dl"), rows={};
    assert.ok(details,"시설 속성을 줄바꿈 문자열 대신 정보행으로 읽는다");
    for(const label of details.querySelectorAll("dt")) rows[label.textContent]=label.nextElementSibling.textContent;
    assert.deepEqual(rows,{
      "카메라":`${p.카메라대수}대`,"화소":p.카메라화소,"촬영 방향":p.촬영방면,
      "설치 기간":p.최초설치===p.최근설치 ? String(p.최초설치) : `${p.최초설치} ~ ${p.최근설치}`,
      "설치 이력":`${p.설치회차}회`,"주소":p.소재지도로명주소 || "주소 미제공",
    });
    assert.ok(!fragment.textContent.includes(p.cctv_site_id));
  }
  assert.deepEqual(cctv,before);
});

test("CCTV 정보의 결측·0을 구분하고 외부 속성은 HTML로 실행하지 않는다",() => {
  const popup=CONFIG.markers.find(m => m.id==="m-cctv").popup;
  const empty=JSDOM.fragment(popup({}));
  assert.ok(!empty.textContent.includes("undefined"));
  assert.ok(!empty.textContent.includes("null"));
  assert.ok(empty.textContent.includes("주소 미제공"));
  const payload='<img src=x onerror="alert(1)">&\'"';
  const props=Object.fromEntries(["카메라대수","카메라화소","촬영방면","최초설치","최근설치","설치회차","소재지도로명주소"]
    .map(key => [key,payload]));
  const escaped=JSDOM.fragment(popup(props));
  assert.equal(escaped.querySelector("img,script,svg,[onerror]"),null);
  assert.ok(escaped.textContent.includes(payload),"속성 문자는 삭제하지 않고 일반 텍스트로 표시한다");
  const zero=JSDOM.fragment(popup({카메라대수:0,설치회차:0}));
  assert.ok(zero.textContent.includes("0대"));
  assert.ok(zero.textContent.includes("0회"));
});

test("라이트·다크의 CCTV와 다른 시설 팝업은 도로폭 정보창과 같은 본문 글자색을 쓴다",() => {
  const popup=CONFIG.markers.find(m => m.id==="m-cctv").popup;
  for(const mode of ["light",""]){
    const dom=new JSDOM(`<html data-theme="${mode}"><style>${read("style.css")}</style><body>
      <div class="maplibregl-popup-content"><div class="pop">${popup({카메라대수:3})}</div></div>
      <div class="maplibregl-popup-content"><div class="pop" id="other-facility"><b>소화전</b></div></div>
      <div id="tip"><dl><dt>도로 폭</dt><dd>3.50 m</dd></dl></div></body></html>`);
    try {
      const {document,getComputedStyle}=dom.window;
      // jsdom은 CSS 변수 표기를 남기므로 계산된 변수값으로 해석해 비교한다.
      const color=selector => {
        const style=getComputedStyle(document.querySelector(selector));
        return style.color.replace(/var\((--[\w-]+)\)/g,(_,name)=>style.getPropertyValue(name).trim());
      };
      assert.equal(color(".maplibregl-popup-content"),color("#tip"));
      assert.equal(color(".pop-details dd"),color("#tip dd"));
      assert.equal(color("#other-facility"),color("#tip"));
    } finally { dom.window.close(); }
  }
});

test("목록 CCTV 아이콘은 기본·선택 모두 지도와 같은 그림·색상을 쓰고 각각 재사용한다",() => {
  const previous=globalThis.document,canvases=[];
  globalThis.document={createElement(tag){
    assert.equal(tag,"canvas");
    const canvas={width:0,height:0,commands:[],exports:0};
    const context=new Proxy({}, {
      get:(_target,key)=>(...args)=>canvas.commands.push([key,...args]),
      set(_target,key,value){canvas.commands.push([key,value]);return true;},
    });
    canvas.getContext=type=>{assert.equal(type,"2d");return context;};
    canvas.toDataURL=type=>{
      assert.equal(type,"image/png"); canvas.exports++;
      return `data:image/png;base64,${Buffer.from(JSON.stringify(canvas.commands)).toString("base64")}`;
    };
    canvases.push(canvas);
    return canvas;
  }};
  try {
    const urls=[];
    for(const selected of [false,true]){
      const mapImage=selected ? makeCctvSelectedImage() : makeCctvImage();
      const url=getCctvIconUrl({selected}),listImage=canvases.at(-1);
      urls.push(url);
      assert.match(url,/^data:image\/png;base64,/);
      assert.deepEqual([listImage.width,listImage.height],[mapImage.width,mapImage.height]);
      assert.deepEqual(listImage.commands,mapImage.commands,
        "목록용 도형이나 색상을 별도로 만들지 않고 지도 painter를 그대로 쓴다");
      assert.equal(listImage.commands.find(([key])=>key==="fillStyle")[1],
        selected ? CCTV_SELECTED_COLOR : signConfig.cctvCov.colorDark);
      assert.equal(getCctvIconUrl({selected}),url);
      assert.equal(canvases.length,selected ? 4 : 2,"반복 목록 갱신은 추가 Canvas를 만들지 않는다");
      assert.equal(listImage.exports,1,"동일 PNG를 반복 인코딩하지 않는다");
    }
    assert.notEqual(urls[0],urls[1],"선택·해제는 서로 다른 색상의 아이콘을 반환한다");
    assert.equal(getCctvIconUrl(),urls[0],"옵션 없는 기존 호출은 기본 아이콘을 유지한다");
    assert.equal(canvases.length,4,"기본·선택 왕복에서도 두 캐시를 유지한다");
    const withoutColors=canvas=>canvas.commands.filter(([key])=>key!=="fillStyle");
    assert.deepEqual(withoutColors(canvases[1]),withoutColors(canvases[3]),
      "선택 색이 바뀌어도 CCTV 형상과 위치는 동일하다");
  } finally {
    if(previous===undefined) delete globalThis.document;
    else globalThis.document=previous;
  }
});

test("CCTV 지도 표지는 원판 중심·선택·숨김을 유지하고 경고 지점만 0.5초씩 회색과 빨강 사이를 보간한다",t => {
  const previous={map:S.map,data:S.DATA,document:globalThis.document};
  const canvases=[],bakes=[];
  globalThis.document={createElement(tag){
    assert.equal(tag,"canvas");
    const canvas={width:0,height:0,draws:[],fills:[],strokes:[]};
    const context=new Proxy({
      createRadialGradient(){return {addColorStop(){}};},
      drawImage(image,x,y){canvas.draws.push({image,x,y});},
      getImageData(x,y,width,height){
        bakes.push({canvas,x,y,width,height});
        return {width,height,data:new Uint8ClampedArray(width*height*4)};
      },
    },{get:(target,key)=>key in target ? target[key] : ()=>{},
       set(target,key,value){
         if(key==="fillStyle")canvas.fills.push(value);
         if(key==="strokeStyle")canvas.strokes.push(value);
         target[key]=value;return true;
       }});
    canvas.getContext=()=>context;
    canvases.push(canvas);
    return canvas;
  }};
  const data={type:"FeatureCollection",features:["camera-a","camera-b"].map((siteId,i)=>({
    type:"Feature",geometry:{type:"Point",coordinates:[126.92+i*.001,35.15]},
    properties:{cctv_site_id:siteId},
  }))};
  const originalData=structuredClone(data),layers=new Map(),images=new Map(),sources=new Map();
  let now=2000,repaints=0;
  t.mock.method(performance,"now",()=>now);
  let scene={zoom:14,pitch:0,metersPerPixel:5,terrain:false,point:{x:200,y:100}};
  const map={
    hasImage:id=>images.has(id),addImage:(id,image,options)=>images.set(id,{...image,...options}),
    getSource:id=>sources.get(id),addSource:(id,source)=>sources.set(id,source),
    getLayer:id=>layers.get(id),addLayer:layer=>layers.set(layer.id,structuredClone(layer)),
    moveLayer(){},triggerRepaint(){repaints++;},
    setLayoutProperty(id,key,value){layers.get(id).layout[key]=value;},
    setPaintProperty(id,key,value){layers.get(id).paint[key]=value;},
    getCanvas:()=>({clientWidth:800,clientHeight:600}),
    unproject:()=>({distanceTo:()=>scene.metersPerPixel*100}),
    getPitch:()=>scene.pitch,
    // Synthetic projected points include a terrain shift; real terrain rendering is browser QA.
    project:()=>({x:scene.point.x,y:scene.point.y-(scene.terrain ? 37 : 0)}),
  };
  const value=(expression,feature)=>{
    if(!Array.isArray(expression)) return expression;
    if(expression[0]==="get") return feature.properties[expression[1]];
    if(expression[0]==="literal") return expression[1];
    if(expression[0]==="coalesce")return expression.slice(1).map(item=>value(item,feature)).find(item=>item!=null);
    if(expression[0]==="match"){
      const input=value(expression[1],feature);
      for(let i=2;i<expression.length-1;i+=2)
        if(Array.isArray(expression[i]) ? expression[i].includes(input) : input===expression[i])
          return value(expression[i+1],feature);
      return value(expression.at(-1),feature);
    }
    if(expression[0]==="interpolate"){
      const stops=expression.slice(3);
      for(let i=2;i<stops.length;i+=2){
        if(scene.zoom<=stops[i]){
          const fraction=Math.max(0,(scene.zoom-stops[i-2])/(stops[i]-stops[i-2]));
          return stops[i-1]+(stops[i+1]-stops[i-1])*fraction;
        }
      }
      return stops.at(-1);
    }
    return expression;
  };
  try {
    S.map=map; S.DATA={cctv:data}; addSigns();
    const layer=layers.get("m-cctv-sign"),initial=structuredClone(layer);
    assert.deepEqual([...layers.keys()],["m-cctv-sign"],"새 클릭 레이어를 만들지 않는다");
    assert.deepEqual([...sources.keys()],["pt-cctv"]);
    assert.equal(sources.get("pt-cctv").data,data,"원본 지점 좌표와 속성을 그대로 사용한다");
    const base=images.get("sign-cctv"),selected=images.get("sign-cctv-selected");
    assert.deepEqual([base.width,base.height,base.pixelRatio],[192,192,2]);
    assert.deepEqual([selected.width,selected.height,selected.pixelRatio],[192,192,2],
      "선택 표지는 글로우 여백 없이 원본과 같은 크기다");
    assert.equal(images.has("sign-cctv-glow"),false);
    assert.ok(canvases.every(canvas=>canvas.width===base.width && canvas.draws.length===0),
      "선택 표지도 원본처럼 직접 그린다 — 확대·합성 없음");
    // addSigns 는 원본을 먼저, 선택 표지를 다음에 굽는다. 첫 fillStyle 이 원판색이다.
    const [baseCanvas,selectedCanvas]=bakes.map(bake=>bake.canvas);
    assert.equal(baseCanvas.fills[0],signConfig.cctvCov.colorDark,"기본 원판은 노란 CCTV 색");
    assert.equal(selectedCanvas.fills[0],CCTV_SELECTED_COLOR,"선택 원판은 사진 도로와 같은 보라");
    assert.notEqual(signConfig.cctvCov.colorDark,CCTV_SELECTED_COLOR);
    const center=feature=>{
      const image=images.get(value(layer.layout["icon-image"],feature));
      const size=value(layer.layout["icon-size"],feature),offset=value(layer.layout["icon-offset"],feature);
      const point=map.project(feature.geometry.coordinates),translate=layer.paint["icon-translate"];
      const padding=(image.width-base.width)/2,ratio=image.pixelRatio;
      // MapLibre bottom anchor + native icon offset, then the original disc center inside the sprite.
      return [point.x+offset[0]*size+translate[0]-image.width/ratio*size/2+(padding+base.width/2)/ratio*size,
        point.y+offset[1]*size+translate[1]-image.height/ratio*size+(padding+base.height/2)/ratio*size];
    };
    for(const nextScene of [
      {zoom:14,pitch:0,metersPerPixel:5,terrain:false,point:{x:200,y:100}},
      {zoom:17,pitch:35,metersPerPixel:1.2,terrain:true,point:{x:431,y:268}},
      {zoom:20,pitch:60,metersPerPixel:.2,terrain:true,point:{x:85,y:379}},
    ]){
      scene=nextScene; setCctvSignHighlight(map); placeSigns();
      const before=data.features.map(center),translate=structuredClone(layer.paint["icon-translate"]);
      assert.equal(setCctvSignHighlight(map,"camera-a"),true);
      assert.deepEqual(data.features.map(feature=>value(layer.layout["icon-image"],feature)),
        ["sign-cctv-selected","sign-cctv"],"site ID가 같은 한 지점만 강조한다");
      assert.deepEqual(layer.layout["icon-offset"],initial.layout["icon-offset"],"같은 크기라 offset 보정이 없다");
      data.features.map(center).forEach((actual,index)=>actual.forEach((coordinate,axis)=>
        assert.ok(Math.abs(coordinate-before[index][axis])<1e-9,`줌 ${scene.zoom}, 기울기 ${scene.pitch}에서 원판 중심 유지`)));
      assert.deepEqual(layer.paint["icon-translate"],translate);
      for(const key of ["icon-size","icon-anchor","icon-allow-overlap","icon-ignore-placement"])
        assert.deepEqual(layer.layout[key],initial.layout[key]);
      assert.equal(layer.source,initial.source);
    }
    setCctvSignHighlight(map,"camera-b");
    assert.deepEqual(data.features.map(feature=>value(layer.layout["icon-image"],feature)),["sign-cctv","sign-cctv-selected"]);
    setCctvSignHighlight(map,"camera-b",["camera-a"]);
    assert.deepEqual(data.features.map(feature=>value(layer.layout["icon-image"],feature)),
      ["sign-cctv-needs-review","sign-cctv-selected"]);
    const pulse=images.get("sign-cctv-needs-review"),canvas=bakes.at(-1).canvas;
    assert.deepEqual([pulse.width,pulse.height,pulse.pixelRatio],[base.width,base.height,base.pixelRatio]);
    for(const [elapsed,rgb] of [[0,"150,150,150"],[250,"195,109,109"],[500,"239,68,68"],
      [750,"195,109,109"],[1000,"150,150,150"]]){
      now=2000+elapsed;
      canvas.fills.length=0;
      assert.equal(pulse.render(),true);
      assert.equal(canvas.fills[0],`rgb(${rgb})`);
    }
    assert.equal(repaints,5,"매 프레임 같은 sprite만 갱신한다");
    setCctvSignHighlight(map,"camera-a",["camera-a"]);
    assert.equal(value(layer.layout["icon-image"],data.features[0]),"sign-cctv-needs-review-selected");
    assert.equal(bakes.at(-1).canvas.strokes[0],CCTV_SELECTED_COLOR,"선택 테두리는 보라로 유지한다");
    setCctvSignHighlight(map,null,["camera-a"],{reducedMotion:true});
    assert.equal(pulse.render(),false,"동작 줄이기 전환 뒤 이전 sprite가 repaint하지 않는다");
    assert.equal(value(layer.layout["icon-image"],data.features[0]),"sign-cctv-needs-review-still");
    assert.equal(bakes.at(-1).canvas.fills[0],"rgb(239,68,68)");
    assert.equal(images.get("sign-cctv-needs-review-still").render,undefined);
    // #445: 처음부터 불가인 CCTV는 고정 그림을 쓰고 재확인 요청만 깜빡인다. 겹치면 깜빡임이 이긴다.
    setCctvSignHighlight(map,null,[],{blockedSiteIds:["camera-a"]});
    assert.deepEqual(data.features.map(feature=>value(layer.layout["icon-image"],feature)),
      ["sign-cctv-needs-review-still","sign-cctv"]);
    assert.equal(pulse.render(),false,"고정 빨강만 있으면 애니메이션 시계를 켜지 않는다");
    setCctvSignHighlight(map,"camera-a",["camera-b"],{blockedSiteIds:["camera-a","camera-b"]});
    assert.deepEqual(data.features.map(feature=>value(layer.layout["icon-image"],feature)),
      ["sign-cctv-needs-review-still-selected","sign-cctv-needs-review"]);
    assert.equal(pulse.render(),true);
    map.setLayoutProperty(layer.id,"visibility","none");
    setCctvSignHighlight(map,"camera-a");
    assert.equal(layer.layout.visibility,"none","표지판 토글/항공 모드로 숨긴 레이어를 선택이 다시 켜지 않는다");
    assert.equal(setCctvSignHighlight(map),true);
    assert.equal(layer.layout["icon-image"],initial.layout["icon-image"]);
    assert.deepEqual(layer.layout["icon-offset"],initial.layout["icon-offset"]);
    assert.equal(layer.layout.visibility,"none");
    assert.deepEqual(data,originalData);
  } finally {
    S.map=previous.map; S.DATA=previous.data;
    if(previous.document===undefined) delete globalThis.document;
    else globalThis.document=previous.document;
  }
});
