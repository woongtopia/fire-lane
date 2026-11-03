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
function fixture(fetcher, requestTimeoutMs = 15000) {
  let token = 'original-secret'; const calls = [];
  const client = createScenarioClient({ requestTimeoutMs,
    getConnection: () => ({ apiBase: 'https://team.example/api/v1', token }),
    fetcher: async (request, options) => { calls.push(request.clone()); return fetcher(request, options, calls.length); },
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
