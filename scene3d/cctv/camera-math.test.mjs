// 합성 수치 검사다. 실제 CCTV 설치값·관측 성능을 검증하지 않는다.
import test from "node:test";
import assert from "node:assert/strict";
import { cameraGeometry, headingToward, validateCamera } from "./camera-math.js";

const config = (overrides = {}) => ({
  position: [12, -7], height_m: 6, heading_deg: 0, tilt_deg: 35,
  horizontal_fov_deg: 80, aspect_ratio: 16 / 9, preview_depth_m: 45,
  ...overrides,
});
const close = (actual, expected, tolerance = 1e-10) => assert.ok(
  Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`,
);
const vectorClose = (actual, expected) => actual.forEach((v, i) => close(v, expected[i]));
const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
const polygonClose = (actual, expected) => {
  assert.equal(actual.length, expected.length);
  for (const point of expected) assert.ok(actual.some((a) => a.every((v, i) => Math.abs(v - point[i]) < 1e-9)),
    `missing ${JSON.stringify(point)} in ${JSON.stringify(actual)}`);
};

test("camera validation accepts finite values and reports errors without coercion", () => {
  assert.deepEqual(validateCamera(config()), { ok: true, errors: [] });
  for (const value of [null, undefined, [], "camera", 4]) assert.equal(validateCamera(value).ok, false);
  for (const field of ["height_m", "heading_deg", "tilt_deg", "horizontal_fov_deg", "aspect_ratio", "preview_depth_m"]) {
    for (const value of [null, undefined, "5", true, NaN, Infinity, -Infinity]) {
      const invalid = config({ [field]: value });
      assert.equal(validateCamera(invalid).ok, false, `${field}: ${value}`);
      assert.throws(() => cameraGeometry(invalid), TypeError);
    }
  }
  for (const position of [null, [1], [1, 2, 3], [1, "2"], [NaN, 0], [, 1], { 0: 1, 1: 2 }]) {
    assert.equal(validateCamera(config({ position })).ok, false);
  }
});

test("ranges reject boundaries that cannot form the requested camera", () => {
  for (const [field, values] of [
    ["height_m", [0, -1]], ["heading_deg", [-1, 360]], ["tilt_deg", [-1, 90.01]],
    ["horizontal_fov_deg", [0, 179, 180]], ["aspect_ratio", [0, -1]], ["preview_depth_m", [0, 0.1]],
  ]) for (const value of values) assert.equal(validateCamera(config({ [field]: value })).ok, false);
  for (const tilt_deg of [0, 90]) assert.equal(validateCamera(config({ tilt_deg })).ok, true);
});

test("GIS axes and four cardinal headings match north/east/south/west", () => {
  for (const [heading_deg, forward, right] of [
    [0, [0, 0, -1], [1, 0, 0]], [90, [1, 0, 0], [0, 0, 1]],
    [180, [0, 0, 1], [-1, 0, 0]], [270, [-1, 0, 0], [0, 0, -1]],
  ]) {
    const camera = cameraGeometry(config({ heading_deg, tilt_deg: 0 }));
    vectorClose(camera.position, [12, 6, 7]);
    vectorClose(camera.forward, forward);
    vectorClose(camera.right, right);
    vectorClose(camera.up, [0, 1, 0]);
  }
});

test("pitch points down and heading remains stable looking vertically down", () => {
  const diagonal = cameraGeometry(config({ heading_deg: 90, tilt_deg: 45 }));
  vectorClose(diagonal.forward, [Math.SQRT1_2, -Math.SQRT1_2, 0]);
  for (const [heading_deg, up] of [
    [0, [0, 0, -1]], [90, [1, 0, 0]], [180, [0, 0, 1]], [270, [-1, 0, 0]],
  ]) {
    const camera = cameraGeometry(config({ heading_deg, tilt_deg: 90 }));
    vectorClose(camera.forward, [0, -1, 0]);
    vectorClose(camera.up, up);
    close(dot(camera.up, camera.forward), 0);
    close(dot(camera.right, camera.up), 0);
    close(dot(camera.right, camera.right), 1);
  }
});

test("horizontal FOV converts to vertical FOV using the fixed aspect", () => {
  close(cameraGeometry(config({ horizontal_fov_deg: 90, aspect_ratio: 1 })).vertical_fov_deg, 90);
  close(cameraGeometry(config({ horizontal_fov_deg: 90, aspect_ratio: 2 })).vertical_fov_deg,
    2 * Math.atan(0.5) * 180 / Math.PI);
  const portrait = cameraGeometry(config({ horizontal_fov_deg: 60, aspect_ratio: 0.5 }));
  assert.ok(portrait.vertical_fov_deg > 60);
});

test("downward footprint is the expected translated rectangular frustum section", () => {
  const camera = cameraGeometry(config({ height_m: 6, heading_deg: 0, tilt_deg: 90, horizontal_fov_deg: 90, aspect_ratio: 2 }));
  polygonClose(camera.ground_polygon, [[6, -10], [18, -10], [18, -4], [6, -4]]);
  const east = cameraGeometry(config({ height_m: 6, heading_deg: 90, tilt_deg: 90, horizontal_fov_deg: 90, aspect_ratio: 2 }));
  polygonClose(east.ground_polygon, [[9, -13], [15, -13], [15, -1], [9, -1]]);
});

test("horizon crossing is clipped by preview depth and does not invent far ray ground hits", () => {
  const camera = cameraGeometry(config({ position: [0, 0], height_m: 2, tilt_deg: 0,
    horizontal_fov_deg: 90, aspect_ratio: 1, preview_depth_m: 10 }));
  polygonClose(camera.ground_polygon, [[-2, 2], [2, 2], [10, 10], [-10, 10]]);
  assert.equal(camera.far, 10);
  assert.equal(camera.near, 0.1);
});

test("ground before near clip or beyond far clip yields no area", () => {
  assert.deepEqual(cameraGeometry(config({ tilt_deg: 90, height_m: 0.05 })).ground_polygon, []);
  assert.deepEqual(cameraGeometry(config({ tilt_deg: 90, height_m: 46 })).ground_polygon, []);
  assert.deepEqual(cameraGeometry(config({ tilt_deg: 0, height_m: 6,
    horizontal_fov_deg: 60, aspect_ratio: 1, preview_depth_m: 1 })).ground_polygon, []);
});

test("ground exactly on near and far planes keeps their finite intersection", () => {
  for (const height_m of [0.1, 10]) {
    const camera = cameraGeometry(config({ position: [0, 0], height_m, tilt_deg: 90,
      horizontal_fov_deg: 90, aspect_ratio: 1, preview_depth_m: 10 }));
    polygonClose(camera.ground_polygon, [[-height_m, -height_m], [height_m, -height_m],
      [height_m, height_m], [-height_m, height_m]]);
  }
});

test("oblique ground intersections stay inside all six frustum planes", () => {
  for (const heading_deg of [0, 31, 90, 227, 359]) {
    for (const tilt_deg of [0, 15, 35, 60, 90]) {
      const camera = cameraGeometry(config({ heading_deg, tilt_deg }));
      assert.ok(camera.ground_polygon.length >= 3);
      const tanH = Math.tan(80 * Math.PI / 360);
      const tanV = Math.tan(camera.vertical_fov_deg * Math.PI / 360);
      for (const [east, north] of camera.ground_polygon) {
        const delta = [east - camera.position[0], -camera.position[1], -north - camera.position[2]];
        const depth = dot(delta, camera.forward);
        assert.ok(depth >= camera.near - 1e-9 && depth <= camera.far + 1e-9);
        assert.ok(Math.abs(dot(delta, camera.right)) <= depth * tanH + 1e-9);
        assert.ok(Math.abs(dot(delta, camera.up)) <= depth * tanV + 1e-9);
      }
    }
  }
});

test("derived projection and corner overflow is rejected instead of returning Infinity", () => {
  for (const change of [
    { preview_depth_m: Number.MAX_VALUE }, { horizontal_fov_deg: Number.MIN_VALUE },
    { aspect_ratio: Number.MIN_VALUE }, { aspect_ratio: Number.MAX_VALUE },
    { position: [Number.MAX_VALUE, 0], heading_deg: 90, preview_depth_m: 1e308 / 4 },
    { height_m: Number.MAX_VALUE, tilt_deg: 0, preview_depth_m: 1e308 / 4 },
  ]) {
    const invalid = config(change);
    assert.equal(validateCamera(invalid).ok, false, JSON.stringify(change));
    assert.throws(() => cameraGeometry(invalid), TypeError);
  }
});

test("headingToward uses ground axes and rejects coincident or nonnumeric points", () => {
  for (const [to, angle] of [[[0, 1], 0], [[1, 0], 90], [[0, -1], 180], [[-1, 0], 270], [[1, 1], 45]]) {
    close(headingToward([0, 0], to), angle);
  }
  for (const [from, to] of [[[0, 0], [0, 0]], [[0, 0], ["1", 0]], [null, [1, 1]],
    [[0, 0], [Infinity, 1]], [[-Number.MAX_VALUE, 0], [Number.MAX_VALUE, 0]]]) {
    assert.throws(() => headingToward(from, to), TypeError);
  }
});

test("inputs remain unchanged and output arrays do not alias input arrays", () => {
  const input = Object.freeze({ ...config(), position: Object.freeze([12, -7]) });
  const before = structuredClone(input);
  const camera = cameraGeometry(input);
  validateCamera(input);
  headingToward(input.position, [30, 30]);
  camera.position[0] = 99;
  camera.ground_polygon[0][0] = 99;
  assert.deepEqual(input, before);
});
