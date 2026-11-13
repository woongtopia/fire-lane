/* 시나리오 파일과 대표 이미지를 simulation 공통 API에 보관한다. 토큰은 요청할 때만 읽는다. */
import { normalizeAnalysisApiBase } from '../cctv/analysis-api.js';
import { MAX_SCENARIO_BYTES, readScenario } from './scenario-session.js';
import { TIME_PERIODS } from '../lighting/time-of-day.js';
import { WEATHER_MODES } from '../weather/weather.js';

export const MAX_SCENARIO_THUMBNAIL_BYTES = 512 * 1024;
const MAX_THUMBNAIL_SIDE = 640;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 256
  && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value) && !['.', '..'].includes(value);
const encoded = value => new TextEncoder().encode(value);
const hash = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
  value => value.toString(16).padStart(2, '0')).join('');

export class ScenarioApiError extends Error {
  constructor(code, message, httpStatus = null) {
    super(message); this.name = 'ScenarioApiError'; this.code = code; this.http_status = httpStatus;
  }
}
const invalid = message => { throw new ScenarioApiError('invalid_response', message); };
const inputError = message => { throw new ScenarioApiError('invalid_input', message); };
const stopped = () => new ScenarioApiError('aborted', '시나리오 요청을 중단했습니다. 이미 전송한 저장·삭제의 취소를 뜻하지 않습니다.');

function checkDocument(value) {
  if (!object(value) || !/^[a-f0-9]{64}$/.test(value.scene_fingerprint ?? '')) inputError('시나리오 자료의 버전을 확인해 주세요.');
  try {
    const text = JSON.stringify(value, (_key, item) => {
      if (typeof item === 'number' && !Number.isFinite(item)) throw new Error('invalid number');
      return item;
    });
    return readScenario(text, value.scene_fingerprint);
  } catch { inputError('지원하는 2MiB 이하의 시나리오 JSON과 촬영 조건을 확인해 주세요.'); }
}

async function checkThumbnail(blob) {
  if (!(blob instanceof Blob) || blob.type !== 'image/png' || !blob.size || blob.size > MAX_SCENARIO_THUMBNAIL_BYTES) {
    inputError('대표 이미지는 512KiB 이하의 PNG여야 합니다.');
  }
  const header = new Uint8Array(await blob.slice(0, 33).arrayBuffer());
  if (header.length < 33 || [137, 80, 78, 71, 13, 10, 26, 10].some((value, index) => header[index] !== value)
      || new TextDecoder().decode(header.slice(12, 16)) !== 'IHDR') inputError('대표 PNG 이미지의 형식을 확인해 주세요.');
  const view = new DataView(header.buffer), width = view.getUint32(16), height = view.getUint32(20);
  if (view.getUint32(8) !== 13) inputError('대표 PNG 이미지의 헤더를 확인해 주세요.');
  if (!width || !height || width > MAX_THUMBNAIL_SIDE || height > MAX_THUMBNAIL_SIDE) {
    inputError('대표 이미지의 가로·세로는 각각 640px 이하여야 합니다.');
  }
  return blob;
}

function checkItem(item) {
  if (!object(item) || !identifier(item.scenario_id) || typeof item.name !== 'string' || !item.name.trim()
      || item.name.length > 256 || /[\u0000-\u001f\u007f]/.test(item.name)
      || typeof item.created_at !== 'string' || item.created_at.length > 40 || !item.created_at.includes('T')
      || !Number.isFinite(Date.parse(item.created_at)) || !/^[a-f0-9]{64}$/.test(item.scene_fingerprint ?? '')
      || !object(item.summary) || ![item.summary.object_count, item.summary.virtual_camera_count]
        .every(count => Number.isSafeInteger(count) && count >= 0 && count <= 1000)
      || !TIME_PERIODS.includes(item.summary.period)
      || !Object.values(WEATHER_MODES).includes(item.summary.weather)) {
    invalid('시나리오 목록의 이름·ID·장면 요약을 확인할 수 없습니다.');
  }
  const path = `/api/v1/scenarios/${encodeURIComponent(item.scenario_id)}`;
  if (item.content_path !== `${path}/content` || item.thumbnail_path !== `${path}/thumbnail`) {
    invalid('시나리오 파일과 대표 이미지의 연결이 올바르지 않습니다.');
  }
  return { scenario_id: item.scenario_id, name: item.name, created_at: item.created_at, scene_fingerprint: item.scene_fingerprint,
    summary: { object_count: item.summary.object_count, virtual_camera_count: item.summary.virtual_camera_count,
      period: item.summary.period, weather: item.summary.weather }, content_path: item.content_path, thumbnail_path: item.thumbnail_path };
}

function checkDeletion(value, scenarioId) {
  const counts = ['virtual_cameras', 'photos', 'analysis_jobs', 'analysis_results', 'objects'];
  if (!object(value) || value.scenario_id !== scenarioId || !identifier(value.name)
      || typeof value.deleted_at !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value.deleted_at)
      || !Number.isFinite(Date.parse(value.deleted_at)) || !object(value.deleted)
      || !counts.every(key => Number.isSafeInteger(value.deleted[key]) && value.deleted[key] >= 0)
      || !Array.isArray(value.changed_roads)
      || !value.changed_roads.every(road => object(road) && identifier(road.road_segment_id)
        && identifier(road.vehicle_profile_id) && Number.isSafeInteger(road.version) && road.version >= 0)
      || new Set(value.changed_roads.map(road => JSON.stringify([road.road_segment_id, road.vehicle_profile_id]))).size
        !== value.changed_roads.length) {
    invalid('시나리오 삭제 응답의 ID·시각·삭제 건수·도로 버전을 확인할 수 없습니다. 같은 요청으로 다시 확인해 주세요.');
  }
  return value;
}

const CAMERA_FIELDS = ['camera_id', 'display_number', 'longitude', 'latitude', 'heading_deg', 'road_segment_id'];
function checkVirtualCameras(document, getVirtualCameras) {
  if (!getVirtualCameras) return [];
  let values;
  try { values = getVirtualCameras(structuredClone(document)); }
  catch { inputError('가상 CCTV의 위치·방향·연결 도로를 준비하지 못했습니다. 장면 자료를 확인해 주세요.'); }
  if (!Array.isArray(values) || values.length !== document.virtual_cameras.length || values.length > 1000) {
    inputError('저장할 모든 가상 CCTV의 등록 정보가 필요합니다.');
  }
  const ids = new Set(), numbers = new Set();
  const cameras = values.map(value => {
    if (!object(value) || Object.keys(value).length !== CAMERA_FIELDS.length
        || !CAMERA_FIELDS.every(name => Object.hasOwn(value, name))
        || typeof value.camera_id !== 'string' || !/^virtual-cctv-[A-Za-z0-9_.-]{1,128}-[1-9][0-9]{0,5}$/.test(value.camera_id)
        || !Number.isSafeInteger(value.display_number) || value.display_number < 1 || value.display_number > 999999
        || !Number.isFinite(value.longitude) || value.longitude < -180 || value.longitude > 180
        || !Number.isFinite(value.latitude) || value.latitude < -90 || value.latitude > 90
        || !Number.isFinite(value.heading_deg) || value.heading_deg < 0 || value.heading_deg >= 360
        || !(value.road_segment_id === null || (identifier(value.road_segment_id) && value.road_segment_id.length <= 255))
        || ids.has(value.camera_id) || numbers.has(value.display_number)) {
      inputError('가상 CCTV의 ID·표시 번호·위경도·방향·연결 도로를 확인해 주세요.');
    }
    const record = document.virtual_cameras.find(camera => camera?.id === value.camera_id);
    if (!record || record.display_number !== value.display_number || record.heading_deg !== value.heading_deg) {
      inputError('가상 CCTV 등록 정보가 저장할 장면과 다릅니다.');
    }
    ids.add(value.camera_id); numbers.add(value.display_number);
    return Object.fromEntries(CAMERA_FIELDS.map(name => [name, value[name]]));
  });
  return cameras.sort((a, b) => a.display_number - b.display_number);
}

function checkVirtualCameraResponse(value, scenarioId, camera) {
  if (!object(value) || Object.keys(value).length !== CAMERA_FIELDS.length + 3
      || value.scenario_id !== scenarioId || value.display_name !== `가상 CCTV ${camera.display_number}`
      || !CAMERA_FIELDS.every(name => value[name] === camera[name])
      || typeof value.created_at !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value.created_at)
      || !Number.isFinite(Date.parse(value.created_at))) {
    invalid('가상 CCTV 등록 응답의 시나리오·위치·방향·연결 도로가 요청과 다릅니다.');
  }
}

async function boundedBytes(response, limit, signal) {
  const declared = response.headers.get('Content-Length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    void response.body?.cancel().catch(() => {});
    invalid('시나리오 API 응답 크기가 허용 범위를 넘었습니다.');
  }
  if (!response.body?.getReader) invalid('시나리오 API 응답을 읽지 못했습니다.');
  const reader = response.body.getReader(), chunks = [];
  let length = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      if (signal.aborted) throw stopped();
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) { cancel(); invalid('시나리오 API 응답 크기가 허용 범위를 넘었습니다.'); }
      chunks.push(value);
    }
    if (signal.aborted) throw stopped();
    const bytes = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
  } finally { signal.removeEventListener('abort', cancel); reader.releaseLock(); }
}

function httpError(status, data, token, session = false, method = 'GET') {
  const messages = {
    401: session ? '로그인이 필요합니다. 팀 사이트에 다시 로그인한 뒤 같은 요청을 재시도해 주세요.'
      : '접속 토큰이 없거나 만료됐습니다. 토큰을 다시 입력해 주세요.',
    403: 'simulation 시나리오에 접근할 권한이 없습니다.',
    404: '시나리오 API 또는 요청한 시나리오를 찾지 못했습니다.',
    409: '시나리오 저장 요청이 충돌했습니다. 저장 목록과 재시도 조건을 확인해 주세요.',
    413: '시나리오 또는 대표 이미지가 서버 저장 한도를 넘었습니다.',
    422: '서버에서 시나리오 내용을 확인하지 못했습니다. 장면 자료와 대표 이미지를 확인해 주세요.',
    429: '서버에 요청이 많습니다. 잠시 후 같은 요청으로 다시 시도해 주세요.',
    503: '시나리오 저장·조회 서비스를 사용할 수 없습니다. 서버 준비 상태를 확인해 주세요.',
  };
  const code = typeof data?.error?.code === 'string' && /^[a-z_]{1,64}$/.test(data.error.code)
    && (!token || !data.error.code.includes(token)) ? data.error.code : 'http_error';
  const deletionMessages = {
    job_not_ready: '이 시나리오의 촬영 또는 분석이 진행 중입니다. 촬영을 중지하거나 작업이 끝난 뒤 다시 삭제해 주세요.',
    policy_unresolved: '경로 또는 관제 판단 이력이 이 시나리오의 근거를 참조하고 있어 삭제할 수 없습니다.',
    idempotency_conflict: '시나리오 삭제 요청 키가 충돌했습니다. 목록과 이전 삭제 요청을 확인해 주세요.',
  };
  const deletionMessage = method === 'DELETE' && status === 409 ? (Object.hasOwn(deletionMessages, code)
    ? deletionMessages[code] : '시나리오 삭제 요청이 충돌했습니다. 목록과 진행 중인 작업을 확인해 주세요.') : null;
  return new ScenarioApiError(code, deletionMessage || messages[status] || `시나리오 API 요청이 실패했습니다 (HTTP ${status}).`, status);
}

/** 동일 키·내용은 multipart 바이트까지 동일하다. 토큰이나 서버 응답 경로는 본문에 포함하지 않는다. */
async function multipart(documentText, thumbnail, key) {
  const documentHash = await hash(encoded(documentText)), thumbnailBytes = new Uint8Array(await thumbnail.arrayBuffer());
  const fingerprint = await hash(encoded(`${documentHash}:${await hash(thumbnailBytes)}`));
  const boundary = `----firelane-scenario${(await hash(encoded(`${key}:${fingerprint}`))).slice(0, 48)}`;
  const body = new Blob([
    `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="scenario.json"\r\nContent-Type: application/json\r\n\r\n`,
    documentText, `\r\n--${boundary}\r\nContent-Disposition: form-data; name="thumbnail"; filename="thumbnail.png"\r\nContent-Type: image/png\r\n\r\n`,
    thumbnailBytes, `\r\n--${boundary}--\r\n`,
  ], { type: `multipart/form-data; boundary=${boundary}` });
  return { body, fingerprint };
}

export function createScenarioClient({ getConnection, getVirtualCameras = null, fetcher = fetch, requestTimeoutMs = 15000,
  pageUrl = globalThis.location?.href } = {}) {
  if (typeof getConnection !== 'function' || typeof fetcher !== 'function' || !Number.isFinite(requestTimeoutMs)
      || requestTimeoutMs <= 0 || requestTimeoutMs > 60000
      || (getVirtualCameras !== null && typeof getVirtualCameras !== 'function')) inputError('시나리오 API 연결 설정을 확인해 주세요.');
  let disposed = false;
  const pending = new Set(), saves = new Map(), deletedScenarios = new Set();
  const deletionKey = (base, scenarioId) => JSON.stringify([base, scenarioId]);
  let cameraRegistrations = new WeakMap();
  function rememberCameras(result, conn, scenarioId, cameraIds) {
    // 조회·저장 결과에만 연결하는 세션 증거다. 장면 JSON이나 파일에는 넣지 않는다.
    cameraRegistrations.set(result, { content: JSON.stringify(result),
      value: { scenario_id: scenarioId, api_base: conn.base, camera_ids: [...cameraIds] } });
    return result;
  }
  function connection() {
    if (disposed) throw new ScenarioApiError('disposed', '시나리오 연결이 종료됐습니다.');
    let value;
    try { value = getConnection(); } catch { inputError('공통 API의 접속 설정을 확인해 주세요.'); }
    if (!object(value)) inputError('공통 API의 접속 설정을 확인해 주세요.');
    const session = value.token === undefined || value.token === null || value.token === '';
    const base = normalizeAnalysisApiBase(value.apiBase, pageUrl);
    if (session) {
      let pageOrigin = null;
      try { pageOrigin = new URL(pageUrl).origin; } catch { pageOrigin = null; }
      if (new URL(base).origin !== pageOrigin) {
        inputError('다른 주소의 API는 로그인 세션을 쓸 수 없습니다. 현재 화면과 같은 주소의 /api/v1을 사용해 주세요.');
      }
    } else if (typeof value.token !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(value.token)) {
      inputError('시나리오 저장·조회에 사용할 접속 토큰을 입력해 주세요.');
    }
    return { base, token: session ? '' : value.token, session };
  }
  async function exchange(conn, path, { signal, method = 'GET', body, key, expectedStatus = 200, image = false } = {}) {
    if (signal?.aborted) throw stopped();
    if (disposed) throw new ScenarioApiError('disposed', '시나리오 연결이 종료됐습니다.');
    const controller = new AbortController(), deadline = new AbortController();
    const combined = AbortSignal.any([controller.signal, deadline.signal, ...(signal ? [signal] : [])]);
    pending.add(controller);
    let rejectAbort;
    const aborted = new Promise((_, reject) => {
      rejectAbort = () => reject(deadline.signal.aborted
        ? new ScenarioApiError('request_timeout', '서버 응답 대기 시간이 지났습니다. 저장·삭제 요청은 같은 키로 다시 시도해 주세요.') : stopped());
      combined.addEventListener('abort', rejectAbort, { once: true });
    });
    const timeout = setTimeout(() => deadline.abort(), requestTimeoutMs);
    const work = (async () => {
      const headers = { ...(conn.session ? {} : { Authorization: `Bearer ${conn.token}` }), 'X-Dataset-Id': 'simulation',
        ...(key ? { 'Idempotency-Key': key } : {}) };
      let response;
      try {
        response = await fetcher(new Request(`${conn.base}${path}`, { method, body, headers,
          credentials: conn.session ? 'same-origin' : 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' }), { signal: combined });
      } catch { throw new ScenarioApiError('connection_failed', '시나리오 API에 연결하지 못했습니다. 접속 주소와 서버 실행 상태를 확인해 주세요.'); }
      if (combined.aborted) { void response?.body?.cancel().catch(() => {}); throw stopped(); }
      if (!response || !Number.isInteger(response.status) || response.redirected || !response.headers) invalid('시나리오 API 응답 주소 또는 형식을 확인할 수 없습니다.');
      const mediaType = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
      const accepted = (Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus]).includes(response.status);
      const bytes = await boundedBytes(response, image && accepted ? MAX_SCENARIO_THUMBNAIL_BYTES : MAX_SCENARIO_BYTES, combined);
      if (!accepted) {
        let data; try { data = JSON.parse(new TextDecoder().decode(bytes)); } catch { /* 서버 원문·인증 정보는 오류 화면에 옮기지 않는다. */ }
        throw httpError(response.status, data, conn.token, conn.session, method);
      }
      if (image) {
        if (mediaType !== 'image/png') invalid('대표 이미지가 PNG 응답이 아닙니다.');
        try { return await checkThumbnail(new Blob([bytes], { type: 'image/png' })); }
        catch { invalid('저장된 대표 이미지의 형식·크기가 올바르지 않습니다.'); }
      }
      if (mediaType !== 'application/json') invalid('시나리오 API가 JSON 응답을 반환하지 않았습니다.');
      try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
      catch { invalid('시나리오 API JSON을 읽을 수 없습니다.'); }
    })();
    try { return await Promise.race([work, aborted]); }
    finally { clearTimeout(timeout); combined.removeEventListener('abort', rejectAbort); pending.delete(controller); }
  }
  const resourcePath = (scenarioId, suffix = '') => {
    if (!identifier(scenarioId)) inputError('시나리오 ID를 확인해 주세요.');
    return `/scenarios/${encodeURIComponent(scenarioId)}${suffix ? `/${suffix}` : ''}`;
  };
  async function registerCameras(conn, scenarioId, cameras, signal, completed = new Set()) {
    if (signal?.aborted) throw stopped();
    if (disposed) throw new ScenarioApiError('disposed', '시나리오 연결이 종료됐습니다.');
    for (const camera of cameras) {
      if (signal?.aborted) throw stopped();
      if (completed.has(camera.camera_id)) continue;
      const text = JSON.stringify(camera);
      // 같은 저장의 카메라 등록 재시도는 같은 요청 키를 사용한다.
      const key = `virtual-camera-${await hash(encoded(`${scenarioId}:${text}`))}`;
      const response = await exchange(conn, resourcePath(scenarioId, 'virtual-cameras'), {
        method: 'POST', body: new Blob([text], { type: 'application/json' }), key,
        expectedStatus: [200, 201], signal,
      });
      checkVirtualCameraResponse(response, scenarioId, camera);
      completed.add(camera.camera_id);
    }
  }
  async function verifyCameras(conn, scenarioId, cameras, signal) {
    if (!cameras.length) return [];
    const result = await exchange(conn, resourcePath(scenarioId, 'virtual-cameras'), { signal });
    if (!object(result) || !Array.isArray(result.items) || result.items.length > 1000 || result.next_cursor !== null) {
      invalid('시나리오의 가상 CCTV 목록을 확인할 수 없습니다.');
    }
    const expected = new Map(cameras.map(camera => [camera.camera_id, camera])), seen = new Set();
    for (const value of result.items) {
      const camera = expected.get(value?.camera_id);
      if (!camera || seen.has(value.camera_id)) invalid('시나리오의 가상 CCTV 목록이 저장 장면과 다릅니다.');
      checkVirtualCameraResponse(value, scenarioId, camera);
      seen.add(value.camera_id);
    }
    // 미등록 카메라도 장면으로는 볼 수 있다. 등록은 저장(create)의 쓰기 흐름에서만 한다.
    return [...seen];
  }
  return {
    cameraRegistration(result) {
      const proof = !disposed && object(result) ? cameraRegistrations.get(result) : null;
      if (!proof || deletedScenarios.has(deletionKey(proof.value.api_base, proof.value.scenario_id))) return null;
      try {
        // 반환 문서를 편집해도 기존 등록 확인을 그 새 위치·방향에 붙이지 않는다.
        return proof.content === JSON.stringify(result) ? structuredClone(proof.value) : null;
      } catch { return null; }
    },
    async create({ document, thumbnail, idempotencyKey } = {}, { signal } = {}) {
      if (signal?.aborted) throw stopped();
      if (typeof idempotencyKey !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) inputError('시나리오 저장 요청의 재전송 키를 확인해 주세요.');
      const value = checkDocument(document), text = JSON.stringify(value), conn = connection();
      // PNG 인코딩이나 전송을 기다리기 전에 같은 저장 장면의 등록 입력을 고정·검사한다.
      const cameras = checkVirtualCameras(value, getVirtualCameras);
      if (encoded(text).length > MAX_SCENARIO_BYTES) inputError('시나리오 JSON은 2MiB 이하여야 합니다.');
      const { body, fingerprint } = await multipart(text, await checkThumbnail(thumbnail), idempotencyKey);
      const signature = `${fingerprint}:${JSON.stringify(cameras)}`;
      const cacheKey = `${conn.base}:${idempotencyKey}`, previous = saves.get(cacheKey);
      if (previous && previous.signature !== signature) inputError('같은 저장 요청 키로 다른 장면·대표 이미지·CCTV 등록 정보를 보낼 수 없습니다.');
      const saving = previous ?? { signature, item: null, completed: new Set(), done: false };
      saves.set(cacheKey, saving);
      if (!saving.item) {
        const item = checkItem(await exchange(conn, '/scenarios', { method: 'POST', body, key: idempotencyKey, expectedStatus: 201, signal }));
        if (item.scene_fingerprint !== value.scene_fingerprint || item.summary.object_count !== value.placements.length
            || item.summary.virtual_camera_count !== value.virtual_cameras.length || item.summary.period !== value.environment.period
            || item.summary.weather !== value.environment.weather?.weather?.mode) invalid('저장 응답의 장면 요약이 보낸 시나리오와 다릅니다.');
        saving.item = item;
      }
      if (deletedScenarios.has(deletionKey(conn.base, saving.item.scenario_id))) {
        inputError('이미 삭제한 시나리오의 저장 요청입니다. 현재 장면을 새 요청으로 저장해 주세요.');
      }
      try { await registerCameras(conn, saving.item.scenario_id, cameras, signal, saving.completed); }
      catch (error) {
        error.scenario_saved = true;
        error.message = `${saving.item.name}의 장면은 저장됐지만 가상 CCTV 등록 ${saving.completed.size}/${cameras.length}개를 확인했습니다. ${error.message}`;
        throw error;
      }
      saving.done = true;
      // 부분 등록의 서버 ID는 보존한다. 완료된 오래된 요청만 정리한다.
      for (const [key, saved] of saves) {
        if (saves.size <= 32) break;
        if (saved.done) saves.delete(key);
      }
      return rememberCameras(structuredClone(saving.item), conn, saving.item.scenario_id, saving.completed);
    },
    async list({ cursor, signal } = {}) {
      if (cursor !== undefined && cursor !== null && (!identifier(cursor) || cursor.length > 256)) inputError('시나리오 목록의 다음 페이지 값을 확인해 주세요.');
      const query = cursor ? `?${new URLSearchParams({ cursor })}` : '';
      const result = await exchange(connection(), `/scenarios${query}`, { signal });
      if (!object(result) || !Array.isArray(result.items) || result.items.length > 100
          || !(result.next_cursor === null || identifier(result.next_cursor))) invalid('시나리오 목록의 페이지 정보를 확인할 수 없습니다.');
      const items = result.items.map(checkItem);
      if (new Set(items.map(item => item.scenario_id)).size !== items.length) invalid('시나리오 목록에 같은 ID가 중복되어 있습니다.');
      return { items, next_cursor: result.next_cursor };
    },
    async remove(scenarioId, { idempotencyKey, signal } = {}) {
      if (signal?.aborted) throw stopped();
      if (typeof idempotencyKey !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(idempotencyKey)) {
        inputError('시나리오 삭제 요청의 재전송 키를 확인해 주세요.');
      }
      const path = resourcePath(scenarioId), conn = connection();
      const value = checkDeletion(await exchange(conn, path, { method: 'DELETE', key: idempotencyKey, signal }), scenarioId);
      // 같은 서버의 삭제된 ID에 저장 캐시나 기존 등록 증거를 다시 붙이지 않는다.
      // 삭제 요청 자체는 같은 키로 재전송해 서버의 확정 응답을 다시 받을 수 있다.
      deletedScenarios.add(deletionKey(conn.base, scenarioId));
      return value;
    },
    async document(scenarioId, { signal, sceneFingerprint } = {}) {
      if (sceneFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(sceneFingerprint)) inputError('불러올 장면 자료의 버전을 확인해 주세요.');
      const path = resourcePath(scenarioId, 'content');
      const conn = connection(), value = await exchange(conn, path, { signal });
      let document;
      try { document = checkDocument(value); }
      catch (error) {
        if (error.code === 'invalid_input') invalid('저장된 시나리오 JSON의 형식·자료 버전이 올바르지 않습니다.');
        throw error;
      }
      if (sceneFingerprint !== undefined && document.scene_fingerprint !== sceneFingerprint) {
        invalid('저장된 시나리오의 자료 버전이 현재 장면과 다릅니다.');
      }
      const cameras = checkVirtualCameras(document, getVirtualCameras);
      const confirmed = await verifyCameras(conn, scenarioId, cameras, signal);
      return rememberCameras(document, conn, scenarioId, confirmed);
    },
    thumbnail(scenarioId, { signal } = {}) {
      return exchange(connection(), resourcePath(scenarioId, 'thumbnail'), { image: true, signal });
    },
    dispose() { disposed = true; for (const controller of pending) controller.abort(); pending.clear(); saves.clear(); deletedScenarios.clear(); cameraRegistrations = new WeakMap(); },
  };
}
