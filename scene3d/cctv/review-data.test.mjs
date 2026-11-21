// 합성 입력 검증이다. 위치 정확도·실제 CCTV 광학값을 검증한 결과가 아니다.
import test from "node:test";
import assert from "node:assert/strict";
import { inspectCctvReview, trialSettings, TRIAL_OPTICS } from "./review-data.js";
import { cameraGeometry } from "./camera-math.js";

const SITE_HASH = "a".repeat(64);
const SOURCE_HASH = "b".repeat(64);

function fixture() {
  const frame = {
    source_crs: "EPSG:4326", metric_crs: "EPSG:5186",
    origin: [200000, 600000], origin_lonlat: [127, 38],
    units: "m", ground_axes: ["east", "north"], height_axis: "up",
  };
  const site = {
    kind: "REAL_GIS_REVIEW", version: 1, frame,
    roads: [
      { selected: true, points: [[0, 0], [10, 0]] },
      { selected: true, points: [[10, 0], [10, 30]] },
      { selected: false, points: [[1000, 1000], [2000, 1000]] },
    ],
  };
  const data = {
    kind: "CCTV_POSITION_REVIEW", version: 1,
    frame: structuredClone(frame), site_sha256: SITE_HASH,
    source: { path: "web/data/cctv.geojson", sha256: SOURCE_HASH },
    cameras: [{
      id: "gis-cctv-site-54", source_feature_index: 54,
      position: [0, 0], lonlat: [127, 38], label: "합성 시험 지점",
      position_status: "GIS_POSITION_UNVERIFIED",
      height_m: null, heading_deg: null, tilt_deg: null, horizontal_fov_deg: null,
      source_properties: { z: 20.5, "촬영방면": "360도", "카메라대수": 3, "카메라화소": "200만" },
    }],
  };
  return { data, site };
}

function freezeTree(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freezeTree);
    Object.freeze(value);
  }
  return value;
}

test("review input keeps GIS position status, source metadata and unknown optics without mutation", () => {
  const { data, site } = fixture();
  const original = structuredClone({ data, site });
  freezeTree(data);
  freezeTree(site);
  assert.equal(inspectCctvReview(data, site, SITE_HASH), data.cameras);
  assert.deepEqual({ data, site }, original);
  assert.equal(data.cameras[0].height_m, null);
  assert.equal(data.cameras[0].source_properties.z, 20.5);
});

test("stale GIS snapshot hash and missing or malformed current hashes are rejected", () => {
  const { data, site } = fixture();
  for (const hash of ["c".repeat(64), "a".repeat(63), "A".repeat(64), "", undefined]) {
    assert.throws(() => inspectCctvReview(data, site, hash), /GIS 장면이 바뀌었습니다/);
  }
  delete data.site_sha256;
  assert.throws(() => inspectCctvReview(data, site, SITE_HASH), /GIS 장면이 바뀌었습니다/);
});

test("every shared coordinate frame component must match the same GIS snapshot", () => {
  const replacements = {
    source_crs: "EPSG:5179", metric_crs: "EPSG:3857", origin: [0, 0],
    origin_lonlat: [0, 0], units: "ft", ground_axes: ["north", "east"], height_axis: "down",
  };
  for (const [key, value] of Object.entries(replacements)) {
    const { data, site } = fixture();
    data.frame[key] = value;
    assert.throws(() => inspectCctvReview(data, site, SITE_HASH), /GIS 좌표 기준이 다릅니다/);
  }
});

test("invalid local positions and longitude/latitude are not coerced or repaired", () => {
  for (const field of ["position", "lonlat"]) {
    for (const value of [null, [1], [1, 2, 3], [NaN, 0], [0, Infinity], [true, 0], ["1", 2]]) {
      const { data, site } = fixture();
      data.cameras[0][field] = value;
      assert.throws(() => inspectCctvReview(data, site, SITE_HASH), /지점 좌표가 잘못/);
    }
  }
  for (const lonlat of [[181, 35], [127, -91]]) {
    const { data, site } = fixture();
    data.cameras[0].lonlat = lonlat;
    assert.throws(() => inspectCctvReview(data, site, SITE_HASH), /지점 좌표가 잘못/);
  }
});

test("empty and duplicate site IDs or invalid source identification fail before display", () => {
  for (const id of ["", "   ", null]) {
    const { data, site } = fixture();
    data.cameras[0].id = id;
    assert.throws(() => inspectCctvReview(data, site, SITE_HASH), /지점 ID/);
  }
  const { data, site } = fixture();
  data.cameras.push(structuredClone(data.cameras[0]));
  assert.throws(() => inspectCctvReview(data, site, SITE_HASH), /지점 ID/);
  for (const sourceIndex of [-1, 0.5, "54", null]) {
    const input = fixture();
    input.data.cameras[0].source_feature_index = sourceIndex;
    assert.throws(() => inspectCctvReview(input.data, input.site, SITE_HASH), /원본 행/);
  }
});

test("review input cannot claim confirmed location or promote any non-null optical value", () => {
  for (const key of ["height_m", "heading_deg", "tilt_deg", "horizontal_fov_deg"]) {
    for (const value of [0, 6, 360, "6", false, NaN, undefined]) {
      const { data, site } = fixture();
      data.cameras[0][key] = value;
      assert.throws(() => inspectCctvReview(data, site, SITE_HASH), /실제 촬영값이 섞여/);
    }
  }
  const { data, site } = fixture();
  data.cameras[0].position_status = "VERIFIED";
  assert.throws(() => inspectCctvReview(data, site, SITE_HASH), /위치 확인 상태/);
});

test("missing source provenance fails and an empty candidate set stays empty", () => {
  const { data, site } = fixture();
  data.cameras = [];
  assert.deepEqual(inspectCctvReview(data, site, SITE_HASH), []);
  data.source.sha256 = "unknown";
  assert.throws(() => inspectCctvReview(data, site, SITE_HASH), /CCTV 출처/);
});

test("road trial settings copy virtual position without changing source optics or the derived record", () => {
  const { data } = fixture();
  const direction = { position: [12, 25], heading_deg: 270 };
  const original = structuredClone({ data, direction });
  freezeTree(data);
  freezeTree(direction);
  const trial = trialSettings(direction);
  assert.deepEqual(trial, { ...TRIAL_OPTICS, position: [12, 25], heading_deg: 270 });
  assert.notEqual(trial.position, direction.position);
  trial.position[0] = 100;
  trial.height_m = 20;
  assert.deepEqual({ data, direction }, original);
  assert.equal(TRIAL_OPTICS.height_m, 5);
  assert.equal(data.cameras[0].height_m, null);
});

test("user tilt adjustment raises the view 10 degrees while preserving positions and document height", () => {
  const { data, site } = fixture();
  const direction = { position: [12, 25], heading_deg: 90 };
  const original = structuredClone({ data, site, direction });
  freezeTree(data);
  freezeTree(site);
  freezeTree(direction);
  inspectCctvReview(data, site, SITE_HASH);

  const trial = trialSettings(direction);
  assert.equal(trial.height_m, 5);
  assert.equal(trial.tilt_deg, 20);
  assert.equal(trial.horizontal_fov_deg, 60);
  const pose = cameraGeometry(trial);
  assert.deepEqual(pose.position, [12, 5, -25]);
  const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10,
    `expected ${expected}, received ${actual}`);
  close(pose.forward[0], Math.cos(20 * Math.PI / 180));
  close(pose.forward[1], -Math.sin(20 * Math.PI / 180));
  close(pose.forward[2], 0);
  // 5m 높이·아래 20°의 중심 광선은 지면에서 약 13.737m 앞을 향한다.
  const groundRayDistance = -pose.position[1] / pose.forward[1];
  close(pose.position[0] + pose.forward[0] * groundRayDistance, 12 + 13.737387097273);
  close(pose.position[1] + pose.forward[1] * groundRayDistance, 0);
  close(pose.position[2] + pose.forward[2] * groundRayDistance, -25);
  // 임시 수평 60°를 16:9 화면에 맞게 세로 화각으로 변환해야 한다.
  close(pose.vertical_fov_deg, 2 * Math.atan(Math.tan(Math.PI / 6) / (16 / 9)) * 180 / Math.PI);

  const previousPose = cameraGeometry({ ...trial, tilt_deg: 30 });
  assert.deepEqual(previousPose.position, pose.position);
  assert.deepEqual(previousPose.right, pose.right);
  const elevation = (camera) => Math.asin(camera.forward[1]) * 180 / Math.PI;
  close(elevation(pose) - elevation(previousPose), 10);
  assert.notDeepEqual(previousPose.ground_polygon, pose.ground_polygon);
  assert.deepEqual(trial.position, direction.position);
  assert.deepEqual({ data, site, direction }, original);
  for (const key of ["height_m", "heading_deg", "tilt_deg", "horizontal_fov_deg"]) {
    assert.equal(data.cameras[0][key], null);
  }
});

test("missing or invalid derived road position and heading fail instead of aiming at a route midpoint", () => {
  for (const direction of [null, {}, { position: [0, 0] },
    { position: [0, NaN], heading_deg: 90 }, { position: [0, 0], heading_deg: 360 },
    { position: [0, 0], heading_deg: -1 }, { position: [0, 0], heading_deg: "90" }]) {
    assert.throws(() => trialSettings(direction), /가상 도로 시점/);
  }
});
