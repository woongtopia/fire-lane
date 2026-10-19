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
  const ui=bindCctvFaultControls({root,simulation,onChange:(siteId,status)=>changes.push({siteId,status}),onFailure:error=>failures.push(error)});
  return {ui,simulation,changes,failures,get:id=>{assert.ok(nodes.has(id),id);return nodes.get(id);}};
}

test('지점 고장은 영상 없음·사유·여러 위치 경고를 표시하고 다른 지점과 독립적으로 복구한다',()=>{
  const f=fixture();assert.equal(f.get('fault-controls').hidden,true);
  f.ui.selectSite({siteId:'site-3',number:3});f.get('fault-offline').click();
  assert.equal(f.simulation.get('site-3').mode,'camera_offline');
  assert.equal(f.get('fault-offline-screen').hidden,false);assert.equal(f.get('fault-lens-overlay').getAttribute('hidden'),'');
  assert.match(f.get('fault-reason').textContent,/입력 영상이 없어.*통행 상태: 미판정/);
  for(const id of ['fault-summary','fault-map-alert','fault-preview-badge','fault-warning'])assert.equal(f.get(id).hidden,false,id);
  assert.match(f.get('fault-summary').textContent,/1곳/);
  f.ui.selectSite({siteId:'site-4',number:4});assert.equal(f.get('fault-offline-screen').hidden,true);
  assert.equal(f.get('fault-warning').hidden,true);assert.equal(f.simulation.get('site-4').mode,'normal');
  f.get('fault-dirty').click();assert.match(f.get('fault-summary').textContent,/2곳/);
  f.ui.selectSite({siteId:'site-3',number:3});assert.equal(f.get('fault-offline-screen').hidden,false);
  f.get('fault-reset').click();assert.equal(f.get('fault-warning').hidden,true);
  assert.equal(f.simulation.get('site-4').mode,'lens_obscured');assert.match(f.get('fault-summary').textContent,/1곳/);
  assert.deepEqual(f.failures,[]);assert.equal(f.changes.length,3);
});

test('오염은 저장과 같은 무늬의 SVG를 표시하고 정상화하면 완전히 숨긴다',()=>{
  const f=fixture();f.ui.selectSite({siteId:'site-1',number:1});f.get('fault-dirty').click();
  const svg=f.get('fault-lens-overlay');assert.equal(svg.hidden,false);assert.equal(svg.getAttribute('hidden'),null);
  assert.equal(svg.children.length,1+LENS_OBSCURATION_REGIONS.length);
  const ellipse=svg.children[1];assert.equal(ellipse.getAttribute('cx'),String(LENS_OBSCURATION_REGIONS[0].x));
  assert.match(f.get('fault-reason').textContent,/가정.*실제 영상 품질 측정이나 AI 분석 결과는 아닙니다/);
  assert.match(f.get('fault-scope').textContent,/GCTV 1 지점의 전체 방향/);
  f.get('fault-reset').click();assert.equal(svg.getAttribute('hidden'),'');assert.equal(f.get('fault-summary').hidden,true);
  assert.match(f.get('fault-analysis-state').textContent,/AI 분석 연동 전/);
});

test('저장 대기·선택 해제·dispose 중에는 장애 상태를 변경하지 않는다',()=>{
  const f=fixture();f.ui.selectSite({siteId:'site-1',number:1});f.ui.setBusy(true);
  assert.equal(f.get('fault-offline').disabled,true);f.get('fault-offline').click();assert.equal(f.changes.length,0);
  f.ui.setBusy(false);f.get('fault-offline').click();const snapshot=f.simulation.snapshot();
  f.ui.selectSite(null);f.get('fault-reset').click();assert.deepEqual(f.simulation.snapshot(),snapshot);
  f.ui.selectSite({siteId:'site-1',number:1});f.ui.dispose();f.ui.dispose();f.get('fault-reset').click();
  assert.deepEqual(f.simulation.snapshot(),snapshot);assert.equal(f.changes.length,1);
});
