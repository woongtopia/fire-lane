/* 지문이 다른 저장 시나리오 옮기기 도구. 합성 확장 자료로 Git 제외 파일 없이 검사한다.
   운영 시나리오의 검증 결과는 EXP-20261123-12에 기록한다. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {link,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile,spawnSync} from 'node:child_process';
import {promisify} from 'node:util';
import {VEHICLE_CATALOG} from '../scene3d/vehicles/catalog.js';
import {readScenario} from '../scene3d/integrated/scenario-session.js';
import {buildSceneVersion,loadSceneReview} from '../tools/build_scene_version.mjs';
import {migrateScenario} from '../tools/migrate_scene_scenario.mjs';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const encode=value=>Buffer.from(JSON.stringify(value));

function fixture(){
  const paths=new Map();
  for(const path of ['scene3d/gis/generated/site.json','scene3d/cctv/generated/cameras.json',
    ...VEHICLE_CATALOG.map(item=>`scene3d/vehicles/generated/${item.profileFile}`)]) {
    paths.set(path,readFileSync(resolve(ROOT,path)));
  }
  const site=JSON.parse(paths.get('scene3d/gis/generated/site.json'));
  const cameras=JSON.parse(paths.get('scene3d/cctv/generated/cameras.json'));
  const scope={label:'Synthetic migration expansion',scope_sha256:'a'.repeat(64),display_buffer_m:0,
    meaning:'No additional cameras or roads; migration tool fixture only.'};
  const road=site.roads.find(item=>item.selected);
  const expansion={kind:'GIS_AREA_EXPANSION',version:1,base_site_sha256:hash(paths.get('scene3d/gis/generated/site.json')),
    frame:site.frame,selection:scope,roads:[road],buildings:[],bounds:site.bounds,sources:site.sources};
  paths.set('scene3d/gis/generated/expansion.json',encode(expansion));
  paths.set('scene3d/cctv/generated/camera-expansion.json',encode({kind:'CCTV_AREA_EXPANSION',version:1,
    frame:site.frame,site_sha256:expansion.base_site_sha256,
    base_cameras_sha256:hash(paths.get('scene3d/cctv/generated/cameras.json')),
    gis_expansion_sha256:hash(paths.get('scene3d/gis/generated/expansion.json')),
    source:cameras.source,selection:scope,cameras:[]}));
  const fetchImpl=async url=>{
    const path=new URL(url).pathname.replace(/^\/release\//,'');
    return paths.has(path) ? new Response(paths.get(path)) : new Response('missing',{status:404});
  };
  const [a,b]=road.points;
  return {paths,road,fetchImpl,options:{baseUrl:'https://scene.test/release/',fetchImpl},
    roadPoint:[(a[0]+b[0])/2,(a[1]+b[1])/2]};
}

async function serve(f){
  const {document}=await buildSceneVersion(f.options);
  f.paths.set('scene3d/integrated/scene-version.json',encode(document));
  return document.scene_fingerprint;
}

const obstacle=(number,center)=>({id:`trial-obstacle-${number}`,label:`시험 장애물 ${number}`,center_m:center,heading_deg:0,
  dimensions_m:{length:0.5,width:0.5,height:0.5},source_kind:'OBSTACLE_TRIAL',value_status:'TEST',shape:'cube',object_role:'obstruction'});
const saved=(fingerprint,placements,selection={direction_id:null,object_id:null})=>JSON.stringify({
  format:'firelane.scene3d-scenario',version:1,scene_fingerprint:fingerprint,saved_at:'2026-11-19T00:22:18.606Z',
  placements,virtual_cameras:[],environment:{period:'day',appearance:'realistic',
    weather:{weather:{mode:'clear',strength:0,phase_s:0},preferredStrength:0.5,animated:true}},
  view:{mode:'top',position:[20,180,40.0018],target:[20,0,40],up:[0,1,0]},
  faults:[],selection,panels:{sidebar_collapsed:false,top_collapsed:false,preview_collapsed:false,objects_open:false}});

test('migrates an old-fingerprint scenario only after the current-scene restore checks pass',async()=>{
  const f=fixture(),current=await serve(f);
  const text=saved('b'.repeat(64),[obstacle(1,f.roadPoint)],{direction_id:null,object_id:'trial-obstacle-1'});
  const {report,document}=await migrateScenario(text,f.options);
  assert.equal(report.status,'migrated');
  assert.equal(report.source.document_sha256,hash(text));
  assert.equal(report.scene.scene_fingerprint,current);
  assert.equal(report.scene.server_version_match,true);
  assert.equal(report.checks.placements.checked,1);
  assert.ok(Object.values(report.checks).every(check=>check.ok));
  assert.equal(document.scene_fingerprint,current);
  const original=JSON.parse(text);
  for(const key of report.output.unchanged_fields)assert.deepEqual(document[key],original[key],key);
  // 3D 파일 불러오기는 지문이 현재 값인 결과만 받는다. 원본은 여전히 거절한다.
  assert.deepEqual(readScenario(JSON.stringify(document),current).placements,original.placements);
  assert.throws(()=>readScenario(text,current),/현재 자료가 다릅니다/);
});

test('a stored fault on a registered direction must specify its mode',async()=>{
  const f=fixture();await serve(f);
  const {roadSites}=await loadSceneReview(f.options);
  const [siteId,site]=[...roadSites].find(([,site])=>site.directions.length);
  const fault={site_id:siteId,direction_id:site.directions[0].id};
  const scenario=JSON.parse(saved('b'.repeat(64),[]));
  scenario.faults=[fault];
  const missing=await migrateScenario(JSON.stringify(scenario),f.options);
  assert.equal(missing.report.status,'blocked');
  assert.equal(missing.document,null);
  assert.deepEqual(missing.report.checks.faults.failures.map(item=>[item.direction_id,item.code]),
    [[fault.direction_id,'INVALID_FAULT']]);
  fault.mode='camera_offline';
  const valid=await migrateScenario(JSON.stringify(scenario),f.options);
  assert.equal(valid.report.status,'migrated');
  assert.deepEqual(valid.document.faults,[fault]);
});

test('reports every failing record and writes no document',async()=>{
  const f=fixture();await serve(f);
  const [profile]=VEHICLE_CATALOG;
  const wrongSize={id:'trial-vehicle-1',label:'시험 차량',center_m:f.roadPoint,heading_deg:0,
    dimensions_m:{length:1,width:1,height:1},source_kind:'VEHICLE_TRIAL',value_status:'TEST',
    model_id:profile.modelId,size_basis:'WITH_MIRRORS',object_role:'obstruction'};
  const text=saved('b'.repeat(64),[obstacle(1,[1e6,1e6]),wrongSize,obstacle(2,f.roadPoint)],
    {direction_id:'missing-direction',object_id:null});
  const {report,document}=await migrateScenario(text,f.options);
  assert.equal(report.status,'blocked');
  assert.equal(document,null);
  assert.deepEqual(report.checks.placements.failures.map(item=>[item.record_id,item.code]),
    [['trial-obstacle-1','OUT_OF_TRIAL_BOUNDS'],['trial-vehicle-1','VEHICLE_DIMENSIONS_MISMATCH']]);
  assert.deepEqual(report.checks.selection.failures.map(item=>item.code),['UNKNOWN_DIRECTION']);
});

test('leaves already-current scenarios alone and refuses a different server version',async()=>{
  const f=fixture(),current=await serve(f);
  const same=await migrateScenario(saved(current,[obstacle(1,f.roadPoint)]),f.options);
  assert.equal(same.report.status,'already_current');
  assert.equal(same.document,null);
  f.paths.set('scene3d/integrated/scene-version.json',
    encode({format:'firelane.scene3d-version',version:1,scene_fingerprint:'c'.repeat(64)}));
  await assert.rejects(migrateScenario(saved('b'.repeat(64),[obstacle(1,f.roadPoint)]),f.options),/지문이 다릅니다/);
  await assert.rejects(migrateScenario('{"scene_fingerprint":"x"}',f.options),/지문을 읽을 수 없습니다/);
});

test('rejects unknown source fields without disclosing them and refuses timestamps that would change',async()=>{
  const f=fixture();
  const original=JSON.parse(saved('b'.repeat(64),[]));
  const unrecognized={...original, unexpected_private_field:'synthetic-private-value'};
  await assert.rejects(migrateScenario(JSON.stringify(unrecognized),f.options),error=>{
    assert.match(error.message,/지원하지 않는 최상위 필드/);
    assert.doesNotMatch(error.message,/unexpected_private_field|synthetic-private-value/);
    return true;
  });
  const offsetTimestamp={...original,saved_at:'2026-11-19T09:22:18.606+09:00'};
  await assert.rejects(migrateScenario(JSON.stringify(offsetTimestamp),f.options),/저장 시각.*ISO UTC/);
});

test('CLI keeps option errors bounded',()=>{
  const run=args=>spawnSync(process.execPath,[resolve(ROOT,'tools/migrate_scene_scenario.mjs'),...args],{encoding:'utf8'});
  const help=run(['--help']);
  assert.equal(help.status,0);
  assert.match(help.stdout,/--input <saved.json> --output <new.json>/);
  const bad=run(['--input','same.json','--output','same.json']);
  assert.equal(bad.status,1);
  assert.match(bad.stderr,/^scenario_migration_failed: /m);
});

test('CLI writes separate new files, protects aliases, and keeps blocked results out of the output',async t=>{
  const f=fixture(), current=await serve(f);
  const server=createServer((request,response)=>{
    const data=f.paths.get(request.url.slice(1));
    response.writeHead(data ? 200 : 404);
    response.end(data);
  });
  await new Promise((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done);});
  t.after(()=>new Promise(done=>server.close(done)));
  const folder=await mkdtemp(resolve(tmpdir(),'firelane-migration-test-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const run=(...args)=>promisify(execFile)(process.execPath,[resolve(ROOT,'tools/migrate_scene_scenario.mjs'),
    '--base-url',`http://127.0.0.1:${server.address().port}/`,...args],{cwd:folder,encoding:'utf8',timeout:30000});
  const original=saved('b'.repeat(64),[obstacle(1,f.roadPoint)]);
  const input=resolve(folder,'source.json');
  const originalBytes=Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from(original,'utf8')]);
  await writeFile(input,originalBytes);
  const argumentsFor=(output,report)=>['--input',input,'--output',output,'--report',report];
  for(const [output,report] of [['source.json','check.json'],['result.json','source.json'],['result.json','./result.json']]) {
    await assert.rejects(run(...argumentsFor(output,report)),error=>error.code===1);
  }
  assert.deepEqual(await readdir(folder),['source.json']);
  await link(input,resolve(folder,'other-name.json'));
  await assert.rejects(run(...argumentsFor('unused.json','other-name.json')),error=>error.code===1);
  const result=await run(...argumentsFor('result.json','check.json'));
  assert.match(result.stdout,/scenario_migration migrated/);
  const bytes=await readFile(resolve(folder,'result.json'));
  const report=JSON.parse(await readFile(resolve(folder,'check.json'),'utf8'));
  assert.deepEqual(JSON.parse(bytes),{...JSON.parse(original),scene_fingerprint:current});
  assert.equal(report.source.document_sha256,hash(originalBytes));
  assert.equal(report.output.sha256,hash(bytes));
  await assert.rejects(run(...argumentsFor('result.json','unused.json')),error=>error.code===1);
  await assert.rejects(run(...argumentsFor('unused.json','check.json')),error=>error.code===1);
  assert.deepEqual(await readFile(input),originalBytes);
  assert.deepEqual(await readFile(resolve(folder,'result.json')),bytes);

  await writeFile(resolve(folder,'blocked.json'),saved('b'.repeat(64),[obstacle(1,[1e6,1e6])]));
  await assert.rejects(run('--input','blocked.json','--output','unused.json','--report','blocked-report.json'),error=>error.code===2);
  assert.equal(JSON.parse(await readFile(resolve(folder,'blocked-report.json'),'utf8')).status,'blocked');
  const unchanged=await run('--input','result.json','--output','unused.json','--report','same-report.json');
  assert.match(unchanged.stdout,/scenario_migration already_current/);
  assert.equal((await readdir(folder)).includes('unused.json'),false);
});
