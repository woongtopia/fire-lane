import test from "node:test";
import assert from "node:assert/strict";
import { cubeResizeFromGroundDrag } from "./obstacle-resize-drag.js";
import { sinCosDeg } from "../../core/geometry.js";

function cube(heading_deg = 0, side_m = 4) {
  return { source_kind: "OBSTACLE_TRIAL", shape: "cube", object_role: "obstruction",
    center_m: [12, -30], heading_deg,
    dimensions_m: { length: side_m, width: side_m, height: side_m } };
}

function diagonal(heading, [forward, right]) {
  const [s, c] = sinCosDeg(heading);
  return [forward * s + right * c, forward * c - right * s];
}

test("회전된 정육면체의 네 모서리 모두 중심·방향을 유지하며 같은 크기로 확장한다", () => {
  for (const heading of [0, 37, 90, 180, 270, -270]) {
    for (const forward of [-1, 1]) for (const right of [-1, 1]) {
      const record = cube(heading), corner = [forward, right];
      const start = [50, -60];
      const end = start.map((value, axis) => value + diagonal(heading, corner)[axis] * 1.5);
      const result = cubeResizeFromGroundDrag(record, corner, start, end);
      assert.equal(result.ok, true);
      assert.ok(Math.abs(result.side_m - 7) < 1e-12);
      assert.deepEqual(result.center_m, record.center_m);
      assert.equal(result.heading_deg, heading);
      assert.deepEqual(result.dimensions_m,
        { length: result.side_m, width: result.side_m, height: result.side_m });
    }
  }
});

test("포인터를 누른 위치가 모서리 중심과 달라도 시작 시 크기가 튀지 않는다", () => {
  const record = cube(37), start = [123.45, -97.8];
  const result = cubeResizeFromGroundDrag(record, [-1, 1], start, [...start]);
  assert.equal(result.ok, true);
  assert.equal(result.side_m, 4);
  assert.deepEqual(result.center_m, [12, -30]);
  assert.notEqual(result.center_m, record.center_m);
});

test("대각선 안쪽 드래그는 균일하게 줄이고 옆으로 벗어나는 성분은 크기를 바꾸지 않는다", () => {
  const record = cube();
  const smaller = cubeResizeFromGroundDrag(record, [1, 1], [10, 20], [9, 19]);
  assert.equal(smaller.side_m, 2);
  assert.deepEqual(smaller.dimensions_m, { length: 2, width: 2, height: 2 });
  const perpendicular = cubeResizeFromGroundDrag(record, [1, 1], [10, 20], [12, 18]);
  assert.equal(perpendicular.side_m, 4);
  assert.equal(cubeResizeFromGroundDrag(cube(0, 1), [1, 1], [0, 0], [-0.49, -0.49]).ok, true);
});

test("중심을 지나 0 이하가 되거나 계산이 넘치는 드래그는 크기를 보충하지 않고 거부한다", () => {
  for (const end of [[-2, -2], [-3, -3], [1e308, 1e308]]) {
    const result = cubeResizeFromGroundDrag(cube(), [1, 1], [0, 0], end);
    assert.equal(result.ok, false);
    assert.equal(result.code, "INVALID_OBSTACLE_SIZE");
  }
  assert.equal(cubeResizeFromGroundDrag(cube(), [1, 1], [-1e308, 0], [1e308, 0]).ok, false);
});

test("차량·잘못된 정육면체 제원·지면 좌표·모서리 부호를 거부한다", () => {
  const valid = cube();
  for (const record of [null, { ...valid, source_kind: "VEHICLE_TRIAL" },
    { ...valid, shape: "box" }, { ...valid, object_role: "vehicle" }]) {
    assert.equal(cubeResizeFromGroundDrag(record, [1, 1], [0, 0], [1, 1]).code, "OBSTACLE_RESIZE_ONLY");
  }
  for (const dimensions_m of [null, { length: 0, width: 0, height: 0 },
    { length: 2, width: 3, height: 2 }, { length: "2", width: "2", height: "2" },
    { length: Infinity, width: Infinity, height: Infinity }]) {
    assert.equal(cubeResizeFromGroundDrag({ ...valid, dimensions_m }, [1, 1], [0, 0], [1, 1]).ok, false);
  }
  for (const value of [null, [], [0], new Array(2), ["0", 0], [NaN, 0], [Infinity, 0], [0, 0, 0]]) {
    assert.equal(cubeResizeFromGroundDrag(valid, [1, 1], value, [1, 1]).ok, false);
    assert.equal(cubeResizeFromGroundDrag(valid, [1, 1], [0, 0], value).ok, false);
    assert.equal(cubeResizeFromGroundDrag({ ...valid, center_m: value }, [1, 1], [0, 0], [1, 1]).ok, false);
  }
  for (const corner of [null, [], [1], [0, 1], [1, 2], [true, 1], [1, 1, 1]]) {
    assert.equal(cubeResizeFromGroundDrag(valid, corner, [0, 0], [1, 1]).ok, false);
  }
  for (const heading_deg of [null, "0", NaN, Infinity]) {
    assert.equal(cubeResizeFromGroundDrag({ ...valid, heading_deg }, [1, 1], [0, 0], [1, 1]).ok, false);
  }
});

test("성공·거부 모두 입력 기록·좌표·모서리 부호를 변경하지 않는다", () => {
  const record = Object.freeze({ ...cube(), center_m: Object.freeze([12, -30]),
    dimensions_m: Object.freeze({ length: 4, width: 4, height: 4 }) });
  const corner = Object.freeze([1, -1]), start = Object.freeze([2, 3]), end = Object.freeze([0, 5]);
  const before = structuredClone({ record, corner, start, end });
  assert.equal(cubeResizeFromGroundDrag(record, corner, start, end).ok, true);
  assert.equal(cubeResizeFromGroundDrag(record, corner, start, [10, -5]).ok, false);
  assert.deepEqual({ record, corner, start, end }, before);
});
