import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutomaticCapture } from './automatic-capture.js';
import { createPhotoRegistration, createAnalysisRun } from '../cctv/analysis-api.js';
import { createCctvFaultSimulation } from '../cctv/fault-simulation.js';
import { createTrialState } from '../vehicles/playground/state.js';
import { syntheticTrialRoad } from '../fixtures/trial-road.js';
import { describeWeather } from '../weather/weather.js';
import { ROAD_SIDE_WALL_SPEC } from '../gis/roadside-walls.js';

const CAMERA_ID = `CCTV-${'1'.repeat(32)}`, SITE_ID = 'gis-cctv-site-1';
const tick = () => new Promise(resolve => setImmediate(resolve));
const request = () => ({capture_request_id:'capture-one',context_id:'context-one',scenario_id:'scenario-one',camera_ids:[CAMERA_ID]});
const settings = () => ({apiBase:'https://api.example.test',token:'private-test-token',configId:'cfg-segformer-b2-corridor-v1',
  vehicleProfileId:'vehicle-one',privacyReviewRef:'simulation-test',sceneVersion:'scene-one',
  expectedOutcome:'normal',expectedBasis:'합성 장면의 사전 기대 결과',expectedFreeWidthM:null});

test('자동 운영 미설정은 기존 촬영·등록 흐름을 쓰고 예상 정상값을 기록하지 않는다',async()=>{
  const f=fixture();
  const config={...settings(),expectationMode:'unassessed',expectedOutcome:null,expectedBasis:null};
  assert.equal((await f.controller.start(request(),config)).status,'completed');
  assert.equal(f.frames.length,2);
  for(const registration of f.registrations) {
    assert.equal(registration.input.manifest.expected_result.scenario,null);
    assert.equal(registration.input.manifest.expected_result.declared_before_analysis,false);
  }
  const invalid=fixture();
  assert.throws(()=>invalid.controller.start(request(),{...config,expectedFreeWidthM:4}));
  assert.equal(invalid.frames.length,0);
});
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve=done; });
  return {promise,resolve};
}

// 배치·날씨·장애 및 metadata 생성은 실제 모듈을 쓴다. GPU·HTTP만 주입하며 현장/서버 검증은 아니다.
function fixture({renderFrame,createRegistration,createAnalysis,canStart=()=>true,roadsideWalls=null,pageUrl,directionCount=2}={}) {
  const bounds=[-40,-40,40,40], road=(id,width)=>({...syntheticTrialRoad(bounds)[0],id,
    source_id:id,source_id_field:'seg_uid',source_path:'roads.geojson',
    source_properties:{seg_uid:id,width_min_m:width,verdict:width===null?'unknown':'passable'}});
  const site={kind:'SYNTHETIC_FIXTURE',version:1,bounds,frame:{units:'m'},buildings:[],
    roads:[road('road-a',4),road('road-b',null)],sources:[{role:'roads',path:'roads.geojson',sha256:'a'.repeat(64)}]};
  const state=createTrialState({site,profile:{dimensions_m:{length:4.485,body_width:1.855,mirror_width:2.1,height:1.635}}});
  const obstacle=state.addObstacle([0,0],2).record;
  const camera={id:SITE_ID,source_feature_index:1,source_properties:{cctv_site_id:CAMERA_ID}};
  const cameraData={cameras:[camera],site_sha256:'b'.repeat(64)};
  const directions=Array.from({length:directionCount},(_,index)=>{
    const id=index%2?'road-b':'road-a',name=index<2?(index?'south':'north'):`direction-${index}`;
    return {id:`${SITE_ID}:${id}:${name}`,source_road_ids:[id],heading_deg:index*180};
  });
  const roadSites=new Map([[SITE_ID,{directions}]]), cameraOptions=new Map(directions.map((direction,index)=>
    [direction.id,{camera,direction,number:4,directionNumber:index+1}]));
  const preview={siteId:'previous-site',directionId:'previous-direction',position:[10,5,-2]};
  const beforePreview=structuredClone(preview), selections=[], frames=[], registrations=[], analyses=[], busy=[], changes=[], phases=[], frameSessions=[];
  let weather=describeWeather({mode:'rain',strength:0.5,phase_s:2}), snapshots=0;
  const display={
    getCapture(siteId,directionId) {
      selections.push({siteId,directionId});
      const direction=directions.find(item=>item.id===directionId);
      return {siteId,directionId,settingsStatus:'TRIAL_NOT_FIELD_VERIFIED',
        config:{position:[1,2],height_m:5,heading_deg:direction.heading_deg},
        pose:{position:[1,5,-2],forward:[1,0,0]},camera:{name:directionId}};
    },
    select(){assert.fail('자동 촬영은 미리보기 선택을 바꾸지 않는다');},
    getSelectedCapture(){assert.fail('자동 촬영은 현재 미리보기 방향에 의존하지 않는다');},
  };
  const faultSimulation=createCctvFaultSimulation();
  const controller=createAutomaticCapture({THREE:{},display,site,cameraData,roadSites,cameraOptions,
    state:{snapshot(){snapshots++;return state.snapshot();}},faultSimulation,appearanceRevision:'test-surface',pageUrl,
    view:{renderer:{},scene:{},getGisAppearance:()=> 'realistic',getLightingSnapshot:()=>undefined,
      getRoadsideWalls:()=>roadsideWalls,
      setWeatherPhase:(phase,options)=>phases.push({phase,options})},getWeather:()=>weather,canStart,
    now:()=> '2026-10-29T03:00:00.000Z',onBusy:value=>busy.push(value),onChange:value=>changes.push(value),
    createFrameSession:()=>{
      const session={disposeCalls:0,dispose(){this.disposeCalls++;}};
      frameSessions.push(session);return session;
    },
    renderFrame:async options=>{
      frames.push(options);
      return renderFrame?renderFrame(options,frames.length):{blob:new Blob(['synthetic PNG'],{type:'image/png'})};
    },
    createRegistration:options=>{
      registrations.push(options);
      if(createRegistration)return createRegistration(options,registrations.length);
      const finish=async()=>{const result={status:'registered',photo_id:`photo-${registrations.length}`};
        options.onChange(result);return result;};
      return {start:finish,retry:finish,stop(){},dispose(){}};
    },
    createAnalysis:options=>{
      analyses.push(options);
      if(!createAnalysis)assert.fail('분석 실행기를 지정해야 합니다.');
      return createAnalysis(options,analyses.length);
    },
  });
  return {controller,state,obstacle,directions,preview,beforePreview,selections,frames,registrations,analyses,busy,changes,phases,frameSessions,
    faultSimulation,snapshots:()=>snapshots,changeWeather:value=>{weather=value;}};
}

test('목록의 모든 방향을 선택 변경 없이 RGB로 촬영하고 기존 사진 등록 입력을 만든다',async()=>{
  const f=fixture(), result=await f.controller.start(request(),settings());
  assert.equal(result.status,'completed');
  assert.deepEqual(result.items.map(item=>item.photo_id),['photo-1','photo-2']);
  assert.deepEqual(f.selections.map(item=>item.directionId),f.directions.map(item=>item.id));
  assert.deepEqual(f.preview,f.beforePreview);
  assert.deepEqual(f.busy,[true,false]);
  assert.ok(f.frames.every(frame=>frame.includeRoadMask===false));
  for(const [index,registration] of f.registrations.entries()) {
    assert.equal(registration.apiBase,'https://api.example.test/api/v1');
    assert.equal(registration.input.metadata.camera_id,CAMERA_ID);
    assert.equal(registration.input.metadata.road_segment_id,index?'road-b':'road-a');
    assert.equal(registration.input.metadata.scenario_id,'scenario-one');
    assert.equal(registration.input.metadata.scene_version,'scene-one');
    assert.equal(registration.input.manifest.capture.camera.direction_number,index+1);
    assert.equal(registration.input.manifest.capture.camera.direction_id,f.directions[index].id);
    assert.deepEqual(registration.input.analysis,{config_id:'cfg-segformer-b2-corridor-v1',vehicle_profile_id:'vehicle-one'});
    assert.equal(registration.input.manifest.capture.validation.ai_analysis,'NOT_RUN');
    assert.equal(Object.hasOwn(registration.input.manifest.capture,'road_mask'),false);
    assert.equal(JSON.stringify(registration.input).includes('private-test-token'),false);
  }
  assert.equal(f.registrations[1].input.manifest.road.source_properties.width_min_m,null);
  assert.equal(f.snapshots(),1);
});

test('비동기 촬영 중 장면·날씨·장애 설정이 달라져도 회차 시작 조건을 보존한다',async()=>{
  const roadsideWalls=structuredClone(ROAD_SIDE_WALL_SPEC);
  const pendingFrame=deferred(), f=fixture({roadsideWalls,renderFrame:(_,index)=>index===1?pendingFrame.promise:
    {blob:new Blob(['second PNG'],{type:'image/png'})}});
  const before=f.state.snapshot(), run=f.controller.start(request(),settings());
  await tick();
  assert.equal(f.frames.length,1);assert.equal(f.busy.at(-1),true);
  assert.equal(f.state.move(f.obstacle.id,[10,0]).ok,true);
  f.changeWeather(describeWeather({mode:'snow',strength:1,phase_s:8}));
  roadsideWalls.height_m=2;
  f.faultSimulation.set(SITE_ID,f.directions[1].id,'camera_offline');
  pendingFrame.resolve({blob:new Blob(['first PNG'],{type:'image/png'})});
  assert.equal((await run).status,'completed');
  for(const {input} of f.registrations) {
    assert.deepEqual(input.manifest.capture.placement_snapshot,before);
    assert.equal(input.manifest.capture.weather.mode,'rain');
    assert.equal(input.manifest.capture.weather.strength,0.5);
    assert.equal(input.manifest.capture.weather.phase_s,2);
    assert.equal(input.manifest.capture.fault_simulation.mode,'normal');
    assert.deepEqual(input.manifest.capture.scene.roadside_walls,ROAD_SIDE_WALL_SPEC);
  }
  assert.ok(f.frames.every(frame=>frame.weather.mode==='rain' && frame.weather.phase_s===2));
  assert.ok(f.phases.every(item=>item.phase===2 && item.options.renderFrame===false));
  assert.deepEqual(f.busy,[true,false]);
});

test('회차의 모든 촬영은 하나의 GPU 세션을 쓰고 중복 요청은 새 세션을 만들지 않는다',async()=>{
  const pending=deferred(), f=fixture({renderFrame:(_options,index)=>index===1?pending.promise:
    {blob:new Blob([`PNG-${index}`],{type:'image/png'})}});
  const run=f.controller.start(request(),settings());await tick();
  const duplicate=f.controller.start(request(),settings());
  assert.equal(f.frameSessions.length,1);assert.equal(f.frameSessions[0].disposeCalls,0);
  pending.resolve({blob:new Blob(['first PNG'],{type:'image/png'})});
  assert.equal((await run).status,'completed');assert.equal((await duplicate).status,'completed');
  assert.equal(f.frames.length,2);
  assert.ok(f.frames.every(frame=>frame.captureSession===f.frameSessions[0]));
  assert.equal(f.frameSessions[0].disposeCalls,1);
  await f.controller.start({...request(),capture_request_id:'capture-next'},settings());
  assert.equal(f.frameSessions.length,2);
  assert.ok(f.frames.slice(2).every(frame=>frame.captureSession===f.frameSessions[1]));
  f.controller.stop();f.controller.dispose();f.controller.dispose();
  assert.deepEqual(f.frameSessions.map(session=>session.disposeCalls),[1,1]);
});

test('방향별 촬영 실패와 전체 실패도 회차 GPU 세션을 한 번 정리한다',async()=>{
  for(const failAll of [false,true]) {
    const f=fixture({renderFrame:(_options,index)=>{
      if(failAll || index===1)throw new Error('합성 GPU 읽기 실패');
      return {blob:new Blob(['remaining PNG'],{type:'image/png'})};
    }});
    const result=await f.controller.start(request(),settings());
    assert.equal(result.status,failAll?'failed':'partial_failed');
    assert.equal(f.frameSessions.length,1);
    assert.equal(f.frameSessions[0].disposeCalls,1);
    assert.deepEqual(f.busy,[true,false]);
    f.controller.dispose();assert.equal(f.frameSessions[0].disposeCalls,1);
  }
});

test('중지한 회차의 늦은 PNG는 새 회차의 세션과 사진을 건드리지 않는다',async()=>{
  const oldFrame=deferred(), newFrame=deferred(), f=fixture({renderFrame:(_options,index)=>
    index===1?oldFrame.promise:index===2?newFrame.promise:{blob:new Blob(['next PNG'],{type:'image/png'})}});
  const oldRun=f.controller.start(request(),settings());await tick();
  f.controller.stop();
  assert.equal(f.frameSessions[0].disposeCalls,1);
  const newRun=f.controller.start({...request(),capture_request_id:'capture-next'},settings());await tick();
  assert.equal(f.frameSessions.length,2);assert.equal(f.frameSessions[1].disposeCalls,0);
  oldFrame.resolve({blob:new Blob(['cancelled PNG'],{type:'image/png'})});await oldRun;await tick();
  assert.equal(f.registrations.length,0);assert.equal(f.frameSessions[1].disposeCalls,0);
  newFrame.resolve({blob:new Blob(['current PNG'],{type:'image/png'})});
  assert.equal((await newRun).status,'completed');
  assert.equal(f.registrations.length,2);
  assert.equal(await f.registrations[0].input.blob.text(),'current PNG');
  assert.deepEqual(f.frameSessions.map(session=>session.disposeCalls),[1,1]);
});

test('실제 등록 클라이언트로 사진마다 POST photos만 전송하고 분석 API는 호출하지 않는다',async()=>{
  const requests=[];
  const f=fixture({createRegistration:options=>createPhotoRegistration({...options,fetcher:async request=>{
    requests.push(request.clone());
    assert.equal(new URL(request.url).pathname,'/api/v1/photos');
    const fields=await request.formData();
    const metadata=JSON.parse(fields.get('metadata'));
    return new Response(JSON.stringify({...metadata,photo_id:`photo-${requests.length}`,storage_status:'available'}),
      {status:201,headers:{'Content-Type':'application/json'}});
  }})});
  const result=await f.controller.start(request(),settings());
  assert.equal(result.status,'completed');assert.equal(requests.length,2);
  assert.ok(requests.every(item=>item.method==='POST' && new URL(item.url).pathname==='/api/v1/photos'));
  assert.notEqual(requests[0].headers.get('Idempotency-Key'),requests[1].headers.get('Idempotency-Key'));
  assert.ok(requests.every(item=>item.headers.get('X-Dataset-Id')==='simulation'));
  assert.ok(requests.every(item=>item.credentials==='omit'
    && item.headers.get('Authorization')==='Bearer private-test-token'));
  assert.deepEqual(result.items.map(item=>item.photo_id),['photo-1','photo-2']);
  assert.deepEqual(f.busy,[true,false]);
});

test('같은 출처 로그인 세션으로 자동 촬영을 등록하고 만료 후 같은 사진으로 재시도한다',async()=>{
  const pageUrl='https://team.example.test/scene3d/integrated/';
  for(const token of ['',null,undefined]) {
    const requests=[];
    const f=fixture({pageUrl,createRegistration:options=>createPhotoRegistration({...options,fetcher:async request=>{
      requests.push(request.clone());
      if(requests.length===1)return new Response(JSON.stringify({error:{code:'unauthorized'}}),
        {status:401,headers:{'Content-Type':'application/json'}});
      const metadata=JSON.parse((await request.formData()).get('metadata'));
      return new Response(JSON.stringify({...metadata,photo_id:`photo-${requests.length}`,storage_status:'available'}),
        {status:201,headers:{'Content-Type':'application/json'}});
    }})});
    const paused=await f.controller.start(request(),{...settings(),apiBase:'/api/v1',token});
    assert.equal(paused.status,'paused');
    assert.equal(f.frames.length,1);
    const completed=await f.controller.retry();
    assert.equal(completed.status,'completed');
    assert.equal(f.frames.length,2,'재로그인 후 같은 사진을 재전송하고 다음 방향만 새로 촬영한다');
    assert.equal(requests.length,3);
    assert.ok(requests.every(item=>item.url==='https://team.example.test/api/v1/photos'
      && item.credentials==='same-origin' && !item.headers.has('Authorization')));
    assert.equal(requests[0].headers.get('Idempotency-Key'),requests[1].headers.get('Idempotency-Key'));
    assert.equal(await requests[0].text(),await requests[1].text());
    f.controller.dispose();
  }
});

test('외부 API나 확인할 수 없는 출처에 로그인 세션을 보내지 않는다',()=>{
  for(const pageUrl of ['https://team.example.test/scene3d/integrated/',undefined]) {
    const f=fixture({pageUrl});
    assert.throws(()=>f.controller.start(request(),{...settings(),token:''}));
    assert.equal(f.frames.length,0);
    assert.equal(f.registrations.length,0);
    assert.equal(f.snapshots(),0);
    f.controller.dispose();
  }
});

test('토큰·기대 결과·근거 누락과 편집 중 실행을 촬영 전에 거부한다',()=>{
  for(const patch of [{token:''},{token:'bad token'},{expectedOutcome:''},{expectedBasis:''},
    {configId:''},{vehicleProfileId:''},{privacyReviewRef:''}]) {
    const f=fixture();
    assert.throws(()=>f.controller.start(request(),{...settings(),...patch}));
    assert.equal(f.frames.length,0);assert.equal(f.registrations.length,0);assert.equal(f.snapshots(),0);
    assert.deepEqual(f.busy,[]);
  }
  const f=fixture({canStart:()=>false});
  assert.throws(()=>f.controller.start(request(),settings()),/편집·촬영/);
  assert.equal(f.snapshots(),0);assert.deepEqual(f.busy,[]);
});

test('외부 설정의 road와 capture가 실제 촬영 방향·PNG·metadata를 바꾸지 못한다',async()=>{
  const baseline=fixture();await baseline.controller.start(request(),settings());
  const suppliedCapture={filename:'injected.png',blob:new Blob(['injected PNG'],{type:'image/png'}),
    metadata:structuredClone(baseline.registrations[0].input.manifest.capture)};
  suppliedCapture.metadata.camera.cctv_site_id=`CCTV-${'2'.repeat(32)}`;
  suppliedCapture.metadata.camera.config.height_m=99;
  suppliedCapture.metadata.camera.direction_id=`${SITE_ID}:injected-road:north`;
  const suppliedRoad={id:'injected-road',source_id:'injected-road',source_id_field:'seg_uid',source_path:'roads.geojson',
    source_properties:{seg_uid:'injected-road',width_min_m:99}};
  const f=fixture(), result=await f.controller.start(request(),{...settings(),road:suppliedRoad,capture:suppliedCapture});
  assert.equal(result.status,'completed');assert.equal(f.frames.length,2);
  for(const [index,{input}] of f.registrations.entries()) {
    assert.equal(await input.blob.text(),'synthetic PNG');
    assert.notEqual(input.filename,'injected.png');
    assert.equal(input.metadata.camera_id,CAMERA_ID);
    assert.equal(input.metadata.road_segment_id,index?'road-b':'road-a');
    assert.equal(input.manifest.capture.camera.direction_id,f.directions[index].id);
    assert.equal(input.manifest.capture.camera.config.height_m,5);
    assert.notEqual(input.manifest.road.source_properties.width_min_m,99);
  }
});

test('음수·NaN·무한대·문자열 기대 폭은 렌더와 사진 등록 전에 거부한다',()=>{
  for(const expectedFreeWidthM of [-1,NaN,Infinity,'2']) {
    const f=fixture();
    assert.throws(()=>f.controller.start(request(),{...settings(),expectedFreeWidthM}),/기대 가용 폭/);
    assert.equal(f.frames.length,0);assert.equal(f.registrations.length,0);
    assert.equal(f.snapshots(),0);assert.deepEqual(f.busy,[]);
  }
});

test('고장 방향은 사유를 남기고 다음 방향은 등록하며 잠금을 해제한다',async()=>{
  const f=fixture();f.faultSimulation.set(SITE_ID,f.directions[0].id,'camera_offline');
  const result=await f.controller.start(request(),settings());
  assert.equal(result.status,'partial_failed');
  assert.equal(result.items[0].status,'capture_failed');
  assert.match(result.items[0].reason,/CCTV 고장/);
  assert.equal(result.items[1].status,'registered');
  assert.equal(f.frames.length,1);assert.equal(f.registrations.length,1);
  assert.equal(f.registrations[0].input.metadata.road_segment_id,'road-b');
  assert.deepEqual(f.busy,[true,false]);
});

test('등록 재시도는 첫 PNG를 재사용하고 회차 완료 전까지 장면 잠금을 유지한다',async()=>{
  const retried=[];let failures=1;
  const f=fixture({createRegistration:(options,index)=>{
    const registered=()=>({status:'registered',photo_id:`photo-${index}`});
    return {start:async()=>failures-- > 0?{status:'error',error:{message:'합성 연결 실패'}}:registered(),
      retry:async value=>{retried.push(value);return registered();},stop(){},dispose(){}};
  }});
  const paused=await f.controller.start(request(),settings());
  assert.equal(paused.status,'paused');assert.equal(f.frames.length,1);assert.equal(f.registrations.length,1);
  assert.equal(f.frameSessions.length,1);assert.equal(f.frameSessions[0].disposeCalls,1);
  const firstBlob=f.registrations[0].input.blob;
  assert.deepEqual(f.busy,[true]);
  const completed=await f.controller.retry({token:'refreshed-test-token'});
  assert.equal(completed.status,'completed');assert.equal(f.frames.length,2);
  assert.equal(f.registrations.length,2);assert.equal(f.registrations[0].input.blob,firstBlob);
  assert.deepEqual(retried,[{token:'refreshed-test-token'}]);
  assert.deepEqual(f.busy,[true,false]);assert.equal(f.snapshots(),1);
  assert.equal(f.frameSessions.length,2,'retry creates GPU resources only for the not-yet-captured direction');
  assert.deepEqual(f.frameSessions.map(session=>session.disposeCalls),[1,1]);
});

test('촬영 중 중단·종료는 장면 잠금을 해제하고 늦은 프레임을 등록하지 않는다',async()=>{
  for(const action of ['stop','dispose']) {
    const pendingFrame=deferred(), f=fixture({renderFrame:()=>pendingFrame.promise});
    const run=f.controller.start(request(),settings());await tick();
    assert.equal(f.frames.length,1);assert.equal(f.busy.at(-1),true);
    f.controller[action]();assert.equal(f.busy.at(-1),false);
    assert.equal(f.frameSessions[0].disposeCalls,1);
    pendingFrame.resolve({blob:new Blob(['late PNG'],{type:'image/png'})});
    await run;
    assert.equal(f.registrations.length,0);assert.deepEqual(f.busy,[true,false]);
    assert.equal(f.frameSessions[0].disposeCalls,1);
    assert.deepEqual(f.preview,f.beforePreview);
  }
});

function analysisTransport({events=[],failureRoad=null,publicationReasonFor=()=>null}={}) {
  const photos=new Map(),jobs=new Map(),requests=[];
  const response=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json'}});
  const resultFor=(job)=>({analysis_result_id:`result-${job.job_id}`,status:'succeeded',publication_status:'published',
    publication_reason_code:publicationReasonFor(job),road_segment_id:photos.get(job.photo_id).road_segment_id,
    vehicle_profile_id:job.vehicle_profile_id,config_id:job.config_id,raw_free_width_m:2,
    passage_deduction_m:0.3,passage_deduction_state:'applied',free_width_m:1.7,vehicle_width_m:2.5,
    vehicle_width_state:'confirmed',margin_m:-0.8,color:'red',road_status_version:2,reason_code:null});
  async function fetcher(request) {
    requests.push(request.clone());const path=new URL(request.url).pathname;
    if(path==='/api/v1/photos') {
      const metadata=JSON.parse((await request.formData()).get('metadata'));
      const value={...metadata,photo_id:`photo-${photos.size+1}`,storage_status:'available'};
      photos.set(value.photo_id,value);events.push(`photo:${value.photo_id}`);return response(value,201);
    }
    if(path==='/api/v1/analysis-jobs') {
      const value={...await request.json(),job_id:`job-${jobs.size+1}`,status:'queued'};
      jobs.set(value.job_id,value);events.push(`analysis:${value.photo_id}`);return response(value,202);
    }
    if(path.startsWith('/api/v1/analysis-jobs/')) {
      const job=jobs.get(path.split('/').at(-1));
      return response({...job,status:photos.get(job.photo_id).road_segment_id===failureRoad?'failed':'succeeded',
        reason_code:photos.get(job.photo_id).road_segment_id===failureRoad?'width_unavailable':null,
        result:photos.get(job.photo_id).road_segment_id===failureRoad?null:resultFor(job)});
    }
    if(path==='/api/v1/roads/status') {
      const query=new URL(request.url).searchParams,job=[...jobs.values()].find(value=>photos.get(value.photo_id).road_segment_id===query.get('road_segment_id'));
      return response({items:[{road_segment_id:query.get('road_segment_id'),vehicle_profile_id:query.get('vehicle_profile_id'),
        analysis_result_id:`result-${job.job_id}`,version:2}],next_cursor:null});
    }
    assert.fail(`unexpected API ${path}`);
  }
  return {fetcher,requests,photos,jobs};
}

for(const session of [false,true]) test(`분석 모드는 ${session?'로그인 세션':'토큰'}으로 수령한 UUID·사진·분석 보고를 순서대로 연결한다`,async()=>{
  const events=[],transport=analysisTransport({events}),claims=[],reports=[],steps=[];
  const pageUrl='https://team.example.test/scene3d/integrated/';
  const f=fixture({pageUrl,createAnalysis:options=>createAnalysisRun({...options,fetcher:transport.fetcher,pollIntervalMs:0})});
  const config={...settings(),analyze:true,...(session?{apiBase:'/api/v1',token:undefined}:{})};
  const result=await f.controller.start(request(),config,{
    beforeStart:async snapshot=>{claims.push(snapshot);events.push('claim');assert.equal(f.frames.length,0);},
    beforeStep:async stage=>steps.push(stage),
    onProgress:async snapshot=>{reports.push(snapshot);const current=snapshot.items.find(item=>item.photo_id && item.analysis_status==='pending');
      if(current)events.push(`report:${current.photo_id}`);},
  });
  assert.equal(result.status,'completed');assert.equal(claims.length,1);assert.equal(transport.jobs.size,2);
  const ids=claims[0].items.map(item=>item.client_run_id);
  assert.equal(new Set(ids).size,2);assert.ok(ids.every(value=>/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)));
  assert.ok(claims[0].items.every(item=>item.analysis_status==='pending' && item.photo_id===null));
  assert.ok(claims[0].items.every(item=>item.publication_reason_code===null));
  for(const [i,item] of result.items.entries()) {
    assert.equal(item.analysis_status,'succeeded');assert.equal(item.analysis_photo_id,item.photo_id);
    assert.equal(item.publication_reason_code,null);
    assert.equal(item.captured_at,'2026-10-29T03:00:00.000Z');assert.equal(item.scene_version,'scene-one');
    assert.equal(transport.jobs.get(item.job_id).client_run_id,ids[i]);
    assert.equal(item.analysis_result_id,`result-${item.job_id}`);
    assert.ok(events.indexOf(`report:${item.photo_id}`)<events.indexOf(`analysis:${item.photo_id}`));
  }
  assert.equal(reports.length,4);assert.ok(steps.includes('capture') && steps.includes('photo') && steps.includes('analysis') && steps.includes('poll'));
  assert.deepEqual(f.busy,[true,false]);assert.equal(f.registrations.length,0);
  assert.equal(JSON.stringify(result).includes('private-test-token'),false);
  assert.equal(f.analyses[0].photoIdempotencyKey.length,73);
  assert.notEqual(f.analyses[0].photoIdempotencyKey,f.analyses[1].photoIdempotencyKey);
  assert.ok(transport.requests.length>0);
  for(const sent of transport.requests) {
    assert.equal(sent.credentials,session?'same-origin':'omit');
    assert.equal(sent.headers.get('Authorization'),session?null:'Bearer private-test-token');
    assert.equal(new URL(sent.url).origin,session?new URL(pageUrl).origin:'https://api.example.test');
  }
});

for(const firstRoad of ['road-a','road-b']) test(`사진 보고 실패는 선행 촬영한 PNG를 보존하고 재시도는 같은 사진·UUID로 이어진다 (${firstRoad} 먼저)`,{timeout:10000},async t=>{
  const transport=analysisTransport(),photosByKey=new Map(),bodiesByKey=new Map(),attemptsByKey=new Map(),keysByRoad=new Map(),pngs=[];
  const responseGates=new Map(['road-a','road-b'].map(road=>[road,deferred()])),bothUploaded=deferred(),lateReturned=deferred();
  const otherRoad=firstRoad==='road-a'?'road-b':'road-a';let uploaded=0,failedPhoto=null;
  // 두 방향을 모두 업로드한 뒤 응답 순서만 제어한다. digest·multipart 준비 순서는 가정하지 않는다.
  const fetcher=async request=>{
    if(new URL(request.url).pathname!=='/api/v1/photos')return transport.fetcher(request);
    const key=request.headers.get('Idempotency-Key'),body=new Uint8Array(await request.clone().arrayBuffer());
    attemptsByKey.set(key,(attemptsByKey.get(key)??0)+1);
    if(photosByKey.has(key)){
      assert.deepEqual(body,bodiesByKey.get(key));return (await photosByKey.get(key)).clone();
    }
    const metadata=JSON.parse((await request.clone().formData()).get('metadata')),road=metadata.road_segment_id;
    keysByRoad.set(road,key);bodiesByKey.set(key,body);
    const pending=transport.fetcher(request);photosByKey.set(key,pending);
    const response=await pending;
    if(++uploaded===2)bothUploaded.resolve();
    await responseGates.get(road).promise;
    if(road===otherRoad)lateReturned.resolve();
    return response.clone();
  };
  const f=fixture({renderFrame:(_options,number)=>{
    const blob=new Blob([`synthetic PNG ${number}`],{type:'image/png'});pngs.push(blob);return {blob};
  },createAnalysis:options=>createAnalysisRun({...options,fetcher,pollIntervalMs:0})});
  t.after(()=>{for(const gate of responseGates.values())gate.resolve();f.controller.dispose();});
  const hooks={onProgress:async snapshot=>{
    const received=snapshot.items.filter(item=>item.photo_id && item.analysis_status==='pending');
    if(!failedPhoto && received.length){
      assert.equal(received.length,1,'다른 방향의 응답은 아직 보내지 않았다');
      failedPhoto=received[0].photo_id;
      assert.equal(transport.photos.get(failedPhoto).road_segment_id,firstRoad);
      throw new Error('private-test-token');
    }
  }};
  const started=f.controller.start(request(),{...settings(),analyze:true},hooks);
  await bothUploaded.promise;
  assert.equal(f.frames.length,2);assert.equal(pngs.length,2);
  assert.equal(f.analyses.length,2,'두 방향 실행기가 모두 등록 응답을 기다린다');
  assert.equal(transport.photos.size,2);assert.equal(transport.jobs.size,0);
  responseGates.get(firstRoad).resolve();
  const paused=await started;
  assert.equal(paused.status,'paused');assert.equal(paused.hook_error.code,'request_hook_failed');
  assert.equal(transport.jobs.size,0,'첫 사진 보고 실패 뒤에는 어느 방향도 분석을 접수하지 않는다');
  assert.equal(paused.items.filter(item=>item.photo_id).length,1);
  assert.equal(paused.items.find(item=>item.photo_id)?.photo_id,failedPhoto);
  const ids=paused.items.map(item=>item.client_run_id),runs=[...f.analyses];
  const pngByRoad=new Map([['road-a',pngs[0]],['road-b',pngs[1]]]);
  assert.ok(runs.every(analysis=>analysis.input.blob===pngByRoad.get(analysis.input.metadata.road_segment_id)));
  assert.equal(JSON.stringify(paused).includes('private-test-token'),false);

  // 서버에서는 저장했지만 pause 뒤 늦게 도착한 응답은 현재 회차에 반영하지 않는다.
  responseGates.get(otherRoad).resolve();await lateReturned.promise;await tick();
  assert.equal(f.controller.snapshot().status,'paused');assert.equal(transport.jobs.size,0);
  assert.deepEqual(f.controller.snapshot().items.map(item=>item.photo_id),paused.items.map(item=>item.photo_id));
  assert.equal(f.analyses.length,2,'pause 중에는 새 실행기를 만들지 않는다');
  const completed=await f.controller.retry();
  assert.equal(completed.status,'completed');assert.equal(transport.photos.size,2);assert.equal(transport.jobs.size,2);
  assert.deepEqual(completed.items.map(item=>item.client_run_id),ids);
  assert.equal(completed.items.find(item=>item.road_segment_id===firstRoad).photo_id,failedPhoto);
  assert.equal(f.analyses.length,2);assert.ok(runs.every((analysis,index)=>analysis===f.analyses[index]));
  assert.ok(f.analyses.every(analysis=>analysis.input.blob===pngByRoad.get(analysis.input.metadata.road_segment_id)));
  assert.equal(photosByKey.size,2);assert.equal(bodiesByKey.size,2);
  assert.equal(attemptsByKey.get(keysByRoad.get(firstRoad)),1,'보고 실패한 사진은 재등록하지 않는다');
  assert.equal(attemptsByKey.get(keysByRoad.get(otherRoad)),2,'응답을 놓친 사진은 같은 키·multipart 바이트로 한 번 재전송한다');
  for(const item of completed.items)assert.equal(transport.jobs.get(item.job_id).client_run_id,item.client_run_id);
  assert.equal(f.frames.length,2);assert.deepEqual(f.busy,[true,false]);
});

test('정상 빨강 분석은 성공이며 폭 미산출은 실패 사유와 작업 번호를 보존한다',async()=>{
  const transport=analysisTransport({failureRoad:'road-b'});
  const f=fixture({createAnalysis:options=>createAnalysisRun({...options,fetcher:transport.fetcher,pollIntervalMs:0})});
  const result=await f.controller.start(request(),{...settings(),analyze:true});
  assert.equal(result.status,'partial_failed');
  assert.equal(result.items[0].analysis_status,'succeeded');
  assert.equal(result.items[1].analysis_status,'failed');assert.equal(result.items[1].reason_code,'width_unavailable');
  assert.equal(result.items[1].photo_id,'photo-2');assert.equal(result.items[1].job_id,'job-2');
  assert.equal(result.items[1].analysis_photo_id,null);assert.equal(result.items[1].analysis_result_id,null);
  assert.deepEqual(f.busy,[true,false]);
});

test('수령 거절·수령 대기 중 중단은 사진을 생성하지 않고 실행 상태를 보존한다',async()=>{
  const f=fixture();
  const refused=await f.controller.start(request(),{...settings(),analyze:true},{beforeStart:async()=>{throw new Error('다른 탭이 수령');}});
  assert.equal(refused.status,'paused');assert.equal(refused.hook_error.stage,'beforeStart');
  assert.equal(f.frames.length,0);f.controller.stop();assert.deepEqual(f.busy,[true,false]);
  const pending=deferred(),g=fixture();
  const run=g.controller.start(request(),{...settings(),analyze:true},{beforeStart:()=>pending.promise});
  await tick();const ids=g.controller.snapshot().items.map(item=>item.client_run_id);
  const stopped=g.controller.stop();pending.resolve();await run;
  assert.equal(stopped.status,'cancelled');assert.equal(g.frames.length,0);
  assert.deepEqual(stopped.items.map(item=>item.client_run_id),ids);
  assert.ok(stopped.items.every(item=>item.analysis_status==='failed' && item.reason_code==='capture_stopped'));
  assert.deepEqual(g.busy,[true,false]);
});

test('분석 완료 보고 재시도는 서버 재사용 사유를 보존하고 다음 방향은 새 사진·작업으로 연결한다',{timeout:10000},async t=>{
  const reasons=['same_frame','frame_unchanged'];
  const transport=analysisTransport({publicationReasonFor:job=>reasons[Number(job.job_id.split('-')[1])-1]});let failures=1;
  // 첫 분석 완료의 보고 실패를 먼저 확정한다. 다음 방향은 같은 렌더 Promise로 재개한다.
  const secondFrame=deferred(),secondPng={blob:new Blob(['second PNG'],{type:'image/png'})};
  const f=fixture({renderFrame:(_options,index)=>index===2?secondFrame.promise:
    {blob:new Blob(['first PNG'],{type:'image/png'})},
    createAnalysis:options=>createAnalysisRun({...options,fetcher:transport.fetcher,pollIntervalMs:0})});
  t.after(()=>{secondFrame.resolve(secondPng);f.controller.dispose();});
  const paused=await f.controller.start(request(),{...settings(),analyze:true},{onProgress:snapshot=>{
    if(snapshot.items[0].analysis_status==='succeeded' && snapshot.items[1].photo_id===null && failures-->0)throw new Error('보고 응답 유실');
  }});
  assert.equal(paused.status,'paused');assert.equal(transport.photos.size,1);assert.equal(transport.jobs.size,1);
  assert.equal(f.frames.length,2);assert.equal(f.analyses.length,1,'다음 방향은 렌더 중이며 아직 등록·분석을 시작하지 않았다');
  assert.equal(paused.items[0].publication_reason_code,'same_frame');
  secondFrame.resolve(secondPng);
  const completed=await f.controller.retry();
  assert.equal(completed.status,'completed');assert.equal(f.frames.length,2);assert.equal(f.analyses.length,2);
  assert.equal(f.analyses.find(run=>run.input.metadata.road_segment_id==='road-b').input.blob,secondPng.blob);
  assert.equal(transport.photos.size,2);assert.equal(transport.jobs.size,2);
  assert.notEqual(completed.items[0].photo_id,completed.items[1].photo_id);
  assert.notEqual(completed.items[0].job_id,completed.items[1].job_id);
  assert.equal(transport.photos.get(completed.items[1].photo_id).road_segment_id,'road-b');
  assert.equal(transport.jobs.get(completed.items[1].job_id).client_run_id,completed.items[1].client_run_id);
  assert.deepEqual(completed.items.map(item=>item.publication_reason_code),reasons);
  for(const item of completed.items) {
    assert.equal(item.analysis_status,'succeeded');assert.equal(item.analysis_photo_id,item.photo_id);
    assert.equal(item.analysis_result_id,`result-${item.job_id}`);assert.equal(item.reason_code,null);
  }
  const exported=JSON.parse(JSON.stringify(f.controller.snapshot()));
  assert.deepEqual(exported.items,completed.items,'saved automatic-capture JSON keeps reasons and current photo provenance');
});

test('자동 분석은 4개까지 기다림을 겹치고 250ms 조회·120초 한도·서버 수용량 대기를 설정한다',async()=>{
  const fourStarted=deferred(),fiveStarted=deferred(),pending=[];let active=0,maxActive=0;
  const f=fixture({directionCount:5,createAnalysis:(options,index)=>{
    assert.equal(options.pollIntervalMs,250);assert.equal(options.maxPolls,480);
    assert.equal(options.waitForCapacity,true);
    const finish=deferred();pending.push(finish);
    const start=async()=>{
      const state={photo_id:`photo-${index}`,job_id:`job-${index}`};
      await options.beforeStep('photo');await options.onRegistered({photo_id:state.photo_id});
      await options.beforeStep('analysis');active++;maxActive=Math.max(maxActive,active);
      if(index===4)fourStarted.resolve();if(index===5)fiveStarted.resolve();
      await finish.promise;active--;
      return {...state,status:'succeeded',result:{status:'succeeded',analysis_result_id:`result-${index}`}};
    };
    return {start,retry:start,stop(){},dispose(){}};
  }});
  const run=f.controller.start(request(),{...settings(),analyze:true,analysisConcurrency:1});
  await fourStarted.promise;await tick();
  assert.equal(f.frames.length,4);assert.equal(f.analyses.length,4);assert.equal(active,4);
  pending[0].resolve();await fiveStarted.promise;
  assert.equal(f.frames.length,5);assert.equal(maxActive,4);
  pending.slice(1).forEach(value=>value.resolve());
  assert.equal((await run).status,'completed');assert.deepEqual(f.busy,[true,false]);
});
