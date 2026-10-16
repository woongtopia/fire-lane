import test from "node:test";
import assert from "node:assert/strict";
import { BASE_PAN_SPEED, MIN_GROUND_PAN_DISTANCE_M, syncGroundPanSpeed } from "./pan-scale.js";

class Point {
  constructor(x, y, z) { Object.assign(this, { x, y, z }); }
  distanceTo(other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z); }
}

function fixture(distance, targetHeight = 0, verticalRatio = 1) {
  const target = new Point(13, targetHeight, -17);
  const camera = { position: new Point(target.x, target.y + distance * verticalRatio,
    target.z + distance * Math.sqrt(1 - verticalRatio ** 2)), up: new Point(0, 1, 0), fov: 44, zoom: 1 };
  const controls = { target, panSpeed: 999, rotateSpeed: 0.5, screenSpacePanning: false };
  return { camera, controls };
}

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(expected)),
  `actual=${actual}, expected=${expected}`);

test("지면 target의 5·20·30·50·300m 확대에서 가까운 조작 속도만 하한으로 보완한다", () => {
  assert.equal(BASE_PAN_SPEED, 3);
  assert.equal(MIN_GROUND_PAN_DISTANCE_M, 30);
  for (const [distance, expectedSpeed] of [[5, 18], [20, 4.5], [30, 3], [50, 3], [300, 3]]) {
    for (const verticalRatio of [1, 0.8]) {
      const { camera, controls } = fixture(distance, 0, verticalRatio);
      const speed = syncGroundPanSpeed(camera, controls);
      close(speed, expectedSpeed);
      assert.equal(controls.panSpeed, speed);
      close(camera.position.distanceTo(controls.target) * speed, 3 * Math.max(distance, 30));
    }
  }
});

test("공중 target을 확대해도 위·사선 시점의 실제 지면 거리당 이동 비율을 유지한다", () => {
  for (const distance of [5, 50, 300]) {
    for (const verticalRatio of [1, 0.8, 0.2]) {
      const { camera, controls } = fixture(distance, 56.1, verticalRatio);
      const speed = syncGroundPanSpeed(camera, controls);
      const orbitDistance = camera.position.distanceTo(controls.target);
      const groundDistance = camera.position.y / verticalRatio;
      close(orbitDistance * speed / groundDistance, BASE_PAN_SPEED);
      assert.ok(speed > BASE_PAN_SPEED);
    }
  }
});

test("30m 하한 전후의 유효 이동 거리는 연속이고 멀리 볼 때 기본 배율을 유지한다", () => {
  const values = [30 - 1e-7, 30, 30 + 1e-7].map((distance) => {
    const { camera, controls } = fixture(distance);
    return { distance, speed: syncGroundPanSpeed(camera, controls) };
  });
  close(values[0].distance * values[0].speed, 90);
  close(values[1].distance * values[1].speed, 90);
  close(values[2].distance * values[2].speed, 3 * values[2].distance);
  assert.equal(values[1].speed, 3);
  assert.equal(values[2].speed, 3);
});

test("지면 앞 교점이 없는 수평·상향·지하 시선은 정상 orbit 거리를 사용한다", () => {
  for (const [position, target, expected] of [
    [new Point(0, 10, 5), new Point(0, 10, 0), 18],
    [new Point(0, 10, 0), new Point(0, 15, 0), 18],
    [new Point(0, -5, 0), new Point(0, -10, 0), 18],
    [new Point(0, 10, 50), new Point(0, 10, 0), 3],
  ]) {
    const controls = { target, panSpeed: Infinity };
    close(syncGroundPanSpeed({ position }, controls), expected);
    close(controls.panSpeed, expected);
  }
});

test("거리 0·NaN·Infinity와 계산 overflow는 유한한 기본 배율로 복구한다", () => {
  for (const distance of [0, NaN, Infinity, -Infinity, -1]) {
    const { camera, controls } = fixture(5);
    camera.position.distanceTo = () => distance;
    controls.panSpeed = NaN;
    assert.equal(syncGroundPanSpeed(camera, controls), BASE_PAN_SPEED);
    assert.equal(controls.panSpeed, BASE_PAN_SPEED);
  }
  for (const value of [NaN, Infinity, -Infinity]) {
    for (const side of ["camera", "target"]) {
      const { camera, controls } = fixture(5);
      (side === "camera" ? camera.position : controls.target).y = value;
      assert.equal(syncGroundPanSpeed(camera, controls), BASE_PAN_SPEED);
      assert.equal(controls.panSpeed, BASE_PAN_SPEED);
    }
  }
  const tiny = { position: new Point(0, Number.MIN_VALUE, 0) }, controls = { target: new Point(0, 0, 0) };
  assert.equal(syncGroundPanSpeed(tiny, controls), BASE_PAN_SPEED, "하한/거리의 overflow를 panSpeed에 넣지 않는다");
  const overflow = { position: new Point(1e308, 1, 0) }, horizon = { target: new Point(0, 1 - Number.EPSILON, 0) };
  assert.equal(syncGroundPanSpeed(overflow, horizon), BASE_PAN_SPEED, "지면 투영 거리 overflow도 기본 배율로 복구한다");
});

test("미완성 카메라·target 입력을 기본 배율로 처리하고 정상값을 추정하지 않는다", () => {
  for (const camera of [null, {}, { position: {} }, { position: { x: 0, y: 5, z: 0 } }]) {
    const controls = { target: new Point(0, 0, 0), panSpeed: NaN };
    assert.equal(syncGroundPanSpeed(camera, controls), 3);
    assert.equal(controls.panSpeed, 3);
  }
  assert.equal(syncGroundPanSpeed(fixture(5).camera, null), 3);
  const controls = { panSpeed: Infinity };
  assert.equal(syncGroundPanSpeed(fixture(5).camera, controls), 3);
  assert.equal(controls.panSpeed, 3);
});

test("반복 동기화는 누적하지 않으며 시점·target·up·FOV·zoom·회전 속도를 바꾸지 않는다", () => {
  const { camera, controls } = fixture(5, 56.1, 0.8);
  Object.freeze(camera.position); Object.freeze(camera.up); Object.freeze(camera); Object.freeze(controls.target);
  const beforeCamera = structuredClone(camera), beforeControls = structuredClone(controls);
  const expected = syncGroundPanSpeed(camera, controls);
  for (let i = 0; i < 20; i++) assert.equal(syncGroundPanSpeed(camera, controls), expected);
  assert.deepEqual(structuredClone(camera), beforeCamera);
  assert.deepEqual({ ...structuredClone(controls), panSpeed: beforeControls.panSpeed }, beforeControls);
});

test("가까운 화면에서 멀리 확대하면 이전에 커진 배율을 원래 기준으로 다시 계산한다", () => {
  const { camera, controls } = fixture(5);
  assert.equal(syncGroundPanSpeed(camera, controls), 18);
  camera.position.y = 300;
  assert.equal(syncGroundPanSpeed(camera, controls), 3);
  camera.position.y = 20;
  assert.equal(syncGroundPanSpeed(camera, controls), 4.5);
});
