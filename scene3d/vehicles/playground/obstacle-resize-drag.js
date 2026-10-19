/* 선택한 정육면체의 바닥 모서리 드래그를 중심·방향을 유지하는 크기 변경으로 환산한다. */
import { sinCosDeg } from "../../core/geometry.js";

const point = (value) => Array.isArray(value) && value.length === 2
  && Number.isFinite(value[0]) && Number.isFinite(value[1]);
const cornerSigns = (value) => Array.isArray(value) && value.length === 2
  && [value[0], value[1]].every((sign) => sign === -1 || sign === 1);
const failure = (code, reason) => ({ ok: false, code, reason });

/** corner = [앞 방향 부호, 오른쪽 방향 부호], start/end = 지면 [동, 북] m. */
export function cubeResizeFromGroundDrag(record, corner, start, end) {
  if (record?.source_kind !== "OBSTACLE_TRIAL" || record.shape !== "cube"
      || record.object_role !== "obstruction") {
    return failure("OBSTACLE_RESIZE_ONLY", "정육면체 장애물만 크기를 변경할 수 있습니다.");
  }
  const d = record.dimensions_m;
  if (!Number.isFinite(d?.length) || d.length <= 0 || d.width !== d.length || d.height !== d.length) {
    return failure("INVALID_OBSTACLE_SIZE", "기존 장애물의 세 치수는 같은 양수 미터 값이어야 합니다.");
  }
  if (!point(record.center_m) || !Number.isFinite(record.heading_deg)
      || !cornerSigns(corner) || !point(start) || !point(end)) {
    return failure("INVALID_OBSTACLE_DRAG", "장애물 위치·방향과 지면 위의 모서리 드래그가 필요합니다.");
  }
  const [s, c] = sinCosDeg(record.heading_deg);
  const [forward, right] = corner;
  const de = end[0] - start[0], dn = end[1] - start[1];
  // 모서리는 중심에서 한 변의 절반만큼 두 축으로 떨어져 있다. 대각선 투영의
  // 두 축 합으로 한 변의 변화량을 구하므로, 시작할 때 잡은 위치가 어긋나도 튀지 않는다.
  const side_m = d.length + de * (forward * s + right * c) + dn * (forward * c - right * s);
  if (!Number.isFinite(side_m) || side_m <= 0) {
    return failure("INVALID_OBSTACLE_SIZE", "장애물 한 변은 0보다 큰 유한한 미터 값이어야 합니다.");
  }
  return { ok: true, center_m: [...record.center_m], side_m, heading_deg: record.heading_deg,
    dimensions_m: { length: side_m, width: side_m, height: side_m } };
}
