'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const {readArgs,expectedServedMain,validateCapture,CASES}=require('./capture.cjs');
const actual=JSON.parse(fs.readFileSync(path.join(__dirname,'../EXP-20261111-03/walls/original/GCTV3/GCTV3-1_0001.json'),'utf8'));
test('actual saved brick capture satisfies the fixed camera, daylight and visible-road contract',()=>{
  assert.equal(validateCapture(actual,{gctv:3,direction:1},'brick'),true);
  const wrong=structuredClone(actual);wrong.metadata.road_mask.labels.road=1;
  assert.throws(()=>validateCapture(wrong,{gctv:3,direction:1},'brick'));
});
test('synthetic facade metadata must exactly match the preregistered spec and preserve wall geometry',()=>{
  // Metadata-only negative tests; no rendered photograph or inference is represented by this synthetic fixture.
  const facade=structuredClone(actual),spec={...structuredClone(actual.metadata.scene.roadside_walls),revision:'TEST_ONLY_FACADE',surface:{revision:'TEST_ONLY_SURFACE'}};
  facade.metadata.scene.roadside_walls=structuredClone(spec);
  assert.equal(validateCapture(facade,{gctv:3,direction:1},'facade',spec),true);
  assert.throws(()=>validateCapture(facade,{gctv:3,direction:1},'facade'));
  facade.metadata.scene.roadside_walls.surface.revision='UNREGISTERED';
  assert.throws(()=>validateCapture(facade,{gctv:3,direction:1},'facade',spec));
  const wrongGeometry={...spec,height_m:9};facade.metadata.scene.roadside_walls=wrongGeometry;
  assert.throws(()=>validateCapture(facade,{gctv:3,direction:1},'facade',wrongGeometry));
});
test('no-walls requires null spec; camera/empty-road/shadow/manhole mismatches fail',()=>{
  const none=structuredClone(actual);none.metadata.scene.roadside_walls=null;
  assert.equal(validateCapture(none,{gctv:3,direction:1},'no-walls'),true);
  assert.throws(()=>validateCapture(actual,{gctv:3,direction:1},'no-walls'));
  assert.throws(()=>validateCapture(actual,{gctv:4,direction:4},'brick'));
  for(const change of [x=>x.metadata.placement_snapshot.placements.push({id:'test-only'}),x=>x.metadata.lighting.time_of_day.shadow.enabled=false,x=>x.metadata.scene.appearance_revision+='-manholes-trial-v1']){
    const invalid=structuredClone(actual);change(invalid);assert.throws(()=>validateCapture(invalid,{gctv:3,direction:1},'brick'));
  }
});
test('only no-walls changes the one main.js wall token; unknown conditions fail',()=>{
  const bytes=Buffer.from('start\r\nroadsideWalls:integrated,\r\nend\r\n');
  for(const phase of ['brick','facade'])assert.deepEqual(expectedServedMain(bytes,phase),bytes);
  assert.equal(expectedServedMain(bytes,'no-walls').toString(),'start\r\nroadsideWalls:false,\r\nend\r\n');
  assert.throws(()=>expectedServedMain(bytes,'unknown'));assert.throws(()=>expectedServedMain(Buffer.from('no option'),'no-walls'));
});
test('six-camera order is the preregistration order and CLI rejects remote or duplicate conditions',()=>{
  const plan=JSON.parse(fs.readFileSync(path.join(__dirname,'plan.json'),'utf8'));assert.deepEqual(CASES,plan.cameras);
  const args=['--repo',path.resolve(__dirname),'--base-url','http://127.0.0.1:8060','--phase','brick','--output-root',__dirname];
  assert.equal(readArgs(args).phase,'brick');
  const remote=[...args];remote[3]='https://example.com';assert.throws(()=>readArgs(remote));
  assert.throws(()=>readArgs([...args,'--phase','facade']));
});
