import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareApiCapture, readCaptureMode } from './capture-mode.js';

const reply = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json' },
});

test('deployment mode is fetched only from the same origin without following a redirect', async () => {
  const mode = await readCaptureMode(async (url, options) => {
    assert.equal(url, '/scene3d/deployment.json');
    assert.equal(options.method, 'GET');
    assert.equal(options.mode, 'same-origin');
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.headers, undefined, 'deployment metadata never contains an API token');
    return reply({ capture_mode: 'common-api' });
  });
  assert.equal(mode, 'common-api');
  assert.equal(await readCaptureMode(async () => reply({ capture_mode: 'local-files' })), 'local-files');
});

test('only a missing deployment file preserves the legacy local capture mode', async () => {
  assert.equal(await readCaptureMode(async () => reply({ error: 'not_found' }, 404)), 'local-files');
  for (const status of [401, 403, 500, 503]) {
    await assert.rejects(readCaptureMode(async () => reply({}, status)), /촬영 실행 설정/);
  }
  await assert.rejects(readCaptureMode(async () => { throw new Error('network failed'); }), /network failed/);
});

test('an existing invalid deployment file cannot silently select local file access', async () => {
  for (const data of [null, [], {}, { capture_mode: 'unknown' }, { capture_mode: true },
    { capture_mode: 'common-api', token: 'must-not-be-configured' }]) {
    await assert.rejects(readCaptureMode(async () => reply(data)), /capture_mode/);
  }
  await assert.rejects(readCaptureMode(async () => new Response('<html>login</html>')), /JSON/);
});

function capture() {
  return { blob: new Blob(['png'], { type: 'image/png' }), metadata: {
    captured_at: '2026-10-27T12:34:56.789Z',
    camera: { gctv_number: 4, direction_number: 3, direction_id: 'direction-3',
      site_id: 'gis-cctv-site-56', source_feature_index: 56, cctv_site_id: `CCTV-${'a'.repeat(32)}`,
      registration_reason: null },
    placement_snapshot: { placements: [{ id: 'obstacle-1' }] },
  } };
}

test('API capture names an in-memory PNG and snapshots its original camera and obstacles', async () => {
  const source = capture();
  const suffix = '12345678-1234-4234-8234-123456789abc';
  const prepared = prepareApiCapture(source, () => suffix);
  assert.equal(prepared.blob, source.blob);
  assert.equal(await prepared.blob.text(), 'png');
  assert.equal(prepared.filename, `GCTV4-3_20261027123456789_${suffix}.png`);
  source.metadata.camera.direction_number = 4;
  source.metadata.placement_snapshot.placements.length = 0;
  assert.equal(prepared.metadata.camera.direction_number, 3);
  assert.equal(prepared.metadata.placement_snapshot.placements[0].id, 'obstacle-1');
  assert.equal(Object.hasOwn(prepared, 'directory'), false, 'an in-memory capture is not a saved file');
});

test('unregistered cameras and malformed capture identifiers never become API upload input', () => {
  for (const mutate of [
    (item) => { item.metadata.camera.position_status = 'USER_PLACED_VIRTUAL'; },
    (item) => { item.metadata.camera.cctv_site_id = null; },
    (item) => { item.metadata.camera.direction_number = 0; },
    (item) => { item.metadata.captured_at = '../outside'; },
    (item) => { item.blob = new Blob(['text'], { type: 'text/plain' }); },
  ]) {
    const item = capture(); mutate(item);
    assert.throws(() => prepareApiCapture(item), /등록|촬영|GIS/);
  }
  assert.throws(() => prepareApiCapture(capture(), () => '../outside'), /식별자/);
});
