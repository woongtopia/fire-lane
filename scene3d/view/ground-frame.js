/* scene3d/view/ground-frame.js — 화면 규칙 중 Three.js 없이 도는 부분
   ════════════════════════════════════════════════════════════
   변환 규약은 여기 한 곳이다. 계약 지면 [동, 북](m)과 높이(위)를 Three.js 의
   x = 동, y = 위, z = −북 으로 옮긴다(core/scene-package.js FRAME).
   차량 상자의 크기·회전·위치(boxPose)와 지면 클릭 판정(decideGroundPick), 차량 선택
   판정(decideVehiclePick), 캔버스 안 판정(insideView), 회전 고리 자세·누름 판정(handlePose·
   decideHandlePick)도 여기서 정한다. view/interim-view.js 는
   이 결과를 Three.js 객체에 옮기기만 한다.
   Three.js 없이 돌아 node --test 로 core 의 차량 외곽과 화면 상자가 같은 자리·같은
   방향인지, 지면보다 앞의 물체를 누르면 지면 점을 내지 않는지 확인한다.
   ════════════════════════════════════════════════════════════ */
import { PICK_CAUSE, VEHICLE_PICK_CAUSE } from "../core/editor.js";
import { sinCosDeg } from "../core/geometry.js";

/** [동, 북], 높이 → [x, y, z] */
export const groundToWorldXYZ = ([east, north], height = 0) => [east, height, -north];

/** Three.js x, z → [동, 북] */
export const worldToGround = (x, z) => [x, -z];

/**
 * 길이 방향이 +x 인 상자를 방위각 heading(북 0°, 시계 방향)으로 돌리는 y축 회전(라디안).
 * Three.js 의 Ry(φ) 는 (1, 0, 0) 을 (cos φ, 0, −sin φ) 로 보낸다. 앞 방향은 지면에서
 * (sin θ, cos θ), 월드에서 (sin θ, 0, −cos θ) 이므로 φ = atan2(cos θ, sin θ) 다.
 */
export function yawForHeading(headingDeg) {
  const [s, c] = sinCosDeg(headingDeg);
  return Math.atan2(c, s);
}

/**
 * 확정 기록 → 상자 자세. size 는 BoxGeometry(x 길이, y 높이, z 폭) 인자 순서,
 * yaw 는 mesh.rotation.y, position 은 바닥 중심이 지면에 닿는 mesh.position 이다.
 */
export function boxPose(record) {
  const { length, width, height } = record.dimensions_m;
  return {
    size: [length, height, width],
    yaw: yawForHeading(record.heading_deg),
    position: groundToWorldXYZ(record.center_m, height / 2),
  };
}

/**
 * 화면 좌표가 캔버스 사각형 안(경계 포함)인가. rect 는 getBoundingClientRect 결과.
 * 차를 끌다 캔버스 밖에서 떼면 포인터를 잡고 있어 뗀 좌표가 캔버스 밖일 수 있다. 그 광선도
 * 지면과 만나지만 사용자가 볼 수 없는 곳이라 지면 점을 내지 않는다(pickGround).
 */
export const insideView = (clientX, clientY, rect) =>
  clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;

/** 지면보다 먼저 맞으면 지면 점을 내지 않는 물체의 역할과 원인. */
export const BLOCKING_ROLES = Object.freeze({
  building: PICK_CAUSE.BUILDING_HIT,
  vehicle: PICK_CAUSE.VEHICLE_HIT,
  cctv: PICK_CAUSE.CCTV_HIT,
});

/**
 * 광선 판정 → { ok: true, point } | { ok: false, cause }.
 * blocker        광선에 처음 맞은 가림 물체 { role, distance } 또는 null
 * groundDistance 광선이 지면 평면(y = 0)과 만나는 거리. 만나지 않으면 null
 * groundPoint    그 교점의 [동, 북]
 * 가림 물체가 지면보다 가깝거나 같은 거리면 그 물체를 누른 것으로 본다. 편집 구역 면·테두리·
 * 도로 면은 가림 물체가 아니다(판정 대상에서 뺀다).
 */
export function decideGroundPick(blocker, groundDistance, groundPoint) {
  if (blocker && (groundDistance === null || blocker.distance <= groundDistance)) {
    return { ok: false, cause: BLOCKING_ROLES[blocker.role] ?? PICK_CAUSE.UNKNOWN };
  }
  if (groundDistance === null) return { ok: false, cause: PICK_CAUSE.NO_GROUND_HIT };
  return { ok: true, point: groundPoint };
}

/**
 * 회전 고리 크기. 차량 외곽의 반 대각선(중심에서 꼭짓점까지)에 곱하는 비율이다. inner 가 1보다 커서
 * 고리는 차체 밖에 놓인다(차체를 누르면 이동, 고리를 누르면 회전). arrow 는 앞 방향 화살표 크기다. 화살표 끝이
 * 고리 바깥 가장자리(outer) 밖으로 나오는 길이이자 밑변(inner 위치)의 반폭이다(화살표 길이는 outer + arrow − inner).
 * 표시·누름용 크기이며 배치 판정 숫자가 아니다.
 */
export const ROTATE_HANDLE = Object.freeze({ inner: 1.1, outer: 1.35, arrow: 0.35 });

/**
 * 차량 자세(확정 기록 또는 미리보기 { center_m, heading_deg, dimensions_m }) → 회전 고리 자세.
 * radius 는 반 대각선(고리 크기의 기준), yaw 는 상자와 같은 회전(화살표가 차량 앞을 가리킨다),
 * position 은 높이 lift 의 고리 중심. 계산할 수 없으면 던진다(화면은 고리를 바꾸기 전에 부른다).
 */
export function handlePose(pose, lift) {
  const { length, width } = pose.dimensions_m;
  const radius = Math.hypot(length, width) / 2;
  const yaw = yawForHeading(pose.heading_deg);
  const position = groundToWorldXYZ(pose.center_m, lift);
  if (!(radius > 0) || ![radius, yaw, ...position].every(Number.isFinite)) {
    throw new RangeError("회전 고리 자세를 계산할 수 없다");
  }
  return { radius, yaw, position };
}

/**
 * 회전 고리를 눌렀는가. handleDistance 는 광선이 고리에 맞은 거리(맞지 않으면 null), blocker 는
 * 처음 맞은 가림 물체(건물·차량·CCTV 표식) 또는 null. 고리가 더 가까울 때만 고리를 누른 것이다
 * (같은 거리면 가림 물체. 지면 판정의 "가깝거나 같으면 가림" 규칙과 같다).
 */
export const decideHandlePick = (handleDistance, blocker) =>
  typeof handleDistance === "number" && (blocker === null || handleDistance < blocker.distance);

/**
 * 광선 판정 → 누른 차량. { ok: true, placementId } | { ok: false, cause }.
 * 지면 판정(decideGroundPick)의 결과에서 만든다. 그래서 건물·CCTV 표식이 앞을 가리면 뒤의
 * 차량을 고르지 않는 규칙이 두 판정에서 같다. blocker 는 { role, distance, placementId }.
 */
export function decideVehiclePick(blocker, groundDistance) {
  const ground = decideGroundPick(blocker, groundDistance, null);
  if (ground.ok) return { ok: false, cause: VEHICLE_PICK_CAUSE.GROUND_HIT };
  switch (ground.cause) {
    case PICK_CAUSE.VEHICLE_HIT:
      return typeof blocker?.placementId === "string"
        ? { ok: true, placementId: blocker.placementId }
        : { ok: false, cause: VEHICLE_PICK_CAUSE.UNKNOWN };
    case PICK_CAUSE.BUILDING_HIT: return { ok: false, cause: VEHICLE_PICK_CAUSE.BUILDING_HIT };
    case PICK_CAUSE.CCTV_HIT: return { ok: false, cause: VEHICLE_PICK_CAUSE.CCTV_HIT };
    case PICK_CAUSE.NO_GROUND_HIT: return { ok: false, cause: VEHICLE_PICK_CAUSE.NO_HIT };
    default: return { ok: false, cause: VEHICLE_PICK_CAUSE.UNKNOWN };
  }
}
