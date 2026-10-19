/* 기본 편집기와 차량 시험 화면이 함께 쓰는 회전 고리·앞 방향 화살표. 배치 판정은 하지 않는다. */
import { handlePose, ROTATE_HANDLE } from "./ground-frame.js";

// 편집 구역 면·테두리보다 조금 높은 표시용 값이며 배치 판정 숫자가 아니다.
const HANDLE_LIFT = 0.07;
const HANDLE_OPACITY = 0.6;
const HANDLE_COLOR = 0x7c3aed;

function makeHandle(THREE, parent, color, arrowColor) {
  const created = [];
  const keep = (resource) => { created.push(resource); return resource; };
  const material = (partColor) => new THREE.MeshBasicMaterial({ color: partColor, transparent: true,
    opacity: HANDLE_OPACITY, depthWrite: false, side: THREE.DoubleSide });
  const group = new THREE.Group();
  try {
    const { inner, outer, arrow } = ROTATE_HANDLE;
    const tip = new THREE.Shape();
    tip.moveTo(outer + arrow, 0);
    tip.lineTo(inner, arrow);
    tip.lineTo(inner, -arrow);
    tip.closePath();
    for (const [part, make, partColor] of [
      ["ring", () => new THREE.RingGeometry(inner, outer, 64), color],
      ["arrow", () => new THREE.ShapeGeometry(tip), arrowColor],
    ]) {
      const geometry = keep(make());
      geometry.rotateX(-Math.PI / 2);
      geometry.translate(0, 0, 0);
      const mesh = new THREE.Mesh(geometry, keep(material(partColor)));
      mesh.userData.role = "rotate_handle";
      mesh.userData.part = part;
      group.add(mesh);
    }
    group.visible = false;
    parent.add(group);
    return group;
  } catch (error) {
    // add가 붙인 뒤 던졌으면 소유 부모의 dispose가 해제한다. 살아 있는 자원을 먼저 해제하지 않는다.
    if (parent.children.includes(group)) throw error;
    const failures = [error];
    for (const resource of created) {
      try { resource.dispose(); } catch (cleanupError) { failures.push(cleanupError); }
    }
    if (failures.length > 1) throw new AggregateError(failures, "회전 고리 생성과 오류 정리가 실패했다");
    throw error;
  }
}

/** 자세를 먼저 검증하고 고리 한 벌을 재사용한다. 화살표 색을 생략하면 고리 색을 함께 쓴다.
 * 도형·재질의 해제 책임은 parent 소유자에게 있다. */
export function showRotateHandle(THREE, parent, current, pose, color = HANDLE_COLOR, arrowColor = color) {
  const transform = handlePose(pose, HANDLE_LIFT);
  const handle = current ?? makeHandle(THREE, parent, color, arrowColor);
  handle.scale.set(transform.radius, 1, transform.radius);
  handle.rotation.y = transform.yaw;
  handle.position.set(...transform.position);
  handle.visible = true;
  return handle;
}
