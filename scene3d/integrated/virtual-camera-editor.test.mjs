import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createRotatePointer, isTyping } from '../app/press.js';
import { groundToWorldXYZ } from '../view/ground-frame.js';
import { createVirtualCameraState } from '../cctv/virtual-camera-state.js';
import { syntheticTrialRoad } from '../fixtures/trial-road.js';
import { virtualCameraView } from './virtual-camera-editor.js';

// 실제 편집 제어·공용 회전 포인터·도로 배치 상태를 실행한다. DOM/광선/렌더링만 합성 대역이다.
const source = readFileSync(new URL('./virtual-camera-editor.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
const clone = value => JSON.parse(JSON.stringify(value));
function element(tagName = 'BUTTON') {
  const listeners = new Map(), attrs = new Map();
  return { tagName, listeners, value: '', textContent: '', disabled: false, hidden: false, dataset: {},
    setAttribute: (key, value) => attrs.set(key, value),
    getAttribute: key => attrs.get(key) ?? null,
    removeAttribute: key => attrs.delete(key),
    replaceChildren(...children) { this.children = children; },
    addEventListener(name, handler) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(handler); },
    removeEventListener(name, handler) { listeners.set(name, (listeners.get(name) ?? []).filter(fn => fn !== handler)); },
    emit(name, event = {}) {
      event.type = name;
      for (const handler of listeners.get(name) ?? []) handler(event);
      return event;
    },
  };
}
function fixture() {
  const nodes = new Map(['add', 'list', 'delete', 'undo', 'cancel', 'status'].map(name => [name, element(name === 'list' ? 'SELECT' : 'BUTTON')]));
  const document = { activeElement: null, createElement: tag => element(tag.toUpperCase()) };
  const root = { ownerDocument: document,
    querySelector: selector => nodes.get(selector.replace('#virtual-camera-', '')) };
  class Vector { set(...values) { this.values = values; return this; } }
  class Group {
    constructor() { this.children = []; this.userData = {}; this.visible = true; }
    add(...children) { for (const child of children) { this.children.push(child); child.parent = this; } }
    remove(child) { this.children = this.children.filter(item => item !== child); }
    updateMatrixWorld() {}
    traverse(callback) { callback(this); for (const child of this.children) child.traverse(callback); }
    clear() { this.children = []; }
  }
  class Mesh extends Group {
    constructor(geometry, material) { super(); Object.assign(this, { geometry, material, rotation: {}, position: new Vector() }); }
  }
  const THREE = { Group, Mesh, RingGeometry: class { dispose() {} }, DoubleSide: 2,
    MeshBasicMaterial: class { constructor() { this.color = { set() {} }; } dispose() {} } };
  const canvas = element('CANVAS'), keyTarget = element('WINDOW'), captures = new Set();
  const focusCalls = [];
  for (const node of [...nodes.values(), canvas]) node.focus = options => {
    document.activeElement = node; focusCalls.push({ node, options });
  };
  canvas.setPointerCapture = id => captures.add(id);
  canvas.hasPointerCapture = id => captures.has(id);
  canvas.releasePointerCapture = id => { captures.delete(id); canvas.emit('lostpointercapture', { pointerId: id }); };
  const state = createVirtualCameraState({ roads: syntheticTrialRoad([-30, -30, 30, 30]),
    bounds: [-30, -30, 30, 30], firstNumber: 105, sessionId: 'fixture' });
  const drawn = new Map(), selections = [], statuses = [], failures = [], scene = new Group();
  let bodyHit = null, arrowHit = false, failedGround = false, failedPlane = false, updateFailure = false, blocker = null;
  const display = {
    pickVirtualCamera: (_ray, blockers) => bodyHit && !blockers.some(item => item === blocker && item.visible)
      ? { id: bodyHit, distance: 2 } : null,
    updateVirtualCamera(camera, roadSite) { drawn.set(camera.id, { camera: clone(camera), roadSite: clone(roadSite) }); },
  };
  const view = { domElement: canvas, scene, controls: { enabled: true }, render() {},
    rayAt: () => ({ intersectObjects: objects => arrowHit && objects.some(part => part.userData.part === 'arrow')
      ? [{ object: objects.find(part => part.userData.part === 'arrow'), distance: 1 }]
      : objects.includes(blocker) ? [{ object: blocker, distance: 0.5 }] : [] }),
    groundPick: (x, y) => failedGround ? { ok: false, reason: '건물 가림' } : { ok: true, point: [x, -y] },
    groundPlanePick: (x, y) => failedPlane ? { ok: false } : { ok: true, point: [x, -y] },
  };
  function showRotateHandle(_THREE, parent, current, pose, ringColor, arrowColor) {
    const result = current ?? new Group();
    if (!current) { const arrow = new Mesh(null, null); arrow.userData.part = 'arrow'; result.add(arrow); parent.add(result); }
    result.visible = true; result.pose = clone(pose); result.colors = [ringColor, arrowColor]; return result;
  }
  const bind = runInNewContext(`${source}\nbindVirtualCameraEditor;`, {
    createRotatePointer, isTyping, groundToWorldXYZ, showRotateHandle,
  });
  let editor;
  const onChange = records => {
    drawn.clear(); for (const record of records) { const item = virtualCameraView(record); drawn.set(record.id, item); }
    if (updateFailure) throw new Error('렌더러 실패');
  };
  editor = bind({ THREE, view, display, state, root, keyTarget, headingForPoint: () => 0,
    getBlockers: () => blocker ? [blocker] : [],
    onBegin: () => editor?.cancel(), onChange, onSelect: record => selections.push(clone(record)),
    onStatus: (message, kind) => statuses.push({ message, kind }), onFailure: error => failures.push(error.message) });
  function event(x = 0, y = 0, changes = {}) {
    return { pointerId: 1, isPrimary: true, button: 0, clientX: x, clientY: y, shiftKey: false,
      target: canvas, preventDefault() { this.defaultPrevented = true; },
      stopImmediatePropagation() { this.stopped = true; }, ...changes };
  }
  const pointer = (name, x = 0, y = 0, changes = {}) => canvas.emit(name, event(x, y, changes));
  const key = (name, changes = {}) => keyTarget.emit('keydown', event(0, 0,
    { key: name, target: document.activeElement ?? canvas, ...changes }));
  const add = () => { nodes.get('add').emit('click'); pointer('pointerdown'); return state.list().at(-1); };
  const draw = id => drawn.get(id)?.roadSite.directions[0];
  return { nodes, canvas, keyTarget, view, scene, state, editor, drawn, draw, selections, statuses, failures, document, focusCalls,
    pointer, key, add, captures, hit: (id, arrow = false) => { bodyHit = id; arrowHit = arrow; },
    ground: value => { failedGround = !value; }, plane: value => { failedPlane = !value; },
    block: value => { blocker = value ? new Group() : null; },
    failUpdate: () => { updateFailure = true; }, snapshot: () => clone({ records: state.list(), history: state.historyInfo() }) };
}

test('사용자 설치 자료는 GIS 원본 행/경위도를 만들지 않으며 독립 복사본을 반환한다', () => {
  const record = { id: 'user-camera', number: 105, display_number: 1, session_id: 's', position: [3, 4], heading_deg: 180 };
  const { camera, roadSite } = virtualCameraView(record);
  assert.equal(camera.source_feature_index, null); assert.equal(camera.lonlat, null);
  assert.equal(camera.position_status, 'USER_PLACED_VIRTUAL'); assert.equal(camera.gctv_number, 105);
  assert.equal(camera.display_number, 1); assert.equal(camera.label, '가상 CCTV 1');
  assert.equal(roadSite.directions[0].heading_deg, 180);
  camera.position[0] = 100; roadSite.directions[0].position[1] = 100;
  assert.deepEqual(record.position, [3, 4]); assert.deepEqual(roadSite.trial_position, [3, 4]);
});

test('도로 밖 설치를 거부하고 도로 위 설치·기존 광학 사용용 자료·번호를 연결한다', () => {
  const f = fixture(); f.nodes.get('add').emit('click');
  assert.equal(f.editor.isBusy(), true); assert.equal(f.view.controls.enabled, false);
  f.pointer('pointerdown', 50, 50); assert.equal(f.state.list().length, 0);
  assert.equal(f.statuses.at(-1).kind, 'error');
  f.pointer('pointerdown', 0, 0);
  assert.equal(f.state.list()[0].number, 105); assert.equal(f.editor.isBusy(), false);
  assert.equal(f.state.list()[0].display_number, 1);
  assert.equal(f.nodes.get('list').children[1].textContent, '가상 CCTV 1 · 0°');
  assert.equal(f.view.controls.enabled, true); assert.equal(f.nodes.get('list').value, f.state.list()[0].id);
  assert.equal(f.draw(f.state.list()[0].id).heading_deg, 0);
});

test('설치 Esc·건물에 가린 설치·포인터 취소는 기록을 만들지 않는다', () => {
  const f = fixture(); f.nodes.get('add').emit('click'); f.ground(false);
  f.pointer('pointerdown'); assert.equal(f.state.list().length, 0);
  f.key('Escape'); assert.equal(f.editor.isBusy(), false); assert.equal(f.state.canUndo(), false);
  f.nodes.get('add').emit('click'); f.pointer('pointercancel');
  assert.equal(f.editor.isBusy(), false); assert.equal(f.state.canUndo(), false);
});

test('본체 우클릭·삼각형 왼쪽 누름은 회전을 시작하지 않는다', () => {
  const f = fixture(), record = f.add(), before = f.snapshot(); f.hit(record.id);
  assert.equal(f.pointer('pointerdown', 0, -10, { button: 2 }).stopped, true);
  f.pointer('pointermove', 0, 10, { button: 2 }); f.pointer('pointerup', 0, 10, { button: 2 });
  assert.deepEqual(f.snapshot(), before);
  f.hit(record.id, true); f.pointer('pointerdown', 0, -10); f.pointer('pointermove', 0, 10);
  assert.equal(f.editor.isBusy(), false); assert.deepEqual(f.snapshot(), before);
});

test('삼각형 우클릭은 같은 X 좌표의 뒤쪽 180°까지 미리보기하고 놓을 때만 확정·Undo한다', () => {
  const f = fixture(), record = f.add(), before = f.snapshot(); f.hit(record.id, true);
  f.pointer('pointerdown', 0, -10, { button: 2 });
  assert.equal(f.editor.isBusy(), true);
  f.pointer('pointermove', 0, 10, { button: 2 });
  assert.equal(f.draw(record.id).heading_deg, 180); assert.deepEqual(f.snapshot(), before);
  f.pointer('pointerup', 0, 10, { button: 2 });
  const rotated = f.state.list()[0];
  assert.notEqual(rotated.id, record.id);
  assert.equal(rotated.heading_deg, 180); assert.equal(f.editor.isBusy(), false);
  assert.equal(f.state.get(record.id), null);
  assert.equal(f.drawn.has(record.id), false);
  assert.equal(f.draw(rotated.id).heading_deg, 180);
  assert.equal(f.editor.selectedId(), rotated.id);
  assert.equal(f.nodes.get('list').value, rotated.id);
  assert.equal(rotated.number, record.number); assert.equal(rotated.display_number, record.display_number);
  assert.equal(f.captures.size, 0);
  f.nodes.get('undo').emit('click'); assert.deepEqual(f.snapshot(), before);
  assert.equal(f.editor.selectedId(), record.id);
  assert.equal(f.drawn.has(rotated.id), false);
  assert.equal(f.draw(record.id).heading_deg, 0);
});

for (const abort of ['Escape', 'blur', 'pointercancel', 'lostpointercapture']) {
  test(`회전 중 ${abort}는 미리보기만 복구하고 확정값·이력을 보존한다`, () => {
    const f = fixture(), record = f.add(), before = f.snapshot(); f.hit(record.id, true);
    f.pointer('pointerdown', 0, -10, { button: 2 }); f.pointer('pointermove', 0, 10, { button: 2 });
    if (abort === 'Escape') f.key(abort);
    else if (abort === 'blur') f.keyTarget.emit('blur');
    else f.pointer(abort);
    assert.deepEqual(f.snapshot(), before); assert.equal(f.draw(record.id).heading_deg, 0);
    assert.equal(f.editor.isBusy(), false); assert.equal(f.view.controls.enabled, true);
  });
}

test('다른 포인터와 무효 지면 회전 확정은 배치·이력을 바꾸지 않는다', () => {
  const f = fixture(), record = f.add(), before = f.snapshot(); f.hit(record.id, true);
  f.pointer('pointerdown', 0, -10, { button: 2 });
  f.pointer('pointermove', 0, 10, { button: 2, pointerId: 2 });
  f.pointer('pointerup', 0, 10, { button: 2, pointerId: 2 });
  assert.equal(f.editor.isBusy(), true); assert.deepEqual(f.snapshot(), before);
  f.pointer('pointermove', 0, 10, { button: 2 }); f.plane(false);
  f.pointer('pointerup', 0, 10, { button: 2 });
  assert.deepEqual(f.snapshot(), before); assert.equal(f.draw(record.id).heading_deg, 0);
});

test('CCTV 이동은 도로에서만 확정하며 마지막 포인터가 도로 밖이면 이전 위치를 복원한다', () => {
  const f = fixture(), record = f.add(), before = f.snapshot(); f.hit(record.id);
  f.pointer('pointerdown'); f.pointer('pointermove', 6, 0);
  assert.deepEqual(clone(f.draw(record.id).position), [6, 0]); assert.deepEqual(f.snapshot(), before);
  f.pointer('pointerup', 40, 0); assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(clone(f.draw(record.id).position), [0, 0]);
  f.pointer('pointerdown'); f.pointer('pointermove', 6, 0); f.pointer('pointerup', 6, 0);
  const moved = f.state.list()[0];
  assert.notEqual(moved.id, record.id);
  assert.deepEqual(moved.position, [6, 0]);
  assert.deepEqual(clone(f.draw(moved.id).position), [6, 0]);
  assert.equal(f.drawn.has(record.id), false);
  assert.equal(f.editor.selectedId(), moved.id);
  assert.equal(f.nodes.get('list').value, moved.id);
  assert.equal(moved.number, record.number); assert.equal(moved.display_number, record.display_number);
  f.nodes.get('undo').emit('click'); assert.deepEqual(f.snapshot(), before);
  assert.equal(f.editor.selectedId(), record.id);
  assert.equal(f.drawn.has(moved.id), false);
});

test('삭제·Undo는 설치 ID와 방향을 복원하고 번호를 재사용하지 않는다', () => {
  const f = fixture(), record = f.add(); f.nodes.get('delete').emit('click');
  assert.deepEqual(f.state.list(), []); assert.equal(f.selections.at(-1), null);
  f.nodes.get('undo').emit('click'); assert.deepEqual(f.state.get(record.id), record);
  assert.equal(f.editor.selectedId(), record.id);
  const next = f.add(); assert.equal(next.number, 106); assert.equal(next.display_number, 2);
  f.editor.select(next.id);
  assert.match(f.statuses.at(-1).message, /^가상 CCTV 2 선택/);
});

test('외부 촬영 잠금은 편집을 막고 overlay는 preview 오류가 나도 가시성을 복원한다', () => {
  const f = fixture(), record = f.add(); f.editor.setBusy(true);
  f.nodes.get('add').emit('click'); f.hit(record.id, true); f.pointer('pointerdown', 0, -10, { button: 2 });
  assert.equal(f.editor.isBusy(), false); assert.equal(f.nodes.get('add').disabled, true);
  const group = f.scene.children[0];
  assert.throws(() => f.editor.withoutOverlay(() => { assert.equal(group.visible, false); throw new Error('preview'); }), /preview/);
  assert.equal(group.visible, true); assert.equal(group.userData.excludeFromCctvCapture, true);
  f.editor.setBusy(false); assert.equal(f.nodes.get('add').disabled, false);
});

test('표시 적용 실패는 이력을 보존하고 공통 실패 처리로 편집을 중단시킨다', () => {
  const f = fixture(), record = f.add(), before = f.snapshot(); f.hit(record.id, true); f.failUpdate();
  f.pointer('pointerdown', 0, -10, { button: 2 }); f.pointer('pointermove', 0, 10, { button: 2 });
  f.pointer('pointerup', 0, 10, { button: 2 });
  assert.deepEqual(f.snapshot(), before); assert.equal(f.failures.length, 1);
  assert.match(f.failures[0], /화면/);
});

test('나중에 배치한 차량·상자가 앞을 가리면 CCTV 삼각형 회전과 본체 선택을 막는다', () => {
  const f = fixture(), record = f.add(), before = f.snapshot();
  f.hit(record.id, true); f.block(true);
  f.pointer('pointerdown', 0, -10, { button: 2 });
  assert.equal(f.editor.isBusy(), false); assert.deepEqual(f.snapshot(), before);
  f.editor.deselect(); f.hit(record.id);
  const event = f.pointer('pointerdown');
  assert.equal(event.stopped, undefined); assert.equal(f.editor.selectedId(), null);
  f.block(false); f.pointer('pointerdown'); f.pointer('pointerup');
  assert.equal(f.editor.selectedId(), record.id);
  f.hit(record.id, true); f.pointer('pointerdown', 0, -10, { button: 2 });
  assert.equal(f.editor.isBusy(), true);
  f.key('Escape'); assert.deepEqual(f.snapshot(), before);
});

test('목록 선택 뒤 포인터 편집은 캔버스로 초점을 옮겨 Esc 취소와 Delete를 받는다', () => {
  const f = fixture(), record = f.add(), before = f.snapshot(), list = f.nodes.get('list');
  list.focus(); list.value = record.id; list.emit('change');
  // 선택 상자 자체를 조작하는 키는 기존 입력 보호를 유지한다.
  f.key('Delete'); assert.deepEqual(f.snapshot(), before);
  f.hit(record.id, true); f.pointer('pointerdown', 0, -10, { button: 2 });
  assert.equal(f.document.activeElement, f.canvas);
  assert.deepEqual(clone(f.focusCalls.at(-1).options), { preventScroll: true });
  f.pointer('pointermove', 0, 10, { button: 2 }); f.key('Escape');
  assert.equal(f.editor.isBusy(), false); assert.deepEqual(f.snapshot(), before);
  assert.equal(f.draw(record.id).heading_deg, 0);
  list.focus(); f.hit(record.id); f.pointer('pointerdown');
  assert.equal(f.document.activeElement, f.canvas);
  f.pointer('pointermove', 6, 0); f.key('Escape');
  assert.deepEqual(f.snapshot(), before);
  f.key('Delete'); assert.deepEqual(f.state.list(), []);
  list.focus(); f.nodes.get('add').emit('click'); f.pointer('pointerdown', 50, 0);
  assert.equal(f.document.activeElement, f.canvas);
  f.key('Escape'); assert.equal(f.editor.isBusy(), false);
  assert.equal(f.canvas.getAttribute('tabindex'), '0');
  f.editor.dispose(); assert.equal(f.canvas.getAttribute('tabindex'), null);
});
