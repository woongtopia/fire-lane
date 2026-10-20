import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {createTrialState} from './state.js';
import {createVirtualCameraState} from '../../cctv/virtual-camera-state.js';
import {VEHICLE_CATALOG} from '../catalog.js';

// 위치와 도로는 합성 자료, 치수는 현재 화면과 같은 등록 프로필을 사용한다.
const profiles=VEHICLE_CATALOG.map(({profileFile})=>JSON.parse(readFileSync(new URL(`../generated/${profileFile}`,import.meta.url))));
const road=(halfWidth)=>[{width_display:{status:'GIS_DERIVED_MIN_WIDTH',width_m:halfWidth*2,
  polygons:[[[[-halfWidth,-45],[halfWidth,-45],[halfWidth,45],[-halfWidth,45],[-halfWidth,-45]]]]}}];
const stateWith=(roads=road(1.6))=>createTrialState({site:{bounds:[-50,-50,50,50],buildings:[],roads},profiles});

for (const profile of profiles) test(`${profile.model_id}: 생성·이동·회전의 도로 이탈 거부와 상태·이력 보존`,()=>{
  const state=stateWith(), before=state.snapshot();
  let applied=0;
  assert.equal(state.add([4,0],0,()=>applied++,profile.model_id).code,'OUTSIDE_ROAD');
  assert.deepEqual(state.snapshot(),before);
  assert.equal(state.undoInfo().count,0);
  const added=state.add([0,0],0,undefined,profile.model_id);
  assert.equal(added.ok,true);
  assert.equal(added.record.id,'trial-vehicle-1');
  const snapshot=state.snapshot(), history=state.undoInfo();
  for (const action of [()=>state.move(added.record.id,[1,0],()=>applied++),
    ()=>state.rotate(added.record.id,90,()=>applied++)]) {
    assert.equal(action().code,'OUTSIDE_ROAD','중심이 도로 안에 있어도 바깥으로 나온 외곽을 거부한다');
    assert.deepEqual(state.snapshot(),snapshot);
    assert.deepEqual(state.undoInfo(),history);
  }
  assert.equal(applied,0);
  assert.equal(state.move(added.record.id,[0,15]).ok,true);
  assert.equal(state.rotate(added.record.id,180).ok,true);
  assert.equal(state.undo().ok,true);
  assert.equal(state.undo().ok,true);
  assert.deepEqual(state.snapshot(),snapshot);
});

test('정육면체의 크기·이동·회전도 전체 도로 포함을 요구한다',()=>{
  const state=stateWith();
  assert.equal(state.checkObstacle([0,0],4).code,'OUTSIDE_ROAD');
  assert.equal(state.addObstacle([0,0],4).code,'OUTSIDE_ROAD');
  const cube=state.addObstacle([0,0],2.5).record;
  const before=state.snapshot(), history=state.undoInfo();
  assert.equal(state.move(cube.id,[1,0]).code,'OUTSIDE_ROAD');
  assert.equal(state.rotate(cube.id,45).code,'OUTSIDE_ROAD');
  assert.deepEqual(state.snapshot(),before);
  assert.deepEqual(state.undoInfo(),history);
  assert.equal(state.move(cube.id,[0,10]).ok,true);
});

test('도로 표시 전환은 현재 객체를 포함할 때만 적용하고 과거 위치 Undo도 재검사한다',()=>{
  const state=stateWith(road(10));
  const car=state.add([-5,0],0).record;
  const before=state.snapshot(), history=state.undoInfo();
  const rejected=state.setRoads(road(1.6));
  assert.equal(rejected.code,'OUTSIDE_ROAD');
  assert.equal(rejected.record_id,car.id);
  assert.deepEqual(state.snapshot(),before);
  assert.deepEqual(state.undoInfo(),history);
  assert.equal(state.check([-5,10],0).ok,true,'전환 거부 시 이전 도로 검사도 유지한다');
  assert.equal(state.move(car.id,[0,0]).ok,true);
  assert.equal(state.setRoads(road(1.6)).ok,true);
  const moved=state.snapshot(), undo=state.undoInfo();
  assert.equal(state.undo(()=>assert.fail('거부된 Undo는 화면에 적용하지 않는다')).code,'OUTSIDE_ROAD');
  assert.deepEqual(state.snapshot(),moved);
  assert.deepEqual(state.undoInfo(),undo);
  assert.equal(state.setRoads(road(10)).ok,true);
  assert.equal(state.undo().ok,true,'원래 도로 보기로 돌아온 뒤 보존된 이력을 복원한다');
  assert.deepEqual(state.get(car.id).center_m,[-5,0]);
});

test('삭제 후 도로 전환한 상태의 Undo도 도로 밖 객체를 복원하지 않는다',()=>{
  const state=stateWith(road(10));
  const cube=state.addObstacle([-5,0],2).record;
  state.remove(cube.id);
  assert.equal(state.setRoads(road(1.6)).ok,true);
  assert.equal(state.undo().code,'OUTSIDE_ROAD');
  assert.deepEqual(state.snapshot().placements,[]);
  assert.equal(state.undoInfo().count,2);
  assert.equal(state.setRoads(road(10)).ok,true);
  assert.equal(state.undo().ok,true);
});

test('화면 적용 중에는 도로 검사 기준을 바꿀 수 없다',()=>{
  const state=stateWith();
  assert.equal(state.add([0,0],0,()=>{
    assert.equal(state.setRoads(road(10)).code,'VIEW_UPDATE_IN_PROGRESS');
  }).ok,true);
  assert.equal(state.check([5,15],0).code,'OUTSIDE_ROAD');
});

function appearanceBridge({view,state,virtualCameraState=null,cancel=()=>{},say=()=>{}}) {
  const source=readFileSync(new URL('./main.js',import.meta.url),'utf8');
  const start=source.indexOf('    const appearanceView={');
  const end=source.indexOf('    cleanups.push(bindAppearanceControls',start);
  assert.ok(start>=0 && end>start);
  return new Function('view','state','virtualCameraState','cancel','say','fail',source.slice(start,end)+'return appearanceView;')(
    view,state,virtualCameraState,cancel,say,assert.fail);
}

test('통합 표시 전환 핸들러는 배치를 먼저 검사하고 실패하면 화면 모드를 보존한다',()=>{
  const calls=[], nextRoads=road(1.6), previousRoads=road(10);
  let accepted=false, displayed='realistic';
  const view={getPlacementRoads:next=>{calls.push(['roads',next]);return next===undefined?previousRoads:nextRoads;},
    setGisAppearance:next=>{calls.push(['display',next]);displayed=next;},getGisAppearance:()=>displayed};
  const state={setRoads:roads=>{assert.equal(roads,nextRoads);calls.push(['check']);return {ok:accepted,reason:'도로 이탈'};}};
  const bridge=appearanceBridge({view,state,cancel:()=>calls.push(['cancel']),say:(...args)=>calls.push(['message',...args])});
  bridge.setGisAppearance('data');
  assert.equal(displayed,'realistic');
  assert.deepEqual(calls.map(c=>c[0]),['cancel','roads','roads','check','message']);
  assert.deepEqual(calls.filter(c=>c[0]==='roads').map(c=>c[1]),['data',undefined]);
  calls.length=0;accepted=true;
  bridge.setGisAppearance('data');
  assert.equal(displayed,'data');
  assert.deepEqual(calls.map(c=>c[0]),['cancel','roads','roads','check','display']);
});

function combinedAppearanceFixture({cameraPosition,vehiclePosition}) {
  const previousRoads=road(10), nextRoads=road(1.6), state=stateWith(previousRoads);
  const virtualCameraState=createVirtualCameraState({roads:previousRoads,firstNumber:105,sessionId:'appearance-test'});
  assert.equal(virtualCameraState.add(cameraPosition,0).ok,true);
  assert.equal(state.add(vehiclePosition,0).ok,true);
  const before={vehicles:state.snapshot(),vehicleHistory:state.undoInfo(),cameras:virtualCameraState.list(),cameraHistory:virtualCameraState.historyInfo()};
  let displayed='realistic',vehicleChecks=0;
  const messages=[];
  const view={getPlacementRoads:next=>(next??displayed)==='data'?nextRoads:previousRoads,
    setGisAppearance:next=>{displayed=next;},getGisAppearance:()=>displayed};
  const bridge=appearanceBridge({view,virtualCameraState,
    state:{setRoads:roads=>{vehicleChecks++;return state.setRoads(roads);}},say:message=>messages.push(message)});
  const snapshot=()=>({vehicles:state.snapshot(),vehicleHistory:state.undoInfo(),cameras:virtualCameraState.list(),cameraHistory:virtualCameraState.historyInfo()});
  return {state,virtualCameraState,before,snapshot,bridge,messages,displayed:()=>displayed,vehicleChecks:()=>vehicleChecks};
}

test('CCTV가 새 표시 도로를 벗어나면 차량 검사·화면 전환 전에 거부하고 두 편집 상태를 보존한다',()=>{
  const f=combinedAppearanceFixture({cameraPosition:[-5,0],vehiclePosition:[0,10]});
  f.bridge.setGisAppearance('data');
  assert.equal(f.displayed(),'realistic');
  assert.equal(f.vehicleChecks(),0);
  assert.match(f.messages[0],/표시 전환 불가.*CCTV/);
  assert.deepEqual(f.snapshot(),f.before);
  assert.equal(f.virtualCameraState.check([-5,15]).ok,true,'CCTV는 이전 표시 도로 기준을 유지한다');
  assert.equal(f.state.check([-5,15],0).ok,true,'차량의 검사 도로도 바뀌지 않는다');
});

test('CCTV는 새 도로 안이지만 차량이 이탈하면 CCTV 도로 검사기를 원복하고 함께 들어오면 전환한다',()=>{
  const f=combinedAppearanceFixture({cameraPosition:[0,0],vehiclePosition:[-5,10]});
  f.bridge.setGisAppearance('data');
  assert.equal(f.displayed(),'realistic');
  assert.equal(f.vehicleChecks(),1);
  assert.deepEqual(f.snapshot(),f.before);
  assert.equal(f.virtualCameraState.check([5,15]).ok,true,'선행 변경한 CCTV 검사기를 이전 넓은 도로로 복구한다');
  assert.equal(f.state.check([5,15],0).ok,true,'실패한 차량 검사기도 이전 도로를 보존한다');
  const vehicle=f.state.snapshot().placements[0];
  assert.equal(f.state.move(vehicle.id,[0,10]).ok,true);
  const moved=f.snapshot();
  f.bridge.setGisAppearance('data');
  assert.equal(f.displayed(),'data');
  assert.equal(f.virtualCameraState.check([5,15]).code,'OUTSIDE_ROAD');
  assert.equal(f.state.check([5,15],0).code,'OUTSIDE_ROAD');
  assert.deepEqual(f.snapshot(),moved,'보기 전환 자체는 배치나 Undo 이력을 만들지 않는다');
});
