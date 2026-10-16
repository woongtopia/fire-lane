/* 관찰 화면 이동의 감도만 조정한다. 아래 값은 UI 조작 선택이며
   실제 거리 측정·차량 배치·도로 통행 판정 또는 GCTV 촬영 설정의 기준이 아니다. */
export const BASE_PAN_SPEED = 3;
export const MIN_GROUND_PAN_DISTANCE_M = 30;

const finitePoint = (value) => value && [value.x, value.y, value.z].every(Number.isFinite);

/**
 * OrbitControls와 WASD가 함께 사용할 panSpeed를 현재 시점에서 다시 계산한다.
 * 공중 target까지의 거리 대신 시선의 지면(y=0) 교점까지의 거리를 반영하고,
 * 근접 확대에서 지나치게 느려지지 않도록 조작 거리의 하한을 둔다.
 * 위치·target·시야각을 바꾸지 않으며 이전 panSpeed를 곱해 누적하지 않는다.
 */
export function syncGroundPanSpeed(camera, controls) {
  let speed = BASE_PAN_SPEED;
  const position = camera?.position, target = controls?.target;
  if (finitePoint(position) && finitePoint(target) && typeof position.distanceTo === "function") {
    const distance = position.distanceTo(target);
    if (Number.isFinite(distance) && distance > 0) {
      const drop = position.y - target.y;
      const groundDistance = position.y > 0 && Number.isFinite(drop) && drop > 0
        ? position.y / drop * distance : distance;
      const effectiveDistance = Math.max(distance, groundDistance, MIN_GROUND_PAN_DISTANCE_M);
      const calculated = BASE_PAN_SPEED * (effectiveDistance / distance);
      if (Number.isFinite(calculated) && calculated > 0) speed = calculated;
    }
  }
  if (controls && typeof controls === "object") controls.panSpeed = speed;
  return speed;
}
