import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {createLocalCctvPhotoApi} from "../web/js/ui/cctv-photo-local.js";
import {CITYSCAPES_CLASSES} from "../web/js/segmentation-preview.js";
import {photoWidthObservations} from "../web/js/demo/road-widths.js";

// 합성 이미지 바이트·마스크로 보관/연결 계약만 확인한다. 실제 AI 정확도 검사가 아니다.
const input=(extra={})=>({siteId:"camera-a",roadId:"road-a",label:"북쪽",capturedAt:"2026-10-23",
  sourceKind:"field_photo",maskingStatus:"masked",privacyReviewRef:"검토 완료",
  file:new File(["synthetic photo"],"photo.jpg",{type:"image/jpeg"}),...extra});
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
function memoryStore(){
  const values=new Map();let tail=Promise.resolve();
  const store={values,fail:null,
    async list(){await tail;return [...values.values()].map(value=>structuredClone(value));},
    update(id,change){
      const operation=tail.catch(()=>{}).then(()=>{
        if(store.fail)throw store.fail;
        const value=change(structuredClone(values.get(id) ?? null));
        values.set(id,structuredClone(value));return structuredClone(value);
      });
      tail=operation.catch(()=>{});return operation;
    },
  };return store;
}
async function preview(blob,extra={}){
  const labels=new Uint8Array(6400).fill(2);
  for(let y=5;y<75;y++)labels.fill(0,y*80+10,y*80+70);
  const runs=[];for(const label of labels){const previous=runs.at(-1);if(previous?.[0]===label)previous[1]++;else runs.push([label,1]);}
  return {schema:"firelane.segmentation-preview.v1",source:{sha256:createHash("sha256").update(Buffer.from(await blob.arrayBuffer())).digest("hex"),width:800,height:800},
    model:{id:"nvidia/segformer-b0-finetuned-cityscapes-1024-1024",revision:"a8df754056355c08d3d8c9c4f5b5988e4bd2f676",
      weights_sha256:"1ed65f56d8c76fc7e11988ed5b7b4302e1c78706ea86583a54c1c9e07133c1d5",
      input_width:512,input_height:512,device:"cpu",weights_provenance:"합성 검사"},
    mask:{width:80,height:80,runs},labels:CITYSCAPES_CLASSES.map(item=>item.name),inference_seconds:0,
    width_m:null,passability:null,...extra};
}
function fixture(t,options={}){
  const store=options.store ?? memoryStore(),calls=[],events=[],revoked=[];
  const roads=[{properties:{seg_uid:"road-a",road_name:"시험 도로",width_min_m:4.47}}];
  const api=createLocalCctvPhotoApi({store,getRoads:()=>roads,inspect:async()=>({width:800,height:800}),
    pageUrl:()=>"http://localhost:8000/index.html",urlApi:()=>({createObjectURL:()=>"blob:local-photo",revokeObjectURL:url=>revoked.push(url)}),
    fetchImpl:async(url,options)=>{calls.push({url,...options});return Response.json(await preview(options.body));},...options});
  api.subscribeAnalysis(event=>events.push(event));t.after(()=>api.destroy());
  return {api,store,calls,events,revoked,roads};
}
async function observation(api){return (await api.snapshot()).roads[0].observations[0];}

test("로컬 사진과 분석을 저장하고 같은 저장소를 다시 열면 Blob·날짜·폭이 복원된다",async t=>{
  const rig=fixture(t),result=await rig.api.save(input());
  assert.equal(result.ok,true);assert.equal(result.photo.local,true);assert.equal(result.photo.shared,true);
  assert.equal(result.photo.capturedDate,"2026-10-23");assert.equal(result.photo.version,1);
  assert.match(result.photo.url,/^\/api\/local-photos\/local-photo-.+\/content\?version=1$/);
  assert.equal(rig.calls.length,1);assert.equal(rig.calls[0].url,"/api/local-segmentation");
  assert.equal(rig.calls[0].headers["Content-Type"],"application/octet-stream");
  assert.equal(rig.calls[0].credentials,"same-origin");assert.ok(rig.calls[0].body instanceof Blob);
  assert.deepEqual(rig.events.map(event=>event.analysis.status),["not_requested","queued","running","succeeded"]);
  assert.equal((await observation(rig.api)).width_m,4.47);assert.equal((await observation(rig.api)).human_confirmed,false);
  assert.equal((await observation(rig.api)).passability,null);
  const restored=fixture(t,{store:rig.store});await restored.api.ready;
  const listed=await restored.api.list("camera-a");assert.equal(listed.length,1);
  assert.equal(listed[0].photoId,result.photo.photoId);assert.equal(listed[0].analysis.status,"succeeded");
  assert.equal(listed[0].sha256,createHash("sha256").update("synthetic photo").digest("hex"));
  assert.equal(await (await restored.api.fetchEvidence(listed[0].url)).text(),"synthetic photo");
  assert.deepEqual(await restored.api.list("other-camera"),[]);
  const road=(await restored.api.snapshot()).roads[0];
  const accepted=photoWidthObservations("road-a",4.47,{get:()=>({connection:"online",road})});
  assert.equal(accepted.kind,"complete");assert.equal(accepted.observations.length,1);
});

test("저장 실패를 성공으로 보고하거나 분석을 시작하지 않는다",async t=>{
  const rig=fixture(t);rig.store.fail=new Error("저장 공간 부족");
  await assert.rejects(rig.api.save(input()),/저장 공간/);
  assert.equal(rig.store.values.size,0);assert.equal(rig.calls.length,0);assert.equal(rig.events.length,0);
});

test("전체 로컬 사진 조회는 재개방 뒤 모든 CCTV를 복원하고 지점 조회는 범위를 유지한다",async t=>{
  const rig=fixture(t),first=await rig.api.save(input()),second=await rig.api.save(input({siteId:"camera-b"}));
  rig.api.destroy();
  const restored=fixture(t,{store:rig.store}),photos=await restored.api.listAll();
  assert.deepEqual(photos.map(photo=>photo.photoId).sort(),[first.photo.photoId,second.photo.photoId].sort());
  assert.ok(photos.every(photo=>photo.local && photo.shared && photo.analysis.status==="succeeded"));
  assert.deepEqual((await restored.api.list("camera-a")).map(photo=>photo.photoId),[first.photo.photoId]);
  assert.deepEqual(await restored.api.list(),[],"지점 미지정 조회가 다른 CCTV 사진을 반환하지 않는다");
});

test("분석 실패에도 원본을 보존하고 같은 사진 버전으로 재시도한다",async t=>{
  let attempts=0;
  const rig=fixture(t,{fetchImpl:async(url,options)=>{
    if(++attempts===1)return Response.json({error:"모델이 없습니다."},{status:503});
    return Response.json(await preview(options.body));
  }});
  const result=await rig.api.save(input());assert.equal(result.ok,true);
  assert.match(result.message,/사진은 저장.*분석.*실패/);assert.equal((await observation(rig.api)).status,"failed");
  assert.equal(rig.store.values.size,1);assert.equal(await(await rig.api.fetchEvidence(result.photo.url)).text(),"synthetic photo");
  await result.retryAnalysis();assert.equal((await observation(rig.api)).status,"estimated");
  assert.equal((await rig.api.list("camera-a"))[0].version,1);assert.equal(attempts,2);
});

test("설명·촬영일 수정은 원본 Blob을 유지하고 이전 버전 접근과 중복 수정은 거절한다",async t=>{
  const rig=fixture(t),first=await rig.api.save(input());
  const updated=await rig.api.save(input({photoId:first.photo.photoId,expectedVersion:1,file:null,label:"수정 설명",capturedAt:null}));
  assert.equal(updated.photo.version,2);assert.equal(updated.photo.label,"수정 설명");assert.equal(updated.photo.capturedAt,null);
  assert.equal(await(await rig.api.fetchEvidence(updated.photo.url)).text(),"synthetic photo");
  await assert.rejects(rig.api.loadSource(first.photo),error=>error.status===409);
  await assert.rejects(rig.api.save(input({photoId:first.photo.photoId,expectedVersion:1})),error=>error.status===409);
  assert.equal(rig.store.values.size,1);
});

test("같은 배포 원본의 재수정은 새 행을 늘리지 않고 로컬 교체 사진을 유지한다",async t=>{
  const rig=fixture(t),sourcePhotoRef="assets/demo/cctv/photo-4777.jpg";
  const first=await rig.api.save(input({sourcePhotoRef}));
  await rig.api.save(input({photoId:first.photo.photoId,expectedVersion:1,sourcePhotoRef,file:new File(["replacement"],"new.jpg",{type:"image/jpeg"})}));
  const updated=await rig.api.save(input({sourcePhotoRef,file:null,sourcePhotoUrl:"./assets/demo/cctv/photo-4777.jpg",label:"다시 수정"}));
  assert.equal(updated.photo.photoId,first.photo.photoId);assert.equal(updated.photo.version,3);
  assert.equal(rig.store.values.size,1);assert.equal(await(await rig.api.fetchEvidence(updated.photo.url)).text(),"replacement");
  assert.equal(rig.calls.filter(call=>call.url!=="/api/local-segmentation").length,0);
});

test("원본 해시나 EXIF 적용 크기가 다른 분석은 폭 근거로 사용하지 않는다",async t=>{
  for(const damage of [source=>({...source,sha256:"0".repeat(64)}),source=>({...source,width:400})]){
    const rig=fixture(t,{fetchImpl:async(url,options)=>{const raw=await preview(options.body);return Response.json({...raw,source:damage(raw.source)});}});
    const result=await rig.api.save(input());assert.match(result.message,/실패/);
    assert.equal((await observation(rig.api)).status,"failed");assert.equal((await observation(rig.api)).width_m,null);
  }
});

test("분석 도중 사진 교체 시 늦은 결과가 새 버전에 붙지 않는다",async t=>{
  const entered=deferred(),release=deferred();let count=0;
  const rig=fixture(t,{fetchImpl:async(url,options)=>{if(++count===1){entered.resolve();await release.promise;}return Response.json(await preview(options.body));}});
  const original=rig.api.save(input());await entered.promise;
  const old=[...rig.store.values.values()][0];
  const replacement=rig.api.save(input({photoId:old.photoId,expectedVersion:1,file:new File(["new bytes"],"new.jpg",{type:"image/jpeg"})}));
  while(rig.store.values.get(old.photoId).version===1)await new Promise(resolve=>setImmediate(resolve));
  release.resolve();await assert.rejects(original,error=>error.status===409);
  const result=await replacement;assert.equal(result.photo.version,2);
  assert.equal((await observation(rig.api)).source_sha256,createHash("sha256").update("new bytes").digest("hex"));
  assert.equal((await observation(rig.api)).status,"estimated");
});

test("도로 기준 폭 변경은 저장된 성공 결과를 즉시 무효화하고 재분석으로 갱신한다",async t=>{
  const rig=fixture(t),saved=await rig.api.save(input());rig.roads[0].properties.width_min_m=5;
  assert.equal((await observation(rig.api)).status,"pending");assert.equal((await observation(rig.api)).width_m,null);
  await rig.api.analyze(saved.photo);assert.equal((await observation(rig.api)).width_m,5);
});

test("다른 탭의 사진 교체와 도로 변경은 snapshot 조회만으로 최신 버전을 반영한다",async t=>{
  const first=fixture(t),saved=await first.api.save(input());
  const second=fixture(t,{store:first.store});await second.api.ready;
  assert.equal((await observation(second.api)).photo_url,saved.photo.url);
  first.roads.push({properties:{seg_uid:"road-b",road_name:"변경 도로",width_min_m:6}});
  second.roads.push({properties:{seg_uid:"road-b",road_name:"변경 도로",width_min_m:6}});
  const replaced=await first.api.save(input({photoId:saved.photo.photoId,expectedVersion:1,roadId:"road-b",
    file:new File(["other tab bytes"],"updated.jpg",{type:"image/jpeg"})}));
  const snapshot=await second.api.snapshot();assert.equal(snapshot.roads.length,1);
  assert.equal(snapshot.roads[0].road_id,"road-b");assert.equal(snapshot.roads[0].observations[0].photo_url,replaced.photo.url);
  assert.equal(snapshot.roads[0].observations[0].width_m,6);
  await assert.rejects(second.api.fetchEvidence(saved.photo.url),error=>error.status===409);
});

test("분석 중 기준 폭이 바뀌면 이전 기준 결과를 성공으로 저장하지 않는다",async t=>{
  const entered=deferred(),release=deferred();
  const rig=fixture(t,{fetchImpl:async(url,options)=>{entered.resolve();await release.promise;return Response.json(await preview(options.body));}});
  const pending=rig.api.save(input());await entered.promise;
  rig.roads[0].properties.width_min_m=5;release.resolve();
  const result=await pending;assert.match(result.message,/실패/);
  assert.equal((await observation(rig.api)).status,"pending");assert.equal((await observation(rig.api)).width_m,null);
  assert.ok(!rig.events.some(event=>event.analysis.status==="succeeded"));
});

test("기준 폭 누락은 사진을 보존하며 AI를 호출하거나 임의 폭을 만들지 않는다",async t=>{
  const rig=fixture(t);rig.roads[0].properties.width_min_m=null;
  const result=await rig.api.save(input());assert.equal(result.ok,true);assert.match(result.message,/GIS 기준 폭/);
  assert.equal(rig.calls.length,0);assert.equal((await observation(rig.api)).width_m,null);
});

test("분석 완료 결과 저장 실패는 성공 이벤트를 내보내지 않는다",async t=>{
  let store;
  const rig=fixture(t,{fetchImpl:async(url,options)=>{store.fail=new Error("결과 저장 불가");return Response.json(await preview(options.body));}});store=rig.store;
  const result=await rig.api.save(input());assert.match(result.message,/분석.*실패/);
  assert.ok(!rig.events.some(event=>event.analysis.status==="succeeded"));
  assert.notEqual((await observation(rig.api)).status,"estimated");assert.equal(rig.store.values.size,1);
});

test("중단된 분석은 복원 시 완료로 취급하지 않는다",async t=>{
  const rig=fixture(t),saved=await rig.api.save(input());
  const row=rig.store.values.get(saved.photo.photoId);row.analysis.status="running";row.analysis.result=null;
  const restored=fixture(t,{store:rig.store});await restored.api.ready;
  assert.equal((await observation(restored.api)).status,"failed");assert.match((await observation(restored.api)).reason,/중단/);
});

test("같은 사진 동시 분석은 한 요청으로 합치고 서로 다른 사진은 순서대로 처리한다",async t=>{
  let concurrent=0,max=0;
  const rig=fixture(t,{fetchImpl:async(url,options)=>{max=Math.max(max,++concurrent);await new Promise(resolve=>setTimeout(resolve,5));
    const raw=await preview(options.body);concurrent--;return Response.json(raw);}});
  await Promise.all([rig.api.save(input()),rig.api.save(input())]);assert.equal(max,1);
  const [photo]=await rig.api.list("camera-a"),a=rig.api.analyze(photo),b=rig.api.analyze(photo);assert.equal(a,b);await a;
});

test("로컬 분석 중단은 실행·대기 작업과 타이머를 취소하고 사진·Blob을 보존하며 즉시 다시 분석할 수 있다",{timeout:5000},async t=>{
  const entered=deferred(),release=deferred(),queued=deferred(),timers=new Map(),requests=[];
  let hold=false,timerId=0;
  const rig=fixture(t,{schedule:fn=>{timers.set(++timerId,fn);return timerId;},cancel:id=>timers.delete(id),
    fetchImpl:async(url,options)=>{
      requests.push(options);
      if(hold){entered.resolve();await release.promise;}
      return Response.json(await preview(options.body));
    }});
  const first=await rig.api.save(input()),second=await rig.api.save(input({siteId:"camera-b"}));
  const source=await rig.api.loadSource(first.photo);rig.events.length=0;requests.length=0;
  rig.api.subscribeAnalysis(event=>{if(event.photo.photoId===second.photo.photoId && event.analysis.status==="queued")queued.resolve();});
  hold=true;const active=rig.api.analyze(first.photo),activeRejected=assert.rejects(active,{name:"AbortError"});
  await entered.promise;
  const waiting=rig.api.analyze(second.photo),waitingRejected=assert.rejects(waiting,{name:"AbortError"});
  await queued.promise;rig.api.cancelAnalyses();await Promise.all([activeRejected,waitingRejected]);
  assert.equal(requests[0].signal.aborted,true);assert.equal(timers.size,0);
  assert.deepEqual(rig.revoked,[]);assert.equal((await rig.api.listAll()).length,2);
  assert.equal(await(await rig.api.fetchEvidence(first.photo.url)).text(),"synthetic photo");
  assert.equal((await rig.api.snapshot()).running,false);
  const priorEvents=rig.events.length;
  hold=false;await rig.api.analyze(first.photo);
  assert.deepEqual(rig.events.slice(priorEvents).map(event=>event.analysis.status),["queued","running","succeeded"]);
  assert.equal(requests.length,2,"취소한 두 번째 사진은 뒤늦게 AI 요청을 시작하지 않는다");
  const latest=rig.store.values.get(first.photo.photoId).analysis.runId,count=rig.events.length;
  release.resolve();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(rig.events.length,count,"이전 응답은 완료·실패 알림을 추가하지 않는다");
  assert.equal(rig.store.values.get(first.photo.photoId).analysis.runId,latest);
  source.release();assert.deepEqual(rig.revoked,[source.url]);
});

test("외부 신호로 로컬 분석 하나를 취소하면 다음 사진은 이전 응답을 기다리지 않고 분석한다",{timeout:5000},async t=>{
  const entered=deferred(),release=deferred(),signal=new AbortController(),requests=[];let holdNext=false;
  const rig=fixture(t,{fetchImpl:async(url,options)=>{
    requests.push(options);
    if(holdNext){holdNext=false;entered.resolve();await release.promise;}
    return Response.json(await preview(options.body));
  }});
  const first=await rig.api.save(input()),second=await rig.api.save(input({siteId:"camera-b"}));
  requests.length=0;rig.events.length=0;holdNext=true;
  const active=rig.api.analyze(first.photo,{signal:signal.signal}),rejected=assert.rejects(active,{name:"AbortError"});
  await entered.promise;const next=rig.api.analyze(second.photo);
  signal.abort();await rejected;await next;
  assert.equal(requests[0].signal.aborted,true);assert.equal(requests[1].signal.aborted,false);
  assert.equal(rig.events.at(-1).photo.photoId,second.photo.photoId);
  assert.equal(rig.events.at(-1).analysis.status,"succeeded");
  const count=rig.events.length;release.resolve();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(rig.events.length,count);
  const calls=requests.length;
  await assert.rejects(rig.api.analyze(first.photo,{signal:signal.signal}),{name:"AbortError"});
  assert.equal(requests.length,calls);
});

test("로컬 분석 응답 본문을 읽는 중 취소해도 완료 결과를 저장하거나 알리지 않는다",{timeout:5000},async t=>{
  const entered=deferred(),body=deferred();let blockBody=false;
  const rig=fixture(t,{fetchImpl:async(url,options)=>{
    if(!blockBody)return Response.json(await preview(options.body));
    return {ok:true,headers:new Headers(),text:()=>{entered.resolve();return body.promise;}};
  }});
  const saved=await rig.api.save(input());rig.events.length=0;blockBody=true;
  const pending=rig.api.analyze(saved.photo),rejected=assert.rejects(pending,{name:"AbortError"});
  await entered.promise;rig.api.cancelAnalyses();await rejected;
  const count=rig.events.length;
  body.resolve(JSON.stringify(await preview(input().file)));await new Promise(resolve=>setImmediate(resolve));
  assert.equal(rig.events.length,count);assert.equal((await observation(rig.api)).status,"failed");
  assert.equal(rig.store.values.size,1);
});

test("초기화하면 발급한 Blob URL을 해제하고 종료 후 작업을 거절한다",async t=>{
  const rig=fixture(t),saved=await rig.api.save(input()),source=await rig.api.loadSource(saved.photo);
  rig.api.reset();assert.deepEqual(rig.revoked,[source.url]);source.release();assert.equal(rig.revoked.length,1);
  rig.api.destroy();await assert.rejects(rig.api.list("camera-a"),{name:"AbortError"});
});

test("초기화 이전의 늦은 분석 응답은 저장된 사진에 완료 결과를 붙이지 않는다",async t=>{
  const entered=deferred(),release=deferred();
  const rig=fixture(t,{fetchImpl:async(url,options)=>{entered.resolve();await release.promise;return Response.json(await preview(options.body));}});
  const saving=rig.api.save(input());await entered.promise;rig.api.reset();release.resolve();
  await assert.rejects(saving,{name:"AbortError"});
  assert.equal(rig.store.values.size,1);assert.equal((await observation(rig.api)).status,"failed");
  assert.ok(!rig.events.some(event=>event.analysis.status==="succeeded"));
});

test("사진/분석 API를 거치지 않는 일반 근거 파일 요청은 원래 fetch에 전달한다",async t=>{
  const rig=fixture(t,{fetchImpl:async(url)=>new Response(String(url))});
  assert.equal(await(await rig.api.fetchEvidence("./assets/demo/cctv/photo-1.jpg")).text(),"./assets/demo/cctv/photo-1.jpg");
  await assert.rejects(rig.api.fetchEvidence("/api/local-photos/id/content"),error=>error.status===409);
});

test("외부 사진 주소·잘못된 날짜·없는 도로·과대 픽셀은 저장 전에 거절한다",async t=>{
  const rig=fixture(t);
  for(const draft of [input({file:null,sourcePhotoUrl:"https://outside.test/photo.jpg"}),input({capturedAt:"2026-02-30"}),input({roadId:"missing"})])
    await assert.rejects(rig.api.save(draft));
  const huge=fixture(t,{inspect:async()=>({width:10000,height:10000})});await assert.rejects(huge.api.save(input()),/픽셀/);
  assert.equal(rig.store.values.size,0);assert.equal(huge.store.values.size,0);
});

test("IndexedDB 사용 불가를 메모리 저장 성공으로 바꾸지 않는다",async t=>{
  const api=createLocalCctvPhotoApi({indexedDB:null});t.after(()=>api.destroy());
  await assert.rejects(api.ready,/저장/);await assert.rejects(api.save(input()),/저장/);
  assert.match((await api.snapshot()).error,/저장소/);
});

test("촬영 방향을 사진 파일과 함께 기록하고 파일이 바뀌면 다시 입력한 방향만 쓴다(§434)",async t=>{
  const rig=fixture(t),saved=await rig.api.save(input({viewBearingDeg:180}));
  assert.equal(saved.photo.viewBearingDeg,180);assert.match(saved.photo.viewBearingBasis,/로컬 등록/);
  assert.equal(saved.photo.viewBearingSha256,saved.photo.sha256,"방향은 지금 저장한 파일의 것이다");
  const restored=fixture(t,{store:rig.store});await restored.api.ready;
  assert.equal((await restored.api.list("camera-a"))[0].viewBearingDeg,180,"다시 열어도 방향이 남는다");
  const edited=await rig.api.save(input({photoId:saved.photo.photoId,expectedVersion:1,file:null,label:"설명만 수정"}));
  assert.equal(edited.photo.viewBearingDeg,180,"파일을 그대로 두고 방향을 보내지 않으면 기록한 방향을 유지한다");
  const replaced=await rig.api.save(input({photoId:saved.photo.photoId,expectedVersion:2,
    file:new File(["another photo"],"other.jpg",{type:"image/jpeg"})}));
  assert.equal("viewBearingDeg" in replaced.photo,false,"파일을 바꾸면서 방향을 보내지 않으면 이전 방향을 물려받지 않는다");
  const plain=await rig.api.save(input({siteId:"camera-b"}));
  assert.equal("viewBearingDeg" in plain.photo,false,"방향이 없으면 키를 내보내지 않아 배포 원본의 방향 기록을 덮지 않는다");
  for(const bad of [-1,360,Number.NaN,"90"])
    await assert.rejects(rig.api.save(input({siteId:"camera-c",viewBearingDeg:bad})),/촬영 방향/);
});
