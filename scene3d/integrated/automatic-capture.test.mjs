import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutomaticCapture } from './automatic-capture.js';
import { createPhotoRegistration } from '../cctv/analysis-api.js';
import { createCctvFaultSimulation } from '../cctv/fault-simulation.js';
import { createTrialState } from '../vehicles/playground/state.js';
import { syntheticTrialRoad } from '../fixtures/trial-road.js';
import { describeWeather } from '../weather/weather.js';
import { ROAD_SIDE_WALL_SPEC } from '../gis/roadside-walls.js';

const CAMERA_ID = `CCTV-${'1'.repeat(32)}`, SITE_ID = 'gis-cctv-site-1';
const tick = () => new Promise(resolve => setImmediate(resolve));
const request = () => ({capture_request_id:'capture-one',context_id:'context-one',scenario_id:'scenario-one',camera_ids:[CAMERA_ID]});
const settings = () => ({apiBase:'https://api.example.test',token:'private-test-token',configId:'config-one',
  vehicleProfileId:'vehicle-one',privacyReviewRef:'simulation-test',sceneVersion:'scene-one',
  expectedOutcome:'normal',expectedBasis:'합성 장면의 사전 기대 결과',expectedFreeWidthM:null});
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve=done; });
  return {promise,resolve};
}

// 배치·날씨·장애 및 metadata 생성은 실제 모듈을 쓴다. GPU·HTTP만 주입하며 현장/서버 검증은 아니다.
function fixture({renderFrame,createRegistration,canStart=()=>true,roadsideWalls=null,pageUrl}={}) {
  const bounds=[-40,-40,40,40], road=(id,width)=>({...syntheticTrialRoad(bounds)[0],id,
    source_id:id,source_id_field:'seg_uid',source_path:'roads.geojson',
    source_properties:{seg_uid:id,width_min_m:width,verdict:width===null?'unknown':'passable'}});
  const site={kind:'SYNTHETIC_FIXTURE',version:1,bounds,frame:{units:'m'},buildings:[],
    roads:[road('road-a',4),road('road-b',null)],sources:[{role:'roads',path:'roads.geojson',sha256:'a'.repeat(64)}]};
  const state=createTrialState({site,profile:{dimensions_m:{length:4.485,body_width:1.855,mirror_width:2.1,height:1.635}}});
  const obstacle=state.addObstacle([0,0],2).record;
  const camera={id:SITE_ID,source_feature_index:1,source_properties:{cctv_site_id:CAMERA_ID}};
  const cameraData={cameras:[camera],site_sha256:'b'.repeat(64)};
  const directions=['road-a','road-b'].map((id,index)=>({id:`${SITE_ID}:${id}:${index?'south':'north'}`,
    source_road_ids:[id],heading_deg:index*180}));
  const roadSites=new Map([[SITE_ID,{directions}]]), cameraOptions=new Map(directions.map((direction,index)=>
    [direction.id,{camera,direction,number:4,directionNumber:index+1}]));
  const preview={siteId:'previous-site',directionId:'previous-direction',position:[10,5,-2]};
  const beforePreview=structuredClone(preview), selections=[], frames=[], registrations=[], busy=[], changes=[], phases=[];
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
  });
  return {controller,state,obstacle,directions,preview,beforePreview,selections,frames,registrations,busy,changes,phases,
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
    assert.deepEqual(registration.input.analysis,{config_id:'config-one',vehicle_profile_id:'vehicle-one'});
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
  const firstBlob=f.registrations[0].input.blob;
  assert.deepEqual(f.busy,[true]);
  const completed=await f.controller.retry({token:'refreshed-test-token'});
  assert.equal(completed.status,'completed');assert.equal(f.frames.length,2);
  assert.equal(f.registrations.length,2);assert.equal(f.registrations[0].input.blob,firstBlob);
  assert.deepEqual(retried,[{token:'refreshed-test-token'}]);
  assert.deepEqual(f.busy,[true,false]);assert.equal(f.snapshots(),1);
});

test('촬영 중 중단·종료는 장면 잠금을 해제하고 늦은 프레임을 등록하지 않는다',async()=>{
  for(const action of ['stop','dispose']) {
    const pendingFrame=deferred(), f=fixture({renderFrame:()=>pendingFrame.promise});
    const run=f.controller.start(request(),settings());await tick();
    assert.equal(f.frames.length,1);assert.equal(f.busy.at(-1),true);
    f.controller[action]();assert.equal(f.busy.at(-1),false);
    pendingFrame.resolve({blob:new Blob(['late PNG'],{type:'image/png'})});
    await run;
    assert.equal(f.registrations.length,0);assert.deepEqual(f.busy,[true,false]);
    assert.deepEqual(f.preview,f.beforePreview);
  }
});
