import assert from "node:assert/strict";
import test from "node:test";
import { buildSurfaceRanges, createSurfaceCulling } from "./surface-culling.js";

const triangle = (x, z = 0, size = 1) => [x, 0, z, x + size, 0, z, x, 0.2, z + size];
const positions = (...triangles) => new Float32Array(triangles.flat());

test("ranges partition every original triangle exactly once without rearranging vertices", () => {
  const input = positions(triangle(0), triangle(2), triangle(150), triangle(152), triangle(0));
  const before = input.slice();
  const ranges = buildSurfaceRanges(input);
  assert.deepEqual(ranges.map(({ start, count }) => [start, count]), [[0, 6], [6, 6], [12, 3]]);
  assert.deepEqual(input, before);
  for (const range of ranges) {
    for (let vertex = range.start; vertex < range.start + range.count; vertex++) {
      for (let axis = 0; axis < 3; axis++) {
        assert.ok(input[vertex * 3 + axis] >= range.min[axis] && input[vertex * 3 + axis] <= range.max[axis]);
      }
    }
  }
  assert.equal(ranges.reduce((sum, range) => sum + range.count, 0), input.length / 3);
});

test("dense ranges are bounded while single wide triangles are never truncated", () => {
  const input = positions(triangle(0), triangle(0), triangle(0), triangle(100, 0, 200), triangle(400));
  const ranges = buildSurfaceRanges(input, { maxTriangles: 2 });
  assert.deepEqual(ranges.map(({ start, count }) => [start, count]), [[0, 6], [6, 3], [9, 3], [12, 3]]);
  assert.ok(ranges[2].max[0] >= 300 && ranges[2].max[2] >= 200);
  assert.deepEqual(buildSurfaceRanges(new Float32Array()), []);
  for (const bad of [positions([0, 0, NaN, ...triangle(0).slice(3)]), new Float32Array(4)]) {
    assert.throws(() => buildSurfaceRanges(bad));
  }
  assert.throws(() => buildSurfaceRanges(input, { maxExtentM: 0 }));
  assert.throws(() => buildSurfaceRanges(input, { maxTriangles: 0.5 }));
});

function fixture(input) {
  const originalGroups = [{ start: 0, count: input.length / 3, materialIndex: 0 }];
  const position = { array: input, itemSize: 3, count: input.length / 3 };
  const geometry = { groups: originalGroups, getAttribute: () => position, getIndex: () => null };
  const material = { transparent: true }, matrixWorld = { translation: 0 };
  const mesh = { geometry, material, matrixWorld };
  const calls = [];
  class Vector3 { constructor(x, y, z) { this.x = x; this.y = y; this.z = z; } }
  class Box3 { constructor(min, max) { this.min = min; this.max = max; } }
  class Matrix4 {
    multiplyMatrices(left, right) {
      this.view = left.view ?? right.view;
      this.translation = (left.translation ?? 0) + (right.translation ?? 0);
      calls.push([left, right]);
      return this;
    }
  }
  class Frustum {
    setFromProjectionMatrix(matrix, coordinateSystem, reversedDepth) {
      this.view = matrix.view; this.translation = matrix.translation;
      calls.push({ coordinateSystem, reversedDepth });
      return this;
    }
    intersectsBox(box) {
      return box.max.x + this.translation >= this.view[0] && box.min.x + this.translation <= this.view[1];
    }
  }
  const THREE = { Vector3, Box3, Matrix4, Frustum, WebGLCoordinateSystem: 2000 };
  const camera = (left, right) => ({ projectionMatrix: { view: [left, right] }, matrixWorldInverse: {}, reversedDepth: false });
  return { THREE, mesh, material, geometry, position, originalGroups, camera, calls };
}

test("main, CCTV and capture recull independently while preserving transparent draw order", () => {
  const input = positions(triangle(0), triangle(100), triangle(200), triangle(0));
  const f = fixture(input), culling = createSurfaceCulling(f.THREE, { mesh: f.mesh });
  const materialArray = f.mesh.material, groups = f.geometry.groups;
  assert.deepEqual(materialArray, [f.material]);
  assert.deepEqual(groups, [{ start: 0, count: 12, materialIndex: 0 }], "the initial mesh remains complete before its first view update");

  assert.deepEqual({ ...culling.update(f.camera(-10, 10)) }, { triangles: 4, visibleTriangles: 2, ranges: 4, drawCalls: 2 });
  assert.deepEqual(groups.map(({ start, count }) => [start, count]), [[0, 3], [9, 3]], "separated visible pieces retain their original order");
  culling.update(f.camera(90, 210));
  assert.deepEqual(groups, [{ start: 3, count: 6, materialIndex: 0 }], "adjacent visible ranges use one draw call");
  culling.update(f.camera(-1000, 1000));
  assert.deepEqual(groups, [{ start: 0, count: 12, materialIndex: 0 }], "whole-scene capture retains every triangle in one draw");
  assert.equal(f.mesh.material, materialArray);
  assert.equal(f.geometry.groups, groups);
  assert.equal(f.position.array, input, "no buffer is replaced or reordered");

  assert.equal(culling.update(f.camera(500, 600)).visibleTriangles, 0);
  assert.deepEqual(groups, []);
  culling.update(f.camera(-10, 10));
  assert.deepEqual(groups.map(({ start, count }) => [start, count]), [[0, 3], [9, 3]]);
  assert.ok(f.calls.some((call) => call.coordinateSystem === 2000 && call.reversedDepth === false));
  culling.restore();
  culling.restore();
  assert.equal(f.mesh.material, f.material);
  assert.equal(f.geometry.groups, f.originalGroups);
  culling.update(f.camera(500, 600));
  assert.equal(f.geometry.groups, f.originalGroups, "restored controllers no longer alter their mesh");
});

test("culling includes whole boundary-crossing triangles and applies the mesh world transform", () => {
  const f = fixture(positions(triangle(-100, 0, 200), triangle(500)));
  const culling = createSurfaceCulling(f.THREE, { mesh: f.mesh });
  assert.equal(culling.update(f.camera(-1, 1)).visibleTriangles, 1, "a triangle covering the view is retained even with vertices outside");
  f.mesh.matrixWorld.translation = -500;
  assert.equal(culling.update(f.camera(-1, 1)).visibleTriangles, 1);
  assert.equal(f.geometry.groups[0].start, 3, "world transform moves the second triangle into the view");
  assert.equal(culling.update(f.camera(1, 1)).visibleTriangles, 1, "touching a view boundary is conservatively retained");
});

test("unsupported geometry rejects before mutating its material or groups", () => {
  for (const change of [
    (f) => { f.geometry.getIndex = () => ({ count: 3 }); },
    (f) => { f.position.itemSize = 4; },
    (f) => { f.position.isInterleavedBufferAttribute = true; },
    (f) => { f.mesh.material = [f.material]; },
  ]) {
    const f = fixture(positions(triangle(0)));
    change(f);
    const material = f.mesh.material;
    assert.throws(() => createSurfaceCulling(f.THREE, { mesh: f.mesh }));
    assert.equal(f.mesh.material, material);
    assert.equal(f.geometry.groups, f.originalGroups);
  }
});
