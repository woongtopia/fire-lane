import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

const html=readFileSync(new URL('./index.html',import.meta.url),'utf8');
const sidebar=html.match(/<aside\b[^>]*>([\s\S]*?)<\/aside>/)[1];
const dock=html.slice(html.indexOf('<section id="object-dock"'),html.indexOf('<section class="scene"'));
const ids=(source)=>new Set([...source.matchAll(/\bid="([^"]+)"/g)].map((match)=>match[1]));

test('CCTV 사이드바와 장면 위 객체 도구는 서로 다른 영역을 소유한다',()=>{
  const cameraIds=ids(sidebar),objectIds=ids(dock);
  for(const id of ['camera-search','camera-results','camera-pagination','summary-cameras','capture-cctv','capture-status']) {
    assert.ok(cameraIds.has(id),`CCTV 사이드바 접점 누락: ${id}`);
    assert.ok(!objectIds.has(id),`CCTV 접점이 객체 도구에 섞임: ${id}`);
  }
  for(const id of ['add-fire-engine','add-general-vehicle','add-obstacle','obstacle-size','vehicle-model','add','quick-add',
    'asset-name','asset-dimensions','asset-basis','asset-source','instruction','cancel','vehicles','selection','rotation-form',
    'rotate-left','rotate','undo','move','delete','focus','summary-roads','summary-buildings','summary-vehicles']) {
    assert.ok(objectIds.has(id),`객체 도구 접점 누락: ${id}`);
    assert.ok(!cameraIds.has(id),`객체 접점이 CCTV 사이드바에 섞임: ${id}`);
  }
  assert.doesNotMatch(sidebar,/data-nudge|class="basis"/);
  assert.match(html,/<\/aside>\s*<section id="object-dock"/);
  assert.match(dock,/<\/section>\s*$/,'객체 도구는 3D 장면의 형제 영역이어야 한다');
  assert.ok(!ids(dock).has('viewport'));
  assert.ok(!ids(dock).has('preview-card'));
});

test('새 객체 도구는 종류를 구분하고 자료 준비 전에 동작하지 않는다',()=>{
  for(const [id,label] of [['add-fire-engine','소방차 추가'],['add-general-vehicle','일반차량 추가'],['add-obstacle','장애물 그리기']]) {
    assert.match(dock,new RegExp(`<button id="${id}"[^>]*aria-pressed="false"[^>]*disabled>${label}</button>`));
  }
  assert.match(dock,/aria-labelledby="fire-engine-heading"/);
  assert.match(dock,/aria-labelledby="obstacle-heading"/);
  assert.match(dock,/id="obstacle-size"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(dock,/한 모서리에서 드래그해 정육면체 크기/);
  assert.match(sidebar,/id="capture-cctv"[^>]*disabled/);
  assert.match(sidebar,/id="capture-status"[^>]*role="status"/);
});
