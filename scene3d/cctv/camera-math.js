/* CCTV 화면 기하. 실제 설치값의 출처·확정 상태는 호출자가 별도로 표시한다.
 * 지면 [동, 북] m / 북 0°, 동 90° / tilt는 수평에서 아래로 잰 각도다.
 * ground_polygon은 표시 깊이로 자른 절두체와 y=0 평면의 교차다.
 * 건물 차폐·실제 지형·영상 판독 가능 범위를 계산한 결과가 아니다.
 */
import { groundToWorldXYZ } from "../view/ground-frame.js";
import { sinCosDeg } from "../core/geometry.js";

const NEAR = 0.1;
const DEG = Math.PI / 180;
const finiteNumber = (value) => typeof value === "number" && Number.isFinite(value);
const point2 = (value) => Array.isArray(value) && value.length === 2
  && finiteNumber(value[0]) && finiteNumber(value[1]);
const finiteVector = (value) => value.every(finiteNumber);

function frame(config) {
  const [sh, ch] = sinCosDeg(config.heading_deg);
  const [st, ct] = sinCosDeg(config.tilt_deg);
  const tangentH = Math.tan(config.horizontal_fov_deg * DEG / 2);
  const tangentV = tangentH / config.aspect_ratio;
  const verticalFov = 2 * Math.atan(tangentV) / DEG;
  // 정상 실수 입력도 산술 범위를 벗어나거나 투영이 납작해질 수 있다.
  if (!(tangentH > 0 && tangentV > 0 && verticalFov > 0 && verticalFov < 180)
      || !finiteVector([tangentH, tangentV, 1 / tangentH, 1 / tangentV,
        config.preview_depth_m * 2])) {
    throw new TypeError("카메라 화각·화면 비율·표시 깊이로 유효한 투영을 만들 수 없습니다.");
  }
  return {
    position: groundToWorldXYZ(config.position, config.height_m),
    forward: [sh * ct, -st, -ch * ct],
    right: [ch, 0, sh],
    // 수직 아래(tilt=90°)에서도 북쪽 기준 heading이 화면 위쪽에 남는다.
    up: [sh * st, ct, -ch * st],
    vertical_fov_deg: verticalFov,
    near: NEAR,
    far: config.preview_depth_m,
    tangentH,
    tangentV,
  };
}

function frustumCorners(camera) {
  const corners = [];
  for (const depth of [camera.near, camera.far]) {
    const halfWidth = depth * camera.tangentH;
    const halfHeight = depth * camera.tangentV;
    if (!(halfWidth > 0 && halfHeight > 0) || !finiteVector([halfWidth, halfHeight])) {
      throw new TypeError("카메라 절두체 크기가 계산 가능한 범위를 벗어났습니다.");
    }
    for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const offset = camera.forward.map((value, axis) => value * depth
        + camera.right[axis] * sx * halfWidth + camera.up[axis] * sy * halfHeight);
      const world = offset.map((value, axis) => camera.position[axis] + value);
      if (!finiteVector(offset) || !finiteVector(world)) {
        throw new TypeError("카메라 절두체 좌표가 계산 가능한 범위를 벗어났습니다.");
      }
      // x/z는 원점 상대값을 유지해 GIS 위치를 더하며 생기는 오차를 줄인다.
      corners.push([offset[0], world[1], offset[2]]);
    }
  }
  return corners;
}

/** 숫자 문자열·결측값은 자동 변환하지 않는다. 반환: {ok, errors:string[]}. */
export function validateCamera(config) {
  const errors = [];
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return { ok: false, errors: ["카메라 설정 객체가 필요합니다."] };
  }
  if (!point2(config.position)) errors.push("위치는 유한한 숫자 두 개 [동, 북]이어야 합니다.");
  const ranges = [
    ["height_m", (v) => v > 0, "높이는 0m보다 커야 합니다."],
    ["heading_deg", (v) => v >= 0 && v < 360, "방향은 0° 이상 360° 미만이어야 합니다."],
    ["tilt_deg", (v) => v >= 0 && v <= 90, "아래 각도는 0° 이상 90° 이하여야 합니다."],
    ["horizontal_fov_deg", (v) => v > 0 && v < 179, "수평 화각은 0°보다 크고 179°보다 작아야 합니다."],
    ["aspect_ratio", (v) => v > 0, "화면 비율은 0보다 커야 합니다."],
    ["preview_depth_m", (v) => v > NEAR, `표시 깊이는 ${NEAR}m보다 커야 합니다.`],
  ];
  for (const [key, range, message] of ranges) {
    if (!finiteNumber(config[key]) || !range(config[key])) errors.push(message);
  }
  if (errors.length === 0) {
    try {
      frustumCorners(frame(config));
    } catch (error) {
      errors.push(error.message);
    }
  }
  return { ok: errors.length === 0, errors };
}

function convexHull(points) {
  const sorted = points.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    .filter((point, index, values) => index === 0
      || point[0] !== values[index - 1][0] || point[1] !== values[index - 1][1]);
  if (sorted.length < 3) return [];
  // 외적을 계산할 때 큰 거리의 제곱으로 Infinity가 생기지 않도록 정규화한다.
  const scale = Math.max(...sorted.flat().map(Math.abs));
  if (scale === 0) return [];
  const turn = (o, a, b) => (a[0] / scale - o[0] / scale) * (b[1] / scale - o[1] / scale)
    - (a[1] / scale - o[1] / scale) * (b[0] / scale - o[0] / scale);
  const chain = (values) => {
    const hull = [];
    for (const point of values) {
      while (hull.length >= 2 && turn(hull.at(-2), hull.at(-1), point) <= 0) hull.pop();
      hull.push(point);
    }
    return hull;
  };
  const lower = chain(sorted), upper = chain([...sorted].reverse());
  const hull = [...lower.slice(0, -1), ...upper.slice(0, -1)];
  return hull.length >= 3 ? hull : [];
}

function groundPolygon(camera, corners) {
  const edges = [
    [0, 1], [1, 2], [2, 3], [3, 0],
    [4, 5], [5, 6], [6, 7], [7, 4],
    [0, 4], [1, 5], [2, 6], [3, 7],
  ];
  const points = [];
  for (const [ia, ib] of edges) {
    const a = corners[ia], b = corners[ib];
    if (a[1] === 0) points.push([a[0], -a[2]]);
    if (b[1] === 0) points.push([b[0], -b[2]]);
    if ((a[1] < 0 && b[1] > 0) || (a[1] > 0 && b[1] < 0)) {
      const scale = Math.max(Math.abs(a[1]), Math.abs(b[1]));
      const ay = Math.abs(a[1]) / scale, by = Math.abs(b[1]) / scale;
      const t = ay / (ay + by);
      points.push([a[0] * (1 - t) + b[0] * t, -(a[2] * (1 - t) + b[2] * t)]);
    }
  }
  return convexHull(points).map(([east, north]) => [
    camera.position[0] + east, -camera.position[2] + north,
  ]);
}

/** 유효하지 않은 설정은 TypeError. 입력 객체·배열을 수정하지 않는다. */
export function cameraGeometry(config) {
  const validation = validateCamera(config);
  if (!validation.ok) throw new TypeError(validation.errors.join(" "));
  const camera = frame(config);
  const polygon = groundPolygon(camera, frustumCorners(camera));
  if (polygon.some((point) => !finiteVector(point))) {
    throw new TypeError("카메라 지면 교차 좌표가 계산 가능한 범위를 벗어났습니다.");
  }
  const { tangentH, tangentV, ...result } = camera;
  return { ...result, ground_polygon: polygon };
}

/** [동, 북] 두 점의 방위각(북 0°, 동 90°). 동일한 두 점은 방향을 정할 수 없다. */
export function headingToward(from, to) {
  if (!point2(from) || !point2(to)) throw new TypeError("방향 계산에는 [동, 북] 숫자 좌표 두 개가 필요합니다.");
  const east = to[0] - from[0], north = to[1] - from[1];
  if (!finiteVector([east, north]) || (east === 0 && north === 0)) {
    throw new TypeError("두 위치가 같거나 좌표 차이가 계산 가능한 범위를 벗어났습니다.");
  }
  return ((Math.atan2(east, north) / DEG) % 360 + 360) % 360;
}
