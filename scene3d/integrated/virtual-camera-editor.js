/* 사용자 설치 CCTV의 포인터 편집. GIS 등록 지점과 차량 Undo 이력은 소유하지 않는다. */
import { createRotatePointer, isTyping } from '../app/press.js';
import { groundToWorldXYZ } from '../view/ground-frame.js';
import { showRotateHandle } from '../view/rotate-handle.js';

export function virtualCameraView(record) {
  if (!Number.isInteger(record.display_number) || record.display_number < 1) {
    throw new TypeError('가상 CCTV 표시 번호는 양의 정수여야 합니다.');
  }
  const camera = { id: record.id, gctv_number: record.number, display_number: record.display_number, session_id: record.session_id,
    position: record.position.slice(), label: `가상 CCTV ${record.display_number}`,
    position_status: 'USER_PLACED_VIRTUAL', source_feature_index: null, lonlat: null };
  const direction = { id: `${record.id}-direction-1`, position: record.position.slice(),
    heading_deg: record.heading_deg, label: '사용자 지정', source_road_ids: [],
    evidence: { heading_basis: 'USER_ROTATED' } };
  return { camera, roadSite: { trial_position: record.position.slice(), directions: [direction],
    evidence: { position_status: 'USER_PLACED_VIRTUAL' } } };
}

export function bindVirtualCameraEditor({ THREE, view, display, state, root, keyTarget = window,
  headingForPoint, fixedMeshes = [], getBlockers = () => fixedMeshes, onBegin = () => {}, onSelect = () => {},
  onChange = () => {}, onStatus = () => {}, onEditStateChange = () => {}, onFailure, canInteract = () => true }) {
  const get = id => root.querySelector(`#${id}`), canvas = view.domElement;
  const previousTabIndex = canvas.getAttribute('tabindex');
  canvas.setAttribute('tabindex', '0');
  const addButton = get('virtual-camera-add'), list = get('virtual-camera-list');
  const deleteButton = get('virtual-camera-delete'), undoButton = get('virtual-camera-undo');
  const cancelButton = get('virtual-camera-cancel'), status = get('virtual-camera-status');
  const idleMessage = status.textContent;
  const group = new THREE.Group();
  group.name = 'virtual-camera-edit-handles';
  group.userData.excludeFromCctvCapture = true;
  const candidate = new THREE.Mesh(new THREE.RingGeometry(0.3, 0.5, 24),
    new THREE.MeshBasicMaterial({ color: 0x218a52, side: THREE.DoubleSide, depthWrite: false }));
  candidate.rotation.x = -Math.PI / 2;
  candidate.visible = false;
  group.add(candidate);
  view.scene.add(group);
  let selected = null, mode = 'idle', drag = null, rotationId = null, handle = null;
  let locked = false, disposed = false, previewed = false;
  const cleanups = [];
  const visible = object => {
    for (let item = object; item; item = item.parent) if (item.visible === false) return false;
    return true;
  };
  const say = (message, kind = 'trial') => {
    status.textContent = message;
    status.dataset.state = kind;
    onStatus(message, kind);
  };
  const usable = () => !disposed && !locked;
  const busy = () => mode !== 'idle' || drag !== null || rotationId !== null;
  const pointerEvent = e => ({ button: 0, isPrimary: e.isPrimary, pointerId: e.pointerId,
    clientX: e.clientX, clientY: e.clientY, shiftKey: e.shiftKey });
  const stop = event => { event.preventDefault(); event.stopImmediatePropagation(); };
  function listen(target, name, callback, options) {
    const guarded = event => {
      if (disposed) return;
      try { callback(event); } catch (error) { onFailure(error); }
    };
    target.addEventListener(name, guarded, options);
    cleanups.push(() => target.removeEventListener(name, guarded, options));
  }
  function showHandle(record) {
    if (!record) { if (handle) handle.visible = false; return; }
    // 지주 크기나 배치 외곽이 아닌, 기존 1.5m 바닥 표식 밖에서 잡기 위한 표시 크기다.
    handle = showRotateHandle(THREE, group, handle, { center_m: record.position,
      heading_deg: record.heading_deg, dimensions_m: { length: 2.5, width: 2.5 } }, 0x7c3aed, 0x218a52);
  }
  function renderUi() {
    const records = state.list();
    const doc = root.ownerDocument;
    const placeholder = doc.createElement('option');
    placeholder.value = ''; placeholder.textContent = records.length ? '설치한 CCTV 선택' : '설치한 CCTV 없음';
    list.replaceChildren(placeholder, ...records.map(record => {
      const option = doc.createElement('option');
      option.value = record.id;
      option.textContent = `가상 CCTV ${record.display_number} · ${record.heading_deg}°`;
      return option;
    }));
    list.value = selected ?? '';
    const blocked = !usable();
    addButton.disabled = blocked;
    addButton.setAttribute('aria-pressed', String(mode === 'add'));
    list.disabled = blocked || busy() || !records.length;
    deleteButton.disabled = blocked || busy() || !selected;
    undoButton.disabled = blocked || busy() || !state.canUndo();
    cancelButton.hidden = !busy();
    cancelButton.disabled = blocked;
    onEditStateChange({ selectedId: selected, mode: busy() ? mode === 'idle' ? 'move' : mode : 'idle' });
  }
  function restorePreview() {
    if (!previewed) return;
    const record = selected && state.get(selected);
    if (record) {
      const { camera, roadSite } = virtualCameraView(record);
      display.updateVirtualCamera(camera, roadSite);
    }
    previewed = false;
  }
  function release(pointerId) {
    if (pointerId !== null && pointerId !== undefined && canvas.hasPointerCapture(pointerId)) {
      canvas.releasePointerCapture(pointerId);
    }
  }
  function cancel() {
    if (disposed) return;
    const pointerId = rotationId ?? drag?.pointerId;
    rotationId = null; drag = null; mode = 'idle';
    rotation.cancel();
    restorePreview();
    candidate.visible = false;
    release(pointerId);
    view.controls.enabled = true;
    showHandle(selected && state.get(selected));
    renderUi(); view.render();
  }
  function select(id) {
    if (!usable() || !state.get(id)) return false;
    onBegin();
    cancel(); selected = id;
    const record = state.get(id);
    showHandle(record); renderUi(); onSelect(record); view.render();
    say(`가상 CCTV ${record.display_number} 선택 · 초록 삼각형 우클릭 드래그로 회전 · 본체를 끌어 이동`);
    return true;
  }
  function deselect() {
    cancel(); selected = null;
    status.textContent = idleMessage; status.dataset.state = 'trial';
    showHandle(null); renderUi(); view.render();
  }
  const replaceRecord = record => onChange(state.list().map(item => item.id === record.id ? record : item));
  function preview(record) {
    const { camera, roadSite } = virtualCameraView(record);
    display.updateVirtualCamera(camera, roadSite);
    previewed = true;
    showHandle(record); view.render();
  }
  function commitResult(result, message) {
    if (result?.code === 'VIEW_UPDATE_FAILED') {
      // 화면 적용이 일부만 진행됐을 수 있으므로 메모리만 보존한 채 편집을 계속하지 않는다.
      onFailure(new Error(result.reason));
      return result;
    }
    if (!result?.ok) {
      restorePreview(); say(result?.reason ?? '변경할 수 없어 기존 배치를 유지했습니다.', 'error');
    } else {
      previewed = false;
      if (result.record) selected = result.record.id;
      const record = selected && state.get(selected);
      if (selected && !record) selected = null;
      onSelect(record || null);
      say(message);
    }
    showHandle(selected && state.get(selected)); renderUi(); view.render();
    return result;
  }
  function pickArrow(ray, blockers) {
    if (!ray || !handle?.visible) return false;
    group.updateMatrixWorld(true);
    const arrow = handle.children.filter(part => part.userData.part === 'arrow');
    const hit = ray.intersectObjects(arrow, false).find(item => visible(item.object));
    if (!hit) return false;
    const blocker = ray.intersectObjects(blockers.filter(visible), true).find(item => visible(item.object));
    const cameraHit = display.pickVirtualCamera(ray, blockers);
    return (!blocker || hit.distance < blocker.distance) && (!cameraHit || hit.distance < cameraHit.distance);
  }
  const rotation = createRotatePointer({
    editor: {
      selectedId: () => selected, selectSession: () => selected,
      isSelecting: () => mode === 'idle' && !drag && usable(),
      isRotating: () => mode === 'rotate', rotateSession: () => mode === 'rotate' ? selected : null,
      beginRotate(id) {
        const record = state.get(id);
        if (!record || selected !== id) return { ok: false };
        mode = 'rotate';
        return { ok: true, center_m: record.position, heading_deg: record.heading_deg };
      },
      commitRotate(heading) {
        mode = 'idle';
        return commitResult(heading === null ? { ok: false, reason: '유효한 지면 방향이 없어 회전을 취소했습니다.' }
          : state.rotate(selected, heading, replaceRecord), 'CCTV 방향을 변경했습니다.');
      },
      cancelRotate() { mode = 'idle'; return { ok: true }; },
    },
    pickHandle: () => true,
    pickPlane: event => view.groundPlanePick(event.clientX, event.clientY),
  });
  function placementAt(event) {
    const hit = view.groundPick(event.clientX, event.clientY);
    if (!hit.ok) { candidate.visible = false; say(hit.reason, 'error'); view.render(); return null; }
    const check = state.check(hit.point);
    candidate.position.set(...groundToWorldXYZ(hit.point, 0.18));
    candidate.material.color.set(check.ok ? 0x218a52 : 0xc93d30);
    candidate.visible = true;
    say(check.ok ? '도로 위를 클릭하면 CCTV가 설치됩니다. Esc로 취소합니다.' : check.reason, check.ok ? 'trial' : 'error');
    view.render(); return { point: hit.point, check };
  }
  function moveAt(event) {
    const hit = view.groundPick(event.clientX, event.clientY);
    if (!hit.ok) { restorePreview(); showHandle(state.get(selected)); say(hit.reason, 'error'); view.render(); return null; }
    const position = hit.point.map((value, i) => value + drag.origin[i] - drag.ground[i]);
    const check = state.check(position);
    if (check.ok) preview({ ...state.get(selected), position });
    else { restorePreview(); showHandle(state.get(selected)); view.render(); }
    say(check.ok ? '놓으면 CCTV 위치를 확정합니다. Esc로 취소합니다.' : check.reason, check.ok ? 'trial' : 'error');
    return { position, check };
  }
  const capture = { capture: true };
  listen(canvas, 'pointerdown', event => {
    if (!usable() || !event.isPrimary || ![0, 2].includes(event.button) || busy() && mode !== 'add') return;
    if (mode === 'add') {
      stop(event);
      if (event.button !== 0) return;
      canvas.focus({ preventScroll: true });
      const candidate = placementAt(event);
      if (!candidate?.check.ok) return;
      const value = headingForPoint(candidate.point);
      const heading = typeof value === 'number' ? value : value.heading;
      const result = state.add(candidate.point, heading, record => onChange([...state.list(), record]));
      cancel(); commitResult(result, 'CCTV를 설치했습니다. 초록 삼각형을 우클릭해 방향을 조절하세요.');
      return;
    }
    if (!canInteract()) return;
    const ray = view.rayAt(event.clientX, event.clientY);
    const blockers = getBlockers();
    const arrow = selected && pickArrow(ray, blockers);
    if (arrow) {
      stop(event);
      if (event.button !== 2) return;
      canvas.focus({ preventScroll: true });
      if (rotation.down(pointerEvent(event))) {
        rotationId = event.pointerId; view.controls.enabled = false;
        canvas.setPointerCapture(event.pointerId); renderUi();
      }
      return;
    }
    const hit = display.pickVirtualCamera(ray, blockers);
    if (!hit) { if (event.button === 0 && selected) deselect(); return; }
    stop(event);
    if (event.button !== 0) return; // 본체 우클릭은 객체·화면 회전을 시작하지 않는다.
    select(hit.id);
    canvas.focus({ preventScroll: true });
    const ground = view.groundPick(event.clientX, event.clientY);
    if (!ground.ok) { say(ground.reason, 'error'); return; }
    drag = { pointerId: event.pointerId, start: [event.clientX, event.clientY],
      ground: ground.point, origin: state.get(selected).position, moved: false };
    view.controls.enabled = false;
    canvas.setPointerCapture(event.pointerId); renderUi();
  }, capture);
  listen(canvas, 'pointermove', event => {
    if (!usable()) return;
    if (rotationId !== null) {
      if (event.pointerId !== rotationId || !event.isPrimary) return;
      stop(event); rotation.move(pointerEvent(event));
      const heading = rotation.heading();
      if (heading === null) { restorePreview(); showHandle(state.get(selected)); view.render(); return; }
      preview({ ...state.get(selected), heading_deg: heading });
      say(`CCTV 방향 ${heading}° · 놓으면 확정 · Esc로 취소`); return;
    }
    if (drag) {
      if (event.pointerId !== drag.pointerId || !event.isPrimary) return;
      stop(event);
      if (!drag.moved && Math.hypot(event.clientX - drag.start[0], event.clientY - drag.start[1]) < 4) return;
      drag.moved = true; moveAt(event); return;
    }
    if (mode === 'add') { stop(event); placementAt(event); }
  }, capture);
  listen(canvas, 'pointerup', event => {
    if (!usable() || !event.isPrimary) return;
    if (rotationId !== null) {
      if (event.pointerId !== rotationId || event.button !== 2) return;
      stop(event);
      const id = rotationId; rotationId = null;
      rotation.up(pointerEvent(event));
      mode = 'idle'; release(id); view.controls.enabled = true;
      renderUi(); view.render(); return;
    }
    if (!drag || event.pointerId !== drag.pointerId || event.button !== 0) return;
    stop(event);
    const candidate = drag.moved ? moveAt(event) : null;
    const previous = drag; drag = null; release(previous.pointerId); view.controls.enabled = true;
    if (previous.moved) commitResult(candidate?.check.ok
      ? state.move(selected, candidate.position, replaceRecord)
      : { ok: false, reason: candidate?.check.reason ?? '유효한 도로 위치가 아니어서 이동을 취소했습니다.' }, 'CCTV 위치를 변경했습니다.');
    else renderUi();
  }, capture);
  const abort = event => {
    if (mode === 'add' && event.type === 'pointercancel'
      || (rotationId !== null && (event.pointerId === undefined || event.pointerId === rotationId))
      || (drag && (event.pointerId === undefined || event.pointerId === drag.pointerId))) {
      cancel(); say('CCTV 조작을 취소하고 이전 배치를 유지했습니다.');
    }
  };
  listen(canvas, 'pointercancel', abort, capture);
  listen(canvas, 'lostpointercapture', abort, capture);
  listen(canvas, 'pointerleave', () => { if (mode === 'add') { candidate.visible = false; view.render(); } });
  listen(canvas, 'contextmenu', event => { if (selected || busy()) event.preventDefault(); });
  listen(keyTarget, 'blur', () => { if (busy()) { cancel(); say('포커스가 바뀌어 CCTV 조작을 취소했습니다.'); } });
  listen(keyTarget, 'keydown', event => {
    if (!usable() || event.defaultPrevented || event.isComposing || isTyping(event.target)) return;
    if (event.key === 'Escape' && busy()) { stop(event); cancel(); say('CCTV 조작을 취소했습니다.'); }
    else if (event.key === 'Delete' && selected && !busy() && canInteract()) { stop(event); removeSelected(); }
  }, capture);
  function removeSelected() {
    if (!usable() || busy() || !selected) return;
    const id = selected;
    const result = state.remove(id, () => onChange(state.list().filter(record => record.id !== id)));
    commitResult(result, 'CCTV를 삭제했습니다. CCTV 되돌리기로 복원할 수 있습니다.');
  }
  listen(addButton, 'click', () => {
    if (!usable()) return;
    onBegin(); cancel(); selected = null; showHandle(null);
    mode = 'add'; view.controls.enabled = false;
    renderUi(); say('도로 위를 클릭해 CCTV를 설치하세요. 설치 후 초록 삼각형으로 방향을 조절합니다.');
  });
  listen(list, 'change', () => { if (list.value) select(list.value); else deselect(); });
  listen(deleteButton, 'click', removeSelected);
  listen(undoButton, 'click', () => {
    if (!usable() || busy()) return;
    onBegin();
    const result = state.undo(next => onChange(next));
    commitResult(result, 'CCTV의 이전 편집을 되돌렸습니다.');
  });
  listen(cancelButton, 'click', () => { cancel(); say('CCTV 조작을 취소했습니다.'); });
  renderUi();
  return {
    isBusy: busy, selectedId: () => selected, select, cancel, deselect,
    setBusy(value) { if (value && busy()) cancel(); locked = Boolean(value); renderUi(); },
    withoutOverlay(callback) { const before = group.visible; group.visible = false; try { return callback(); } finally { group.visible = before; } },
    dispose() {
      if (disposed) return;
      cancel(); disposed = true;
      cleanups.splice(0).reverse().forEach(fn => fn());
      view.scene.remove(group);
      group.traverse(object => { object.geometry?.dispose(); for (const material of [].concat(object.material ?? [])) material.dispose(); });
      group.clear();
      if (previousTabIndex === null) canvas.removeAttribute('tabindex');
      else canvas.setAttribute('tabindex', previousTabIndex);
      for (const node of [addButton, list, deleteButton, undoButton, cancelButton]) node.disabled = true;
    },
  };
}
