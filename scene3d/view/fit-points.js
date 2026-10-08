/* 확장 구역의 실제 지면 좌표를 관찰 카메라 시야에 맞춘다. GCTV 광학값과 무관하다. */
import { groundToWorldXYZ } from "./ground-frame.js";

const finite = (value, size) => Array.isArray(value) && value.length === size && value.every(Number.isFinite);

/** target·direction은 월드 XYZ, points는 GIS [동, 북]. 모든 점의 바닥과 최고 높이를 포함한다. */
export function fitGroundPointsDistance({ points, maxHeight, target, direction, verticalFovDeg, aspect, padding = 1.12 }) {
  if (!Array.isArray(points) || !points.length || !points.every((point) => finite(point, 2))
      || !Number.isFinite(maxHeight) || maxHeight < 0 || !finite(target, 3) || !finite(direction, 3)
      || !Number.isFinite(verticalFovDeg) || verticalFovDeg <= 0 || verticalFovDeg >= 180
      || !Number.isFinite(aspect) || aspect <= 0 || !Number.isFinite(padding) || padding < 1) {
    throw new Error("전체 보기에는 유효한 좌표·높이·카메라 시야가 필요합니다.");
  }
  const length = Math.hypot(...direction);
  if (!Number.isFinite(length) || length === 0) throw new Error("전체 보기 카메라 방향이 유효하지 않습니다.");
  const back = direction.map((value) => value / length);
  const horizontal = Math.hypot(back[0], back[2]);
  const right = horizontal > 0 ? [back[2] / horizontal, 0, -back[0] / horizontal] : [1, 0, 0];
  const up = [back[1] * right[2], back[2] * right[0] - back[0] * right[2], -back[1] * right[0]];
  const tanVertical = Math.tan(verticalFovDeg * Math.PI / 360), tanHorizontal = tanVertical * aspect;
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  let distance = 1;
  for (const point of points) for (const height of [0, maxHeight]) {
    const relative = groundToWorldXYZ(point, height).map((value, axis) => value - target[axis]);
    const required = dot(relative, back) + Math.max(
      Math.abs(dot(relative, right)) / tanHorizontal, Math.abs(dot(relative, up)) / tanVertical,
    );
    distance = Math.max(distance, required);
  }
  distance *= padding;
  if (!Number.isFinite(distance)) throw new Error("전체 보기 카메라 거리가 계산 범위를 벗어났습니다.");
  return distance;
}
