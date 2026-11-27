// 합성 병합 검사와 로컬 생성 자료 검사를 구분한다. 현장 위치·가시성 검사가 아니다.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mergeCctvExpansion, loadExpandedCctvReview } from "./expansion-review.js";
import { mergeGisExpansion } from "../gis/expansion.js";
import { getRoadDisplayPoints } from "../gis/road-width-review.js";
import { cameraGeometry } from "./camera-math.js";
import { trialSettings } from "./review-data.js";
import { createDirectionSelection } from "./direction-selection.js";
import { createCameraSearchIndex, filterCameraSites } from "./camera-search.js";
import { createVirtualCameraState } from "./virtual-camera-state.js";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
const frame = () => ({
  source_crs: "EPSG:4326", metric_crs: "EPSG:5186", origin: [200000, 500000],
  origin_lonlat: [127, 37], units: "m", ground_axes: ["east", "north"],
  height_axis: "up", coordinate_quantization_m: 0.001,
});
const road = (id, points) => {
  const [a, b] = [points[0], points.at(-1)];
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const dx = -(b[1] - a[1]) * 2 / length, dy = (b[0] - a[0]) * 2 / length;
  const ring = [[a[0] + dx, a[1] + dy], [b[0] + dx, b[1] + dy],
    [b[0] - dx, b[1] - dy], [a[0] - dx, a[1] - dy], [a[0] + dx, a[1] + dy]];
  return { id, source_id: id, name: "합성 시험 도로", selected: false, points,
    width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: 4,
      source_field: "width_min_m", source: "ngii1k", polygons: [[ring]] } };
};
const camera = (index, position) => ({
  id: `gis-cctv-site-${index}`, source_feature_index: index, position, lonlat: [127, 37],
  label: `합성 시험 지점 ${index}`, position_status: "GIS_POSITION_UNVERIFIED",
  height_m: null, heading_deg: null, tilt_deg: null, horizontal_fov_deg: null,
  source_properties: { "카메라대수": 3, "촬영방면": "360도" },
});
const teamCamera = () => ({...camera(0, [500, 20]),
  id:"CCTV-b2353ec753b15bbb98ab7609644b2641", source_feature_index:null,
  team_source_feature_index:0, source_path:"web/real-cctv-sites.geojson", source_sha256:"e".repeat(64),
  source_properties:{cctv_site_id:"CCTV-b2353ec753b15bbb98ab7609644b2641"}});
const freezeDeep = (value) => {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
  return value;
};

function fixture() {
  const hashes = { site: "a".repeat(64), baseCameras: "b".repeat(64), gisExpansion: "c".repeat(64) };
  const scope = { label: "합성 확장 표시 구역", scope_sha256: "d".repeat(64), display_buffer_m: 20,
    meaning: "합성 도로 범위의 등록 지점을 화면에 표시한다." };
  const baseSite = {
    kind: "REAL_GIS_REVIEW", version: 1, frame: frame(),
    roads: [0, 100, 200, 300].map((east, i) => road(`old-${i}`, [[east, 0], [east, 80]])),
    buildings: [], landmarks: [], bounds: [0, 0, 300, 80], selection: { label: "기존 합성 구간" },
    sources: ["roads", "buildings", "poi"].map((role, i) => ({
      role, path: `synthetic/${role}.geojson`, sha256: String(i + 1).repeat(64),
    })),
    warnings: ["합성 GIS 자료"],
  };
  const baseData = {
    kind: "CCTV_POSITION_REVIEW", version: 1, frame: structuredClone(baseSite.frame),
    source: { path: "synthetic/cctv.geojson", sha256: "e".repeat(64) },
    site_sha256: hashes.site, selection: { meaning: "기존 합성 지점" },
    cameras: [51, 52, 54, 55].map((index, i) => camera(index, [i * 100 + 4, 26])),
    warnings: ["합성 CCTV 자료"],
  };
  // 확장 도로를 기존 지점에도 사용해야 한다. 기존 북남 도로를 쓰면 회귀가 드러난다.
  const gisExtension = {
    kind: "GIS_AREA_EXPANSION", version: 1, base_site_sha256: hashes.site,
    frame: structuredClone(baseSite.frame), selection: structuredClone(scope),
    roads: [0, 100, 200, 300].map((east, i) => road(`old-${i}`, [[east - 20, 20], [east + 40, 20]])),
    buildings: [], bounds: [-20, 0, 1100, 80], sources: structuredClone(baseSite.sources),
  };
  gisExtension.roads.push(road("new-5", [[1000, 0], [1000, 80]]), road("new-99", [[1100, 0], [1100, 80]]));
  const expandedSite = mergeGisExpansion(baseSite, gisExtension, hashes.site);
  const extension = {
    kind: "CCTV_AREA_EXPANSION", version: 1, frame: structuredClone(baseSite.frame),
    site_sha256: hashes.site, base_cameras_sha256: hashes.baseCameras, gis_expansion_sha256: hashes.gisExpansion,
    source: structuredClone(baseData.source), selection: structuredClone(scope),
    // 정렬되지 않은 원본 행 번호가 기존 4개 앞에 끼어들면 안 된다.
    cameras: [camera(99, [1107, 20]), camera(5, [1008, 20])], warnings: ["합성 확장 자료"],
  };
  return { baseData, baseSite, expandedSite, extension, hashes, gisExtension };
}

const merge = (d) => mergeCctvExpansion(d.baseData, d.baseSite, d.expandedSite, d.extension, d.hashes);

test("retain original numbers and source values while deriving all directions from the merged scene", () => {
  const d = fixture();
  const before = structuredClone(d);
  freezeDeep(d);
  const result = merge(d);
  assert.equal(result.cameras, result.data.cameras);
  assert.deepEqual(result.cameras.map((item) => item.source_feature_index), [51, 52, 54, 55, 5, 99]);
  assert.deepEqual(result.cameras.slice(0, 4), d.baseData.cameras);
  assert.deepEqual([...result.roadSites.keys()], result.cameras.map((item) => item.id));
  for (const item of result.cameras) {
    const entry = result.roadSites.get(item.id);
    const original = [...d.baseData.cameras, ...d.extension.cameras].find((source) => source.id === item.id);
    assert.deepEqual(item, original, "placement must not overwrite a registered source row");
    const expectedPosition = item.source_feature_index < 60 ? [item.position[0], 20]
      : [1100, item.position[1]];
    if (item.source_feature_index === 5) expectedPosition[0] = 1000;
    assert.deepEqual(entry.trial_position, expectedPosition);
    assert.notDeepEqual(entry.trial_position, item.position, "off-road registrations need a separate virtual road position");
    assert.equal(entry.evidence.mode, "NEAREST_ROAD_PROJECTION");
    assert.equal(entry.evidence.position_status, "VIRTUAL_ROAD_VIEW_NOT_INSTALLED_CCTV");
    assert.equal(entry.evidence.source_to_trial_m,
      Math.hypot(...expectedPosition.map((value, axis) => value - item.position[axis])));
    for (const direction of entry.directions) {
      assert.deepEqual(direction.position, expectedPosition);
      assert.ok(direction.source_road_ids.length > 0);
      assert.ok(direction.source_road_ids.every((id) => d.expandedSite.roads.some((source) => source.id === id)));
      assert.equal(direction.evidence.visibility_status, "PLANAR_CENTER_RAY_ONLY_NOT_FIELD_VISIBILITY");
      assert.equal(trialSettings(direction).tilt_deg, 20, "road placement must retain the user's raised view angle");
    }
  }
  for (const item of result.cameras.slice(0, 4)) {
    assert.deepEqual(result.roadSites.get(item.id).directions.map((direction) => direction.heading_deg), [90, 270],
      "existing sites must use the expanded east/west road, not the old north/south road");
  }
  assert.match(result.data.selection.meaning, /기존 4곳 유지/);
  assert.equal(result.data.camera_expansion.added_sites, 2);
  assert.equal(result.data.camera_expansion.base_cameras_sha256, d.hashes.baseCameras);
  assert.equal(result.data.camera_expansion.gis_expansion_sha256, d.hashes.gisExpansion);
  assert.deepEqual(result.data.camera_expansion.selection, d.extension.selection);
  assert.deepEqual(result.data.frame, d.baseSite.frame);
  assert.deepEqual(d, before);
  result.cameras[0].position[0] = -123;
  result.cameras.at(-1).source_properties["카메라대수"] = 99;
  result.data.camera_expansion.selection.meaning = "changed";
  assert.deepEqual(d, before, "returned data must not alias source metadata");
});

test("explicit display order appends new sites without renumbering retained expansion entries", () => {
  const d = fixture(), before = structuredClone(d);
  d.extension.display_order = ["gis-cctv-site-99", "gis-cctv-site-5"];
  const result = merge(d);
  assert.deepEqual(result.cameras.map((item) => item.source_feature_index), [51, 52, 54, 55, 99, 5]);
  assert.deepEqual(result.cameras.slice(0, 4), before.baseData.cameras);
  const search = createCameraSearchIndex(result.cameras, result.roadSites);
  assert.equal(filterCameraSites(search, "GCTV 5")[0].cameraId, "gis-cctv-site-99");
  assert.equal(filterCameraSites(search, "GCTV 6")[0].cameraId, "gis-cctv-site-5");
  assert.deepEqual(d.extension.cameras, before.extension.cameras, "display order does not edit source records");
});

test("team source appends after public cameras and rejects missing provenance or duplicate site IDs", () => {
  const d=fixture(), original=merge(d).cameras, team=teamCamera();
  d.extension.team_source={path:team.source_path,sha256:team.source_sha256};
  d.extension.cameras.push(team);
  d.extension.display_order=[...original.slice(4).map(item=>item.id),team.id];
  const result=merge(d);
  assert.deepEqual(result.cameras.slice(0,-1),original);
  assert.equal(result.cameras.at(-1).id,team.id);
  assert.deepEqual(result.data.team_source,d.extension.team_source);
  for(const change of [
    value=>{delete value.extension.team_source;},
    value=>{value.extension.team_source.sha256='f'.repeat(64);},
    value=>{value.extension.cameras.at(-1).source_path='web/data/cctv.geojson';},
    value=>{value.extension.cameras.at(-1).source_feature_index=0;},
    value=>{value.extension.cameras.at(-1).team_source_feature_index=-1;},
    value=>{value.extension.cameras.at(-1).source_properties.cctv_site_id='CCTV-'+'f'.repeat(32);},
    value=>{value.baseData.cameras[0].source_properties.cctv_site_id=team.id;},
  ]) {
    const invalid=structuredClone(d);change(invalid);
    assert.throws(()=>merge(invalid),/자료 오류/);
  }
});

test("reject missing full-scope ordering, duplicate, partial or unrelated display IDs", () => {
  for (const order of [null, {}, [], ["gis-cctv-site-99"], ["gis-cctv-site-99", "gis-cctv-site-99"],
    ["gis-cctv-site-99", "gis-cctv-site-51"], ["gis-cctv-site-99", 5]]) {
    const d = fixture(); d.extension.display_order = order;
    assert.throws(() => merge(d), /표시 순서/);
  }
  const d = fixture();
  d.expandedSite.area_expansion.selection.selection_mode = "all_available_gis";
  assert.throws(() => merge(d), /표시 순서/);
  d.extension.display_order = d.extension.cameras.map((camera) => camera.id);
  assert.equal(merge(d).cameras.length, 6);
});

test("reject invalid input types, original snapshot hashes and extension hashes", () => {
  for (const mutate of [
    (d) => { d.baseData.kind = "OTHER"; },
    (d) => { d.baseData.site_sha256 = "f".repeat(64); },
    (d) => { d.extension.kind = "CCTV_POSITION_REVIEW"; },
    (d) => { d.extension.version = 2; },
    (d) => { d.expandedSite.area_expansion.base_site_sha256 = "f".repeat(64); },
  ]) {
    const d = fixture(); mutate(d);
    assert.throws(() => merge(d), /자료 오류/);
  }
  for (const [key, field] of [["site", "site_sha256"], ["baseCameras", "base_cameras_sha256"],
    ["gisExpansion", "gis_expansion_sha256"]]) {
    for (const invalid of [undefined, "", "A".repeat(64), "f".repeat(63), "f".repeat(64)]) {
      const d = fixture(); d.hashes[key] = invalid;
      assert.throws(() => merge(d), /자료 오류/, key);
    }
    const d = fixture(); d.extension[field] = "f".repeat(64);
    assert.throws(() => merge(d), /자료 오류/, field);
  }
});

test("reject changed frame, source, scope or display buffer instead of mixing spatial inputs", () => {
  const mutations = [
    (d) => { d.extension.frame.origin[0]++; },
    (d) => { d.extension.frame.ground_axes.reverse(); },
    (d) => { d.baseData.frame.origin_lonlat[0]++; },
    (d) => { d.expandedSite.frame.origin[1]++; },
    (d) => { d.expandedSite.frame.coordinate_quantization_m = 1; },
    (d) => { d.extension.source.path = "different/cctv.geojson"; },
    (d) => { d.extension.source.sha256 = "f".repeat(64); },
    (d) => { delete d.extension.source; },
    (d) => { delete d.expandedSite.area_expansion; },
    (d) => { d.extension.selection.scope_sha256 = "f".repeat(64); },
    (d) => { delete d.extension.selection.scope_sha256; },
    (d) => { d.expandedSite.area_expansion.selection.scope_sha256 = "invalid"; },
    (d) => { d.extension.selection.display_buffer_m = 21; },
    (d) => { d.extension.selection.display_buffer_m = "20"; },
    (d) => { d.extension.selection.meaning = "  "; },
  ];
  for (const invalid of [-1, NaN, Infinity, "20", undefined]) mutations.push((d) => {
    d.expandedSite.area_expansion.selection.display_buffer_m = invalid;
    d.extension.selection.display_buffer_m = invalid;
  });
  for (const mutate of mutations) {
    const d = fixture(); mutate(d);
    assert.throws(() => merge(d), /자료 오류/);
  }
});

test("reject duplicate IDs, duplicate source rows and IDs disconnected from their source row", () => {
  for (const mutate of [
    (d) => { d.extension.cameras[0] = structuredClone(d.baseData.cameras[0]); },
    (d) => { d.extension.cameras.push(structuredClone(d.extension.cameras[0])); },
    (d) => { d.extension.cameras[1].source_feature_index = d.extension.cameras[0].source_feature_index; },
    (d) => { d.extension.cameras[0].source_feature_index = d.baseData.cameras[0].source_feature_index; },
    (d) => { d.extension.cameras[0].id = "unrelated-camera-id"; },
    (d) => { d.extension.cameras[0].source_feature_index = "99"; },
  ]) {
    const d = fixture(); mutate(d);
    assert.throws(() => merge(d), /자료 오류/);
  }
});

test("new registrations retain unknown actual optics and reject promoted trial values", () => {
  for (const field of ["height_m", "heading_deg", "tilt_deg", "horizontal_fov_deg"]) {
    for (const value of [0, 5, 20, 30, 60, "5", undefined]) {
      const d = fixture(); d.extension.cameras[0][field] = value;
      assert.throws(() => merge(d), /실제 촬영값/);
    }
  }
  const d = fixture();
  const result = merge(d);
  for (const item of result.cameras) {
    for (const field of ["height_m", "heading_deg", "tilt_deg", "horizontal_fov_deg"]) assert.equal(item[field], null);
    assert.equal(item.position_status, "GIS_POSITION_UNVERIFIED");
  }
});

test("merged six-way junction keeps equal-heading branches selectable and searchable without changing source optics", () => {
  const d = fixture();
  const original = camera(99, [1000, 4]);
  d.extension.cameras = [original];
  // 첫 두 도로는 25m 조준 방위가 같지만 뒤에서 갈라지는 별도 원본 도로이다.
  const paths = [
    [[1000, 0], [1000, 30], [990, 60]],
    [[1000, 0], [1000, 30], [1010, 60]],
    ...[60, 120, 180, 240].map((degrees) => {
      const angle = degrees * Math.PI / 180;
      return [[1000, 0], [1000 + Math.sin(angle) * 60, Math.cos(angle) * 60]];
    }),
  ];
  d.expandedSite.roads = paths.map((points, i) => road(`branch-${i}`, points));
  const before = structuredClone(d);
  freezeDeep(d);
  const merged = merge(d), result = merged.roadSites.get(original.id);
  assert.equal(result.directions.length, paths.length);
  assert.equal(result.evidence.mode, "NEAREST_JUNCTION");
  assert.equal(result.evidence.grouped_node_count, 1);
  assert.equal(result.evidence.source_to_trial_m, 0);
  assert.deepEqual(result.trial_position, original.position,
    "a nearby junction supplies branches without pulling a camera away from its road center");
  assert.ok(result.directions.every((direction) => JSON.stringify(direction.position) === "[1000,4]"));
  assert.equal(new Set(result.directions.map((direction) => direction.id)).size, paths.length);
  assert.equal(result.directions.filter((direction) => direction.heading_deg === 0).length, 2,
    "equal compass bearings must not merge distinct branch records");
  assert.deepEqual(new Set(result.directions.map((direction) => direction.source_road_ids[0])),
    new Set(d.expandedSite.roads.map((source) => source.id)));
  const selection = createDirectionSelection(merged.roadSites);
  selection.selectSite(original.id);
  const search = createCameraSearchIndex(merged.cameras, merged.roadSites);
  const number = merged.cameras.findIndex((item) => item.id === original.id) + 1;
  for (const [index, direction] of result.directions.entries()) {
    assert.equal(selection.selectDirection(index).direction, direction);
    assert.equal(selection.current().directionIndex, index);
    const matches = filterCameraSites(search, `GCTV ${number}-${index + 1}`);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].cameraId, original.id);
    assert.equal(matches[0].directionCount, paths.length);
    assert.deepEqual(matches[0].matches, [{ kind: "displayName", label: "표시명",
      value: `GCTV ${number}-${index + 1} · ${direction.label}` }]);
    assert.equal(trialSettings(direction).tilt_deg, 20);
  }
  assert.equal(selection.selectDirection(paths.length), null);
  assert.deepEqual(filterCameraSites(search, `GCTV ${number}-${paths.length + 1}`), []);
  selection.selectSite(merged.cameras[0].id);
  assert.equal(selection.selectSite(original.id).directionIndex, paths.length - 1);
  assert.deepEqual(merged.cameras.find((item) => item.id === original.id), original);
  for (const field of ["height_m", "heading_deg", "tilt_deg", "horizontal_fov_deg"]) assert.equal(original[field], null);
  assert.deepEqual(d, before);
});

test("missing expanded roads reject placement instead of inventing four directions at the source point", () => {
  const d = fixture(); d.expandedSite.roads = [];
  assert.throws(() => merge(d), /도로 중심선이 없습니다/);
});

function loaderFixture() {
  const d = fixture();
  const siteBytes = encode(d.baseSite);
  d.hashes.site = hash(siteBytes);
  d.baseData.site_sha256 = d.hashes.site;
  const cameraBytes = encode(d.baseData);
  d.hashes.baseCameras = hash(cameraBytes);
  d.gisExtension.base_site_sha256 = d.hashes.site;
  const gisBytes = encode(d.gisExtension);
  d.hashes.gisExpansion = hash(gisBytes);
  Object.assign(d.extension, { site_sha256: d.hashes.site, base_cameras_sha256: d.hashes.baseCameras,
    gis_expansion_sha256: d.hashes.gisExpansion });
  d.expandedSite = mergeGisExpansion(d.baseSite, d.gisExtension, d.hashes.site);
  const extensionBytes = encode(d.extension);
  const responses = new Map([["gis-extension.json", gisBytes], ["camera-extension.json", extensionBytes]]);
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    const bytes = responses.get(url);
    return bytes ? { ok: true, status: 200, arrayBuffer: async () => bytes.slice().buffer }
      : { ok: false, status: 404 };
  };
  const args = { siteBytes, cameraBytes, gisExpansionUrl: "gis-extension.json",
    cameraExpansionUrl: "camera-extension.json", fetcher };
  return { d, args, responses, calls };
}

test("loader hashes original bytes and connects both expansions with the shared frame", async () => {
  const { d, args, calls } = loaderFixture();
  const beforeSite = args.siteBytes.slice(), beforeCameras = args.cameraBytes.slice();
  const result = await loadExpandedCctvReview(args);
  assert.deepEqual(result, { site: d.expandedSite, ...merge(d) });
  assert.equal(calls.length, 2);
  assert.deepEqual(new Set(calls.map((call) => call.url)), new Set([args.gisExpansionUrl, args.cameraExpansionUrl]));
  assert.ok(calls.every((call) => call.options.cache === "no-store"));
  assert.deepEqual(args.siteBytes, beforeSite);
  assert.deepEqual(args.cameraBytes, beforeCameras);
});

test("loader never masks a missing, unreadable or invalid expansion with the original scene", async () => {
  for (const failedUrl of ["gis-extension.json", "camera-extension.json"]) {
    const { args, responses } = loaderFixture();
    responses.delete(failedUrl);
    await assert.rejects(loadExpandedCctvReview(args), /HTTP 404/);
    const network = loaderFixture();
    const originalFetch = network.args.fetcher;
    network.args.fetcher = (url, options) => {
      if (url === failedUrl) return Promise.reject(new Error("offline"));
      return originalFetch(url, options);
    };
    await assert.rejects(loadExpandedCctvReview(network.args), /offline/);
    const invalid = loaderFixture(); invalid.responses.set(failedUrl, new TextEncoder().encode("{invalid"));
    await assert.rejects(loadExpandedCctvReview(invalid.args), /유효한 JSON이 아닙니다/);
  }
});

test("loader rejects stale bytes even when the decoded GIS geometry is unchanged", async () => {
  const { args, responses } = loaderFixture();
  const original = responses.get(args.gisExpansionUrl);
  const whitespaceChange = new Uint8Array(original.length + 1);
  whitespaceChange.set(original); whitespaceChange[original.length] = 32;
  responses.set(args.gisExpansionUrl, whitespaceChange);
  await assert.rejects(loadExpandedCctvReview(args), /gis_expansion_sha256/);
});

const snapshotPaths = {
  baseSite: new URL("../gis/generated/site.json", import.meta.url),
  baseData: new URL("./generated/cameras.json", import.meta.url),
  gisExtension: new URL("../gis/generated/expansion.json", import.meta.url),
  extension: new URL("./generated/camera-expansion.json", import.meta.url),
};
const snapshotOptions = { skip: !Object.values(snapshotPaths).every(existsSync)
  && "로컬 GIS/GCTV 확장 생성 자료가 없어 실제 스냅샷 검사를 건너뜁니다." };

function distanceToRoad(point, sourceRoads) {
  return Math.min(...sourceRoads.flatMap((source) => getRoadDisplayPoints(source).slice(1).map((b, index) => {
    const a = getRoadDisplayPoints(source)[index];
    const dx = b[0] - a[0], dy = b[1] - a[1], lengthSquared = dx * dx + dy * dy;
    const fraction = lengthSquared ? Math.max(0, Math.min(1,
      ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / lengthSquared)) : 0;
    return Math.hypot(point[0] - a[0] - fraction * dx, point[1] - a[1] - fraction * dy);
  })));
}
const pointOnRoad = (point, sourceRoads) => distanceToRoad(point, sourceRoads) < 1e-6;

test("local full snapshot preserves sixteen numbers and connects every source registration at twenty degrees", snapshotOptions, () => {
  const bytes = Object.fromEntries(Object.entries(snapshotPaths).map(([key, path]) => [key, readFileSync(path)]));
  const d = Object.fromEntries(Object.entries(bytes).map(([key, value]) => [key, JSON.parse(value)]));
  d.hashes = { site: hash(bytes.baseSite), baseCameras: hash(bytes.baseData), gisExpansion: hash(bytes.gisExtension) };
  d.expandedSite = mergeGisExpansion(d.baseSite, d.gisExtension, d.hashes.site);
  const before = JSON.stringify(d);
  freezeDeep(d);
  const result = merge(d);
  assert.equal(result.cameras.length, 105);
  assert.equal(d.extension.cameras.length, 101);
  assert.equal(new Set(result.cameras.map((item) => item.id)).size, 105);
  assert.deepEqual(new Set(result.cameras.slice(0,104).map((item) => item.source_feature_index)), new Set(Array.from({ length: 104 }, (_, i) => i)));
  assert.ok(JSON.stringify(result.cameras.slice(0, 4)) === JSON.stringify(d.baseData.cameras), "original rows or numbering changed");
  assert.deepEqual(result.cameras.slice(4, 16).map((item) => item.source_feature_index),
    [36, 40, 41, 45, 46, 49, 58, 62, 63, 65, 67, 68]);
  assert.deepEqual(result.cameras.slice(4).map((item) => item.id), d.extension.display_order);
  assert.equal(result.cameras[13].id, "gis-cctv-site-65");
  assert.equal(result.roadSites.size, 105);
  const team=result.cameras[104];
  assert.equal(team.id,'CCTV-b2353ec753b15bbb98ab7609644b2641');
  const directions=result.roadSites.get(team.id).directions;
  assert.equal(directions.length,4);
  assert.deepEqual(new Set(directions.map(direction=>direction.id.split(':')[1])),new Set([
    'DM-193243-283727-367J','DM-193199-283765-367J','DM-193158-283742-367J','DM-193192-283724-JFYG']));
  const virtual=createVirtualCameraState({roads:d.expandedSite.roads,firstNumber:result.cameras.length+1,sessionId:'team-regression'});
  const added=virtual.add(result.roadSites.get(team.id).trial_position,0);
  assert.equal(added.ok,true);
  assert.equal(added.record.number,106);
  assert.equal(added.record.display_number,1);
  const originals = new Map([...d.baseData.cameras, ...d.extension.cameras].map((item) => [item.id, item]));
  const ids = new Set(), modes = new Set();
  let movedDirections = 0;
  for (const item of result.cameras) {
    const entry = result.roadSites.get(item.id);
    assert.deepEqual(item, originals.get(item.id), `${item.id}: registered source data changed`);
    assert.ok(entry?.directions.length > 0, `${item.id}: no direction`);
    const anchorRoad = d.expandedSite.roads.find((road) => road.id === entry.evidence.anchor_road_id);
    assert.ok(anchorRoad, `${item.id}: missing selected anchor road`);
    assert.equal(entry.evidence.placement.selected_road_id, anchorRoad.id);
    assert.ok(["ON_ROAD", "OFF_ROAD", "UNKNOWN_WIDTH"].includes(entry.evidence.placement.road_membership));
    if (entry.evidence.placement.road_membership === "ON_ROAD") {
      assert.ok(entry.evidence.placement.matched_road_ids.includes(anchorRoad.id), "on-road registrations keep their matched road");
    }
    assert.ok(pointOnRoad(entry.trial_position, [anchorRoad]), `${item.id}: trial point is not on its selected rendered road centerline`);
    assert.ok(Math.abs(entry.evidence.source_to_trial_m - distanceToRoad(item.position, [anchorRoad])) < 1e-6,
      `${item.id}: placement must use the closest point on the selected road without entry or junction relocation`);
    assert.equal(entry.evidence.source_to_trial_m,
      Math.hypot(...entry.trial_position.map((value, axis) => value - item.position[axis])));
    assert.equal(entry.evidence.position_status, "VIRTUAL_ROAD_VIEW_NOT_INSTALLED_CCTV");
    assert.ok(["NEAREST_JUNCTION", "GROUPED_JUNCTION", "NEAREST_ROAD_PROJECTION"].includes(entry.evidence.mode));
    modes.add(entry.evidence.mode);
    for (const field of ["height_m", "heading_deg", "tilt_deg", "horizontal_fov_deg"]) assert.equal(item[field], null);
    for (const direction of entry.directions) {
      assert.ok(!ids.has(direction.id), `${item.id}: duplicate direction ID`); ids.add(direction.id);
      assert.ok(direction.id.startsWith(`${item.id}:`));
      assert.ok(Number.isFinite(direction.heading_deg) && direction.heading_deg >= 0 && direction.heading_deg < 360);
      const referenceRoads = direction.source_road_ids.map((id) => d.expandedSite.roads.find((road) => road.id === id));
      assert.ok(referenceRoads.length > 0 && referenceRoads.every(Boolean), `${item.id}: missing source roads`);
      assert.deepEqual(direction.position, entry.trial_position, `${direction.id}: every branch shares one site anchor`);
      assert.ok(pointOnRoad(direction.position, [anchorRoad]), `${direction.id}: camera is not on its selected rendered centerline`);
      assert.equal(direction.evidence.centerline_basis, "RENDERED_ROAD_CENTERLINE");
      assert.ok(pointOnRoad(direction.evidence.target_position, referenceRoads), `${direction.id}: target is not on its rendered reference centerline`);
      assert.equal(direction.evidence.visibility_status, "PLANAR_CENTER_RAY_ONLY_NOT_FIELD_VISIBILITY");
      assert.ok(Number.isFinite(direction.evidence.entry_shift_m));
      assert.equal(direction.evidence.entry_shift_m, 0, "branch entry adjustment cannot move the site anchor");
      assert.equal(direction.evidence.position_override, false);
      assert.ok(Number.isFinite(direction.evidence.front_check_m));
      assert.ok(Number.isFinite(direction.evidence.front_clearance_m));
      if (Math.hypot(...direction.position.map((value, axis) => value - item.position[axis])) > 0.001) movedDirections++;
      const settings = trialSettings(direction);
      assert.equal(settings.tilt_deg, 20);
      assert.equal(settings.height_m, 5);
      assert.equal(settings.horizontal_fov_deg, 60);
      const geometry = cameraGeometry(settings);
      assert.deepEqual(geometry.position, [direction.position[0], 5, -direction.position[1]]);
      assert.ok([...geometry.position, ...geometry.forward, ...geometry.up].every(Number.isFinite));
      assert.ok(Math.abs(geometry.forward[1] + Math.sin(20 * Math.PI / 180)) < 1e-12);
    }
  }
  assert.equal(ids.size, 309, "the original 305 directions and four team-site directions remain available");
  assert.ok(movedDirections > 0, "registered positions must not silently replace virtual road placements");
  assert.ok(modes.has("NEAREST_ROAD_PROJECTION"), "real snapshot must exercise road projection");
  assert.ok(modes.has("NEAREST_JUNCTION"), "real snapshot must exercise junction placement");
  assert.ok(JSON.stringify(d) === before, "source GIS or CCTV metadata changed");
});
