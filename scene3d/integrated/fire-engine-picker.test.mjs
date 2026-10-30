import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {JSDOM} from 'jsdom';
import {DEFAULT_FIRE_ENGINE_MODEL_ID, VEHICLE_CATALOG, isFireEngineProfile, vehicleSourceSummary} from '../vehicles/catalog.js';
import {formatMillimeters} from '../vehicles/display-units.js';
import {createTrialState} from '../vehicles/playground/state.js';
import {syntheticTrialRoad} from '../fixtures/trial-road.js';

// 실제 HTML과 main의 선택·추가 연결 코드를 실행한다. GLB 로딩·GPU는 대역이며 원본 제원 확인 검사는 아니다.
const source = readFileSync(new URL('../vehicles/playground/main.js', import.meta.url), 'utf8');
function code(from, to) {
  const start = source.indexOf(from), end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `실제 컨트롤러 구간: ${from}`);
  return source.slice(start, end);
}
const modelFunctions = code('function syncModel()', 'function say(');
const modeFunction = code('function setMode(next)', 'const editNames =');
const addFunction = code('function commitAdd(point, heading)', 'function commitObstacle(');
const deselectFunction = code('function deselectObjects()', 'function select(');
const populate = code('  for (const modelProfile of profiles) {', '  // 통합 화면만 채팅1');
const events = code("  for(const id of ['vehicle-model','fire-engine-model'])", "  if($('add-obstacle'))");
const fireEngines = VEHICLE_CATALOG.filter((entry) => entry.role === 'fire_engine');

function syntheticProfiles() {
  const dimensions = [[4.485, 1.855, 1.635], [7.54, 2.31, 2.97], [5.2, 1.9, 2.8], [13, 2.5, 4]];
  return VEHICLE_CATALOG.map((entry, i) => ({
    model_id: entry.modelId, name: entry.label, short_name: entry.label, asset: entry.asset,
    object_role: entry.role, size_basis: i === 0 ? 'WITH_MIRRORS' : 'BODY_ONLY',
    dimensions_m: {length: dimensions[i][0], body_width: dimensions[i][1], height: dimensions[i][2],
      ...(i === 0 ? {mirror_width: 2.1} : {})},
    source: {kind: i === 0 ? 'USER_DOCUMENT' : i === 1 ? 'OFFICIAL_PDF' : 'REGISTERED_SPECIFICATION',
      authority: i === 0 ? undefined : '소방청', document_title: `${entry.label} 합성 제원`,
      document_date: i === 1 ? '2024-03-04' : '2025-12-24', page: i === 1 ? 1 : null,
      source_hash_reverified: i === 1, dimension_status: i === 0 ? 'USER_DOCUMENT_VALUES'
        : i === 1 ? 'DOCUMENT_REPRESENTATIVE_VALUES' : 'SPECIFICATION_UPPER_LIMITS'},
  }));
}

async function fixture(t, {integrated = true, requested = ''} = {}) {
  const html = readFileSync(new URL(integrated ? './index.html' : '../vehicles/playground/index.html', import.meta.url), 'utf8');
  const dom = new JSDOM(html, {url:`http://localhost/${requested ? `?model=${requested}` : ''}`});
  t.after(() => dom.window.close());
  const {document} = dom.window, profiles = syntheticProfiles(), placed = [], loaded = [], validated = [];
  const bounds=[-100, -100, 100, 100];
  const context = {
    document, location: dom.window.location, URLSearchParams, integrated, disposed: false,
    $: (id) => document.getElementById(id), profiles, models: [], profile: null, selectedModelId: null,
    virtualCameraEditor: null, selectedId: null, mode: 'idle', pending: null, rotatePointerId: null,
    DEFAULT_FIRE_ENGINE_MODEL_ID, VEHICLE_CATALOG, isFireEngineProfile, vehicleSourceSummary, formatMillimeters,
    state: createTrialState({site:{bounds,buildings:[],roads:syntheticTrialRoad(bounds)}, profiles}),
    layer: {clearCandidate() {}, add: (record) => placed.push(structuredClone(record))},
    view: {controls:{enabled:true}, render() {}}, syncUndo() {},
    say(message) { document.getElementById('status').textContent = message; },
    select(id) { context.selectedId = id; },
    listen: (element, name, callback) => element.addEventListener(name, callback),
    deadline: (promise) => promise, disposeTree() {}, assetUrl: (path) => path,
    THREE: {}, validateVehicleTemplate(_three, _template, profile) { validated.push(profile.model_id); },
    GLTFLoader: class { async loadAsync(url) { loaded.push(url); return {scene:{}}; } },
  };
  runInNewContext(`${modelFunctions}\n${modeFunction}\n${addFunction}\n${deselectFunction}`, context);
  context.cancel = () => context.setMode('idle');
  await runInNewContext(`(async()=>{${populate}})()`, context);
  runInNewContext(events, context);
  for (const id of ['fire-engine-model', 'vehicle-model', 'add-fire-engine', 'add-general-vehicle', 'add']) {
    const element = document.getElementById(id);
    if (element) element.disabled = false; // 나머지 GIS/WebGL 준비를 완료한 뒤의 컨트롤 상태다.
  }
  return {context, profiles, placed, loaded, validated, get:context.$,
    change(id, value) {
      const element = context.$(id);
      element.value = value;
      element.dispatchEvent(new dom.window.Event('change', {bubbles:true}));
    },
  };
}

test('공용 목록은 일반차량 1종과 소방차 3종의 자산·기존 URL·기본 중형을 구분한다', () => {
  assert.equal(VEHICLE_CATALOG.length, 4);
  assert.equal(fireEngines.length, 3);
  assert.equal(fireEngines[0].modelId, DEFAULT_FIRE_ENGINE_MODEL_ID);
  assert.equal(fireEngines[0].previewKey, 'fire-engine');
  assert.equal(VEHICLE_CATALOG[0].previewKey, 'sportage');
  for (const key of ['modelId', 'profileFile', 'asset', 'previewKey']) {
    assert.equal(new Set(VEHICLE_CATALOG.map((entry) => entry[key])).size, 4, key);
  }
  for (const entry of fireEngines) assert.equal(isFireEngineProfile({model_id:entry.modelId}), true);
  assert.equal(isFireEngineProfile({size_basis:'BODY_ONLY',model_id:'unknown-body-model'}), false);
  assert.equal(isFireEngineProfile({object_role:'fire_engine',model_id:'explicit-role'}), true);
});

test('미러 생략 여부와 별개로 대표 제원·등록 규격 상한·원문 재검증 상태를 표시한다', () => {
  const profiles = syntheticProfiles();
  const medium = vehicleSourceSummary(profiles[1]);
  assert.match(medium.source, /1쪽.*대표 제원.*원문 해시 대조/);
  assert.doesNotMatch(medium.source, /규격 상한/);
  for (const profile of profiles.slice(2)) {
    const summary = vehicleSourceSummary(profile);
    assert.match(summary.basis, /제작규격 상한 치수.*미러 없는 모형/);
    assert.match(summary.source, /등록 제작규격 상한.*실측·대표값 아님.*원문 재검증 전/);
    assert.ok(summary.source.includes(profile.source.document_title));
    assert.doesNotMatch(summary.source, /1쪽|주력소방차 제원|null쪽|원문 해시 대조/);
  }
  assert.match(vehicleSourceSummary(profiles[0]).basis, /2,100 mm.*임시 모델값/);
});

for (const integrated of [true, false]) {
  test(`${integrated ? '통합' : '차량 시험'} 화면에서 소방차 3종 선택·추가는 일반차량 선택을 보존한다`, async (t) => {
    const f = await fixture(t, {integrated}), fire = f.get('fire-engine-model'), general = f.get('vehicle-model');
    assert.deepEqual([...fire.options].map((option) => option.value), fireEngines.map((item) => item.modelId));
    assert.equal(fire.value, DEFAULT_FIRE_ENGINE_MODEL_ID);
    assert.deepEqual([...general.options].map((option) => option.value), [VEHICLE_CATALOG[0].modelId]);
    assert.deepEqual(f.loaded, VEHICLE_CATALOG.map((item) => `../generated/${item.asset}`));
    assert.deepEqual(f.validated, VEHICLE_CATALOG.map((item) => item.modelId));
    for (const [i, entry] of fireEngines.entries()) {
      f.change('fire-engine-model', entry.modelId);
      assert.equal(f.context.mode, 'idle');
      assert.equal(f.get('asset-name').textContent, entry.label);
      assert.equal(f.context.selectedModelId, entry.modelId);
      assert.equal(general.value, VEHICLE_CATALOG[0].modelId);
      f.get('add-fire-engine').click();
      assert.equal(f.context.mode, 'add');
      if(integrated)assert.equal(f.context.selectedId,null,'새 배치를 시작하면 이전 객체의 선택을 해제한다');
      assert.equal(f.get('add-fire-engine').getAttribute('aria-pressed'), 'true');
      assert.equal(f.get('add').getAttribute('aria-pressed'), 'false');
      assert.equal(f.context.commitAdd([-40 + i * 40, 0], 0), true);
      const record = f.placed.at(-1), profile = f.profiles.find((item) => item.model_id === entry.modelId);
      assert.equal(record.model_id, entry.modelId);
      assert.equal(record.object_role, 'fire_engine');
      assert.deepEqual(record.dimensions_m, {length:profile.dimensions_m.length,
        width:profile.dimensions_m.body_width,height:profile.dimensions_m.height});
      assert.deepEqual(record.model_source, profile.source);
      (f.get('add-general-vehicle') || f.get('add')).click();
      if(integrated)assert.equal(f.context.selectedId,null,'일반차량 배치도 이전 소방차 선택을 해제한다');
      assert.equal(f.context.selectedModelId, general.value);
      assert.equal(f.get('add-fire-engine').getAttribute('aria-pressed'), 'false');
      assert.equal(fire.value, entry.modelId, '일반차량 추가가 마지막 소방차 선택을 덮지 않는다');
      f.get('add-fire-engine').click();
      assert.equal(f.context.selectedModelId, entry.modelId);
    }
    assert.equal(f.placed.length, 3);
    assert.equal(f.context.state.snapshot().placements.length, 3);
    assert.throws(() => f.context.chooseModel('missing-model'), /등록된 차량 모델/);
  });

  test(`${integrated ? '통합' : '차량 시험'} 화면의 모델 URL은 해당 소방차만 선택하고 일반차량 목록에 섞지 않는다`, async (t) => {
    const id = fireEngines[2].modelId;
    const f = await fixture(t, {integrated, requested:id});
    assert.equal(f.context.selectedModelId, id);
    assert.equal(f.get('fire-engine-model').value, id);
    assert.equal(f.get('vehicle-model').value, VEHICLE_CATALOG[0].modelId);
    assert.match(f.get('asset-source').textContent, /등록 제작규격 상한/);
    assert.equal(f.get('fire-engine-model').options.length, 3);
  });
}
