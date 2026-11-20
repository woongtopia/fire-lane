import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import { createCaptureRequestClient, captureReportItems, validateCaptureRequest } from './capture-request-client.js';

const ID=`capture-request-${'a'.repeat(32)}`, CAMERA=`CCTV-${'b'.repeat(32)}`, UUID='11111111-1111-4111-8111-111111111111';
const item=()=>({camera_id:CAMERA,direction_id:'gis-cctv-site-1:road-1:north',road_segment_id:'road-1',client_run_id:UUID,
  analysis_status:'pending',photo_id:null,captured_at:null,scene_version:null,analysis_photo_id:null,job_id:null,
  analysis_result_id:null,reason_code:null,reason_message:null});
const round=()=>({capture_request_id:ID,context_id:UUID,executor_tab_id:'tab-demo-1',scenario_id:'scenario-1',
  destination:{lon:126.9,lat:35.1},radius_m:150,camera_ids:[CAMERA],vehicle_profile_id:'vehicle-1',config_id:'config-1',
  status:'pending',version:1,status_path:`/api/v1/capture-requests/${ID}`,items:[],
  created_at:'2026-10-30T00:00:00Z',updated_at:'2026-10-30T00:00:00Z',expires_at:'2026-10-30T00:02:00Z'});
const response=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
const options=()=>({apiBase:'https://firelane.example',token:'test-private-token',delay:async()=>{}});
const unmeasured={capture_ms:null,registration_ms:null,analysis_ms:null};

test('사진별 시간은 공유 계약의 정수 ms 범위만 받고 기존 생략은 미측정으로 읽는다',()=>{
  const contract=JSON.parse(readFileSync(new URL('../../src/contracts/capture_timing.schema.json',import.meta.url),'utf8'));
  assert.deepEqual(Object.keys(contract.properties).sort(),Object.keys(unmeasured).sort());
  const {minimum,maximum,type}=contract.$defs.stage_ms;
  assert.deepEqual(type,['integer','null']);
  const legacy=validateCaptureRequest({...round(),status:'running',items:[item()]}).items[0];
  for(const name of Object.keys(contract.properties)){
    assert.equal(legacy[name],null);
    for(const value of [null,minimum,maximum])assert.equal(captureReportItems([{...item(),[name]:value}])[0][name],value);
    for(const value of [minimum-1,maximum+1,0.5,NaN,Infinity,'1',true]){
      assert.throws(()=>captureReportItems([{...item(),[name]:value}]),{code:'invalid_response'});
      assert.throws(()=>validateCaptureRequest({...round(),status:'running',items:[{...item(),[name]:value}]}),{code:'invalid_response'});
    }
  }
  assert.equal(Object.hasOwn(item(),'capture_ms'),false,'원래 legacy 입력은 바꾸지 않는다');
});

test('실행기의 소수 ms만 전송 경계에서 반올림하고 실패·미측정을 0으로 채우지 않는다',()=>{
  const source={...item(),capture_ms:0.49,registration_ms:12.5,analysis_ms:null};
  const [reported]=captureReportItems([source],{roundTimings:true});
  assert.deepEqual([reported.capture_ms,reported.registration_ms,reported.analysis_ms],[0,13,null]);
  assert.equal(source.registration_ms,12.5);
  for(const value of [-0.1,3600000.1,NaN,Infinity,'1',true])
    assert.throws(()=>captureReportItems([{...item(),capture_ms:value}],{roundTimings:true}),{code:'invalid_response'});
});

test('측정값을 가진 완료 PUT은 응답 유실 뒤에도 같은 값·키로 재전송하고 legacy null 응답도 읽는다',async()=>{
  const {success}=outcomeItems(),measured={...success,capture_ms:5,registration_ms:110,analysis_ms:11},calls=[];
  const client=createCaptureRequestClient({...options(),fetcher:async(_url,init)=>{
    calls.push(init);if(calls.length===1)throw new Error('response lost');
    const body=JSON.parse(init.body);return response({...round(),status:body.status,version:2,items:body.items});
  }});
  const result=await client.update(ID,{expected_version:1,executor_tab_id:'tab-demo-1',status:'completed',items:[measured]},
    {idempotencyKey:UUID});
  assert.equal(calls[0].body,calls[1].body);assert.equal(calls[0].headers['Idempotency-Key'],calls[1].headers['Idempotency-Key']);
  assert.deepEqual(result.items,[measured]);client.dispose();
  const legacyCalls=[],legacy=createCaptureRequestClient({...options(),fetcher:async(_url,init)=>{
    legacyCalls.push(JSON.parse(init.body));return response({...round(),status:'running',version:2,items:[item()]});
  }});
  await legacy.update(ID,{expected_version:1,executor_tab_id:'tab-demo-1',status:'running',items:[item()]},{idempotencyKey:UUID});
  assert.deepEqual(legacyCalls[0].items[0],{...item(),...unmeasured});legacy.dispose();
});

test('공통 API 목록 조회는 simulation 헤더·지정 탭·페이지를 사용하고 URL 응답을 따라가지 않는다',async()=>{
  const calls=[];
  const client=createCaptureRequestClient({...options(),fetcher:async(url,init)=>{calls.push({url,init});return response({items:[round()],next_cursor:null});}});
  const result=await client.list({executorTabId:'tab-demo-1',cursor:'page+2/='});
  assert.equal(result.items[0].capture_request_id,ID);
  const url=new URL(calls[0].url);
  assert.equal(url.pathname,'/api/v1/capture-requests');assert.equal(url.searchParams.get('cursor'),'page+2/=');
  assert.equal(calls[0].init.headers.Authorization,'Bearer test-private-token');
  assert.equal(calls[0].init.headers['X-Dataset-Id'],'simulation');
  assert.equal(calls[0].init.redirect,'error');assert.equal(calls[0].init.credentials,'omit');
  client.dispose();
});

test('팀 사이트 로그인은 토큰 없이 같은 출처의 회차 목록·조회·보고에 쿠키를 사용한다',async()=>{
  for(const token of [undefined,null,'']) {
    const calls=[],pageUrl='https://firelane.example/scene3d/integrated/';
    const client=createCaptureRequestClient({apiBase:'/api/v1',pageUrl,token,fetcher:async(url,init)=>{
      calls.push({url,init});
      if(init.method==='PUT')return response({...round(),version:2,status:'running',items:[item()]});
      return response(new URL(url).search?{items:[round()],next_cursor:null}:round());
    }});
    assert.equal((await client.list({executorTabId:'tab-demo-1'})).items[0].capture_request_id,ID);
    assert.equal((await client.get(ID)).capture_request_id,ID);
    assert.equal((await client.update(ID,{expected_version:1,executor_tab_id:'tab-demo-1',status:'running',items:[item()]},
      {idempotencyKey:UUID})).version,2);
    assert.deepEqual(calls.map(call=>call.init.method),['GET','GET','PUT']);
    for(const {url,init} of calls) {
      assert.equal(new URL(url).origin,new URL(pageUrl).origin);
      assert.equal(init.credentials,'same-origin');assert.equal(init.redirect,'error');
      assert.equal(Object.hasOwn(init.headers,'Authorization'),false);
      assert.equal(init.headers['X-Dataset-Id'],'simulation');
    }
    assert.equal(calls[2].init.headers['Idempotency-Key'],UUID);
    client.dispose();
  }
});

test('로그인 만료는 재로그인을 안내하며 재시도는 같은 PUT 본문과 키를 사용한다',async()=>{
  const calls=[],body={expected_version:1,executor_tab_id:'tab-demo-1',status:'running',items:[item()]};
  const client=createCaptureRequestClient({apiBase:'/api/v1',pageUrl:'https://firelane.example/scene3d/',fetcher:async(url,init)=>{
    calls.push({url,init});
    return calls.length===1?response({error:{message:'private-session-detail'}},401)
      :response({...round(),version:2,status:'running',items:[item()]});
  }});
  await assert.rejects(client.update(ID,body,{idempotencyKey:UUID}),error=>
    error.http_status===401 && /다시 로그인/.test(error.message) && !error.message.includes('private-session-detail'));
  assert.equal(calls.length,1,'인증 실패를 자동 재시도하지 않는다');
  assert.equal((await client.update(ID,body,{idempotencyKey:UUID})).version,2);
  assert.equal(calls[0].init.body,calls[1].init.body);
  assert.equal(calls[0].init.headers['Idempotency-Key'],calls[1].init.headers['Idempotency-Key']);
  assert.ok(calls.every(call=>call.init.credentials==='same-origin' && !Object.hasOwn(call.init.headers,'Authorization')));
  client.dispose();
});

test('다른 출처와 출처를 확인할 수 없는 화면에는 로그인 쿠키 요청을 만들지 않는다',()=>{
  let calls=0;
  for(const [pageUrl,message] of [['https://other.example/scene3d/',/다른 주소의 API는 로그인 세션/],
    ['not-a-url',/API 서버 주소/],[undefined,/다른 주소의 API는 로그인 세션/]]) {
    assert.throws(()=>createCaptureRequestClient({apiBase:'https://firelane.example/api/v1',pageUrl,
      fetcher:async()=>{calls++;return response(round());}}),message);
  }
  assert.equal(calls,0);
});

test('명시적 토큰은 로그인 쿠키와 섞지 않으며 잘못된 토큰은 세션 인증으로 바꾸지 않는다',async()=>{
  const pageUrl='https://firelane.example/scene3d/',calls=[];
  for(const token of [' ',42,'bad\ntoken']) {
    assert.throws(()=>createCaptureRequestClient({...options(),pageUrl,token}),/인증 토큰/);
  }
  const client=createCaptureRequestClient({...options(),pageUrl,fetcher:async(_url,init)=>{calls.push(init);return response(round());}});
  await client.get(ID);
  assert.equal(calls[0].credentials,'omit');assert.equal(calls[0].headers.Authorization,'Bearer test-private-token');
  client.dispose();
});

test('PUT 응답 유실·503 재전송은 같은 키와 본문이며 UI 필드를 보내지 않는다',async()=>{
  const calls=[],body={expected_version:1,executor_tab_id:'tab-demo-1',status:'running',items:[{...item(),status:'pending',site_id:'local',
    publication_reason_code:'same_frame'}]};
  const client=createCaptureRequestClient({...options(),fetcher:async(url,init)=>{
    calls.push({url,init});if(calls.length===1)throw new TypeError('secret-network-detail test-private-token');
    if(calls.length===2)return response({},503);
    return response({...round(),version:2,status:'running',items:[item()]});
  }});
  const result=await client.update(ID,body,{idempotencyKey:UUID});
  assert.equal(result.version,2);assert.equal(calls.length,3);
  assert.equal(new Set(calls.map(call=>call.init.body)).size,1);
  assert.ok(calls.every(call=>call.init.headers['Idempotency-Key']===UUID));
  assert.equal(Object.hasOwn(JSON.parse(calls[0].init.body).items[0],'site_id'),false);
  assert.equal(Object.hasOwn(JSON.parse(calls[0].init.body).items[0],'publication_reason_code'),false);
  assert.equal(body.items[0].publication_reason_code,'same_frame');
  assert.equal(body.items[0].site_id,'local');client.dispose();
});

test('서버의 촬영시각 UTC 표기 정규화는 동일한 사진 기록으로 받아들인다',async()=>{
  const saved={...item(),photo_id:'photo-1',captured_at:'2026-10-30T00:00:00.000Z',scene_version:'scene-1'};
  const client=createCaptureRequestClient({...options(),fetcher:async()=>response({...round(),version:3,status:'running',
    items:[{...saved,captured_at:'2026-10-30T00:00:00+00:00'}]})});
  assert.equal((await client.update(ID,{expected_version:2,executor_tab_id:'tab-demo-1',status:'running',items:[saved]},
    {idempotencyKey:UUID})).version,3);client.dispose();
});

for(const status of [401,403,404,409,422])test(`HTTP ${status}는 자동 재시도하지 않고 안전한 사유만 반환한다`,async()=>{
  let calls=0;const client=createCaptureRequestClient({...options(),fetcher:async()=>{calls++;return response({error:{message:'test-private-token /secrets/path'}},status);}});
  await assert.rejects(client.get(ID),error=>error.http_status===status && !error.message.includes('test-private-token') && !error.message.includes('/secrets'));
  assert.equal(calls,1);client.dispose();
});

test('서버 응답의 다른 탭·누락 필드·완료 위장·반복 방향을 거부한다',async()=>{
  const variants=[{...round(),executor_tab_id:'other'}, {...round(),context_id:'not-uuid'},
    {...round(),status_path:'https://wrong.example'}, {...round(),expires_at:null},
    {...round(),status:'completed',items:[item()]}, {...round(),status:'running',items:[item(),item()]}];
  for(const value of variants) {
    const client=createCaptureRequestClient({...options(),fetcher:async()=>response({items:[value],next_cursor:null})});
    await assert.rejects(client.list({executorTabId:'tab-demo-1'}),{code:'invalid_response'});client.dispose();
  }
});

test('요청 도로 목록은 생략·null인 기존 회차와 유효한 목록을 구분해 보존한다',()=>{
  const legacy=round();
  assert.equal(Object.hasOwn(validateCaptureRequest(legacy),'road_segment_ids'),false);
  assert.equal(validateCaptureRequest({...legacy,road_segment_ids:null}).road_segment_ids,null);
  const source={...legacy,road_segment_ids:['road-2','road-1']};
  const validated=validateCaptureRequest(source);
  assert.deepEqual(validated.road_segment_ids,['road-2','road-1']);
  validated.road_segment_ids.push('road-3');
  assert.deepEqual(source.road_segment_ids,['road-2','road-1']);
});

test('잘못된 요청 도로 목록을 전체 촬영으로 바꾸지 않고 API 응답 오류로 거부한다',async()=>{
  for(const roadIds of [[],['road-1','road-1'],[''],[' '],[' road-1'],['road-1\n'],[null],[42],'road-1',{},
    ['r'.repeat(201)],Array.from({length:501},(_,i)=>`road-${i}`)]) {
    const client=createCaptureRequestClient({...options(),fetcher:async()=>response({...round(),road_segment_ids:roadIds})});
    await assert.rejects(client.get(ID),{code:'invalid_response'});
    client.dispose();
  }
});

test('회차의 비어 있지 않은 항목 도로는 요청 목록에 포함돼야 한다',async()=>{
  const outside={...round(),status:'running',road_segment_ids:['road-2'],items:[item()]};
  assert.throws(()=>validateCaptureRequest(outside),{code:'invalid_response'});
  assert.equal(validateCaptureRequest({...outside,road_segment_ids:['road-1']}).items[0].road_segment_id,'road-1');
  const missing={...item(),direction_id:null,road_segment_id:null,analysis_status:'failed',
    reason_code:'no_requested_road',reason_message:'요청한 도로를 촬영하는 방향이 없습니다.'};
  const failed=validateCaptureRequest({...outside,status:'failed',items:[missing]});
  assert.equal(failed.items[0].reason_code,'no_requested_road');
  for(const method of ['list','update']) {
    const client=createCaptureRequestClient({...options(),fetcher:async()=>response(method==='list'
      ?{items:[{...round(),road_segment_ids:[]}],next_cursor:null}:{...outside,version:2})});
    const call=method==='list'?client.list({executorTabId:'tab-demo-1'}):client.update(ID,
      {expected_version:1,executor_tab_id:'tab-demo-1',status:'running',items:[item()]},{idempotencyKey:UUID});
    await assert.rejects(call,{code:'invalid_response'});client.dispose();
  }
});

test('등록 사진만 있는 항목은 분석 완료로 보고할 수 없고 실패에는 사유가 필요하다',()=>{
  assert.throws(()=>captureReportItems([{...item(),analysis_status:'succeeded',photo_id:'photo-1'}]));
  assert.throws(()=>captureReportItems([{...item(),analysis_status:'failed'}]));
  assert.throws(()=>captureReportItems([{...item(),direction_id:null}]));
  const missing={...item(),direction_id:null,road_segment_id:null,analysis_status:'failed',reason_code:'CAMERA_NOT_FOUND',reason_message:'지점을 찾지 못했습니다.'};
  assert.equal(captureReportItems([missing])[0].analysis_status,'failed');
});

test('정상 통행불가 red의 분석 성공은 회차 성공으로 표현할 수 있다',()=>{
  const success={...item(),analysis_status:'succeeded',photo_id:'p1',captured_at:'2026-10-30T00:00:00Z',scene_version:'scene-1',
    job_id:'j1',analysis_photo_id:'p1',analysis_result_id:'r1',color:'red',publication_reason_code:'frame_unchanged'};
  const validated=validateCaptureRequest({...round(),status:'completed',version:4,items:[success]});
  assert.equal(validated.items[0].analysis_status,'succeeded');assert.equal(Object.hasOwn(validated.items[0],'color'),false);
  const [reported]=captureReportItems([success]);
  assert.equal(Object.hasOwn(reported,'publication_reason_code'),false);
  assert.equal(reported.analysis_status,'succeeded');assert.equal(reported.analysis_photo_id,'p1');
  assert.equal(success.publication_reason_code,'frame_unchanged');
});

test('PUT 응답이 잘못된 버전 또는 사진을 반환하면 진행하지 않는다',async()=>{
  for(const value of [{...round(),status:'running',version:7,items:[item()]},
    {...round(),status:'running',version:2,items:[{...item(),road_segment_id:'wrong'}]}]) {
    const client=createCaptureRequestClient({...options(),fetcher:async()=>response(value)});
    await assert.rejects(client.update(ID,{expected_version:1,executor_tab_id:'tab-demo-1',status:'running',items:[item()]},{idempotencyKey:UUID}),{code:'invalid_response'});
    client.dispose();
  }
});

test('타임아웃과 연결 해제는 토큰을 출력하지 않으며 늦은 응답을 사용하지 않는다',async()=>{
  const client=createCaptureRequestClient({...options(),retries:0,timeoutMs:5,fetcher:async(_url,{signal})=>new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>reject(new DOMException('private-test-token','AbortError')),{once:true});
  })});
  await assert.rejects(client.get(ID),{code:'timeout'});client.dispose();
  await assert.rejects(client.get(ID),{code:'disposed'});
});

test('호출 전 취소된 요청은 HTTP를 보내지 않는다',async()=>{
  let calls=0;const client=createCaptureRequestClient({...options(),fetcher:async()=>{calls++;return response(round());}});
  const controller=new AbortController();controller.abort();
  await assert.rejects(client.get(ID,{signal:controller.signal}),{code:'aborted'});assert.equal(calls,0);client.dispose();
});

test('fetch가 AbortSignal을 무시하거나 응답 본문이 멈춰도 시간 제한으로 종료한다',async()=>{
  for(const fetcher of [async()=>new Promise(()=>{}),async()=>({status:200,text:()=>new Promise(()=>{})})]) {
    const client=createCaptureRequestClient({...options(),fetcher,retries:0,timeoutMs:5});
    await assert.rejects(client.get(ID),{code:'timeout'});client.dispose();
  }
});


function outcomeItems(status='succeeded') {
  const success={...item(),analysis_status:status,photo_id:'photo-1',captured_at:'2026-10-30T00:00:00Z',
    scene_version:'scene-1',job_id:'job-1',analysis_photo_id:status==='reused'?'prior-photo':'photo-1',analysis_result_id:'result-1'};
  const skip={...item(),camera_id:`CCTV-${'d'.repeat(32)}`,direction_id:null,road_segment_id:null,
    client_run_id:'22222222-2222-4222-8222-222222222222',
    analysis_status:'failed',reason_code:'no_requested_road',reason_message:'요청 도로를 찍는 방향 없음'};
  return {success,skip,source:{...round(),camera_ids:[success.camera_id,skip.camera_id]}};
}

for(const status of ['succeeded','reused'])test(`${status}와 요청 도로 건너뜀이 섞인 completed 응답을 보존한다`,()=>{
  const {success,skip,source}=outcomeItems(status);
  const result=validateCaptureRequest({...source,status:'completed',items:[success,skip]});
  assert.deepEqual(result.items,[{...success,...unmeasured},{...skip,...unmeasured}]);
  for(const wrong of ['partial','failed'])assert.throws(()=>validateCaptureRequest({...source,status:wrong,items:[success,skip]}),{code:'invalid_response'});
});

test('건너뜀만 있거나 실제 실패가 섞이면 성공한 실제 대상 수로 종료 상태를 검사한다',()=>{
  const {success,skip}=outcomeItems();
  for(const reason_code of ['capture_mapping_unavailable','capture_failed','width_unavailable','no_requested_road']) {
    const failure={...item(),direction_id:reason_code==='capture_mapping_unavailable'?null:'site:road-2:north',
      road_segment_id:reason_code==='capture_mapping_unavailable'?null:'road-2',
      camera_id:`CCTV-${'c'.repeat(32)}`,client_run_id:'33333333-3333-4333-8333-333333333333',analysis_status:'failed',reason_code};
    const source={...round(),camera_ids:[success.camera_id,failure.camera_id,skip.camera_id]};
    assert.equal(validateCaptureRequest({...source,status:'partial',items:[success,failure,skip]}).status,'partial');
    assert.throws(()=>validateCaptureRequest({...source,status:'completed',items:[success,failure,skip]}),{code:'invalid_response'});
    assert.equal(validateCaptureRequest({...source,camera_ids:[failure.camera_id,skip.camera_id],
      status:'failed',items:[failure,skip]}).status,'failed');
  }
  const skippedRound={...round(),camera_ids:[skip.camera_id],items:[skip]};
  assert.equal(validateCaptureRequest({...skippedRound,status:'failed'}).status,'failed');
  assert.throws(()=>validateCaptureRequest({...skippedRound,status:'completed'}),{code:'invalid_response'});
});

test('건너뜀은 pending 종료 금지와 취소·만료 상태를 바꾸지 않는다',()=>{
  const {success,skip,source}=outcomeItems();
  const pending={...item(),reason_code:'no_requested_road'};
  for(const status of ['completed','partial','failed']) {
    assert.throws(()=>validateCaptureRequest({...source,status,items:[pending,skip]}),{code:'invalid_response'});
    assert.throws(()=>validateCaptureRequest({...round(),camera_ids:[skip.camera_id],status,
      items:[{...skip,analysis_status:'pending'}]}),{code:'invalid_response'});
  }
  for(const status of ['running','cancelled','expired']) {
    assert.equal(validateCaptureRequest({...source,status,items:[pending,skip]}).status,status);
  }
  assert.throws(()=>validateCaptureRequest({...source,camera_ids:[...source.camera_ids,`CCTV-${'c'.repeat(32)}`],
    status:'completed',items:[success,skip]}),{code:'invalid_response'});
});
