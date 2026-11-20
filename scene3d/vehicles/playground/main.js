/* 사용자 승인 테스트 화면. 기존 편집 계약/정책·GIS 입력은 수정하지 않는다. */
import { getPhotoReference } from "../../gis/photo-reference.js";
import { SURFACE_APPEARANCE_REVISION } from "../../gis/surface-materials.js";
import { formatMillimeters } from "../display-units.js";
import { DEFAULT_FIRE_ENGINE_MODEL_ID, VEHICLE_CATALOG, isFireEngineProfile, vehicleSourceSummary } from "../catalog.js";
import { createRotatePointer, readAngleInput, rotateKey, ROTATE_STEP_DEG } from "../../app/press.js";
import { cubeFromGroundDrag } from "./obstacle-drag.js";
import { cubeResizeFromGroundDrag } from "./obstacle-resize-drag.js";
import { captureCctvFrame } from "../../cctv/capture-frame.js";
import { buildCaptureMetadata, openCaptureFolder, readCaptureAvailability, saveCaptureFrame } from "../../cctv/capture-client.js";
import { prepareApiCapture, readCaptureMode } from "../../cctv/capture-mode.js";
import { createCctvFaultSimulation, describeCctvFault } from "../../cctv/fault-simulation.js";
import { bindCctvFaultControls } from "../../integrated/cctv-fault-controls.js";
import { bindWeatherControls, validateWeatherSessionState } from "../../integrated/weather-controls.js";
import { bindTimeOfDayControls, validateTimePeriod } from "../../integrated/time-controls.js";
import { bindAnalysisPanel } from "../../integrated/analysis-panel.js";
import { bindScenarioSession, scenarioSceneContent } from "../../integrated/scenario-session.js";
import { sceneFingerprint } from "../../integrated/scene-fingerprint.js";
import { createScenarioClient } from "../../integrated/scenario-api.js";
import { createVirtualCameraSession } from "../../integrated/virtual-camera-session.js";
import { virtualCameraRegistration } from "../../cctv/virtual-camera-registration.js";
import { getCaptureRegistrationError } from "../../cctv/camera-registration.js";
import { bindBuildToolbar } from "../../integrated/build-toolbar.js";
import { createAutomaticCapture } from "../../integrated/automatic-capture.js";
import { createCaptureRequestWorker } from "../../integrated/capture-request-worker.js";
import { isSkippedCaptureItem } from "../../cctv/capture-outcome.js";
import { bindCaptureConnection } from "../../integrated/capture-connection.js";
import { createCaptureExecutor } from "../../integrated/capture-executor.js";
import { createLiveViewSender } from "../../integrated/live-view.js";
import { createLiveCameraCapture } from "../../integrated/live-capture.js";
const $ = (id) => document.getElementById(id);
const integrated = document.body.dataset.screen === 'integrated';
// 진입 HTML이 달라도 동일한 원본 자산을 읽는다.
const assetUrl = (path) => new URL(path, import.meta.url).href;
let view, layer, state, display;
let virtualCameraEditor = null, virtualCameraState = null;
let analysisPanel = null;
let scenarioSession = null, scenarioBusy = false;
let liveView = null, liveScenarioId = null;
let virtualCameraSession = null;
let buildToolbar = null;
let automaticCapture = null, sceneCaptureBusy = false;
let captureWorker = null, captureConnection = null, captureExecutor = null;
// GIS 요청 수신 어댑터가 사용할 3D 접점. HTTP 주소·폴링 규약은 여기서 만들지 않는다.
export function captureRequestedCameras(request, settings) {
  if (!automaticCapture || failed || disposed) throw new Error('3D 촬영 장면이 아직 준비되지 않았습니다.');
  return automaticCapture.start(request, settings);
}
export function automaticCaptureState() { return automaticCapture?.snapshot() ?? null; }
export function stopAutomaticCapture() { return automaticCapture?.stop(); }
export function retryAutomaticCapture(options) { return automaticCapture?.retry(options); }
let virtualEditState = { selectedId: null, mode: 'idle' };
const models = [];
let site, profile, selectedModelId, selectedId = null, mode = 'idle', drag = null, pending = null;
let disposed = false, failed = false;
let poseForPoint, rayPick;
let rotatePointer = null, rotatePointerId = null, fixedMeshes = [];
const labelNodes = new Map();
const cleanups = [];
const buttonIds = ['vehicle-model','fire-engine-model','add-fire-engine','add','quick-add','perspective','top','all',
  ...(integrated ? ['appearance-toggle','add-general-vehicle','add-obstacle'] : ['camera','road-focus'])];

function syncModel() {
  profile = models.find((model) => model.profile.model_id === selectedModelId).profile;
  const dims = profile.dimensions_m;
  const summary = vehicleSourceSummary(profile);
  $('asset-name').textContent = profile.short_name || profile.name;
  $('asset-dimensions').textContent = `${[dims.length,dims.body_width,dims.height].map(formatMillimeters).join(' × ')} mm · 길이 × 폭 × 높이`;
  $('asset-basis').textContent = summary.basis;
  $('asset-source').textContent = summary.source;
}

function chooseModel(modelId) {
  const model = models.find((item) => item.profile.model_id === modelId);
  if (!model) throw new Error('등록된 차량 모델을 선택해 주세요.');
  selectedModelId = modelId;
  $(isFireEngineProfile(model.profile) ? 'fire-engine-model' : 'vehicle-model').value = modelId;
  syncModel();
}

function say(text, kind = 'ready') {
  $('status').textContent = text;
  $('status').dataset.state = kind;
}

function listen(target, type, handler, options) {
  const guarded = (event) => { try {handler(event);} catch(error) {fail(error);} };
  target.addEventListener(type, guarded, options);
  cleanups.push(() => target.removeEventListener(type, guarded, options));
}

function disposeTree(root) {
  const geometries = new Set(), materials = new Set(), textures = new Set();
  root?.traverse((object) => {
    if (object.geometry) geometries.add(object.geometry);
    for (const material of [].concat(object.material ?? [])) {
      materials.add(material);
      Object.values(material).forEach((v) => { if (v?.isTexture) textures.add(v); });
    }
  });
  geometries.forEach((r) => r.dispose()); materials.forEach((r) => r.dispose()); textures.forEach((r) => r.dispose());
  root?.clear();
}

function cleanup() {
  if (disposed) return;
  disposed = true;
  for (const fn of cleanups.splice(0).reverse()) { try { fn(); } catch { /* 계속 정리 */ } }
  try { layer?.dispose(); } finally {
    try { display?.dispose(); } finally {
      try { view?.dispose(); } finally { models.splice(0).forEach((model) => disposeTree(model.template)); }
    }
  }
}

function fail(error) {
  failed = true;
  try { cleanup(); } catch { /* 최초 오류 유지 */ }
  buttonIds.forEach((id) => { if ($(id)) $(id).disabled = true; });
  if ($('capture-cctv')) $('capture-cctv').disabled = true;
  if ($('open-capture-folder')) $('open-capture-folder').disabled = true;
  if ($('undo')) $('undo').disabled = true;
  $('camera-picker')?.querySelectorAll('input, button').forEach((element)=>{element.disabled=true;});
  $('camera-directions')?.querySelectorAll('button').forEach((element)=>{element.disabled=true;});
  $('selection').hidden = true;
  $('preview-card').hidden = true;
  $('loading').hidden = false;
  $('loading').classList.add('failed');
  $('loading').querySelector('p').textContent = `테스트 화면을 열지 못했습니다. ${error.message}`;
  say('화면 준비 실패 · 로컬 서버와 모델/GIS 자료를 확인해 주세요.', 'error');
}

async function readBytes(url) {
  const response = await fetch(url, {cache:'no-store', signal:AbortSignal.timeout(25000)});
  if (!response.ok) throw new Error(`${url} (HTTP ${response.status})`);
  return response.arrayBuffer();
}

function deadline(promise, disposeLate = () => {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => { settled = true; reject(new Error('3D 자료 로딩에 25초 이상 걸렸습니다. 인터넷 연결과 로컬 생성 파일을 확인해 주세요.')); },25000);
    promise.then((v) => { if (settled) { disposeLate(v); return; } settled=true; clearTimeout(timer); resolve(v); },
      (e) => { if (settled) return; settled=true; clearTimeout(timer); reject(e); });
  });
}

function setMode(next) {
  mode = next; pending = null;
  layer?.clearCandidate();
  if (view) view.controls.enabled = next === 'idle' && rotatePointerId === null && !virtualCameraEditor?.isBusy();
  $('viewport').dataset.mode = next;
  $('viewport').dataset.resizeHandle = 'false';
  const fireEngine = isFireEngineProfile(profile);
  $('add').setAttribute('aria-pressed', String(next === 'add' && !fireEngine));
  for (const [id, isFireEngine] of [['add-fire-engine',true],['add-general-vehicle',false]]) {
    $(id)?.setAttribute('aria-pressed', String(next === 'add' && fireEngine === isFireEngine));
  }
  $('add-obstacle')?.setAttribute('aria-pressed', String(next === 'obstacle'));
  if ($('obstacle-size')) $('obstacle-size').textContent = next === 'obstacle' ? '도로 위에서 끌어 크기를 정하세요.' : '';
  $('move').setAttribute('aria-pressed', String(next === 'move'));
  $('cancel').hidden = next === 'idle';
  $('instruction').textContent = next === 'add'
    ? '도로 위를 클릭하세요. 객체 전체가 도로 안에 있어야 합니다. 초록색은 배치 가능, 빨간색은 도로 이탈·겹침 등으로 배치 불가입니다.'
    : next === 'obstacle' ? '도로 위 한 모서리에서 끌어 정육면체 크기를 정하세요. 전체가 도로 안에 있어야 하며 Esc로 취소합니다.'
    : next === 'move' ? '객체 전체가 들어갈 도로 위를 클릭하세요. Esc를 누르면 원위치로 돌아갑니다.'
      : next === 'rotate' ? '마우스를 끌어 방향을 조정하세요. 놓으면 확정하고 Esc로 취소합니다.'
        : next === 'resize' ? '모서리 점을 끌어 상자 크기를 조절하세요. 놓으면 적용하고 Esc로 취소합니다.'
        : integrated ? '초록 삼각형 우클릭 드래그: 회전 · WASD: 화면 이동'
          : '객체는 끌어 이동하고, 앞의 초록 삼각형은 오른쪽 버튼으로 끌어 회전하세요.';
  syncUndo();
  view?.render();
}

const editNames = {ADD:'추가',MOVE:'이동',ROTATE:'회전',RESIZE:'크기 변경',DELETE:'삭제'};

function syncResize(reset = false) {
  const form = $('obstacle-resize-form');
  if (!form) return;
  const record = selectedId ? state?.get(selectedId) : null;
  const cube = record?.source_kind === 'OBSTACLE_TRIAL' && record.shape === 'cube';
  const busy = failed || disposed || mode !== 'idle' || Boolean(drag) || rotatePointerId !== null;
  form.hidden = !cube;
  if ($('obstacle-resize-tools')) $('obstacle-resize-tools').hidden = !cube;
  for (const id of ['obstacle-side','apply-resize','cancel-resize']) $(id).disabled = !cube || busy;
  const input = $('obstacle-side');
  if (reset || input.dataset.placementId !== record?.id || document.activeElement !== input) {
    input.value = cube ? String(record.dimensions_m.length) : '';
    input.dataset.placementId = record?.id ?? '';
  }
  const dimensions = $('selection-dimensions');
  if (dimensions) {
    dimensions.hidden = !record;
    dimensions.textContent = record
      ? `${cube ? '상자' : '차량 고정 제원'} · 길이 ${record.dimensions_m.length.toFixed(2)} × 폭 ${record.dimensions_m.width.toFixed(2)} × 높이 ${record.dimensions_m.height.toFixed(2)} m`
      : '';
  }
  const preview = mode === 'resize' && drag?.kind === 'resize' && pending ? pending : null;
  if ($('resize-live-size')) {
    $('resize-live-size').textContent = cube ? `${preview ? '미리보기 · ' : ''}한 변 ${(preview?.side_m ?? record.dimensions_m.length).toFixed(2)}m` : '';
    $('resize-live-size').dataset.state = preview ? preview.check.ok ? 'valid' : 'invalid' : 'ready';
  }
  if (!failed && !disposed && cube && ((mode === 'idle' && !drag) || (mode === 'resize' && drag?.kind === 'resize'))) {
    layer.showResizeHandles?.(preview ? {...record,dimensions_m:preview.dimensions_m} : record);
  } else layer?.hideResizeHandles?.();
}

function syncRotation() {
  const record = selectedId ? state?.get(selectedId) : null;
  const busy = mode !== 'idle' || Boolean(drag) || rotatePointerId !== null;
  const disabled = failed || disposed || busy || !record;
  for (const id of ['rotate','rotate-left','rotation-heading','apply-rotation']) if($(id)) $(id).disabled = disabled;
  const resizing = mode === 'resize' || drag?.kind === 'resize';
  for (const id of ['focus','move','delete']) if($(id)) $(id).disabled = !record || rotatePointerId !== null || resizing;
  document.querySelectorAll('[data-nudge]').forEach((button)=>{button.disabled=!record || rotatePointerId!==null || resizing;});
  $('rotate-note').textContent = busy ? '현재 조작을 마치거나 취소한 뒤 다시 회전할 수 있습니다.'
    : record ? '초록 삼각형 우클릭 후 객체 둘레로 끌기: 1° · Shift: 15° · Q/E: 90° · 북 0°' : '회전할 객체를 선택하세요.';
  if (document.activeElement !== $('rotation-heading')) $('rotation-heading').value = record ? String(record.heading_deg) : '';
  if (!failed && !disposed && record && !drag && (mode === 'idle' || mode === 'rotate')) {
    layer.showRotateHandle(mode === 'rotate' && pending ? {...record,heading_deg:pending.heading} : record);
  } else layer?.hideRotateHandle();
}

function syncUndo() {
  syncRotation();
  syncResize();
  const button = $('undo');
  if (!button) return;
  const info = state?.undoInfo();
  const busy = mode !== 'idle' || Boolean(drag) || rotatePointerId !== null;
  button.disabled = failed || disposed || busy || !info?.count;
  $('undo-note').textContent = busy ? '진행 중인 배치를 마치거나 취소한 뒤 되돌릴 수 있습니다.'
    : info?.next ? `마지막 ${editNames[info.next.kind]} 되돌리기 · 남은 ${info.count}건`
      : '되돌릴 작업이 없습니다.';
  syncBuildToolbar();
}

function syncBuildToolbar() {
  buildToolbar?.updateEditing({ objectId: selectedId, mode: mode === 'idle' && drag ? 'move' : mode,
    virtualId: virtualEditState.selectedId, virtualMode: virtualEditState.mode });
}

function deselectObjects() {
  cancel();
  virtualCameraEditor?.deselect();
  select(null);
}

function select(id) {
  if (!state || (id && !state.get(id))) return;
  if (id) virtualCameraEditor?.deselect();
  selectedId = id;
  layer.select(id);
  sync();
}

function sync() {
  const records = state.snapshot().placements;
  if (selectedId && !state.get(selectedId)) selectedId = null;
  $('count').textContent = `${records.length}개`;
  if ($('summary-vehicles')) $('summary-vehicles').textContent = `${records.length}개`;
  $('empty').hidden = records.length > 0;
  $('vehicles').replaceChildren(...records.map((record) => {
    const li = document.createElement('li'), button = document.createElement('button');
    button.className = 'vehicle-option'; button.type = 'button';
    button.setAttribute('aria-pressed', String(record.id === selectedId));
    button.dataset.vehicleId = record.id;
    const name = document.createElement('strong'), value = document.createElement('small');
    name.textContent = record.label;
    const role = record.object_role === 'fire_engine' ? '통행 대상 · 소방차'
      : record.source_kind === 'OBSTACLE_TRIAL' ? `장애물 · 한 변 ${record.dimensions_m.length.toFixed(2)}m`
        : '장애물 · 일반 차량';
    value.textContent = `${role} · ${record.center_m[0].toFixed(1)}, ${record.center_m[1].toFixed(1)} m`;
    button.append(name,value);
    button.addEventListener('click', () => { cancel(); select(record.id); view.focus(record.center_m,24); });
    li.append(button); return li;
  }));
  const record = selectedId ? state.get(selectedId) : null;
  // 통합 화면의 Undo는 선택 패널 밖에 두어 삭제 후에도 접근한다.
  $('selection').hidden = integrated ? !record : !record && !($('undo') && state.undoInfo().count);
  $('position').hidden = !record;
  for (const id of ['focus','move','delete']) if($(id)) $(id).disabled = !record;
  document.querySelectorAll('[data-nudge]').forEach((button)=>{button.disabled=!record;});
  if (record) {
    $('selection-name').textContent = record.label;
    $('position').textContent = `동 ${record.center_m[0].toFixed(2)}m · 북 ${record.center_m[1].toFixed(2)}m · 방향 ${record.heading_deg.toFixed(1)}°`;
    $('position').dataset.east = record.center_m[0]; $('position').dataset.north = record.center_m[1];
    $('position').dataset.heading = record.heading_deg;
  } else {
    $('selection-name').textContent = '객체 편집';
    $('position').textContent = '';
    delete $('position').dataset.east; delete $('position').dataset.north;
    delete $('position').dataset.heading;
  }
  syncUndo();
  const ids = new Set(records.map((r) => r.id));
  for (const [id,el] of labelNodes) if (!ids.has(id)) { el.remove(); labelNodes.delete(id); }
  for (const record of records) {
    if (!labelNodes.has(record.id)) {
      const el=document.createElement(integrated ? 'button' : 'span');
      el.className='vehicle-label';
      if (integrated) {
        el.type='button';el.title='시험 객체 선택 · 가까이 보기';
        el.addEventListener('click',()=>{
          if (failed || disposed) return;
          const current=state.get(record.id);
          if (current) {cancel();select(record.id);view.focus(current.center_m,24);}
        });
      }
      $('labels').append(el);labelNodes.set(record.id,el);
    }
    const el=labelNodes.get(record.id); el.textContent=record.label; el.classList.toggle('selected',record.id===selectedId);
  }
  view.render();
}

function cancel() {
  virtualCameraEditor?.cancel();
  const previous = drag;
  drag = null;
  const rotationId = rotatePointerId;
  rotatePointerId = null;
  rotatePointer?.cancel();
  if (rotationId !== null && view.domElement.hasPointerCapture(rotationId)) view.domElement.releasePointerCapture(rotationId);
  if (previous && view.domElement.hasPointerCapture(previous.pointerId)) view.domElement.releasePointerCapture(previous.pointerId);
  $('viewport').dataset.dragging = 'false';
  $('viewport').dataset.rotating = 'false';
  $('viewport').dataset.resizing = 'false';
  setMode('idle');
  syncResize(true);
}

function commitAdd(point, heading) {
  const result = state.add(point,heading,(record) => layer.add(record),selectedModelId);
  if (!result.ok) { say(result.reason,'error'); return false; }
  setMode('idle'); select(result.record.id);
  say(`${result.record.label} 추가 완료 · 시험 객체 ${state.snapshot().placements.length}개`);
  return true;
}

function commitObstacle(candidate) {
  const result = state.addObstacle(candidate.center_m,candidate.side_m,(record) => layer.add(record));
  setMode('idle');
  if (!result.ok) { say(result.reason,'error'); return false; }
  select(result.record.id);
  say(`${result.record.label} 추가 완료 · 한 변 ${candidate.side_m.toFixed(2)}m`);
  return true;
}

function commitMove(id, point) {
  const result = state.move(id,point,(record) => layer.move(record));
  if (!result.ok) { say(`${result.reason} 기존 위치를 유지합니다.`,'error'); return false; }
  setMode('idle'); select(id); say(`${result.record.label} 이동 완료`);
  return true;
}

function rotateSelected(heading) {
  if (failed || disposed || mode !== 'idle' || drag || rotatePointerId !== null || !selectedId) return;
  const previous = state.get(selectedId);
  if (!previous) return;
  const before = state.snapshot().placements;
  const result = state.rotate(selectedId,heading,(record) => {
    if (!layer.matches(before)) throw new Error('화면과 차량 기록이 다릅니다.');
    layer.move(record);
    const target = before.map((item) => item.id === record.id ? record : item);
    if (!layer.matches(target)) throw new Error('차량 회전을 화면에서 확인하지 못했습니다.');
  });
  if (!result.ok) {
    // 화면 적용 도중 실패해도 확정 기록과 같은 방향으로 복원한다.
    if (!layer.matches(before)) {
      try { layer.move(previous); } catch { /* 아래에서 복원 여부 확인 */ }
      if (!layer.matches(before)) {
        fail(new Error('회전 중 화면과 차량 기록이 달라졌습니다. 새로고침해 주세요.'));
        return;
      }
    }
    sync(); say(`${result.reason} 기존 방향을 유지합니다.`,'error'); return result;
  }
  sync();
  if(failed || disposed)return result;
  say(result.changed === false ? '현재와 같은 방향입니다.'
    : `${result.record.label} 회전 완료 · 방향 ${result.record.heading_deg.toFixed(1)}°`);
  return result;
}

function rotateBy(delta) {
  const record = selectedId ? state?.get(selectedId) : null;
  if (record) rotateSelected(record.heading_deg + delta);
}

function applyRotationInput() {
  const { to: heading } = readAngleInput($('rotation-heading').value);
  if (!Number.isFinite(heading) || heading < 0 || heading >= 360) {
    say('방향은 0 이상 360 미만의 숫자로 입력하세요. 기존 방향을 유지합니다.','error');
    return;
  }
  rotateSelected(heading);
}

function applyResizeInput() {
  const text = $('obstacle-side').value.trim();
  return resizeSelected(text === '' ? NaN : Number(text));
}

function resizeSelected(side) {
  if (failed || disposed || mode !== 'idle' || drag || rotatePointerId !== null || !selectedId) return;
  const previous = state.get(selectedId);
  if (!previous) return;
  const before = state.snapshot().placements;
  const result = state.resizeObstacle(selectedId,side,(record) => {
    if (!layer.matches(before)) throw new Error('화면과 배치 기록이 다릅니다.');
    layer.resize(record);
    if (!layer.matches(before.map((item) => item.id === record.id ? record : item))) {
      throw new Error('상자 크기 변경을 화면에서 확인하지 못했습니다.');
    }
  });
  if (!result.ok && !layer.matches(before)) {
    try { layer.resize(previous); } catch { /* 아래에서 복원 여부 확인 */ }
    if (!layer.matches(before)) {
      fail(new Error('크기 변경 중 화면과 배치 기록이 달라졌습니다. 새로고침해 주세요.'));
      return result;
    }
  }
  syncResize(true); sync();
  if (failed || disposed) return result;
  say(!result.ok ? `${result.reason} 기존 크기·위치·방향을 유지합니다.`
    : result.changed === false ? '현재와 같은 크기입니다.'
      : `${result.record.label} 크기 변경 완료 · 한 변 ${side}m`,result.ok ? 'trial' : 'error');
  return result;
}

function cancelResizeInput() {
  syncResize(true);
  say('크기 변경을 취소했습니다. 기존 크기·위치·방향과 되돌리기 이력을 유지합니다.');
}

function deleteSelected() {
  if (!selectedId || failed) return;
  const id=selectedId;
  cancel();
  const result=state.remove(id,(record) => { if (!layer.remove(record.id)) throw new Error('화면에 차량이 없습니다.'); });
  if (!result.ok) { say(result.reason,'error'); return; }
  select(null); say(`${result.record.label} 삭제 완료 · 기본 시설은 그대로 유지됩니다.`);
}

function undoLastEdit() {
  if (failed || disposed || mode !== 'idle' || drag || rotatePointerId !== null) return;
  const result = state.undo(({kind,record,index,before,target}) => {
    if (!layer.matches(before)) throw new Error('화면과 차량 기록이 다릅니다.');
    if (kind === 'ADD') {
      if (!layer.remove(record.id)) throw new Error('되돌릴 차량이 화면에 없습니다.');
    } else if (kind === 'MOVE' || kind === 'ROTATE') layer.move(record);
    else if (kind === 'RESIZE') layer.resize(record);
    else if (kind === 'DELETE') layer.restore(record,index);
    else throw new Error('지원하지 않는 되돌리기 작업입니다.');
    if (!layer.matches(target)) throw new Error('차량 화면 복원을 확인하지 못했습니다.');
  });
  if (!result.ok) {
    // 화면이 일부만 바뀌었다면 이력을 소비하지 않고 편집을 중단한다.
    if (!layer.matches(state.snapshot().placements)) {
      fail(new Error('되돌리기 중 화면과 차량 기록이 달라졌습니다. 새로고침해 주세요.'));
      return;
    }
    syncUndo(); say(result.reason,'error'); return;
  }
  layer.clearCandidate(); select(null);
  say(`${result.record.label} ${editNames[result.operation]} 되돌리기 완료 · 이전 상태로 복원했습니다.`);
}

function updateCandidate(clientX,clientY,forcedPoint=null) {
  const hit=forcedPoint ? {ok:true,point:forcedPoint} : view.groundPick(clientX,clientY);
  if (!hit.ok) { pending=null; layer.clearCandidate(); say(hit.reason,'error'); view.render(); return null; }
  const record=selectedId ? state.get(selectedId) : null;
  const heading=(mode==='move' || drag) && record ? record.heading_deg : poseForPoint(hit.point).heading;
  const exclude=mode==='move' || drag ? selectedId : null;
  const modelId=exclude ? record.model_id : selectedModelId;
  const check=state.check(hit.point,heading,exclude,modelId);
  pending={point:hit.point.slice(),heading,check};
  if (exclude && record.source_kind === 'OBSTACLE_TRIAL') {
    layer.setObstacleCandidate(pending.point,record.dimensions_m.length,check.ok,heading);
  } else layer.setCandidate(pending.point,heading,check.ok,modelId);
  say(check.ok ? '클릭하거나 드래그를 놓아 시험 배치를 확정하세요. Esc로 취소할 수 있습니다.' : check.reason,check.ok?'trial':'error');
  view.render(); return pending;
}

function updateObstacleCandidate(clientX,clientY) {
  const hit = view.groundPick(clientX,clientY);
  const cube = hit.ok ? cubeFromGroundDrag(drag.ground,hit.point) : hit;
  if (!cube.ok) {
    pending=null; layer.clearCandidate();
    if ($('obstacle-size')) $('obstacle-size').textContent = cube.reason;
    say(cube.reason,'error'); view.render(); return null;
  }
  const check = state.checkObstacle(cube.center_m,cube.side_m);
  pending={...cube,check};
  layer.setObstacleCandidate(cube.center_m,cube.side_m,check.ok);
  if ($('obstacle-size')) $('obstacle-size').textContent = `가로·세로·높이 ${cube.side_m.toFixed(2)}m`;
  say(check.ok ? `한 변 ${cube.side_m.toFixed(2)}m · 놓으면 장애물 확정 · Esc로 취소` : check.reason,check.ok?'trial':'error');
  view.render(); return pending;
}

function updateResizeCandidate(clientX,clientY) {
  const hit = view.groundPlanePick(clientX,clientY);
  const cube = hit.ok ? cubeResizeFromGroundDrag(drag.record,drag.corner,drag.ground,hit.point) : hit;
  if (!cube.ok) {
    pending=null;layer.clearCandidate();syncResize();
    say(`${cube.reason} 기존 크기를 유지합니다.`,'error');view.render();return null;
  }
  const check=state.checkObstacleResize(drag.record.id,cube.side_m);
  pending={...cube,check};
  const record={...drag.record,dimensions_m:cube.dimensions_m};
  if(layer.setResizeCandidate)layer.setResizeCandidate(record,check.ok);
  else layer.setObstacleCandidate(cube.center_m,cube.side_m,check.ok,cube.heading_deg);
  syncResize();
  say(check.ok ? `한 변 ${cube.side_m.toFixed(2)}m · 놓으면 크기 적용 · Esc로 취소` : check.reason,check.ok?'trial':'error');
  view.render();return pending;
}

function previewRotation() {
  const record = selectedId ? state.get(selectedId) : null;
  const heading = rotatePointer.heading();
  if (!record || heading === null) {
    pending = null; layer.clearCandidate(); syncRotation();
    say('회전 방향을 정할 수 없습니다. 기존 방향을 유지합니다.','error'); view.render(); return;
  }
  const check = state.check(record.center_m,heading,record.id);
  pending = {point:record.center_m.slice(),heading,check};
  if (record.source_kind === 'OBSTACLE_TRIAL') layer.setObstacleCandidate(record.center_m,record.dimensions_m.length,check.ok,heading);
  else layer.setCandidate(record.center_m,heading,check.ok,record.model_id);
  syncRotation();
  say(check.ok ? `방향 ${heading}° · 놓으면 회전 확정 · Esc로 취소` : check.reason,check.ok?'trial':'error');
  view.render();
}

function bindPointer() {
  const canvas=view.domElement;
  const capture={capture:true};
  let arrowRotation=false, rotationButton=2;
  const rotationEvent=(e)=>arrowRotation ? {button:0,isPrimary:e.isPrimary,pointerId:e.pointerId,
    clientX:e.clientX,clientY:e.clientY,shiftKey:e.shiftKey} : e;
  // 각도 계산·1°/Shift 15° 맞춤·포인터 세션은 기본 편집기의 구현을 재사용한다.
  rotatePointer=createRotatePointer({
    editor:{
      isSelecting:()=>mode==='idle' && !drag && !failed && !disposed,
      selectedId:()=>selectedId, selectSession:()=>selectedId,
      isRotating:()=>mode==='rotate', rotateSession:()=>mode==='rotate' ? selectedId : null,
      beginRotate(id) {
        const record=state.get(id);
        if(!record || selectedId!==id || mode!=='idle' || drag) return {ok:false};
        setMode('rotate');
        if(failed || disposed)return {ok:false};
        return {ok:true,center_m:record.center_m,heading_deg:record.heading_deg};
      },
      commitRotate(heading) {
        rotatePointerId=null;
        setMode('idle');
        if(failed || disposed)return {ok:false};
        if(heading===null) {say('방향을 정할 수 없어 기존 방향을 유지했습니다.','error');return {ok:false};}
        return rotateSelected(heading);
      },
      cancelRotate(){setMode('idle');return {ok:true,cancelled:true};},
    },
    pickHandle:()=>Boolean(arrowRotation),
    // 잡은 지점과 현재 커서의 지면 방위 차이를 사용해 뒤쪽까지 따라 회전한다.
    // 시작 뒤에는 차체에 가려진 지점도 읽되 유효한 지면 방향이 없으면 확정하지 않는다.
    pickPlane:(e)=>view.groundPlanePick(e.clientX,e.clientY),
  });
  const handleRotation=(action)=>{try {action();} catch(error) {fail(error);}};
  listen(canvas,'pointerdown',(e) => {
    if (failed || disposed || sceneCaptureBusy || scenarioBusy || !e.isPrimary || rotatePointerId!==null || drag) return;
    if(e.button!==0 && e.button!==2)return;
    arrowRotation=false;rotationButton=e.button;
    if(e.button===2) {
      if(mode!=='idle' || !selectedId || !layer.pickRotateArrow?.(view.rayAt(e.clientX,e.clientY),fixedMeshes)) {
        if(rayPick(e.clientX,e.clientY)){e.preventDefault();e.stopImmediatePropagation();}
        return;
      }
      arrowRotation=true;
    }
    if (mode==='obstacle') {
      e.preventDefault(); e.stopImmediatePropagation();
      const hit=view.groundPick(e.clientX,e.clientY);
      if (!hit.ok) {say(hit.reason,'error');return;}
      drag={kind:'obstacle',pointerId:e.pointerId,ground:hit.point.slice(),start:[e.clientX,e.clientY],moved:false};
      pending=null; view.controls.enabled=false;
      canvas.setPointerCapture(e.pointerId);
      syncUndo();
      return;
    }
    if (mode==='idle' && e.button===0 && selectedId) {
      const record=state.get(selectedId);
      const handle=record?.source_kind==='OBSTACLE_TRIAL'
        ? layer.pickResizeHandle?.(view.rayAt(e.clientX,e.clientY),fixedMeshes) : null;
      if(handle) {
        e.preventDefault();e.stopImmediatePropagation();
        const hit=view.groundPlanePick(e.clientX,e.clientY);
        if(!hit.ok){say(hit.reason,'error');return;}
        drag={kind:'resize',pointerId:e.pointerId,record,corner:handle.corner.slice(),
          ground:hit.point.slice(),start:[e.clientX,e.clientY],moved:false};
        $('viewport').dataset.resizing='true';
        setMode('resize');
        if(failed || disposed)return;
        canvas.setPointerCapture(e.pointerId);
        say('모서리 점을 끌어 크기를 조절하세요. 놓으면 적용하고 Esc로 취소합니다.','trial');
        return;
      }
    }
    if(e.button===0 && mode==='idle' && selectedId
        && layer.pickRotateArrow?.(view.rayAt(e.clientX,e.clientY),fixedMeshes)) {
      e.preventDefault();e.stopImmediatePropagation();return;
    }
    let handle=false;
    if(arrowRotation)handleRotation(()=>{handle=rotatePointer.down(rotationEvent(e));});
    if(failed || disposed)return;
    if(handle) {
      e.preventDefault(); e.stopImmediatePropagation();
      handleRotation(()=>{
        rotatePointerId=e.pointerId;
        view.controls.enabled=false;
        $('viewport').dataset.rotating='true';
        $('cancel').hidden=false;
        syncUndo();
        canvas.setPointerCapture(e.pointerId);
      });
      return;
    }
    if(e.button===2)return;
    if (mode!=='idle') {
      e.preventDefault(); e.stopImmediatePropagation();
      const candidate=updateCandidate(e.clientX,e.clientY);
      if (!candidate?.check.ok) return;
      if (mode==='add') commitAdd(candidate.point,candidate.heading);
      else if (selectedId) commitMove(selectedId,candidate.point);
      return;
    }
    const picked=rayPick(e.clientX,e.clientY);
    if (!picked) { select(null); return; }
    e.preventDefault(); e.stopImmediatePropagation();
    select(picked.id);
    const hit=view.groundPick(e.clientX,e.clientY);
    if (!hit.ok) return;
    drag={pointerId:e.pointerId,start:[e.clientX,e.clientY],origin:state.get(picked.id).center_m.slice(),ground:hit.point.slice(),moved:false};
    syncUndo();
    view.controls.enabled=false;
    canvas.setPointerCapture(e.pointerId);
  },capture);
  listen(canvas,'pointermove',(e) => {
    if (failed) return;
    if (drag?.kind==='resize' && (drag.pointerId!==e.pointerId || !e.isPrimary)) return;
    if(rotatePointerId!==null) {
      if(rotatePointerId!==e.pointerId)return;
      e.preventDefault(); e.stopImmediatePropagation();
      handleRotation(()=>{rotatePointer.move(rotationEvent(e));if(!failed && !disposed && mode==='rotate')previewRotation();});
      return;
    }
    if (drag && drag.pointerId===e.pointerId) {
      e.preventDefault(); e.stopImmediatePropagation();
      if (!drag.moved && Math.hypot(e.clientX-drag.start[0],e.clientY-drag.start[1])<4) return;
      drag.moved=true; $('viewport').dataset.dragging='true';
      if (drag.kind==='obstacle') {updateObstacleCandidate(e.clientX,e.clientY);return;}
      if (drag.kind==='resize') {updateResizeCandidate(e.clientX,e.clientY);return;}
      const hit=view.groundPick(e.clientX,e.clientY);
      if (!hit.ok) { pending=null; layer.clearCandidate(); say(hit.reason+' 기존 위치를 유지합니다.','error'); view.render(); return; }
      updateCandidate(e.clientX,e.clientY,hit.point.map((n,i)=>n+drag.origin[i]-drag.ground[i]));
    } else if (mode!=='idle' && mode!=='obstacle') updateCandidate(e.clientX,e.clientY);
    else if (mode==='idle' && !drag) {
      $('viewport').dataset.resizeHandle=String(Boolean(selectedId
        && layer.pickResizeHandle?.(view.rayAt(e.clientX,e.clientY),fixedMeshes)));
    }
  },capture);
  listen(canvas,'pointerup',(e) => {
    if(rotatePointerId!==null) {
      if(rotatePointerId!==e.pointerId || e.button!==rotationButton || !e.isPrimary)return;
      e.preventDefault(); e.stopImmediatePropagation();
      handleRotation(()=>{
        rotatePointer.up(rotationEvent(e));
        arrowRotation=false;
        rotatePointerId=null;
        if(canvas.hasPointerCapture(e.pointerId))canvas.releasePointerCapture(e.pointerId);
        if(failed || disposed)return;
        $('viewport').dataset.rotating='false';
        setMode('idle');
      });
      return;
    }
    if (failed || disposed || !drag || drag.pointerId!==e.pointerId || e.button!==0 || !e.isPrimary) return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (drag.kind==='obstacle' && drag.moved) updateObstacleCandidate(e.clientX,e.clientY);
    if (drag.kind==='resize' && drag.moved) updateResizeCandidate(e.clientX,e.clientY);
    if (failed || disposed) return;
    const previous=drag, candidate=pending;
    drag=null;
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    $('viewport').dataset.dragging='false';
    $('viewport').dataset.resizing='false';
    if (previous.kind==='resize') {
      setMode('idle');
      if(failed || disposed)return;
      if(previous.moved && candidate?.check.ok)resizeSelected(candidate.side_m);
      else if(previous.moved)say(candidate?.check.reason || '유효한 크기가 아니어서 기존 크기를 유지했습니다.','error');
    } else if (previous.kind==='obstacle') {
      if (previous.moved && candidate?.check.ok) commitObstacle(candidate);
      else {setMode('idle');say(candidate?.check.reason || '유효한 크기·위치를 정하지 않아 장애물을 추가하지 않았습니다.','error');}
    } else if (previous.moved && candidate?.check.ok) commitMove(selectedId,candidate.point);
    else {
      setMode('idle');
      if (previous.moved) say(candidate?.check.reason || '이동할 수 없는 위치라 기존 배치를 유지했습니다.','error');
    }
    view.controls.enabled=true;
    syncUndo();
  },capture);
  const abort=(e) => {
    if(failed || disposed)return;
    if(rotatePointerId!==null && (e.pointerId===undefined || rotatePointerId===e.pointerId)) {
      handleRotation(()=>{cancel();say('회전을 취소하고 기존 방향을 유지했습니다.');});
    } else if(drag && (e.pointerId===undefined || drag.pointerId===e.pointerId)) {
      const kind=drag.kind;
      cancel(); say(kind==='obstacle' ? '장애물 추가를 취소했습니다.'
        : kind==='resize' ? '크기 변경을 취소하고 기존 배치를 유지했습니다.' : '이동을 취소하고 기존 위치를 유지했습니다.');
    }
  };
  listen(canvas,'pointercancel',abort,capture);
  listen(canvas,'lostpointercapture',abort,capture);
  listen(canvas,'contextmenu',(e)=>e.preventDefault());
  listen(canvas,'pointerleave',() => {
    $('viewport').dataset.resizeHandle='false';
    if (mode!=='idle' && !drag && rotatePointerId===null) { pending=null; layer.clearCandidate(); view.render(); }
  });
  listen(window,'blur',() => { if (drag || mode!=='idle' || rotatePointerId!==null) { handleRotation(()=>{cancel(); say('포커스가 바뀌어 조작을 취소했습니다.');}); } });
}

function roadSegments() {
  const roads=site.roads.filter((r)=>r.selected);
  return (roads.length?roads:site.roads).flatMap((road)=>road.points.slice(1).flatMap((b,i)=>{
    const a=road.points[i],len=Math.hypot(b[0]-a[0],b[1]-a[1]);
    return len>0 ? [{a,b,len,road,heading:((Math.atan2(b[0]-a[0],b[1]-a[1])*180/Math.PI)+360)%360}] : [];
  }));
}

async function initialize() {
  const [modules,siteBytes,cameraBytes,profileBytes,integratedAssets]=await deadline(Promise.all([
    Promise.all([import('three'),import('three/addons/controls/OrbitControls.js'),import('three/addons/loaders/GLTFLoader.js'),
      import('./state.js'),import('./model-layer.js'),import('./view.js'),import('../../cctv/review-data.js'),
      import('../../cctv/road-directions.js'),import('../../cctv/display.js'),import('../../cctv/preview-layout.js'),
      integrated ? import('../../cctv/expansion-review.js') : Promise.resolve({})]),
    readBytes(assetUrl('../../gis/generated/site.json')),readBytes(assetUrl('../../cctv/generated/cameras.json')),
    Promise.all(VEHICLE_CATALOG.map((item)=>readBytes(assetUrl(`../generated/${item.profileFile}`)))),
    // 검색 자료·UI는 장면 생성과 독립적이다. 무거운 GIS 생성 뒤에 요청을 시작하지 않는다.
    integrated ? Promise.all([
      import('../../integrated/camera-picker.js'),import('../../gis/appearance-controls.js'),import('../../integrated/preview-card.js'),
      import('../../integrated/place-picker.js'),import('../../integrated/place-search.js'),readBytes(assetUrl('../../gis/generated/places.json')),
      import('../../integrated/virtual-camera-editor.js'),import('../../cctv/virtual-camera-state.js'),
      readBytes(assetUrl('../../data/lightpoles.generated.json')),
    ]) : Promise.resolve(null),
  ]));
  if (disposed) return;
  const [THREE,{OrbitControls},{GLTFLoader},{createTrialState},{createVehicleLayer,validateVehicleTemplate},{createTrialView},
    {inspectCctvReview,TRIAL_OPTICS},{deriveRoadDirections},{createCctvDisplay},{bindPreviewLayout},{loadExpandedCctvReview}]=modules;
  const decode=(bytes)=>JSON.parse(new TextDecoder().decode(bytes));
  const profiles=profileBytes.map(decode);
  let cameraData,cameras,roadSites;
  if (integrated) {
    // 통합 화면만 보유 GIS 전체 범위를 연결한다. 기존 지점 번호·표시 보정은 확장 로더가 보존한다.
    const expanded=await deadline(loadExpandedCctvReview({siteBytes,cameraBytes,
      gisExpansionUrl:assetUrl('../../gis/generated/expansion.json'),
      cameraExpansionUrl:assetUrl('../../cctv/generated/camera-expansion.json')}));
    if (disposed) return;
    ({site,data:cameraData,cameras,roadSites}=expanded);
  } else {
    // 독립 차량 시험은 기존 GCTV 1~4 구역을 사용한다.
    site=decode(siteBytes);
    cameraData=decode(cameraBytes);
    const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',siteBytes)),(n)=>n.toString(16).padStart(2,'0')).join('');
    if (disposed) return;
    cameras=inspectCctvReview(cameraData,site,hash);
    roadSites=deriveRoadDirections(cameras,site);
  }
  if (integrated) {
    const photo = getPhotoReference(site);
    $('photo-reference-note').hidden = !photo;
    $('photo-reference-note').textContent = photo ? `현실감 보기: ${photo.summary} 자료 색상 보기에서는 원본 GIS로 돌아갑니다.` : '';
  }
  state=createTrialState({site,profiles});
  for (const modelProfile of profiles) {
    const gltf=await deadline(new GLTFLoader().loadAsync(assetUrl(`../generated/${modelProfile.asset}`)),(late)=>disposeTree(late.scene));
    if (disposed) { disposeTree(gltf.scene); return; }
    models.push({template:gltf.scene,profile:modelProfile});
    validateVehicleTemplate(THREE,gltf.scene,modelProfile);
    const option=document.createElement('option');
    option.value=modelProfile.model_id;
    option.textContent=VEHICLE_CATALOG.find((item)=>item.modelId===modelProfile.model_id)?.label || modelProfile.short_name || modelProfile.name;
    $(isFireEngineProfile(modelProfile) ? 'fire-engine-model' : 'vehicle-model').append(option);
  }
  $('fire-engine-model').value=DEFAULT_FIRE_ENGINE_MODEL_ID;
  $('vehicle-model').value=profiles.find((item)=>!isFireEngineProfile(item)).model_id;
  const requestedModelId=new URLSearchParams(location.search).get('model');
  chooseModel(profiles.some((item)=>item.model_id===requestedModelId) ? requestedModelId : $('vehicle-model').value);
  // 통합 화면만 채팅1의 GIS 예시 재질·조명을 사용한다. 개별 차량 시험 화면은 유지한다.
  view=createTrialView({THREE,OrbitControls,container:$('viewport'),site,gisAppearance:integrated,onFailure:fail,
    roadsideWalls:integrated,
    timeOfDay:integrated,streetlightData:integrated ? decode(integratedAssets[8]) : null,
    navigation:integrated,canNavigate:()=>!sceneCaptureBusy && !scenarioBusy && mode==='idle' && !drag && rotatePointerId===null && !virtualCameraEditor?.isBusy() && !failed && !disposed});
  if (failed || disposed) { view.dispose(); return; }
  state.setRoads(view.getPlacementRoads());
  layer=createVehicleLayer({THREE,scene:view.scene,models});
  const previewClipElements=[$('preview-card'), ...(integrated ? [$('preview-body')] : [])];
  display=createCctvDisplay({THREE,scene:view.scene,renderer:view.renderer},{cameras,roadSites,previewElement:$('preview-screen'),previewClipElements});
  display.setFrustumVisible(false);
  const cameraLabels=[];
  let placePicker=null,weatherControls=null,timeControls=null,startScenarioSession=null;
  view.setAfterRender(({weatherPhaseOnly=false}={})=>{
    if (virtualCameraEditor) virtualCameraEditor.withoutOverlay(()=>display.render());
    else display.render();
    // 잔물결만 바뀔 때 카메라·객체·HTML 배치는 그대로다. 강수 2D는 tick에서 한 번 그린다.
    if (weatherPhaseOnly) return;
    const canvasRect=view.domElement.getBoundingClientRect();
    const previewRect=$('preview-card').hidden ? null : $('preview-card').getBoundingClientRect();
    const placeLabel=(el,point,height)=>{
      const p=view.project(point,height);
      // HTML 표식이 같은 canvas의 GCTV 미리보기 위에 겹치지 않게 한다.
      const x=canvasRect.left+p.x,y=canvasRect.top+p.y;
      const overlaps=previewRect && x+45>previewRect.left && x-45<previewRect.right && y>previewRect.top && y-25<previewRect.bottom;
      el.hidden=!p.visible || Boolean(overlaps);
      if (!el.hidden) { el.style.left=`${p.x}px`; el.style.top=`${p.y}px`; }
    };
    for (const record of state.snapshot().placements) {
      const el=labelNodes.get(record.id);
      if (!el) continue;
      placeLabel(el,record.center_m,record.dimensions_m.height+.4);
    }
    for (const {camera,el} of cameraLabels) placeLabel(el,camera.position,2);
    // 전체보기에서는 HTML 이름표끼리만 정리한다. 지점·3D 표식·검색 결과는 그대로 유지한다.
    // 매 렌더에서 다시 배치하므로 확대하면 숨긴 이름표도 돌아온다.
    const priority=(el)=>el.getAttribute('aria-pressed')==='true' ? 3
      : el.dataset?.faultMode && el.dataset.faultMode!=='normal' ? 2 : document.activeElement===el ? 1 : 0;
    // 위치 쓰기 뒤 크기를 한 번에 읽는다. 겹친 이름표를 숨기며 읽기를 섞으면
    // 이름표마다 브라우저가 배치를 다시 계산하게 된다.
    const ordered=cameraLabels.filter(({el})=>!el.hidden)
      .map(({el})=>({el,priority:priority(el),rect:el.getBoundingClientRect()}))
      .sort((a,b)=>b.priority-a.priority);
    const vehicleRects=placePicker ? [...labelNodes.values()].filter((el)=>!el.hidden).map((el)=>el.getBoundingClientRect()) : [];
    const blocked=placePicker ? [previewRect,document.querySelector('.toolbar')?.getBoundingClientRect(),
      $('status')?.getBoundingClientRect()].filter(Boolean) : [];
    const occupied=[];
    for (const {el,priority,rect} of ordered) {
      const overlaps=occupied.some((other)=>rect.left<other.right+4 && rect.right+4>other.left
        && rect.top<other.bottom+4 && rect.bottom+4>other.top);
      if (overlaps && !priority) el.hidden=true;
      else occupied.push(rect);
    }
    placePicker?.render({occupied:[...occupied,...vehicleRects],blocked});
    weatherControls?.redraw();
  });
  cleanups.push(bindPreviewLayout({scrollElement:window,resizeElements:[$('preview-card')],onRender:()=>view.render()}));
  if (integrated) cleanups.push(bindPreviewLayout({scrollElement:$('preview-body'),
    resizeElements:[$('preview-body'),$('preview-screen')],
    toggleElements:[$('settings-details'),$('source-details')],onRender:()=>view.render()}));
  fixedMeshes=[];
  view.scene.traverse((o)=>{if(o.isMesh && ['gis_building','gis_building_footprint'].includes(o.userData.role))fixedMeshes.push(o);});
  rayPick=(x,y)=>{
    const ray=view.rayAt(x,y); if (!ray) return null;
    const hit=layer.pick(ray); if (!hit) return null;
    // 사진 보완/자료 색상 전환으로 숨긴 건물은 차량 선택을 가리지 않는다.
    const blocked=ray.intersectObjects(fixedMeshes.filter(object=>object.visible),false)[0];
    return blocked && blocked.distance<=hit.distance ? null : hit;
  };
  const segments=roadSegments();
  if (!segments.length) throw new Error('시험 방향을 참고할 도로 중심선이 없습니다.');
  poseForPoint=(p)=>{
    let best=null;
    for (const s of segments) {
      const t=Math.max(0,Math.min(1,((p[0]-s.a[0])*(s.b[0]-s.a[0])+(p[1]-s.a[1])*(s.b[1]-s.a[1]))/(s.len*s.len)));
      const point=s.a.map((n,i)=>n+(s.b[i]-n)*t),distance=Math.hypot(point[0]-p[0],point[1]-p[1]);
      if (!best || distance<best.distance) best={...s,point,distance};
    }
    return best;
  };
  const candidatePoints=segments.flatMap((s)=>{
    const count=Math.max(1,Math.ceil(s.len/3));
    return Array.from({length:count},(_,i)=>({point:s.a.map((v,j)=>v+(s.b[j]-v)*(i+.5)/count),heading:s.heading}));
  });
  const bounds=site.bounds, middle=[(bounds[0]+bounds[2])/2,(bounds[1]+bounds[3])/2];
  const initial=candidatePoints.filter((p)=>state.check(p.point,p.heading,null,selectedModelId).ok).sort((a,b)=>Math.hypot(a.point[0]-middle[0],a.point[1]-middle[1])-Math.hypot(b.point[0]-middle[0],b.point[1]-middle[1]))[0];
  view.focus(initial?.point ?? poseForPoint(middle).point,38);
  if (failed || disposed) return;
  const roadFocus=$('road-focus');
  if (roadFocus) for (const road of site.roads.filter((r)=>r.selected)) {
    const option=document.createElement('option'); option.value=road.id; option.textContent=`${road.seg_id} · ${road.name||'대상 도로'}`; roadFocus.append(option);
  }
  const cameraOptions=new Map();
  cameras.forEach((camera,i)=>roadSites.get(camera.id).directions.forEach((direction,j)=>{
    const key=direction.id,title=`GCTV ${i+1}-${j+1} · ${direction.label}`;
    cameraOptions.set(key,{camera,direction,title,number:i+1,directionNumber:j+1});
    if (!integrated) {
      const option=document.createElement('option');option.value=key;option.textContent=title;$('camera').append(option);
    }
  }));
  const captureButton=$('capture-cctv'),captureStatus=$('capture-status');
  const folderButton=$('open-capture-folder');
  const faultSimulation=createCctvFaultSimulation();
  let faultControls=null,cameraPicker=null;
  const captureUi={ready:false,busy:false,folderBusy:false,selected:false,number:null,siteId:null,directionId:null,
    captureMode:null,availabilityMessage:'촬영 설정을 확인하고 있습니다.',availabilityState:'loading'};
  const showSelectedInputStatus=()=>{
    if(!captureStatus || captureUi.busy || captureUi.folderBusy)return;
    const fault=captureUi.siteId && captureUi.directionId ? faultSimulation.get(captureUi.siteId,captureUi.directionId) : null;
    captureStatus.textContent=fault?.warning ? fault.reason : captureUi.availabilityMessage;
    captureStatus.dataset.state=fault?.warning?'error':captureUi.availabilityState;
  };
  const syncCaptureButton=()=>{
    const disabled=failed || disposed || scenarioBusy || !captureUi.ready || captureUi.busy || captureUi.folderBusy || !captureUi.selected;
    const fault=captureUi.siteId && captureUi.directionId ? faultSimulation.get(captureUi.siteId,captureUi.directionId) : null;
    if(captureButton) {
      captureButton.disabled=disabled || fault?.image_available===false;
      captureButton.textContent=captureUi.captureMode==='common-api'
        ? (fault?.mode==='lens_obscured'?'오염 사진 촬영 → 등록·분석':'사진 촬영 → 등록·분석')
        : (fault?.mode==='lens_obscured'?'오염 CCTV 화면 저장':'CCTV 화면 저장');
    }
    if(folderButton) {
      folderButton.hidden=captureUi.captureMode==='common-api';
      folderButton.disabled=disabled || captureUi.captureMode!=='local-files';
    }
    faultControls?.setBusy(scenarioBusy || captureUi.busy || captureUi.folderBusy);
    weatherControls?.setBusy(scenarioBusy || captureUi.busy || captureUi.folderBusy);
    timeControls?.setBusy(scenarioBusy || captureUi.busy || captureUi.folderBusy);
    virtualCameraEditor?.setBusy(scenarioBusy || captureUi.busy || captureUi.folderBusy);
    buildToolbar?.setLocked(scenarioBusy || captureUi.busy || captureUi.folderBusy);
  };
  const captureSelectedFrame=async()=>{
    if(scenarioBusy)return;
    if(!captureUi.ready || captureUi.busy || captureUi.folderBusy || !captureUi.selected || failed || disposed)return;
    if(mode!=='idle' || drag || rotatePointerId!==null || virtualCameraEditor?.isBusy()) {
      captureStatus.textContent='진행 중인 배치를 확정하거나 취소한 뒤 촬영해 주세요.';
      captureStatus.dataset.state='error';return;
    }
    const startedSiteId=captureUi.siteId,startedDirectionId=captureUi.directionId;
    captureUi.busy=true;syncCaptureButton();
    captureStatus.textContent='선택한 가상 시점과 도로면 마스크를 촬영하고 있습니다.';captureStatus.dataset.state='loading';
    let captureStage='촬영 조건 확인';
    try {
      // PNG를 비동기 인코딩하는 동안 선택·배치가 바뀌어도 촬영 순간의 근거를 보존한다.
      const selection=display.getSelectedCapture();
      const option=cameraOptions.get(selection.directionId);
      if(!option)throw new Error('선택한 GCTV 방향을 찾지 못했습니다.');
      const fault=faultSimulation.get(selection.siteId,selection.directionId);
      if(!fault.image_available)throw new Error(fault.reason);
      const weather=weatherControls?.getSnapshot() ?? view.getWeather?.();
      // 5fps 잔물결과 20fps 강수의 마지막 위상을 촬영 스냅샷에 맞춘다.
      if(weather)view.setWeatherPhase?.(weather.phase_s,{renderFrame:false});
      const lighting=view.getLightingSnapshot(selection.camera);
      const metadata=buildCaptureMetadata({selection,gctvNumber:option.number,directionNumber:option.directionNumber,
        placementSnapshot:state.snapshot(),site,cameraData,appearanceMode:view.getGisAppearance(),
        appearanceRevision:SURFACE_APPEARANCE_REVISION,roadMask:true,faultSimulation:fault,weather,
        roadsideWalls:view.getRoadsideWalls?.() ?? null,
        virtualRegistration:selection.installation ? virtualCameraSession?.capture(
          virtualCameraState.list().find(record=>record.id===selection.siteId)) : null,
        ...(lighting ? {lighting} : {})});
      if (captureUi.captureMode==='common-api') {
        const registrationError=getCaptureRegistrationError(metadata.camera);
        if(registrationError)throw new Error(registrationError);
      }
      captureStage='이미지·도로면 마스크 생성';
      const frame=await captureCctvFrame({THREE,renderer:view.renderer,scene:view.scene,camera:selection.camera,
        includeRoadMask:true,faultSimulation:fault,weather});
      if(disposed)return;
      if(captureUi.captureMode==='common-api') {
        captureStage='등록·분석 화면 준비';
        if(!analysisPanel)throw new Error('공통 API 촬영은 3D 통합 화면에서 사용해 주세요.');
        const captured=prepareApiCapture({blob:frame.blob,metadata});
        analysisPanel.setCapture(captured);
        analysisPanel.open?.();
        captureStatus.textContent=`촬영 준비 완료 · ${captured.filename} · 서버 등록 전입니다. 등록·분석 화면에서 사진 등록·분석 요청을 눌러 주세요.`;
        captureStatus.dataset.state='ready';
        return;
      }
      captureStage='파일 저장';
      const saved=await saveCaptureFrame({blob:frame.blob,roadMaskBlob:frame.roadMaskBlob,gctvNumber:option.number,metadata});
      if(disposed)return;
      captureStatus.textContent=`저장 완료 · ${saved.filename} + ${saved.road_mask.filename} + 촬영 조건 JSON · ${saved.directory}`;
      captureStatus.dataset.state='ready';
      try { analysisPanel?.setCapture({blob:frame.blob,metadata,filename:saved.filename}); }
      catch { captureStatus.textContent+=' · 분석 화면 준비 실패: 저장 파일은 보존됐습니다.'; }
    } catch(error) {
      if(!disposed){captureStatus.textContent=`${captureUi.captureMode==='common-api'?'촬영 준비 실패':'촬영 저장 실패'} · ${captureStage} · ${error.message}`;captureStatus.dataset.state='error';}
    } finally {
      captureUi.busy=false;
      if(!disposed) {
        syncCaptureButton();
        if(captureUi.siteId!==startedSiteId || captureUi.directionId!==startedDirectionId)showSelectedInputStatus();
      }
    }
  };
  const openSelectedFolder=async()=>{
    if(captureUi.captureMode!=='local-files' || !captureUi.ready || captureUi.busy || captureUi.folderBusy || !captureUi.selected || failed || disposed)return;
    const number=captureUi.number;
    const startedSiteId=captureUi.siteId,startedDirectionId=captureUi.directionId;
    captureUi.folderBusy=true;syncCaptureButton();
    captureStatus.textContent=`GCTV ${number} 저장 폴더를 열고 있습니다.`;captureStatus.dataset.state='loading';
    try {
      const opened=await openCaptureFolder({gctvNumber:number});
      if(disposed)return;
      captureStatus.textContent=`GCTV ${number} 탐색기 열기 요청 완료 · ${opened.directory}`;
      captureStatus.dataset.state='ready';
    } catch(error) {
      if(!disposed){captureStatus.textContent=`폴더 열기 실패 · ${error.message}`;captureStatus.dataset.state='error';}
    } finally {
      captureUi.folderBusy=false;
      if(!disposed) {
        syncCaptureButton();
        if(captureUi.siteId!==startedSiteId || captureUi.directionId!==startedDirectionId)showSelectedInputStatus();
      }
    }
  };
  if(folderButton && captureStatus)listen(folderButton,'click',()=>{void openSelectedFolder();});
  if(captureButton && captureStatus) {
    listen(captureButton,'click',()=>{void captureSelectedFrame();});
  }
  // 장면 복원 중의 동기 렌더 시간이 촬영 준비 HTTP 제한 시간을 소모하지 않게 한다.
  const checkCaptureAvailability=async()=>{
    if(!captureButton || !captureStatus || disposed)return;
      try {
        const captureMode=await readCaptureMode();
        if(disposed)return;
        captureUi.captureMode=captureMode;
        if(captureMode==='common-api') {
          if(!analysisPanel)throw new Error('공통 API 촬영은 3D 통합 화면에서 사용해 주세요.');
          captureUi.ready=true;
          captureUi.availabilityMessage='사진 촬영 → 등록·분석 순서로 진행합니다. 촬영만으로 서버에 저장되지는 않습니다.';
          captureUi.availabilityState='ready';
          const analysisOpener=$('open-analysis'),analysisTitle=$('analysis-title'),apiNote=$('analysis-api-note');
          if(analysisOpener)analysisOpener.textContent='촬영 사진 등록·분석';
          if(analysisTitle)analysisTitle.textContent='촬영 사진 등록·분석';
          if(apiNote)apiNote.textContent='현재 화면의 /api/v1로 등록합니다. 사진 등록·분석 요청을 누르면 PNG와 촬영 조건을 서버에 저장합니다. 공개 시연에서는 다른 접속자와 같은 자료를 사용합니다. 연결이 끊기면 서버 상태를 확인한 뒤 같은 요청을 재시도하세요.';
          return;
        }
        const target=await readCaptureAvailability(undefined,{requireRoadMask:true,requireDirectionNames:true});
        if(disposed)return;
        captureUi.ready=true;
        captureUi.availabilityMessage=`저장 위치 · ${target.directory}`;captureUi.availabilityState='ready';
      } catch(error) {
        if(!disposed){captureUi.availabilityMessage=error.message;captureUi.availabilityState='error';}
      } finally {if(!disposed){syncCaptureButton();showSelectedInputStatus();}}
  };
  let previewCard=null;
  const selectCamera=(key,{keepVirtualEditor=false}={})=>{
    if (failed || disposed || sceneCaptureBusy) return;
    if (!keepVirtualEditor) cancel();
    if (failed || disposed) return;
    const selected=cameraOptions.get(key);
    const isVirtual=selected?.camera.position_status==='USER_PLACED_VIRTUAL';
    if (!isVirtual) virtualCameraEditor?.deselect();
    if (integrated) {
      $('camera-directions').hidden=Boolean(isVirtual);
      cameraPicker?.setDirectionShortcutsEnabled(!scenarioBusy && !isVirtual);
      cameraPicker?.syncSelection(selected?.camera.id??null, selected?.direction.id??null);
    }
    captureUi.selected=Boolean(selected);captureUi.number=selected?.number??null;
    captureUi.siteId=selected?.camera.id??null;captureUi.directionId=selected?.direction.id??null;syncCaptureButton();
    analysisPanel?.setSelection(selected?.camera??null);
    $('preview-card').hidden=!selected;
    if (selected) {
      const {config,pose}=display.select(selected.camera.id,selected.direction.id);
      if (previewCard) previewCard.show({...selected,roadSite:roadSites.get(selected.camera.id),data:cameraData,config,pose});
      else $('preview-title').textContent=selected.title;
    } else display.clearSelection?.();
    faultControls?.selectView(selected?{siteId:selected.camera.id,directionId:selected.direction.id,
      number:selected.number,directionNumber:selected.directionNumber,
      ...(isVirtual?{displayName:selected.camera.label}:{})}:null);
    showSelectedInputStatus();
    display.setFrustumVisible(false);
    for (const {camera,el} of cameraLabels) el.setAttribute('aria-pressed',String(camera.id===selected?.camera.id));
    view.render();
  };
  if (!integrated) {
    listen($('camera'),'change',()=>selectCamera($('camera').value));
    listen($('close-preview'),'click',()=>{$('camera').value='';selectCamera('');});
  }
  if (integrated) {
    const [{bindCameraPicker},{bindAppearanceControls},{bindIntegratedPreview},{bindPlaceSearch},{createPlaceSearchIndex},placeBytes,
      {bindVirtualCameraEditor,virtualCameraView},{createVirtualCameraState}]=integratedAssets;
    if (failed || disposed) return;
    analysisPanel=bindAnalysisPanel({root:document.body,site});
    cleanups.push(()=>analysisPanel?.dispose());
    weatherControls=bindWeatherControls({root:document.body,applyWeather:weather=>view.setWeather(weather),
      applyPhase:phase=>view.setWeatherPhase(phase),
      onFailure:error=>say(`날씨 변경 실패 · ${error.message}`,'error')});
    cleanups.push(()=>weatherControls.dispose());
    view.setWeather(weatherControls.getSnapshot());
    timeControls=bindTimeOfDayControls({root:document.body,applyTimeOfDay:period=>view.setTimeOfDay(period),
      onFailure:error=>say(`시간대 변경 실패 · ${error.message}`,'error')});
    cleanups.push(()=>timeControls.dispose());
    if (failed || disposed) return;
    placePicker=bindPlaceSearch({form:$('place-search-form'),toggle:$('place-label-toggle'),labelRoot:$('place-labels'),
      index:createPlaceSearchIndex(site,JSON.parse(new TextDecoder().decode(placeBytes))),view,onNavigate:cancel,onFailure:fail});
    cleanups.push(()=>placePicker.dispose());
    previewCard=bindIntegratedPreview({root:$('preview-card'),onRender:()=>view.render(),
      layout:{scene:document.querySelector('.scene'),toolbar:document.querySelector('.toolbar'),status:$('status')}});
    cleanups.push(()=>previewCard.dispose());
    // DOM과 장면은 유지하고 공간만 돌려준다. 기존 ResizeObserver가 캔버스를 맞춘다.
    for (const [id,key,targets,openLabel,closedLabel] of [
      ['toggle-sidebar','sidebarCollapsed',['cctv-sidebar'],'◀ CCTV 접기','▶ CCTV 펼치기'],
      ['toggle-top-panels','topCollapsed',['page-header','object-dock'],'▲ 상단 접기','▼ 상단 펼치기'],
    ]) {
      const button=$(id);
      button.disabled=false;
      listen(button,'click',()=>{
        const collapsed=button.getAttribute('aria-expanded')==='true';
        if (collapsed && key==='topCollapsed') {
          cancel();
          say('상단을 접었습니다. 진행 중 조작은 취소하고 배치한 객체는 유지합니다.');
        }
        document.body.dataset[key]=String(collapsed);
        for (const target of targets) $(target).hidden=collapsed;
        button.setAttribute('aria-expanded',String(!collapsed));
        button.textContent=collapsed?closedLabel:openLabel;
        button.focus();
      });
    }
    // 공용 전환 UI는 예외를 호출자에게 돌려주므로 통합 화면의 기존 실패 경로로 연결한다.
    const appearanceView={
      setGisAppearance(next) {
        try {
          cancel();
          const roads=view.getPlacementRoads(next), previousRoads=view.getPlacementRoads();
          const cameraResult=virtualCameraState?.setRoads(roads);
          if (cameraResult && !cameraResult.ok) {say(`표시 전환 불가 · ${cameraResult.reason}`,'error');return;}
          const result=state.setRoads(roads);
          if (!result.ok) { virtualCameraState?.setRoads(previousRoads); say(`표시 전환 불가 · ${result.reason}`,'error'); return; }
          view.setGisAppearance(next);
        } catch (error) { fail(error); }
      },
      getGisAppearance:()=>view.getGisAppearance(),
    };
    cleanups.push(bindAppearanceControls({button:$('appearance-toggle'),note:$('appearance-note'),
      legend:$('data-color-legend'),getView:()=>appearanceView}));
    const picker=bindCameraPicker({root:$('camera-picker'),directionRoot:$('camera-directions'),cameras,roadSites,onSelect:(selection,{focusSite})=>{
      if(failed || disposed || sceneCaptureBusy)return;
      if(cameraOptions.get(selection.direction.id)?.camera.position_status==='USER_PLACED_VIRTUAL') {
        if(!virtualCameraEditor.select(selection.siteId)) {
          cameraPicker.syncSelection(captureUi.siteId);
          say('촬영·저장 작업을 마친 뒤 CCTV를 선택해 주세요.');
          return;
        }
      } else selectCamera(selection.direction.id);
      if (focusSite && !failed && !disposed) view.focus(roadSites.get(selection.siteId).trial_position,45,{preserveAngle:true});
    }});
    cameraPicker=picker;
    cleanups.push(()=>picker.dispose());
    $('summary-roads').textContent=`${site.roads.length}구간`;
    $('summary-buildings').textContent=`${site.buildings.length}개`;
    $('summary-cameras').textContent=`${cameras.length}곳 · ${cameraOptions.size}방향`;
    cameras.forEach((camera,i)=>{
      const el=document.createElement('button');
      el.type='button';el.className='camera-label';el.textContent=`GCTV ${i+1}`;
      el.title=`원본 GIS 위치 · ${camera.label} · 클릭하면 가상 시점 보기`;
      el.setAttribute('aria-pressed','false');
      listen(el,'click',()=>{
        picker.selectSite(camera.id);
      });
      $('labels').append(el);cameraLabels.push({camera,el,number:i+1});
      cleanups.push(()=>el.remove());
    });
    const refreshCameraFaultLabel=(siteId)=>{
        for(const {camera,el,number} of cameraLabels)if(camera.id===siteId) {
          const faults=faultSimulation.snapshot().filter(item=>item.site_id===siteId);
          const modes=new Set(faults.map(item=>item.mode));
          const details=faults.map(item=>{
            const option=cameraOptions.get(item.direction_id);
            const name=camera.position_status==='USER_PLACED_VIRTUAL'?camera.label:`GCTV ${number}-${option.directionNumber}`;
            return `${name} · ${item.mode==='camera_offline'?'고장':'오염'} · ${item.reason}`;
          }).join('\n');
          el.dataset.faultMode=modes.size>1?'mixed':faults[0]?.mode??'normal';
          const prefix=camera.position_status==='USER_PLACED_VIRTUAL'?'가상 CCTV':'GCTV';
          el.dataset.faultCount=String(faults.length);el.textContent=`${prefix} ${number}${faults.length?` ! ${faults.length}화면`:''}`;
          el.title=`${camera.position_status==='USER_PLACED_VIRTUAL'?'사용자 설치 위치':'원본 GIS 위치'} · ${camera.label} · ${faults.length?details:'클릭하면 가상 시점 보기'}`;
          el.setAttribute('aria-label',`${el.textContent} · ${faults.length?details:camera.label}`);
        }
    };
    const installed=new Map(), removedCameraFaults=new Map();
    virtualCameraState=createVirtualCameraState({roads:view.getPlacementRoads(),firstNumber:cameras.length+1,
      sessionId:crypto.randomUUID(),bounds:site.bounds,buildings:site.buildings});
    const syncInstalledCameras=(records)=>{
      const previousFaults=new Map([...installed.values()].map(({camera,direction})=>[
        camera.gctv_number,faultSimulation.get(camera.id,direction.id)]));
      const ids=new Set(records.map(record=>record.id));
      for (const [id,previous] of installed) if (!ids.has(id)) {
        display.removeVirtualCamera(id);
        removedCameraFaults.set(id,faultSimulation.get(id,previous.direction.id));
        faultSimulation.clear(id,previous.direction.id);
        roadSites.delete(id);cameraOptions.delete(previous.direction.id);
        const index=cameraLabels.findIndex(item=>item.camera.id===id);
        if(index>=0){cameraLabels[index].el.remove();cameraLabels.splice(index,1);}
        installed.delete(id);
      }
      for (const record of records) {
        const {camera,roadSite}=virtualCameraView(record), direction=roadSite.directions[0];
        const previous=installed.get(record.id);
        if (!previous) {
          display.addVirtualCamera(camera,roadSite);
          const restored=previousFaults.get(record.number) ?? removedCameraFaults.get(record.id);
          if(restored)faultSimulation.set(record.id,direction.id,restored.mode);
        } else if(previous.direction.heading_deg!==direction.heading_deg
            || previous.camera.position.some((value,index)=>value!==camera.position[index])) {
          display.updateVirtualCamera(camera,roadSite);
        }
        roadSites.set(record.id,roadSite);
        cameraOptions.set(direction.id,{camera,direction,title:camera.label,number:record.number,directionNumber:1});
        installed.set(record.id,{camera,direction});
        const entry=cameraLabels.find(item=>item.camera.id===record.id);
        if(entry)entry.camera=camera;
        else {
          const el=document.createElement('button');el.type='button';el.className='camera-label virtual-camera-label';
          el.textContent=camera.label;el.title='사용자 설치 CCTV · 클릭하면 선택·촬영';
          el.setAttribute('aria-pressed','false');
          el.onclick=()=>virtualCameraEditor.select(record.id);
          $('labels').append(el);cameraLabels.push({camera,el,number:record.display_number});
        }
        refreshCameraFaultLabel(record.id);
      }
      cameraPicker.setCameras([...cameras,...[...installed.values()].map(entry=>entry.camera)]);
      for(const {camera,direction} of installed.values()) {
        cameraPicker.setDirectionWarning(camera.id,direction.id,faultSimulation.get(camera.id,direction.id));
      }
      $('summary-cameras').textContent=`${cameras.length}곳 · ${cameras.reduce((sum,camera)=>sum+roadSites.get(camera.id).directions.length,0)}방향`
        +(records.length?` · 가상 CCTV ${records.length}곳`:'');
    };
    virtualCameraEditor=bindVirtualCameraEditor({THREE,view,display,state:virtualCameraState,root:document.body,fixedMeshes,
      getBlockers:()=>[...fixedMeshes,...view.scene.getObjectByName('vehicle-playground-owned-layer').children
        .filter(object=>['vehicle','obstacle'].includes(object.userData.role))],
      headingForPoint:point=>poseForPoint(point).heading,
      canInteract:()=>!failed && !disposed && mode==='idle' && !drag && rotatePointerId===null && !captureUi.busy && !captureUi.folderBusy,
      onBegin:()=>{cancel();select(null);},onChange:syncInstalledCameras,
      onEditStateChange:next=>{virtualEditState=next;syncBuildToolbar();},
      onSelect:record=>selectCamera(record?virtualCameraView(record).roadSite.directions[0].id:'',{keepVirtualEditor:true}),
      onStatus:(text,kind)=>say(text,kind),onFailure:fail});
    $('virtual-camera-optics').textContent=`높이 ${TRIAL_OPTICS.height_m}m · 하향 ${TRIAL_OPTICS.tilt_deg}° · 수평 화각 ${TRIAL_OPTICS.horizontal_fov_deg}°`;
    cleanups.push(()=>{virtualCameraEditor.dispose();for(const {el} of cameraLabels)el.remove();});
    buildToolbar=bindBuildToolbar({root:document.body,onCancel:cancel,onDeselect:deselectObjects,
      getEnvironment:()=>({period:timeControls.getPeriod(),weather:weatherControls.getSnapshot()})});
    cleanups.push(()=>buildToolbar.dispose());
    syncBuildToolbar();
    faultControls=bindCctvFaultControls({root:document.body,simulation:faultSimulation,onFailure:fail,
      onChange:(siteId,directionId,fault)=>{
        cameraPicker.setDirectionWarning(siteId,directionId,fault);
        refreshCameraFaultLabel(siteId);
        showSelectedInputStatus();syncCaptureButton();view.render();
      }});
    cleanups.push(()=>faultControls.dispose());
    // 자료가 다른 장면에 오래된 좌표·제원을 조용히 적용하지 않는다.
    const fingerprint=await sceneFingerprint({site,cameraData,profiles,roadsideWalls:view.getRoadsideWalls()});
    const getSceneState=()=>({
      placements:state.snapshot().placements,virtual_cameras:virtualCameraState.list(),
      environment:{weather:weatherControls.getSessionState(),period:timeControls.getPeriod(),appearance:view.getGisAppearance()},
      view:view.getViewState(),faults:faultSimulation.snapshot().map(({site_id,direction_id,mode})=>({site_id,direction_id,mode})),
      selection:{direction_id:captureUi.directionId,object_id:selectedId},
      panels:{sidebar_collapsed:document.body.dataset.sidebarCollapsed==='true',
        top_collapsed:document.body.dataset.topCollapsed==='true',
        preview_collapsed:$('collapse-preview').getAttribute('aria-expanded')==='false',
        objects_open:$('vehicles').closest('details').open},
    });
    const scenarioApiBase=()=>$('scenario-api-base').value.trim() || $('analysis-api-base').value.trim() || '/api/v1';
    virtualCameraSession=createVirtualCameraSession({site,getState:getSceneState,getApiBase:scenarioApiBase});
    const restoreSceneState=(next)=>{
      const environment=next.environment;
      if(!['data','realistic'].includes(environment.appearance))throw new Error('저장된 도로 표시 방식이 올바르지 않습니다.');
      validateWeatherSessionState(environment.weather);validateTimePeriod(environment.period);view.validateViewState(next.view);
      for(const key of ['sidebar_collapsed','top_collapsed','preview_collapsed','objects_open']) {
        if(typeof next.panels[key]!=='boolean')throw new Error('저장된 화면 배치 설정이 올바르지 않습니다.');
      }
      const roads=view.getPlacementRoads(environment.appearance);
      const objects=state.prepareRestore(next.placements,{roads});
      if(!objects.ok)throw new Error(objects.reason);
      const cameraRecords=virtualCameraState.prepareRestore(next.virtual_cameras,{roads});
      if(!cameraRecords.ok)throw new Error(cameraRecords.reason);
      const directions=new Map([...cameraOptions].filter(([,entry])=>entry.camera.position_status!=='USER_PLACED_VIRTUAL')
        .map(([id,entry])=>[id,entry.camera.id]));
      for(const record of cameraRecords.records) {
        const entry=virtualCameraView(record);directions.set(entry.roadSite.directions[0].id,record.id);
      }
      if(next.selection.direction_id!==null && !directions.has(next.selection.direction_id))throw new Error('저장된 CCTV 방향이 없습니다.');
      if(next.selection.object_id!==null && !objects.records.some(record=>record.id===next.selection.object_id))throw new Error('저장된 선택 객체가 없습니다.');
      const faultKeys=new Set();
      for(const fault of next.faults) {
        if(!fault || directions.get(fault.direction_id)!==fault.site_id || faultKeys.has(fault.direction_id))throw new Error('저장된 CCTV 장애 설정이 올바르지 않습니다.');
        describeCctvFault(fault.site_id,fault.mode,fault.direction_id);faultKeys.add(fault.direction_id);
      }
      const before=getSceneState(),previousLayer=layer,previousRemovedFaults=new Map(removedCameraFaults);
      const previousGroup=view.scene.getObjectByName('vehicle-playground-owned-layer');
      // 새 객체를 먼저 준비한다. 준비 실패 시 기존 객체·Undo는 건드리지 않는다.
      const nextLayer=createVehicleLayer({THREE,scene:view.scene,models});
      const nextGroup=view.scene.children.find(node=>node.name==='vehicle-playground-owned-layer' && node!==previousGroup);
      nextGroup.visible=false;
      try { for(const record of objects.records)nextLayer.add(record); }
      catch(error){nextLayer.dispose();throw error;}
      const applyConditions=value=>{
        view.setGisAppearance(value.environment.appearance);
        $('appearance-toggle').setAttribute('aria-pressed',String(value.environment.appearance==='realistic'));
        $('appearance-toggle').textContent=value.environment.appearance==='realistic'?'자료 색상 보기':'현실감 보기';
        $('appearance-note').textContent=value.environment.appearance==='realistic'
          ?'사진 참고 외관 · 치수 추정 · 현장 미확인':'자료 색상 · 청록: 대장 높이 / 베이지: 추정 높이';
        $('data-color-legend').hidden=value.environment.appearance!=='data';
        weatherControls.restoreSessionState(value.environment.weather);timeControls.restorePeriod(value.environment.period);
        buildToolbar.refreshEnvironment();
        for(const fault of faultSimulation.snapshot())faultSimulation.clear(fault.site_id,fault.direction_id);
        for(const fault of value.faults)faultSimulation.set(fault.site_id,fault.direction_id,fault.mode);
        for(const [directionId,option] of cameraOptions) {
          cameraPicker.setDirectionWarning(option.camera.id,directionId,faultSimulation.get(option.camera.id,directionId));
        }
        for(const {camera} of cameraLabels)refreshCameraFaultLabel(camera.id);
        for(const [key,id] of [['sidebar_collapsed','toggle-sidebar'],['top_collapsed','toggle-top-panels']]) {
          if(($(id).getAttribute('aria-expanded')==='false')!==value.panels[key])$(id).click();
        }
        $('vehicles').closest('details').open=value.panels.objects_open;
        selectCamera(value.selection.direction_id??'');
        if(($('collapse-preview').getAttribute('aria-expanded')==='false')!==value.panels.preview_collapsed)$('collapse-preview').click();
        view.restoreViewState(value.view);
        $('perspective').setAttribute('aria-pressed',String(value.view.mode==='perspective'));
        $('top').setAttribute('aria-pressed',String(value.view.mode==='top'));
      };
      cancel();virtualCameraEditor.deselect();
      try {
        syncInstalledCameras(cameraRecords.records);
        applyConditions(next);
      } catch(error) {
        nextLayer.dispose();
        syncInstalledCameras(before.virtual_cameras);applyConditions(before);
        removedCameraFaults.clear();for(const [id,fault] of previousRemovedFaults)removedCameraFaults.set(id,fault);
        const oldCamera=cameraOptions.get(before.selection.direction_id);
        if(oldCamera?.camera.position_status==='USER_PLACED_VIRTUAL' && before.selection.object_id===null)virtualCameraEditor.select(oldCamera.camera.id);
        if(before.selection.object_id)select(before.selection.object_id);
        $('vehicles').closest('details').open=before.panels.objects_open;
        throw error;
      }
      // 모든 외부값·장면 적용을 확인한 뒤 상태와 렌더 레이어를 함께 교체한다.
      objects.commit();cameraRecords.commit();
      try {
        layer=nextLayer;nextGroup.visible=true;view.scene.remove(previousGroup);
        previousLayer.dispose();removedCameraFaults.clear();
        selectedId=next.selection.object_id;
        layer.select(selectedId);virtualCameraEditor.deselect();
        const selectedCamera=cameraOptions.get(next.selection.direction_id);
        if(selectedCamera?.camera.position_status==='USER_PLACED_VIRTUAL' && selectedId===null)virtualCameraEditor.select(selectedCamera.camera.id);
        sync();syncCaptureButton();showSelectedInputStatus();view.render();
        // 선택 복원이 문맥 도구를 갱신하며 목록을 접을 수 있으므로 저장값을 마지막에 적용한다.
        $('vehicles').closest('details').open=next.panels.objects_open;
      } catch(error) { error.sceneApplied=true;throw error; }
    };
    startScenarioSession=()=>{
      let previousControls=true;
      const connectionInputs=['scenario-api-base','analysis-api-base'].map($),previousDisabled=new Map();
      const libraryClient=createScenarioClient({getConnection:()=>({apiBase:scenarioApiBase()}),
        getVirtualCameras:document=>document.virtual_cameras.map(record=>virtualCameraRegistration(record,site))});
      scenarioSession=bindScenarioSession({root:document.body,fingerprint,getState:getSceneState,restoreState:restoreSceneState,
        libraryClient,getThumbnail:()=>view.captureThumbnail(),
        onSceneChange:()=>liveView?.sceneChanged(),
        onSceneIdentity:(id,document,registration)=>{
          liveScenarioId=id;
          liveView?.contextChanged();
          virtualCameraSession.setScenario(id,document,registration);
          captureConnection?.setScenarioId(id || '');
        },
        canUse:()=>!failed && !disposed && !$('analysis-dialog').open && mode==='idle' && !drag && rotatePointerId===null && !virtualCameraEditor.isBusy()
          && !captureUi.busy && !captureUi.folderBusy,
        onBusy(busy) {
          scenarioBusy=busy;
          liveView?.availabilityChanged();
          for(const input of connectionInputs) {
            if(busy){previousDisabled.set(input,input.disabled);input.disabled=true;}
            else input.disabled=previousDisabled.get(input) ?? false;
          }
          if(busy){previousControls=view.controls.enabled;view.controls.enabled=false;}
          else view.controls.enabled=previousControls;
          cameraPicker.setDirectionShortcutsEnabled(!busy && cameraOptions.get(captureUi.directionId)?.camera.position_status!=='USER_PLACED_VIRTUAL');
          syncCaptureButton();
        },onStatus:say});
      const schedule=()=>scenarioSession.schedule();
      view.controls.addEventListener('change',schedule);
      cleanups.push(()=>{view.controls.removeEventListener('change',schedule);scenarioSession.dispose();libraryClient.dispose?.();});
    };
    let previousControls=true;
    const lockedPanels=new Map();
    automaticCapture=createAutomaticCapture({THREE,view,display,site,cameraData,roadSites,cameraOptions,state,faultSimulation,
      appearanceRevision:SURFACE_APPEARANCE_REVISION,
      getWeather:()=>weatherControls.getSnapshot(),
      canStart:()=>!failed && !disposed && !scenarioBusy && !$('analysis-dialog').open && mode==='idle' && !drag && rotatePointerId===null
        && !virtualCameraEditor.isBusy() && !captureUi.busy && !captureUi.folderBusy,
      onBusy(busy) {
        sceneCaptureBusy=busy;captureUi.busy=busy;
        liveView?.availabilityChanged();
        cameraPicker.setDirectionShortcutsEnabled(!busy && cameraOptions.get(captureUi.directionId)?.camera.position_status!=='USER_PLACED_VIRTUAL');
        if (busy) {
          previousControls=view.controls.enabled;view.controls.enabled=false;
          for(const element of document.querySelectorAll('#page-header,#object-dock,#cctv-sidebar,#preview-card,.toolbar,#selection,#analysis-dialog,#labels,#place-labels')) {
            lockedPanels.set(element,element.inert);element.inert=true;
          }
        } else {
          view.controls.enabled=previousControls;
          for(const [element,inert] of lockedPanels)element.inert=inert;
          lockedPanels.clear();
        }
        syncCaptureButton();
      },
      onChange(next) {
        const panel=$('automatic-capture-progress');panel.hidden=false;
        const analyzing=next.items.some(item=>Object.hasOwn(item,'analysis_status'));
        const targets=next.items.filter(item=>!isSkippedCaptureItem(item));
        const skipped=next.items.length-targets.length;
        const registered=targets.filter(item=>item.photo_id).length;
        const analyzed=targets.filter(item=>['succeeded','reused'].includes(item.analysis_status)).length;
        const errors=targets.filter(item=>item.analysis_status==='failed'
          || ['unavailable','capture_failed','registration_failed'].includes(item.status)).length;
        const labels=analyzing
          ? {running:'촬영·분석 중',paused:'촬영·분석 중단',completed:'촬영·분석 완료',partial_failed:'일부 촬영·분석 실패',failed:'촬영·분석 실패',cancelled:'중지됨'}
          : {running:'촬영·등록 중',paused:'등록 중단 · 같은 사진으로 재시도 가능',completed:'등록 완료',partial_failed:'일부 등록 실패',failed:'등록 실패',cancelled:'중지됨'};
        const label=next.status==='failed' && skipped && !targets.length ? '촬영 대상 없음' : labels[next.status] || next.status;
        $('automatic-capture-message').textContent=`자동 촬영 · ${label} · 등록 ${registered}/${targets.length}${analyzing ? ` · 분석 ${analyzed}/${targets.length}` : ''} · 실패 ${errors}${skipped ? ` · 건너뜀 ${skipped}` : ''}`;
        $('automatic-capture-note').textContent=analyzing
          ? '사진 등록과 분석 진행 결과입니다. 빨강 판정도 분석 성공에 포함하며, 경로 반영 여부는 별도로 확인합니다.'
          : '사진 등록 결과입니다. AI 분석·통행 판정은 포함하지 않습니다.';
        $('automatic-capture-retry').hidden=next.status!=='paused';
        $('automatic-capture-stop').hidden=!['running','paused'].includes(next.status);
        $('automatic-capture-close').hidden=['running','paused'].includes(next.status);
      }});
    cleanups.push(()=>automaticCapture?.dispose());
    try {
      liveView=createLiveViewSender({
        getContext:()=>({scenarioId:liveScenarioId,version:scenarioSceneContent(getSceneState())}),
        canCapture:()=>!failed && !disposed && !sceneCaptureBusy && !scenarioBusy
          && !scenarioSession?.isBusy() && mode==='idle' && !drag && rotatePointerId===null
          && !virtualCameraEditor.isBusy() && !captureUi.busy && !captureUi.folderBusy,
        capture:createLiveCameraCapture({THREE,view,display,cameraData,cameraOptions,faultSimulation,
          getWeather:()=>weatherControls.getSnapshot()}),
      });
      cleanups.push(()=>liveView.dispose());
    } catch {
      say('이 브라우저에서는 GIS에 3D 지금 화면을 전달할 수 없습니다.','error');
    }
    captureWorker=createCaptureRequestWorker({executor:automaticCapture,
      getContext:()=>({scenarioId:captureConnection?.getScenarioId() || '',
        ready:!failed && !disposed && !scenarioBusy && !$('analysis-dialog').open && mode==='idle' && !drag
          && rotatePointerId===null && !virtualCameraEditor.isBusy() && !captureUi.busy && !captureUi.folderBusy}),
      onChange:next=>{captureConnection?.update(next);captureExecutor?.update(next);}});
    captureConnection=bindCaptureConnection({root:document.body,
      getSettings:()=>({apiBase:$('scenario-api-base').value.trim() || $('analysis-api-base').value.trim() || '/api/v1',
        privacyReviewRef:'simulation-test'}),
      onContextChange:()=>captureExecutor?.contextChanged(),
      onStart:settings=>captureWorker.start(settings),onStop:()=>captureWorker.stop()});
    captureConnection.update(captureWorker.snapshot());
    try {
      captureExecutor=createCaptureExecutor({connection:captureConnection,
        loadScenario:(id,options)=>scenarioSession.loadServerScenario(id,options),onStatus:say});
    } catch {
      captureConnection.update({active:false,status:'error',message:'브라우저의 자동 탭 연결을 준비하지 못했습니다. 시나리오를 불러온 뒤 수동으로 연결해 주세요.'});
    }
    cleanups.push(()=>{captureExecutor?.dispose();captureWorker.dispose();captureConnection.dispose();});
    listen($('automatic-capture-stop'),'click',()=>{
      if(captureWorker.snapshot().active) void captureWorker.stop();
      else automaticCapture.stop();
    });
    listen($('automatic-capture-retry'),'click',()=>{void automaticCapture.retry().catch(error=>say(error.message,'error'));});
    listen($('automatic-capture-close'),'click',()=>{$('automatic-capture-progress').hidden=true;});
    listen($('automatic-capture-export'),'click',()=>{
      const record=automaticCapture.snapshot();
      const url=URL.createObjectURL(new Blob([JSON.stringify(record,null,2)+'\n'],{type:'application/json'}));
      const link=document.createElement('a');link.href=url;link.download='automatic-capture-result.json';link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    });
  }
  for(const id of ['vehicle-model','fire-engine-model']) listen($(id),'change',()=>{
    cancel();chooseModel($(id).value);
    say(`${profile.short_name || profile.name} 선택 · 추가 버튼을 누른 뒤 위치를 지정하세요.`,'trial');
  });
  listen($('add'),'click',()=>{cancel();chooseModel($('vehicle-model').value);setMode('add');say('차량 전체가 들어갈 도로 위를 클릭하세요.','trial');});
  for(const [id,selectId] of [['add-fire-engine','fire-engine-model'],['add-general-vehicle','vehicle-model']]) {
    if($(id))listen($(id),'click',()=>{
      cancel();chooseModel($(selectId).value);
      if(integrated)deselectObjects();
      setMode('add');say(`${profile.short_name || profile.name} 전체가 들어갈 도로 위를 클릭하세요.`,'trial');
    });
  }
  if($('add-obstacle'))listen($('add-obstacle'),'click',()=>{
    cancel();if(integrated)deselectObjects();setMode('obstacle');say('도로 위에서 끌어 정육면체 장애물의 크기를 정하세요.','trial');
  });
  listen($('quick-add'),'click',()=>{
    cancel();
    const target=[view.controls.target.x,-view.controls.target.z];
    const pick=candidatePoints.filter((p)=>state.check(p.point,p.heading,null,selectedModelId).ok).sort((a,b)=>Math.hypot(a.point[0]-target[0],a.point[1]-target[1])-Math.hypot(b.point[0]-target[0],b.point[1]-target[1]))[0];
    if (!pick) {say('대상 도로 중심선에 시험 조건을 통과하는 빈 위치를 찾지 못했습니다.','error');return;}
    if(commitAdd(pick.point,pick.heading))view.focus(pick.point,24);
  });
  listen($('cancel'),'click',()=>{cancel();say('조작을 취소했습니다.');});
  listen($('move'),'click',()=>{if(selectedId){cancel();setMode('move');say('객체 전체가 들어갈 도로 위를 클릭하세요.','trial');}});
  listen($('delete'),'click',deleteSelected);
  if($('rotate'))listen($('rotate'),'click',()=>rotateBy(ROTATE_STEP_DEG));
  if($('rotate-left'))listen($('rotate-left'),'click',()=>rotateBy(-ROTATE_STEP_DEG));
  listen($('rotation-form'),'submit',(e)=>{e.preventDefault();applyRotationInput();});
  listen($('rotation-heading'),'keydown',(e)=>{
    if(e.key==='Escape') {
      e.preventDefault();e.stopPropagation();
      const record=selectedId ? state.get(selectedId) : null;
      $('rotation-heading').value=record ? String(record.heading_deg) : '';
      $('rotation-heading').blur();
    }
  });
  if ($('undo')) listen($('undo'),'click',()=>{try { undoLastEdit(); } catch (error) { fail(error); }});
  if ($('obstacle-resize-form')) {
    listen($('obstacle-resize-form'),'submit',(e)=>{e.preventDefault();applyResizeInput();});
    listen($('cancel-resize'),'click',cancelResizeInput);
    listen($('obstacle-side'),'keydown',(e)=>{
      if (e.key === 'Escape') {e.preventDefault();e.stopPropagation();cancelResizeInput();$('obstacle-side').blur();}
    });
  }
  if($('focus'))listen($('focus'),'click',()=>{const r=state.get(selectedId);if(r)view.focus(r.center_m,22);});
  for (const button of document.querySelectorAll('[data-nudge]')) listen(button,'click',()=>{
    if(!selectedId)return; const r=state.get(selectedId),delta=button.dataset.nudge.split(',').map(Number);cancel();commitMove(r.id,r.center_m.map((n,i)=>n+delta[i]));
  });
  const changeView=(next)=>{cancel();view.setMode(next);$('perspective').setAttribute('aria-pressed',String(next==='perspective'));$('top').setAttribute('aria-pressed',String(next==='top'));};
  listen($('perspective'),'click',()=>changeView('perspective'));
  listen($('top'),'click',()=>changeView('top'));
  listen($('all'),'click',()=>{cancel();view.fitAll();});
  if (roadFocus) listen(roadFocus,'change',()=>{
    const road=site.roads.find((r)=>r.id===roadFocus.value);
    if(road){cancel();view.focus(road.points[Math.floor(road.points.length/2)],38);}
  });
  listen(window,'keydown',(e)=>{
    if(scenarioBusy)return;
    if(sceneCaptureBusy) {
      if(e.key==='Escape'){
        e.preventDefault();
        if(captureWorker?.snapshot().active) void captureWorker.stop();
        else automaticCapture?.stop();
      }
      return;
    }
    if(failed || e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey)return;
    if(integrated && ($('preview-card').classList.contains('is-resizing') || e.target.closest?.('.preview-resize-handle')))return;
    if(['INPUT','SELECT','TEXTAREA'].includes(e.target.tagName)||e.target.isContentEditable)return;
    if(e.key==='Escape'){
      e.preventDefault();
      if(mode!=='idle' || drag || rotatePointerId!==null || virtualCameraEditor?.isBusy()) {
        cancel();say('조작을 취소하고 기존 배치를 유지했습니다.');
      } else if(buildToolbar?.close({focusButton:true})) {
        say('도구 메뉴를 닫았습니다.');
      } else if(integrated && (selectedId || virtualCameraEditor?.selectedId())) {
        deselectObjects();say('객체 선택을 해제했습니다.');
      } else {
        cancel();say('조작을 취소하고 기존 배치를 유지했습니다.');
      }
      return;
    }
    if(drag?.kind==='resize')return;
    if(!selectedId)return;
    if(rotatePointerId!==null)return;
    const rotation=rotateKey(e);
    if(rotation){e.preventDefault();rotateBy(rotation.by);return;}
    if(e.key==='Delete'){e.preventDefault();deleteSelected();return;}
    const delta={ArrowUp:[0,1],ArrowDown:[0,-1],ArrowLeft:[-1,0],ArrowRight:[1,0]}[e.key];
    if(delta){e.preventDefault();const record=state.get(selectedId);cancel();commitMove(record.id,record.center_m.map((n,i)=>n+delta[i]));}
  });
  bindPointer();
  buttonIds.forEach((id)=>{if($(id))$(id).disabled=false;});
  $('facility-count').textContent=`원본 GIS 건물 ${site.buildings.length}개 · GCTV ${cameras.length}곳`;
  $('loading').hidden=true;
  setMode('idle');sync();
  if (failed || disposed) return;
  if (integrated) {
    // 화면 번호와 같은 등록 순서의 GCTV3. 180m는 시작 구도를 위한 표시 범위다.
    const initialCamera=cameras[2], initialSite=roadSites.get(initialCamera?.id);
    if (!initialSite) throw new Error('시작 화면의 GCTV3 도로 위치를 확인할 수 없습니다.');
    changeView('top');
    view.focus(initialSite.trial_position,180);
    if (failed || disposed) return;
    say('통합 화면 준비 완료 · 소방차·일반 차량·장애물을 추가해 시험 배치하세요.','trial');
    startScenarioSession?.();
    void captureExecutor?.startFromUrl(location.href);
  } else {
    say('준비 완료 · 차량을 추가해 이동·삭제를 시험해 보세요. 실제 통행 판정은 수행하지 않습니다.','trial');
  }
  void checkCaptureAvailability();
}

window.addEventListener('pagehide',()=>{scenarioSession?.flush();cleanup();});
window.addEventListener('pageshow',(e)=>{if(e.persisted)location.reload();});
initialize().catch(fail);
