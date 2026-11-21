import assert from "node:assert/strict";
import test from "node:test";
import { fitGroundPointsDistance } from "./fit-points.js";

// 투영 검사는 별도의 yaw/pitch 식을 사용한다. 합성 좌표이며 실제 GIS 정확도 검사는 아니다.
function projected(input, distance) {
  const yaw = Math.atan2(input.direction[0], input.direction[2]);
  const pitch = Math.asin(input.direction[1] / Math.hypot(...input.direction));
  const half = Math.tan(input.verticalFovDeg * Math.PI / 360);
  return input.points.flatMap(([east, north]) => [0, input.maxHeight].map((height) => {
    const x = east - input.target[0], y = height - input.target[1], z = -north - input.target[2];
    const horizontalDepth = Math.sin(yaw) * x + Math.cos(yaw) * z;
    const depth = distance - Math.cos(pitch) * horizontalDepth - Math.sin(pitch) * y;
    return {
      x: (Math.cos(yaw) * x - Math.sin(yaw) * z) / (depth * half * input.aspect),
      y: (Math.cos(pitch) * y - Math.sin(pitch) * horizontalDepth) / (depth * half), depth,
    };
  }));
}
const points = [[-400, 0], [-210, 420], [350, 300], [400, -160], [50, -200], [0, 150]];
const sample = (overrides = {}) => ({ points, maxHeight: 50, target: [0, 25, -110],
  direction: [0.35, 1, 0.65], verticalFovDeg: 50, aspect: 960 / 650, ...overrides });

test("가로·세로 화면의 입체·위 시점에서 바닥과 최고 높이 전체가 시야 안에 든다", () => {
  for (const aspect of [960 / 650, 400 / 900]) for (const direction of [[0.35, 1, 0.65], [0, 1, 0.00001]]) {
    const input = sample({ aspect, direction }), before = structuredClone(input);
    const distance = fitGroundPointsDistance(input);
    for (const point of projected(input, distance)) {
      assert.ok(point.depth > 0);
      assert.ok(Math.abs(point.x) < 1, `가로 시야 이탈: ${point.x}`);
      assert.ok(Math.abs(point.y) < 1, `세로 시야 이탈: ${point.y}`);
    }
    assert.deepEqual(input, before);
  }
});

test("여백 없는 맞춤은 경계에 닿고 더 가까이 옮기면 일부 도형이 잘린다", () => {
  const input = sample({ padding: 1, maxHeight: 180 });
  const distance = fitGroundPointsDistance(input);
  const screen = projected(input, distance);
  assert.ok(screen.every((point) => point.depth > 0 && Math.abs(point.x) <= 1 + 1e-10 && Math.abs(point.y) <= 1 + 1e-10));
  const edge = Math.max(...screen.flatMap((point) => [Math.abs(point.x), Math.abs(point.y)]));
  assert.ok(Math.abs(edge - 1) < 1e-10);
  assert.ok(projected(input, distance * 0.97).some((point) => Math.abs(point.x) > 1 || Math.abs(point.y) > 1));
});

test("대각선·불규칙 구역은 빈 bounds 모서리까지 감싼 구보다 가까이 맞추며 원점 이동에 불변이다", () => {
  const input = sample(), distance = fitGroundPointsDistance(input);
  const sphereDistance = Math.hypot(800, 620, 50) / 2 / Math.sin(25 * Math.PI / 180) * 1.15;
  assert.ok(distance < sphereDistance * 0.9);
  const shifted = { ...input, points: input.points.map(([e, n]) => [e + 9000, n - 12000]),
    target: [input.target[0] + 9000, input.target[1], input.target[2] + 12000] };
  assert.ok(Math.abs(fitGroundPointsDistance(shifted) - distance) < 1e-8);
  assert.ok(Math.abs(fitGroundPointsDistance({ ...input, direction: input.direction.map((n) => n * 5) }) - distance) < 1e-8);
});

test("정확히 위에서 내려다보는 방향도 유효하며 빈 점·NaN·잘못된 카메라 시야는 거부한다", () => {
  const top = sample({ direction: [0, 1, 0] });
  assert.ok(projected(top, fitGroundPointsDistance(top)).every((point) => Math.abs(point.x) < 1 && Math.abs(point.y) < 1));
  for (const values of [{ points: [] }, { points: [[NaN, 0]] }, { maxHeight: -1 }, { target: [0, Infinity, 0] },
    { direction: [0, 0, 0] }, { verticalFovDeg: 0 }, { verticalFovDeg: 180 }, { aspect: 0 }, { padding: 0.9 }]) {
    assert.throws(() => fitGroundPointsDistance(sample(values)), /전체 보기/);
  }
});
