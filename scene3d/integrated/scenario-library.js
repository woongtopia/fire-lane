/* 서버 보관함의 표시·전송만 맡는다. 장면 검사와 복원은 기존 시나리오 세션을 사용한다. */
const PERIODS = { morning: '아침', day: '낮', evening: '저녁', night: '밤' };
const WEATHER = { clear: '맑음', overcast: '흐림', rain: '비', snow: '눈', fog: '안개' };

export function bindScenarioLibrary({ root, client, fingerprint, getDocument, getThumbnail,
  restoreDocument, canUse = () => true, onBusy = () => {}, onStatus = () => {}, onStored = () => {}, onDeleted = () => {} }) {
  const doc = root.ownerDocument, win = doc.defaultView;
  const dialog = doc.createElement('dialog');
  dialog.id = 'scenario-library-dialog'; dialog.className = 'scenario-library';
  dialog.setAttribute('aria-labelledby', 'scenario-library-title');
  dialog.innerHTML = `<header><h2 id="scenario-library-title">서버 시나리오</h2><button type="button" data-action="close">닫기</button></header>
    <p class="scenario-library-message" role="status" aria-live="polite"></p>
    <div class="scenario-library-list"></div>
    <footer><button type="button" data-action="retry" hidden>같은 장면 재시도</button><button type="button" data-action="fresh" hidden>현재 장면 새로 저장</button><div class="scenario-library-actions" data-deletion-retries hidden></div><button type="button" data-action="more" hidden>더 보기</button></footer>`;
  root.append(dialog);
  const message = dialog.querySelector('.scenario-library-message'), list = dialog.querySelector('.scenario-library-list');
  const action = name => dialog.querySelector(`[data-action="${name}"]`);
  const deletionRetries = dialog.querySelector('[data-deletion-retries]');
  const urls = new Set(), thumbnailRequests = new Set(), deletionKeys = new Map(), cleanups = [];
  let disposed = false, opened = false, generation = 0, request = null, pending = null, nextCursor = null;
  let working = false, deleting = false, mode = null, locked = false;
  const listen = (node, type, handler) => { node.addEventListener(type, handler); cleanups.push(() => node.removeEventListener(type, handler)); };
  function report(text, error = false) {
    message.textContent = text; message.dataset.state = error ? 'error' : 'ready';
    onStatus(text, error ? 'error' : 'ready');
  }
  function clearImages() {
    for (const controller of thumbnailRequests) controller.abort(); thumbnailRequests.clear();
    for (const url of urls) win.URL.revokeObjectURL(url); urls.clear();
  }
  function lock(value) { if (locked !== value) { locked = value; onBusy(value); } }
  function hideActions() {
    for (const name of ['retry', 'fresh', 'more']) action(name).hidden = true;
    deletionRetries.hidden = true;
  }
  function deletionRetry() {
    deletionRetries.replaceChildren();
    deletionRetries.hidden = mode !== 'list' || !deletionKeys.size;
    // 한 항목이 계속 거절돼도 다른 응답 미확인 삭제의 결과를 확인할 수 있다.
    for (const { item } of deletionKeys.values()) {
      const button = doc.createElement('button'); button.type = 'button'; button.dataset.action = 'delete-retry';
      button.textContent = `${item.name} · 삭제 결과 다시 확인`;
      button.addEventListener('click', () => {
        const node = [...list.children].find(card => card.dataset.scenarioId === item.scenario_id);
        void remove(item, node);
      });
      deletionRetries.append(button);
    }
  }
  function begin(nextMode) {
    if (disposed || opened) return false;
    if (!canUse()) { onStatus('진행 중인 편집·촬영을 마친 뒤 시나리오를 사용해 주세요.', 'error'); return false; }
    mode = nextMode; opened = true; working = false; generation++;
    list.replaceChildren(); clearImages(); hideActions();
    dialog.querySelector('h2').textContent = mode === 'save' ? '서버에 시나리오 저장' : '서버 시나리오 불러오기';
    try { dialog.showModal(); lock(true); }
    catch (error) { opened = false; dialog.close(); onStatus(error.message, 'error'); return false; }
    return true;
  }
  function end(force = false) {
    // 전송한 삭제는 창을 닫아도 취소되지 않는다. 결과 확인까지 중복 조작과 닫기를 막는다.
    if (!opened || (deleting && !force)) return;
    opened = false; generation++; request?.abort(); request = null; working = false;
    clearImages(); list.replaceChildren();
    if (dialog.open) dialog.close();
    lock(false);
  }
  function startRequest() {
    request?.abort(); request = new AbortController(); working = true;
    const version = generation, controller = request;
    return { signal: controller.signal, current: () => !disposed && opened && generation === version && request === controller };
  }
  function retryActions() {
    action('retry').hidden = false; action('fresh').hidden = false;
    action('retry').textContent = mode === 'save' ? '같은 장면 재시도' : '목록 다시 조회';
    action('fresh').hidden = mode !== 'save';
  }
  async function upload() {
    if (!pending || working || !opened || disposed) return;
    const operation = startRequest(); hideActions(); report('장면과 미리보기를 서버에 저장하고 있습니다.');
    try {
      const saved = await client.create(pending, { signal: operation.signal });
      if (!operation.current()) return;
      const storedDocument = pending.document;
      const registration = client.cameraRegistration?.(saved) ?? null;
      pending = null; working = false; onStored(saved, storedDocument, registration);
      report(`${saved.name} · 서버에 저장했습니다. 다른 PC에서도 같은 서버의 보관함에서 불러올 수 있습니다.`);
    } catch (error) {
      if (!operation.current()) return;
      working = false; retryActions();
      report(`${error.scenario_saved ? '장면 저장 후 CCTV 연결을 마치지 못했습니다.' : '서버 저장을 확인하지 못했습니다.'} ${error.message} 같은 장면 재시도는 동일한 저장 요청을 이어갑니다.`, true);
    }
  }
  async function saveFresh() {
    if (disposed || !opened || working) return;
    if (!canUse()) { report('진행 중인 편집·촬영을 마친 뒤 저장해 주세요.', true); return; }
    hideActions(); working = true; const version = generation;
    try {
      // 문서와 픽셀을 같은 장면에서 확보한다. PNG 인코딩 이후 편집이 달라져도 재시도 본문은 고정한다.
      const document = structuredClone(getDocument());
      const thumbnail = await getThumbnail();
      if (disposed || !opened || generation !== version) return;
      pending = { document, thumbnail, idempotencyKey: win.crypto.randomUUID() };
      working = false; await upload();
    } catch (error) {
      if (disposed || !opened || generation !== version) return;
      working = false; action('fresh').hidden = false;
      if (pending) action('retry').hidden = false;
      report(`저장 장면 준비 실패 · ${error.message}`, true);
    }
  }
  async function save() {
    if (!begin('save')) return;
    if (pending) {
      retryActions(); report('저장을 확인하지 못한 장면이 남아 있습니다. 같은 장면을 재시도하거나 현재 장면을 새로 저장하세요.', true);
    } else await saveFresh();
  }
  function summary(item) {
    const data = item.summary ?? {}, weather = typeof data.weather === 'string' ? data.weather : data.weather?.mode;
    return `${PERIODS[data.period] ?? data.period ?? '시간대 정보 없음'} · ${WEATHER[weather] ?? weather ?? '날씨 정보 없음'} · 객체 ${data.object_count ?? 0}개 · 가상 CCTV ${data.virtual_camera_count ?? 0}개`;
  }
  async function restore(item, button) {
    if (working || disposed || !opened) return;
    if (!canUse()) { report('진행 중인 편집·촬영을 마친 뒤 불러와 주세요.', true); return; }
    const operation = startRequest(); button.disabled = true;
    report(`${item.name} 불러오는 중`);
    try {
      const value = await client.document(item.scenario_id, { signal: operation.signal, sceneFingerprint: fingerprint });
      if (!operation.current()) return;
      if (!canUse()) throw new Error('진행 중인 편집·촬영을 마친 뒤 다시 불러와 주세요.');
      const registration = client.cameraRegistration?.(value) ?? null;
      // modal은 유지한다. 기존 날씨·시간대·가상 CCTV 복원은 busy 상태에서 거부하므로
      // 동기 복원 구간만 조작 잠금을 풀고, 실패하면 목록을 닫기 전까지 다시 잠근다.
      lock(false);
      try { restoreDocument(typeof value === 'string' ? value : JSON.stringify(value), item, registration); }
      catch (error) { lock(true); throw error; }
      const cameras = (typeof value === 'string' ? JSON.parse(value) : value).virtual_cameras;
      const confirmed = new Set(registration?.camera_ids ?? []);
      const missing = cameras.filter(camera => !confirmed.has(camera.id)).length;
      working = false; end();
      onStatus(`${item.name}을 불러왔습니다. 불러온 배치부터 새 편집 이력을 시작합니다.${missing
        ? ` 가상 CCTV ${missing}대는 서버 등록을 확인하지 못했습니다. 사진을 등록하려면 현재 장면을 서버에 새로 저장하세요.` : ''}`, 'ready');
    } catch (error) {
      if (!operation.current()) return;
      working = false; button.disabled = false;
      report(error.sceneApplied ? `장면은 변경됐으나 화면 갱신에 실패했습니다. ${error.message}`
        : `불러오기 실패 · ${error.message} 현재 장면은 유지합니다.`, true);
    }
  }
  async function remove(item, node) {
    if (working || disposed || !opened || (!node?.isConnected && !deletionKeys.has(item.scenario_id))) return;
    if (!canUse()) { report('진행 중인 편집·촬영을 마친 뒤 삭제해 주세요.', true); return; }
    if (!win.confirm(`${item.name} 시나리오를 삭제할까요?\n이 시나리오의 가상 CCTV·사진·분석 결과가 모두 지워집니다.\n되돌릴 수 없습니다.`)) return;
    if (disposed || !opened || !canUse()) return;
    // 응답을 받지 못한 재시도는 닫았다 다시 열어도 같은 키로 서버 결과를 확인한다.
    if (!deletionKeys.has(item.scenario_id)) deletionKeys.set(item.scenario_id, { item, key: win.crypto.randomUUID() });
    const operation = startRequest(), disabled = new Map();
    deleting = true;
    for (const button of dialog.querySelectorAll('button')) { disabled.set(button, button.disabled); button.disabled = true; }
    report(`${item.name} 삭제 중 · 서버 결과를 확인하고 있습니다.`);
    try {
      await client.remove(item.scenario_id, { idempotencyKey: deletionKeys.get(item.scenario_id).key, signal: operation.signal });
      if (!operation.current()) return;
      deletionKeys.delete(item.scenario_id);
      const url = node?.querySelector('img')?.getAttribute('src');
      if (urls.delete(url)) win.URL.revokeObjectURL(url);
      node?.remove();
      onDeleted(item.scenario_id);
      report(`${item.name} · 서버 시나리오를 삭제했습니다.${list.children.length ? '' : ' 표시할 시나리오가 없습니다.'} GIS에서는 시나리오·카메라 새로고침으로 목록을 갱신하세요.`);
    } catch (error) {
      if (operation.current()) report(`삭제를 확인하지 못했습니다. ${error.message} 목록을 유지합니다. 다시 삭제를 누르면 같은 요청으로 확인합니다.`, true);
    } finally {
      if (operation.current()) {
        deleting = false; working = false; deletionRetry();
        for (const [button, value] of disabled) button.disabled = value;
        // 제거된 버튼에 키보드 포커스를 남기지 않는다.
        if (!node?.isConnected) {
          const next = list.querySelector('[data-action="delete"]') ?? (action('more').hidden ? action('close') : action('more'));
          next.focus();
        }
      }
    }
  }
  function card(item) {
    const node = doc.createElement('article'); node.className = 'scenario-library-card';
    node.dataset.scenarioId = item.scenario_id;
    const image = doc.createElement('img'); image.alt = `${item.name} 저장 장면`; image.loading = 'lazy';
    const info = doc.createElement('div'), title = doc.createElement('h3'), date = doc.createElement('p');
    title.textContent = item.name; date.textContent = item.created_at;
    const details = doc.createElement('p'); details.textContent = summary(item);
    const button = doc.createElement('button'); button.type = 'button'; button.textContent = '불러오기';
    const compatible = item.scene_fingerprint === fingerprint;
    button.disabled = !compatible;
    button.addEventListener('click', () => { void restore(item, button); });
    const removeButton = doc.createElement('button'); removeButton.type = 'button'; removeButton.textContent = '삭제';
    removeButton.dataset.action = 'delete'; removeButton.setAttribute('aria-label', `${item.name} 삭제`);
    removeButton.addEventListener('click', () => { void remove(item, node); });
    const actions = doc.createElement('div'); actions.className = 'scenario-library-actions'; actions.append(button, removeButton);
    info.append(title, date, details, actions);
    if (!compatible) { const warning = doc.createElement('p'); warning.className = 'scenario-library-warning'; warning.textContent = '도로·카메라·차량·고정 환경 자료 버전이 달라 불러올 수 없습니다.'; info.append(warning); }
    node.append(image, info); list.append(node);
    return { image, item };
  }
  async function thumbnails(entries) {
    // 더 보기의 목록 요청과 수명을 분리한다. 앞 페이지의 카드도 닫기 전까지 계속 채운다.
    const controller = new AbortController(), version = generation;
    thumbnailRequests.add(controller);
    const current = () => !disposed && opened && generation === version && !controller.signal.aborted;
    let index = 0;
    const worker = async () => {
      while (index < entries.length && current()) {
        const { image, item } = entries[index++];
        try {
          const blob = await client.thumbnail(item.scenario_id, { signal: controller.signal });
          if (!current()) return;
          if (!image.isConnected) continue;
          const url = win.URL.createObjectURL(blob); urls.add(url); image.src = url;
        } catch { if (current()) image.alt = `${item.name} · 미리보기를 불러오지 못했습니다`; }
      }
    };
    try { await Promise.all([worker(), worker(), worker()]); }
    finally { thumbnailRequests.delete(controller); }
  }
  async function refresh(cursor = null) {
    if (disposed || !opened || working) return;
    const operation = startRequest(); hideActions(); report('서버 시나리오 목록을 불러오고 있습니다.');
    try {
      const result = await client.list({ cursor, signal: operation.signal });
      if (!operation.current()) return;
      if (!cursor) { clearImages(); list.replaceChildren(); }
      const entries = result.items.map(card); nextCursor = result.next_cursor;
      working = false; action('more').hidden = !nextCursor; deletionRetry();
      report(list.children.length ? `저장된 시나리오 ${list.children.length}개 · 미리보기를 확인하고 불러오세요.` : '서버에 저장된 시나리오가 없습니다.');
      if (deletionKeys.size) report(`${message.textContent} 결과를 확인하지 못한 삭제 요청이 있습니다. 삭제 결과 다시 확인을 눌러 주세요.`, true);
      void thumbnails(entries);
    } catch (error) {
      if (!operation.current()) return;
      working = false; retryActions(); deletionRetry(); report(`목록 조회 실패 · ${error.message} 현재 장면은 유지합니다.`, true);
    }
  }
  async function open() { if (begin('list')) await refresh(); }
  listen(action('close'), 'click', () => end());
  listen(dialog, 'cancel', event => { event.preventDefault(); end(); });
  // 네이티브 close 이벤트는 늦게 도착할 수 있다. 이미 다시 연 보관함을 닫지 않는다.
  listen(dialog, 'close', () => { if (!dialog.open) end(); });
  listen(dialog, 'keydown', event => event.stopPropagation());
  listen(action('retry'), 'click', () => { void (mode === 'save' ? upload() : refresh()); });
  listen(action('fresh'), 'click', () => { void saveFresh(); });
  listen(action('more'), 'click', () => { void refresh(nextCursor); });
  return { save, open, isBusy: () => opened, dispose() {
    if (disposed) return; end(true); disposed = true; pending = null; deletionKeys.clear();
    for (const cleanup of cleanups.splice(0)) cleanup(); dialog.remove();
  } };
}
