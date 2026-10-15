import test from "node:test";
import assert from "node:assert/strict";
import { cubeFromGroundDrag } from "./obstacle-drag.js";

test("지면 드래그는 시작 모서리를 유지하며 네 방향 모두 같은 한 변의 정육면체를 만든다", () => {
  for (const east of [-1, 1]) for (const north of [-1, 1]) {
    const anchor = [10, -20], end = [10 + east * 2, -20 + north * 5];
    const result = cubeFromGroundDrag(anchor, end);
    assert.equal(result.ok, true);
    assert.equal(result.side_m, 5);
    assert.deepEqual(result.center_m, [10 + east * 2.5, -20 + north * 2.5]);
    assert.deepEqual(result.dimensions_m, { length: 5, width: 5, height: 5 });
    assert.deepEqual(anchor, [10, -20]);
    assert.deepEqual(end, [10 + east * 2, -20 + north * 5]);
  }
  assert.deepEqual(cubeFromGroundDrag([0, 0], [-4, 0]).center_m, [-2, 2]);
});

test("누름만 하거나 계산할 수 없는 지면 드래그는 크기를 임의 보충하지 않는다", () => {
  assert.equal(cubeFromGroundDrag([2, 2], [2, 2]).code, "INVALID_OBSTACLE_SIZE");
  for (const value of [null, [], [0], ["0", 0], [NaN, 0], [Infinity, 0]]) {
    assert.equal(cubeFromGroundDrag(value, [1, 1]).ok, false);
    assert.equal(cubeFromGroundDrag([0, 0], value).ok, false);
  }
  assert.equal(cubeFromGroundDrag([-1e308, 0], [1e308, 0]).ok, false);
});
