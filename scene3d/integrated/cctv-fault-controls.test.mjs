import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createCctvFaultSimulation, LENS_OBSCURATION_REGIONS } from '../cctv/fault-simulation.js';
import { bindCctvFaultControls } from './cctv-fault-controls.js';

function fixture() {
  const ids=[...readFileSync(new URL('./index.html',import.meta.url),'utf8').matchAll(/id="([^"]+)"/g)].map(match=>match[1]);
  function element(tag='div') {
    const attrs=new Map(),events=new Map();
    return {tagName:tag,hidden:false,disabled:false,textContent:'',title:'',dataset:{},children:[],
      setAttribute(key,value){attrs.set(key,String(value));},getAttribute:key=>attrs.get(key)??null,removeAttribute:key=>attrs.delete(key),
      append(...items){this.children.push(...items);},replaceChildren(...items){this.children=items;},
      addEventListener(type,handler){events.set(type,handler);},removeEventListener(type,handler){if(events.get(type)===handler)events.delete(type);},
      click(){events.get('click')?.();},
    };
  }
  const nodes=new Map(ids.map(id=>[id,element()]));
  const doc={createElementNS:(_,name)=>element(name)},root={ownerDocument:doc,querySelector:selector=>nodes.get(selector.slice(1))};
  const simulation=createCctvFaultSimulation(),changes=[],failures=[];
  const ui=bindCctvFaultControls({root,simulation,onChange:(siteId,directionId,status)=>changes.push({siteId,directionId,status}),onFailure:error=>failures.push(error)});
  return {ui,simulation,changes,failures,get:id=>{assert.ok(nodes.has(id),id);return nodes.get(id);}};
}

const screen=(site,view)=>({siteId:`site-${site}`,directionId:`view-${site}-${view}`,number:site,directionNumber:view});

test('같은 지점의 고장·오염·정상 화면을 독립적으로 표시하고 선택 화면만 복구한다',()=>{
  const f=fixture();assert.equal(f.get('fault-controls').hidden,true);
  f.ui.selectView(screen(3,1));f.get('fault-offline').click();
  assert.equal(f.simulation.get('site-3','view-3-1').mode,'camera_offline');
  assert.equal(f.get('fault-offline-screen').hidden,false);assert.equal(f.get('fault-lens-overlay').getAttribute('hidden'),'');
  assert.match(f.get('fault-reason').textContent,/입력 영상이 없어.*통행 상태: 미판정/);
  for(const id of ['fault-summary','fault-map-alert','fault-preview-badge','fault-warning'])assert.equal(f.get(id).hidden,false,id);
  assert.match(f.get('fault-summary').textContent,/1화면/);
  f.ui.selectView(screen(3,2));assert.equal(f.get('fault-offline-screen').hidden,true);
  assert.equal(f.get('fault-warning').hidden,true);assert.equal(f.simulation.get('site-3','view-3-2').mode,'normal');
  f.get('fault-dirty').click();assert.match(f.get('fault-summary').textContent,/2화면/);
  f.ui.selectView(screen(3,3));assert.equal(f.get('fault-warning').hidden,true);
  assert.equal(f.get('fault-lens-overlay').getAttribute('hidden'),'');
  f.ui.selectView(screen(4,1));assert.equal(f.get('fault-warning').hidden,true);
  f.ui.selectView(screen(3,1));assert.equal(f.get('fault-offline-screen').hidden,false);
  f.get('fault-reset').click();assert.equal(f.get('fault-warning').hidden,true);
  assert.equal(f.simulation.get('site-3','view-3-2').mode,'lens_obscured');assert.match(f.get('fault-summary').textContent,/1화면/);
  f.ui.selectView(screen(3,2));assert.equal(f.get('fault-lens-overlay').getAttribute('hidden'),null);
  assert.equal(f.get('fault-offline-screen').hidden,true);
  assert.deepEqual(f.failures,[]);assert.equal(f.changes.length,3);
  assert.equal(f.changes[0].directionId,'view-3-1');assert.equal(f.changes[1].directionId,'view-3-2');
});

test('오염은 저장과 같은 SVG를 표시하며 화면 번호·이유와 모의 없는 문구를 보여준다',()=>{
  const f=fixture();f.ui.selectView(screen(1,2));f.get('fault-dirty').click();
  const svg=f.get('fault-lens-overlay');assert.equal(svg.hidden,false);assert.equal(svg.getAttribute('hidden'),null);
  assert.equal(svg.children.length,1+LENS_OBSCURATION_REGIONS.length);
  const ellipse=svg.children[1];assert.equal(ellipse.getAttribute('cx'),String(LENS_OBSCURATION_REGIONS[0].x));
  assert.match(f.get('fault-reason').textContent,/렌즈.*이물질/);
  assert.match(f.get('fault-scope').textContent,/GCTV 1-2 화면에만 적용/);
  for(const id of ['fault-scope','fault-reason','fault-analysis-state','fault-summary','fault-map-alert','fault-preview-badge','fault-preview-quality']) {
    assert.doesNotMatch(f.get(id).textContent,/모의|가정/);
  }
  f.get('fault-reset').click();assert.equal(svg.getAttribute('hidden'),'');assert.equal(f.get('fault-summary').hidden,true);
  assert.match(f.get('fault-analysis-state').textContent,/AI 분석 연동 전/);
});

test('저장 대기·선택 해제·dispose 중에는 장애 상태를 변경하지 않는다',()=>{
  const f=fixture();f.ui.selectView(screen(1,1));f.ui.setBusy(true);
  assert.equal(f.get('fault-offline').disabled,true);f.get('fault-offline').click();assert.equal(f.changes.length,0);
  f.ui.setBusy(false);f.get('fault-offline').click();const snapshot=f.simulation.snapshot();
  f.ui.selectView(null);f.get('fault-reset').click();assert.deepEqual(f.simulation.snapshot(),snapshot);
  f.ui.selectView(screen(1,1));f.ui.dispose();f.ui.dispose();f.get('fault-reset').click();
  assert.deepEqual(f.simulation.snapshot(),snapshot);assert.equal(f.changes.length,1);
});

test('잘못된 화면 선택은 기존 선택·장애 상태를 보존한다',()=>{
  const f=fixture();f.ui.selectView(screen(1,1));f.get('fault-offline').click();
  const before=f.simulation.snapshot(),scope=f.get('fault-scope').textContent;
  for(const selection of [{...screen(1,1),directionId:undefined},{...screen(1,1),directionNumber:0},{...screen(1,1),siteId:''},
    {...screen(1,1),displayName:''},{...screen(1,1),displayName:105},undefined]) {
    assert.throws(()=>f.ui.selectView(selection),TypeError);
    assert.equal(f.get('fault-scope').textContent,scope);assert.deepEqual(f.simulation.snapshot(),before);
  }
  f.get('fault-reset').click();assert.equal(f.simulation.snapshot().length,0);
});

test('가상 CCTV 장애 안내는 저장 번호 대신 전달받은 표시 이름을 사용한다',()=>{
  const f=fixture();f.ui.selectView({...screen(105,1),displayName:'가상 CCTV 1'});
  f.get('fault-offline').click();
  assert.match(f.get('fault-scope').textContent,/^가상 CCTV 1 화면에만 적용/);
  assert.doesNotMatch(f.get('fault-scope').textContent,/105/);
  assert.equal(f.simulation.get('site-105','view-105-1').mode,'camera_offline');
  f.ui.selectView(screen(1,1));
  assert.match(f.get('fault-scope').textContent,/^GCTV 1-1/);
  assert.equal(f.get('fault-warning').hidden,true);
});
