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

function registeredVirtualCapture() {
  const value=capture(), id='virtual-cctv-session-105';
  value.metadata.camera={gctv_number:105,display_number:1,direction_id:`${id}-direction-1`,
    site_id:id,source_feature_index:null,cctv_site_id:id,position_status:'USER_PLACED_VIRTUAL',
    registration_reason:null,server_registration:{camera_id:id,scenario_id:'scenario-abcd',
      api_base:'https://api.example.test/api/v1',display_number:1,longitude:126.92676,
      latitude:35.14899,heading_deg:180,road_segment_id:'DM-virtual-road'}};
  return value;
}

test('registered virtual API capture uses its visible number without requiring a GCTV direction number',()=>{
  const source=registeredVirtualCapture(),suffix='12345678-1234-4234-8234-123456789abc';
  const prepared=prepareApiCapture(source,()=>suffix);
  assert.equal(prepared.filename,`VCCTV1_20261027123456789_${suffix}.png`);
  assert.equal(prepared.metadata.camera.gctv_number,105);
  assert.equal(prepared.metadata.camera.direction_number,undefined);
  source.metadata.camera.server_registration.scenario_id='scenario-ffff';
  assert.equal(prepared.metadata.camera.server_registration.scenario_id,'scenario-abcd');
});

test('virtual API capture cannot use a wrong display number, unresolved road or unsaved registration',()=>{
  for(const mutate of [
    value=>{value.metadata.camera.display_number=2;},
    value=>{value.metadata.camera.display_number=0;},
    value=>{value.metadata.camera.server_registration.road_segment_id=null;},
    value=>{delete value.metadata.camera.server_registration;},
  ]) {
    const source=registeredVirtualCapture();mutate(source);
    assert.throws(()=>prepareApiCapture(source),/CCTV|도로/);
  }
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
