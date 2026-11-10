import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { buildCaptureMetadata } from "../cctv/capture-client.js";
import { prepareApiCapture } from "../cctv/capture-mode.js";
import { getCaptureRegistrationError, REGISTERED_GCTV_ONLY, UNREGISTERED_VIRTUAL_CAMERA } from "../cctv/camera-registration.js";
import { createVirtualCameraSession } from "./virtual-camera-session.js";
import { createTrialState } from "../vehicles/playground/state.js";
import { syntheticTrialRoad } from "../fixtures/trial-road.js";
import { createCctvFaultSimulation } from "../cctv/fault-simulation.js";
import { describeWeather } from "../weather/weather.js";
import { describeTimeOfDay } from "../lighting/time-of-day.js";
import { STREETLIGHT_PARAMETERS } from "../lighting/streetlights.js";

// 실제 main의 비동기 촬영 제어를 실행한다. GPU·로컬 파일 기록은 별도 검사한다.
const source = readFileSync(new URL("../vehicles/playground/main.js", import.meta.url), "utf8");
const start = source.indexOf("  const captureButton=$('capture-cctv')");
const end = source.indexOf("  let previewCard=null;", start);
assert.ok(start >= 0 && end > start);

async function fixture({ readyError = null, renderError = null, saveError = null, deferredFrame = false,
  folderError = null, deferredFolder = false, deferredAvailability = false, weather = null, virtualEditor = null,
  timeControls = null, lighting = null, analysisPanel = null, phaseError = null,
  captureMode = 'local-files', modeError = null, initializeAvailability = true,
  buildToolbar = null } = {}) {
  const button = { disabled: true }, folder = { disabled: true }, status = { textContent: "", dataset: {} };
  const saved = [], opened = [], failures = [], frameFaults=[],frameWeather=[];
  const lightingCameras = [], frameCameras = [], metadataRequests = [];
  const phaseUpdates = [], captureOrder = [], availabilityCalls = [];
  let selection = { siteId: "site-14", directionId: "direction-a", settingsStatus: "TRIAL_NOT_FIELD_VERIFIED",
    config: { position: [1, 2], height_m: 5 }, pose: { position: [1, 5, -2] }, camera: { name: "first" } };
  let placements = [{ id: "obstacle-1", center_m: [3, 4], dimensions_m: { length: 2, width: 2, height: 2 } }];
  if(captureMode==='common-api')selection.siteId='gis-cctv-site-14';
  let resolveFrame, resolveFolder, resolveAvailability, renderCalls = 0;
  const context = {
    $: (id) => ({ "capture-cctv": button, "open-capture-folder": folder, "capture-status": status })[id], failed: false, disposed: false,
    mode: "idle", drag: null, rotatePointerId: null, weatherControls: null, timeControls,
    buildToolbar, scenarioBusy: false,
    virtualCameraEditor: virtualEditor, virtualCameraState: null, virtualCameraSession: null,
    analysisPanel, THREE: {}, SURFACE_APPEARANCE_REVISION: "weathered-road-v1",
    listen(target, type, handler) { assert.ok(target === button || target === folder); assert.equal(type, "click"); target.click = handler; },
    cameraOptions: new Map([["direction-a", { number: 14, directionNumber: 1 }],
      ["direction-b", { number: 15, directionNumber: 2 }]]),
    display: { getSelectedCapture: () => structuredClone(selection) },
    state: { snapshot: () => ({ placements: structuredClone(placements) }) },
    site: { kind: "REAL_GIS_REVIEW", version: 1, frame: { units: "m" }, sources: [], bounds: [-1, -1, 10, 10] },
    cameraData: { site_sha256: "a".repeat(64), cameras: [{ id: 'gis-cctv-site-14', source_feature_index: 14,
      source_properties: { cctv_site_id: `CCTV-${'a'.repeat(32)}` } }] }, view: { renderer: {}, scene: {}, getGisAppearance: () => "realistic", getWeather:()=>weather,
      setWeatherPhase(phase,options) { if(phaseError)throw phaseError;phaseUpdates.push({phase,renderFrame:options.renderFrame});captureOrder.push('phase'); },
      getLightingSnapshot(camera) { lightingCameras.push(camera); return lighting; } },
    buildCaptureMetadata(request) { captureOrder.push('metadata');metadataRequests.push(request); return buildCaptureMetadata(request); },
    createCctvFaultSimulation,
    readCaptureMode: async () => { if(modeError)throw modeError;return captureMode; },
    prepareApiCapture,
    getCaptureRegistrationError,
    readCaptureAvailability: async (_, options) => {
      availabilityCalls.push(options);
      assert.equal(options.requireRoadMask, true);
      assert.equal(options.requireDirectionNames, true);
      if(deferredAvailability)return new Promise(resolve=>{resolveAvailability=()=>resolve({directory:'/tmp/captures'});});
      if (readyError) throw readyError; return { directory: "/tmp/captures" };
    },
    captureCctvFrame: (options) => {
      captureOrder.push('frame');
      frameFaults.push(options.faultSimulation);
      frameWeather.push(options.weather);
      frameCameras.push(options.camera);
      assert.equal(options.includeRoadMask, true);
      renderCalls++;
      if (renderError) return Promise.reject(renderError);
      const frame = { blob: new Blob(["png"], { type: "image/png" }),
        roadMaskBlob: new Blob(["mask"], { type: "image/png" }), width: 1920, height: 1080 };
      return deferredFrame ? new Promise((resolve) => { resolveFrame = () => resolve(frame); }) : Promise.resolve(frame);
    },
    saveCaptureFrame: async (request) => {
      saved.push(request);
      if (saveError) throw saveError;
      return { filename: "GCTV_14.png", directory: "/tmp/captures", road_mask: { filename: "GCTV_14_road_mask.png" } };
    },
    openCaptureFolder: async (request) => {
      opened.push(request);
      if (folderError) throw folderError;
      const result = { opened: true, gctv_number: request.gctvNumber, directory: `/captures/GCTV${request.gctvNumber}` };
      return deferredFolder ? new Promise(resolve => { resolveFolder = () => resolve(result); }) : result;
    },
    fail(error) { failures.push(error); },
  };
  runInNewContext(source.slice(start, end) + "\nthis.captureUi=captureUi;this.capture=captureSelectedFrame;this.openFolder=openSelectedFolder;this.faults=faultSimulation;this.syncCapture=syncCaptureButton;this.showInput=showSelectedInputStatus;this.checkAvailability=checkCaptureAvailability;", context);
  // 실제 앱은 장면 초기화·자동 복원 뒤 준비 요청을 시작한다.
  if (initializeAvailability) void context.checkAvailability();
  await new Promise((resolve) => setImmediate(resolve));
  context.captureUi.selected = true;
  context.captureUi.number = 14;
  context.captureUi.siteId = captureMode==='common-api' ? 'gis-cctv-site-14' : 'site-14';
  context.captureUi.directionId = "direction-a";
  return { button, folder, status, saved, opened, failures, frameFaults, frameWeather, lightingCameras, frameCameras, metadataRequests,phaseUpdates,captureOrder,
    changeWeather:value=>{weather=value;}, context, renderCalls: () => renderCalls, availabilityCalls:()=>availabilityCalls.length,
    finishAvailability:()=>resolveAvailability(),
    finishFolder: () => resolveFolder(),
    finishFrame: () => resolveFrame(), change() {
      selection = { ...selection, directionId: "direction-b", config: { position: [9, 9], height_m: 9 } };
      placements = [];
    } };
}

function installVirtualCamera(f, { saved = false, registered = true, heading = 0 } = {}) {
  let apiBase = 'https://api.example.test/api/v1';
  const record = { id: 'virtual-cctv-capture-session-105', number: 105, display_number: 1,
    session_id: 'capture-session', position: [0, 20], heading_deg: heading };
  const directionId = `${record.id}-direction-1`;
  const selection = { siteId: record.id, directionId, settingsStatus: 'TRIAL_NOT_FIELD_VERIFIED',
    config: { position: record.position.slice(), height_m: 5, heading_deg: heading, tilt_deg: 20 },
    pose: { position: [0, 5, -20] }, camera: { name: 'installed virtual camera' },
    installation: { kind: 'USER_PLACED_VIRTUAL', position_status: 'USER_PLACED_VIRTUAL',
      session_id: record.session_id, number: 105, display_number: 1, display_name: '가상 CCTV 1' } };
  f.context.site.frame = { source_crs: 'EPSG:4326', metric_crs: 'EPSG:5186', units: 'm',
    ground_axes: ['east', 'north'], height_axis: 'up', origin: [200000, 600000], origin_lonlat: [127, 38] };
  f.context.site.roads = [{ id: 'DM-virtual-capture-test', points: [[0, 0], [0, 80]],
    source_properties: { seg_uid: 'DM-virtual-capture-test', verdict: 'unknown' },
    width_display: { status: 'GIS_DERIVED_MIN_WIDTH', width_m: 4,
      polygons: [[[[-2, 0], [2, 0], [2, 80], [-2, 80]]]] } }];
  f.context.virtualCameraState = { list: () => [structuredClone(record)] };
  f.context.display.getSelectedCapture = () => structuredClone(selection);
  f.context.cameraOptions.set(directionId, { number: 105, directionNumber: 1 });
  Object.assign(f.context.captureUi, { siteId: record.id, directionId, number: 105 });
  const current = () => ({ placements: f.context.state.snapshot().placements,
    virtual_cameras: [structuredClone(record)], environment: { weather: { weather: { mode: 'clear', phase_s: 0 } } }, faults: [] });
  // 실제 저장 장면 대조·좌표 변환·도로 대응을 사용한다. API 성공 여부만 우회하는 스텁은 두지 않는다.
  f.context.virtualCameraSession = createVirtualCameraSession({ site: f.context.site,
    getState: current, getApiBase: () => apiBase });
  // 실제 화면처럼 저장 장면과 별도로 서버에서 확인한 카메라 목록을 전달한다.
  const save = (id = 'scenario-abcd') => f.context.virtualCameraSession.setScenario(id, current(), {
    scenario_id: id, api_base: 'https://api.example.test/api/v1', camera_ids: registered ? [record.id] : [],
  });
  if (saved) save();
  return { record, selection, save, setApiBase(value) { apiBase = value; } };
}

test('서버 주소가 잘못돼도 로컬 사진·도로 마스크·촬영 정보는 저장하고 서버 전송 근거는 남기지 않는다', async () => {
  for (const apiBase of ['https://api.example.test/api/v2', 'https://[invalid', 'https://other.example.test/api/v1']) {
    const received = [], f = await fixture({ analysisPanel: { setCapture(value) { received.push(value); } } });
    const installed = installVirtualCamera(f, { saved: true });
    await f.context.capture();
    assert.equal(f.saved.length, 1);
    assert.equal(getCaptureRegistrationError(f.saved[0].metadata.camera), null);
    installed.setApiBase(apiBase);
    await f.context.capture();
    assert.equal(f.renderCalls(), 2); assert.equal(f.saved.length, 2);
    const saved = f.saved[1];
    assert.equal(await saved.blob.text(), 'png');
    assert.equal(await saved.roadMaskBlob.text(), 'mask');
    assert.equal(saved.metadata.camera.site_id, installed.record.id);
    assert.equal(saved.metadata.camera.direction_id, installed.selection.directionId);
    assert.equal(saved.metadata.camera.cctv_site_id, null);
    assert.equal(saved.metadata.camera.server_registration, undefined);
    assert.ok(getCaptureRegistrationError(saved.metadata.camera));
    assert.equal(f.status.dataset.state, 'ready'); assert.match(f.status.textContent, /저장 완료/);
    assert.throws(() => prepareApiCapture(received[1]), /서버.*저장/);
    installed.setApiBase('https://api.example.test/api/v1');
    await f.context.capture();
    assert.equal(f.saved.length, 3);
    assert.equal(getCaptureRegistrationError(f.saved[2].metadata.camera), null);
    assert.throws(() => prepareApiCapture(received[1]), /서버.*저장/, '주소 복원도 과거 사진의 등록 근거를 바꾸지 않는다');
  }
});

test('공통 API 촬영은 잘못된 서버 주소에서 렌더링과 전달을 막고 주소 복원 뒤 다시 허용한다', async () => {
  for (const apiBase of ['https://api.example.test/api/v2', 'https://[invalid', 'https://other.example.test/api/v1']) {
    const received = [], f = await fixture({ captureMode: 'common-api',
      analysisPanel: { setCapture(value) { received.push(value); } } });
    const installed = installVirtualCamera(f, { saved: true });
    await f.context.capture();
    assert.equal(f.renderCalls(), 1); assert.equal(received.length, 1);
    installed.setApiBase(apiBase);
    await f.context.capture();
    assert.equal(f.renderCalls(), 1); assert.equal(received.length, 1); assert.equal(f.saved.length, 0);
    assert.equal(f.status.dataset.state, 'error'); assert.equal(f.context.captureUi.busy, false);
    installed.setApiBase('https://api.example.test/api/v1');
    await f.context.capture();
    assert.equal(f.renderCalls(), 2); assert.equal(received.length, 2);
    assert.equal(f.saved.length, 0); assert.equal(f.status.dataset.state, 'ready');
  }
});

test('unsaved, unregistered or road-unresolved virtual public captures stop before rendering and API handoff', async () => {
  for (const options of [{ saved: false }, { saved: true, registered: false }, { saved: true, heading: 90 }]) {
    const received = [], f = await fixture({ captureMode: 'common-api', analysisPanel: { setCapture(value) { received.push(value); } } });
    installVirtualCamera(f, options);
    await f.context.capture();
    assert.equal(f.renderCalls(), 0); assert.equal(received.length, 0); assert.equal(f.saved.length, 0);
    assert.equal(f.status.dataset.state, 'error'); assert.equal(f.context.captureUi.busy, false);
    if (!options.saved) assert.ok(f.status.textContent.includes(REGISTERED_GCTV_ONLY));
    else if (options.registered === false) assert.ok(f.status.textContent.includes(UNREGISTERED_VIRTUAL_CAMERA));
    else assert.match(f.status.textContent, /촬영 방향.*도로/);
  }
});

test('saved virtual public capture carries the real scene registration snapshot through PNG encoding', async () => {
  const received = [], f = await fixture({ captureMode: 'common-api', deferredFrame: true,
    analysisPanel: { setCapture(value) { received.push(value); }, open() {} } });
  const installed = installVirtualCamera(f, { saved: true });
  const pending = f.context.capture();
  assert.equal(f.renderCalls(), 1); assert.equal(received.length, 0);
  installed.record.position[1] = 30; installed.selection.config.heading_deg = 180;
  f.finishFrame(); await pending;
  assert.equal(received.length, 1); assert.equal(f.saved.length, 0); assert.equal(f.availabilityCalls(), 0);
  assert.match(received[0].filename, /^VCCTV1_[0-9]+_[a-f0-9-]+\.png$/);
  const camera = received[0].metadata.camera;
  assert.equal(camera.cctv_site_id, installed.record.id); assert.equal(camera.source_feature_index, null);
  assert.equal(camera.server_registration.scenario_id, 'scenario-abcd');
  assert.equal(camera.server_registration.road_segment_id, 'DM-virtual-capture-test');
  assert.equal(camera.server_registration.heading_deg, 0); assert.equal(camera.config.heading_deg, 0);
  assert.ok(Math.abs(camera.server_registration.longitude - 127) < 1e-8);
  assert.deepEqual(camera.config.position, [0, 20]);
  assert.match(f.status.textContent, /촬영 준비 완료.*서버 등록 전/);
  await f.context.capture();
  assert.equal(f.renderCalls(), 1, 'editing after saved snapshot must not create a second uploadable image');
  assert.ok(f.status.textContent.includes(REGISTERED_GCTV_ONLY));
});

test("촬영 준비는 장면 복원 뒤 명시적으로 시작하고 준비 전에는 저장하지 않는다", async () => {
  const f = await fixture({ initializeAvailability: false });
  assert.equal(f.availabilityCalls(), 0);
  assert.equal(f.button.disabled, true);
  await f.context.capture();
  assert.equal(f.saved.length, 0);
  await f.context.checkAvailability();
  assert.equal(f.availabilityCalls(), 1);
  assert.equal(f.button.disabled, false);
  await f.context.capture();
  assert.equal(f.saved.length, 1);
});

test('시나리오 보관함을 연 동안 수동 촬영을 차단하고 닫은 뒤 같은 장면을 촬영한다', async () => {
  const locks = [], f = await fixture({ buildToolbar: { setLocked: value => locks.push(value) } });
  const selection = f.context.display.getSelectedCapture(), placements = f.context.state.snapshot();
  f.context.scenarioBusy = true; f.context.syncCapture();
  assert.equal(f.button.disabled, true); assert.equal(f.folder.disabled, true);
  assert.equal(locks.at(-1), true);
  await f.context.capture();
  assert.equal(f.renderCalls(), 0); assert.equal(f.saved.length, 0);
  assert.equal(f.context.captureUi.busy, false);
  assert.equal(locks.at(-1), true, '차단된 촬영 호출은 보관함의 장면 잠금을 해제하지 않는다');
  assert.deepEqual(f.context.display.getSelectedCapture(), selection);
  assert.deepEqual(f.context.state.snapshot(), placements);
  f.context.scenarioBusy = false; f.context.syncCapture();
  assert.equal(f.button.disabled, false); assert.equal(f.folder.disabled, false);
  await f.context.capture();
  assert.equal(f.renderCalls(), 1); assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].metadata.camera.direction_id, selection.directionId);
  assert.deepEqual(f.saved[0].metadata.placement_snapshot, placements);
  assert.equal(locks.at(-1), false); assert.deepEqual(f.failures, []);
});

test('공통 API 촬영도 보관함의 장면 잠금을 유지하고 닫은 뒤 로컬 저장 없이 같은 장면을 전달한다', async () => {
  const locks = [], received = []; let panelOpened = 0;
  const f = await fixture({ captureMode: 'common-api', deferredFrame: true,
    buildToolbar: { setLocked: value => locks.push(value) },
    analysisPanel: { setCapture: value => received.push(value), open: () => panelOpened++ } });
  const selection = f.context.display.getSelectedCapture(), placements = f.context.state.snapshot();
  f.context.scenarioBusy = true; f.context.syncCapture();
  assert.equal(f.button.disabled, true);
  assert.equal(f.folder.hidden, true); assert.equal(f.folder.disabled, true);
  await f.context.capture(); await f.context.openFolder();
  assert.equal(f.renderCalls(), 0); assert.equal(received.length, 0); assert.equal(panelOpened, 0);
  assert.equal(f.context.captureUi.busy, false);
  assert.equal(locks.at(-1), true, '차단된 촬영은 보관함 잠금을 해제하거나 분석창을 열지 않는다');
  assert.deepEqual(f.context.display.getSelectedCapture(), selection);
  assert.deepEqual(f.context.state.snapshot(), placements);

  f.context.scenarioBusy = false; f.context.syncCapture();
  assert.equal(f.button.disabled, false);
  assert.equal(f.button.textContent, '사진 촬영 → 등록·분석');
  assert.equal(f.folder.hidden, true); assert.equal(f.folder.disabled, true);
  const pending = f.context.capture();
  assert.equal(f.renderCalls(), 1); assert.equal(f.button.disabled, true);
  assert.equal(locks.at(-1), true, '보관함을 닫은 뒤 촬영 자체의 잠금도 유지한다');
  f.finishFrame(); await pending;
  assert.equal(received.length, 1); assert.equal(panelOpened, 1);
  assert.equal(received[0].metadata.camera.site_id, selection.siteId);
  assert.equal(received[0].metadata.camera.direction_id, selection.directionId);
  assert.deepEqual(received[0].metadata.placement_snapshot, placements);
  assert.match(f.status.textContent, /촬영 준비 완료.*서버 등록 전/);
  assert.doesNotMatch(f.status.textContent, /저장 완료/);
  assert.equal(f.button.disabled, false); assert.equal(locks.at(-1), false);
  assert.equal(f.folder.hidden, true); assert.equal(f.folder.disabled, true);
  await f.context.openFolder();
  assert.equal(f.availabilityCalls(), 0); assert.equal(f.saved.length, 0); assert.equal(f.opened.length, 0);
  assert.deepEqual(f.failures, []);
});

for(const saveError of [null,new Error('합성 저장 실패')]) {
  test(`촬영 중 장면 분류 도구를 잠그고 저장 ${saveError?'실패':'성공'} 후 해제한다`,async()=>{
    const locks=[],f=await fixture({deferredFrame:true,saveError,buildToolbar:{setLocked:value=>locks.push(value)}});
    const pending=f.context.capture();
    assert.equal(locks.at(-1),true);
    f.finishFrame();await pending;
    assert.equal(locks.at(-1),false);
    assert.equal(f.saved.length,1);
    assert.equal(f.status.dataset.state,saveError?'error':'ready');
    assert.match(f.status.textContent,saveError?/촬영 저장 실패/:/저장 완료/);
  });
}

test('폴더 열기 응답을 기다릴 때도 장면 분류 도구를 잠그고 완료 후 해제한다',async()=>{
  const locks=[],f=await fixture({deferredFolder:true,buildToolbar:{setLocked:value=>locks.push(value)}});
  const pending=f.context.openFolder();
  assert.equal(locks.at(-1),true);
  f.finishFolder();await pending;
  assert.equal(locks.at(-1),false);
  assert.equal(f.opened.length,1);
});

test("capture uses the original camera and placement snapshot while PNG encoding is pending and ignores duplicate clicks", async () => {
  const f = await fixture({ deferredFrame: true });
  const first = f.context.capture();
  assert.equal(f.button.disabled, true);
  assert.equal(f.renderCalls(), 1);
  f.change();
  await f.context.capture();
  assert.equal(f.renderCalls(), 1);
  f.finishFrame();
  await first;
  assert.equal(f.saved.length, 1);
  assert.equal(f.saved[0].gctvNumber, 14);
  assert.equal(f.saved[0].metadata.camera.direction_id, "direction-a");
  assert.equal(f.saved[0].metadata.camera.direction_number, 1);
  assert.equal(f.saved[0].metadata.camera.display_label, "GCTV 14-1");
  assert.deepEqual(f.saved[0].metadata.camera.config.position, [1, 2]);
  assert.equal(f.saved[0].metadata.placement_snapshot.placements[0].id, "obstacle-1");
  assert.equal(await f.saved[0].roadMaskBlob.text(), "mask");
  assert.equal(f.saved[0].metadata.scene.appearance_revision, "weathered-road-v1");
  assert.equal(Object.hasOwn(f.metadataRequests[0], "lighting"), false, "legacy null lighting is omitted at the metadata boundary");
  assert.equal(Object.hasOwn(f.saved[0].metadata, "lighting"), false);
  assert.match(f.status.textContent, /저장 완료.*GCTV_14.png/);
  assert.match(f.status.textContent, /GCTV_14_road_mask.png.*촬영 조건 JSON/);
  assert.equal(f.button.disabled, false);
});

test("analysis receives only successfully saved original PNG and frozen capture conditions", async () => {
  const received=[];
  const analysisPanel={setCapture(value){received.push(value);}};
  const f=await fixture({deferredFrame:true,analysisPanel});
  const pending=f.context.capture();
  f.change();
  assert.equal(received.length,0);
  f.finishFrame();await pending;
  assert.equal(received.length,1);
  assert.equal(received[0].blob,f.saved[0].blob);
  assert.equal(received[0].metadata,f.saved[0].metadata);
  assert.equal(received[0].filename,'GCTV_14.png');
  assert.equal(received[0].metadata.camera.direction_id,'direction-a');
  assert.equal(received[0].metadata.placement_snapshot.placements.length,1);
  const failed=await fixture({saveError:new Error('disk full'),analysisPanel});
  await failed.context.capture();
  assert.equal(received.length,1,'failed save must not replace the analysis input');
});

test('public capture prepares the original PNG for authenticated API registration without local file APIs', async () => {
  const received=[];let opened=0;
  const f=await fixture({captureMode:'common-api',deferredFrame:true,
    readyError:new Error('local availability must not run'),saveError:new Error('local save must not run'),
    folderError:new Error('folder opening must not run'),
    analysisPanel:{setCapture(value){received.push(value);},open(){opened++;}}});
  f.context.syncCapture();
  assert.equal(f.button.disabled,false);
  assert.equal(f.button.textContent,'사진 촬영 → 등록·분석');
  assert.equal(f.folder.hidden,true);assert.equal(f.folder.disabled,true);
  const pending=f.context.capture();
  f.change();
  await f.context.capture();
  assert.equal(f.renderCalls(),1,'duplicate clicks do not capture a second frame');
  f.finishFrame();await pending;
  assert.equal(received.length,1);assert.equal(opened,1);
  assert.equal(received[0].metadata.camera.site_id,'gis-cctv-site-14');
  assert.equal(received[0].metadata.camera.direction_id,'direction-a');
  assert.equal(received[0].metadata.placement_snapshot.placements[0].id,'obstacle-1');
  assert.match(received[0].filename,/^GCTV14-1_[0-9]+_[a-f0-9-]+\.png$/);
  assert.match(f.status.textContent,/촬영 준비 완료.*서버 등록 전/);
  assert.doesNotMatch(f.status.textContent,/저장 완료/);
  await f.context.openFolder();
  assert.equal(f.availabilityCalls(),0);assert.equal(f.saved.length,0);assert.equal(f.opened.length,0);
});

test('invalid deployment settings disable capture without probing local APIs', async () => {
  const f=await fixture({modeError:new Error('invalid deployment configuration')});
  await f.context.capture();await f.context.openFolder();
  assert.equal(f.context.captureUi.ready,false);assert.equal(f.button.disabled,true);
  assert.match(f.status.textContent,/invalid deployment configuration/);
  assert.equal(f.renderCalls(),0);assert.equal(f.availabilityCalls(),0);
  assert.equal(f.saved.length,0);assert.equal(f.opened.length,0);
});

test('public capture requires the integrated analysis panel and never uses local storage as a fallback', async () => {
  const f=await fixture({captureMode:'common-api'});
  await f.context.capture();await f.context.openFolder();
  assert.equal(f.context.captureUi.ready,false);assert.equal(f.button.disabled,true);
  assert.equal(f.folder.hidden,true);assert.equal(f.folder.disabled,true);
  assert.match(f.status.textContent,/3D 통합 화면/);
  assert.equal(f.renderCalls(),0);assert.equal(f.availabilityCalls(),0);
  assert.equal(f.saved.length,0);assert.equal(f.opened.length,0);
});

test('public capture failures do not claim a server save or fall back to local file APIs', async () => {
  for(const options of [{renderError:new Error('GPU readback')},
    {analysisPanel:{setCapture(){throw new Error('panel failed');}}}]) {
    const f=await fixture({captureMode:'common-api',analysisPanel:{setCapture(){}},...options});
    await f.context.capture();
    assert.match(f.status.textContent,/촬영 준비 실패/);
    assert.doesNotMatch(f.status.textContent,/저장 완료/);
    assert.equal(f.saved.length,0);assert.equal(f.availabilityCalls(),0);assert.equal(f.opened.length,0);
    assert.equal(f.context.captureUi.busy,false);assert.equal(f.button.disabled,false);
  }
});

test("GCTV4 stable GIS identity is snapshotted before async encoding and survives a switch to another camera", async () => {
  const received=[],f=await fixture({deferredFrame:true,analysisPanel:{setCapture(value){received.push(value);}}});
  const data=JSON.parse(readFileSync(new URL('../cctv/generated/cameras.json',import.meta.url),'utf8'));
  const camera=data.cameras[3], original=structuredClone(f.context.display.getSelectedCapture());
  let selection={...original,siteId:camera.id};
  f.context.cameraData=data;
  f.context.display.getSelectedCapture=()=>structuredClone(selection);
  f.context.cameraOptions.set('direction-a',{number:4,directionNumber:3});
  f.context.captureUi.siteId=camera.id;
  const pending=f.context.capture();
  selection={...selection,siteId:data.cameras[0].id,directionId:'direction-b'};
  camera.source_properties.cctv_site_id=data.cameras[0].source_properties.cctv_site_id;
  f.finishFrame();await pending;
  assert.equal(f.saved.length,1);assert.equal(received.length,1);
  const metadata=received[0].metadata;
  assert.equal(metadata.camera.gctv_number,4);assert.equal(metadata.camera.direction_number,3);
  assert.equal(metadata.camera.site_id,'gis-cctv-site-56');
  assert.equal(metadata.camera.cctv_site_id,'CCTV-3e3901698cac531b95efc23c717fac6a');
  assert.equal(metadata.camera.source_feature_index,56);assert.equal(metadata.camera.registration_reason,null);
  assert.equal(f.saved[0].metadata,metadata);
});

test("analysis panel failure does not misreport a successful file save as capture failure", async () => {
  const f=await fixture({analysisPanel:{setCapture(){throw new Error('panel failed');}}});
  await f.context.capture();
  assert.equal(f.saved.length,1);
  assert.equal(f.status.dataset.state,'ready');
  assert.match(f.status.textContent,/저장 완료.*분석 화면 준비 실패/);
  assert.doesNotMatch(f.status.textContent,/촬영 저장 실패/);
  assert.equal(f.button.disabled,false);
});

test("switching direction at the same GCTV preserves the first capture identity and uses the next direction on the next capture", async () => {
  const f = await fixture({ deferredFrame: true });
  f.context.cameraOptions.set("direction-b", { number: 14, directionNumber: 2 });
  const first = f.context.capture();
  f.change();
  f.finishFrame();
  await first;
  const second = f.context.capture();
  f.finishFrame();
  await second;
  assert.deepEqual(f.saved.map(({ metadata }) => [metadata.camera.gctv_number,
    metadata.camera.direction_number, metadata.camera.direction_id, metadata.camera.display_label]), [
    [14, 1, "direction-a", "GCTV 14-1"],
    [14, 2, "direction-b", "GCTV 14-2"],
  ]);
});

test("renderer and server save failures remain local to capture and allow retry without disposing editing", async () => {
  for (const option of [{ renderError: new Error("GPU readback") }, { saveError: new Error("disk full") }]) {
    const f = await fixture(option);
    await f.context.capture();
    assert.match(f.status.textContent, /촬영 저장 실패/);
    assert.match(f.status.textContent, option.renderError ? /이미지·도로면 마스크 생성.*GPU readback/ : /파일 저장.*disk full/);
    assert.equal(f.status.dataset.state, "error");
    assert.equal(f.context.captureUi.busy, false);
    assert.equal(f.button.disabled, false);
    assert.deepEqual(f.failures, []);
    assert.equal(f.context.disposed, false);
  }
});

test("unavailable storage and unfinished edits do not render or upload a misleading capture", async () => {
  const unavailable = await fixture({ readyError: new Error("저장 폴더 없음") });
  await unavailable.context.capture();
  assert.equal(unavailable.renderCalls(), 0);
  assert.equal(unavailable.button.disabled, true);
  assert.match(unavailable.status.textContent, /저장 폴더 없음/);
  const editing = await fixture();
  for (const mode of ["obstacle", "resize"]) {
    editing.context.mode = mode;
    await editing.context.capture();
    assert.equal(editing.renderCalls(), 0);
    assert.equal(editing.saved.length, 0);
    assert.match(editing.status.textContent, /배치를 확정하거나 취소/);
  }
});

test("unfinished virtual CCTV edits block PNG and upload until the placement is committed or cancelled", async () => {
  const busyChanges = [];
  const virtualEditor = { isBusy: () => true, setBusy: (value) => busyChanges.push(value) };
  const f = await fixture({ virtualEditor });
  busyChanges.length = 0;
  await f.context.capture();
  assert.equal(f.renderCalls(), 0);
  assert.equal(f.saved.length, 0);
  assert.equal(f.context.captureUi.busy, false);
  assert.deepEqual(busyChanges, [], "rejecting capture must not cancel or unlock an active CCTV edit");
  assert.match(f.status.textContent, /배치를 확정하거나 취소/);
  assert.equal(f.status.dataset.state, "error");
});

test("capture locks the virtual CCTV editor during encoding and unlocks it after saving", async () => {
  const busyChanges = [];
  let locked = false;
  const virtualEditor = { isBusy: () => locked, setBusy(value) { locked = value; busyChanges.push(value); } };
  const f = await fixture({ deferredFrame: true, virtualEditor });
  busyChanges.length = 0;
  const pending = f.context.capture();
  assert.equal(locked, true);
  assert.deepEqual(busyChanges, [true]);
  assert.equal(f.renderCalls(), 1);
  await f.context.capture();
  assert.equal(f.renderCalls(), 1);
  assert.deepEqual(busyChanges, [true], "duplicate requests do not release the editor lock");
  f.finishFrame();
  await pending;
  assert.equal(f.saved.length, 1);
  assert.equal(locked, false);
  assert.deepEqual(busyChanges, [true, false]);
});

test("failed capture releases the virtual CCTV editor lock without disposing the editor", async () => {
  for (const failure of [{ renderError: new Error("GPU readback") }, { saveError: new Error("disk full") }]) {
    const busyChanges = [];
    let locked = false;
    const virtualEditor = { isBusy: () => locked, setBusy(value) { locked = value; busyChanges.push(value); } };
    const f = await fixture({ ...failure, virtualEditor });
    busyChanges.length = 0;
    await f.context.capture();
    assert.deepEqual(busyChanges, [true, false]);
    assert.equal(locked, false);
    assert.equal(f.context.virtualCameraEditor, virtualEditor);
    assert.equal(f.context.disposed, false);
    assert.match(f.status.textContent, /촬영 저장 실패/);
    assert.deepEqual(f.failures, []);
  }
});

test('folder opening snapshots the selected GCTV and blocks duplicate folder or capture requests while pending',async()=>{
  const f=await fixture({deferredFolder:true});
  const first=f.context.openFolder();
  assert.equal(f.button.disabled,true);assert.equal(f.folder.disabled,true);
  f.context.captureUi.number=15;
  await f.context.openFolder();await f.context.capture();
  assert.equal(f.opened.length,1);assert.equal(f.opened[0].gctvNumber,14);assert.equal(f.renderCalls(),0);
  f.finishFolder();await first;
  assert.match(f.status.textContent,/GCTV 14.*탐색기.*요청 완료.*GCTV14/);
  assert.equal(f.button.disabled,false);assert.equal(f.folder.disabled,false);
  assert.equal(f.saved.length,0,'opening does not create another capture');
});

test('folder failures remain retryable and unavailable storage does not send an open request',async()=>{
  const f=await fixture({folderError:new Error('해당 CCTV 화면을 먼저 저장해 주세요.')});
  await f.context.openFolder();
  assert.match(f.status.textContent,/폴더 열기 실패.*먼저 저장/);
  assert.equal(f.context.captureUi.folderBusy,false);assert.equal(f.folder.disabled,false);
  assert.deepEqual(f.failures,[]);
  await f.context.capture();assert.equal(f.saved.length,1);
  const unavailable=await fixture({readyError:new Error('저장 위치 없음')});
  await unavailable.context.openFolder();assert.equal(unavailable.opened.length,0);
  assert.equal(unavailable.folder.disabled,true);
});

test('확정된 상자 크기·자세를 촬영 JSON에 복사하고 이후 Undo와 독립적으로 보존한다',async()=>{
  const f=await fixture({deferredFrame:true}),bounds=[-20,-20,20,20];
  const state=createTrialState({site:{bounds,buildings:[],roads:syntheticTrialRoad(bounds)},
    profile:{model_id:'synthetic-car',dimensions_m:{length:4,body_width:2,mirror_width:2.1,height:1.6}}});
  f.context.state=state;
  const cube=state.addObstacle([2,3],2).record;
  assert.equal(state.rotate(cube.id,31).ok,true);
  assert.equal(state.resizeObstacle(cube.id,3.25).ok,true);
  const expected=state.snapshot().placements;
  assert.equal(state.resizeObstacle(cube.id,0).ok,false);
  const pending=f.context.capture();
  assert.equal(f.renderCalls(),1);
  assert.equal(state.undo().operation,'RESIZE');
  f.finishFrame();await pending;
  assert.deepEqual(f.saved[0].metadata.placement_snapshot.placements,expected);
  assert.deepEqual(f.saved[0].metadata.placement_snapshot.placements[0].dimensions_m,{length:3.25,width:3.25,height:3.25});
  assert.equal(state.get(cube.id).dimensions_m.length,2);
});

test('화면 고장은 촬영 버튼과 직접 촬영을 차단하고 사유를 남기며 복구 후 저장한다',async()=>{
  const f=await fixture();f.context.captureUi.siteId='site-14';
  f.context.faults.set('site-14','direction-a','camera_offline');f.context.syncCapture();
  assert.equal(f.button.disabled,true);assert.equal(f.folder.disabled,false);
  await f.context.capture();assert.equal(f.renderCalls(),0);assert.equal(f.saved.length,0);
  assert.match(f.status.textContent,/고장.*입력 영상이 없어/);assert.equal(f.status.dataset.state,'error');
  assert.equal(f.context.failed,false);assert.deepEqual(f.failures,[]);
  f.context.faults.clear('site-14','direction-a');f.context.syncCapture();assert.equal(f.button.disabled,false);
  await f.context.capture();assert.equal(f.saved.length,1);assert.equal(f.saved[0].metadata.fault_simulation.mode,'normal');
});

test('오염 촬영은 효과와 사유를 같은 방향 화면 스냅샷에 고정하며 다른 지점에 전파하지 않는다',async()=>{
  const f=await fixture({deferredFrame:true});f.context.captureUi.siteId='site-14';
  f.context.faults.set('site-14','direction-a','lens_obscured');f.context.syncCapture();
  assert.equal(f.button.disabled,false);assert.match(f.button.textContent,/오염/);
  const pending=f.context.capture();assert.equal(f.frameFaults[0].mode,'lens_obscured');
  assert.equal(f.context.faults.get('site-15','direction-b').mode,'normal');
  f.context.faults.clear('site-14','direction-a');f.finishFrame();await pending;
  const metadata=f.saved[0].metadata;assert.equal(metadata.fault_simulation.mode,'lens_obscured');
  assert.equal(metadata.image.overlays,'SIMULATED_LENS_OBSCURATION');
  assert.equal(metadata.validation.ai_analysis,'NOT_RUN');assert.equal(metadata.validation.passability,null);
  assert.equal(metadata.validation.analysis_input_usable,false);
  assert.equal(metadata.fault_simulation.direction_id,'direction-a');
  assert.equal(f.context.faults.get('site-14','direction-b').mode,'normal');
});

test('느린 저장 설정 응답은 고장 사유를 덮지 않고 같은 지점의 정상 화면 전환은 이전 오류를 지운다',async()=>{
  const f=await fixture({deferredAvailability:true});f.context.captureUi.siteId='site-14';
  f.context.faults.set('site-14','direction-a','camera_offline');f.context.showInput();assert.match(f.status.textContent,/고장/);
  f.finishAvailability();await new Promise(resolve=>setImmediate(resolve));
  assert.match(f.status.textContent,/고장/);assert.equal(f.status.dataset.state,'error');assert.equal(f.button.disabled,true);
  f.context.captureUi.directionId='direction-b';f.context.showInput();f.context.syncCapture();
  assert.match(f.status.textContent,/저장 위치/);assert.equal(f.status.dataset.state,'ready');assert.equal(f.button.disabled,false);
  assert.equal(f.context.faults.get('site-14','direction-a').mode,'camera_offline');
});

test('저장 대기 중 같은 지점의 고장 화면으로 전환해도 완료 후 현재 화면 사유를 유지한다',async()=>{
  const f=await fixture({deferredFrame:true});
  f.context.faults.set('site-14','direction-b','camera_offline');
  const pending=f.context.capture();
  f.change();f.context.captureUi.directionId='direction-b';f.context.showInput();f.context.syncCapture();
  f.finishFrame();await pending;
  assert.equal(f.saved[0].metadata.camera.direction_id,'direction-a');
  assert.equal(f.saved[0].metadata.fault_simulation.direction_id,'direction-a');
  assert.equal(f.saved[0].metadata.fault_simulation.mode,'normal');
  assert.match(f.status.textContent,/입력 영상이 없어/);assert.equal(f.status.dataset.state,'error');
  assert.equal(f.button.disabled,true);assert.equal(f.folder.disabled,false);
});

test('폴더 열기 대기 중 다른 방향으로 전환하면 완료 후 현재 화면 입력 상태를 표시한다',async()=>{
  const f=await fixture({deferredFolder:true});
  f.context.faults.set('site-14','direction-b','lens_obscured');
  const pending=f.context.openFolder();
  f.context.captureUi.directionId='direction-b';f.context.showInput();
  f.finishFolder();await pending;
  assert.equal(f.opened[0].gctvNumber,14);
  assert.match(f.status.textContent,/렌즈 이물질/);assert.equal(f.status.dataset.state,'error');
  assert.equal(f.button.disabled,false);assert.match(f.button.textContent,/오염/);
});


test('날씨 종류·강도·강수 순간은 촬영 JSON과 RGB에 동일하게 전달하고 비동기 저장 중 변경과 독립적이다',async()=>{
  const rain=describeWeather({mode:'rain',strength:.75,phase_s:4.25});
  const f=await fixture({deferredFrame:true,weather:rain});
  const pending=f.context.capture();
  assert.deepEqual(f.frameWeather[0],rain);
  assert.deepEqual(f.phaseUpdates,[{phase:4.25,renderFrame:false}]);
  assert.deepEqual(f.captureOrder,['phase','metadata','frame']);
  f.changeWeather(describeWeather({mode:'snow',strength:.4,phase_s:1}));
  f.finishFrame();await pending;
  assert.deepEqual(f.saved[0].metadata.weather,rain);
  assert.equal(f.saved[0].metadata.weather.mask_semantics,'GEOMETRIC_VISIBLE_ROAD_WEATHER_ATTENUATION_IGNORED');
});

test('촬영 위상 동기화가 실패하면 어긋난 RGB·JSON을 생성하거나 저장하지 않는다',async()=>{
  const rain=describeWeather({mode:'rain',strength:.5,phase_s:6.2});
  const f=await fixture({weather:rain,phaseError:new Error('잔물결 위상 적용 실패')});
  await f.context.capture();
  assert.equal(f.renderCalls(),0);assert.equal(f.saved.length,0);assert.equal(f.metadataRequests.length,0);
  assert.match(f.status.textContent,/잔물결 위상 적용 실패/);assert.equal(f.button.disabled,false);
});

test('촬영은 대기 상태로 고정한 최신 controls 위상을 낮은 빈도의 도로 렌더 위상에 맞춘다',async()=>{
  const stale=describeWeather({mode:'rain',strength:.5,phase_s:3.2});
  const snapshot=describeWeather({mode:'rain',strength:.5,phase_s:3.35});
  const f=await fixture({weather:stale});let busy=false;
  f.context.weatherControls={setBusy(value){busy=value;},getSnapshot(){assert.equal(busy,true);return snapshot;}};
  await f.context.capture();
  assert.deepEqual(f.phaseUpdates,[{phase:3.35,renderFrame:false}]);
  assert.equal(f.saved[0].metadata.weather.phase_s,3.35);assert.equal(f.frameWeather[0].phase_s,3.35);
  assert.equal(busy,false);
});

function nightLighting() {
  const time = structuredClone(describeTimeOfDay({ period: "night" }));
  time.weather = { mode: "clear", strength: 0 };
  time.weather_coupling = "TIME_BASELINE_THEN_WEATHER";
  time.atmosphere = { background_color: time.sky.background_color, fog_color: null, fog_density_per_m: 0,
    sun_intensity: time.sun.intensity, sky_intensity: time.sky.intensity, exposure: time.exposure };
  Object.assign(time.shadow, { enabled: false, focus_m: [10, 20], sun_position_world_m: [10, -20, -30],
    camera: { left: -70, right: 70, bottom: -70, top: 100, near: 0.5, far: 600 } });
  return { time_of_day: time, streetlights: {
    schema: "firelane.gis-streetlights.v1", revision: "gis-lightpoles-v1",
    source_kind: "GIS_POSITION_WITH_SIMULATED_LIGHTS", position_status: "GIS_SOURCE_NO_SNAP", is_measured: false,
    period: "night", enabled: true,
    source: { path: "web/data/lightpoles.geojson", sha256: "a".repeat(64), count: 2 },
    frame: { metric_crs: "EPSG:5186", origin: [193319, 283487], units: "m", ground_axes: ["east", "north"] },
    rendered_count: 2, outside_count: 0, active_ids: ["lightpole-record:0"], parameters: { ...STREETLIGHT_PARAMETERS },
  } };
}

test("capture locks time controls and snapshots lighting for the same CCTV camera used by RGB before encoding", async () => {
  const lighting = nightLighting(), expected = structuredClone(lighting), busyChanges = [];
  let locked = false;
  const timeControls = { setBusy(value) { locked = value; busyChanges.push(value); } };
  const f = await fixture({ lighting, timeControls, deferredFrame: true });
  busyChanges.length = 0;
  const pending = f.context.capture();
  assert.equal(locked, true);
  assert.deepEqual(busyChanges, [true]);
  assert.equal(f.lightingCameras.length, 1);
  assert.equal(f.lightingCameras[0], f.frameCameras[0]);
  assert.equal(f.lightingCameras[0].name, "first");
  assert.equal(Object.hasOwn(f.metadataRequests[0], "lighting"), true);
  lighting.time_of_day.shadow.focus_m[0] = 99;
  lighting.streetlights.active_ids[0] = "lightpole-record:1";
  f.change();
  await f.context.capture();
  assert.equal(f.renderCalls(), 1);
  assert.deepEqual(busyChanges, [true], "duplicate clicks must keep the time controls locked");
  f.finishFrame();
  await pending;
  assert.deepEqual(f.saved[0].metadata.lighting, expected);
  assert.equal(f.saved[0].metadata.camera.direction_id, "direction-a");
  assert.equal(f.saved[0].metadata.validation.ai_analysis, "NOT_RUN");
  assert.equal(f.saved[0].metadata.validation.passability, null);
  assert.equal(locked, false);
  assert.deepEqual(busyChanges, [true, false]);
});

test("lighting validation, rendering and save failures unlock time controls and remain retryable capture errors", async () => {
  for (const failure of [{ lighting: {} }, { renderError: new Error("GPU readback") }, { saveError: new Error("disk full") }]) {
    const busyChanges = [];
    const f = await fixture({ ...failure, timeControls: { setBusy: (value) => busyChanges.push(value) } });
    busyChanges.length = 0;
    await f.context.capture();
    assert.deepEqual(busyChanges, [true, false]);
    assert.equal(f.context.captureUi.busy, false);
    assert.equal(f.button.disabled, false);
    assert.equal(f.context.disposed, false);
    assert.deepEqual(f.failures, []);
    assert.match(f.status.textContent, /촬영 저장 실패/);
    if (failure.lighting) {
      assert.equal(f.renderCalls(), 0);
      assert.equal(f.saved.length, 0);
      assert.match(f.status.textContent, /촬영 조건 확인/);
    }
  }
});

test('common API capture waits for scenario restoration without probing local file endpoints', async () => {
  const received=[];
  const f=await fixture({initializeAvailability:false,captureMode:'common-api',
    analysisPanel:{setCapture(value){received.push(value);}}});
  assert.equal(f.context.captureUi.captureMode,null);
  assert.equal(f.context.captureUi.ready,false);
  await f.context.capture();
  assert.equal(f.renderCalls(),0);assert.equal(f.availabilityCalls(),0);
  await f.context.checkAvailability();
  assert.equal(f.context.captureUi.captureMode,'common-api');
  assert.equal(f.context.captureUi.ready,true);
  await f.context.capture();
  assert.equal(received.length,1);
  assert.equal(f.availabilityCalls(),0);assert.equal(f.saved.length,0);assert.equal(f.opened.length,0);
});

test('common API preparation preserves the analysis panel capture-road error from dev', async () => {
  const panelStatus={textContent:'missing-capture-road',dataset:{state:'error'}};
  const f=await fixture({captureMode:'common-api',analysisPanel:{setCapture(){
    panelStatus.textContent='missing-capture-road';panelStatus.dataset.state='error';
  }}});
  const lookup=f.context.$;
  f.context.$=(id)=>id==='analysis-status'?panelStatus:lookup(id);
  await f.context.capture();
  assert.equal(panelStatus.textContent,'missing-capture-road');
  assert.equal(panelStatus.dataset.state,'error');
  assert.equal(f.saved.length,0);assert.equal(f.availabilityCalls(),0);
});
