/* 통합 화면의 검색·페이지 UI. 검색 규칙과 방향 기억·단축키는 CCTV 모듈을 재사용한다. */
import {createCameraSearchIndex, filterCameraSites} from '../cctv/camera-search.js';
import {createDirectionSelection} from '../cctv/direction-selection.js';
import {bindDirectionShortcuts, DIRECTION_SHORTCUT_LIMIT} from '../cctv/direction-shortcuts.js';
import {CCTV_FAULT_MODES} from '../cctv/fault-simulation.js';

export function createCameraPickerState(cameras, roadSites, {pageSize = 20} = {}) {
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new RangeError('페이지 크기는 양의 정수여야 합니다.');
  let index = createCameraSearchIndex(cameras, roadSites, {namesOnly: true});
  let byId = new Map(index.map((entry) => [entry.cameraId, entry]));
  const selection = createDirectionSelection(roadSites);
  let query = '', page = 0, matches = filterCameraSites(index, query), hasSelection = false;
  const pageCount = () => Math.ceil(matches.length / pageSize);

  function snapshot() {
    const selected = hasSelection ? selection.current() : null;
    const current = selected && byId.has(selected.siteId) ? selected : null;
    return {
      query, page, pageSize, pageCount: pageCount(), totalSites: index.length,
      totalMatches: matches.length, entries: matches.slice(page * pageSize, (page + 1) * pageSize),
      selection: current, selectedSite: current ? byId.get(current.siteId) : null,
      selectedInResults: Boolean(current && matches.some((entry) => entry.cameraId === current.siteId)),
      directions: current ? roadSites.get(current.siteId).directions : [],
    };
  }
  function syncSelection(id, directionId = null) {
    if (id === null) { hasSelection = false; return null; }
    if (!byId.has(id)) return null;
    let current = selection.selectSite(id);
    if (current && directionId !== null) {
      const index = roadSites.get(id).directions.findIndex(direction => direction.id === directionId);
      if (index >= 0) current = selection.selectDirection(index);
    }
    if (current) hasSelection = true;
    return current;
  }
  return {
    snapshot,
    setQuery(value) {
      query = String(value ?? ''); page = 0;
      matches = filterCameraSites(index, query);
      return snapshot();
    },
    setPage(value) {
      if (Number.isInteger(value)) page = Math.max(0, Math.min(value, Math.max(0, pageCount() - 1)));
      return snapshot();
    },
    setCameras(nextCameras) {
      const nextIndex = createCameraSearchIndex(nextCameras, roadSites, {namesOnly: true});
      const nextById = new Map(nextIndex.map(entry => [entry.cameraId, entry]));
      if (nextById.size !== nextIndex.length) throw new TypeError('CCTV 지점 ID가 중복됩니다.');
      const current = selection.current();
      if (hasSelection && (!current || !nextById.has(current.siteId))) hasSelection = false;
      index = nextIndex; byId = nextById; matches = filterCameraSites(index, query);
      page = Math.min(page, Math.max(0, pageCount() - 1));
      return snapshot();
    },
    syncSelection,
    selectSite(id) { return byId.has(id) ? syncSelection(id) : null; },
    selectDirection(index) { return hasSelection ? selection.selectDirection(index) : null; },
  };
}

export function bindCameraPicker({root, directionRoot, cameras, roadSites, keyTarget = window, onSelect}) {
  const state = createCameraPickerState(cameras, roadSites);
  const doc = root.ownerDocument;
  const get = (id) => root.querySelector(`#${id}`);
  const search = get('camera-search'), clear = get('camera-clear'), list = get('camera-results');
  const form = get('camera-search-form'), submit = get('camera-search-submit');
  const disclosure = get('camera-results-disclosure'), count = get('camera-result-count');
  const previous = get('camera-previous'), next = get('camera-next'), directions = directionRoot;
  const cleanups = [];
  const knownDirections = new Map(cameras.map((camera) => [camera.id,
    new Set((roadSites.get(camera.id)?.directions ?? []).map((direction) => direction.id))]));
  const warnings = new Map();
  let disposed = false, composing = false, renderedSite = null, renderedDirection = null, renderedWarning = null;
  let directionShortcutsEnabled = true;
  let renderedDirections = null;
  const listen = (element, type, handler) => {
    element.addEventListener(type, handler);
    cleanups.push(() => element.removeEventListener(type, handler));
  };
  const address = (entry) => entry.isVirtual ? '사용자 설치' : entry.address || '주소 미상';
  const selectedButton = () => directions.querySelector('[aria-pressed="true"]');
  const faultName = (warning) => warning.mode === CCTV_FAULT_MODES.CAMERA_OFFLINE ? '고장' : '오염';
  const warningLabel = (warning) => `! ${faultName(warning)}`;

  function render({resetScroll = false} = {}) {
    const s = state.snapshot();
    const scrollTop = resetScroll ? 0 : list.scrollTop;
    const focusedCameraId = list.contains(doc.activeElement)
      ? doc.activeElement.closest('button[data-camera-id]')?.dataset.cameraId : null;
    count.textContent = s.query.trim() ? `검색 결과 ${s.totalMatches}곳` : `전체 ${s.totalSites}곳`;
    get('camera-no-results').hidden = s.totalMatches > 0;
    clear.disabled = !s.query;
    list.replaceChildren(...s.entries.map((entry) => {
      const item = doc.createElement('li'), button = doc.createElement('button');
      const name = doc.createElement('strong'), detail = doc.createElement('small');
      button.type = 'button'; button.dataset.cameraId = entry.cameraId;
      button.setAttribute('aria-pressed', String(entry.cameraId === s.selection?.siteId));
      button.disabled = entry.directionCount === 0;
      name.textContent = `${entry.displayName} · ${entry.directionCount}방향`;
      detail.textContent = address(entry);
      button.title = `${name.textContent} · ${detail.textContent}`;
      const siteWarnings = warnings.get(entry.cameraId);
      if (siteWarnings) {
        name.textContent += ` · ! 장애 ${siteWarnings.size}화면`;
        const modes = new Set([...siteWarnings.values()].map((warning) => warning.mode));
        button.dataset.faultMode = modes.size === 1 ? [...modes][0] : 'mixed';
        button.dataset.faultCount = String(siteWarnings.size);
        const summary = roadSites.get(entry.cameraId).directions.flatMap((direction, i) => {
          const warning = siteWarnings.get(direction.id);
          return warning ? [`${entry.displayName}-${i + 1} ${faultName(warning)}: ${warning.reason}`] : [];
        }).join(' · ');
        button.title = `${name.textContent} · ${detail.textContent} · ${summary}`;
        button.setAttribute('aria-label', button.title);
      }
      button.append(name, detail); item.append(button); return item;
    }));
    list.scrollTop = scrollTop;
    if (focusedCameraId) {
      [...list.querySelectorAll('button')].find((button) => button.dataset.cameraId === focusedCameraId)?.focus({preventScroll: true});
    }
    get('camera-pagination').hidden = s.pageCount <= 1;
    get('camera-page').textContent = s.pageCount ? `${s.page + 1} / ${s.pageCount}페이지` : '0 / 0페이지';
    previous.disabled = s.page === 0; next.disabled = s.page + 1 >= s.pageCount;
    get('camera-outside-results').hidden = !s.selection || s.selectedInResults;

    const siteWarnings = warnings.get(s.selection?.siteId) ?? null;
    const selectionChanged = renderedSite !== s.selection?.siteId || renderedDirection !== s.selection?.directionIndex;
    // 검색 입력 중에는 방향 버튼과 키보드 초점을 다시 만들지 않는다.
    if (selectionChanged || renderedWarning !== siteWarnings || (s.selection && renderedDirections !== s.directions)) {
      const hadDirectionFocus = directions.contains(doc.activeElement);
      const focusedIndex = hadDirectionFocus ? doc.activeElement.closest('button[data-direction-index]')?.dataset.directionIndex : null;
      renderedSite = s.selection?.siteId; renderedDirection = s.selection?.directionIndex; renderedWarning = siteWarnings;
      renderedDirections = s.directions;
      directions.replaceChildren(...s.directions.map((direction, i) => {
        const button = doc.createElement('button');
        button.type = 'button'; button.dataset.directionIndex = i;
        button.setAttribute('aria-pressed', String(i === s.selection.directionIndex));
        const label = doc.createElement('strong'), compass = doc.createElement('small');
        const name = `${s.selectedSite.displayName}-${i + 1}`;
        const heading = Number.isFinite(direction.heading_deg) ? `${direction.heading_deg.toFixed(1)}°` : '방위각 미상';
        const description = `${name} · ${direction.label} · ${heading}`;
        label.textContent = name;
        compass.textContent = `${direction.label.split(' · ')[0]} · ${heading}`;
        button.title = `${description}${i < DIRECTION_SHORTCUT_LIMIT ? ` · Shift+${i + 1}` : ''}`;
        button.setAttribute('aria-label', description);
        const warning = siteWarnings?.get(direction.id);
        if (warning) {
          label.textContent += ` · ${warningLabel(warning)}`;
          button.dataset.faultMode = warning.mode;
          button.title += ` · ${warningLabel(warning)} · ${warning.reason}`;
          button.setAttribute('aria-label', `${description} · ${warningLabel(warning)} · ${warning.reason}`);
        }
        if (i < DIRECTION_SHORTCUT_LIMIT) button.setAttribute('aria-keyshortcuts', `Shift+${i + 1}`);
        button.append(label, compass); return button;
      }));
      if (hadDirectionFocus) {
        const focusButton = selectionChanged ? selectedButton()
          : directions.querySelector(`button[data-direction-index="${focusedIndex}"]`) ?? selectedButton();
        focusButton?.focus({preventScroll: true});
      }
    }
  }

  function setDirectionWarning(siteId, directionId, faultState) {
    if (disposed || typeof directionId !== 'string' || !knownDirections.get(siteId)?.has(directionId)) return false;
    const mode = faultState?.mode;
    if (!Object.values(CCTV_FAULT_MODES).includes(mode) || faultState.is_mock !== true
        || faultState.warning !== (mode !== CCTV_FAULT_MODES.NORMAL) || typeof faultState.reason !== 'string'
        || faultState.site_id !== siteId || faultState.direction_id !== directionId) {
      throw new TypeError('지점·방향이 일치하는 CCTV 화면 장애 상태와 사유가 필요합니다.');
    }
    const siteWarnings = new Map(warnings.get(siteId));
    if (mode === CCTV_FAULT_MODES.NORMAL && !siteWarnings.has(directionId)) return true;
    if (siteWarnings.get(directionId)?.mode === mode && siteWarnings.get(directionId)?.reason === faultState.reason) return true;
    if (mode === CCTV_FAULT_MODES.NORMAL) siteWarnings.delete(directionId);
    else siteWarnings.set(directionId, Object.freeze({mode, reason: faultState.reason}));
    if (siteWarnings.size) warnings.set(siteId, siteWarnings);
    else warnings.delete(siteId);
    render();
    return true;
  }

  function selectSite(id) {
    if (disposed) return false;
    const selection = state.selectSite(id);
    if (!selection) return false;
    render(); onSelect(selection, {focusSite: true});
    if (!disposed) {
      (directions.hidden ? search : selectedButton())?.focus({preventScroll: true});
      disclosure.open = false;
    }
    return true;
  }
  function selectDirection(index) {
    if (disposed || !directionShortcutsEnabled) return false;
    const selection = state.selectDirection(index);
    if (!selection) return false;
    render(); onSelect(selection, {focusSite: false});
    return true;
  }
  listen(search, 'input', () => {
    const s = state.setQuery(search.value); render({resetScroll: true});
    disclosure.open = Boolean(s.query.trim() && s.totalMatches);
  });
  listen(search, 'compositionstart', () => { composing = true; });
  listen(search, 'compositionend', () => { composing = false; });
  listen(search, 'keydown', (event) => {
    // 조합 확정 Enter를 검색 제출로 처리하지 않는다. Safari의 229 순서도 포함한다.
    if ((event.key === 'Enter' || event.code === 'Enter' || event.code === 'NumpadEnter')
        && (composing || event.isComposing || event.keyCode === 229)) event.preventDefault();
  });
  listen(form, 'submit', (event) => {
    event.preventDefault();
    if (disposed || composing || event.isComposing) return;
    const s = state.setQuery(search.value);
    render({resetScroll: true});
    if (s.totalMatches === 0) {
      disclosure.open = false;
      count.textContent = '검색 결과 0곳 · GCTV 또는 CCTV 이름·번호를 확인하세요.';
    } else {
      disclosure.open = true;
      count.textContent = s.totalMatches === 1 && !s.entries[0].directionCount
        ? `${s.entries[0].displayName}에는 선택할 방향이 없습니다.`
        : `${s.totalMatches}곳 · 목록에서 지점을 선택하세요.`;
    }
  });
  listen(clear, 'click', () => {
    search.value = ''; state.setQuery(''); render({resetScroll: true});
    disclosure.open = false; search.focus();
  });
  listen(previous, 'click', () => { state.setPage(state.snapshot().page - 1); render({resetScroll: true}); });
  listen(next, 'click', () => { state.setPage(state.snapshot().page + 1); render({resetScroll: true}); });
  listen(list, 'click', (event) => {
    const button = event.target.closest('button[data-camera-id]');
    if (button && list.contains(button) && !button.disabled) selectSite(button.dataset.cameraId);
  });
  listen(directions, 'click', (event) => {
    const button = event.target.closest('button[data-direction-index]');
    if (button && directions.contains(button)) selectDirection(Number(button.dataset.directionIndex));
  });
  cleanups.push(bindDirectionShortcuts(keyTarget,
    () => disposed || !directionShortcutsEnabled ? 0 : state.snapshot().directions.length, selectDirection));
  search.disabled = false;
  submit.disabled = false;
  disclosure.open = false;
  render();
  return {
    selectSite,
    setCameras(nextCameras) {
      if (disposed) return false;
      state.setCameras(nextCameras);
      knownDirections.clear();
      for (const camera of nextCameras) knownDirections.set(camera.id,
        new Set((roadSites.get(camera.id)?.directions ?? []).map(direction => direction.id)));
      for (const [id, siteWarnings] of warnings) {
        const valid = knownDirections.get(id);
        const nextWarnings = new Map([...siteWarnings].filter(([direction]) => valid?.has(direction)));
        if (nextWarnings.size) warnings.set(id, nextWarnings); else warnings.delete(id);
      }
      render(); return true;
    },
    syncSelection(siteId, directionId = null) {
      if (disposed) return false;
      const selected = state.syncSelection(siteId, directionId);
      render(); return siteId === null || Boolean(selected);
    },
    setDirectionShortcutsEnabled(value) { directionShortcutsEnabled = Boolean(value); },
    setDirectionWarning,
    dispose() {
      if (disposed) return;
      disposed = true;
      cleanups.splice(0).reverse().forEach((fn) => fn());
      root.querySelectorAll('input, button').forEach((element) => { element.disabled = true; });
      directions.querySelectorAll('button').forEach((element) => { element.disabled = true; });
    },
  };
}
