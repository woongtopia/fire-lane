import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {test} from 'node:test';
import { isSkippedCaptureItem } from '../cctv/capture-outcome.js';

const entry=new URL('./index.html',import.meta.url);
const legacyEntry=new URL('../vehicles/playground/index.html',import.meta.url);
const html=readFileSync(entry,'utf8');
const legacy=readFileSync(legacyEntry,'utf8');
const ids=(source)=>[...source.matchAll(/\bid="([^"]+)"/g)].map((match)=>match[1]);
const moduleSources=(source)=>[...source.matchAll(/<script\s+type="module"\s+src="([^"]+)"/g)].map((match)=>match[1]);

test('통합 HTML은 공유 차량 컨트롤러의 기존 DOM 접점을 빠짐없이 제공한다',()=>{
  const actual=ids(html);
  assert.equal(new Set(actual).size,actual.length,'DOM ID 중복');
  // 통합 화면은 검색·본문 접기·객체 우클릭 회전을 쓰며 공용 바인더는 제거한 버튼을 선택적으로 연결한다.
  for (const id of ids(legacy).filter((id)=>!['camera','close-preview','focus','rotate','rotate-left','road-focus'].includes(id))) assert.ok(actual.includes(id),`기존 접점 누락: ${id}`);
  for (const id of ['focus','rotate','rotate-left','road-focus']) assert.ok(!actual.includes(id),`제거한 조작 잔존: ${id}`);
  assert.ok(ids(legacy).includes('camera'));
  assert.ok(!actual.includes('camera'));
  for (const id of ['camera-picker','camera-search','camera-clear','camera-result-count','camera-results',
    'camera-no-results','camera-pagination','camera-previous','camera-next','camera-page',
    'camera-outside-results','camera-directions']) assert.ok(actual.includes(id),`검색 접점 누락: ${id}`);
  for (const id of ['summary-roads','summary-buildings','summary-cameras','summary-vehicles',
    'appearance-toggle','appearance-note','data-color-legend']) {
    assert.ok(actual.includes(id),`통합 접점 누락: ${id}`);
  }
});

test('통합 화면은 도로 확대 선택창 없이 준비하고 독립 차량 화면은 기존 선택·이동을 유지한다',()=>{
  assert.ok(ids(legacy).includes('road-focus'));
  assert.ok(!ids(html).includes('road-focus'));
  const source=readFileSync(new URL(moduleSources(html)[0],entry),'utf8');
  const start=source.indexOf("  const roadFocus=$('road-focus');");
  const end=source.indexOf('  const cameraOptions=',start);
  const eventStart=source.indexOf("  if (roadFocus) listen(roadFocus,'change',");
  const eventEnd=source.indexOf("  listen(window,'keydown',",eventStart);
  assert.ok(start>=0 && end>start && eventStart>=0 && eventEnd>eventStart);
  const run=new Function('$','document','site','listen','cancel','view',
    source.slice(start,end)+'\n'+source.slice(eventStart,eventEnd));
  const site={roads:[
    {id:'road-a',selected:true,seg_id:'A',name:'백서로',points:[[0,0],[1,2],[3,4]]},
    {id:'road-b',selected:false,seg_id:'B',points:[[5,6],[7,8]]},
    {id:'road-c',selected:true,seg_id:'C',points:[[9,10],[11,12]]},
  ]};
  const before=structuredClone(site);
  const unexpected=()=>assert.fail('선택창이 없는 통합 화면은 도로 옵션·이벤트를 만들지 않는다');
  run(()=>null,{createElement:unexpected},site,unexpected,unexpected,{focus:unexpected});
  const select={value:'',options:[],append(option){this.options.push(option);}},calls=[];
  let change;
  run(()=>select,{createElement:()=>({})},site,(target,type,handler)=>{
    assert.equal(target,select);assert.equal(type,'change');change=handler;
  },()=>calls.push(['cancel']),{focus:(point,span)=>calls.push(['focus',point,span])});
  assert.deepEqual(select.options.map(({value,textContent})=>[value,textContent]),[
    ['road-a','A · 백서로'],['road-c','C · 대상 도로'],
  ]);
  select.value='road-a';change();
  assert.deepEqual(calls,[['cancel'],['focus',[1,2],38]]);
  calls.length=0;select.value='';change();
  assert.deepEqual(calls,[],'기본 안내 옵션을 고르면 현재 관찰 위치를 유지한다');
  assert.deepEqual(site,before,'도로 좌표와 선택 자료를 수정하지 않는다');
});

test('방향·촬영설정·근거는 미리보기 카드에 있고 왼쪽 중복 조작은 제거한다',()=>{
  const sidebar=html.match(/<aside\b[^>]*>([\s\S]*?)<\/aside>/)[1];
  const card=html.match(/<article id="preview-card"[^>]*>([\s\S]*?)<\/article>/)[1];
  for (const id of ['camera-selected','camera-focus','show-frustum','close-preview']) assert.ok(!ids(html).includes(id),`제거 대상 잔존: ${id}`);
  assert.ok(ids(sidebar).includes('camera-results'),'검색 결과 목록 유지');
  assert.ok(!ids(sidebar).includes('camera-directions'),'방향은 왼쪽이 아닌 카드 소유');
  for (const id of ['preview-title','preview-site','collapse-preview','preview-body','camera-directions',
    'preview-screen','settings-details','camera-settings','trial-position-note','source-details','source-info','direction-heading-label','direction-shortcuts-hint']) {
    assert.ok(ids(card).includes(id),`카드 접점 누락: ${id}`);
  }
  assert.match(card,/aria-controls="preview-resize-handles preview-body"/);
  for (const id of ['preview-resize-handles','preview-resize-left','preview-resize-top','preview-resize-corner']) {
    assert.ok(ids(card).includes(id),`크기 조절 접점 누락: ${id}`);
  }
  assert.doesNotMatch(card,/type="range"|reset-preview-size/,'이전 크기 슬라이더는 사용하지 않는다');
  assert.match(card,/가상 화면 · 실제 영상 아님/);
  assert.match(card,/화각 임시 · 실제 가림 미검증/);
  assert.match(card,/현장 확인값은 아닙니다/);
  assert.doesNotMatch(card,/<details[^>]*\bopen\b/,'상세 정보는 기본 접힘');
  const source=readFileSync(new URL(moduleSources(html)[0],entry),'utf8');
  assert.match(source,/previewClipElements=\[\$\('preview-card'\),.*\$\('preview-body'\)/);
  assert.match(source,/scrollElement:window/,'기존 페이지 스크롤 렌더 유지');
  assert.match(source,/scrollElement:\$\('preview-body'\)/);
  assert.match(source,/toggleElements:\[\$\('settings-details'\),\$\('source-details'\)\]/);
  assert.match(source,/directionRoot:\$\('camera-directions'\)/);
  assert.ok(ids(legacy).includes('close-preview'),'기존 차량 화면 닫기 유지');
});

test('GCTV·CCTV 이름 검색을 제공하고 지점 목록·페이지는 기본 접힘 안에 둔다',()=>{
  const form=html.match(/<form id="camera-search-form"[^>]*>([\s\S]*?)<\/form>/)?.[1];
  const disclosure=html.match(/<details id="camera-results-disclosure"([^>]*)>([\s\S]*?)<\/details>/);
  assert.ok(form,'CCTV 검색 폼이 있어야 한다');
  assert.match(form,/id="camera-search-submit"[^>]*type="submit"[^>]*disabled>검색<\/button>/);
  assert.match(form,/id="camera-clear"[^>]*type="button"/);
  assert.ok(disclosure,'선택 가능한 목록은 유지한다');
  assert.doesNotMatch(disclosure[1],/\bopen\b/,'목록은 기본 접힘');
  for(const id of ['camera-results','camera-pagination']) assert.ok(ids(disclosure[2]).includes(id));
  for(const id of ['camera-result-count','camera-no-results','camera-outside-results']) {
    assert.ok(!ids(disclosure[2]).includes(id),`접혀도 안내가 읽혀야 한다: ${id}`);
  }
});

test('두 화면은 원본 GIS 좌표 보존과 도로 임시 배치·N방향을 구분한다',()=>{
  for (const entry of [html,legacy]) {
    assert.match(entry,/같은 도로의 중앙선만 보정/);
    assert.match(entry,/도로 밖.*가까운 큰 도로/);
    assert.match(entry,/모든 방향은 같은/);
    assert.match(entry,/원본 GIS 좌표.*보존/);
    assert.match(entry,/현장.*미확인|실제 위치·가림 미확인/);
    assert.match(entry,/도로.*가지/);
    assert.doesNotMatch(entry,/북·동·남·서 임시 4방향|GCTV 01은 건물 모형에 가릴 수|GIS 등록 좌표를 옮기지 않습니다/);
  }
  const source=readFileSync(new URL(moduleSources(html)[0],entry),'utf8');
  assert.match(source,/import\('\.\.\/\.\.\/cctv\/road-directions\.js'\)/);
  assert.match(source,/roadSites=deriveRoadDirections\(cameras,site\)/);
  assert.doesNotMatch(source,/deriveRegisteredDirections|cctv\/registered-directions\.js/);
  const css=readFileSync(new URL('./style.css',entry),'utf8');
  assert.match(css,/#camera-directions\{[^}]*repeat\(auto-fit,/);
});

test('통합 화면만 채팅1 표현을 켜고 공용 전환 컨트롤을 재사용한다',()=>{
  const source=readFileSync(new URL(moduleSources(html)[0],entry),'utf8');
  assert.match(source,/createTrialView\(\{[^\n]*gisAppearance:integrated/);
  assert.match(source,/import\('\.\.\/\.\.\/gis\/appearance-controls\.js'\)/);
  assert.match(source,/cleanups\.push\(bindAppearanceControls\(/);
  assert.match(html,/id="appearance-toggle"[^>]*disabled/);
  assert.match(html,/id="data-color-legend" hidden/);
  assert.match(html,/표시선은 표시용 예시/);
  assert.match(html,/흰색 양쪽 경계선\(폭 18cm\).*현재 도로 면의 경계.*20cm 안쪽/);
  assert.match(html,/교차로 내부와 구간 끝의 횡선은 제외/);
  assert.match(html,/노란 중앙선\(폭 18cm\).*유효한 표시 폭이 6m 이상/);
  assert.match(html,/폭이 다른 연속 도로의 끝단.*표시용/);
  assert.match(html,/원본 GIS 폭·좌표와 통행 판정은 바꾸지 않으며/);
  assert.match(html,/자료 색상 보기에서는 원본 도로 면/);
  assert.match(html,/시각화용이며 법적 차선 설치 기준이나 통행 가능 판정이 아닙니다/);
  assert.match(html,/그림자는 표시하지 않습니다/);
  assert.doesNotMatch(legacy,/id="appearance-toggle"/);
});

test('두 화면은 같은 진입 모듈·Three.js를 한 번만 읽고 통합 모드만 명시적으로 켠다',()=>{
  const currentModules=moduleSources(html),previousModules=moduleSources(legacy);
  assert.equal(currentModules.length,1);
  assert.equal(previousModules.length,1);
  assert.equal(new URL(currentModules[0],entry).href,new URL(previousModules[0],legacyEntry).href);
  const importMap=(source)=>JSON.parse(source.match(/<script type="importmap">([^<]+)<\/script>/)[1]);
  assert.deepEqual(importMap(html),importMap(legacy));
  assert.match(html,/<body data-screen="integrated">/);
  assert.doesNotMatch(legacy,/data-screen="integrated"/);
  assert.doesNotMatch(html,/<iframe\b/i);
});

test('통합 화면의 상대 링크와 스타일·실행 모듈은 기존 파일로 연결된다',()=>{
  for (const [,target] of html.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
    const path=target.endsWith('/') ? `${target}index.html` : target;
    assert.ok(existsSync(new URL(path,entry)),`파일 없음: ${target}`);
  }
});

test('통합 시작 화면은 차량 0대이며 초기 표시 단계에서 차량을 자동 추가하지 않는다',()=>{
  assert.match(html, /id="summary-vehicles">0대</);
  assert.match(html, /같은 브라우저에서 자동 복원/);
  const source=readFileSync(new URL(moduleSources(html)[0],entry),'utf8');
  // 이벤트 연결 이후 초기 화면을 표시하는 단계의 자동 배치 재도입을 막는다.
  const start=source.lastIndexOf('  bindPointer();');
  const end=source.indexOf('\n}',start);
  assert.ok(start>=0 && end>start,'초기 화면 표시 단계가 변경되면 검사를 함께 갱신한다.');
  assert.doesNotMatch(source.slice(start,end),/\b(?:commitAdd|state\.add|layer\.add)\s*\(/);
});

test('통합 시작은 GCTV3의 도로 표시 위치를 지면 중심으로 위에서 보고 시점 버튼도 맞춘다',()=>{
  const source=readFileSync(new URL(moduleSources(html)[0],entry),'utf8');
  const modeStart=source.indexOf('  const changeView=');
  const modeEnd=source.indexOf('\n',modeStart);
  const start=source.indexOf('    const initialCamera=');
  const end=source.indexOf('    if (failed || disposed) return;',start);
  assert.ok(modeStart>=0 && start>=0 && end>start);
  const run=new Function('cameras','roadSites','view','cancel','$',
    source.slice(modeStart,modeEnd)+'\n'+source.slice(start,end));
  // 등록 순서가 화면의 GCTV 번호이며 원본 위치와 도로 표시 위치는 구별한다.
  const cameras=[{id:'first',position:[0,0]},{id:'second',position:[20,20]},
    {id:'third',position:[40,40]},{id:'fourth',position:[80,80]}];
  const roadSites=new Map(cameras.map((camera,i)=>[camera.id,{trial_position:[i*20+1,i*20-2]}]));
  const original=structuredClone({cameras,roadSites}), calls=[], attributes=new Map();
  const view={setMode:mode=>calls.push(['mode',mode]),focus:(point,span)=>calls.push(['focus',point,span])};
  const $=id=>({setAttribute:(key,value)=>attributes.set(`${id}:${key}`,value)});
  run(cameras,roadSites,view,()=>calls.push(['cancel']),$);
  assert.deepEqual(calls,[['cancel'],['mode','top'],['focus',[41,38],180]]);
  assert.equal(attributes.get('top:aria-pressed'),'true');
  assert.equal(attributes.get('perspective:aria-pressed'),'false');
  assert.deepEqual({cameras,roadSites},original,'원본 GCTV 좌표나 촬영 방향은 수정하지 않는다');
  calls.length=0;
  assert.throws(()=>run(cameras,new Map(),view,()=>calls.push(['cancel']),$),/GCTV3/);
  assert.deepEqual(calls,[],'시작 기준이 없으면 임의 지점으로 대체하지 않는다');
});


test('자동 촬영 진행 표시는 건너뜀을 대상·실패 수에서 빼고 실제 실패와 구분한다',()=>{
  const source=readFileSync(new URL(moduleSources(html)[0],entry),'utf8');
  const marker='      onChange(next) {';
  const start=source.indexOf(marker)+marker.length;
  const end=source.indexOf('      }});',start);
  assert.ok(start>=marker.length && end>start,'자동 촬영 진행 표시 콜백을 찾는다.');
  const elements=new Map();
  const get=id=>{if(!elements.has(id))elements.set(id,{});return elements.get(id);};
  const update=new Function('next','$','isSkippedCaptureItem',source.slice(start,end));
  const success={analysis_status:'succeeded',status:'registered',photo_id:'photo-1'};
  const skip={analysis_status:'failed',reason_code:'no_requested_road',direction_id:null,status:'unavailable',photo_id:null};
  update({status:'completed',items:[success,skip]},get,isSkippedCaptureItem);
  assert.equal(get('automatic-capture-message').textContent,'자동 촬영 · 촬영·분석 완료 · 등록 1/1 · 분석 1/1 · 실패 0 · 건너뜀 1');
  for(const failure of [
    {...skip,reason_code:'capture_mapping_unavailable'},
    {...skip,direction_id:'site:road-1:north'},
    {analysis_status:'failed',reason_code:'width_unavailable',status:'analysis_failed',photo_id:'photo-2'},
  ]) {
    update({status:'partial_failed',items:[success,failure,skip]},get,isSkippedCaptureItem);
    assert.match(get('automatic-capture-message').textContent,/일부 촬영·분석 실패.*분석 1\/2 · 실패 1 · 건너뜀 1$/);
  }
  update({status:'failed',items:[skip]},get,isSkippedCaptureItem);
  assert.equal(get('automatic-capture-message').textContent,'자동 촬영 · 촬영 대상 없음 · 등록 0/0 · 분석 0/0 · 실패 0 · 건너뜀 1');
  assert.equal(get('automatic-capture-stop').hidden,true);
  assert.equal(get('automatic-capture-close').hidden,false);
  update({status:'running',items:[{analysis_status:'pending',status:'capturing'},skip]},get,isSkippedCaptureItem);
  assert.match(get('automatic-capture-message').textContent,/촬영·분석 중.*분석 0\/1 · 실패 0 · 건너뜀 1$/);
  assert.equal(get('automatic-capture-stop').hidden,false);
  update({status:'cancelled',items:[skip]},get,isSkippedCaptureItem);
  assert.match(get('automatic-capture-message').textContent,/중지됨/);
});
