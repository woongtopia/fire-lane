import test from 'node:test';
import assert from 'node:assert/strict';
import { readRequestedRoadIds } from './capture-road-filter.js';

test('도로 미지정은 기존 전체 방향, 지정 목록은 원본을 보존한 복사본', () => {
  assert.equal(readRequestedRoadIds({}), null);
  assert.equal(readRequestedRoadIds({road_segment_ids:null}), null);
  const request = {road_segment_ids:['DM-B', 'DM-A']};
  const ids = readRequestedRoadIds(request);
  ids.sort();
  assert.deepEqual(request.road_segment_ids, ['DM-B', 'DM-A']);
  assert.deepEqual(ids, ['DM-A', 'DM-B']);
});

test('잘못된 명시 목록은 전체 방향으로 확대하지 않고 거부', () => {
  for (const road_segment_ids of [[], Array(1), 'DM-A', {}, 0, [''], [' '], [' DM-A'], ['DM-A '],
    ['DM-A\n'], ['DM-\x7f'], [null], [1], ['DM-A','DM-A'], ['x'.repeat(201)],
    Array.from({length:501}, (_, i) => `DM-${i}`)]) {
    assert.throws(() => readRequestedRoadIds({road_segment_ids}), /촬영 대상 도로 ID/);
  }
  assert.equal(readRequestedRoadIds({road_segment_ids:Array.from({length:500}, (_, i) => `DM-${i}`)}).length, 500);
});
