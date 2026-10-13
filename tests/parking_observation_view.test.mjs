import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const source = fs.readFileSync(new URL('../tools/parking_observation_view.py', import.meta.url), 'utf8');
const coreSource = source.match(/_CORE_JS = r"""\r?\n([\s\S]*?)\r?\n"""/)[1];
const context = vm.createContext({Date, Map, Set, Number, Object, Array, String, JSON, Error});
vm.runInContext(coreSource, context);
const C = context.ObservationCore;
const now = Date.parse('2026-10-20T12:00:00+09:00');
const payload = {kit_id: 'test_only_kit', sites: [{site_id: 'P01', segment_id: 'seg1', road_name: '시험도로'}]};
const record = (changes = {}) => ({
  observation_id: 'OBS_test1', segment_id: 'seg1', road_name: '시험도로',
  observed_at: '2026-10-20T08:30:00+09:00', presence: '1', full_segment_visible: true,
  evidence_ref: 'test_only.jpg', observed_clear_width_m: null, notes: '', site_id: 'P01',
  parking_layout: '', location_confirmed: true, recorded_at: '2026-10-20T09:00:00+09:00', ...changes,
});
const backup = (records, changes = {}) => ({schema_version: 1, kit_id: payload.kit_id,
  exported_at: '2026-10-20T10:00:00+09:00', records, ...changes});
const valid = changes => C.validateRecord(record(changes), payload, now);

test('all embedded executable JavaScript parses', () => {
  const html = source.match(/_HTML = r"""([\s\S]*?)\r?\n"""/)[1].replace('__CORE__', coreSource);
  for (const script of html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
    if (!script[1].includes('application/json')) assert.doesNotThrow(() => new vm.Script(script[2]));
  }
  assert(!html.includes('download-evaluation'));
});

test('a directly observed positive remains valid with partial visibility', () => {
  const value = valid({presence: '1', full_segment_visible: false});
  assert.equal(value.presence, '1');
  assert.equal(value.full_segment_visible, false);
});

test('absence requires full visibility, evidence and a confirmed boundary', () => {
  assert.equal(valid({presence: '0'}).presence, '0');
  for (const change of [{full_segment_visible: false}, {evidence_ref: ' '}, {location_confirmed: false}]) {
    assert.throws(() => valid({presence: '0', ...change}));
  }
});

test('positive also requires evidence and a confirmed boundary', () => {
  assert.throws(() => valid({evidence_ref: ''}), /파일명/);
  assert.throws(() => valid({location_confirmed: false}), /시작점/);
});

test('unknown preserves a missed location without inventing an evidence image', () => {
  const value = valid({presence: 'unknown', location_confirmed: false,
    full_segment_visible: false, evidence_ref: '', notes: '시험: 시작점 식별 불가'});
  assert.equal(value.presence, 'unknown');
  assert.equal(value.evidence_ref, '');
  assert.throws(() => valid({presence: 'unknown', notes: '  '}), /사유/);
});

test('both the label and visibility need an explicit selection', () => {
  for (const change of [{presence: ''}, {presence: 1}, {full_segment_visible: null},
    {full_segment_visible: 'false'}, {location_confirmed: 'false'}]) {
    assert.throws(() => valid(change));
  }
});

test('timestamps use Korea offset and normalize omitted seconds', () => {
  assert.equal(C.normalizeTime('2026-10-20T08:30'), '2026-10-20T08:30:00+09:00');
  assert.equal(C.normalizeTime('2026-10-20T08:30:00+09:00'), '2026-10-20T08:30:00+09:00');
  assert.equal(C.localNow(now), '2026-10-20T12:00:00');
});

test('impossible dates, other offsets, future dates and reversed record time are rejected', () => {
  for (const value of ['2026-02-30T08:00', '2026-10-20T24:00', '2026-10-20T08:60',
    '2026-10-20T08:00:00Z', '', 'not a date']) assert.throws(() => C.normalizeTime(value));
  assert.throws(() => valid({observed_at: '2026-10-21T08:00'}), /미래/);
  assert.throws(() => valid({recorded_at: '2026-10-21T08:00'}), /미래/);
  assert.throws(() => valid({recorded_at: '2026-10-20T08:00'}), /저장 시각/);
});

test('blank measured width is distinct from an actual zero measurement', () => {
  assert.equal(valid({observed_clear_width_m: null}).observed_clear_width_m, null);
  assert.equal(valid({observed_clear_width_m: 0}).observed_clear_width_m, 0);
  for (const value of ['', '2', -1, Infinity, NaN]) assert.throws(() => valid({observed_clear_width_m: value}), /남은 폭/);
});

test('presence and parking layout cannot contradict one another', () => {
  assert.throws(() => valid({presence: '0', parking_layout: 'two_sides'}), /모순/);
  assert.throws(() => valid({presence: '1', parking_layout: 'none'}), /주차 없음/);
  assert.throws(() => valid({parking_layout: 'invented'}));
});

test('site, segment and road mapping must match the fixed kit', () => {
  for (const change of [{segment_id: 'other'}, {site_id: 'P02'}, {road_name: '다른길'}]) assert.throws(() => valid(change), /키트/);
});

test('unrecognized fields and oversized free text do not enter the backup schema', () => {
  assert.throws(() => valid({presence_probability: .9}), /열 구성/);
  assert.throws(() => valid({notes: 'x'.repeat(4001)}), /길이/);
  assert.throws(() => valid({notes: '\u0000'}), /형식/);
});

test('duplicate segment timestamps are caught after normalization', () => {
  assert.throws(() => C.validateRecords([record(), record({observation_id: 'OBS_test2', observed_at: '2026-10-20T08:30'})], payload, now), /중복/);
  assert.throws(() => C.validateRecords([record(), record({observed_at: '2026-10-20T08:31'})], payload, now), /중복/);
});

test('same-kit JSON import adds only new IDs and repeated identical data is idempotent', () => {
  const existing = [record()];
  const next = record({observation_id: 'OBS_test2', observed_at: '2026-10-20T08:31'});
  const result = C.mergeBackup(existing, backup([record(), next]), payload, now);
  assert.equal(result.added, 1);
  assert.equal(result.records.length, 2);
  assert.equal(existing.length, 1);
  assert.equal(C.mergeBackup(result.records, backup([record(), next]), payload, now).added, 0);
});

test('conflicting content or timestamps rejects an entire import without changing current data', () => {
  const existing = [record()], original = JSON.stringify(existing);
  const next = record({observation_id: 'OBS_test2', observed_at: '2026-10-20T08:31'});
  assert.throws(() => C.mergeBackup(existing, backup([next, record({notes: 'conflict'})]), payload, now), /서로 다른/);
  assert.equal(JSON.stringify(existing), original);
  assert.throws(() => C.mergeBackup(existing, backup([record({observation_id: 'OBS_test3'})]), payload, now), /같은 구간/);
});

test('other kit, unknown schema and malformed imports are rejected', () => {
  for (const change of [{kit_id: 'other'}, {schema_version: 2}, {extra: 'no'}, {records: null}]) {
    assert.throws(() => C.mergeBackup([], backup([], change), payload, now));
  }
});

test('CSV protects formulas while the JSON-compatible record retains raw text', () => {
  for (const text of ['=1+1', '+cmd', '-cmd', '@cmd', '\t=1', '\r=1', '\n=1', '  =1']) assert(C.csvCell(text).startsWith('"\''));
  assert.equal(C.csvCell('a"b,c'), '"a""b,c"');
  const value = record({notes: '=HYPERLINK("example")'});
  assert(C.toCSV([value]).includes('"\'=HYPERLINK(""example"")"'));
  assert.equal(value.notes, '=HYPERLINK("example")');
  assert(C.toCSV([]).startsWith('\ufeffobservation_id,segment_id,road_name,observed_at,presence,'));
});
