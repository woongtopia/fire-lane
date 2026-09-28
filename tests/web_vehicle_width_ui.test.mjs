/* UI event regression with synthetic roads and fake image decode only.
   The real vehicle catalog and roi-photo module run unchanged; no user photo is loaded. */
import assert from "node:assert/strict";
import test from "node:test";
import {createRequire} from "node:module";
import {S} from "../web/js/state.js";
import {initRoiPhoto} from "../web/js/ui/roi-photo.js";
import {VEHICLE_WIDTH_CATALOG} from "../web/js/vehicle-width-catalog.js";

const {JSDOM} = createRequire(import.meta.url)("jsdom");
const feature = (id,width) => ({type:"Feature",
  properties:{seg_uid:id,road_name:"검증용 도로",width_min_m:width,width_verified:false,length_m:35},
  geometry:{type:"LineString",coordinates:[[126.9,35.1],[126.9001,35.1001]]}});
const segments = {type:"FeatureCollection",features:[
  feature("test-road-a",4.29),feature("test-road-b",3.1),feature("test-road-unknown",null),
]};
const profile = VEHICLE_WIDTH_CATALOG.profiles.find(p=>p.id==="compact_sedan");

function setup(t,enabled=true){
  const dom = new JSDOM("<!doctype html><body></body>",{
    url:"http://localhost/"+(enabled ? "?roi-photo=1&road=test-road-a":""),
  });
  const w=dom.window;
  const globals = new Map(["window","document","Image"].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  const previousMap=S.map;
  const oldCreate=URL.createObjectURL,oldRevoke=URL.revokeObjectURL;
  const images=[],revoked=[],sources=new Map(); let urlId=0;
  globalThis.window=w; globalThis.document=w.document;
  globalThis.Image=class {
    set src(value){ this.url=value; images.push(this); }
  };
  URL.createObjectURL=()=>"blob:synthetic-test-"+(++urlId);
  URL.revokeObjectURL=url=>revoked.push(url);
  S.map={
    addSource:id=>sources.set(id,{setData:()=>{}}),
    getSource:id=>sources.get(id),addLayer:()=>{},fitBounds:()=>{},
  };
  t.after(()=>{
    w.dispatchEvent(new w.Event("pagehide"));
    w.close();S.map=previousMap;
    URL.createObjectURL=oldCreate;URL.revokeObjectURL=oldRevoke;
    for(const [key,descriptor] of globals){
      if(descriptor) Object.defineProperty(globalThis,key,descriptor); else delete globalThis[key];
    }
  });
  initRoiPhoto(segments);
  const el=id=>w.document.querySelector("#roi-photo-"+id);
  const select=(id,value)=>{el(id).value=value;el(id).dispatchEvent(new w.Event("change",{bubbles:true}));};
  const input=(id,value)=>{el(id).value=value;el(id).dispatchEvent(new w.Event("input",{bubbles:true}));};
  const confirm=value=>{el("vehicle-confirm").checked=value;el("vehicle-confirm").dispatchEvent(new w.Event("change"));};
  const pick=(name="synthetic.png")=>{
    const file=new w.File(["synthetic decode fixture"],name,{type:"image/png"});
    Object.defineProperty(el("file"),"files",{configurable:true,value:[file]});
    el("file").dispatchEvent(new w.Event("change"));
    return images.length-1;
  };
  const finish=async(index=images.length-1)=>{
    images[index].naturalWidth=640; images[index].naturalHeight=480;
    images[index].onload();
    await Promise.resolve(); await Promise.resolve();
  };
  const load=async(name)=>{const index=pick(name);await finish(index);return index;};
  const validInputs=()=>{
    select("vehicle-type","compact_sedan");input("wall-gap","0");input("lateral-allowance","0");confirm(true);
  };
  const assertEmpty=()=>{
    assert.equal(el("vehicle-estimate").textContent,"—");
    assert.equal(el("vehicle-range").textContent,"—");
  };
  const assertReset=()=>{
    assert.equal(el("vehicle-type").value,"");
    assert.equal(el("wall-gap").value,"");
    assert.equal(el("lateral-allowance").value,"");
    assert.equal(el("vehicle-confirm").checked,false);
    assertEmpty();
  };
  return {w,el,select,input,confirm,pick,finish,load,validInputs,assertEmpty,assertReset,revoked,images,sources};
}

test("the default GIS has no vehicle-photo panel or added candidate source",t=>{
  const {el,w,sources}=setup(t,false);
  assert.equal(el("panel"),null);
  assert.equal(sources.size,0);
  assert.equal(w.document.body.classList.contains("roi-photo-mode"),false);
});
test("photo, profile, explicit gaps, and checked assumptions are all required",async t=>{
  const ui=setup(t);
  ui.validInputs(); ui.assertEmpty();
  assert.match(ui.el("vehicle-status").textContent,/사진/);
  await ui.load();
  ui.assertReset();
  ui.input("wall-gap","0");ui.input("lateral-allowance","0");ui.confirm(true);
  ui.assertEmpty(); // no vehicle profile
  ui.select("vehicle-type","compact_sedan");
  assert.equal(ui.el("vehicle-confirm").checked,false);
  ui.confirm(true);
  ui.input("wall-gap","");ui.assertEmpty();
  ui.input("wall-gap","0");ui.input("lateral-allowance","");ui.assertEmpty();
  ui.input("lateral-allowance","0");ui.confirm(false);ui.assertEmpty();
  ui.confirm(true);
  assert.equal(ui.el("vehicle-estimate").textContent,"2.48 m");
  assert.equal(ui.el("vehicle-range").textContent,"2.46–2.49 m");
});
test("selected catalog links and GIS width keep their distinct source explanations",async t=>{
  const ui=setup(t);
  assert.equal(ui.el("gis-width").textContent,"4.29 m");
  assert.match(ui.el("gis-note").textContent,/현장 미검증/);
  await ui.load();ui.validInputs();
  const links=[...ui.el("vehicle-sources").querySelectorAll("a")];
  assert.deepEqual(links.map(a=>a.href),profile.samples.map(s=>s.source_url));
  assert.equal(links.length,2);
  for(const link of links){
    assert.equal(link.target,"_blank");
    assert.match(link.rel,/noopener/);
  }
  assert.match(ui.el("vehicle-basis").textContent,/미러/);
  assert.match(ui.el("vehicle-reason").textContent,/정확도 범위가 아닙니다/);
});
test("road change clears the photograph and all assumptions before another road is estimated",async t=>{
  const ui=setup(t);
  await ui.load();ui.validInputs();
  ui.select("road","test-road-b");
  ui.assertReset();
  assert.equal(ui.el("image").getAttribute("href"),null);
  assert.equal(ui.el("gis-width").textContent,"3.10 m");
  assert.deepEqual(ui.revoked,["blob:synthetic-test-1"]);
  await ui.load("second-road.png");ui.validInputs();
  assert.equal(ui.el("vehicle-estimate").textContent,"1.29 m");
  ui.select("road","test-road-unknown");
  await ui.load("unknown-width.png");ui.validInputs();
  assert.equal(ui.el("gis-width").textContent,"폭 정보 없음");
  ui.assertEmpty();
});
test("a replacement photo clears old inputs immediately and cannot recover them when decode finishes",async t=>{
  const ui=setup(t);
  await ui.load("first.png");ui.validInputs();
  const second=ui.pick("second.png");
  ui.assertReset();
  assert.equal(ui.el("image").getAttribute("href"),null);
  assert.equal(ui.el("vehicle-sources").children.length,0);
  await ui.finish(second);
  ui.assertReset();
  assert.match(ui.el("info").textContent,/second.png/);
  ui.validInputs();ui.el("clear").click();
  ui.assertReset();
  assert.equal(ui.el("image").getAttribute("href"),null);
  assert.deepEqual(ui.revoked,["blob:synthetic-test-1","blob:synthetic-test-2"]);
});
test("late image decode after replacement or clear cannot revive a stale photo or estimate",async t=>{
  const ui=setup(t);
  const first=ui.pick("late-first.png");
  const second=ui.pick("current-second.png");
  await ui.finish(second);
  ui.validInputs();
  const currentSource=ui.el("image").getAttribute("href");
  await ui.finish(first);
  assert.equal(ui.el("image").getAttribute("href"),currentSource);
  assert.match(ui.el("info").textContent,/current-second.png/);
  assert.equal(ui.el("vehicle-estimate").textContent,"2.48 m");
  const pending=ui.pick("cleared-before-decode.png");
  ui.el("clear").click();
  await ui.finish(pending);
  ui.assertReset();
  assert.equal(ui.el("image").getAttribute("href"),null);
  assert.equal(ui.el("info").textContent,"사진 미선택");
});

test("pixel measurement stays in the main flow and works without the folded vehicle experiment",async t=>{
  const ui=setup(t);
  const manual=ui.w.document.querySelector("section.roi-photo-manual");
  const experiment=ui.w.document.querySelector("details.roi-photo-vehicle-experiment");
  assert.ok(manual,"사진 픽셀 측정 준비는 기본 흐름의 section이어야 합니다.");
  assert.ok(experiment,"차량 제원 계산은 별도 참고 실험에 있어야 합니다.");
  assert.equal(manual.hidden,false);
  assert.equal(manual.closest("details:not([open])"),null);
  assert.equal(experiment.open,false);
  assert.ok(manual.compareDocumentPosition(experiment) & ui.w.Node.DOCUMENT_POSITION_FOLLOWING);
  assert.equal(ui.el("width").closest("section.roi-photo-manual"),manual);
  assert.ok(experiment.contains(ui.el("vehicle-type")));
  assert.equal(ui.el("vehicle-type").required,false);
  await ui.load("synthetic-pixel-measurement.png");
  ui.select("measure-mode","manual");
  ui.select("width-source","measured");
  const svg=ui.el("svg");
  svg.getScreenCTM=()=>({inverse:()=>({})});
  svg.createSVGPoint=()=>({x:0,y:0,matrixTransform(){return {x:this.x,y:this.y};}});
  for(const [x,y] of [[40,100],[600,100],[80,100],[360,100]]){
    svg.dispatchEvent(new ui.w.MouseEvent("pointerdown",{clientX:x,clientY:y}));
    svg.dispatchEvent(new ui.w.MouseEvent("pointerup",{clientX:x,clientY:y}));
  }
  ui.input("width","4");
  ui.el("continuous").checked=true;
  ui.el("continuous").dispatchEvent(new ui.w.Event("change"));
  assert.equal(ui.el("ratio").textContent,"50.0 %");
  assert.equal(ui.el("estimate").textContent,"2.00 m");
  assert.equal(ui.el("vehicle-type").value,"");
  assert.equal(experiment.open,false);
  ui.assertEmpty();
});
