/* 같은 출처의 GIS에 촬영 탭 상태를 알린다. 계약: src/contracts/capture_executor.schema.json, CONNECT §5.3. */
export const CAPTURE_EXECUTOR_CHANNEL = 'firelane-capture-executor';
export const CAPTURE_EXECUTOR_STATES = Object.freeze(['starting','waiting','running','stopped','error']);
export const isExecutorIdentifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const activeStates = new Set(['starting','waiting','running']);
const statePriority = {running:0,waiting:1,starting:2};
const same = (left,right) => left?.scenarioId === right?.scenarioId && left?.executorTabId === right?.executorTabId;
const duplicate = () => new Error('같은 시나리오·촬영 탭의 3D가 이미 연결돼 있습니다. 기존 탭을 사용하거나 다른 탭 ID로 수동 연결하세요.');

export function readExecutorMessage(value) {
  if (!value || value.version !== 1 || !isExecutorIdentifier(value.scenario_id)
      || !isExecutorIdentifier(value.executor_tab_id)) return null;
  const keys = ['version','type','scenario_id','executor_tab_id'];
  if (value.type === 'status') {
    if (!isExecutorIdentifier(value.instance_id) || !CAPTURE_EXECUTOR_STATES.includes(value.state)
        || value.message !== undefined && (typeof value.message !== 'string' || !value.message.length || value.message.length > 1000)) return null;
    keys.push('instance_id','state','message');
  } else if (value.type !== 'probe') return null;
  return Object.keys(value).every(key=>keys.includes(key)) ? value : null;
}

export function readExecutorLocation(url) {
  const query = new URL(url).searchParams;
  const values = ['scenario_id','executor_tab_id'].map(key=>query.getAll(key));
  if (values.every(items=>items.length === 0)) return null;
  if (values.some(items=>items.length !== 1 || !isExecutorIdentifier(items[0]))) {
    throw new Error('자동 연결 주소의 시나리오 ID·촬영 탭 ID가 없거나 올바르지 않습니다. 수동 설정으로 연결해 주세요.');
  }
  return {scenarioId:values[0][0],executorTabId:values[1][0]};
}

export function createCaptureExecutor({connection,loadScenario,onStatus=()=>{},Channel=globalThis.BroadcastChannel,
  uuid=()=>crypto.randomUUID(),schedule=setTimeout,cancel=clearTimeout,heartbeatMs=2000,probeMs=300}={}) {
  const instanceId = uuid();
  if (!isExecutorIdentifier(instanceId)) throw new Error('촬영 탭 식별자를 만들지 못했습니다.');
  let channel = null, context = null, state = 'stopped', timer = null, claim = null, disposed = false, attempted = false;
  let automatic = false;
  let duplicateTimer = null, yielding = false;
  const candidates = new Map();
  try { if (typeof Channel === 'function') channel = new Channel(CAPTURE_EXECUTOR_CHANNEL); } catch { /* 수동 연결 유지 */ }
  const getContext = () => ({scenarioId:connection.getScenarioId(),executorTabId:connection.getExecutorTabId()});
  const validContext = value => isExecutorIdentifier(value?.scenarioId) && isExecutorIdentifier(value?.executorTabId);
  const preferred = (peerState,peerId) => activeStates.has(peerState)
    && (statePriority[peerState] < statePriority[state] || peerState === state && peerId < instanceId);
  function clearDuplicateCheck() {
    if (duplicateTimer !== null) cancel(duplicateTimer);
    duplicateTimer = null; candidates.clear();
  }
  function send(type) {
    if (!channel || !validContext(context)) return;
    const message = {version:1,type,scenario_id:context.scenarioId,executor_tab_id:context.executorTabId};
    if (type === 'status') Object.assign(message,{instance_id:instanceId,state});
    try { channel.postMessage(message); } catch { /* 화면·촬영 실행과 채널의 수명은 별개다. */ }
  }
  function heartbeat() {
    timer = null;
    if (disposed || !channel || !activeStates.has(state)) return;
    send('status'); timer = schedule(heartbeat,heartbeatMs);
  }
  function announce(next) {
    state = next;
    if (timer !== null) cancel(timer);
    timer = null; send('status');
    if (!disposed && channel && activeStates.has(state)) timer = schedule(heartbeat,heartbeatMs);
  }
  function contextChanged() {
    const next = getContext();
    if (same(context,next)) return;
    clearDuplicateCheck();
    automatic = false;
    claim?.abort(new Error('시나리오·촬영 탭이 바뀌어 자동 연결을 중지했습니다.'));
    if (validContext(context)) announce('stopped');
    context = validContext(next) ? next : null;
    state = 'stopped';
  }
  function update(snapshot = {}) {
    if (disposed) return;
    contextChanged();
    const next = snapshot.status === 'error' ? 'error' : snapshot.active
      ? snapshot.status === 'running' || snapshot.status === 'stopping' ? 'running' : 'waiting' : 'stopped';
    const changed = state !== next;
    announce(next);
    // 같은 대기 상태의 조회·heartbeat가 차량 편집 등의 안내를 계속 덮지 않는다.
    if (changed) {
      const fallback = {waiting:'GIS 촬영 요청을 기다리고 있습니다.',running:'GIS 촬영·분석을 진행하고 있습니다.',
        stopped:'GIS 촬영 요청 연결을 중지했습니다.',error:'자동 촬영 연결에 실패했습니다. 수동 설정을 확인해 주세요.'};
      const note = automatic && ['waiting','running'].includes(next) ? ' · 사전 기대 결과 미설정' : '';
      onStatus(`${snapshot.message || fallback[next]}${note}`,next === 'error' ? 'error' : undefined);
    }
    if (next === 'stopped' || next === 'error') { automatic = false; clearDuplicateCheck(); }
  }
  function receive(event) {
    const message = readExecutorMessage(event?.data);
    if (disposed || !message || !same(context,{scenarioId:message.scenario_id,executorTabId:message.executor_tab_id})) return;
    if (message.type === 'probe') { send('status'); return; }
    if (message.instance_id === instanceId) return;
    if (duplicateTimer !== null) candidates.set(message.instance_id,message.state);
    if (!activeStates.has(message.state)) return;
    // 촬영 중인 탭을 보존한다. 같은 상태의 중복만 ID 순서로 결정한다.
    if (!preferred(message.state,message.instance_id)) return;
    if (state === 'starting') {
      claim?.abort(duplicate());
    } else if ((state === 'waiting' || state === 'running') && duplicateTimer === null && !yielding) {
      candidates.set(message.instance_id,message.state);
      duplicateTimer = schedule(()=>{
        duplicateTimer = null;
        const shouldYield = [...candidates].some(([id,peerState])=>preferred(peerState,id));
        candidates.clear();
        if (disposed || !['waiting','running'].includes(state) || !shouldYield) return;
        yielding = true;
        const owner = context;
        const report = message => { if (!disposed && same(owner,context)) connection.update({active:false,status:'error',message}); };
        void connection.stop().then(()=>report(duplicate().message))
          .catch(()=>report('중복 촬영 탭의 연결 중지를 확인하지 못했습니다. 이 탭을 닫아 주세요.'))
          .finally(()=>{yielding = false;});
      },probeMs);
      // 늦은 running 뒤 waiting·종료 응답까지 받은 뒤 판단해 양쪽 탭의 동시 양보를 막는다.
      send('probe');
    }
  }
  channel?.addEventListener('message',receive);
  async function startFromUrl(url) {
    if (disposed || attempted) return;
    attempted = true;
    let requested;
    try {
      requested = readExecutorLocation(url);
      if (!requested) {
        connection.update({active:false,status:'stopped',message:'자동 연결 주소가 없어 수동 모드입니다. 시나리오·촬영 탭을 확인한 뒤 요청 대기를 시작하세요.'});
        return;
      }
      if (!channel) throw new Error('브라우저의 탭 연결 기능을 사용할 수 없습니다. 시나리오를 불러온 뒤 수동으로 요청 대기를 시작하세요.');
      context = requested;
      automatic = true;
      claim = new AbortController();
      onStatus('자동 촬영 연결 · 서버 시나리오를 준비하고 있습니다.');
      announce('starting'); send('probe');
      const result = await connection.startAutomatic(requested, async signal => {
        const combined = AbortSignal.any([signal,claim.signal]);
        await new Promise((resolve,reject)=>{
          let wait = null;
          const aborted = () => { if(wait !== null)cancel(wait); reject(combined.reason); };
          if (combined.aborted) { aborted(); return; }
          combined.addEventListener('abort',aborted,{once:true});
          wait = schedule(()=>{combined.removeEventListener('abort',aborted);resolve();},probeMs);
        });
        if (combined.aborted) throw combined.reason;
        await loadScenario(requested.scenarioId,{signal:combined});
        if (combined.aborted || disposed) throw combined.reason || new Error('촬영 탭이 종료됐습니다.');
      });
      if (!disposed && result) update(result);
    } catch (error) {
      if (!disposed) {
        automatic = false;
        connection.update({active:false,status:'error',message:error?.message || '자동 연결에 실패했습니다. 수동으로 연결해 주세요.'});
        onStatus(error?.message || '자동 연결에 실패했습니다. 수동으로 연결해 주세요.','error');
        announce('error');
      }
    } finally { claim = null; }
  }
  return {startFromUrl,update,contextChanged,dispose() {
    if (disposed) return;
    clearDuplicateCheck();
    claim?.abort(new Error('촬영 탭이 종료됐습니다.'));
    announce('stopped'); disposed = true;
    channel?.removeEventListener('message',receive);
    try { channel?.close(); } catch { /* 이미 닫힌 채널 */ }
    channel = null;
  }};
}
