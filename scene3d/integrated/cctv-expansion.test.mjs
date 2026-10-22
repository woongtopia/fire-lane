import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { loadExpandedCctvReview } from "../cctv/expansion-review.js";
import { inspectCctvReview, trialSettings } from "../cctv/review-data.js";
import { deriveRoadDirections } from "../cctv/road-directions.js";
import { pointInClosedPolygon } from "../core/geometry.js";
import { REVIEW_WIDTH_STATUS, CONNECTION_REVIEW_STATUS, getRoadDisplayPoints } from "../gis/road-width-review.js";
import { cameraGeometry } from "../cctv/camera-math.js";
import { createTrialState } from "../vehicles/playground/state.js";
import { VEHICLE_CATALOG } from "../vehicles/catalog.js";
import { getPhotoReference } from "../gis/photo-reference.js";
import { buildPreviewDetails } from "./preview-card.js";

const mainUrl = new URL("../vehicles/playground/main.js", import.meta.url);
const source = readFileSync(mainUrl, "utf8");
const start = source.indexOf("  const decode=(bytes)=>");
const end = source.indexOf("  for (const modelProfile of profiles) {", start);
assert.ok(start >= 0 && end > start, "실제 컨트롤러의 자료 연결 구간을 검사한다");
assert.match(source, /integrated \? import\('\.\.\/\.\.\/cctv\/expansion-review\.js'\)/,
  "통합 진입만 보관된 확장 로더를 가져온다");
assert.doesNotMatch(source, /mergeGisExpansion|applyBuildingAdjustments|loadGisExpansion/,
  "공용 GCTV 확장 로더가 적용한 GIS 병합·건물 보정을 다시 적용하지 않는다");
assert.match(source, /import\('\.\.\/\.\.\/cctv\/road-directions\.js'\)/);
assert.doesNotMatch(source, /deriveRegisteredDirections|cctv\/registered-directions\.js/);

const basePaths = {
  siteBytes: "../../gis/generated/site.json", cameraBytes: "../../cctv/generated/cameras.json",
  ...Object.fromEntries(VEHICLE_CATALOG.map((item, index) => [`profile${index}Bytes`, `../generated/${item.profileFile}`])),
};
const paths = { ...basePaths,
  gisBytes: "../../gis/generated/expansion.json", extraBytes: "../../cctv/generated/camera-expansion.json" };
const local = { skip: Object.values(basePaths).every((path) => existsSync(new URL(path, mainUrl)))
  ? false : "로컬 기준 GIS·GCTV 또는 차량 자료가 없어 실제 통합 자료 검사를 건너뜀" };
const expandedLocal = { skip: Object.values(paths).every((path) => existsSync(new URL(path, mainUrl)))
  ? false : "저장된 GIS·GCTV 확장 또는 차량 자료가 없어 확장 자료 검사를 건너뜀" };
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const plain = (value) => JSON.parse(JSON.stringify(value));
const buffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

function fixture(selectedPaths = basePaths) {
  return Object.fromEntries(Object.entries(selectedPaths).map(([key, path]) => [key, readFileSync(new URL(path, mainUrl))]));
}

// 실제 컨트롤러의 자료 연결·최초 상태 생성을 실행한다. 파일을 재생성하거나 WebGL을 흉내 내지 않는다.
async function runController(input, { integrated = true, disposed = false, fetcher, disposeDuringFetch = false } = {}) {
  const calls = [], nodes = new Map(), stateCalls = [];
  const context = {
    ...input, integrated, disposed, TextDecoder, crypto: webcrypto, getPhotoReference,
    profileBytes: VEHICLE_CATALOG.map((_item, index) => input[`profile${index}Bytes`]),
    inspectCctvReview, deriveRoadDirections,
    assetUrl: (path) => new URL(path, mainUrl).href,
    deadline: (promise) => promise,
    $: (id) => { if (!nodes.has(id)) nodes.set(id, {}); return nodes.get(id); },
    fetch: async (url, options) => {
      calls.push([url, options]);
      let response;
      if (fetcher) response = await fetcher(url, options);
      else {
        const key = url === new URL(paths.gisBytes, mainUrl).href ? "gisBytes"
          : url === new URL(paths.extraBytes, mainUrl).href ? "extraBytes" : null;
        assert.ok(key, `예상하지 않은 확장 파일 요청: ${url}`);
        response = input[key] ? { ok: true, arrayBuffer: async () => buffer(input[key]) }
          : { ok: false, status: 404 };
      }
      if (disposeDuringFetch) context.disposed = true;
      return response;
    },
    loadExpandedCctvReview: (args) => loadExpandedCctvReview({ ...args, fetcher: context.fetch }),
    createTrialState: (args) => { stateCalls.push(args); return createTrialState(args); },
  };
  const result = await runInNewContext(`(async()=>{ let site,state; ${source.slice(start, end)}
    return {site,cameraData,cameras,roadSites,profiles,state}; })()`, context);
  return { result, calls, nodes, stateCalls };
}

test("공유 컨트롤러는 동일 방위의 6개 도로 가지도 모두 선택 옵션으로 연결한다", () => {
  const start = source.indexOf("  const cameraOptions=new Map();");
  const end = source.indexOf("  const captureButton=", start);
  assert.ok(start >= 0 && end > start, "실제 컨트롤러의 방향 목록 연결 구간");
  const camera = { id: "synthetic-six-branch-site", position: [0, 0] };
  const directions = Array.from({ length: 6 }, (_, index) => ({
    id: `${camera.id}:synthetic-road-${index + 1}:north`, label: `북쪽 · 합성 가지 ${index + 1}`,
    position: [0, 1], heading_deg: 0,
  }));
  const roadSites = new Map([[camera.id, { directions }]]);
  for (const integrated of [false, true]) {
    const options = [];
    const context = { integrated, cameras: [camera], roadSites,
      document: { createElement: () => ({}) }, $: () => ({ append: (option) => options.push(option) }) };
    const result = runInNewContext(`${source.slice(start, end)}\ncameraOptions;`, context);
    assert.deepEqual([...result.keys()], directions.map((direction) => direction.id));
    assert.equal(result.get(directions[5].id).direction, directions[5]);
    assert.equal(result.get(directions[5].id).title, "GCTV 1-6 · 북쪽 · 합성 가지 6");
    assert.equal(options.length, integrated ? 0 : 6, "독립 dropdown도 4개에서 자르지 않는다");
  }
});

test("독립 차량 안내는 원본 보존과 임시 도로 위치·5m/20도 촬영 설정을 구분한다", () => {
  const html = readFileSync(new URL("./index.html", mainUrl), "utf8");
  assert.match(html, /원본 GIS 좌표는 보존/);
  assert.match(html, /도로 위.*중앙선.*도로 밖.*가까운 큰 도로/);
  assert.match(html, /연결 도로 가지마다 1방향.*4방향으로 제한하지 않습니다/);
  assert.match(html, /높이 5m · 하향 20°\(사용자 조정\)/);
  assert.doesNotMatch(html, /원본 GIS 좌표에 고정|북·동·남·서 임시 4방향/);
});

// 도로 배치는 임시 시점의 기하만 확인한다. 표시 폭·통행 가능·현장 가시성을 판정하지 않는다.
function distanceFromPolyline(point, points) {
  return Math.min(...points.slice(1).map((b, index) => {
    const a = points[index], dx = b[0] - a[0], dy = b[1] - a[1];
    const squared = dx * dx + dy * dy;
    const t = squared ? Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / squared)) : 0;
    return Math.hypot(point[0] - a[0] - t * dx, point[1] - a[1] - t * dy);
  }));
}
const onPolyline = (point, points) => distanceFromPolyline(point, points) < 1e-7;

function buildingIdsAt(point, buildings) {
  return buildings.filter((building) => building.polygons.some((polygon) =>
    pointInClosedPolygon(point, polygon[0])
      && !polygon.slice(1).some((hole) => pointInClosedPolygon(point, hole))))
    .map((building) => building.id);
}

function assertTopologyBranches(roadSite, roads) {
  const anchorRoad = roads.get(roadSite.evidence.anchor_road_id);
  const key = (point) => point.join(",");
  const nodes = new Map();
  for (const road of roads.values()) for (const endpoint of [road.points[0], road.points.at(-1)]) {
    const nodeKey = key(endpoint);
    if (!nodes.has(nodeKey)) nodes.set(nodeKey, { point: endpoint, roadIds: [] });
    nodes.get(nodeKey).roadIds.push(road.id);
  }
  const junctions = [...nodes.values()].filter((node) => node.roadIds.length >= 3 && node.roadIds.includes(anchorRoad.id))
    .map((node) => ({ ...node, distance: Math.hypot(...node.point.map((n, i) => n - roadSite.trial_position[i])) }))
    .sort((a, b) => a.distance - b.distance || key(a.point).localeCompare(key(b.point)));
  const junction = junctions[0];
  if (roadSite.evidence.mode === "NEAREST_ROAD_PROJECTION") {
    assert.ok(!junction || junction.distance > roadSite.evidence.review_parameters.junction_radius_m);
    const displayed = getRoadDisplayPoints(anchorRoad);
    const atEndpoint = [displayed[0], displayed.at(-1)].some((point) =>
      Math.hypot(...point.map((n, i) => n - roadSite.trial_position[i])) <= 1e-7);
    const expectedCount = atEndpoint ? 1 : 2;
    assert.equal(roadSite.directions.length, expectedCount, "선택 도로의 남아 있는 양쪽 가지를 보존한다");
    assert.ok(roadSite.directions.every((direction) => direction.source_road_ids[0] === anchorRoad.id));
    return;
  }
  assert.ok(junction && junction.distance <= roadSite.evidence.review_parameters.junction_radius_m);
  const groupedKeys = new Set([key(junction.point)]);
  if (roadSite.evidence.mode === "GROUPED_JUNCTION") {
    const connector = roads.get(roadSite.evidence.connector_road_id);
    assert.ok(connector, "묶인 교차부의 실제 내부 연결도로를 보존한다");
    for (const endpoint of [connector.points[0], connector.points.at(-1)]) groupedKeys.add(key(endpoint));
    assert.deepEqual(plain(roadSite.evidence.excluded_road_ids), [connector.id]);
  } else assert.deepEqual(plain(roadSite.evidence.excluded_road_ids), []);
  assert.equal(roadSite.evidence.grouped_node_count, groupedKeys.size);
  const expected = [...groupedKeys].flatMap((nodeKey) => nodes.get(nodeKey).roadIds)
    .filter((id) => !roadSite.evidence.excluded_road_ids.includes(id)).sort();
  assert.deepEqual(roadSite.directions.map((direction) => direction.source_road_ids[0]).sort(), expected,
    "선택 도로의 교차부에서 바깥으로 갈라지는 가지를 같은 방위라도 각각 보존한다");
}

function assertRoadPositions(result) {
  const ids = new Set(), counts = [], roads = new Map(result.site.roads.map((road) => [road.id, road]));
  let moved = 0;
  for (const camera of result.cameras) {
    const roadSite = result.roadSites.get(camera.id);
    counts.push(roadSite.directions.length);
    assert.equal(camera.position_status, "GIS_POSITION_UNVERIFIED");
    assert.equal(roadSite.evidence.position_status, "VIRTUAL_ROAD_VIEW_NOT_INSTALLED_CCTV");
    assert.ok(["GROUPED_JUNCTION", "NEAREST_JUNCTION", "NEAREST_ROAD_PROJECTION"].includes(roadSite.evidence.mode));
    const anchorRoad = roads.get(roadSite.evidence.anchor_road_id);
    assert.ok(anchorRoad, `${camera.id}: 배치 기준 도로가 존재한다`);
    const placement = roadSite.evidence.placement;
    assert.equal(placement.selected_road_id, anchorRoad.id);
    assert.ok(["ON_ROAD", "OFF_ROAD", "UNKNOWN_WIDTH"].includes(placement.road_membership));
    assert.ok(["CENTRAL_UNCHANGED", "SAME_ROAD_CENTERLINE", "NEARBY_WIDER_ROAD", "NEAREST_ROAD_FALLBACK",
      "UNKNOWN_WIDTH_CENTERLINE"].includes(placement.placement_mode));
    assert.ok(placement.candidates.some((candidate) => candidate.road_id === anchorRoad.id));
    if (placement.road_membership === "ON_ROAD") {
      assert.ok(placement.matched_road_ids.includes(anchorRoad.id), "도로 위 등록 지점은 그 지점에 대응하는 도로를 유지한다");
      assert.ok(["CENTRAL_UNCHANGED", "SAME_ROAD_CENTERLINE"].includes(placement.placement_mode));
    }
    if (placement.placement_mode === "CENTRAL_UNCHANGED") {
      assert.deepEqual(plain(roadSite.trial_position), plain(camera.position), "이미 중앙선 위이면 원래 위치를 유지한다");
    }
    if (placement.placement_mode === "NEARBY_WIDER_ROAD") {
      assert.equal(placement.road_membership, "OFF_ROAD");
      assert.deepEqual(plain(placement.matched_road_ids), []);
      const nearestEdge = Math.min(...placement.candidates.map((candidate) => candidate.edge_distance_m));
      for (const candidate of placement.candidates) {
        assert.ok(candidate.edge_distance_m <= placement.review_parameters.nearby_max_edge_distance_m);
        assert.ok(candidate.edge_distance_m <= nearestEdge + placement.review_parameters.nearby_margin_m);
        assert.ok(placement.width_m >= candidate.width_m, "가까운 비교 범위의 큰 도로를 선택한다");
      }
    }
    const trialDistance = Math.hypot(...roadSite.trial_position.map((value, axis) => value - camera.position[axis]));
    assert.ok(Math.abs(roadSite.evidence.source_to_trial_m - trialDistance) < 1e-9);
    assert.ok(Math.abs(placement.centerline_distance_m - trialDistance) < 1e-9);
    assert.ok(onPolyline(roadSite.trial_position, getRoadDisplayPoints(anchorRoad)));
    assert.ok(Math.abs(trialDistance - distanceFromPolyline(camera.position, getRoadDisplayPoints(anchorRoad))) < 1e-7,
      `${camera.id}: 선택 도로의 가장 가까운 중심점에서 교차부·입구·가림 회피를 위해 추가 이동하지 않는다`);
    assert.deepEqual(plain(roadSite.evidence.anchor_building_ids), plain(buildingIdsAt(roadSite.trial_position, result.site.buildings)),
      "중앙선과 건물 외곽이 겹치면 위치를 숨겨 옮기지 않고 근거로 남긴다");
    assertTopologyBranches(roadSite, roads);
    for (const direction of roadSite.directions) {
      assert.ok(!ids.has(direction.id), `중복 방향: ${direction.id}`); ids.add(direction.id);
      const config = trialSettings(direction);
      assert.deepEqual(plain(config.position), plain(direction.position));
      assert.notEqual(config.position, direction.position, "촬영 설정 좌표는 복사본이다");
      assert.equal(config.height_m, 5); assert.equal(config.tilt_deg, 20);
      assert.equal(direction.evidence.visibility_status, "PLANAR_CENTER_RAY_ONLY_NOT_FIELD_VISIBILITY");
      assert.ok(direction.source_road_ids.length > 0);
      assert.ok(direction.source_road_ids.every((id) => roads.has(id)));
      assert.deepEqual(plain(direction.position), plain(roadSite.trial_position), "모든 방향은 지점의 공통 위치를 쓴다");
      assert.ok(onPolyline(config.position, getRoadDisplayPoints(anchorRoad)),
        `${direction.id}: 선택 도로의 표시 중앙선 위의 임시 촬영 위치`);
      assert.equal(direction.evidence.entry_shift_m, 0);
      assert.equal(direction.evidence.position_override, false);
      assert.equal(direction.evidence.centerline_basis, "RENDERED_ROAD_CENTERLINE");
      assert.ok(direction.source_road_ids.some((id) => onPolyline(direction.evidence.target_position, getRoadDisplayPoints(roads.get(id)))),
        `${direction.id}: 실제 화면의 표시 중앙선 위의 시선 목표점`);
      if (Math.hypot(...config.position.map((value, axis) => value - camera.position[axis])) > 1e-7) moved++;
    }
  }
  assert.ok(moved > 0, "원본 위치 고정 대신 임시 도로 배치를 실제 사용한다");
  return { directionCount: ids.size, counts };
}

test("실제 통합 진입은 최신 원천 전체 도로·5738건물·104 GCTV를 연결하고 차량 0대로 시작한다", expandedLocal, async () => {
  const input = fixture(paths), fingerprints = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, hash(v)]));
  const { result, calls, nodes, stateCalls } = await runController(input);
  assert.deepEqual(calls.map(([url]) => url).sort(),
    [new URL(paths.gisBytes, mainUrl).href, new URL(paths.extraBytes, mainUrl).href].sort());
  assert.ok(calls.every(([, options]) => options.cache === "no-store"));
  const sourceRoads = JSON.parse(readFileSync(new URL("../../data/processed/segments.geojson", import.meta.url)));
  assert.equal(result.site.roads.length, sourceRoads.features.length);
  assert.deepEqual(new Set(result.site.roads.map((road) => road.source_id)),
    new Set(sourceRoads.features.map((feature) => feature.properties.seg_uid)), "최신 도로 원본을 누락·추가 없이 연결한다");
  const missingWidths = result.site.roads.filter((road) => road.source_properties.width_min_m === null);
  assert.equal(missingWidths.length, 22);
  assert.ok(missingWidths.some((road) => road.source_id === "DM-193321-283644-JFYG"));
  for (const road of missingWidths) {
    assert.equal(road.width_display.status, "MISSING_WIDTH");
    assert.equal(road.width_display.width_m, null);
    assert.deepEqual(plain(road.width_display.polygons), []);
    assert.equal(road.width_review, undefined);
  }
  assert.equal(result.site.buildings.length, 5738);
  assert.equal(result.cameras.length, 104);
  assert.equal(result.cameraData.camera_expansion.added_sites, 100);
  assert.equal(result.site.area_expansion.selection.selection_mode, "all_available_gis");
  const { directionCount, counts } = assertRoadPositions(result);
  assert.equal(directionCount, 307, "최신 원천의 끝점 연결·추가 도로에 따른 307개 가지를 누락 없이 연결한다");
  assert.deepEqual(counts.slice(0, 16), [2, 4, 3, 4, 5, 4, 4, 4, 3, 4, 3, 3, 3, 2, 3, 3]);
  const sourceCameras = JSON.parse(readFileSync(new URL("../../web/data/cctv.geojson", import.meta.url)));
  assert.equal(result.cameras.length, sourceCameras.features.length);
  assert.deepEqual(new Set(result.cameras.map((camera) => camera.source_feature_index)),
    new Set(sourceCameras.features.map((_, index) => index)), "원본 104곳에 누락·중복이 없다");
  for (const camera of result.cameras) {
    const original = sourceCameras.features[camera.source_feature_index];
    assert.deepEqual(plain(camera.lonlat), original.geometry.coordinates);
    assert.deepEqual(plain(camera.source_properties), original.properties);
  }
  assert.equal(result.cameraData.cameras, result.cameras);
  assert.equal(stateCalls.length, 1);
  assert.equal(result.state.snapshot().placements.length, 0);
  assert.ok(getPhotoReference(result.site), "기존 사진 기반 현실감 표현은 유지한다");
  assert.equal(nodes.get("photo-reference-note").hidden, false);
  assert.match(nodes.get("photo-reference-note").textContent, /현실감 보기/);
  assert.deepEqual(Object.fromEntries(Object.entries(input).map(([k, v]) => [k, hash(v)])), fingerprints);
  assert.deepEqual(Object.fromEntries(Object.entries(fixture(paths)).map(([k, v]) => [k, hash(v)])), fingerprints,
    "화면 연결은 준비된 원본·확장 파일의 바이트를 변경하지 않는다");
});

test("실제 통합 진입은 기존 지점·선택 도로·78건물과 확장의 높이 보정을 보존한다", expandedLocal, async () => {
  const input = fixture(paths), fingerprints = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, hash(v)]));
  const { result } = await runController(input);
  assert.equal(result.site.roads.length, JSON.parse(readFileSync(new URL("../../data/processed/segments.geojson", import.meta.url))).features.length);
  assert.equal(result.site.buildings.length, 5738);
  assert.equal(result.cameras.length, 104);
  const { directionCount, counts } = assertRoadPositions(result);
  assert.equal(directionCount, 307);
  assert.deepEqual(counts.slice(0, 16), [2, 4, 3, 4, 5, 4, 4, 4, 3, 4, 3, 3, 3, 2, 3, 3]);
  const baseSite = JSON.parse(input.siteBytes), baseData = JSON.parse(input.cameraBytes);
  for (const road of baseSite.roads.filter((road) => road.selected)) {
    assert.deepEqual(plain(result.site.roads.find((item) => item.id === road.id)), plain(road));
  }
  for (const building of baseSite.buildings) {
    assert.deepEqual(plain(result.site.buildings.find((item) => item.id === building.id)), plain(building));
  }
  const originalCameras = inspectCctvReview(baseData, baseSite, hash(input.siteBytes));
  assert.deepEqual(result.cameras.slice(0, 4), originalCameras);
  const additional = JSON.parse(input.extraBytes);
  const sourceById = new Map(additional.cameras.map((camera) => [camera.id, camera]));
  assert.deepEqual(result.cameras.slice(4), additional.display_order.map((id) => sourceById.get(id)),
    "확장 지점의 원본 좌표·속성과 명시된 표시 번호를 보존한다");
  assert.deepEqual(result.cameras.slice(4, 16).map((camera) => camera.source_feature_index),
    [36, 40, 41, 45, 46, 49, 58, 62, 63, 65, 67, 68]);
  assert.equal(result.cameras[13].id, "gis-cctv-site-65", "기존 GCTV 14를 다른 지점으로 바꾸지 않는다");
  for (const [id, height] of [[5113, 23.1], [23871, 9.9], [23860, 3.3], [11205, 3.3]]) {
    assert.equal(result.site.buildings.find((b) => b.source_id === id).height_m, height);
  }
  assert.equal(result.cameraData.cameras, result.cameras);
  assert.equal(createTrialState({ site: result.site, profiles: result.profiles }).snapshot().placements.length, 0);
  assert.deepEqual(Object.fromEntries(Object.entries(input).map(([k, v]) => [k, hash(v)])), fingerprints);
});

function assertPreviewCards(result) {
  let count = 0;
  for (const [index, camera] of result.cameras.entries()) {
    const roadSite = result.roadSites.get(camera.id);
    for (const direction of roadSite.directions) {
      const config = trialSettings(direction), pose = cameraGeometry(config);
      const details = buildPreviewDetails({ camera, direction, roadSite, data: result.cameraData,
        number: index + 1, title: direction.id, config, pose });
      const rows = new Map(details.sourceRows);
      assert.equal(rows.get("목록 선택 기준"), result.cameraData.selection.meaning);
      if (result.cameraData.camera_expansion) {
        assert.equal(rows.get("확장 장면 SHA-256"), result.cameraData.camera_expansion.gis_expansion_sha256);
      } else assert.equal(rows.has("확장 장면 SHA-256"), false);
      const offset = Math.hypot(...config.position.map((value, axis) => value - camera.position[axis]));
      assert.equal(rows.get("로컬 동, 북 (m)"), camera.position.map((value) => value.toFixed(3)).join(", "));
      assert.equal(rows.get("임시 촬영 위치 (동, 북 m)"), config.position.map((value) => value.toFixed(3)).join(", "));
      assert.equal(rows.get("위치 차이 / 조정 사유"),
        `${offset.toFixed(3)} m · ${direction.position_reason || roadSite.position_reason}`);
      assert.ok(details.positionNote.includes(`원본 GIS 지점과 ${offset.toFixed(1)} m 차이`));
      assert.match(details.positionNote, /도로 위 임시 위치/);
      assert.equal(rows.get("배치 기준 도로"), roadSite.evidence.anchor_road_id);
      assert.equal(rows.get("방향 근거 도로"), direction.source_road_ids.join(", "));
      assert.equal(details.directionHeading, `도로 가지별 ${roadSite.directions.length}방향 · 임시`);
      assert.match(rows.get("방향 구성"), new RegExp(`총 ${roadSite.directions.length}방향`));
      assert.equal(config.height_m, 5); assert.equal(config.tilt_deg, 20);
      assert.equal(config.horizontal_fov_deg, 60);
      assert.match(rows.get("촬영값 상태"), /기울기는 사용자 조정/);
      assert.match(rows.get("위치 상태"), /현장 미확인/);
      assert.match(rows.get("방향·배치 상태"), /도로 중앙선 기준 공통 위치.*교차부·가림 회피 추가 이동 없음/);
      assert.equal(details.sourceRows.length, result.cameraData.camera_expansion ? 24 : 23);
      assert.equal(details.settingsRows.length, 7);
      assert.doesNotMatch(JSON.stringify(details), /NaN|undefined|Infinity/);
      for (const field of ["height_m", "heading_deg", "tilt_deg", "horizontal_fov_deg"]) assert.equal(camera[field], null);
      if (camera.source_feature_index === 51) {
        const building = result.site.buildings.find((item) => item.source_id === 9503);
        assert.ok(roadSite.evidence.source_building_ids.includes(building.id));
        assert.ok(offset > 0, "건물 안 원본 지점과 도로 위 임시 위치를 구분한다");
      }
      if (camera.source_feature_index === 65) {
        assert.deepEqual(camera.position, [146.06, 186.331], "GCTV 14의 원본 좌표는 보존한다");
        assert.ok(offset > 0, "임시 촬영 위치는 원본과 별도로 도로에 둔다");
      }
      count++;
    }
  }
  assert.equal(count, [...result.roadSites.values()].reduce((sum, item) => sum + item.directions.length, 0));
  const camera = result.cameras[3], roadSite = result.roadSites.get(camera.id);
  assert.equal(camera.source_feature_index, 56);
  const offsets = roadSite.directions.map((direction) => Math.hypot(...direction.position.map((n, i) => n - camera.position[i])));
  assert.ok(offsets.every((offset) => Math.abs(offset - roadSite.evidence.source_to_trial_m) < 1e-9),
    "GCTV 04도 모든 방향이 같은 기준점과 같은 위치 차이를 표시한다");
  assert.equal(new Set(offsets.map((offset) => offset.toFixed(3))).size, 1);
  return count;
}

test("독립 차량 카드는 공통 도로 위치의 config.position에서 이동거리를 계산한다", local, async () => {
  const { result } = await runController(fixture(), { integrated: false });
  assert.equal(assertPreviewCards(result), 13);
});

test("실제 통합의 전체104지점 카드는 공통 위치와 기존 광학·원본 근거 표시를 보존한다", expandedLocal, async () => {
  const { result } = await runController(fixture(paths));
  assert.equal(result.cameras.length, 104);
  assert.equal(assertPreviewCards(result), 307);
});

test("저장된 확장 자료의 지도 측정 폭 보정과 GIS 폭 유지 접속 보정을 구분하고 원본 중심선·폭을 보존한다", expandedLocal, async () => {
  const input = fixture(paths), { result } = await runController(input);
  const base = JSON.parse(input.siteBytes), expansion = JSON.parse(input.gisBytes);
  const reviewed = result.site.roads.filter((road) => road.width_review);
  assert.deepEqual(reviewed.map((road) => road.source_id).sort(),
    ["DM-193450-283667-JFYG", "DM-193453-283738-367J", "DM-193454-283710-367J"]);
  for (const road of reviewed) {
    const original = [...base.roads, ...expansion.roads].find((item) => item.id === road.id);
    assert.deepEqual(road.points, original.points);
    assert.deepEqual(road.width_display, original.width_display);
    assert.deepEqual(road.source_properties, original.source_properties);
    assert.equal(road.width_review.field_verified, false);
    if (road.source_id === "DM-193453-283738-367J") {
      assert.equal(road.width_review.status, CONNECTION_REVIEW_STATUS);
      assert.equal(road.width_review.width_m, 9.69);
      assert.equal(road.width_review.width_m, original.width_display.width_m);
      assert.equal(road.width_review.width_basis, "GIS_MIN_WIDTH_RETAINED");
      assert.equal(road.width_review.source, original.width_display.source);
      assert.equal(road.width_review.source_field, original.width_display.source_field);
      assert.equal(road.width_review.evidence.method, "USER_REQUESTED_CONNECTION");
      assert.equal(road.width_review.evidence.range_m, null);
      assert.equal(road.width_review.evidence.sample_count, null);
      assert.equal(road.width_review.geometry_adjustment.kind, "smooth_connection");
      assert.notDeepEqual(road.width_review.display_points, road.points);
    } else {
      assert.equal(road.width_review.status, REVIEW_WIDTH_STATUS);
      assert.equal(road.width_review.width_m, 9.75);
      assert.equal(road.width_review.evidence.method, "USER_NAVER_MAP_DISTANCE");
      assert.deepEqual(road.width_review.evidence.range_m, [9.5, 10]);
      assert.equal(road.width_review.evidence.sample_count, 3);
      assert.match(road.width_review.evidence.note, /평균이나 현장 실측값이 아니다/);
    }
    assert.match(road.width_review.source_manifest_sha256, /^[a-f0-9]{64}$/);
  }
  const camerasById = new Map(result.cameras.map((camera) => [camera.id, camera]));
  const originalsById = new Map([...JSON.parse(input.cameraBytes).cameras, ...JSON.parse(input.extraBytes).cameras]
    .map((camera) => [camera.id, camera]));
  const roadsById = new Map(result.site.roads.map((road) => [road.id, road]));
  for (const id of ["gis-cctv-site-63", "gis-cctv-site-65"]) {
    const camera = camerasById.get(id), roadSite = result.roadSites.get(id);
    const anchorRoad = roadsById.get(roadSite.evidence.anchor_road_id);
    const displayed = getRoadDisplayPoints(anchorRoad);
    assert.deepEqual(camera, originalsById.get(id), "GCTV 13·14의 실제 등록 좌표·속성·광학값을 보존한다");
    assert.ok(onPolyline(roadSite.trial_position, displayed));
    assert.ok(Math.abs(roadSite.evidence.source_to_trial_m - distanceFromPolyline(camera.position, displayed)) < 1e-7,
      "도로 보정 여부와 관계없이 선택 도로의 가장 가까운 표시 중심점에 둔다");
    for (const direction of roadSite.directions) {
      assert.deepEqual(direction.position, roadSite.trial_position, "GCTV 13·14의 방향별 입구로 추가 이동하지 않는다");
      assert.ok(direction.source_road_ids.some((roadId) =>
        onPolyline(direction.evidence.target_position, getRoadDisplayPoints(roadsById.get(roadId)))),
      "시선 목표는 해당 가지의 표시 중앙선에 둔다");
      const pose = cameraGeometry(trialSettings(direction));
      assert.deepEqual(pose.position, [direction.position[0], 5, -direction.position[1]]);
      const delta = direction.evidence.target_position.map((value, axis) => value - direction.position[axis]);
      const horizontalLength = Math.hypot(pose.forward[0], pose.forward[2]);
      const targetLength = Math.hypot(...delta);
      assert.ok(Math.abs(pose.forward[0] / horizontalLength - delta[0] / targetLength) < 1e-9);
      assert.ok(Math.abs(-pose.forward[2] / horizontalLength - delta[1] / targetLength) < 1e-9);
    }
  }
});

test("독립 차량 화면은 확장 요청 없이 기준 GIS·4 GCTV를 보존하고 도로별 13개 임시 시점을 쓴다", local, async () => {
  const input = fixture();
  const { result, calls } = await runController(input, { integrated: false,
    fetcher: () => assert.fail("독립 시험은 확장 파일에 의존하면 안 된다") });
  assert.equal(calls.length, 0);
  // VM 객체를 JSON으로 넘기는 양쪽에 같은 정규화를 적용한다(-0은 JSON 직렬화에서 0이 된다).
  assert.deepEqual(plain(result.site), plain(JSON.parse(input.siteBytes)));
  assert.deepEqual(plain(result.cameraData), plain(JSON.parse(input.cameraBytes)));
  assert.equal(result.cameras.length, 4);
  const { directionCount, counts } = assertRoadPositions(result);
  assert.equal(directionCount, 13);
  assert.deepEqual(counts, [2, 4, 3, 4]);
  assert.ok(result.site.roads.every((road) => !road.width_review));
});

test("실제 통합 진입은 각 확장 파일의 누락·손상을 좁은 장면으로 숨기지 않고 거부한다", expandedLocal, async () => {
  for (const key of ["gisBytes", "extraBytes"]) {
    const missing = fixture(paths);
    delete missing[key];
    await assert.rejects(runController(missing), /확장 자료 오류.*HTTP 404/);
    const corrupt = fixture(paths);
    corrupt[key] = Buffer.from("손상된 확장 JSON");
    await assert.rejects(runController(corrupt), /확장 자료 오류.*유효한 JSON이 아닙니다/);
  }
});

test("기준 카메라·GIS 지문 불일치는 통합·독립 진입 모두 거부한다", expandedLocal, async () => {
  for (const integrated of [false, true]) {
    const input = fixture(paths), bad = JSON.parse(input.cameraBytes);
    bad.site_sha256 = "0".repeat(64);
    input.cameraBytes = Buffer.from(JSON.stringify(bad));
    await assert.rejects(runController(input, { integrated }), /GIS 장면이 바뀌었습니다/);
  }
});

test("실제 통합 진입은 기준 장면·카메라·GIS 확장의 바이트 지문 불일치를 거부한다", expandedLocal, async () => {
  for (const [key, message] of [["siteBytes", /원본 장면 SHA-256/],
    ["cameraBytes", /base_cameras_sha256/], ["gisBytes", /gis_expansion_sha256/]]) {
    const input = fixture(paths);
    input[key] = Buffer.concat([input[key], Buffer.from("\n")]);
    await assert.rejects(runController(input), message);
  }
  const input = fixture(paths), bad = JSON.parse(input.extraBytes);
  bad.gis_expansion_sha256 = "0".repeat(64);
  input.extraBytes = Buffer.from(JSON.stringify(bad));
  await assert.rejects(runController(input), /gis_expansion_sha256가 다릅니다/);
});

test("통합 확장 연결 중 화면이 종료되면 늦은 결과로 표시 DOM이나 차량 상태를 만들지 않는다", expandedLocal, async () => {
  const { result, calls, nodes, stateCalls } = await runController(fixture(paths), { disposeDuringFetch: true });
  assert.equal(calls.length, 2, "실제 확장 요청이 시작된 뒤 화면을 종료한다");
  assert.equal(result, undefined);
  assert.equal(nodes.size, 0);
  assert.equal(stateCalls.length, 0);
});

test("독립 연결 중 화면이 종료되면 지문 계산의 늦은 결과로 차량 상태를 만들지 않는다", local, async () => {
  const { result, nodes, stateCalls } = await runController(fixture(), { integrated: false, disposed: true });
  assert.equal(result, undefined);
  assert.equal(nodes.size, 0);
  assert.equal(stateCalls.length, 0);
});
