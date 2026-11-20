/* 버전 제공자는 합성 응답이다. 실제 배포 파일 생성과 서버 호환성은 별도 검수한다. */
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {readSceneVersion} from "../web/js/ui/scene-version.js";

const fingerprint="0123456789abcdef".repeat(4);
const document=()=>({format:"firelane.scene3d-version",version:1,scene_fingerprint:fingerprint});
const pageUrl="https://example.test/private/index.html?token=must-not-copy#private";
const read=(fetchImpl,extra={})=>readSceneVersion({pageUrl,fetchImpl,...extra});

test("같은 출처의 배포 지문만 캐시·리다이렉트 없이 조회한다",async()=>{
  const controller=new AbortController(),calls=[];
  const result=await read(async(url,options)=>{calls.push({url,options});return Response.json(document());},
    {signal:controller.signal});
  assert.equal(result,fingerprint);
  assert.deepEqual(calls,[{url:"https://example.test/scene3d/integrated/scene-version.json",options:{
    credentials:"same-origin",cache:"no-store",redirect:"error",signal:controller.signal}}]);
  const schema=JSON.parse(readFileSync(new URL("../src/contracts/scene_version.schema.json",import.meta.url),"utf8"));
  assert.deepEqual(Object.keys(document()).sort(),schema.required.slice().sort());
  assert.equal(document().format,schema.properties.format.const);
  assert.equal(document().version,schema.properties.version.const);
  assert.equal(schema.additionalProperties,false);
  assert.equal(fingerprint.length,schema.properties.scene_fingerprint.minLength);
  assert.equal(fingerprint.length,schema.properties.scene_fingerprint.maxLength);
  assert.match(fingerprint,new RegExp(schema.properties.scene_fingerprint.pattern));
});

test("잘못된 화면 주소에서는 요청을 보내지 않는다",async()=>{
  for(const pageUrl of [undefined,"not-a-url","file:///tmp/index.html","data:text/html,hello"]){
    let calls=0;
    await assert.rejects(read(async()=>{calls++;return Response.json(document());},{pageUrl}),/공통 서버 주소/);
    assert.equal(calls,0);
  }
});

test("제공 파일 누락과 HTTP 실패는 호환 지문으로 대체하지 않는다",async()=>{
  await assert.rejects(read(async()=>new Response("missing",{status:404})),/서버에 없습니다/);
  for(const status of [401,403,500,503]){
    await assert.rejects(read(async()=>new Response("private server details",{status})),error=>{
      assert.match(error.message,/확인하지 못했습니다/);
      assert.doesNotMatch(error.message,/private server details/);
      return true;
    });
  }
});

test("네트워크·리다이렉트 실패의 내부 내용을 화면 오류에 포함하지 않는다",async()=>{
  await assert.rejects(read(async()=>{throw new Error("token=secret https://private.test");}),error=>{
    assert.match(error.message,/확인하지 못했습니다/);
    assert.doesNotMatch(error.message,/secret|private/);
    return true;
  });
});

test("HTML과 잘못된 JSON은 버전 정보로 받지 않는다",async()=>{
  for(const response of [new Response("<html>login</html>",{headers:{"Content-Type":"text/html"}}),
    new Response(JSON.stringify(document())),
    new Response("{broken",{headers:{"Content-Type":"application/json"}})]){
    await assert.rejects(read(async()=>response),/형식이 올바르지 않습니다/);
  }
  assert.equal(await read(async()=>new Response(JSON.stringify(document()),
    {headers:{"Content-Type":"application/json; charset=utf-8"}})),fingerprint);
});

test("필수 필드·버전·소문자 64자리 지문을 엄격히 확인한다",async()=>{
  const missing=document();delete missing.scene_fingerprint;
  for(const value of [null,[],"version",missing,
    {...document(),extra:true},{...document(),format:"other"},{...document(),version:"1"},
    {...document(),version:2},... [null,"",fingerprint.slice(1),fingerprint+"0",fingerprint+"\n",
      fingerprint.toUpperCase(),"g".repeat(64),64].map(scene_fingerprint=>({...document(),scene_fingerprint}))]){
    await assert.rejects(read(async()=>Response.json(value)),/형식이 올바르지 않습니다/);
  }
});

test("취소된 요청은 보내지 않고 조회 중 취소는 원래 신호를 보존한다",async()=>{
  const early=new AbortController();early.abort();let calls=0;
  await assert.rejects(read(async()=>{calls++;return Response.json(document());},{signal:early.signal}),
    error=>error===early.signal.reason);
  assert.equal(calls,0);
  const pending=new AbortController();
  await assert.rejects(read(async(_url,{signal})=>{
    pending.abort();throw signal.reason;
  },{signal:pending.signal}),error=>error===pending.signal.reason);
});

test("늦게 도착한 응답이나 JSON을 읽는 중 취소한 결과는 돌려주지 않는다",async()=>{
  const late=new AbortController();
  await assert.rejects(read(async()=>{late.abort();return Response.json(document());},{signal:late.signal}),
    error=>error===late.signal.reason);
  const parsing=new AbortController();
  await assert.rejects(read(async()=>({ok:true,status:200,headers:new Headers({"Content-Type":"application/json"}),
    async json(){parsing.abort();return document();}}),{signal:parsing.signal}),error=>error===parsing.signal.reason);
});
