import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createVirtualCameraState } from '../cctv/virtual-camera-state.js';
import { createCctvFaultSimulation } from '../cctv/fault-simulation.js';
import { bindCctvFaultControls } from './cctv-fault-controls.js';
import { virtualCameraView } from './virtual-camera-editor.js';
import { syntheticTrialRoad } from '../fixtures/trial-road.js';
import { createCameraPickerState } from './camera-picker.js';

// main의 실제 설치 동기화를 상태·장애 조작과 실행한다. DOM/Three.js 표시는 합성 대역이다.
const source = readFileSync(new URL('../vehicles/playground/main.js', import.meta.url), 'utf8');
const start = source.indexOf('    const refreshCameraFaultLabel=');
const end = source.indexOf('    virtualCameraEditor=bindVirtualCameraEditor', start);
assert.ok(start >= 0 && end > start);
const clone = value => JSON.parse(JSON.stringify(value));

function fixture() {
  const nodes = new Map();
  function element() {
    const attrs = new Map(), events = new Map();
    return { hidden: false, disabled: false, textContent: '', dataset: {}, children: [],
      setAttribute(key, value) { attrs.set(key, String(value)); }, getAttribute: key => attrs.get(key) ?? null,
      removeAttribute(key) { attrs.delete(key); },
      append(...items) { for (const item of items) { item.parent = this; this.children.push(item); } },
      replaceChildren(...items) { this.children = items; },
      remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); },
      addEventListener(type, callback) { events.set(type, callback); },
      removeEventListener(type) { events.delete(type); },
      click() { events.get('click')?.(); },
    };
  }
  const get = id => { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id); };
  const doc = { createElement: element, createElementNS: element };
  const root = { ownerDocument: doc, querySelector: selector => get(selector.slice(1)) };
  const roads = syntheticTrialRoad([-30, -30, 30, 30]);
  const original = Object.freeze({ id: 'registered-site', label: '등록 주소', position: Object.freeze([5, 5]) });
  const originalRoad = Object.freeze({ trial_position: Object.freeze([5, 5]),
    directions: Object.freeze([Object.freeze({id:'registered-direction',label:'북쪽',heading_deg:0})]) });
  const originalOption = Object.freeze({ directionNumber: 1 });
  const originalLabel = element(); originalLabel.textContent = 'GCTV 1';
  const cameraLabels = [{ camera: original, el: originalLabel, number: 1 }];
  const roadSites = new Map([[original.id, originalRoad]]);
  const cameraOptions = new Map([['registered-direction', originalOption]]);
  const faultSimulation = createCctvFaultSimulation();
  const pickerState = createCameraPickerState([original], roadSites), pickerWarnings = new Map();
  const cameraPicker = {
    setCameras(next) { pickerState.setCameras(next); for(const id of pickerWarnings.keys()) {
      if(!next.some(camera=>camera.id===id))pickerWarnings.delete(id);
    } },
    setDirectionWarning(id, directionId, fault) {
      assert.equal(roadSites.get(id).directions.some(direction=>direction.id===directionId),true);
      if(fault.warning)pickerWarnings.set(id,fault.mode);else pickerWarnings.delete(id);
    },
  };
  const drawn = new Map();
  const context = { $, document: doc, cameras: [original], cameraLabels, roadSites, cameraOptions, faultSimulation, cameraPicker,
    createVirtualCameraState, virtualCameraView, crypto: { randomUUID: () => 'integration-session' },
    site: { bounds: [-30, -30, 30, 30], buildings: [] },
    view: { getPlacementRoads: () => roads }, virtualCameraState: null,
    display: {
      addVirtualCamera(camera, roadSite) { assert.equal(drawn.has(camera.id), false); drawn.set(camera.id, clone({ camera, roadSite })); },
      updateVirtualCamera(camera, roadSite) { assert.equal(drawn.has(camera.id), true); drawn.set(camera.id, clone({ camera, roadSite })); },
      removeVirtualCamera(id) { return drawn.delete(id); },
    }, virtualCameraEditor: { select() {} },
  };
  function $(id) { return get(id); }
  runInNewContext(source.slice(start, end) + '\nthis.syncInstalledCameras=syncInstalledCameras;this.refreshCameraFaultLabel=refreshCameraFaultLabel;', context);
  const failures = [];
  const ui = bindCctvFaultControls({ root, simulation: faultSimulation,
    onChange: (siteId,directionId,fault) => {context.refreshCameraFaultLabel(siteId);cameraPicker.setDirectionWarning(siteId,directionId,fault);}, onFailure: error => failures.push(error) });
  const state = context.virtualCameraState, sync = context.syncInstalledCameras;
  const selected = record => ui.selectView(record ? { siteId: record.id, directionId: `${record.id}-direction-1`,
    number: record.number, directionNumber: 1, displayName:`가상 CCTV ${record.display_number}` } : null);
  const add = () => {
    const record = state.add([0, 0], 0, value => sync([...state.list(), value])).record;
    selected(record); return record;
  };
  const remove = record => { const result = state.remove(record.id, () => sync(state.list().filter(item => item.id !== record.id))); selected(null); return result; };
  const move = (record, position) => {
    const result = state.move(record.id, position, next => sync(state.list().map(item => item.id === record.id ? next : item)));
    if (result.ok) selected(result.record);
    return result;
  };
  const rotate = (record, heading) => {
    const result = state.rotate(record.id, heading, next => sync(state.list().map(item => item.id === record.id ? next : item)));
    if (result.ok) selected(result.record);
    return result;
  };
  const undo = () => { const result = state.undo(records => sync(records)); selected(result.record); return result; };
  const label = record => cameraLabels.find(entry => entry.camera.id === record.id)?.el;
  return { state, drawn, faultSimulation, get, add, move, rotate, remove, undo, selected, label, failures, pickerState, pickerWarnings,
    originals: () => ({ camera: cameraLabels[0].camera, road: roadSites.get(original.id), option: cameraOptions.get('registered-direction'), label: originalLabel.textContent }),
    originalValues: { camera: original, road: originalRoad, option: originalOption, label: 'GCTV 1' } };
}

for (const [button, mode] of [['fault-offline', 'camera_offline'], ['fault-dirty', 'lens_obscured']]) {
  test(`가상 CCTV ${mode} 삭제 시 경고를 제거하고 Undo 시 같은 상태·이름표를 복원한다`, () => {
    const f = fixture(), record = f.add(); f.get(button).click();
    const fault = f.faultSimulation.get(record.id, `${record.id}-direction-1`);
    assert.equal(fault.mode, mode);
    assert.equal(f.label(record).dataset.faultMode, mode);
    assert.equal(f.pickerWarnings.get(record.id),mode);
    assert.match(f.get('fault-summary').textContent, /장애 1화면/);
    assert.equal(f.remove(record).ok, true);
    assert.equal(f.drawn.has(record.id), false);
    assert.equal(f.label(record), undefined);
    assert.equal(f.pickerWarnings.has(record.id),false);
    assert.equal(f.faultSimulation.snapshot().length, 0);
    assert.equal(f.get('fault-summary').hidden, true);
    assert.equal(f.get('fault-map-alert').hidden, true);
    assert.equal(f.undo().ok, true);
    assert.deepEqual(f.state.get(record.id), record);
    assert.equal(f.faultSimulation.get(record.id, `${record.id}-direction-1`).mode, mode);
    assert.equal(f.label(record).dataset.faultMode, mode);
    assert.equal(f.label(record).dataset.faultCount, '1');
    assert.equal(f.pickerWarnings.get(record.id),mode);
    assert.match(f.label(record).textContent, /! 1화면/);
    assert.equal(f.get('fault-summary').hidden, false);
    assert.equal(f.get('fault-preview-badge').hidden, false);
    assert.deepEqual(f.originals(), f.originalValues);
    assert.deepEqual(f.failures, []);
  });
}

test('삭제/Undo 뒤 정상 복구한 CCTV를 다시 삭제해도 예전 고장을 되살리지 않는다', () => {
  const f = fixture(), first = f.add(); f.get('fault-offline').click();
  f.remove(first); f.undo(); f.get('fault-reset').click();
  assert.equal(f.label(first).dataset.faultMode, 'normal');
  f.remove(first); f.undo();
  assert.equal(f.faultSimulation.get(first.id, `${first.id}-direction-1`).mode, 'normal');
  assert.equal(f.label(first).dataset.faultCount, '0');
  assert.equal(f.get('fault-summary').hidden, true);
  f.remove(first);
  const second = f.add();
  assert.notEqual(second.id, first.id); assert.equal(second.number, first.number + 1);
  assert.equal(f.faultSimulation.get(second.id, `${second.id}-direction-1`).mode, 'normal');
  assert.equal(f.label(second).dataset.faultMode, 'normal');
});

test('확정 이동의 새 설치 ID는 지도·검색·촬영 방향에 반영되고 Undo는 이전 ID를 복원한다', () => {
  const f = fixture(), original = f.add();
  f.pickerState.setQuery('CCTV 1');
  const result = f.move(original, [3, 4]);
  assert.equal(result.ok, true);
  const moved = result.record;
  assert.notEqual(moved.id, original.id);
  assert.equal(moved.number, original.number);
  assert.equal(moved.display_number, original.display_number);
  assert.equal(f.drawn.has(original.id), false);
  assert.equal(f.label(original), undefined);
  assert.equal(f.drawn.get(moved.id).roadSite.directions[0].id, `${moved.id}-direction-1`);
  assert.deepEqual(f.drawn.get(moved.id).camera.position, [3, 4]);
  assert.equal(f.label(moved).textContent, '가상 CCTV 1');
  assert.deepEqual(f.pickerState.snapshot().entries.map(entry => entry.cameraId), [moved.id]);
  assert.equal(f.undo().ok, true);
  assert.equal(f.drawn.has(moved.id), false);
  assert.deepEqual(f.state.get(original.id), original);
  assert.deepEqual(f.pickerState.snapshot().entries.map(entry => entry.cameraId), [original.id]);
  assert.deepEqual(f.originals(), f.originalValues);
  assert.deepEqual(f.failures, []);
});

for (const [initialButton, changedButton, expectedMode] of [
  [null, 'fault-dirty', 'lens_obscured'], ['fault-offline', 'fault-reset', 'normal'],
]) {
  test(`회전 후 장애를 ${expectedMode}로 바꾸면 Undo는 이전 ID와 현재 장애 상태를 함께 유지한다`, () => {
    const f = fixture(), original = f.add();
    if (initialButton) f.get(initialButton).click();
    const result = f.rotate(original, 180);
    assert.equal(result.ok, true);
    const rotated = result.record;
    assert.notEqual(rotated.id, original.id);
    assert.equal(rotated.display_number, original.display_number);
    f.get(changedButton).click();
    assert.equal(f.faultSimulation.get(rotated.id, `${rotated.id}-direction-1`).mode, expectedMode);
    assert.equal(f.undo().ok, true);
    assert.deepEqual(f.state.get(original.id), original);
    assert.equal(f.drawn.has(rotated.id), false);
    assert.equal(f.faultSimulation.get(original.id, `${original.id}-direction-1`).mode, expectedMode);
    assert.equal(f.label(original).dataset.faultMode, expectedMode);
    assert.equal(f.label(original).dataset.faultCount, expectedMode === 'normal' ? '0' : '1');
    assert.equal(f.pickerWarnings.has(rotated.id), false);
    assert.equal(f.pickerWarnings.get(original.id), expectedMode === 'normal' ? undefined : expectedMode);
    assert.equal(f.get('fault-summary').hidden, expectedMode === 'normal');
    assert.deepEqual(f.originals(), f.originalValues);
    assert.deepEqual(f.failures, []);
  });
}

test('실제 설치 동기화는 등록 주소를 보존하며 표시 번호로 검색하고 삭제·Undo를 반영한다',()=>{
  const f=fixture();
  f.pickerState.setQuery('CCTV 1');
  assert.equal(f.pickerState.snapshot().totalMatches,0);
  const first=f.add();
  assert.equal(first.display_number,1);
  assert.equal(f.label(first).textContent,'가상 CCTV 1');
  assert.match(f.get('fault-scope').textContent,/^가상 CCTV 1 화면/);
  assert.deepEqual(f.pickerState.snapshot().entries.map(entry=>entry.cameraId),[first.id]);
  f.pickerState.setQuery('1');
  assert.deepEqual(f.pickerState.snapshot().entries.map(entry=>entry.cameraId),['registered-site',first.id]);
  f.pickerState.setQuery('등록 주소');
  assert.equal(f.pickerState.snapshot().totalMatches,0);
  f.pickerState.setQuery('CCTV 1');f.remove(first);
  assert.equal(f.pickerState.snapshot().totalMatches,0);
  f.undo();
  assert.deepEqual(f.pickerState.snapshot().entries.map(entry=>entry.cameraId),[first.id]);
  assert.deepEqual(f.originals(),f.originalValues);
});

test('다른 CCTV 장애를 보존하고 삭제한 설치의 경고만 집계에서 제거한다', () => {
  const f = fixture(), first = f.add(); f.get('fault-offline').click();
  const second = f.add(); f.get('fault-dirty').click();
  assert.equal(f.faultSimulation.snapshot().length, 2);
  f.remove(first);
  assert.equal(f.faultSimulation.snapshot().length, 1);
  assert.equal(f.faultSimulation.snapshot()[0].site_id, second.id);
  assert.match(f.get('fault-summary').textContent, /장애 1화면/);
  f.undo();
  assert.equal(f.faultSimulation.snapshot().length, 2);
  assert.equal(f.label(first).dataset.faultMode, 'camera_offline');
  assert.equal(f.label(second).dataset.faultMode, 'lens_obscured');
  assert.match(f.get('fault-summary').textContent, /장애 2화면/);
});

test('CCTV 선택 차폐는 매 호출마다 새 차량·상자와 삭제를 반영하고 편집 보조물은 제외한다', () => {
  const stop = source.indexOf("    $('virtual-camera-optics')", end);
  assert.ok(stop > end);
  const building = { name: 'building' }, vehicle = { userData: { role: 'vehicle' } };
  const obstacle = { userData: { role: 'obstacle' } }, helper = { userData: { role: 'selection' } };
  const owned = { children: [vehicle, helper] };
  let options;
  const context = { THREE: {}, fixedMeshes: [building], virtualCameraState: {}, virtualCameraEditor: null,
    view: { scene: { getObjectByName(name) { assert.equal(name, 'vehicle-playground-owned-layer'); return owned; } } },
    display: {}, document: { body: {} }, bindVirtualCameraEditor: value => { options = value; return {}; },
    syncInstalledCameras() {}, fail() {},
  };
  runInNewContext(source.slice(end, stop), context);
  assert.deepEqual(Array.from(options.getBlockers()), [building, vehicle]);
  owned.children.push(obstacle);
  assert.deepEqual(Array.from(options.getBlockers()), [building, vehicle, obstacle]);
  owned.children = [helper, obstacle];
  assert.deepEqual(Array.from(options.getBlockers()), [building, obstacle]);
});
