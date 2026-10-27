// 실제 통합 HTML의 도구 전환 계약. WebGL 배치·촬영 결과는 별도 브라우저 검수 대상이다.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { bindBuildToolbar } from './build-toolbar.js';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const HTML = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const TOOLS = ['placement', 'environment', 'scenario'];
const idle = (changes = {}) => ({ objectId: null, virtualId: null, mode: 'idle', virtualMode: 'idle', ...changes });

function fixture(t) {
  const dom = new JSDOM(HTML, { url: 'https://firelane.example/scene3d/integrated/' });
  const win = dom.window, doc = win.document;
  const get = id => doc.getElementById(id);
  let cancels = 0, deselections = 0;
  let environment = { period: 'day', weather: { mode: 'clear', strength: 0 } };
  const ui = bindBuildToolbar({ root: doc.body, onCancel() { cancels++; },
    onDeselect() { deselections++; }, getEnvironment: () => environment });
  t.after(() => { ui.dispose(); win.close(); });
  function disclosure(node, open = true) {
    node.open = open;
    node.dispatchEvent(new win.Event('toggle'));
  }
  return { ui, win, doc, get, disclosure, click: id => get(id).click(),
    get cancels() { return cancels; }, get deselections() { return deselections; },
    setEnvironment(value) { environment = value; },
    activeTools: () => TOOLS.filter(name => !get(`tool-${name}-panel`).hidden),
  };
}

test('시작할 때 종류만 보이고 한 도구만 펼치며 같은 종류를 다시 누르면 닫는다', t => {
  const f = fixture(t);
  assert.deepEqual(f.activeTools(), []);
  assert.equal(f.get('tool-panel-close').hidden, true);
  for (const name of TOOLS) {
    const button = f.get(`tool-${name}`);
    assert.equal(button.disabled, false);
    assert.equal(button.getAttribute('aria-expanded'), 'false');
    f.click(button.id);
    assert.deepEqual(f.activeTools(), [name]);
    assert.equal(f.get('object-dock').dataset.activeTool, name);
    assert.equal(button.getAttribute('aria-expanded'), 'true');
    assert.equal(f.get('tool-panel-close').hidden, false);
    assert.equal(f.doc.activeElement, button);
  }
  f.click('tool-scenario');
  assert.deepEqual(f.activeTools(), []);
  assert.equal(f.get('object-dock').dataset.activeTool, '');
  assert.equal(f.cancels, 4, '분류 전환·닫기마다 기존 미확정 조작을 취소한다');
});

test('닫기 버튼과 명시적 닫기는 이전 분류 버튼으로 키보드 초점을 돌린다', t => {
  const f = fixture(t);
  f.click('tool-environment');
  f.get('weather-mode').focus();
  f.click('tool-panel-close');
  assert.deepEqual(f.activeTools(), []);
  assert.equal(f.doc.activeElement, f.get('tool-environment'));
  f.click('tool-scenario');
  assert.equal(f.ui.close({ focusButton: true }), true);
  assert.equal(f.doc.activeElement, f.get('tool-scenario'));
  assert.equal(f.ui.close({ focusButton: true }), false);
});

test('추가 모드가 시작되면 배치 메뉴를 접고 숨은 버튼의 초점을 지도에 돌린다', t => {
  const f = fixture(t);
  f.click('tool-placement');
  const add = f.get('add-general-vehicle');
  add.disabled = false;
  add.focus();
  f.ui.updateEditing(idle({ mode: 'add' }));
  assert.deepEqual(f.activeTools(), []);
  assert.equal(f.doc.activeElement, f.get('viewport'));
  assert.equal(f.get('placement-guide').hidden, false);
  f.ui.updateEditing(idle({ objectId: 'vehicle-1' }));
  assert.equal(f.get('placement-guide').hidden, true);
  assert.equal(f.get('virtual-camera-context').hidden, true);
});

test('객체를 새로 선택하면 메뉴·보조 목록을 접고 반복 상태 갱신은 열린 메뉴를 유지한다', t => {
  const f = fixture(t);
  const fleet = f.get('fleet-details');
  f.disclosure(fleet);
  f.ui.updateEditing(idle({ objectId: 'box-1' }));
  assert.equal(fleet.open, false);
  f.click('tool-environment');
  f.ui.updateEditing(idle({ objectId: 'box-1' }));
  assert.deepEqual(f.activeTools(), ['environment'], '같은 선택의 반복 렌더링으로 메뉴를 빼앗지 않는다');
  f.ui.updateEditing(idle({ objectId: 'box-2' }));
  assert.deepEqual(f.activeTools(), []);
});

test('객체 목록·도움말·보기 설정은 한 곳씩 펼치고 분류 메뉴와 겹치지 않는다', t => {
  const f = fixture(t);
  const fleet = f.get('fleet-details'), help = f.doc.querySelector('.object-more'), view = f.get('view-settings');
  f.click('tool-placement');
  f.disclosure(fleet);
  assert.deepEqual(f.activeTools(), []);
  f.disclosure(help);
  assert.equal(fleet.open, false);
  assert.equal(help.open, true);
  f.disclosure(view);
  assert.equal(help.open, false);
  assert.equal(view.open, true);
  assert.equal(f.get('object-dock').dataset.disclosureOpen, 'true', '보기 설정을 문맥 도구가 가리지 않는다');
  f.disclosure(view, false);
  assert.equal(f.get('object-dock').dataset.disclosureOpen, 'false');
  f.click('tool-scenario');
  assert.equal(view.open, false);
  assert.deepEqual(f.activeTools(), ['scenario']);
});

test('가상 CCTV 추가·선택 때 편집 도구를 보여 주고 선택 해제 시 숨은 초점을 지도에 돌린다', t => {
  const f = fixture(t);
  const context = f.get('virtual-camera-context');
  f.click('tool-placement');
  f.ui.updateEditing(idle({ virtualMode: 'add' }));
  assert.deepEqual(f.activeTools(), []);
  assert.equal(context.hidden, false);
  assert.equal(f.get('placement-guide').hidden, true, '가상 CCTV 안내는 자체 편집 도구가 담당한다');
  f.ui.updateEditing(idle({ virtualId: 'virtual-1' }));
  assert.equal(context.hidden, false);
  f.get('deselect-camera').focus();
  f.ui.updateEditing(idle());
  assert.equal(context.hidden, true);
  assert.equal(f.doc.activeElement, f.get('viewport'));
});

test('선택 해제는 편집기에 위임하고 지도에 초점을 돌린다', t => {
  const f = fixture(t);
  for (const id of ['deselect-object', 'deselect-camera']) {
    f.click(id);
    assert.equal(f.doc.activeElement, f.get('viewport'));
  }
  assert.equal(f.deselections, 2);
  assert.equal(f.cancels, 0, '선택 해제의 기존 편집 취소는 호출자가 책임진다');
});

test('촬영 잠금 중에는 도구 전환과 선택 해제가 막히고 해제 후 다시 사용할 수 있다', t => {
  const f = fixture(t);
  f.click('tool-placement');
  f.ui.setLocked(true);
  for (const id of [...TOOLS.map(name => `tool-${name}`), 'deselect-object', 'deselect-camera']) {
    assert.equal(f.get(id).disabled, true);
    // disabled 클릭뿐 아니라 스크립트가 보낸 이벤트에도 편집기를 호출하지 않는다.
    f.get(id).dispatchEvent(new f.win.MouseEvent('click', { bubbles: true }));
  }
  assert.equal(f.cancels, 1);
  assert.equal(f.deselections, 0);
  assert.deepEqual(f.activeTools(), ['placement']);
  f.ui.setLocked(false);
  f.click('tool-environment');
  f.click('deselect-object');
  assert.deepEqual(f.activeTools(), ['environment']);
  assert.equal(f.cancels, 2);
  assert.equal(f.deselections, 1);
});

test('환경 요약은 확정된 날씨·시간을 사용하고 시나리오 복원 후 명시적으로 갱신할 수 있다', t => {
  const f = fixture(t);
  const summary = f.get('environment-summary');
  assert.equal(summary.textContent, '낮 · 맑음');
  f.setEnvironment({ period: 'day', weather: { mode: 'rain', strength: 0.5 } });
  f.get('weather-mode').dispatchEvent(new f.win.Event('change', { bubbles: true }));
  assert.equal(summary.textContent, '낮 · 비 50%');
  f.setEnvironment({ period: 'evening', weather: { mode: 'rain', strength: 0.8 } });
  f.get('time-evening').disabled = false;
  f.click('time-evening');
  assert.equal(summary.textContent, '저녁 · 비 80%');
  f.setEnvironment({ period: 'night', weather: { mode: 'snow', strength: 0.3 } });
  f.ui.refreshEnvironment();
  assert.equal(summary.textContent, '밤 · 눈 30%');
  f.setEnvironment({ period: 'morning', weather: { mode: 'clear', strength: 0.5 } });
  f.ui.refreshEnvironment();
  assert.equal(summary.textContent, '아침 · 맑음', '맑음에는 사용하지 않는 강도를 표시하지 않는다');
});

test('dispose 뒤에는 버튼·보조 목록·환경 이벤트가 기존 화면과 편집 상태를 바꾸지 않는다', t => {
  const f = fixture(t);
  f.click('tool-environment');
  const summary = f.get('environment-summary').textContent;
  f.ui.dispose();
  f.ui.dispose();
  for (const name of TOOLS) assert.equal(f.get(`tool-${name}`).disabled, true);
  f.get('tool-scenario').dispatchEvent(new f.win.MouseEvent('click', { bubbles: true }));
  f.get('tool-panel-close').dispatchEvent(new f.win.MouseEvent('click', { bubbles: true }));
  f.get('deselect-camera').dispatchEvent(new f.win.MouseEvent('click', { bubbles: true }));
  f.disclosure(f.get('fleet-details'));
  f.setEnvironment({ period: 'night', weather: { mode: 'snow', strength: 1 } });
  f.get('weather-mode').dispatchEvent(new f.win.Event('change', { bubbles: true }));
  f.ui.refreshEnvironment();
  f.ui.updateEditing(idle({ objectId: 'box-1' }));
  assert.deepEqual(f.activeTools(), ['environment']);
  assert.equal(f.get('environment-summary').textContent, summary);
  assert.equal(f.cancels, 1);
  assert.equal(f.deselections, 0);
});
