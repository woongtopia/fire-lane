import assert from "node:assert/strict";
import test from "node:test";
import {traceLines} from "../web/js/ui/jisan-comparison.js";

test("경로별 순서를 복원하고 맞닿은 조각만 이어서 실제 도로 사이에 선을 만들지 않는다", () => {
  const piece = (trace, order, coordinates) => ({properties:{trace, order}, geometry:{type:"LineString", coordinates}});
  const parts = [
    piece("original", 3, [[4,1],[5,1]]),
    piece("wide", 1, [[1,1],[5,1]]),
    piece("original", 2, [[2,1],[3,1]]),
    piece("original", 1, [[1,1],[2,1]]),
  ];
  const before = structuredClone(parts);
  assert.deepEqual(traceLines(parts, "original"), [[[1,1],[2,1],[3,1]],[[4,1],[5,1]]]);
  assert.deepEqual(traceLines(parts, "wide"), [[[1,1],[5,1]]]);
  assert.throws(() => traceLines(parts, "absent"), /경로 선/);
  assert.deepEqual(parts, before);
});
