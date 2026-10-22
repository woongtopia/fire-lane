import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

const html=readFileSync(new URL('./index.html',import.meta.url),'utf8');
const playgroundHtml=readFileSync(new URL('../vehicles/playground/index.html',import.meta.url),'utf8');
const sidebar=html.match(/<aside\b[^>]*>([\s\S]*?)<\/aside>/)[1];
const dock=html.slice(html.indexOf('<section id="object-dock"'),html.indexOf('<section class="scene"'));
const preview=html.match(/<article id="preview-card"[^>]*>([\s\S]*?)<\/article>/)[1];
const ids=(source)=>new Set([...source.matchAll(/\bid="([^"]+)"/g)].map((match)=>match[1]));

test('CCTV 사이드바와 장면 위 객체 도구는 서로 다른 영역을 소유한다',()=>{
  const cameraIds=ids(sidebar),objectIds=ids(dock);
  for(const id of ['camera-search','camera-results','camera-pagination','summary-cameras']) {
    assert.ok(cameraIds.has(id),`CCTV 사이드바 접점 누락: ${id}`);
    assert.ok(!objectIds.has(id),`CCTV 접점이 객체 도구에 섞임: ${id}`);
  }
  for(const id of ['fire-engine-model','add-fire-engine','add-general-vehicle','add-obstacle','obstacle-size','vehicle-model','add','quick-add',
    'asset-name','asset-dimensions','asset-basis','asset-source','instruction','cancel','vehicles','selection','rotation-form',
    'undo','move','delete','summary-roads','summary-buildings','summary-vehicles']) {
    assert.ok(objectIds.has(id),`객체 도구 접점 누락: ${id}`);
    assert.ok(!cameraIds.has(id),`객체 접점이 CCTV 사이드바에 섞임: ${id}`);
  }
  assert.doesNotMatch(sidebar,/data-nudge|class="basis"/);
  assert.match(html,/<\/aside>\s*<section id="object-dock"/);
  assert.match(dock,/<\/section>\s*$/,'객체 도구는 3D 장면의 형제 영역이어야 한다');
  assert.ok(!ids(dock).has('viewport'));
  assert.ok(!ids(dock).has('preview-card'));
  for(const id of ['capture-cctv','open-capture-folder','capture-status']) {
    assert.ok(ids(preview).has(id),`촬영 접점이 CCTV 카드에 없음: ${id}`);
    assert.ok(!cameraIds.has(id),`촬영 접점이 사이드바에 남음: ${id}`);
    assert.ok(!objectIds.has(id),`촬영 접점이 객체 도구에 섞임: ${id}`);
  }
});

test('새 객체 도구는 종류를 구분하고 자료 준비 전에 동작하지 않는다',()=>{
  for(const [id,label] of [['add-fire-engine','소방차 추가'],['add-general-vehicle','일반차량 추가'],['add-obstacle','장애물 그리기']]) {
    assert.match(dock,new RegExp(`<button id="${id}"[^>]*aria-pressed="false"[^>]*disabled>${label}</button>`));
  }
  assert.match(dock,/aria-labelledby="fire-engine-heading"/);
  assert.match(dock,/aria-labelledby="obstacle-heading"/);
  assert.match(dock,/id="obstacle-size"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(dock,/한 모서리에서 드래그해 정육면체 크기/);
  assert.match(preview,/id="capture-cctv"[^>]*disabled/);
  assert.match(preview,/id="open-capture-folder"[^>]*type="button"[^>]*disabled>폴더 열기<\/button>/);
  assert.match(preview,/id="capture-status"[^>]*role="status"/);
});

for(const [name,source] of [['통합 화면',html],['차량 배치 시험',playgroundHtml]]) {
  test(`${name}은 소방차 선택과 추가를 일반차량 도구와 분리한다`,()=>{
    const selectIndex=source.indexOf('id="fire-engine-model"');
    assert.ok(selectIndex>=0,'소방차 전용 차종 선택이 필요하다');
    const fireGroup=source.slice(source.lastIndexOf('<section',selectIndex),source.indexOf('</section>',selectIndex));
    assert.match(fireGroup,/<label\b[^>]*for="fire-engine-model"[^>]*>[^<]+<\/label>/);
    assert.match(fireGroup,/<select id="fire-engine-model"[^>]*aria-label="[^"]+"[^>]*aria-describedby="fire-engine-model-note"[^>]*disabled>\s*<\/select>/,
      '검증된 차종은 자료 준비 후 main에서 채우며 준비 전 선택을 막는다');
    assert.match(fireGroup,/<p id="fire-engine-model-note"[^>]*>[^<]+<\/p>/,'소방차 선택 안내를 연결한다');
    assert.match(fireGroup,/<button id="add-fire-engine"[^>]*type="button"[^>]*disabled>소방차 추가<\/button>/);
    assert.ok(!ids(fireGroup).has('vehicle-model'),'일반차량 선택을 소방차 영역에 섞지 않는다');
    assert.match(source,/<label\b[^>]*for="vehicle-model"[^>]*>추가할 일반차량<\/label>/);
    for(const id of ['fire-engine-model','add-fire-engine','vehicle-model','add','quick-add']) {
      assert.equal([...source.matchAll(new RegExp(`\\bid="${id}"`,'g'))].length,1,`접점은 화면마다 하나만 존재: ${id}`);
    }
  });
}

test('촬영은 접히는 본문 밖에 있고 기본 객체 동작은 접힌 도구 안에 숨지 않는다',()=>{
  const stack=[],parents=new Map();
  const voidTags=new Set(['area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr']);
  for(const [,closing,tag,attributes] of html.matchAll(/<(\/?)([a-z][a-z0-9-]*)\b([^>]*)>/g)) {
    if(closing) {
      assert.equal(stack.pop()?.tag,tag,`HTML 닫기 순서: ${tag}`);
      continue;
    }
    const id=attributes.match(/\bid="([^"]+)"/)?.[1];
    if(id) parents.set(id,[...stack]);
    if(!voidTags.has(tag)) stack.push({tag,id});
  }
  for(const id of ['capture-cctv','open-capture-folder','open-analysis','capture-status']) {
    assert.ok(parents.get(id).some((element)=>element.id==='preview-card'));
    assert.ok(!parents.get(id).some((element)=>element.id==='preview-body'));
  }
  for(const id of ['fire-engine-model','add-fire-engine','add-general-vehicle','add-obstacle','move','undo','delete']) {
    assert.ok(!parents.get(id).some((element)=>element.tag==='details'),`기본 동작은 바로 접근: ${id}`);
  }
  for(const id of ['vehicles','rotation-form','asset-name','photo-reference-note']) {
    assert.ok(parents.get(id).some((element)=>element.tag==='details'),`보조 도구는 펼쳐서 접근: ${id}`);
  }
  assert.match(preview,/id="capture-status"[^>]*tabindex="0"/,'긴 상태는 키보드로 스크롤할 수 있다');
});

test('통합 화면은 가까이 보기·90도 버튼을 제거하고 자유 회전과 화면 이동을 안내한다',()=>{
  for(const id of ['focus','rotate-left','rotate']) {
    assert.ok(!ids(html).has(id),`제거한 버튼을 숨겨서 유지하지 않는다: ${id}`);
  }
  for(const id of ['rotation-form','rotation-heading','apply-rotation']) assert.ok(ids(dock).has(id));
  assert.match(html,/초록 삼각형 우클릭 드래그: 회전/);
  assert.match(html,/WASD.*화면 이동/);
  assert.match(html,/GCTV3 삼거리를 위에서 보여 줍니다/);
  assert.match(html,/확대 상태에서는 마우스와 WASD의 이동 속도가 너무 느려지지 않도록 보정/);
  assert.match(html,/화면 회전 배율은 0\.5배/);
  assert.match(html,/Q\/E: 90°/,'키보드 회전 안내는 유지');
});
