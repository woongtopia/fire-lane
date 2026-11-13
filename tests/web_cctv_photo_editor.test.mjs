import assert from "node:assert/strict";
import {createRequire} from "node:module";
import test from "node:test";
import {createCctvPhotoEditor} from "../web/js/ui/cctv-photo-editor.js";
const {JSDOM}=createRequire(import.meta.url)("jsdom");
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const roads=[{properties:{seg_uid:"road-a",road_name:"장동로"}},{properties:{seg_uid:"road-b",road_name:"다른 도로"}}];
const group={siteId:"camera-a",label:"장동로 CCTV"};
function setup(t,onSave=async()=>({ok:true}),options={}){
  const dom=new JSDOM('<!doctype html><div id="host"></div>',{url:"https://example.test/dev/index.html"});
  const w=dom.window,host=w.document.querySelector("#host"),saves=[],created=[],revoked=[];
  w.URL.createObjectURL=file=>{created.push(file);return `blob:preview-${created.length}`;};
  w.URL.revokeObjectURL=url=>revoked.push(url);
  const editor=createCctvPhotoEditor({host,getRoads:()=>roads,onSave:async value=>{saves.push(value);return onSave(value);},...options});
  const find=selector=>host.querySelector(selector),input=name=>find(`[name="${name}"]`);
  const file=(type="image/jpeg",size=5)=>{const value=new w.File(["image"],"사진.jpg",{type});Object.defineProperty(value,"size",{value:size});return value;};
  const choose=value=>{Object.defineProperty(input("file"),"files",{configurable:true,value:value?[value]:[]});input("file").dispatchEvent(new w.Event("change"));};
  const fill=()=>{input("label").value="  골목 북쪽  ";input("roadId").value="road-a";input("maskingStatus").value="masked";input("privacyReviewRef").value="얼굴·차량번호 가림 확인";};
  const submit=()=>find("form").dispatchEvent(new w.Event("submit",{bubbles:true,cancelable:true}));
  t.after(()=>{editor.destroy();dom.window.close();});
  return {editor,find,input,file,choose,fill,submit,saves,created,revoked,w};
}

test("도로 선택은 내부 조인 키·구간 번호를 표시하지 않고 도로명을 사용한다",t=>{
  const ui=setup(t,async()=>({ok:true}),{getRoads:()=>[
    {properties:{seg_uid:"internal-road-a",seg_label:"구간번호 17",road_name:"장동로"}},
    {properties:{seg_uid:"internal-road-b",seg_label:"구간번호 18",road_name:null}},
  ]});
  ui.editor.open({group});
  const options=[...ui.input("roadId").options].filter(option=>option.value);
  assert.deepEqual(options.map(option=>[option.value,option.textContent]),[
    ["internal-road-a","장동로"],["internal-road-b","도로명 미제공"],
  ]);
});

test("새 사진은 파일·설명·연결 도로·가림 확인의 필드 오류를 보이고 날짜 미상을 허용한다",async t=>{
  const ui=setup(t);assert.equal(ui.editor.open({group}),true);ui.submit();
  for(const name of ["file","label","roadId","maskingStatus","privacyReviewRef"])
    assert.equal(ui.find(`[data-field-error="${name}"]`).hidden,false);
  assert.equal(ui.saves.length,0);
  ui.fill();const photo=ui.file();ui.choose(photo);ui.submit();await tick();
  assert.equal(ui.saves.length,1);assert.equal(ui.saves[0].file,photo);
  assert.equal(ui.saves[0].siteId,"camera-a");assert.equal(ui.saves[0].label,"골목 북쪽");
  assert.equal(ui.saves[0].capturedAt,null);assert.equal(ui.saves[0].photoId,null);
  assert.match(ui.find(".cctv-photo-editor-feedback").textContent,/저장했습니다/);
  ui.submit();assert.equal(ui.saves.length,1,"성공 후 추가 등록을 반복하지 않는다");
});

test("촬영 방향은 로컬 저장에서만 필수로 받고 방위각 숫자로 보낸다(§434)",async t=>{
  const ui=setup(t,undefined,{supportsViewBearing:async()=>true}),field=()=>ui.find(".cctv-photo-editor-bearing");
  ui.editor.open({group});assert.equal(field().hidden,true,"저장소 확인 전에는 숨긴다");await tick();
  assert.equal(field().hidden,false);
  assert.deepEqual([...ui.input("viewBearingDeg").options].map(option=>option.textContent),
    ["촬영 방향 선택","북","북동","동","남동","남","남서","서","북서"]);
  ui.fill();ui.choose(ui.file());ui.submit();await tick();
  assert.equal(ui.find('[data-field-error="viewBearingDeg"]').hidden,false,"방향을 고르지 않으면 저장하지 않는다");
  assert.equal(ui.saves.length,0);
  ui.input("viewBearingDeg").value="225";ui.submit();await tick();
  assert.equal(ui.saves.length,1);assert.equal(ui.saves[0].viewBearingDeg,225);
  ui.editor.open({group,photo:{url:"./assets/demo/cctv/photo-1.jpg",label:"기존",viewBearingDeg:180}});await tick();
  assert.equal(ui.input("viewBearingDeg").value,"180","기록된 방향을 미리 채운다");
  const server=setup(t,undefined,{supportsViewBearing:async()=>false});
  server.editor.open({group});await tick();
  assert.equal(server.find(".cctv-photo-editor-bearing").hidden,true,"서버 저장에서는 방향을 받지 않는다");
  server.fill();server.choose(server.file());server.submit();await tick();
  assert.equal(server.saves.length,1);assert.equal("viewBearingDeg" in server.saves[0],false);
});

test("파일 형식과 크기를 검사하고 미리보기 교체·취소 때 생성 URL을 해제한다",t=>{
  const ui=setup(t);ui.editor.open({group});ui.fill();
  for(const [type,size] of [["image/gif",5],["image/jpeg",20*1024*1024+1],["image/png",0]]){
    ui.choose(ui.file(type,size));ui.submit();assert.equal(ui.saves.length,0);
    assert.equal(ui.find('[data-field-error="file"]').hidden,false);
  }
  ui.choose(ui.file("image/webp",20*1024*1024));
  assert.equal(ui.find('[data-field-error="file"]').hidden,true);
  assert.equal(ui.find("img").src,"blob:preview-1");
  ui.choose(ui.file("image/png"));assert.deepEqual(ui.revoked,["blob:preview-1"]);
  ui.find(".cctv-photo-editor-cancel").click();
  assert.deepEqual(ui.revoked,["blob:preview-1","blob:preview-2"]);
  assert.equal(ui.find(".cctv-photo-editor").hidden,true);
});

test("기존 공유 사진의 설명 수정은 파일을 유지하고 식별자·버전을 보낸다",async t=>{
  const ui=setup(t);ui.editor.open({group,photo:{shared:true,photoId:"photo-a",version:7,label:"이전 설명",url:"./old.jpg",capturedAt:"2026-10-23"},roadId:"road-a"});
  assert.equal(ui.find("img").src,"https://example.test/dev/old.jpg");
  ui.fill();ui.submit();await tick();
  assert.equal(ui.saves[0].file,null);assert.equal(ui.saves[0].photoId,"photo-a");
  assert.equal(ui.saves[0].expectedVersion,7);assert.equal(ui.saves[0].capturedAt,"2026-10-23");
  assert.equal(ui.saves[0].sourcePhotoUrl,null);
});

test("기존 배포 사진도 수정으로 표시하고 외부·임의 blob 주소를 미리보기에 쓰지 않는다",async t=>{
  const ui=setup(t);
  for(const url of ["https://outside.test/photo.jpg","blob:arbitrary","data:image/png;base64,AA=="]){
    ui.editor.open({group,photo:{label:"<img src=x onerror=1>",url},roadId:"road-a"});
    assert.equal(ui.find("img"),null);assert.equal(ui.input("label").value,"<img src=x onerror=1>");
    assert.equal(ui.find("h3").textContent,"사진 수정");
  }
  ui.editor.open({group,photo:{url:"./old.jpg"},roadId:"road-a"});ui.fill();ui.submit();await tick();
  assert.equal(ui.saves[0].photoId,null);assert.equal(ui.saves[0].sourcePhotoUrl,"./old.jpg");
  assert.equal(ui.saves[0].sourcePhotoRef,"old.jpg");
});

test("중복 저장을 막고 다른 CCTV로 이동한 뒤 늦은 성공이 새 입력을 덮지 않는다",async t=>{
  const gate=deferred(),ui=setup(t,()=>gate.promise);
  ui.editor.open({group});ui.fill();ui.choose(ui.file());ui.submit();ui.submit();
  assert.equal(ui.saves.length,1);assert.equal(ui.find("fieldset").disabled,true);
  ui.editor.open({group:{siteId:"camera-b",label:"다른 CCTV"}});
  ui.input("label").value="새 초안";gate.resolve({ok:true,message:"이전 저장 완료"});await tick();
  assert.equal(ui.input("label").value,"새 초안");assert.equal(ui.find("fieldset").disabled,false);
  assert.equal(ui.find(".cctv-photo-editor-feedback").textContent,"");
});

test("실패 필드는 수정 가능하고 저장 성공 후 분석 재시도는 사진을 다시 저장하지 않는다",async t=>{
  let attempts=0,retries=0;
  const ui=setup(t,async()=>++attempts===1 ? {ok:false,error:"도로 확인 필요",fieldErrors:{roadId:"다시 선택"}}
    : {ok:true,message:"사진 저장됨 · 분석 요청 실패",retryAnalysis:async()=>{retries++;}});
  ui.editor.open({group});ui.fill();ui.choose(ui.file());ui.submit();await tick();
  assert.equal(ui.find("fieldset").disabled,false);assert.equal(ui.find('[data-field-error="roadId"]').textContent,"다시 선택");
  ui.submit();await tick();ui.find(".cctv-photo-editor-retry").click();await tick();
  assert.equal(ui.saves.length,2);assert.equal(retries,1);
  assert.match(ui.find(".cctv-photo-editor-feedback").textContent,/사진을 유지하고 AI 분석/);
  ui.editor.destroy();assert.equal(ui.editor.open({group}),false);
});

test("공유 사진의 알려진 시각은 설명 수정 때 보존하고 날짜를 바꾸면 날짜만 저장한다",async t=>{
  const ui=setup(t),photo={shared:true,photoId:"photo-a",version:2,label:"설명",capturedAt:"2026-10-23",capturedTimestamp:"2026-10-23T03:20:00Z"};
  ui.editor.open({group,photo,roadId:"road-a"});ui.fill();ui.submit();await tick();
  assert.equal(ui.saves[0].capturedTimestamp,photo.capturedTimestamp);
  ui.editor.open({group,photo,roadId:"road-a"});ui.fill();ui.input("capturedAt").value="2026-10-22";ui.submit();await tick();
  assert.equal(ui.saves[1].capturedTimestamp,null);assert.equal(ui.saves[1].capturedAt,"2026-10-22");
});

test("닫은 편집창의 인증 미리보기는 늦게 도착해도 해제하고 다시 표시하지 않는다",async t=>{
  const gate=deferred();let released=0;
  const ui=setup(t,async()=>({ok:true}),{resolvePhotoSource:()=>gate.promise});
  ui.editor.open({group,photo:{shared:true,photoId:"photo-a",version:1},roadId:"road-a"});await tick();
  ui.editor.hide();gate.resolve({url:"blob:late-editor",release:()=>released++});await tick();
  assert.equal(released,1);assert.equal(ui.find("img"),null);assert.equal(ui.find(".cctv-photo-editor").hidden,true);
});
