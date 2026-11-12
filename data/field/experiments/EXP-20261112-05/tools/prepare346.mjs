/* #346 input preparation only. Run after experiment preregistration.
 * node prepare346.mjs --repo <clean fixed-dev> --out <input-dir> [--base-scenario <real UI export>]
 * No AI, screenshots, server writes, source edits, KPI verdicts, or route/color guesses.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const FIXED_COMMIT = '1c20c7f729f8445886e8a31bc1c7029dc57492e1';
const args = Object.fromEntries(process.argv.slice(2).reduce((out, value, i, all) => {
  if (i % 2 === 0) out.push([value.replace(/^--/, ''), all[i + 1]]);
  return out;
}, []));
if (!args.repo || !args.out) throw new Error('Required: --repo <clean fixed-dev> --out <input-dir>');
const repo = path.resolve(args.repo), out = path.resolve(args.out);
const git = (...values) => execFileSync('git', ['-C', repo, ...values], { encoding: 'utf8' }).trim();
if (git('rev-parse', 'HEAD') !== FIXED_COMMIT) throw new Error('Repository HEAD differs from fixed dev commit');
if (git('diff', '--name-only', 'HEAD', '--', 'scene3d') || git('ls-files', '--others', '--exclude-standard', '--', 'scene3d')) {
  throw new Error('Use a clean original scene3d tree; local wall/manhole/lighting changes are outside this preparation');
}
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sources = [];
async function bytes(relative) {
  const value = await fs.readFile(path.join(repo, relative));
  sources.push({ path: relative, sha256: sha256(value), bytes: value.length });
  return value;
}
const load = relative => import(pathToFileURL(path.join(repo, relative)).href);
const [{ loadExpandedCctvReview }, { createTrialState }, { azimuthDeg }, { vehicleFootprint },
  { cameraGeometry }, { TRIAL_OPTICS }, { createRoadPlacement }] = await Promise.all([
  load('scene3d/cctv/expansion-review.js'), load('scene3d/vehicles/playground/state.js'),
  load('scene3d/core/geometry.js'), load('scene3d/core/placement.js'),
  load('scene3d/cctv/camera-math.js'), load('scene3d/cctv/review-data.js'),
  load('scene3d/vehicles/playground/road-placement.js'),
]);
const siteBytes = await bytes('scene3d/gis/generated/site.json');
const cameraBytes = await bytes('scene3d/cctv/generated/cameras.json');
const { site, cameras, roadSites } = await loadExpandedCctvReview({
  siteBytes, cameraBytes, gisExpansionUrl: 'scene3d/gis/generated/expansion.json',
  cameraExpansionUrl: 'scene3d/cctv/generated/camera-expansion.json',
  fetcher: async relative => { const data = await bytes(relative); return {
    ok: true, arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
  }; },
});
const profile = JSON.parse(await bytes('scene3d/vehicles/profile.json'));
await bytes('scene3d/vehicles/generated/' + profile.asset);
const dimensions = { length: profile.dimensions_m.length, width: profile.dimensions_m.mirror_width,
  height: profile.dimensions_m.height };
const trial = createTrialState({ site, profile });
const targets = [
  { key: 'road56', road_id: 'DM-193325-283628-1GLE', site_id: 'gis-cctv-site-56', ratio: 0.5,
    heading_offset_deg: 90, direction_id: 'gis-cctv-site-56:DM-193325-283628-1GLE:south' },
  { key: 'road54', road_id: 'DM-193327-283490-U9HZ', site_id: 'gis-cctv-site-54', ratio: 0.7,
    heading_offset_deg: 0, direction_id: 'gis-cctv-site-54:DM-193327-283490-U9HZ:east' },
];
const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
const local = (point, origin) => point.map((value, i) => value - origin[i]);
const merge = intervals => intervals.sort((a, b) => a[0] - b[0]).reduce((all, next) => {
  const last = all.at(-1);
  if (last && next[0] <= last[1]) last[1] = Math.max(last[1], next[1]);
  else all.push([...next]);
  return all;
}, []);
function subtract(available, occupied) {
  return occupied.reduce((current, [lo, hi]) => current.flatMap(([a, b]) => {
    if (hi <= a || lo >= b) return [[a, b]];
    return [...(lo > a ? [[a, Math.min(lo, b)]] : []), ...(hi < b ? [[Math.max(hi, a), b]] : [])];
  }), available.map(interval => [...interval]));
}
// Intersect supplied polygon coordinates with the perpendicular measurement line.
// The half-open edge rule avoids counting a vertex twice. No tolerance/policy number is introduced.
function ringIntervals(ring, center, forward, right) {
  const hits = [];
  for (let i = 0; i < ring.length; i++) {
    const a = local(ring[i], center), b = local(ring[(i + 1) % ring.length], center);
    const u = dot(a, forward), v = dot(b, forward);
    if ((u <= 0 && v > 0) || (v <= 0 && u > 0)) {
      const ratio = -u / (v - u);
      hits.push(dot(a, right) + ratio * (dot(b, right) - dot(a, right)));
    }
  }
  hits.sort((a, b) => a - b);
  if (hits.length % 2) throw new Error('Odd polygon intersection count: do not infer missing geometry');
  return hits.flatMap((value, i) => i % 2 ? [] : [[value, hits[i + 1]]]);
}
function polygonIntervals(rings, center, forward, right) {
  return subtract(ringIntervals(rings[0], center, forward, right),
    merge(rings.slice(1).flatMap(ring => ringIntervals(ring, center, forward, right))));
}
function projectPoint(point, height, geometry) {
  const delta = [point[0] - geometry.position[0], height - geometry.position[1], -point[1] - geometry.position[2]];
  const depth = dot(delta, geometry.forward);
  const x = dot(delta, geometry.right) / depth / Math.tan(TRIAL_OPTICS.horizontal_fov_deg * Math.PI / 360);
  const y = dot(delta, geometry.up) / depth / Math.tan(geometry.vertical_fov_deg * Math.PI / 360);
  return { east_north_m: point, height_m: height, depth_m: depth, ndc: [x, y],
    inside_frustum: depth >= geometry.near && depth <= geometry.far && Math.abs(x) <= 1 && Math.abs(y) <= 1 };
}
const prepared = targets.map(target => {
  const road = site.roads.find(value => value.id === target.road_id);
  if (!road || road.points.length !== 2) throw new Error('Preparation supports the declared straight two-point road only');
  const [a, b] = road.points, vector = local(b, a), length = Math.hypot(...vector);
  const forward = vector.map(value => value / length), right = [forward[1], -forward[0]];
  const center = a.map((value, i) => value + vector[i] * target.ratio);
  const record = { id: 'trial-vehicle-1', label: `${target.key} SUV input`, source_kind: 'VEHICLE_TRIAL',
    value_status: 'TEST', object_role: 'obstruction', model_id: profile.model_id, size_basis: 'WITH_MIRRORS',
    dimensions_m: dimensions, center_m: center, heading_deg: azimuthDeg(a, b) + target.heading_offset_deg };
  const restored = trial.prepareRestore([record]);
  if (!restored.ok) throw new Error(`${target.key}: ${restored.code} ${restored.reason}`);
  const footprint = vehicleFootprint(center, record.heading_deg, dimensions);
  const targetContainment = createRoadPlacement([road]).check(footprint);
  if (!targetContainment.ok) throw new Error(`${target.key}: SUV leaves its individual target road polygon`);
  const stations = footprint.map(point => dot(local(point, a), forward));
  if (stations.some(value => value <= 0 || value >= length)) {
    throw new Error(`${target.key}: SUV reaches the straight segment end or intersection`);
  }
  const roadIntervals = merge(road.width_display.polygons.flatMap(rings => polygonIntervals(rings, center, forward, right)));
  const containing = roadIntervals.find(([lo, hi]) => lo < 0 && hi > 0);
  if (!containing) throw new Error('Measurement origin is not inside the target road polygon');
  const unionIntervals = merge(site.roads.flatMap(value => value.width_display?.polygons ?? [])
    .flatMap(rings => polygonIntervals(rings, center, forward, right)));
  const unionContaining = unionIntervals.find(([lo, hi]) => lo < 0 && hi > 0);
  // Different target-vs-union sections would mean this is not an isolated straight measurement.
  if (!unionContaining || unionContaining.some((v, i) => v !== containing[i])) {
    throw new Error(`${target.key}: adjacent rendered road changes the measurement line; choose a new section`);
  }
  const occupied = ringIntervals(footprint, center, forward, right), free = subtract([containing], occupied);
  const directionList = roadSites.get(target.site_id).directions;
  const direction = directionList.find(value => value.id === target.direction_id);
  if (!direction) throw new Error('Declared CCTV direction is absent');
  const camera = cameras.find(value => value.id === target.site_id);
  const geometry = cameraGeometry({ ...TRIAL_OPTICS, position: direction.position, heading_deg: direction.heading_deg });
  const projection = footprint.flatMap(point => [0, dimensions.height].map(height => projectPoint(point, height, geometry)));
  if (!projection.every(value => value.inside_frustum)) throw new Error(`${target.key}: SUV bounding-box corner leaves the original camera frustum`);
  const line = containing.map(t => center.map((value, i) => value + right[i] * t));
  return { ...target, road, forward_unit: forward, right_unit: right, center_m: center,
    measurement_line_m: line, geometric_road_width_m: containing[1] - containing[0],
    road_interval_m: containing, obstacle_interval_m: occupied, free_intervals_m: free,
    geometric_remaining_width_m: Math.max(...free.map(([lo, hi]) => hi - lo)),
    placement: restored.records[0], placement_footprint_m: footprint,
    original_trial_placement_check: 'PASSED',
    individual_target_containment_check: 'PASSED', straight_segment_length_m: length,
    footprint_longitudinal_stations_m: stations,
    camera: { site_id: target.site_id, cctv_site_id: camera.source_properties.cctv_site_id,
      gctv_number: cameras.findIndex(value => value.id === target.site_id) + 1,
      direction_number: directionList.findIndex(value => value.id === direction.id) + 1,
      direction, optics: TRIAL_OPTICS },
    projection, visual_occlusion_check: 'NOT_EXECUTED_REQUIRES_ACTUAL_CAPTURE',
  };
});
const scenarios = [
  { key: 'normal', placements: [], purpose: '장애물 없는 입력 기준·빈 도로 진단, 폭 KPI 표본 아님' },
  { key: 'road56-blocked', placements: [prepared[0].placement], purpose: 'road56 가로 SUV 입력; 실제 AI 색·GIS 우회 미검증' },
  { key: 'road54-blocked', placements: [prepared[1].placement], purpose: 'road54 종단 평행 중앙 SUV 입력; 실제 AI 색·GIS 경로 없음 미검증' },
];
const result = { schema: 'firelane.issue346.input-preparation.v1', created_at: new Date().toISOString(),
  fixed_commit: FIXED_COMMIT, purpose: '3D 담당 재현 입력 준비, KPI/전체 이슈 완료 아님',
  sources, profile, targets: prepared, scenarios,
  expected_vehicle_widths_m: [1.9, 2.5], expected_vehicle_width_basis: 'CONNECT §5.1 team inputs; unchanged',
  measurement_basis: '3D 표시 도로 폴리곤 단면 − 저장 차량 치수 직사각형 점유구간; 큰 연속 빈틈. AI·GIS 상태·경로와 독립.',
  limitations: [ '현장 독립 실측 아님; GIS 기반 표시 기하와 같은 축척을 공유함',
    '미러폭 포함 고정 모델의 직사각형 외곽 기준, 실제 세부 메시의 굴곡·높이별 틈을 측정한 것이 아님',
    '카메라 절두체 검사에 건물·장애물 차폐는 포함되지 않음; 실제 원본 PNG로 확인 필요',
    '정상/우회/진입불가 경로와 차량별 색은 GIS 검증 전 미확정',
    '프레임·위치 선정에 사용한 자료이므로 독립 KPI 평가자료로 보고하지 않음' ],
};
await fs.mkdir(out, { recursive: true });
await fs.writeFile(path.join(out, 'candidate-inputs.json'), JSON.stringify(result, null, 2) + '\n');
if (args['base-scenario']) {
  const baselineBytes = await fs.readFile(path.resolve(args['base-scenario']));
  const baseline = JSON.parse(baselineBytes);
  const { readScenario } = await load('scene3d/integrated/scenario-session.js');
  const clean = readScenario(JSON.stringify(baseline), baseline.scene_fingerprint);
  if (clean.placements.length || clean.faults.length || clean.virtual_cameras.length) {
    throw new Error('Baseline must be an original empty scene export with no injected faults or user cameras');
  }
  for (const scenario of scenarios) {
    const document = { ...structuredClone(clean), placements: structuredClone(scenario.placements) };
    const dir = path.join(out, scenario.key); await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'scenario.json'), JSON.stringify(document, null, 2) + '\n');
  }
  await fs.writeFile(path.join(out, 'baseline-source.json'), JSON.stringify({
    path: path.resolve(args['base-scenario']), sha256: sha256(baselineBytes), scene_fingerprint: clean.scene_fingerprint,
    preserved_fields: ['environment', 'view', 'faults', 'virtual_cameras', 'selection', 'panels', 'saved_at'],
  }, null, 2) + '\n');
}
console.log(JSON.stringify({ status: 'INPUT_PREPARATION_ONLY', output: out,
  scenarios_written: Boolean(args['base-scenario']), targets: prepared.map(value => ({ key: value.key,
    gctv: `${value.camera.gctv_number}-${value.camera.direction_number}`,
    road_width_m: value.geometric_road_width_m, remaining_width_m: value.geometric_remaining_width_m })) }));
