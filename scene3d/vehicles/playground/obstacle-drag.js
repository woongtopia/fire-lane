/* 지면 [동, 북] m에서 드래그 시작 모서리와 끝점을 정육면체로 환산한다. */
const point = (value) => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite);

export function cubeFromGroundDrag(anchor, end) {
  if (!point(anchor) || !point(end)) {
    return { ok: false, code: "INVALID_OBSTACLE_DRAG", reason: "지면 위의 시작점과 끝점이 필요합니다." };
  }
  const delta = end.map((value, axis) => value - anchor[axis]);
  const side_m = Math.max(...delta.map(Math.abs));
  if (!Number.isFinite(side_m) || side_m <= 0) {
    return { ok: false, code: "INVALID_OBSTACLE_SIZE", reason: "지면을 끌어 장애물 크기를 정해 주세요." };
  }
  // 한 축만 움직인 경우 움직이지 않은 축은 양의 방향으로 확장한다.
  const center_m = anchor.map((value, axis) => value + (delta[axis] < 0 ? -1 : 1) * side_m / 2);
  if (!center_m.every(Number.isFinite)) {
    return { ok: false, code: "INVALID_OBSTACLE_DRAG", reason: "이 좌표에서 장애물 위치를 계산할 수 없습니다." };
  }
  return { ok: true, center_m, side_m, heading_deg: 0,
    dimensions_m: { length: side_m, width: side_m, height: side_m } };
}
