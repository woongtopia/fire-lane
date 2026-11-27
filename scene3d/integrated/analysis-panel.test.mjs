import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bindAnalysisPanel } from './analysis-panel.js';
import { REGISTERED_GCTV_ONLY, UNREGISTERED_VIRTUAL_CAMERA } from '../cctv/camera-registration.js';

// DOM/control regression tests. Browser rendering, actual PNG decoding and server/DB execution are separate.
const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const HASH = 'a'.repeat(64), ROAD = 'DM-analysis-fixture';
const CAMERA_ID = 'CCTV-'+'1'.repeat(32);
const makeRegistered = (index=54) => ({id:`gis-cctv-site-${index}`,source_feature_index:index,
  source_properties:{cctv_site_id:index===54?CAMERA_ID:'CCTV-'+'2'.repeat(32)},position_status:'GIS_POSITION_UNVERIFIED'});
const makeRoad = (id = ROAD, width = 4.3) => ({ id:`${id}:part:0`, source_id:id,
  source_id_field:'seg_uid', source_path:'data/processed/segments.geojson', seg_id:'DMTEST', name:'합성 검사 도로',
  source_properties:{seg_uid:id,width_min_m:width,verdict:'unknown',unknown_reason:width === null ? 'width' : 'cctv'} });
function makeCapture(name = 'GCTV3-1_0001.png') {
  return {filename:name, blob:new Blob(['synthetic PNG transport fixture'],{type:'image/png'}), metadata:{
    kind:'VIRTUAL_CCTV_CAPTURE', version:2, source_kind:'simulation', captured_at:'2026-10-22T01:02:03.000Z',
    image:{width:1920,height:1080,mime_type:'image/png'},
    camera:{gctv_number:3,site_id:'gis-cctv-site-54',source_feature_index:54,cctv_site_id:CAMERA_ID,direction_id:`gis-cctv-site-54:${ROAD}:north`,display_label:'GCTV 3-1',
      config:{height_m:5,heading_deg:30}},
    scene:{sources:[{role:'roads',path:'data/processed/segments.geojson',sha256:HASH}]},
    placement_snapshot:{placements:[{id:'box-1',center_m:[3,4],dimensions_m:{length:2,width:2,height:2}}]},
    weather:{mode:'rain',strength:0.5},lighting:{time_of_day:{period:'night'}},
  }};
}

class Element {
  value=''; textContent=''; disabled=false; open=false; dataset={}; children=[]; attrs={}; handlers=new Map();
  validity={valid:true,badInput:false};
  constructor(id, doc) { this.id=id; this.ownerDocument=doc; }
  addEventListener(type, callback) {
    if(!this.handlers.has(type))this.handlers.set(type,new Set());
    this.handlers.get(type).add(callback);
  }
  removeEventListener(type, callback) { this.handlers.get(type)?.delete(callback); }
  dispatch(type, values={}) {
    const event={type,preventDefault(){this.defaultPrevented=true;},stopPropagation(){this.propagationStopped=true;},...values};
    for(const callback of [...(this.handlers.get(type)??[])])callback(event);
    return event;
  }
  setAttribute(name, value) { this.attrs[name]=String(value); }
  removeAttribute(name) { delete this.attrs[name]; if(name==='src')this.src=''; }
  append(...children) { this.children.push(...children);children.forEach(child=>{child.parent=this;}); }
  replaceChildren(...children) { this.children=[];this.append(...children); }
  remove() { if(this.parent)this.parent.children=this.parent.children.filter(child=>child!==this); }
  click() { if(this.id==='a')this.ownerDocument.downloads.push({href:this.href,download:this.download});this.dispatch('click'); }
  showModal() { this.open=true; }
  close() { this.open=false; }
  getBoundingClientRect() { return this.rect??{left:100,top:200,width:960,height:540}; }
}

function fixture({roads=[makeRoad(),makeRoad('DM-unknown',null)]}={}) {
  const doc={downloads:[],createElement(tag){return new Element(tag,doc);},
    createElementNS(_namespace,tag){return this.createElement(tag);}};
  doc.body=new Element('body',doc);
  const nodes=new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(match=>[match[1],new Element(match[1],doc)]));
  // Preserve actual markup defaults instead of copying the connection defaults into the fixture.
  for(const match of html.matchAll(/<input\b([^>]*)>/g)){
    const id=match[1].match(/\bid="([^"]+)"/)?.[1],value=match[1].match(/\bvalue="([^"]*)"/)?.[1];
    if(id&&value!==undefined)nodes.get(id).value=value;
  }
  const root={ownerDocument:doc,querySelector(selector){return nodes.get(selector.slice(1))??null;}};
  const runs=[],urls=new Map(),revoked=[];
  const objectUrls={createObjectURL(blob){const url=`blob:fixture-${urls.size+1}`;urls.set(url,blob);return url;},
    revokeObjectURL(url){revoked.push(url);}};
  const createRun=options=>{
    const number=runs.length+1;
    const run={options,starts:0,retries:[],stops:0,disposed:0,
      current:{client_run_id:`run-${number}`,photo_id:null,job_id:null,status:'ready',stage:'ready',busy:false,
        result:null,road_status:null,publication_state:'pending',outcome:null,reason_code:null,error:null},
      snapshot(){return structuredClone(this.current);},
      emit(change){this.current={...this.current,...change};options.onChange(this.snapshot());},
      async start(){this.starts++;this.emit({status:'registering',stage:'registering',busy:true});return this.snapshot();},
      async retry(value){this.retries.push(value);this.emit({status:'running',stage:'polling',busy:true});return this.snapshot();},
      stop(){this.stops++;this.emit({status:'stopped',busy:false});},
      dispose(){this.disposed++;},
    };runs.push(run);return run;
  };
  const ui=bindAnalysisPanel({root,site:{roads},createRun,objectUrls,now:()=> '2026-10-22T01:03:00.000Z'});
  const get=id=>nodes.get(id.startsWith('analysis-')||id==='open-analysis'?id:`analysis-${id}`);
  const fill=(id,value)=>{get(id).value=value;};
  const load=(capture=makeCapture())=>{
    ui.setCapture(capture);get('image').naturalWidth=1920;get('image').naturalHeight=1080;get('image').dispatch('load');return capture;
  };
  const valid=()=>{
    for(const [id,value] of Object.entries({'privacy-ref':'simulation-test',
      scenario:'scn-detour-01',expected:'blocked',basis:'독립 배치 근거',
      'expected-width':'1.75'}))fill(id,value);
  };
  const submit=()=>get('form').dispatch('submit');
  return {ui,doc,nodes,get,fill,load,valid,submit,runs,urls,revoked};
}

test('analysis waits for a captured image; original capture stays fixed across later scene changes',()=>{
  const f=fixture();
  assert.equal(f.get('submit').disabled,true);
  f.get('open-analysis').click();assert.equal(f.get('dialog').open,false);
  const capture=f.load();f.valid();const label=f.get('capture-label').textContent,imageUrl=f.get('image').src;
  capture.metadata.camera.config.heading_deg=180;
  capture.metadata.camera.cctv_site_id='CCTV-'+'2'.repeat(32);
  capture.metadata.placement_snapshot.placements[0].center_m[0]=100;
  capture.metadata.captured_at='2026-10-22T02:00:00.000Z';
  f.ui.open();assert.equal(f.get('dialog').open,true);
  f.get('close').click();assert.equal(f.get('dialog').open,false);
  assert.equal(f.get('capture-label').textContent,label);
  assert.equal(f.get('image').src,imageUrl);
  f.submit();
  const {input}=f.runs[0].options;
  assert.equal(input.metadata.captured_at,'2026-10-22T01:02:03.000Z');
  assert.equal(input.manifest.capture.camera.config.heading_deg,30);
  assert.equal(input.manifest.capture.placement_snapshot.placements[0].center_m[0],3);
  assert.equal(input.metadata.road_segment_id,ROAD);
  assert.equal(input.metadata.camera_id,CAMERA_ID);
  assert.equal(input.manifest.road.source_properties.width_min_m,4.3);
  assert.equal(input.manifest.road.source_sha256,HASH);
  assert.deepEqual(input.analysis,{config_id:'cfg-segformer-b2-corridor-v1',vehicle_profile_id:'vehicle-midsize-pumper-team-v1'});
  assert.equal(input.manifest.expected_result.scenario,'blocked');
  assert.equal(input.manifest.expected_result.expected_free_width_m,1.75);
  assert.equal(Object.hasOwn(input.analysis,'expected_result'),false);
  f.ui.dispose();
});

test('team camera selection retains source evidence and can submit its captured image',()=>{
  const f=fixture(),camera={...makeRegistered(),id:CAMERA_ID,source_feature_index:null,
    team_source_feature_index:0,source_path:'web/real-cctv-sites.geojson',source_sha256:HASH};
  const capture=makeCapture();
  Object.assign(capture.metadata.camera,{site_id:camera.id,source_feature_index:null,
    source_path:camera.source_path,source_sha256:camera.source_sha256,team_source_feature_index:0,
    direction_id:`${camera.id}:${ROAD}:north`});
  f.ui.setSelection(camera);f.load(capture);f.valid();f.ui.open();
  assert.equal(f.get('dialog').open,true);
  assert.equal(f.get('submit').disabled,false);
  f.submit();
  assert.equal(f.runs.length,1);
  assert.equal(f.runs[0].options.input.metadata.camera_id,CAMERA_ID);
  assert.equal(f.runs[0].options.input.manifest.capture.camera.source_path,camera.source_path);
  f.ui.dispose();
});

test('virtual selection immediately blocks a prior registered capture and local virtual captures stay unregistrable',()=>{
  const f=fixture(), registered=makeRegistered();
  const virtual={id:'virtual-cctv-1',position_status:'USER_PLACED_VIRTUAL'};
  f.ui.setSelection(registered);f.load();f.valid();f.ui.open();
  assert.equal(f.get('dialog').open,true);assert.equal(f.get('submit').disabled,false);
  f.ui.setSelection(virtual);
  assert.equal(f.get('dialog').open,false);assert.equal(f.get('open-analysis').disabled,true);
  assert.equal(f.get('submit').disabled,true);assert.equal(f.get('availability').hidden,false);
  assert.equal(f.get('availability').textContent,REGISTERED_GCTV_ONLY);
  f.ui.open();f.submit();assert.equal(f.runs.length,0);assert.equal(f.get('dialog').open,false);
  const local=makeCapture('VCCTV1_0001.png');
  Object.assign(local.metadata.camera,{site_id:virtual.id,position_status:'USER_PLACED_VIRTUAL',
    cctv_site_id:null,source_feature_index:null});
  f.load(local);f.valid();f.submit();assert.equal(f.runs.length,0);
  assert.equal(f.get('submit').disabled,true);assert.equal(f.get('open-analysis').disabled,true);
  f.ui.setSelection(registered);f.submit();assert.equal(f.runs.length,0,'virtual photo is not reassigned to the new selection');
  f.load();f.valid();assert.equal(f.get('availability').hidden,true);
  assert.equal(f.get('open-analysis').disabled,false);f.submit();assert.equal(f.runs.length,1);
  assert.equal(f.runs[0].options.input.metadata.camera_id,CAMERA_ID);
  f.ui.dispose();
});

test('unmapped captures block registration; changing registered GCTV retains captured ID and virtual selection blocks retries',()=>{
  const f=fixture(), registered=makeRegistered();
  f.ui.setSelection(registered);
  const missing=makeCapture();delete missing.metadata.camera.cctv_site_id;
  f.load(missing);f.valid();f.submit();assert.equal(f.runs.length,0);
  assert.equal(f.get('open-analysis').disabled,true);assert.match(f.get('availability').textContent,/GIS CCTV ID/);
  f.load();f.valid();f.ui.setSelection({id:'unregistered-camera'});f.submit();
  assert.equal(f.runs.length,0);assert.match(f.get('availability').textContent,/GIS CCTV ID/);
  f.ui.setSelection(makeRegistered(56));f.submit();
  assert.equal(f.runs.length,1);
  assert.equal(f.runs[0].options.input.metadata.camera_id,CAMERA_ID,'registered selection does not rebind the captured photo');
  const run=f.runs[0];f.get('stop').click();assert.equal(f.get('retry').disabled,false);
  f.ui.setSelection({id:'virtual-cctv-1',installation:{kind:'USER_PLACED_VIRTUAL'}});
  assert.equal(f.get('retry').disabled,true);f.get('retry').click();assert.deepEqual(run.retries,[]);
  f.ui.setSelection(null);assert.equal(f.get('open-analysis').disabled,true);
  f.ui.dispose();
});

function makeVirtualCapture() {
  const capture=makeCapture('VCCTV1_0001.png'),id='virtual-cctv-session-105';
  Object.assign(capture.metadata.camera,{site_id:id,cctv_site_id:id,source_feature_index:null,
    position_status:'USER_PLACED_VIRTUAL',direction_id:`${id}-direction-1`,display_label:'가상 CCTV 1',
    server_registration:{camera_id:id,scenario_id:'scenario-abcd',api_base:'https://api.example.test/api/v1',
      display_number:1,longitude:126.92676,latitude:35.14899,heading_deg:30,road_segment_id:ROAD}});
  return capture;
}

test('registered virtual capture automatically locks its saved scenario and road and enables analysis',()=>{
  const f=fixture(),capture=makeVirtualCapture();
  f.ui.setSelection({id:capture.metadata.camera.site_id,position_status:'USER_PLACED_VIRTUAL'});
  f.load(capture);
  assert.equal(f.get('scenario').value,'scenario-abcd');assert.equal(f.get('scenario').readOnly,true);
  assert.equal(f.get('road').value,ROAD);assert.equal(f.get('road').readOnly,true);
  assert.equal(f.get('api-base').value,'https://api.example.test/api/v1');
  assert.equal(f.get('submit').disabled,false);assert.equal(f.get('open-analysis').disabled,false);
  f.ui.open();assert.equal(f.get('dialog').open,true);
  f.fill('expected','blocked');f.fill('basis','서버 저장 시나리오의 배치 근거');f.submit();
  assert.equal(f.runs.length,1);
  assert.equal(f.runs[0].options.input.metadata.camera_id,'virtual-cctv-session-105');
  assert.equal(f.runs[0].options.input.metadata.scenario_id,'scenario-abcd');
  assert.equal(f.runs[0].options.input.metadata.road_segment_id,ROAD);
  f.ui.dispose();
});

test('a new saved capture replaces the prior scenario and keeps the capture-time binding',()=>{
  const f=fixture();f.load(makeVirtualCapture());
  f.fill('expected','normal');f.fill('basis','시나리오 A');f.submit();
  assert.equal(f.runs[0].options.input.metadata.scenario_id,'scenario-abcd');
  const next=makeVirtualCapture();
  next.metadata.camera.server_registration.scenario_id='scenario-bbbb';
  f.load(next);
  assert.equal(f.get('scenario').value,'scenario-bbbb');
  assert.equal(f.get('scenario').readOnly,true);
  next.metadata.camera.server_registration.scenario_id='scenario-cccc';
  f.fill('expected','blocked');f.fill('basis','시나리오 B');f.submit();
  assert.equal(f.runs[0].disposed,1);
  assert.equal(f.runs[1].options.input.metadata.scenario_id,'scenario-bbbb');
  f.ui.dispose();
});

test('a capture without a saved scenario clears prior virtual and manual IDs before registration',()=>{
  for(const previous of ['virtual','manual']) {
    const f=fixture();
    f.load(previous==='virtual' ? makeVirtualCapture() : makeCapture());
    if(previous==='manual')f.fill('scenario','scenario-aaaa');
    f.load(makeCapture('GCTV3-1_0002.png'));
    assert.equal(f.get('scenario').value,'',`${previous} scenario must not leak into a new GCTV photo`);
    assert.equal(f.get('scenario').readOnly,false);
    f.fill('expected','normal');f.fill('basis','새 촬영 조건');f.submit();
    assert.equal(f.runs.length,0);
    assert.match(f.get('status').textContent,/시나리오 ID/);
    f.fill('scenario','scenario-bbbb');f.submit();
    assert.equal(f.runs.length,1);
    assert.equal(f.runs[0].options.input.metadata.scenario_id,'scenario-bbbb');
    f.ui.dispose();
  }
});

test('a GCTV capture uses its own scenario metadata instead of the preceding virtual scenario',()=>{
  const f=fixture();f.load(makeVirtualCapture());
  const next=makeCapture('GCTV3-1_0002.png');next.metadata.scenario_id='scenario-bbbb';
  f.load(next);
  assert.equal(f.get('scenario').value,'scenario-bbbb');
  next.metadata.scenario_id='scenario-cccc';
  f.fill('expected','normal');f.fill('basis','새 GCTV 시나리오');f.submit();
  assert.equal(f.runs.length,1);
  assert.equal(f.runs[0].options.input.metadata.scenario_id,'scenario-bbbb');
  f.ui.dispose();
});

test('invalid capture scenario metadata is cleared and virtual registration remains authoritative',()=>{
  for(const id of [null,undefined,17,{},'', '  ','scenario-abc\nother','a'.repeat(257)]) {
    const f=fixture();f.load(makeVirtualCapture());
    const next=makeCapture();next.metadata.scenario_id=id;f.load(next);
    assert.equal(f.get('scenario').value,'');f.ui.dispose();
  }
  const f=fixture(),capture=makeVirtualCapture();
  capture.metadata.scenario_id='scenario-ffff';f.load(capture);
  assert.equal(f.get('scenario').value,'scenario-abcd');f.ui.dispose();
});

test('a saved virtual capture cannot register under another selected virtual camera or altered form binding',()=>{
  for(const change of [
    f=>f.ui.setSelection({id:'virtual-cctv-other-106',position_status:'USER_PLACED_VIRTUAL'}),
    f=>f.fill('scenario','scenario-ffff'),
    f=>f.fill('road','DM-unknown'),
    f=>f.fill('api-base','https://other.example.test/api/v1'),
  ]) {
    const f=fixture(),capture=makeVirtualCapture();
    f.ui.setSelection({id:capture.metadata.camera.site_id,position_status:'USER_PLACED_VIRTUAL'});
    f.load(capture);f.fill('expected','normal');f.fill('basis','독립 조건');change(f);f.submit();
    assert.equal(f.runs.length,0);assert.equal(f.get('status').dataset.state,'error');f.ui.dispose();
  }
});

test('virtual road ambiguity keeps registration blocked and switching back to GCTV unlocks scenario entry',()=>{
  const f=fixture(),capture=makeVirtualCapture();
  capture.metadata.camera.server_registration.road_segment_id=null;
  capture.metadata.camera.server_registration.road_reason='여러 도로가 같은 방향으로 겹쳐 있습니다.';
  f.ui.setSelection({id:capture.metadata.camera.site_id,position_status:'USER_PLACED_VIRTUAL'});f.load(capture);
  assert.equal(f.get('road').value,'');assert.equal(f.get('submit').disabled,true);
  assert.equal(f.get('availability').textContent,capture.metadata.camera.server_registration.road_reason);
  f.ui.setSelection(makeRegistered());f.load();
  assert.equal(f.get('scenario').readOnly,false);assert.equal(f.get('road').value,ROAD);
  f.ui.dispose();
});

test('same-origin API uses SegFormer without a model input, manual ROI or an expected width',()=>{
  const f=fixture();f.load();f.valid();
  assert.equal(f.get('api-base').value,'/api/v1');
  assert.equal(f.get('config-id'),undefined,'비활성 DaCUP ID를 넣을 설정 입력칸을 두지 않는다');
  assert.equal(f.get('vehicle-id').value,'vehicle-midsize-pumper-team-v1');
  assert.equal(f.get('vehicle-id').disabled,false);
  assert.match(f.get('vehicle-note').textContent,/2\.5 m/);assert.match(f.get('vehicle-note').textContent,/2\.31 m/);
  assert.equal([...f.nodes.keys()].some(id=>id.startsWith('analysis-roi')),false);
  const select=html.match(/<select id="analysis-expected"[^>]*>([\s\S]*?)<\/select>/)?.[1]??'';
  assert.deepEqual([...select.matchAll(/<option value="([^"]+)"/g)].map(match=>match[1]),
    ['normal','detour','blocked','analysis_unavailable']);
  f.fill('api-base','');f.fill('expected-width','');f.submit();
  assert.equal(f.runs.length,1);assert.equal(f.runs[0].options.apiBase,'/api/v1');
  const {input}=f.runs[0].options;
  assert.equal(input.analysis.config_id,'cfg-segformer-b2-corridor-v1');
  assert.equal(input.manifest.expected_result.expected_free_width_m,null);
  assert.equal(Object.hasOwn(input.analysis,'measurement_input'),false);
  assert.equal(Object.hasOwn(input.manifest.analysis_request,'measurement_input'),false);
  assert.equal(input.manifest.vehicle_width_context.decision_width_m,2.5);
  assert.equal(input.manifest.vehicle_width_context.scene_model_width_m,2.31);
  assert.equal(input.manifest.vehicle_width_context.scene_model_modified,false);
  f.ui.dispose();
});

test('the panel has no token field and starts a login-session run',()=>{
  // 실제 HTML에서 입력칸이 없어도 초기화·등록·정리가 모두 동작해야 한다.
  const f=fixture();assert.equal(f.get('api-token'),undefined);
  f.load();f.valid();f.submit();
  assert.equal(f.runs.length,1);assert.equal(Object.hasOwn(f.runs[0].options,'token'),false);
  assert.equal(f.runs[0].options.apiBase,'/api/v1');
  f.ui.dispose();
});

test('API path and vehicle remain editable while the analysis uses SegFormer',()=>{
  const f=fixture();f.load();f.valid();
  f.fill('api-base','/api/v1');
  f.fill('vehicle-id','vehicle-published');f.get('vehicle-id').dispatch('input');
  assert.match(f.get('vehicle-note').textContent,/서버에서 확인/);
  assert.doesNotMatch(f.get('vehicle-note').textContent,/2\.5 m|2\.31 m/);
  f.submit();assert.equal(f.runs.length,1);
  assert.equal(f.runs[0].options.apiBase,'/api/v1');
  assert.equal(Object.hasOwn(f.runs[0].options,'token'),false);
  assert.deepEqual(f.runs[0].options.input.analysis,{config_id:'cfg-segformer-b2-corridor-v1',vehicle_profile_id:'vehicle-published'});
  assert.equal(Object.hasOwn(f.runs[0].options.input.manifest,'vehicle_width_context'),false);
  f.ui.dispose();
});

test('capture direction fixes the road field across image load and later selection; a new capture replaces it',()=>{
  const roadId='DM-193325-283628-1GLE';
  const f=fixture({roads:[makeRoad(roadId),makeRoad()]});
  const capture=makeCapture('GCTV4-3_0001.png');
  Object.assign(capture.metadata.camera,{gctv_number:4,site_id:'gis-cctv-site-56',source_feature_index:56,
    direction_id:`gis-cctv-site-56:${roadId}:south`,display_label:'GCTV 4-3'});
  f.ui.setSelection(makeRegistered(56));f.load(capture);f.valid();
  assert.equal(f.get('road').value,roadId);assert.equal(f.get('road').readOnly,true);
  assert.match(f.get('road-note').textContent,new RegExp(roadId));
  f.ui.setSelection(makeRegistered());
  assert.equal(f.get('road').value,roadId,'changing the view does not rebind the captured photo');
  f.submit();assert.equal(f.runs[0].options.input.metadata.road_segment_id,roadId);
  f.load();assert.equal(f.get('road').value,ROAD);assert.equal(f.get('road').readOnly,true);
  f.ui.dispose();
});

test('missing or unmatched capture direction clears a prior road and blocks registration',()=>{
  const f=fixture();
  for(const directionId of [undefined,null,42,'','direction-3-1','gis-cctv-site-54:not-a-scene-road:north']) {
    f.load();assert.equal(f.get('road').value,ROAD);
    const capture=makeCapture();capture.metadata.camera.direction_id=directionId;
    f.load(capture);f.valid();
    assert.equal(f.get('road').value,'');assert.equal(f.get('road').readOnly,true);
    assert.equal(f.get('submit').disabled,true);
    assert.match(f.get('status').textContent,/촬영 방향의 도로를 장면 자료에서 찾지 못했습니다/);
    f.submit();assert.equal(f.runs.length,0);
    f.fill('road',ROAD);f.submit();assert.equal(f.runs.length,0,'manual values cannot replace missing direction data');
  }
  f.ui.dispose();
});

test('manual road reassignment is rejected but a captured road with null GIS width can be registered',()=>{
  const f=fixture();f.load();f.valid();f.fill('road','DM-unknown');f.submit();
  assert.equal(f.runs.length,0);assert.match(f.get('status').textContent,/도로/);
  assert.equal(f.get('road').readOnly,true);
  const capture=makeCapture();capture.metadata.camera.direction_id='gis-cctv-site-54:DM-unknown:north';
  f.load(capture);f.valid();
  assert.match(f.get('road-note').textContent,/미확정/);assert.match(f.get('road-note').textContent,/서버에서 확인/);
  f.submit();assert.equal(f.runs.length,1);
  const {input}=f.runs[0].options;
  assert.equal(input.metadata.road_segment_id,'DM-unknown');
  assert.equal(input.manifest.road.source_properties.width_min_m,null);
  assert.equal(input.manifest.road.source_properties.verdict,'unknown');
  assert.equal(input.manifest.road.source_properties.unknown_reason,'width');
  assert.equal(Object.hasOwn(input.analysis,'measurement_input'),false);
  f.ui.dispose();
});

test('invalid independent expected widths do not start or lock a run; zero is a valid expectation',()=>{
  const f=fixture();f.load();f.valid();
  for(const value of ['-1','not-a-number','NaN','Infinity']){
    f.fill('expected-width',value);f.submit();
    assert.equal(f.runs.length,0,value);assert.equal(f.get('status').dataset.state,'error');
    assert.equal(f.get('expected-width').disabled,false);
  }
  f.fill('expected-width','0');f.submit();assert.equal(f.runs.length,1);
  assert.equal(f.runs[0].options.input.manifest.expected_result.expected_free_width_m,0);
  f.ui.dispose();
});

test('browser numeric bad input cannot silently become an unspecified expected width',()=>{
  const f=fixture();f.load();f.valid();f.fill('expected-width','');
  f.get('expected-width').validity={valid:false,badInput:true};f.submit();
  assert.equal(f.runs.length,0);assert.equal(f.get('status').dataset.state,'error');
  assert.equal(f.get('expected-width').disabled,false);
  f.get('expected-width').validity={valid:true,badInput:false};f.submit();
  assert.equal(f.runs.length,1);
  assert.equal(f.runs[0].options.input.manifest.expected_result.expected_free_width_m,null);
  f.ui.dispose();
});

test('wrong decoded image size and image load errors keep analysis disabled',()=>{
  const f=fixture();f.ui.setCapture(makeCapture());f.valid();
  f.get('image').naturalWidth=1280;f.get('image').naturalHeight=720;f.get('image').dispatch('load');
  f.submit();assert.equal(f.runs.length,0);assert.equal(f.get('submit').disabled,true);
  assert.match(f.get('status').textContent,/1920×1080/);
  f.get('image').dispatch('error');f.submit();assert.equal(f.runs.length,0);
  assert.match(f.get('status').textContent,/미리보기/);
  f.get('image').naturalWidth=1920;f.get('image').naturalHeight=1080;f.get('image').dispatch('load');
  assert.equal(f.get('submit').disabled,false);f.submit();assert.equal(f.runs.length,1);
  f.ui.dispose();
});

test('duplicate submissions cannot mutate a pending request; stop/retry reuse the session run',()=>{
  const f=fixture();f.load();f.valid();f.submit();f.submit();
  assert.equal(f.runs.length,1);const run=f.runs[0];assert.equal(run.starts,1);
  assert.equal(f.get('submit').disabled,true);
  assert.equal(f.get('road').disabled,true);assert.equal(f.get('stop').disabled,false);
  assert.equal(f.get('expected-width').disabled,true);assert.equal(f.get('expected').disabled,true);
  f.fill('expected-width','99');f.fill('expected','normal');f.submit();
  assert.equal(run.options.input.manifest.expected_result.expected_free_width_m,1.75);
  assert.equal(run.options.input.manifest.expected_result.scenario,'blocked');
  f.get('stop').click();assert.equal(run.stops,1);
  assert.equal(f.get('retry').disabled,false);assert.equal(f.get('road').disabled,true);
  f.get('retry').click();
  assert.equal(f.runs.length,1);assert.deepEqual(run.retries,[undefined]);
  assert.equal(run.options.input.metadata.scenario_id,'scn-detour-01');
  f.ui.dispose();
});

test('new capture disposes the old run, resets expectations and ignores old responses',()=>{
  const f=fixture();f.load();f.valid();f.submit();const old=f.runs[0];
  old.emit({photo_id:'photo-old',job_id:'job-old',status:'running'});
  const previousImage=f.get('image').src;f.load(makeCapture('GCTV4-2_0001.png'));
  assert.equal(old.disposed,1);assert.ok(f.revoked.includes(previousImage));
  assert.equal(f.get('expected').value,'');assert.equal(f.get('basis').value,'');
  assert.equal(f.get('expected-width').value,'');assert.equal(f.get('identifiers').textContent,'');
  const text=f.get('status').textContent;
  old.emit({status:'succeeded',result:{status:'succeeded',color:'green'},busy:false});
  assert.equal(f.get('status').textContent,text);assert.equal(f.get('result').textContent,'분석 전');
  f.valid();f.submit();assert.equal(f.runs.length,2);assert.equal(f.runs[1].options.input.filename,'GCTV4-2_0001.png');
  f.ui.dispose();
});

test('red completion, analysis unavailable, execution error and historical publication remain distinct',()=>{
  const f=fixture();f.load();f.valid();f.submit();const run=f.runs[0];
  run.emit({status:'succeeded',stage:'finished',busy:false,outcome:'blocked',publication_state:'current',
    result:{status:'succeeded',color:'red',raw_free_width_m:2,free_width_m:1.7,vehicle_width_m:2.5},road_status:{version:7}});
  assert.match(f.get('result').textContent,/통행 불가/);assert.match(f.get('status').textContent,/분석 완료/);
  assert.equal(f.get('status').dataset.state,'ready');assert.match(f.get('result').textContent,/현재 도로 상태 반영 확인/);
  run.emit({publication_state:'history_only',road_status:null,result:{status:'succeeded',color:'red',publication_reason_code:'superseded_input'}});
  assert.match(f.get('result').textContent,/이력으로만 저장/);assert.match(f.get('result').textContent,/superseded_input/);
  run.emit({status:'failed',outcome:'analysis_unavailable',result:null,reason_code:'insufficient_road_pixels'});
  assert.equal(f.get('result').textContent,'분석 불가');assert.match(f.get('status').textContent,/insufficient_road_pixels/);
  run.emit({status:'error',outcome:'execution_error',error:{message:'서버 연결 실패'}});
  assert.equal(f.get('result').textContent,'실행 오류');assert.match(f.get('status').textContent,/서버 연결 실패/);
  f.ui.dispose();
});

test('session expiry is shown and retry after login keeps the existing request',async()=>{
  const f=fixture();f.load();f.valid();f.submit();const run=f.runs[0];
  run.emit({photo_id:'photo-retry',job_id:'job-retry',status:'stopped',busy:false});
  const identifiers=f.get('identifiers').textContent,input=run.options.input,retry=run.retry;
  run.retry=()=>{throw new Error('로그인 세션을 확인할 수 없습니다.');};
  assert.doesNotThrow(()=>f.get('retry').click());
  assert.match(f.get('status').textContent,/로그인 세션을 확인할 수 없습니다/);
  assert.equal(f.get('status').dataset.state,'error');
  assert.equal(f.get('retry').disabled,false);
  run.retry=async()=>{throw new Error('로그인이 필요합니다. 팀 사이트에 다시 로그인해 주세요.');};
  f.get('retry').click();await new Promise(resolve=>setImmediate(resolve));
  assert.match(f.get('status').textContent,/팀 사이트에 다시 로그인/);
  assert.equal(f.runs.length,1);assert.equal(run.starts,1);assert.equal(run.disposed,0);
  assert.equal(f.get('identifiers').textContent,identifiers);assert.equal(run.options.input,input);
  assert.equal(f.get('road').disabled,true);assert.equal(f.get('submit').disabled,true);
  run.retry=retry;f.get('retry').click();
  assert.deepEqual(run.retries,[undefined]);assert.equal(f.runs.length,1);
  assert.equal(f.get('identifiers').textContent,identifiers);
  f.ui.dispose();
});

test('a completed red analysis survives a later road-publication lookup error',()=>{
  const f=fixture();f.load();f.valid();f.submit();const run=f.runs[0];
  run.emit({photo_id:'photo-red',job_id:'job-red',status:'succeeded',stage:'verifying',busy:true,
    result:{status:'succeeded',color:'red',raw_free_width_m:2,free_width_m:1.7,vehicle_width_m:2.5},
    outcome:'blocked',publication_state:'pending'});
  assert.match(f.get('result').textContent,/분석 판정: 통행 불가/);
  run.emit({status:'error',stage:'verifying',busy:false,outcome:'execution_error',publication_state:'unverified',
    error:{message:'도로 상태 조회 실패: HTTP 503'},road_status:null});
  const result=f.get('result').textContent;
  assert.match(result,/분석 판정: 통행 불가/);assert.match(result,/판정용 폭: 1\.700 m/);
  assert.match(result,/현재 도로 상태 반영 미확인/);assert.doesNotMatch(result,/현재 도로 판정:|조회한 도로 상태 버전:/);
  assert.match(f.get('status').textContent,/도로 상태 조회 실패: HTTP 503/);
  assert.doesNotMatch(f.get('status').textContent,/확인 중/);
  assert.equal(f.get('status').dataset.state,'error');assert.equal(f.get('retry').disabled,false);
  assert.match(f.get('identifiers').textContent,/photo-red/);assert.match(f.get('identifiers').textContent,/job-red/);
  run.emit({status:'stopped',busy:false,error:null});
  assert.match(f.get('status').textContent,/조회 중지/);assert.doesNotMatch(f.get('status').textContent,/확인 중/);
  f.ui.dispose();
});

test('AI analysis, effective road passability and manual review are displayed independently',()=>{
  const f=fixture();f.load();f.valid();f.submit();
  f.runs[0].emit({status:'succeeded',stage:'finished',busy:false,outcome:'blocked',publication_state:'current',
    result:{status:'succeeded',color:'red',raw_free_width_m:2,free_width_m:1.7,vehicle_width_m:2.5},
    road_status:{version:8,effective_passability:'passable',
      manual_judgment:{decision:'passable',status:'active',reason:'현장 확인 후 통행 승인'}}});
  const result=f.get('result').textContent;
  assert.match(result,/분석 판정: 통행 불가/);assert.match(result,/현재 도로 판정: 통행 가능/);
  assert.match(result,/사람 검토: 통행 가능 · active · 현장 확인 후 통행 승인/);
  assert.match(result,/조회한 도로 상태 버전: 8/);
  assert.equal(f.get('status').dataset.state,'ready');
  f.ui.dispose();
});

test('export preserves input and request IDs without credentials; disposal removes listeners and resources',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=fixture();f.load();f.valid();f.submit();const run=f.runs[0];
  run.emit({photo_id:'photo-1',job_id:'job-1',status:'stopped',busy:false});
  f.get('export').click();assert.equal(f.doc.downloads.length,1);
  const download=f.doc.downloads[0],encoded=await f.urls.get(download.href).text(),record=JSON.parse(encoded);
  assert.equal(download.download,'GCTV3-1_0001.analysis.json');
  assert.equal(record.run.photo_id,'photo-1');assert.equal(record.run.job_id,'job-1');
  assert.equal(record.run.client_run_id,'run-1');assert.equal(record.dataset_id,'simulation');
  assert.equal(record.registration_metadata.road_segment_id,ROAD);
  assert.deepEqual(record.analysis_input,{config_id:'cfg-segformer-b2-corridor-v1',vehicle_profile_id:'vehicle-midsize-pumper-team-v1'});
  assert.equal(record.experiment_manifest.expected_result.scenario,'blocked');
  assert.equal(record.experiment_manifest.expected_result.expected_free_width_m,1.75);
  assert.equal(Object.hasOwn(record.experiment_manifest.analysis_request,'measurement_input'),false);
  assert.equal(encoded.includes('"roi"'),false);
  assert.equal(Object.hasOwn(run.options,'token'),false);assert.equal(encoded.includes('Authorization'),false);
  const imageUrl=f.get('image').src;f.ui.open();f.ui.dispose();f.ui.dispose();
  assert.equal(run.disposed,1);assert.equal(f.get('api-token'),undefined);assert.equal(f.get('dialog').open,false);
  assert.equal(f.get('image').src,'');assert.ok(f.revoked.includes(imageUrl));assert.equal(f.get('open-analysis').disabled,true);
  for(const node of f.nodes.values())for(const handlers of node.handlers.values())assert.equal(handlers.size,0,node.id);
  f.get('form').dispatch('submit');assert.equal(f.runs.length,1);
  const before=f.get('status').textContent;run.emit({status:'succeeded'});assert.equal(f.get('status').textContent,before);
  t.mock.timers.tick(1000);assert.ok(f.revoked.includes(download.href));
});


test('a loaded camera missing from server registry cannot open, submit or retry photo registration',()=>{
  const f=fixture(),capture=makeVirtualCapture();
  capture.metadata.camera.cctv_site_id=null;
  capture.metadata.camera.registration_reason=UNREGISTERED_VIRTUAL_CAMERA;
  delete capture.metadata.camera.server_registration;
  f.ui.setSelection({id:capture.metadata.camera.site_id,position_status:'USER_PLACED_VIRTUAL'});
  f.load(capture);
  assert.equal(f.get('open-analysis').disabled,true);
  assert.equal(f.get('submit').disabled,true);
  assert.equal(f.get('retry').disabled,true);
  assert.equal(f.get('availability').textContent,UNREGISTERED_VIRTUAL_CAMERA);
  f.valid();f.submit();
  assert.equal(f.runs.length,0,'no photo or analysis request is created');
  f.load(makeVirtualCapture());f.fill('expected','normal');f.fill('basis','새 서버 등록 확인');f.submit();
  assert.equal(f.runs.length,1,'fresh confirmed capture can register');
  f.ui.dispose();
});
