/* 경로 선에서 화면 안내에 쓸 값을 뽑는다(남은 거리, 다음 회전).
   경로의 모양만 보고 계산하는 단순한 방법이다. 차로·신호·회전제한은 모른다. */

const LAT0 = 35.151;
const M_PER_DEG_LAT = 111320;
const M_PER_DEG_LNG = 111320 * Math.cos((LAT0 * Math.PI) / 180);

export const metersBetween = (a, b) =>
  Math.hypot((a[0] - b[0]) * M_PER_DEG_LNG, (a[1] - b[1]) * M_PER_DEG_LAT);

/* 북쪽 0도, 시계 방향으로 커지는 진행 방향. */
export const bearingOf = (a, b) =>
  ((Math.atan2((b[0] - a[0]) * M_PER_DEG_LNG, (b[1] - a[1]) * M_PER_DEG_LAT) * 180) / Math.PI + 360) % 360;

/* 경로 조각들을 하나의 선으로 잇는다. 점마다 어느 도로 위인지(이름, 구간 번호)와
   출발점에서 그 점까지의 거리(m)를 함께 적는다. */
export function routeLine(features) {
  const coordinates = [];
  const roadNames = [];
  const segUids = [];
  const distances = [];
  for (const feature of features) {
    const name = feature.properties?.road_name || "";
    const uid = feature.properties?.seg_uid ?? null;
    for (const point of feature.geometry.coordinates) {
      const last = coordinates.at(-1);
      if (last && metersBetween(last, point) < 0.01) continue;
      distances.push(last ? distances.at(-1) + metersBetween(last, point) : 0);
      coordinates.push(point.slice(0, 2));
      roadNames.push(name);
      segUids.push(uid);
    }
  }
  return { coordinates, roadNames, segUids, distances, meters: distances.at(-1) || 0 };
}

/* 출발점에서 경로를 따라 travelled(m) 만큼 간 자리.
   c: 좌표, bearing: 그 자리의 진행 방향, index: 바로 앞에 지나온 점의 번호. */
export function positionAlong(line, travelled) {
  const { coordinates, distances } = line;
  const last = coordinates.length - 1;
  const d = Math.min(Math.max(travelled, 0), line.meters);
  let i = 0;
  while (i < last - 1 && distances[i + 1] <= d) i++;
  const a = coordinates[i];
  const b = coordinates[Math.min(i + 1, last)];
  const span = distances[Math.min(i + 1, last)] - distances[i];
  const t = span > 0 ? Math.min(1, (d - distances[i]) / span) : 0;
  return { c: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], bearing: bearingOf(a, b), index: i };
}

/* 지금 자리부터 목적지까지 지나갈 도로 구간 번호들. */
export const remainingSegUids = (line, travelled) =>
  new Set(line.segUids.slice(positionAlong(line, travelled).index).filter(uid => uid != null));

/* 이보다 작게 꺾이면 길이 굽은 것으로 보고 회전으로 안내하지 않는다. */
const TURN_MIN_DEG = 35;
/* 꺾이는 지점 앞뒤로 이만큼 떨어진 방향을 비교한다. 짧은 꺾임 여러 개를 한 번의 회전으로 본다. */
const LOOK_M = 12;

function pointAlong(coordinates, index, meters, step) {
  let remaining = meters;
  let i = index;
  while (coordinates[i + step] && remaining > 0) {
    remaining -= metersBetween(coordinates[i], coordinates[i + step]);
    i += step;
  }
  return coordinates[i];
}

/* 지금 자리(travelled m 지점)에서 가장 먼저 만나는 회전. 없으면 도착 안내를 돌려준다.
   distanceM 은 지금 자리에서 그 회전까지 남은 거리다. */
export function nextInstruction(line, travelled = 0) {
  const { coordinates, roadNames, distances } = line;
  for (let i = 1; i < coordinates.length - 1; i++) {
    if (distances[i] <= travelled) continue;
    const before = pointAlong(coordinates, i, LOOK_M, -1);
    const after = pointAlong(coordinates, i, LOOK_M, 1);
    const change = ((bearingOf(coordinates[i], after) - bearingOf(before, coordinates[i]) + 540) % 360) - 180;
    if (Math.abs(change) < TURN_MIN_DEG) continue;
    return {
      kind: change < 0 ? "left" : "right",
      distanceM: distances[i] - travelled,
      roadName: roadNames[Math.min(i + 1, roadNames.length - 1)] || roadNames[i],
    };
  }
  return { kind: "arrive", distanceM: Math.max(0, line.meters - travelled), roadName: roadNames.at(-1) || "" };
}

export function instructionText(instruction) {
  const meters = instruction.distanceM;
  const distance = meters >= 1000 ? `${(meters / 1000).toFixed(1)}km` : `${Math.max(10, Math.round(meters / 10) * 10)}m`;
  if (instruction.kind === "left") return `${distance} 앞 좌회전`;
  if (instruction.kind === "right") return `${distance} 앞 우회전`;
  return `${distance} 앞 도착`;
}

/* 소요 시간을 어림하는 데 쓰는 가정 속도(2026-11-23 사용자 결정).
   실제 주행 속도를 받을 수 없어 경로 전체를 이 속도로 간다고 본다. 측정값이 아니다.
   30 은 팀 GIS 가 예전에 예상 시간 환산에 쓰던 값이다(팀 화면에서는 근거가 없어 뺐다, 팀 DECISIONS §365).
   신호·정체·골목 감속은 반영하지 않는다. 값을 바꿀 때는 여기만 고친다. */
export const ASSUMED_SPEED_KMH = 30;

/* 출발하고 elapsedMs 가 지났을 때 가정 속도로 간 거리(m). GPS 가 없어 이 값으로 지금 자리를 추정한다. */
export const assumedMeters = elapsedMs => (Math.max(0, elapsedMs) / 3600000) * ASSUMED_SPEED_KMH * 1000;

/* 경로 길이(m)를 가정 속도로 갈 때 걸리는 분. 1분 미만도 1분으로 올린다. */
export const assumedMinutes = meters => Math.max(1, Math.ceil(meters / ((ASSUMED_SPEED_KMH * 1000) / 60)));

export const distanceText = meters =>
  meters >= 1000 ? `${(meters / 1000).toFixed(1)}km` : `${Math.round(meters)}m`;
