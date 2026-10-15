import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import vm from 'node:vm';
import test from 'node:test';

const {JSDOM} = createRequire(import.meta.url)('jsdom');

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

test('the shipped observation recorder contains the current generator scripts', () => {
  const generated = fs.readFileSync(new URL('../data/field/parking_presence_pilot_20261013/observation_recorder.html', import.meta.url), 'utf8');
  const template = source.match(/_HTML = r"""([\s\S]*?)\r?\n"""/)[1].replace('__CORE__', coreSource);
  const scripts = html => [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)]
    .filter(match => !match[1].includes('application/json')).map(match => match[2].replace(/\r\n/g, '\n').trim());
  assert.deepEqual(scripts(generated), scripts(template), 'regenerate the shipped HTML after changing its core or UI script');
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

// Synthetic sites and observations exercise the executable page, not just its pure helpers.
const pagePayload = {...payload, sites: [
  {...payload.sites[0], seg_label: '시험 구간 1', length_m: 10,
    coordinates: [[126.9, 35.1], [126.9001, 35.1]],
    start_lat: 35.1, start_lon: 126.9, end_lat: 35.1, end_lon: 126.9001},
  {site_id: 'P02', segment_id: 'seg2', road_name: '시험도로 2', seg_label: '시험 구간 2', length_m: 10,
    coordinates: [[126.901, 35.1], [126.9011, 35.1]],
    start_lat: 35.1, start_lon: 126.901, end_lat: 35.1, end_lon: 126.9011},
], context: []};
const pageHTML = source.match(/_HTML = r"""([\s\S]*?)\r?\n"""/)[1]
  .replace('__CORE__', coreSource).replace('__PAYLOAD__', JSON.stringify(pagePayload))
  .replace('__PRINT_SITES__', '').replace('__PAPER_ROWS__', '');
const storageKey = `parking-observation:${payload.kit_id}:v1`;
const tick = () => new Promise(resolve => setImmediate(resolve));

function browserGroup(t, initial = null) {
  const values = new Map(initial === null ? [] : [[storageKey, initial]]);
  const tabs = [], tails = new Map();
  let readFails = false, writeFails = false, writes = 0, gate = null;
  const locks = {request(name, options, callback) {
    const run = typeof options === 'function' ? options : callback;
    const next = (tails.get(name) || Promise.resolve()).then(async () => {
      if (gate) await gate;
      return run({name, mode: 'exclusive'});
    });
    tails.set(name, next.catch(() => {}));
    return next;
  }};
  const group = {
    values, get writes() { return writes; },
    failReads(value = true) { readFails = value; },
    failWrites(value = true) { writeFails = value; },
    holdLocks() { let release; gate = new Promise(resolve => {release = resolve;});
      return () => {gate = null; release();}; },
    async flush() {
      // File.text(), DOM handlers, and LockManager promises each add a microtask turn.
      for (let i = 0; i < 3; i++) { await tick(); await Promise.all([...tails.values()]); }
    },
    open({noLocks = false, rejectLocks = false} = {}) {
      const downloads = [], blobs = new Map();
      const dom = new JSDOM(pageHTML, {url: 'https://observation.test/recorder.html',
        runScripts: 'dangerously', beforeParse(window) {
          const NativeDate = window.Date;
          window.Date = class extends NativeDate {
            constructor(...args) { super(...(args.length ? args : [now])); }
            static now() { return now; }
          };
          Object.defineProperty(window, 'localStorage', {value: {
            getItem(key) { if (readFails) throw new Error('test read failure'); return values.get(key) ?? null; },
            setItem(key, value) { if (writeFails) throw new Error('test quota exceeded'); values.set(key, value); writes++; },
            removeItem(key) { values.delete(key); },
            clear() { values.clear(); },
          }});
          if (!noLocks) Object.defineProperty(window.navigator, 'locks', {value: rejectLocks ? {
            request() { return Promise.reject(new Error('test lock access denied')); },
          } : locks});
          window.Blob = Blob;
          window.URL.createObjectURL = blob => {
            const url = `blob:https://observation.test/${blobs.size}`; blobs.set(url, blob); return url;
          };
          window.URL.revokeObjectURL = () => {};
          window.HTMLAnchorElement.prototype.click = function () {
            downloads.push({filename: this.download, blob: blobs.get(this.href)});
          };
        }});
      const {window} = dom, $ = id => window.document.getElementById(id);
      const tab = {window, $, downloads,
        input(evidence, minute = '30') {
          $('observed-at').value = `2026-10-20T08:${minute}:00`;
          $('presence').value = '1'; $('visible').value = 'true';
          $('location').checked = true; $('evidence').value = evidence;
        },
        submit() { $('form').dispatchEvent(new window.Event('submit', {bubbles: true, cancelable: true})); },
        importRecords(records) {
          const text = JSON.stringify(backup(records));
          Object.defineProperty($('import'), 'files', {configurable: true,
            value: [{size: text.length, text: async () => text}]});
          $('import').dispatchEvent(new window.Event('change', {bubbles: true}));
        },
        async download(kind = 'json') {
          const before = downloads.length; $(`download-${kind}`).click(); await group.flush();
          assert.equal(downloads.length, before + 1, 'a downloadable backup must be produced');
          return downloads.at(-1).blob.text();
        },
        unloadWarns() {
          const event = new window.Event('beforeunload', {cancelable: true}); window.dispatchEvent(event);
          return event.defaultPrevented;
        },
        notifyStorage(key = storageKey) {
          const event = new window.Event('storage');
          Object.defineProperties(event, {key: {value: key}, newValue: {value: values.get(key) ?? null},
            storageArea: {value: window.localStorage}});
          window.dispatchEvent(event);
        },
      };
      tabs.push(tab); return tab;
    },
  };
  t.after(() => { for (const tab of tabs) tab.window.close(); });
  return group;
}

test('page restores existing version 1 browser records without rewriting them', async t => {
  const original = JSON.stringify(backup([record()])), group = browserGroup(t, original), tab = group.open();
  assert.match(tab.$('count').textContent, /1건/);
  assert.equal(group.values.get(storageKey), original);
  assert.equal(group.writes, 0);
  assert.equal(JSON.parse(await tab.download()).records[0].observation_id, 'OBS_test1');
});

test('two stale tabs preserve both observations across sequential saves and reload', async t => {
  const group = browserGroup(t), a = group.open(), b = group.open();
  a.input('tab-a.jpg'); a.submit(); await group.flush();
  b.input('tab-b.jpg', '31'); b.submit(); await group.flush();
  assert.deepEqual(JSON.parse(group.values.get(storageKey)).records.map(r => r.evidence_ref).sort(),
    ['tab-a.jpg', 'tab-b.jpg']);
  assert.match(b.$('count').textContent, /2건/);
  assert.match(group.open().$('count').textContent, /2건/);
});

test('the newest observation remains visible when a stale tab merges twenty stored records', async t => {
  const group = browserGroup(t), stale = group.open(), other = group.open();
  other.importRecords(Array.from({length: 20}, (_, index) => record({
    observation_id: `OBS_previous_${index}`,
    observed_at: `2026-10-20T08:${String(index).padStart(2, '0')}:00`,
    evidence_ref: `previous-${index}.jpg`,
  })));
  await group.flush();
  stale.input('newest.jpg', '30'); stale.submit(); await group.flush();
  assert.match(stale.$('count').textContent, /21건/);
  assert.equal(stale.$('records').children.length, 20);
  assert.match(stale.$('records').firstElementChild.textContent, /newest\.jpg/);
  assert.equal(JSON.parse(group.values.get(storageKey)).records.at(-1).evidence_ref, 'newest.jpg');
});

test('simultaneous submissions serialize the entire read-merge-write operation', async t => {
  const group = browserGroup(t), a = group.open(), b = group.open(), release = group.holdLocks();
  a.input('simultaneous-a.jpg'); b.input('simultaneous-b.jpg', '31'); a.submit(); b.submit();
  await tick(); assert.equal(group.writes, 0);
  release(); await group.flush();
  assert.deepEqual(JSON.parse(group.values.get(storageKey)).records.map(r => r.evidence_ref).sort(),
    ['simultaneous-a.jpg', 'simultaneous-b.jpg']);
});

test('a concurrent save and JSON import preserve both records and repeated import is idempotent', async t => {
  const group = browserGroup(t), a = group.open(), b = group.open(), release = group.holdLocks();
  const imported = record({observation_id: 'OBS_import', observed_at: '2026-10-20T08:31', evidence_ref: 'import.jpg'});
  a.input('saved.jpg'); a.submit(); b.importRecords([imported]);
  await tick(); release(); await group.flush();
  assert.deepEqual(JSON.parse(group.values.get(storageKey)).records.map(r => r.evidence_ref).sort(),
    ['import.jpg', 'saved.jpg']);
  b.importRecords([imported]); await group.flush();
  assert.equal(JSON.parse(group.values.get(storageKey)).records.length, 2);
});

test('pending first save blocks duplicate submissions, changing sites and premature downloads', async t => {
  const group = browserGroup(t), tab = group.open(), release = group.holdLocks();
  tab.input('busy.jpg'); tab.submit(); await tick();
  assert.equal(tab.$('site').disabled, true);
  assert.equal(tab.$('import-button').disabled, true);
  assert.equal(tab.$('form').querySelector('[type="submit"]').disabled, true);
  assert.equal(tab.unloadWarns(), true, 'the pending first record also needs unload protection');
  tab.submit(); tab.$('download-json').click(); tab.$('download-csv').click();
  const selected = tab.$('site').value;
  tab.$('map').querySelector('.site:not(.selected)').dispatchEvent(new tab.window.Event('click'));
  assert.equal(tab.$('site').value, selected);
  assert.equal(tab.downloads.length, 0);
  release(); await group.flush();
  assert.equal(JSON.parse(group.values.get(storageKey)).records.length, 1);
  assert.equal(tab.$('site').disabled, false);
});

test('a cross-tab timestamp conflict preserves stored bytes and the rejected record for JSON backup', async t => {
  const group = browserGroup(t), a = group.open(), b = group.open();
  a.input('first.jpg'); a.submit(); await group.flush();
  const original = group.values.get(storageKey), writes = group.writes;
  b.input('conflicting.jpg'); b.submit(); await group.flush();
  assert.equal(group.values.get(storageKey), original);
  assert.equal(group.writes, writes);
  assert.equal(b.$('storage-status').classList.contains('error'), true);
  assert.equal(b.unloadWarns(), true);
  assert.deepEqual(JSON.parse(await b.download()).records.map(r => r.evidence_ref), ['conflicting.jpg']);
  assert.equal(group.values.get(storageKey), original);
});

test('a stale import with conflicting observation ID cannot replace another tab record', async t => {
  const group = browserGroup(t), a = group.open(), b = group.open();
  a.input('id-original.jpg'); a.submit(); await group.flush();
  const original = group.values.get(storageKey), storedRecord = JSON.parse(original).records[0];
  b.importRecords([{...storedRecord, notes: 'same ID but different content'}]); await group.flush();
  assert.equal(group.values.get(storageKey), original);
  assert.equal(b.$('storage-status').classList.contains('error'), true);
  assert.equal(JSON.parse(await b.download()).records[0].notes, 'same ID but different content');
  assert.equal(group.values.get(storageKey), original);
});

test('an unreadable backup at page startup is never overwritten by a new observation', async t => {
  const original = '{unreadable version 1 backup', group = browserGroup(t, original), tab = group.open();
  tab.input('recovery.jpg'); tab.submit(); await group.flush();
  assert.equal(group.values.get(storageKey), original);
  assert.equal(group.writes, 0);
  assert.equal(tab.unloadWarns(), true);
  assert.deepEqual(JSON.parse(await tab.download()).records.map(r => r.evidence_ref), ['recovery.jpg']);
});

for (const failure of ['malformed', 'read', 'write', 'no locks', 'rejected locks']) {
  test(`page preserves observations as downloadable JSON after ${failure} failure`, async t => {
    const group = browserGroup(t), tab = group.open({noLocks: failure === 'no locks', rejectLocks: failure === 'rejected locks'});
    if (failure === 'malformed') group.values.set(storageKey, '{broken original');
    if (failure === 'read') group.failReads();
    if (failure === 'write') group.failWrites();
    const original = group.values.get(storageKey);
    tab.input('unsaved.jpg'); tab.submit(); await group.flush();
    assert.equal(group.values.get(storageKey), original, 'failed persistence must not replace the original');
    assert.equal(group.writes, 0);
    assert.equal(tab.$('storage-status').classList.contains('error'), true);
    assert.equal(tab.unloadWarns(), true);
    assert.deepEqual(JSON.parse(await tab.download()).records.map(r => r.evidence_ref), ['unsaved.jpg']);
  });
}

test('JSON and CSV exports refresh a stale tab even before its storage event arrives', async t => {
  const group = browserGroup(t), a = group.open(), b = group.open();
  a.input('export-a.jpg'); a.submit(); await group.flush();
  b.input('export-b.jpg', '31'); b.submit(); await group.flush();
  const writes = group.writes;
  assert.deepEqual(JSON.parse(await a.download()).records.map(r => r.evidence_ref).sort(), ['export-a.jpg', 'export-b.jpg']);
  const csv = await a.download('csv');
  assert.match(csv, /export-a\.jpg/); assert.match(csv, /export-b\.jpg/);
  assert.equal(group.writes, writes, 'export refresh only reads and merges');
});

test('storage notifications refresh records without writing back or clearing an unfinished form', async t => {
  const group = browserGroup(t), a = group.open(), b = group.open();
  a.input('unfinished.jpg', '31'); b.input('notified.jpg'); b.submit(); await group.flush();
  const writes = group.writes;
  const event = new a.window.Event('storage');
  Object.defineProperties(event, {key: {value: storageKey}, newValue: {value: group.values.get(storageKey)},
    storageArea: {value: a.window.localStorage}});
  a.window.dispatchEvent(event);
  await group.flush();
  assert.match(a.$('count').textContent, /1건/);
  assert.equal(a.$('evidence').value, 'unfinished.jpg');
  assert.equal(group.writes, writes);
});

for (const change of ['key removal', 'storage clear', 'empty backup', 'partial backup']) {
  test(`a ${change} notification preserves memory and requires backup without restoring storage`, async t => {
    const group = browserGroup(t), tab = group.open(), other = group.open();
    tab.input('retained-first.jpg'); tab.submit(); await group.flush();
    tab.input('retained-second.jpg', '31'); tab.submit(); await group.flush();
    const storedRecords = JSON.parse(group.values.get(storageKey)).records;
    assert.equal(tab.unloadWarns(), false, 'successful storage initially protects both records');
    if (change === 'key removal') other.window.localStorage.removeItem(storageKey);
    if (change === 'storage clear') other.window.localStorage.clear();
    if (change === 'empty backup') other.window.localStorage.setItem(storageKey, JSON.stringify(backup([])));
    if (change === 'partial backup') other.window.localStorage.setItem(storageKey, JSON.stringify(backup(storedRecords.slice(0, 1))));
    const changedStorage = group.values.get(storageKey), writes = group.writes;
    tab.notifyStorage(change === 'storage clear' ? null : storageKey); await group.flush();
    assert.match(tab.$('count').textContent, /2건/);
    assert.equal(tab.unloadWarns(), true, 'records missing from storage need unload protection');
    assert.equal(tab.$('storage-status').classList.contains('error'), true);
    assert.match(tab.$('storage-status').textContent, /JSON/);
    assert.deepEqual(JSON.parse(await tab.download()).records, storedRecords, 'JSON retains every in-memory observation');
    assert.equal(tab.unloadWarns(), true, 'requesting a download does not prove that the user saved the file');
    assert.equal(group.values.get(storageKey), changedStorage, 'refresh and export must not undo external removal');
    assert.equal(group.writes, writes, 'no automatic storage writes after removal or replacement');
  });
}

for (const change of ['key removal', 'storage clear', 'empty backup']) {
  test(`a ${change} notification on a fresh empty page does not report unsaved records`, async t => {
    const group = browserGroup(t), tab = group.open(), other = group.open();
    if (change === 'key removal') other.window.localStorage.removeItem(storageKey);
    if (change === 'storage clear') other.window.localStorage.clear();
    if (change === 'empty backup') other.window.localStorage.setItem(storageKey, JSON.stringify(backup([])));
    const writes = group.writes;
    tab.notifyStorage(change === 'storage clear' ? null : storageKey); await group.flush();
    assert.match(tab.$('count').textContent, /0건/);
    assert.equal(tab.unloadWarns(), false);
    assert.equal(tab.$('storage-status').classList.contains('error'), false);
    assert.deepEqual(JSON.parse(await tab.download()).records, []);
    assert.equal(group.writes, writes);
  });
}

test('a complete stored backup remains saved after a storage notification', async t => {
  const group = browserGroup(t), tab = group.open();
  tab.input('still-stored.jpg'); tab.submit(); await group.flush();
  const original = group.values.get(storageKey), writes = group.writes;
  tab.notifyStorage(); await group.flush();
  assert.match(tab.$('count').textContent, /1건/);
  assert.equal(tab.unloadWarns(), false);
  assert.equal(tab.$('storage-status').classList.contains('error'), false);
  assert.equal(group.values.get(storageKey), original);
  assert.equal(group.writes, writes);
});

test('an equally sized replacement backup cannot hide a missing in-memory observation', async t => {
  const group = browserGroup(t), tab = group.open(), other = group.open();
  tab.input('kept-in-memory.jpg'); tab.submit(); await group.flush();
  const replacement = JSON.stringify(backup([record({observation_id: 'OBS_replacement',
    observed_at: '2026-10-20T08:31:00+09:00', evidence_ref: 'replacement.jpg'})]));
  other.window.localStorage.setItem(storageKey, replacement);
  const writes = group.writes;
  tab.notifyStorage(); await group.flush();
  assert.match(tab.$('count').textContent, /2건/);
  assert.equal(tab.unloadWarns(), true);
  assert.equal(tab.$('storage-status').classList.contains('error'), true);
  assert.match(tab.$('storage-status').textContent, /JSON/);
  assert.deepEqual(JSON.parse(await tab.download()).records.map(r => r.evidence_ref).sort(),
    ['kept-in-memory.jpg', 'replacement.jpg']);
  assert.equal(group.values.get(storageKey), replacement);
  assert.equal(group.writes, writes);
});

test('a successful user-initiated save after deletion restores saved status for all retained records', async t => {
  const group = browserGroup(t), tab = group.open(), other = group.open();
  tab.input('before-deletion.jpg'); tab.submit(); await group.flush();
  other.window.localStorage.removeItem(storageKey); tab.notifyStorage(); await group.flush();
  assert.equal(tab.unloadWarns(), true);
  assert.equal(group.values.has(storageKey), false);
  const writes = group.writes;
  tab.input('explicit-new-save.jpg', '31'); tab.submit(); await group.flush();
  assert.deepEqual(JSON.parse(group.values.get(storageKey)).records.map(r => r.evidence_ref).sort(),
    ['before-deletion.jpg', 'explicit-new-save.jpg']);
  assert.equal(group.writes, writes + 1);
  assert.equal(tab.unloadWarns(), false);
  assert.equal(tab.$('storage-status').classList.contains('error'), false);
  assert.match(group.open().$('count').textContent, /2건/);
});

test('an unrelated key removal does not change saved observation status', async t => {
  const group = browserGroup(t), tab = group.open(), other = group.open();
  tab.input('unrelated.jpg'); tab.submit(); await group.flush();
  const original = group.values.get(storageKey), status = tab.$('storage-status').textContent, writes = group.writes;
  other.window.localStorage.removeItem('other-kit'); tab.notifyStorage('other-kit'); await group.flush();
  assert.equal(tab.unloadWarns(), false);
  assert.equal(tab.$('storage-status').textContent, status);
  assert.equal(group.values.get(storageKey), original);
  assert.equal(group.writes, writes);
});
