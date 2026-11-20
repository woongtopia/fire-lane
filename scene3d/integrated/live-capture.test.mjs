import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveCameraCapture } from './live-capture.js';

const CAMERA_ID = `CCTV-${'a'.repeat(32)}`, SITE_ID = 'gis-cctv-site-1';
const VIRTUAL_ID = 'virtual-cctv-session-1';
function fixture() {
  const camera = {id:SITE_ID,source_feature_index:1,source_properties:{cctv_site_id:CAMERA_ID}};
  const cameraData = {cameras:[camera]};
  const cameraOptions = new Map(['a','b'].map(id => [id,{camera,direction:{id:`${SITE_ID}:${id}`}}]));
  const rendered = [], selected = [], sessions = [];
  const state = {fault:{image_available:true}, fail:false, afterRender:()=>{}};
  const capture = createLiveCameraCapture({THREE:{},view:{renderer:{},scene:{}},cameraData,cameraOptions,
    display:{getCapture(siteId,directionId){selected.push([siteId,directionId]);return {camera:{directionId}};}},
    faultSimulation:{get:()=>state.fault},getWeather:()=>({kind:'clear'}),
    createFrameSession(){const session={disposed:0,dispose(){this.disposed++;}};sessions.push(session);return session;},
    now:()=> '2026-11-18T00:00:00.000Z',
    async renderFrame(options){rendered.push(options);if(state.fail)throw new Error('render failed');state.afterRender();
      return {blob:new Blob([options.camera.directionId],{type:'image/png'})};},
  });
  return {capture,camera,cameraData,cameraOptions,rendered,selected,sessions,state};
}

test('GIS CCTV ID를 기존 등록 근거로 찾아 모든 방향의 PNG와 시각을 반환한다',async()=>{
  const f=fixture(), frames=await f.capture(CAMERA_ID);
  assert.deepEqual(frames.map(x=>x.direction_id),[`${SITE_ID}:a`,`${SITE_ID}:b`]);
  assert.deepEqual(f.selected,[[SITE_ID,`${SITE_ID}:a`],[SITE_ID,`${SITE_ID}:b`]]);
  for(const frame of frames){assert.equal(frame.image.type,'image/png');assert.ok(frame.image.size);assert.equal(frame.captured_at,'2026-11-18T00:00:00.000Z');}
  assert.equal(f.sessions.length,1);assert.equal(f.sessions[0].disposed,1);
  assert.ok(f.rendered.every(x=>x.includeRoadMask===false && x.captureSession===f.sessions[0]));
});

test('현재 장면의 가상 CCTV는 서버 재등록 없이 편집한 방향을 촬영한다',async()=>{
  const f=fixture();f.cameraOptions.set('virtual',{camera:{id:VIRTUAL_ID},direction:{id:`${VIRTUAL_ID}:direction`}});
  const frames=await f.capture(VIRTUAL_ID);
  assert.equal(frames.length,1);assert.equal(frames[0].direction_id,`${VIRTUAL_ID}:direction`);
  assert.equal(f.selected[0][0],VIRTUAL_ID);
});

test('장면에 없는 CCTV·중복 GIS ID·변조된 등록 근거는 촬영 전에 거절한다',async()=>{
  const missing=fixture();await assert.rejects(missing.capture('unknown'));assert.equal(missing.rendered.length,0);
  const duplicate=fixture();duplicate.cameraData.cameras.push({...duplicate.camera,id:'gis-cctv-site-2'});
  await assert.rejects(duplicate.capture(CAMERA_ID));assert.equal(duplicate.rendered.length,0);
  const corrupt=fixture();corrupt.camera.source_feature_index=2;
  await assert.rejects(corrupt.capture(CAMERA_ID));assert.equal(corrupt.rendered.length,0);
});

test('비어 있거나 중복된 방향 목록으로 일부 화면을 보내지 않는다',async()=>{
  const missing=fixture();missing.cameraOptions.clear();await assert.rejects(missing.capture(CAMERA_ID));
  const duplicate=fixture();duplicate.cameraOptions.set('duplicate',duplicate.cameraOptions.get('a'));
  await assert.rejects(duplicate.capture(CAMERA_ID));assert.equal(duplicate.sessions.length,0);
});

test('CCTV 고장·렌더 실패에서도 회차 자원을 정리하고 부분 그림을 반환하지 않는다',async()=>{
  for(const mode of ['offline','render']){
    const f=fixture();if(mode==='offline')f.state.fault={image_available:false,reason:'CCTV 연결 끊김'};else f.state.fail=true;
    await assert.rejects(f.capture(CAMERA_ID));assert.equal(f.sessions[0].disposed,1);
  }
});

test('PNG 대기 중 자동 촬영이나 장면 변경이 시작되면 다음 방향을 그리지 않는다',async()=>{
  const f=fixture();let current=true;f.state.afterRender=()=>{current=false;};
  await assert.rejects(f.capture(CAMERA_ID,{isCurrent:()=>current}));
  assert.equal(f.rendered.length,1);assert.equal(f.sessions[0].disposed,1);
});
