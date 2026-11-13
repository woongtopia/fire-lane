import test from 'node:test';
import assert from 'node:assert/strict';
import { createScenarioClient, MAX_SCENARIO_THUMBNAIL_BYTES } from './scenario-api.js';
import { scenarioDocument, MAX_SCENARIO_BYTES } from './scenario-session.js';

const fingerprint = 'a'.repeat(64);
const document = () => scenarioDocument({ placements: [{ id: 'box-1' }], virtual_cameras: [], faults: [],
  environment: { period: 'day', weather: { weather: { mode: 'clear', strength: 0 } } },
  view: {}, selection: {}, panels: {} }, fingerprint, new Date('2026-10-29T02:00:00Z'));
const item = (id = 'scenario-1') => ({ scenario_id: id, name: '시나리오 1', created_at: '2026-10-29T02:00:00+00:00',
  scene_fingerprint: fingerprint, summary: { object_count: 1, virtual_camera_count: 0, period: 'day', weather: 'clear' },
  content_path: `/api/v1/scenarios/${id}/content`, thumbnail_path: `/api/v1/scenarios/${id}/thumbnail` });
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const image = () => new Blob([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4fQAAAAASUVORK5CYII=', 'base64')], { type: 'image/png' });
const input = (key = 'save-1') => ({ document: document(), thumbnail: image(), idempotencyKey: key });
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(fetcher, requestTimeoutMs = 15000, options = {}) {
  let token = 'original-secret'; const calls = [];
  const client = createScenarioClient({ requestTimeoutMs,
    getConnection: () => ({ apiBase: 'https://team.example/api/v1', token }),
    fetcher: async (request, options) => { calls.push(request.clone()); return fetcher(request, options, calls.length); },
    ...options,
  });
  return { client, calls, token: value => { token = value; } };
}

test('create sends simulation multipart with document and thumbnail and returns the server-generated name', async () => {
  let form;
  const f = fixture(async request => { form = await request.formData(); return json(item(), 201); });
  const result = await f.client.create(input());
  assert.equal(result.name, '시나리오 1'); assert.equal(result.scenario_id, 'scenario-1');
  assert.equal(f.calls[0].url, 'https://team.example/api/v1/scenarios');
  assert.equal(f.calls[0].method, 'POST'); assert.equal(f.calls[0].headers.get('Authorization'), 'Bearer original-secret');
  assert.equal(f.calls[0].headers.get('X-Dataset-Id'), 'simulation');
  assert.equal(f.calls[0].headers.get('Idempotency-Key'), 'save-1');
  assert.equal(f.calls[0].redirect, 'error'); assert.equal(f.calls[0].credentials, 'omit');
  assert.deepEqual([...form.keys()], ['document', 'thumbnail']);
  assert.deepEqual(JSON.parse(await form.get('document').text()), document());
  assert.equal(form.get('thumbnail').type, 'image/png');
  assert.deepEqual(await form.get('thumbnail').arrayBuffer(), await image().arrayBuffer());
});

test('lost response retry retains exact multipart bytes and key while replacing only the token', async () => {
  const f = fixture(async (_request, _options, count) => {
    if (count === 1) throw new Error('transport echoed original-secret');
    return json(item(), 201);
  });
  const value = input();
  await assert.rejects(f.client.create(value), error => error.code === 'connection_failed' && !error.message.includes('original-secret'));
  f.token('renewed-secret'); await f.client.create(value);
  assert.deepEqual(await f.calls[0].arrayBuffer(), await f.calls[1].arrayBuffer());
  assert.equal(f.calls[0].headers.get('Content-Type'), f.calls[1].headers.get('Content-Type'));
  assert.equal(f.calls[1].headers.get('Idempotency-Key'), 'save-1');
  assert.equal(f.calls[1].headers.get('Authorization'), 'Bearer renewed-secret');
});

test('same key with different scene or thumbnail is rejected before a second request', async () => {
  const f = fixture(async () => json(item(), 201));
  await f.client.create(input());
  const changed = input(); changed.document.placements[0].id = 'different';
  await assert.rejects(f.client.create(changed), /같은 저장 요청 키/);
  const bytes = new Uint8Array(await image().arrayBuffer()); bytes[40] ^= 1;
  await assert.rejects(f.client.create({ ...input(), thumbnail: new Blob([bytes], { type: 'image/png' }) }), /같은 저장 요청 키/);
  assert.equal(f.calls.length, 1);
});

test('document is snapshotted before awaiting PNG conversion and accidental top-level credentials are excluded', async () => {
  let stored;
  const f = fixture(async request => { stored = JSON.parse(await (await request.formData()).get('document').text()); return json(item(), 201); });
  const value = input(); value.document.token = 'do-not-send';
  const pending = f.client.create(value); value.document.placements.length = 0;
  await pending;
  assert.equal(stored.placements.length, 1); assert.equal(Object.hasOwn(stored, 'token'), false);
});

test('list paginates with the cursor and authenticates all reads without mutation headers', async () => {
  const f = fixture(async () => json({ items: [item()], next_cursor: 'next:2' }));
  const result = await f.client.list({ cursor: 'cursor:1' });
  assert.equal(result.next_cursor, 'next:2'); assert.equal(result.items.length, 1);
  assert.equal(f.calls[0].url, 'https://team.example/api/v1/scenarios?cursor=cursor%3A1');
  assert.equal(f.calls[0].headers.get('Idempotency-Key'), null);
  assert.equal(f.calls[0].headers.get('X-Dataset-Id'), 'simulation');
});

test('document and thumbnail reads construct their own API paths from the requested ID', async () => {
  const f = fixture(async request => request.url.endsWith('/content') ? json(document())
    : new Response(image(), { headers: { 'Content-Type': 'image/png' } }));
  assert.deepEqual(await f.client.document('scenario-a'), document());
  const thumbnail = await f.client.thumbnail('scenario-a');
  assert.equal(thumbnail.type, 'image/png'); assert.equal(thumbnail.size, image().size);
  assert.deepEqual(f.calls.map(call => call.url), ['https://team.example/api/v1/scenarios/scenario-a/content',
    'https://team.example/api/v1/scenarios/scenario-a/thumbnail']);
  await assert.rejects(f.client.document('..'), /ID/);
});

test('same-origin login session reads the list, document and thumbnail without a bearer token', async () => {
  const calls = []; let token;
  const client = createScenarioClient({ pageUrl: 'https://team.example/scene3d/integrated/',
    getConnection: () => ({ apiBase: '/api/v1', token }),
    fetcher: async request => {
      calls.push(request);
      if (request.url.endsWith('/content')) return json(document());
      if (request.url.endsWith('/thumbnail')) return new Response(image(), { headers: { 'Content-Type': 'image/png' } });
      return json({ items: [item()], next_cursor: null });
    },
  });
  assert.equal((await client.list()).items[0].scenario_id, 'scenario-1');
  token = null; assert.deepEqual(await client.document('scenario-1'), document());
  token = ''; assert.equal((await client.thumbnail('scenario-1')).size, image().size);
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), ['/api/v1/scenarios',
    '/api/v1/scenarios/scenario-1/content', '/api/v1/scenarios/scenario-1/thumbnail']);
  for (const call of calls) {
    assert.equal(call.method, 'GET'); assert.equal(call.credentials, 'same-origin');
    assert.equal(call.headers.get('Authorization'), null);
    assert.equal(call.headers.get('X-Dataset-Id'), 'simulation');
    assert.equal(call.headers.get('Idempotency-Key'), null);
  }
  client.dispose();
});

test('session save retries the same multipart and key after a lost reply or login expiry', async () => {
  const calls = [];
  const client = createScenarioClient({ pageUrl: 'https://team.example/scene3d/integrated/',
    getConnection: () => ({ apiBase: '/api/v1', token: '' }),
    fetcher: async request => {
      calls.push(request.clone());
      if (calls.length === 1) throw new Error('reply lost');
      if (calls.length === 2) return json({ error: { code: 'unauthorized' } }, 401);
      return json(item(), 201);
    },
  });
  const value = input();
  await assert.rejects(client.create(value), error => error.code === 'connection_failed');
  await assert.rejects(client.create(value), error => error.http_status === 401
    && error.code === 'unauthorized' && /다시 로그인/.test(error.message));
  assert.equal((await client.create(value)).scenario_id, 'scenario-1');
  const bodies = await Promise.all(calls.map(call => call.clone().arrayBuffer()));
  for (const [index, call] of calls.entries()) {
    assert.equal(call.credentials, 'same-origin'); assert.equal(call.headers.get('Authorization'), null);
    assert.equal(call.headers.get('Idempotency-Key'), value.idempotencyKey);
    assert.equal(call.headers.get('Content-Type'), calls[0].headers.get('Content-Type'));
    assert.deepEqual(bodies[index], bodies[0]);
  }
  assert.deepEqual(JSON.parse(await (await calls[2].formData()).get('document').text()), document());
  client.dispose();
});

test('session credentials never go to another origin and malformed tokens are not treated as login', async () => {
  let requests = 0;
  for (const settings of [
    ...[undefined, null, ''].map(token => ({ apiBase: 'https://other.example/api/v1', token })),
    ...[' ', 'bad token', '한글', 123, false].map(token => ({ apiBase: '/api/v1', token })),
  ]) {
    const client = createScenarioClient({ pageUrl: 'https://team.example/scene3d/integrated/',
      getConnection: () => settings, fetcher: async () => { requests++; return json({ items: [], next_cursor: null }); } });
    await assert.rejects(client.list(), settings.apiBase.startsWith('https://other.') ? /같은 주소의 \/api\/v1/ : /토큰/);
    client.dispose();
  }
  assert.equal(requests, 0);
});

test('an explicit bearer token takes priority over the same-origin login session', async () => {
  const calls = [];
  const client = createScenarioClient({ pageUrl: 'https://team.example/scene3d/integrated/',
    getConnection: () => ({ apiBase: '/api/v1', token: 'explicit-secret' }),
    fetcher: async request => { calls.push(request); return json({ items: [], next_cursor: null }); } });
  await client.list();
  assert.equal(calls[0].credentials, 'omit');
  assert.equal(calls[0].headers.get('Authorization'), 'Bearer explicit-secret');
  client.dispose();
});

test('mismatched content paths, duplicate IDs, invalid summary and incorrect POST fingerprint are rejected', async () => {
  const cases = [
    { items: [{ ...item(), content_path: 'https://attacker.example/leak' }], next_cursor: null },
    { items: [item(), item()], next_cursor: null },
    { items: [{ ...item(), summary: { ...item().summary, object_count: -1 } }], next_cursor: null },
    { items: [item()] },
  ];
  for (const value of cases) {
    const f = fixture(async () => json(value));
    await assert.rejects(f.client.list(), error => error.code === 'invalid_response');
    assert.equal(f.calls.length, 1);
  }
  const f = fixture(async () => json({ ...item(), scene_fingerprint: 'b'.repeat(64) }, 201));
  await assert.rejects(f.client.create(input()), /보낸 시나리오와 다릅니다/);
});

test('HTTP authentication, permission, missing resource and unavailable service have distinct safe messages', async () => {
  const fragments = new Map([[401, /토큰/], [403, /권한/], [404, /찾지 못/], [503, /사용할 수 없/]]);
  for (const [status, pattern] of fragments) {
    const f = fixture(async () => json({ error: { code: 'unavailable', message: 'Bearer original-secret', fields: ['original-secret'] } }, status));
    await assert.rejects(f.client.list(), error => error.http_status === status && pattern.test(error.message)
      && !JSON.stringify(error).includes('original-secret') && !error.message.includes('original-secret'));
  }
  const f = fixture(async () => json({ error: { code: 'lowercase_secret', message: 'lowercase_secret' } }, 401));
  f.token('lowercase_secret');
  await assert.rejects(f.client.list(), error => error.code === 'http_error' && !JSON.stringify(error).includes('lowercase_secret'));
});

test('JSON and PNG response limits apply even when Content-Length is missing or dishonest', async () => {
  for (const [type, limit, invoke] of [['application/json', MAX_SCENARIO_BYTES, client => client.list()],
    ['image/png', MAX_SCENARIO_THUMBNAIL_BYTES, client => client.thumbnail('scenario-1')]]) {
    for (const declared of [undefined, '1', String(limit + 1)]) {
      const f = fixture(async () => new Response(new Uint8Array(limit + 1), { headers: { 'Content-Type': type,
        ...(declared ? { 'Content-Length': declared } : {}) } }));
      await assert.rejects(invoke(f.client), /응답 크기/);
    }
  }
});

test('oversized or invalid inputs do not send requests', async () => {
  const f = fixture(async () => json(item(), 201));
  const large = input(); large.document.panels.extra = 'x'.repeat(MAX_SCENARIO_BYTES);
  await assert.rejects(f.client.create(large), /2MiB/);
  await assert.rejects(f.client.create({ ...input(), thumbnail: new Blob([new Uint8Array(MAX_SCENARIO_THUMBNAIL_BYTES + 1)], { type: 'image/png' }) }), /512KiB/);
  const bytes = new Uint8Array(await image().arrayBuffer()); new DataView(bytes.buffer).setUint32(16, 641);
  await assert.rejects(f.client.create({ ...input(), thumbnail: new Blob([bytes], { type: 'image/png' }) }), /640px/);
  await assert.rejects(f.client.create({ ...input(), idempotencyKey: 'bad key' }), /재전송 키/);
  f.token('bad token'); await assert.rejects(f.client.list(), /토큰/);
  assert.equal(f.calls.length, 0);
});

test('abort, request timeout and disposal stop waiting even when a fetcher ignores AbortSignal', async () => {
  const f = fixture(() => new Promise(() => {}), 10);
  await assert.rejects(f.client.list(), error => error.code === 'request_timeout');
  const controller = new AbortController();
  const request = f.client.list({ signal: controller.signal }); controller.abort();
  await assert.rejects(request, error => error.code === 'aborted');
  const another = f.client.list(); f.client.dispose();
  await assert.rejects(another, error => error.code === 'aborted');
  await assert.rejects(f.client.list(), error => error.code === 'disposed');
  const fresh = fixture(async () => json(item(), 201));
  await assert.rejects(fresh.client.create(input(), { signal: controller.signal }), error => error.code === 'aborted');
  assert.equal(fresh.calls.length, 0);
});

test('abort while response bytes are pending cancels the stream and ignores late completion', async () => {
  const controller = new AbortController(); let cancelled = false;
  const f = fixture(async () => new Response(new ReadableStream({
    pull() { return new Promise(() => {}); }, cancel() { cancelled = true; },
  }), { headers: { 'Content-Type': 'application/json' } }));
  const request = f.client.list({ signal: controller.signal }); await tick(); controller.abort();
  await assert.rejects(request, error => error.code === 'aborted'); assert.equal(cancelled, true);
});

const cameraDocument = (count = 2) => ({ ...document(), virtual_cameras: Array.from({ length: count }, (_, index) => ({
  id: `virtual-cctv-session-${105 + index}`, number: 105 + index, display_number: index + 1,
  position: [10 + index, 20], heading_deg: 90, session_id: 'session',
})) });
const registry = value => value.virtual_cameras.map(camera => ({ camera_id: camera.id,
  display_number: camera.display_number, longitude: 126.92 + camera.position[0] / 100000,
  latitude: 35.15, heading_deg: camera.heading_deg, road_segment_id: camera.display_number === 1 ? 'DM-road-1' : null,
}));
const cameraItem = (count = 2) => ({ ...item(), summary: { ...item().summary, virtual_camera_count: count } });
const cameraReply = (camera, scenarioId = 'scenario-1') => ({ ...camera,
  scenario_id: scenarioId, display_name: `가상 CCTV ${camera.display_number}`, created_at: '2026-11-08T00:00:00Z',
});
const cameraInput = (count = 2) => ({ ...input(), document: cameraDocument(count) });

test('saved snapshot registers every virtual camera in order and same-origin requests keep simulation/session headers', async () => {
  const calls = [];
  const client = createScenarioClient({ pageUrl: 'https://team.example/scene3d/integrated/',
    getConnection: () => ({ apiBase: '/api/v1' }), getVirtualCameras: registry,
    fetcher: async request => {
      calls.push(request.clone());
      if (request.url.endsWith('/scenarios')) return json(cameraItem(), 201);
      return json(cameraReply(await request.json()), calls.length === 2 ? 201 : 200);
    },
  });
  assert.deepEqual(await client.create(cameraInput()), cameraItem());
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), ['/api/v1/scenarios',
    '/api/v1/scenarios/scenario-1/virtual-cameras', '/api/v1/scenarios/scenario-1/virtual-cameras']);
  for (const call of calls) {
    assert.equal(call.method, 'POST'); assert.equal(call.credentials, 'same-origin');
    assert.equal(call.headers.get('Authorization'), null);
    assert.equal(call.headers.get('X-Dataset-Id'), 'simulation');
    assert.ok(call.headers.get('Idempotency-Key'));
  }
  for (const [index, call] of calls.slice(1).entries()) {
    assert.equal(call.headers.get('Content-Type'), 'application/json');
    assert.deepEqual(await call.json(), registry(cameraDocument())[index]);
  }
  assert.notEqual(calls[1].headers.get('Idempotency-Key'), calls[2].headers.get('Idempotency-Key'));
  client.dispose();
});

test('partial camera failure retries the same saved scenario and failed request without resending completed cameras', async () => {
  let failed = false, longitudeChange = 0;
  const f = fixture(async request => {
    if (request.url.endsWith('/scenarios')) return json(cameraItem(), 201);
    const camera = await request.json();
    if (camera.display_number === 2 && !failed) { failed = true; throw new Error('lost reply with original-secret'); }
    return json(cameraReply(camera), failed ? 200 : 201);
  }, 15000, { getVirtualCameras: value => registry(value).map(camera => ({ ...camera, longitude: camera.longitude + longitudeChange })) });
  const value = cameraInput();
  await assert.rejects(f.client.create(value), error => error.scenario_saved === true
    && error.code === 'connection_failed' && /장면은 저장.*1\/2/.test(error.message) && !error.message.includes('original-secret'));
  const changed = structuredClone(value.document); changed.virtual_cameras[0].position[0]++;
  await assert.rejects(f.client.create({ ...value, document: changed }), /같은 저장 요청 키/);
  longitudeChange = 0.0001;
  await assert.rejects(f.client.create(value), /같은 저장 요청 키/);
  assert.equal(f.calls.length, 3, '다른 장면이나 등록 정보를 같은 저장에 섞지 않는다');
  longitudeChange = 0; f.token('renewed-secret');
  assert.deepEqual(await f.client.create(value), cameraItem());
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls.filter(call => call.url.endsWith('/scenarios')).length, 1);
  assert.equal(f.calls[3].headers.get('Idempotency-Key'), f.calls[2].headers.get('Idempotency-Key'));
  assert.deepEqual(await f.calls[3].json(), await f.calls[2].json());
  assert.equal(f.calls[3].headers.get('Authorization'), 'Bearer renewed-secret');
});

test('registration input is snapshotted before asynchronous PNG encoding', async () => {
  const values = registry(cameraDocument(1));
  const f = fixture(async request => request.url.endsWith('/scenarios') ? json(cameraItem(1), 201)
    : json(cameraReply(await request.json()), 201), 15000, { getVirtualCameras: () => values });
  const value = cameraInput(1), pending = f.client.create(value);
  values[0].longitude = 0; value.document.virtual_cameras[0].heading_deg = 180;
  await pending;
  assert.deepEqual(await f.calls[1].json(), registry(cameraDocument(1))[0]);
  const stored = JSON.parse(await (await f.calls[0].formData()).get('document').text());
  assert.equal(stored.virtual_cameras[0].heading_deg, 90);
});

test('invalid or mismatched registration inputs fail before storing a scenario', async () => {
  const cases = [
    () => [], () => [...registry(cameraDocument(1)), ...registry(cameraDocument(1))],
    ...[
      { camera_id: 'CCTV-original' }, { camera_id: 'virtual-cctv-test-0' }, { display_number: 1.5 },
      { display_number: 2 }, { longitude: '126.9' }, { longitude: Infinity }, { longitude: 181 },
      { latitude: -91 }, { heading_deg: 360 }, { heading_deg: 180 }, { road_segment_id: '' },
      { road_segment_id: 'x'.repeat(256) }, { token: 'never-send' },
    ].map(change => value => registry(value).map(camera => ({ ...camera, ...change }))),
    value => registry(value).map(({ road_segment_id: _road, ...camera }) => camera),
    () => { throw new Error('unsafe callback detail'); },
  ];
  for (const getVirtualCameras of cases) {
    const f = fixture(async () => { throw new Error('must not send'); }, 15000, { getVirtualCameras });
    await assert.rejects(f.client.create(cameraInput(1)), error => error.code === 'invalid_input'
      && !error.message.includes('unsafe callback detail'));
    assert.equal(f.calls.length, 0);
  }
});

test('registration response must match exact scenario, camera data, UTC timestamp and accepted status', async () => {
  const cases = [
    response => ({ ...response, scenario_id: 'other-scenario' }),
    response => ({ ...response, camera_id: 'virtual-cctv-other-1' }),
    response => ({ ...response, display_name: 'wrong' }),
    response => ({ ...response, longitude: response.longitude + 1 }),
    response => ({ ...response, road_segment_id: null }),
    response => ({ ...response, created_at: '2026-11-08T09:00:00+09:00' }),
    response => ({ ...response, token: 'unexpected' }),
    ({ display_number: _number, ...response }) => response,
  ];
  for (const change of cases) {
    const f = fixture(async request => request.url.endsWith('/scenarios') ? json(cameraItem(1), 201)
      : json(change(cameraReply(await request.json())), 201), 15000, { getVirtualCameras: registry });
    await assert.rejects(f.client.create(cameraInput(1)), error => error.scenario_saved
      && error.code === 'invalid_response');
  }
  for (const status of [202, 409, 422, 503]) {
    const f = fixture(async request => request.url.endsWith('/scenarios') ? json(cameraItem(1), 201)
      : json({ error: { code: 'version_conflict', message: 'original-secret' } }, status),
    15000, { getVirtualCameras: registry });
    await assert.rejects(f.client.create(cameraInput(1)), error => error.http_status === status
      && error.scenario_saved && !error.message.includes('original-secret'));
  }
});

test('viewer loads registered cameras using GET only with same-origin session credentials', async () => {
  const calls = [];
  const client = createScenarioClient({ pageUrl: 'https://team.example/scene3d/integrated/',
    getConnection: () => ({ apiBase: '/api/v1' }), getVirtualCameras: registry,
    fetcher: async request => {
      calls.push(request);
      if (request.method !== 'GET') return json({ error: { code: 'forbidden' } }, 403);
      if (request.url.endsWith('/content')) return json(cameraDocument(1));
      return json({ items: registry(cameraDocument(1)).map(camera => cameraReply(camera)), next_cursor: null });
    },
  });
  assert.deepEqual(await client.document('scenario-1'), cameraDocument(1));
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), [
    '/api/v1/scenarios/scenario-1/content', '/api/v1/scenarios/scenario-1/virtual-cameras']);
  for (const call of calls) {
    assert.equal(call.method, 'GET'); assert.equal(call.credentials, 'same-origin');
    assert.equal(call.headers.get('Authorization'), null);
    assert.equal(call.headers.get('Idempotency-Key'), null);
    assert.equal(call.headers.get('X-Dataset-Id'), 'simulation');
  }
  client.dispose();
});

test('missing camera registration does not prevent viewing or write during load; saving still registers', async () => {
  const f = fixture(async request => {
    if (request.url.endsWith('/content')) return json(cameraDocument(1));
    if (request.method === 'GET') return json({ items: [], next_cursor: null });
    if (request.url.endsWith('/scenarios')) return json(cameraItem(1), 201);
    return json(cameraReply(await request.json()), 201);
  }, 15000, { getVirtualCameras: registry });
  assert.deepEqual(await f.client.document('scenario-1'), cameraDocument(1));
  assert.equal(f.calls.length, 2); assert.ok(f.calls.every(call => call.method === 'GET'));
  assert.deepEqual(await f.client.create(cameraInput(1)), cameraItem(1));
  assert.deepEqual(f.calls.slice(2).map(call => call.method), ['POST', 'POST']);
});

test('loaded camera proof contains only the server-confirmed subset and never changes the scenario document', async () => {
  for (const count of [0, 1, 2]) {
    const original = cameraDocument(2);
    const f = fixture(async request => request.url.endsWith('/content') ? json(original)
      : json({ items: registry(original).slice(0, count).map(camera => cameraReply(camera)), next_cursor: null }),
    15000, { getVirtualCameras: registry });
    const loaded = await f.client.document('scenario-1');
    assert.deepEqual(loaded, original);
    assert.deepEqual(f.client.cameraRegistration(loaded), { scenario_id: 'scenario-1',
      api_base: 'https://team.example/api/v1', camera_ids: original.virtual_cameras.slice(0, count).map(camera => camera.id) });
    assert.deepEqual(JSON.parse(JSON.stringify(loaded)), original, 'registration proof is not serialized into saved scene JSON');
    assert.equal(f.calls.length, 2); assert.ok(f.calls.every(call => call.method === 'GET'));
    f.client.dispose();
  }
});

test('successful saved camera proof is available only after all registration responses validate', async () => {
  let failed = false;
  const f = fixture(async request => {
    if (request.url.endsWith('/scenarios')) return json(cameraItem(2), 201);
    const camera = await request.json();
    if (camera.display_number === 2 && !failed) { failed = true; return json({ error: { code: 'unavailable' } }, 503); }
    return json(cameraReply(camera), 201);
  }, 15000, { getVirtualCameras: registry });
  const value = cameraInput(2);
  await assert.rejects(f.client.create(value), error => error.scenario_saved && error.http_status === 503);
  assert.equal(f.client.cameraRegistration(value.document), null);
  const stored = await f.client.create(value);
  assert.deepEqual(f.client.cameraRegistration(stored), { scenario_id: 'scenario-1',
    api_base: 'https://team.example/api/v1', camera_ids: registry(value.document).map(camera => camera.camera_id) });
  assert.deepEqual(stored, cameraItem(2), 'registration proof is outside the API item');
  assert.deepEqual(f.calls.map(call => call.url.split('/').at(-1)),
    ['scenarios', 'virtual-cameras', 'virtual-cameras', 'virtual-cameras']);
  assert.equal(f.calls[2].headers.get('Idempotency-Key'), f.calls[3].headers.get('Idempotency-Key'));
});

test('without registration resolution a saved or loaded document does not imply registered cameras', async () => {
  const f = fixture(async request => request.url.endsWith('/content') ? json(cameraDocument(1)) : json(cameraItem(1), 201));
  const loaded = await f.client.document('scenario-1');
  const stored = await f.client.create(cameraInput(1));
  for (const value of [loaded, stored]) assert.deepEqual(f.client.cameraRegistration(value), {
    scenario_id: 'scenario-1', api_base: 'https://team.example/api/v1', camera_ids: [],
  });
  assert.equal(f.calls.length, 2);
});

test('registration evidence remains scoped to the returned result, scenario and original API server', async () => {
  let apiBase = 'https://team.example/api/v1';
  const f = fixture(async request => {
    const scenarioId = new URL(request.url).pathname.split('/')[4];
    if (request.url.endsWith('/content')) return json(cameraDocument(1));
    return json({ items: scenarioId === 'scenario-a' ? registry(cameraDocument(1)).map(camera => cameraReply(camera, scenarioId)) : [], next_cursor: null });
  }, 15000, { getVirtualCameras: registry, getConnection: () => ({ apiBase, token: 'explicit-secret' }) });
  const first = await f.client.document('scenario-a');
  apiBase = 'https://other.example/api/v1';
  const second = await f.client.document('scenario-b');
  assert.deepEqual(f.client.cameraRegistration(first), { scenario_id: 'scenario-a',
    api_base: 'https://team.example/api/v1', camera_ids: [cameraDocument(1).virtual_cameras[0].id] });
  assert.deepEqual(f.client.cameraRegistration(second), { scenario_id: 'scenario-b',
    api_base: 'https://other.example/api/v1', camera_ids: [] });
  for (const unknown of [null, undefined, 'scenario-a', {}, structuredClone(first)]) {
    assert.equal(f.client.cameraRegistration(unknown), null);
  }
  f.client.dispose();
  assert.equal(f.client.cameraRegistration(first), null);
});

test('caller mutation cannot expand registration proof or bind it to an edited returned document', async () => {
  const f = fixture(async request => request.url.endsWith('/content') ? json(cameraDocument(2))
    : json({ items: [cameraReply(registry(cameraDocument(2))[0])], next_cursor: null }), 15000, { getVirtualCameras: registry });
  const loaded = await f.client.document('scenario-1');
  const proof = f.client.cameraRegistration(loaded);
  proof.camera_ids.push(cameraDocument(2).virtual_cameras[1].id); proof.scenario_id = 'scenario-other'; proof.api_base = 'https://other.example';
  assert.deepEqual(f.client.cameraRegistration(loaded), { scenario_id: 'scenario-1',
    api_base: 'https://team.example/api/v1', camera_ids: [cameraDocument(2).virtual_cameras[0].id] });
  loaded.virtual_cameras[0].position[0]++;
  assert.equal(f.client.cameraRegistration(loaded), null, 'changed geometry cannot carry the original registration evidence');
});

test('camera lookup rejects mismatched, duplicate or incomplete server lists without POST', async () => {
  const camera = cameraReply(registry(cameraDocument(1))[0]);
  const cases = [
    { items: [{ ...camera, scenario_id: 'other-scenario' }], next_cursor: null },
    { items: [{ ...camera, longitude: 0 }], next_cursor: null },
    { items: [{ ...camera, camera_id: 'virtual-cctv-unknown-1' }], next_cursor: null },
    { items: [camera, camera], next_cursor: null },
    { items: [camera], next_cursor: 'more' },
    { items: [camera] },
  ];
  for (const result of cases) {
    const f = fixture(async request => request.url.endsWith('/content') ? json(cameraDocument(1)) : json(result),
      15000, { getVirtualCameras: registry });
    await assert.rejects(f.client.document('scenario-1'), error => error.code === 'invalid_response');
    assert.equal(f.calls.length, 2); assert.ok(f.calls.every(call => call.method === 'GET'));
  }
});

test('camera list read failure remains a read error and never triggers registration fallback', async () => {
  const f = fixture(async request => request.url.endsWith('/content') ? json(cameraDocument(1))
    : json({ error: { code: 'dependency_unavailable' } }, 503), 15000, { getVirtualCameras: registry });
  await assert.rejects(f.client.document('scenario-1'), error => error.http_status === 503 && !error.scenario_saved);
  assert.equal(f.calls.length, 2); assert.ok(f.calls.every(call => call.method === 'GET'));
});

test('cancelling during registration preserves the server snapshot and its request key for retry', async () => {
  let notifyRegistration;
  const started = new Promise(resolve => { notifyRegistration = resolve; });
  let block = true;
  const f = fixture(async request => {
    if (request.url.endsWith('/scenarios')) return json(cameraItem(1), 201);
    if (block) { notifyRegistration(); return new Promise(() => {}); }
    return json(cameraReply(await request.json()), 200);
  }, 15000, { getVirtualCameras: registry });
  const controller = new AbortController(), value = cameraInput(1);
  const pending = f.client.create(value, { signal: controller.signal });
  await started; controller.abort();
  await assert.rejects(pending, error => error.code === 'aborted' && error.scenario_saved);
  block = false; await f.client.create(value);
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[1].headers.get('Idempotency-Key'), f.calls[2].headers.get('Idempotency-Key'));
});

test('incompatible saved scene content is rejected before looking up camera registrations', async () => {
  const f = fixture(async () => json({ ...cameraDocument(1), scene_fingerprint: 'b'.repeat(64) }),
    15000, { getVirtualCameras: registry });
  await assert.rejects(f.client.document('scenario-1', { sceneFingerprint: fingerprint }),
    error => error.code === 'invalid_response' && /자료 버전/.test(error.message));
  assert.equal(f.calls.length, 1);
});

const deletion = (scenarioId = 'scenario-1') => ({ scenario_id: scenarioId, name: '시나리오 1',
  deleted_at: '2026-11-12T01:02:03.123456Z',
  deleted: { virtual_cameras: 1, photos: 2, analysis_jobs: 2, analysis_results: 2, objects: 5 },
  changed_roads: [{ road_segment_id: 'DM-road-1', vehicle_profile_id: 'vehicle-1', version: 3,
    observation_state: 'missing', has_cctv: null, captured_at: null, updated_at: '2026-11-12T01:02:03Z',
    analysis_result_id: null, ai_color: 'gray', raw_free_width_m: null, free_width_m: null,
    effective_passability: 'review_required', reason_code: 'no_observation', manual_judgment: null }],
});

test('remove sends a bodyless simulation DELETE with the requested ID, bearer token and required key', async () => {
  const f = fixture(async () => json(deletion('scenario/a')));
  assert.deepEqual(await f.client.remove('scenario/a', { idempotencyKey: 'delete-1' }), deletion('scenario/a'));
  const [request] = f.calls;
  assert.equal(request.url, 'https://team.example/api/v1/scenarios/scenario%2Fa');
  assert.equal(request.method, 'DELETE'); assert.equal(await request.text(), '');
  assert.equal(request.headers.get('Authorization'), 'Bearer original-secret');
  assert.equal(request.headers.get('Idempotency-Key'), 'delete-1');
  assert.equal(request.headers.get('X-Dataset-Id'), 'simulation');
  assert.equal(request.credentials, 'omit'); assert.equal(request.redirect, 'error');
});

test('same-origin deletion uses session credentials and retries a lost response with the same key', async () => {
  const f = fixture(async (_request, _options, count) => {
    if (count === 1) throw new Error('reply lost');
    return json(deletion());
  }, 15000, { pageUrl: 'https://team.example/scene3d/integrated/',
    getConnection: () => ({ apiBase: '/api/v1' }) });
  await assert.rejects(f.client.remove('scenario-1', { idempotencyKey: 'delete-retry' }),
    error => error.code === 'connection_failed');
  assert.deepEqual(await f.client.remove('scenario-1', { idempotencyKey: 'delete-retry' }), deletion());
  for (const request of f.calls) {
    assert.equal(request.credentials, 'same-origin'); assert.equal(request.headers.get('Authorization'), null);
    assert.equal(request.headers.get('Idempotency-Key'), 'delete-retry');
    assert.equal(request.headers.get('X-Dataset-Id'), 'simulation');
    assert.equal(request.method, 'DELETE'); assert.equal(await request.text(), '');
  }
});

test('deletion reports permission, ongoing jobs and retained evidence separately without exposing server text', async () => {
  for (const [status, code, message] of [[403, 'forbidden', /권한/], [409, 'job_not_ready', /촬영 또는 분석/],
    [409, 'policy_unresolved', /근거를 참조/], [409, 'idempotency_conflict', /요청 키/],
    [409, '__proto__', /삭제 요청이 충돌/], [404, 'not_found', /찾지 못/]]) {
    const f = fixture(async () => json({ error: { code, message: 'original-secret' } }, status));
    await assert.rejects(f.client.remove('scenario-1', { idempotencyKey: 'delete-1' }), error =>
      error.http_status === status && error.code === code && message.test(error.message)
      && !error.message.includes('original-secret'));
  }
});

test('invalid deletion ID or key and pre-aborted requests never send DELETE', async () => {
  const f = fixture(async () => json(deletion()));
  for (const idempotencyKey of [undefined, '', 'bad key', '한글', 'x'.repeat(129)]) {
    await assert.rejects(f.client.remove('scenario-1', { idempotencyKey }), error => error.code === 'invalid_input');
  }
  for (const id of ['..', '.', '', null, ' bad']) {
    await assert.rejects(f.client.remove(id, { idempotencyKey: 'delete-1' }), error => error.code === 'invalid_input');
  }
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.client.remove('scenario-1', { idempotencyKey: 'delete-1', signal: controller.signal }),
    error => error.code === 'aborted');
  assert.equal(f.calls.length, 0);
});

test('delete cancellation and timeout leave a retry possible with the original key', async () => {
  let block = true;
  const f = fixture(async () => block ? new Promise(() => {}) : json(deletion()), 20);
  const controller = new AbortController();
  const pending = f.client.remove('scenario-1', { idempotencyKey: 'delete-1', signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, error => error.code === 'aborted' && /삭제의 취소를 뜻하지/.test(error.message));
  await assert.rejects(f.client.remove('scenario-1', { idempotencyKey: 'delete-1' }), error => error.code === 'request_timeout');
  block = false;
  assert.deepEqual(await f.client.remove('scenario-1', { idempotencyKey: 'delete-1' }), deletion());
  assert.ok(f.calls.every(request => request.headers.get('Idempotency-Key') === 'delete-1'));
});

test('deletion validates matching ID, UTC timestamp, counts and changed road identifiers/versions', async () => {
  const cases = [null, {}, { ...deletion(), scenario_id: 'other-scenario' }, { ...deletion(), name: '' },
    { ...deletion(), deleted_at: '2026-11-12T10:02:03+09:00' }, { ...deletion(), deleted_at: 'invalid' },
    { ...deletion(), deleted: { ...deletion().deleted, photos: -1 } },
    { ...deletion(), deleted: { ...deletion().deleted, analysis_jobs: 1.5 } },
    { ...deletion(), deleted: { ...deletion().deleted, objects: '5' } },
    { ...deletion(), deleted: {} }, { ...deletion(), changed_roads: null },
    { ...deletion(), changed_roads: [null] },
    { ...deletion(), changed_roads: [{ ...deletion().changed_roads[0], version: -1 }] },
    { ...deletion(), changed_roads: [{ ...deletion().changed_roads[0], vehicle_profile_id: '' }] },
    { ...deletion(), changed_roads: [...deletion().changed_roads, ...deletion().changed_roads] }];
  for (const response of cases) {
    const f = fixture(async () => json(response));
    await assert.rejects(f.client.remove('scenario-1', { idempotencyKey: 'delete-1' }), error => error.code === 'invalid_response');
  }
  const f = fixture(async () => json(deletion(), 202));
  await assert.rejects(f.client.remove('scenario-1', { idempotencyKey: 'delete-1' }), error => error.http_status === 202);
});

test('successful deletion revokes only that server/scenario proof and blocks cached save reuse', async () => {
  let apiBase = 'https://team.example/api/v1';
  const f = fixture(async request => {
    if (request.method === 'DELETE') return json(deletion());
    if (request.url.endsWith('/content')) return json(document());
    return json(item(), 201);
  }, 15000, { getConnection: () => ({ apiBase, token: 'explicit-secret' }) });
  const saved = await f.client.create(input());
  const loaded = await f.client.document('scenario-1');
  const otherScenario = await f.client.document('scenario-2');
  apiBase = 'https://other.example/api/v1';
  const otherServer = await f.client.document('scenario-1');
  apiBase = 'https://team.example/api/v1';
  await f.client.remove('scenario-1', { idempotencyKey: 'delete-1' });
  assert.equal(f.client.cameraRegistration(saved), null);
  assert.equal(f.client.cameraRegistration(loaded), null);
  assert.ok(f.client.cameraRegistration(otherScenario)); assert.ok(f.client.cameraRegistration(otherServer));
  const count = f.calls.length;
  await assert.rejects(f.client.create(input()), /이미 삭제한 시나리오/);
  assert.equal(f.calls.length, count, 'cached save cannot return the deleted ID or register its cameras');
  assert.deepEqual(await f.client.remove('scenario-1', { idempotencyKey: 'delete-1' }), deletion());
});

test('failed or malformed deletion response preserves existing camera registration proof', async () => {
  for (const response of [() => json({ error: { code: 'forbidden' } }, 403),
    () => json({ ...deletion(), scenario_id: 'other-scenario' })]) {
    const f = fixture(async request => request.method === 'DELETE' ? response() : json(document()));
    const loaded = await f.client.document('scenario-1');
    await assert.rejects(f.client.remove('scenario-1', { idempotencyKey: 'delete-1' }));
    assert.ok(f.client.cameraRegistration(loaded));
  }
});
