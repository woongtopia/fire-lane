import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { localPositionToLonLat, findVirtualCameraRoad, virtualCameraRegistration } from './virtual-camera-registration.js';

const frame = { source_crs: 'EPSG:4326', metric_crs: 'EPSG:5186', units: 'm',
  ground_axes: ['east', 'north'], height_axis: 'up', origin: [200000, 600000], origin_lonlat: [127, 38] };
const record = (position = [0, 20], heading_deg = 0) => ({ id: 'virtual-cctv-test-session-105', number: 105,
  display_number: 1, session_id: 'test-session', position, heading_deg });
const road = (id, points, polygon) => ({ id, points, source_properties: { seg_uid: id, verdict: 'unknown' },
  width_display: { status: 'GIS_DERIVED_MIN_WIDTH', width_m: 4, polygons: [[polygon]] } });
const northRoad = () => road('north', [[0, 0], [0, 80]], [[-2, 0], [2, 0], [2, 80], [-2, 80]]);
const eastRoad = () => road('east', [[0, 0], [80, 0]], [[0, -2], [80, -2], [80, 2], [0, 2]]);

test('inverse EPSG:5186 matches independent pyproj controls with longitude first', () => {
  // Generated independently with pyproj Transformer.from_crs(4326, 5186, always_xy=True).
  // Tolerance 1e-8° is approximately 1 mm, below scene coordinates serialized to 0.001 m.
  const controls = [
    [[200000, 600000], [127, 38]],
    [[193326.19541297853, 283626.57777030417], [126.92676, 35.14899]],
    [[193517.3930859684, 283785.8647531576], [126.928857, 35.150427]],
    [[208795.16070751104, 588905.1617044737], [127.1, 37.9]],
    [[106756.29003018116, 67876.85393472109], [126, 33.2]],
    [[287438.4481722591, 637103.1280820005], [128, 38.33]],
  ];
  for (const [metric, expected] of controls) {
    const result = localPositionToLonLat(metric.map((value, i) => value - frame.origin[i]), frame);
    result.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) < 1e-8,
      `${metric}: ${value} differs from ${expected[i]}`));
  }
});

test('actual GIS origin is added once and east/north axes are preserved', () => {
  const site = JSON.parse(readFileSync(new URL('../gis/generated/site.json', import.meta.url), 'utf8'));
  const origin = localPositionToLonLat([0, 0], site.frame);
  origin.forEach((value, i) => assert.ok(Math.abs(value - site.frame.origin_lonlat[i]) < 1e-8));
  const point = [193326.19541297853 - site.frame.origin[0], 283626.57777030417 - site.frame.origin[1]];
  const result = localPositionToLonLat(point, site.frame);
  assert.ok(Math.abs(result[0] - 126.92676) < 1e-8);
  assert.ok(Math.abs(result[1] - 35.14899) < 1e-8);
});

test('unsupported coordinates and inconsistent frame origins fail before registration', () => {
  for (const bad of [null, ['0', 0], [NaN, 0], [Infinity, 0], [1e100, 1e100], [0]]) {
    assert.throws(() => localPositionToLonLat(bad, frame), /가상 CCTV 연결 오류/);
  }
  for (const patch of [{ metric_crs: 'EPSG:3857' }, { source_crs: 'EPSG:5186' }, { units: 'ft' },
    { ground_axes: ['north', 'east'] }, { height_axis: 'down' }, { origin_lonlat: [38, 127] },
    { origin: [200001, 600000] }, { origin: [0, 0] }, { origin_lonlat: null }]) {
    assert.throws(() => localPositionToLonLat([0, 0], { ...frame, ...patch }), /가상 CCTV 연결 오류/);
  }
});

test('one containing road accepts either along-road direction but rejects sideways aim', () => {
  const roads = [northRoad()];
  assert.deepEqual(findVirtualCameraRoad(record([1, 20], 0), roads), { road_segment_id: 'north', reason: null });
  assert.equal(findVirtualCameraRoad(record([1, 20], 180), roads).road_segment_id, 'north');
  assert.equal(findVirtualCameraRoad(record([1, 20], 90), roads).road_segment_id, null);
  assert.equal(findVirtualCameraRoad(record([0, 0], 180), roads).road_segment_id, null, 'road behind camera is not selected');
  assert.equal(findVirtualCameraRoad(record([5, 20], 0), roads).road_segment_id, null, 'nearby road is not installation road');
});

test('junction follows selected heading and ambiguous direction stays unassigned', () => {
  const roads = [eastRoad(), northRoad()];
  assert.equal(findVirtualCameraRoad(record([0, 0], 0), roads).road_segment_id, 'north');
  assert.equal(findVirtualCameraRoad(record([0, 0], 90), roads).road_segment_id, 'east');
  const ambiguous = findVirtualCameraRoad(record([0, 0], 45), roads);
  assert.equal(ambiguous.road_segment_id, null);
  assert.match(ambiguous.reason, /여러 개/);
  assert.deepEqual(findVirtualCameraRoad(record([0, 0], 45), roads.toReversed()), ambiguous);
});

test('at a centerline vertex both local forward branches are considered', () => {
  const bent = road('bent', [[0, 0], [0, 20], [20, 20]],
    [[-2, 0], [2, 0], [2, 18], [20, 18], [20, 22], [-2, 22]]);
  assert.equal(findVirtualCameraRoad(record([0, 20], 90), [bent]).road_segment_id, 'bent');
  assert.equal(findVirtualCameraRoad(record([0, 20], 180), [bent]).road_segment_id, 'bent');
  assert.equal(findVirtualCameraRoad(record([0, 20], 0), [bent]).road_segment_id, null);
});

const roadPart = (source, index, points, polygon) => ({
  ...road(source, points, polygon), id: `${source}:part:${index}`, source_id: source, source_id_field: 'seg_uid',
});

test('clipped road pieces use their own position and heading but register the original GIS road ID', () => {
  const roads = [
    roadPart('original-road', 0, [[0, 0], [0, 80]], [[-2, 0], [2, 0], [2, 80], [-2, 80]]),
    roadPart('original-road', 1, [[100, 20], [180, 20]], [[100, 18], [180, 18], [180, 22], [100, 22]]),
  ];
  const before = structuredClone(roads);
  assert.deepEqual(findVirtualCameraRoad(record([0, 20], 0), roads), { road_segment_id: 'original-road', reason: null });
  assert.deepEqual(findVirtualCameraRoad(record([120, 20], 90), roads), { road_segment_id: 'original-road', reason: null });
  assert.equal(findVirtualCameraRoad(record([120, 20], 0), roads).road_segment_id, null);
  assert.equal(findVirtualCameraRoad(record([60, 20], 90), roads).road_segment_id, null, 'do not join disconnected pieces');
  const registered = virtualCameraRegistration(record([120, 20], 90), { frame, roads });
  assert.equal(registered.road_segment_id, 'original-road');
  assert.deepEqual([registered.longitude, registered.latitude], localPositionToLonLat([120, 20], frame));
  assert.deepEqual(roads, before);
});

test('equal-bearing pieces of one source are one candidate, while different sources remain ambiguous', () => {
  const roads = [
    roadPart('original-road', 0, [[0, 0], [0, 40]], [[-2, 0], [2, 0], [2, 40], [-2, 40]]),
    roadPart('original-road', 1, [[0, 10], [0, 80]], [[-2, 10], [2, 10], [2, 80], [-2, 80]]),
  ];
  assert.deepEqual(findVirtualCameraRoad(record(), roads), { road_segment_id: 'original-road', reason: null });
  assert.deepEqual(findVirtualCameraRoad(record(), roads.toReversed()), { road_segment_id: 'original-road', reason: null });
  const other = { ...roads[1], id: 'other-road:part:0', source_id: 'other-road', source_properties: { seg_uid: 'other-road' } };
  assert.match(findVirtualCameraRoad(record(), [...roads, other]).reason, /여러 개/);
});

test('split road mapping retains missing width and inconsistent source ID guards', () => {
  const piece = roadPart('original-road', 0, [[0, 0], [0, 80]], [[-2, 0], [2, 0], [2, 80], [-2, 80]]);
  const unknown = structuredClone(piece); unknown.width_display.status = 'MISSING_WIDTH'; unknown.width_display.width_m = null;
  assert.equal(findVirtualCameraRoad(record(), [unknown]).road_segment_id, null);
  assert.equal(virtualCameraRegistration(record(), { frame, roads: [unknown] }).road_segment_id, null);
  assert.throws(() => findVirtualCameraRoad(record(), [piece, structuredClone(piece)]), /GIS 도로 ID/);
  for (const source_id of ['', null, 5, 'different-road']) {
    assert.throws(() => findVirtualCameraRoad(record(), [{ ...piece, source_id }]), /GIS 도로 ID/);
  }
});

test('unknown width, holes and overlapping equal bearings do not invent a road', () => {
  const unknown = northRoad(); unknown.width_display.status = 'MISSING_WIDTH'; unknown.width_display.width_m = null;
  const before = structuredClone(unknown);
  assert.equal(findVirtualCameraRoad(record(), [unknown]).road_segment_id, null);
  assert.deepEqual(unknown, before);
  const holed = northRoad(); holed.width_display.polygons[0].push([[-1, 19], [1, 19], [1, 21], [-1, 21]]);
  assert.equal(findVirtualCameraRoad(record(), [holed]).road_segment_id, null);
  const duplicateBearing = northRoad(); duplicateBearing.id = 'parallel'; duplicateBearing.source_properties.seg_uid = 'parallel';
  assert.equal(findVirtualCameraRoad(record(), [northRoad(), duplicateBearing]).road_segment_id, null);
});

test('registration contains exact API fields, display number and unchanged source snapshot', () => {
  const site = { frame, roads: [northRoad()] }, input = record();
  const before = JSON.stringify({ site, input });
  const actual = virtualCameraRegistration(input, site);
  assert.deepEqual(Object.keys(actual).sort(), ['camera_id', 'display_number', 'heading_deg', 'latitude', 'longitude', 'road_segment_id']);
  assert.equal(actual.camera_id, input.id);
  assert.equal(actual.display_number, 1, 'display number differs from internal number 105');
  assert.equal(actual.road_segment_id, 'north');
  assert.equal(JSON.stringify({ site, input }), before);
  assert.equal(virtualCameraRegistration(record([0, 20], 90), site).road_segment_id, null);
});

test('invalid IDs, headings and inconsistent GIS source IDs are rejected', () => {
  const site = { frame, roads: [northRoad()] };
  for (const patch of [{ id: 'CCTV-1' }, { id: 'virtual-cctv-test-session-0105' }, { number: 106 },
    { session_id: 'different' }, { display_number: 0 }, { display_number: '1' }, { heading_deg: 360 },
    { heading_deg: '0' }, { heading_deg: NaN }]) {
    assert.throws(() => virtualCameraRegistration({ ...record(), ...patch }, site), /가상 CCTV 연결 오류/);
  }
  const inconsistent = northRoad(); inconsistent.source_properties.seg_uid = 'other';
  assert.throws(() => findVirtualCameraRoad(record(), [inconsistent]), /GIS 도로 ID/);
  assert.throws(() => findVirtualCameraRoad(record(), [northRoad(), northRoad()]), /GIS 도로 ID/);
});
