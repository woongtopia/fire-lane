import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualCameraSession, SAVE_VIRTUAL_SCENE } from './virtual-camera-session.js';
import { createVirtualCameraState } from '../cctv/virtual-camera-state.js';
import { syntheticTrialRoad } from '../fixtures/trial-road.js';

const camera = () => ({ id: 'virtual-cctv-session-105', number: 105, display_number: 1,
  session_id: 'session', position: [0, 20], heading_deg: 0 });
const site = { frame: { source_crs: 'EPSG:4326', metric_crs: 'EPSG:5186', units: 'm',
  ground_axes: ['east', 'north'], height_axis: 'up', origin: [200000, 600000], origin_lonlat: [127, 38] },
roads: [{ id: 'road-north', points: [[0, 0], [0, 80]], source_properties: { seg_uid: 'road-north' },
  width_display: { status: 'GIS_DERIVED_MIN_WIDTH', width_m: 4,
    polygons: [[[[-2, 0], [2, 0], [2, 80], [-2, 80]]]] } }] };
const initial = () => ({ placements: [{ id: 'box-1', position: [0, 40], heading_deg: 0,
  length_m: 1, width_m: 1, height_m: 1 }], virtual_cameras: [camera()],
environment: { weather: { weather: { mode: 'rain', strength: 0.5, phase_s: 10, seed: 123 },
  preferredStrength: 0.5, animated: true }, period: 'day', appearance: 'realistic' },
faults: [], view: { target: [0, 0], distance: 50 }, selection: { direction_id: null, object_id: null },
panels: { sidebar_collapsed: false, top_collapsed: false, preview_collapsed: false, objects_open: false } });
function setup() {
  let state = initial(), apiBase = 'https://trial.example/api/v1';
  const session = createVirtualCameraSession({ site, getState: () => state, getApiBase: () => apiBase });
  return { session, get state() { return state; }, set state(next) { state = next; },
    set apiBase(next) { apiBase = next; },
    save() { session.setScenario('scenario-saved', structuredClone(state)); },
    capture() { return session.capture(state.virtual_cameras[0]); } };
}
const blocked = result => assert.deepEqual(result, { error: SAVE_VIRTUAL_SCENE });

test('only server-confirmed same scene provides scenario and virtual camera registration', () => {
  const app = setup();
  blocked(app.capture());
  app.save();
  const actual = app.capture();
  assert.equal(actual.scenario_id, 'scenario-saved');
  assert.equal(actual.camera_id, camera().id);
  assert.equal(actual.display_number, 1);
  assert.equal(actual.api_base, 'https://trial.example/api/v1');
  assert.equal(actual.road_segment_id, 'road-north');
  assert.equal(actual.road_reason, null);
  assert.ok(Number.isFinite(actual.longitude) && Number.isFinite(actual.latitude));
  assert.equal(Object.hasOwn(actual, 'error'), false);
});

test('JSONB에서 불러온 시나리오를 실제 CCTV 상태로 복원해도 같은 사진 연결을 유지한다', () => {
  const jsonbOrder = value => Array.isArray(value) ? value.map(jsonbOrder)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value)
      .sort((a, b) => a.length - b.length || a.localeCompare(b)).map(key => [key, jsonbOrder(value[key])])) : value;
  const app = setup(), saved = jsonbOrder(initial()), serialized = JSON.stringify(saved);
  const restored = createVirtualCameraState({ roads: syntheticTrialRoad([-10, -10, 10, 80]),
    firstNumber: 105, sessionId: 'new-page', bounds: [-20, -20, 20, 90] });
  const prepared = restored.prepareRestore(saved.virtual_cameras);
  assert.equal(prepared.ok, true); prepared.commit();
  // main.restoreSceneState/getSceneState처럼 배치 레코드와 환경 객체를 다시 만든다.
  app.state = { ...initial(), virtual_cameras: restored.list() };
  app.session.setScenario('scenario-abcd', saved);
  const result = app.capture();
  assert.equal(result.scenario_id, 'scenario-abcd');
  assert.equal(result.camera_id, saved.virtual_cameras[0].id);
  assert.equal(result.road_segment_id, 'road-north');
  assert.equal(JSON.stringify(saved), serialized, '원래 서버 문서는 보존한다');
  app.state.virtual_cameras[0].heading_deg = 180;
  blocked(app.capture(), '실제 위치·방향 변경까지 같은 저장 장면으로 취급하지 않는다');
});

test('camera view, selection, panel changes and running precipitation phase do not invalidate the snapshot', () => {
  const app = setup(); app.save();
  app.state.view = { target: [120, -80], distance: 200 };
  app.state.selection = { direction_id: `${camera().id}-direction-1`, object_id: 'box-1' };
  app.state.panels.sidebar_collapsed = true;
  app.state.panels.top_collapsed = true;
  app.state.environment.weather.weather.phase_s = 148;
  assert.equal(app.capture().scenario_id, 'scenario-saved');
});

test('moving, rotating, adding or deleting any camera invalidates saved photo association', () => {
  const edits = [
    state => { state.virtual_cameras[0].position[0] = 0.5; },
    state => { state.virtual_cameras[0].heading_deg = 180; },
    state => { state.virtual_cameras.push({ ...camera(), id: 'virtual-cctv-session-106', number: 106, display_number: 2 }); },
    state => { state.virtual_cameras = []; },
  ];
  for (const edit of edits) {
    const app = setup(); app.save(); const selected = structuredClone(app.state.virtual_cameras[0]);
    edit(app.state);
    blocked(app.session.capture(app.state.virtual_cameras[0] ?? selected));
  }
});

test('object size, position, direction and deletion invalidate the saved scene', () => {
  const edits = [
    state => { state.placements[0].width_m = 2; },
    state => { state.placements[0].position[1] += 2; },
    state => { state.placements[0].heading_deg = 45; },
    state => { state.placements = []; },
  ];
  for (const edit of edits) { const app = setup(); app.save(); edit(app.state); blocked(app.capture()); }
});

test('weather, strength, seed, time, appearance and camera fault changes require a new saved scene', () => {
  const edits = [
    state => { state.environment.weather.weather.mode = 'snow'; },
    state => { state.environment.weather.weather.strength = 0.8; },
    state => { state.environment.weather.weather.seed = 999; },
    state => { state.environment.period = 'night'; },
    state => { state.environment.appearance = 'data'; },
    state => { state.faults.push({ site_id: camera().id, direction_id: `${camera().id}-direction-1`, mode: 'lens_dirty' }); },
  ];
  for (const edit of edits) { const app = setup(); app.save(); edit(app.state); blocked(app.capture()); }
});

test('reordered fault records keep the saved scene but changed fault modes require saving again', () => {
  const app = setup();
  app.state.faults = [
    { site_id: camera().id, direction_id: `${camera().id}-direction-1`, mode: 'lens_dirty' },
    { site_id: 'gis-cctv-site-3', direction_id: 'direction-3-1', mode: 'lens_obscured' },
  ];
  app.save();
  app.state.faults.reverse();
  const order = structuredClone(app.state.faults);
  assert.equal(app.capture().scenario_id, 'scenario-saved');
  assert.deepEqual(app.state.faults, order, '비교가 실제 고장 기록 순서를 바꾸지 않는다');
  app.state.faults[0].mode = 'lens_dirty';
  blocked(app.capture());
});

test('undo back to the saved semantic scene permits capture again', () => {
  const app = setup(); app.save(); const before = structuredClone(app.state);
  app.state.placements[0].width_m = 2; blocked(app.capture());
  app.state = before;
  app.state.view.distance = 100;
  app.state.environment.weather.weather.phase_s = 20;
  assert.equal(app.capture().scenario_id, 'scenario-saved');
});

test('photo registration cannot silently change API server after scenario save', () => {
  const app = setup(); app.save();
  app.apiBase = 'https://other.example/api/v1'; blocked(app.capture());
  app.apiBase = 'https://trial.example/api/v1/';
  assert.equal(app.capture().scenario_id, 'scenario-saved', 'normalization of same API is allowed');
});

test('file restore or reset clears server identity even when the state happens to match', () => {
  for (const [id, document] of [[null, undefined], [null, initial()], ['scenario-file', null]]) {
    const app = setup(); app.save();
    app.session.setScenario(id, document); blocked(app.capture());
  }
});

test('only the current exact camera snapshot is accepted, never a stale or foreign record', () => {
  const app = setup(); app.save();
  blocked(app.session.capture(null));
  blocked(app.session.capture({ ...camera(), id: 'virtual-cctv-other-105' }));
  blocked(app.session.capture({ ...camera(), heading_deg: 180 }));
  assert.equal(app.session.capture(structuredClone(camera())).scenario_id, 'scenario-saved');
});

test('server callback uses the saved snapshot rather than a subsequently edited current scene', () => {
  const app = setup(), stored = structuredClone(app.state);
  app.state.placements[0].width_m = 2;
  app.session.setScenario('scenario-old', stored);
  blocked(app.capture());
  stored.placements[0].width_m = 2;
  blocked(app.capture(), 'mutating caller snapshot must not alter stored comparison');
  app.session.setScenario('scenario-new', structuredClone(app.state));
  assert.equal(app.capture().scenario_id, 'scenario-new');
});

test('saved camera without a defensible road keeps its registration but reports analysis reason', () => {
  const app = setup(); app.state.virtual_cameras[0].heading_deg = 90; app.save();
  const actual = app.capture();
  assert.equal(actual.scenario_id, 'scenario-saved');
  assert.equal(actual.road_segment_id, null);
  assert.match(actual.road_reason, /촬영 방향/);
});
