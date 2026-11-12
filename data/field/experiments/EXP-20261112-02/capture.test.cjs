'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const {readArgs,expectedServedMain,validateCapture}=require('./capture.cjs');
const recorded=JSON.parse(fs.readFileSync(path.join(__dirname,'../EXP-20261111-03/walls/original/GCTV3/GCTV3-1_0001.json'),'utf8'));
test('saved actual EXP03 default capture satisfies camera/day/clear/empty/brick-wall contract',()=>{
  assert.equal(validateCapture(recorded,{gctv:3,direction:1},'walls'),true);
});
test('wall absence is explicit; wrong camera, placements, shadow and manhole variants are rejected',()=>{
  const none=structuredClone(recorded);none.metadata.scene.roadside_walls=null;
  assert.equal(validateCapture(none,{gctv:3,direction:1},'no-walls'),true);
  assert.throws(()=>validateCapture(recorded,{gctv:4,direction:4},'walls'));
  for(const change of [x=>x.metadata.placement_snapshot.placements.push({id:'test-only'}),x=>x.metadata.lighting.time_of_day.shadow.enabled=false,x=>x.metadata.scene.appearance_revision+='-manholes-trial-v1']){
    const invalid=structuredClone(recorded);change(invalid);assert.throws(()=>validateCapture(invalid,{gctv:3,direction:1},'walls'));
  }
});
test('HTTP wall substitution changes one option while preserving all other bytes',()=>{
  const bytes=Buffer.from('start\r\nroadsideWalls:integrated,\r\nend\r\n');
  assert.deepEqual(expectedServedMain(bytes,'walls'),bytes);
  assert.equal(expectedServedMain(bytes,'no-walls').toString(),'start\r\nroadsideWalls:false,\r\nend\r\n');
  assert.throws(()=>expectedServedMain(Buffer.from('no option'),'no-walls'));
});
test('capture rejects remote origin and invalid or repeated condition options',()=>{
  const args=['--repo',path.resolve(__dirname),'--base-url','http://127.0.0.1:8056','--phase','walls','--output-root',__dirname];
  assert.equal(readArgs(args).phase,'walls');
  const remote=[...args];remote[3]='https://example.com';assert.throws(()=>readArgs(remote));
  assert.throws(()=>readArgs([...args,'--phase','no-walls']));
});
