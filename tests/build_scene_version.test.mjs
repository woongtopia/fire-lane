/* Synthetic expansion inputs test generation without depending on ignored local files.
   The optional real-input check below is a compatibility check, not a field/KPI test. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {sceneFingerprint,sceneVersionDocument} from '../scene3d/integrated/scene-fingerprint.js';
import {loadExpandedCctvReview} from '../scene3d/cctv/expansion-review.js';
import {VEHICLE_CATALOG} from '../scene3d/vehicles/catalog.js';
import {ROAD_SIDE_WALL_SPEC} from '../scene3d/gis/roadside-walls.js';
import {buildSceneVersion,loadSceneFingerprintInputs,writeSceneVersion,SCENE_VERSION_PATH} from '../tools/build_scene_version.mjs';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const encode=value=>Buffer.from(JSON.stringify(value));
const legacy=({site,cameraData,profiles,roadsideWalls})=>hash(JSON.stringify({site,cameraData,profiles,roadsideWalls}));
const sample=()=>({site:{second:2,first:1},cameraData:{cameras:[]},profiles:[{model_id:'one'},{model_id:'two'}],
  roadsideWalls:{revision:'synthetic-walls',height_m:10}});

function fixture(){
  const paths=new Map();
  for(const path of ['scene3d/gis/generated/site.json','scene3d/cctv/generated/cameras.json',
    ...VEHICLE_CATALOG.map(item=>`scene3d/vehicles/generated/${item.profileFile}`)]) {
    paths.set(path,readFileSync(resolve(ROOT,path)));
  }
  const site=JSON.parse(paths.get('scene3d/gis/generated/site.json'));
  const cameras=JSON.parse(paths.get('scene3d/cctv/generated/cameras.json'));
  const scope={label:'Synthetic version-generator expansion',scope_sha256:'a'.repeat(64),display_buffer_m:0,
    meaning:'No additional cameras or roads; generator transport fixture only.'};
  const expansion={kind:'GIS_AREA_EXPANSION',version:1,base_site_sha256:hash(paths.get('scene3d/gis/generated/site.json')),
    frame:site.frame,selection:scope,roads:[site.roads.find(road=>road.selected)],buildings:[],bounds:site.bounds,sources:site.sources};
  paths.set('scene3d/gis/generated/expansion.json',encode(expansion));
  paths.set('scene3d/cctv/generated/camera-expansion.json',encode({kind:'CCTV_AREA_EXPANSION',version:1,
    frame:site.frame,site_sha256:expansion.base_site_sha256,
    base_cameras_sha256:hash(paths.get('scene3d/cctv/generated/cameras.json')),
    gis_expansion_sha256:hash(paths.get('scene3d/gis/generated/expansion.json')),
    source:cameras.source,selection:scope,cameras:[]}));
  const calls=[];
  const fetchImpl=async(url,options)=>{
    calls.push({url,options});
    const path=new URL(url).pathname.replace(/^\/release\//,'');
    return paths.has(path) ? new Response(paths.get(path)) : new Response('missing',{status:404});
  };
  return {paths,calls,fetchImpl,options:{baseUrl:'https://scene.test/release/',fetchImpl}};
}

test('shared fingerprint preserves the pre-change JSON order and values',async()=>{
  const input=sample(),before=structuredClone(input);
  assert.equal(await sceneFingerprint(input),legacy(input));
  assert.deepEqual(input,before);
  const reordered={...input,site:{first:1,second:2}};
  assert.notEqual(await sceneFingerprint(reordered),await sceneFingerprint(input),'do not sort nested object keys');
  assert.notEqual(await sceneFingerprint({...input,profiles:[...input.profiles].reverse()}),await sceneFingerprint(input));
  assert.notEqual(await sceneFingerprint({...input,roadsideWalls:{...input.roadsideWalls,revision:'changed'}}),await sceneFingerprint(input));
  assert.equal(await sceneFingerprint({...input,roadsideWalls:null}),legacy({...input,roadsideWalls:null}),
    'standalone playground retains its null wall specification');
});

test('descriptor contains only the three contract fields and rejects missing fingerprint inputs',async()=>{
  const input=sample(),document=await sceneVersionDocument(input);
  const schema=JSON.parse(readFileSync(resolve(ROOT,'src/contracts/scene_version.schema.json')));
  assert.deepEqual(Object.keys(document).sort(),schema.required.slice().sort());
  assert.equal(document.format,schema.properties.format.const);assert.equal(document.version,schema.properties.version.const);
  assert.equal(document.scene_fingerprint,legacy(input));
  for(const patch of [{site:null},{cameraData:[]},{profiles:[]},{profiles:[null]},{roadsideWalls:undefined}]) {
    await assert.rejects(sceneFingerprint({...input,...patch}),/자료가 없습니다/);
  }
});

test('generator reuses the runtime expansion loader and catalog ordering for synthetic transport inputs',async()=>{
  const f=fixture(),controller=new AbortController();
  const {document,inputs}=await buildSceneVersion({...f.options,signal:controller.signal});
  const runtime=await loadExpandedCctvReview({siteBytes:f.paths.get('scene3d/gis/generated/site.json'),
    cameraBytes:f.paths.get('scene3d/cctv/generated/cameras.json'),
    gisExpansionUrl:'scene3d/gis/generated/expansion.json',cameraExpansionUrl:'scene3d/cctv/generated/camera-expansion.json',
    fetcher:async path=>new Response(f.paths.get(path))});
  assert.deepEqual(inputs.site,runtime.site);assert.deepEqual(inputs.cameraData,runtime.data);
  assert.deepEqual(inputs.profiles.map(profile=>profile.model_id),VEHICLE_CATALOG.map(item=>item.modelId));
  assert.deepEqual(inputs.roadsideWalls,ROAD_SIDE_WALL_SPEC);
  assert.equal(document.scene_fingerprint,legacy(inputs));
  assert.equal(f.calls.length,VEHICLE_CATALOG.length+4);
  for(const {url,options} of f.calls){
    assert.ok(url.startsWith('https://scene.test/release/scene3d/'));
    assert.deepEqual(options,{cache:'no-store',redirect:'error',signal:controller.signal});
  }
  const oldWalls={...ROAD_SIDE_WALL_SPEC,revision:'synthetic-old-wall'};
  const compared=await loadSceneFingerprintInputs({...f.options,roadsideWalls:oldWalls});
  assert.equal(compared.roadsideWalls,oldWalls);
  assert.notEqual(await sceneFingerprint(compared),document.scene_fingerprint);
});

test('missing expansion and changed provenance never publish a fallback scene',async()=>{
  const absent=fixture();absent.paths.delete('scene3d/gis/generated/expansion.json');
  await assert.rejects(buildSceneVersion(absent.options),/읽지 못했습니다|입력이 없습니다/);
  const changed=fixture(),path='scene3d/gis/generated/site.json';
  changed.paths.set(path,Buffer.concat([changed.paths.get(path),Buffer.from('\n')]));
  await assert.rejects(buildSceneVersion(changed.options),/SHA-256|자료 오류/);
});

test('profile mismatch, invalid JSON and unsafe source URLs fail without writing',async()=>{
  const f=fixture(),path=`scene3d/vehicles/generated/${VEHICLE_CATALOG[0].profileFile}`;
  f.paths.set(path,encode({model_id:'different'}));
  await assert.rejects(buildSceneVersion(f.options),/모델 ID가 다릅니다/);
  f.paths.set(path,Buffer.from('{broken'));
  await assert.rejects(buildSceneVersion(f.options),/JSON/);
  for(const baseUrl of ['file:///tmp/','https://name:secret@scene.test/','https://scene.test/?token=secret']) {
    await assert.rejects(buildSceneVersion({...f.options,baseUrl}),/기준 주소/);
  }
  await assert.rejects(loadSceneFingerprintInputs({...f.options,catalog:[{modelId:'bad',profileFile:'../private.json'}]}),/카탈로그/);
});

test('cancelled reads do not return a fingerprint',async()=>{
  const controller=new AbortController();controller.abort();let reads=0;
  await assert.rejects(buildSceneVersion({baseUrl:'https://scene.test/',signal:controller.signal,
    fetchImpl:async()=>{reads++;throw new Error();}}),error=>error===controller.signal.reason);
  assert.equal(reads,0);
  const f=fixture(),late=new AbortController();
  await assert.rejects(buildSceneVersion({...f.options,signal:late.signal,fetchImpl:async(...args)=>{
    const response=await f.fetchImpl(...args);late.abort();return response;
  }}),error=>error===late.signal.reason);
});

test('writer creates the descriptor with UTF-8/LF and replaces its prior generated value',async()=>{
  const temporary=await mkdtemp(join(tmpdir(),'firelane-scene-version-'));
  try{
    const output=join(temporary,'scene-version.json'),document=await sceneVersionDocument(sample());
    await writeSceneVersion(output,document);assert.equal(await readFile(output,'utf8'),`${JSON.stringify(document,null,2)}\n`);
    const next=await sceneVersionDocument({...sample(),roadsideWalls:null});await writeSceneVersion(output,next);
    assert.deepEqual(JSON.parse(await readFile(output,'utf8')),next);
  }finally{await rm(temporary,{recursive:true,force:true});}
});

test('CLI rejects mixing this source revision with another release root before creating output',async()=>{
  const temporary=await mkdtemp(join(tmpdir(),'firelane-scene-version-cli-'));
  try{
    const output=join(temporary,'scene-version.json');
    const result=spawnSync(process.execPath,[resolve(ROOT,'tools/build_scene_version.mjs'),'--root',temporary,'--output',output],
      {encoding:'utf8',cwd:ROOT});
    assert.equal(result.status,1);assert.match(result.stderr,/scene_version_failed/);assert.equal(existsSync(output),false);
  }finally{await rm(temporary,{recursive:true,force:true});}
});

const realInputs=['scene3d/gis/generated/expansion.json','scene3d/cctv/generated/camera-expansion.json']
  .every(path=>existsSync(resolve(ROOT,path)));
test('available actual input files keep the existing runtime fingerprint', {skip:!realInputs},async()=>{
  const {document,inputs}=await buildSceneVersion({root:ROOT});
  assert.equal(document.scene_fingerprint,legacy(inputs));
  assert.ok(inputs.site.roads.length>0);assert.ok(inputs.cameraData.cameras.length>0);
  assert.equal(SCENE_VERSION_PATH,'scene3d/integrated/scene-version.json');
});
