/* 사용자 설치 위치를 서버의 위경도·도로 ID에 연결한다. GIS 자료·판정 폭은 바꾸지 않는다. */
import { azimuthDeg, pointInClosedPolygon } from '../core/geometry.js';
import { getRoadDisplayPoints, getRoadDisplayWidth, hasDisplayWidth } from '../gis/road-width-review.js';
import { projectPointToLine } from './road-placement.js';

const point2 = value => Array.isArray(value) && value.length === 2 && Array.from(value).every(Number.isFinite);
const fail = message => { throw new TypeError(`가상 CCTV 연결 오류: ${message}`); };
const heading = value => Number.isFinite(value) && value >= 0 && value < 360;
const cameraId = /^virtual-cctv-[A-Za-z0-9_.-]{1,128}-[1-9][0-9]{0,5}$/;
const DEG = Math.PI / 180;

// EPSG:5186 Korea 2000 / Central Belt 2010, Transverse Mercator(method 9807), GRS80.
// Python build_scene.py와 같은 투영 상수다. 외부 서비스나 선형 위경도 근사를 쓰지 않는다.
const A = 6378137, F = 1 / 298.257222101, E2 = F * (2 - F), EP2 = E2 / (1 - E2);
const meridian = phi => A * ((1 - E2 / 4 - 3 * E2 ** 2 / 64 - 5 * E2 ** 3 / 256) * phi
  - (3 * E2 / 8 + 3 * E2 ** 2 / 32 + 45 * E2 ** 3 / 1024) * Math.sin(2 * phi)
  + (15 * E2 ** 2 / 256 + 45 * E2 ** 3 / 1024) * Math.sin(4 * phi)
  - 35 * E2 ** 3 / 3072 * Math.sin(6 * phi));

function inverse5186([east, north]) {
  const m = meridian(38 * DEG) + north - 600000;
  let phi = m / A;
  // Meridian distance를 역산한 뒤 동쪽 편차의 6차 항까지 적용한다.
  for (let i = 0; i < 8; i++) {
    const rho = A * (1 - E2) / (1 - E2 * Math.sin(phi) ** 2) ** 1.5;
    phi += (m - meridian(phi)) / rho;
  }
  const sin = Math.sin(phi), cos = Math.cos(phi), tan = Math.tan(phi);
  const n = A / Math.sqrt(1 - E2 * sin ** 2);
  const r = A * (1 - E2) / (1 - E2 * sin ** 2) ** 1.5;
  const t = tan ** 2, c = EP2 * cos ** 2, d = (east - 200000) / n;
  const latitude = (phi - n * tan / r * (d ** 2 / 2
    - (5 + 3 * t + 10 * c - 4 * c ** 2 - 9 * EP2) * d ** 4 / 24
    + (61 + 90 * t + 298 * c + 45 * t ** 2 - 252 * EP2 - 3 * c ** 2) * d ** 6 / 720)) / DEG;
  const longitude = 127 + (d - (1 + 2 * t + c) * d ** 3 / 6
    + (5 - 2 * c + 28 * t - 3 * c ** 2 + 8 * EP2 + 24 * t ** 2) * d ** 5 / 120) / cos / DEG;
  // EPSG 적용 영역에서만 사용한다. 1e-7°는 투영 급수의 경계 반올림 여유이며 배치 허용오차가 아니다.
  if (![longitude, latitude].every(Number.isFinite) || Math.abs(d) > 0.1
      || longitude < 126 - 1e-7 || longitude > 128 + 1e-7
      || latitude < 33.14 - 1e-7 || latitude > 38.33 + 1e-7) fail('EPSG:5186 적용 영역 밖의 위치입니다.');
  return [longitude, latitude];
}

/** 장면 원점은 정확히 한 번 더한다. 반환은 API/GIS와 같은 [경도, 위도] 순서다. */
export function localPositionToLonLat(position, frame) {
  if (!point2(position) || frame?.source_crs !== 'EPSG:4326' || frame.metric_crs !== 'EPSG:5186'
      || frame.units !== 'm' || frame.height_axis !== 'up'
      || !Array.isArray(frame.ground_axes) || frame.ground_axes.join(',') !== 'east,north'
      || !point2(frame.origin) || !point2(frame.origin_lonlat)) fail('장면 좌표계·원점·위치가 올바르지 않습니다.');
  const origin = inverse5186(frame.origin);
  if (origin.some((value, i) => Math.abs(value - frame.origin_lonlat[i]) > 1e-8)) {
    fail('장면 원점과 위경도 기준이 일치하지 않습니다.');
  }
  return inverse5186(position.map((value, i) => value + frame.origin[i]));
}

const contains = (position, polygons) => Array.isArray(polygons) && polygons.some(rings =>
  Array.isArray(rings) && rings.length > 0 && rings.every(ring => Array.isArray(ring)
    && ring.length >= 3 && ring.every(point2))
  && pointInClosedPolygon(position, rings[0])
  && !rings.slice(1).some(hole => pointInClosedPolygon(position, hole)));
const angleDelta = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
// 기존 road-directions의 continuation_turn_deg와 같은 45° 범위의 보수적인 방향 대응 가정이다.
// 통행 판정·현장 CCTV 가시성 기준이 아니며 동률을 도로 ID 순서로 결정하지 않는다.
export const VIRTUAL_CAMERA_ROAD_MAX_ANGLE_DEG = 45;

export function findVirtualCameraRoad(record, roads) {
  if (!point2(record?.position) || !heading(record.heading_deg) || !Array.isArray(roads)) {
    fail('연결 도로를 찾을 카메라 위치·방향·도로 목록이 올바르지 않습니다.');
  }
  const bySource = new Map(), ids = new Set();
  for (const road of roads) {
    const sourceId = road?.source_id === undefined ? road?.id : road.source_id;
    if (typeof road?.id !== 'string' || !road.id || ids.has(road.id)
        || typeof sourceId !== 'string' || !sourceId
        || (road.source_properties?.seg_uid && road.source_properties.seg_uid !== sourceId)) {
      fail('GIS 도로 ID가 없거나 원본 ID와 다르거나 중복입니다.');
    }
    ids.add(road.id);
    const width = getRoadDisplayWidth(road);
    if (!hasDisplayWidth(width) || !Number.isFinite(width.width_m) || width.width_m <= 0
        || !contains(record.position, width.polygons)) continue;
    const points = getRoadDisplayPoints(road);
    const nearest = projectPointToLine(record.position, points);
    let difference = Infinity;
    for (let i = 0; i < points.length - 1; i++) {
      if (points[i].every((value, axis) => value === points[i + 1][axis])) continue;
      const projected = projectPointToLine(record.position, points.slice(i, i + 2));
      if (projected.distance_m !== nearest.distance_m) continue;
      for (const target of points.slice(i, i + 2)) {
        const bearing = azimuthDeg(projected.point, target);
        if (bearing !== null) difference = Math.min(difference, angleDelta(record.heading_deg, bearing));
      }
    }
    // 잘린 조각의 기하를 각각 확인하되 서버 ID와 모호성 판정은 원본 도로 단위로 묶는다.
    if (difference <= VIRTUAL_CAMERA_ROAD_MAX_ANGLE_DEG
        && difference < (bySource.get(sourceId) ?? Infinity)) bySource.set(sourceId, difference);
  }
  const candidates = [...bySource].map(([id, difference]) => ({ id, difference }));
  candidates.sort((a, b) => a.difference - b.difference);
  if (!candidates.length) return { road_segment_id: null,
    reason: '설치 위치와 촬영 방향에 맞는 GIS 도로를 찾지 못했습니다. 도로를 향하도록 위치·방향을 조정하세요.' };
  if (candidates[1]?.difference === candidates[0].difference) return { road_segment_id: null,
    reason: '촬영 방향에 맞는 GIS 도로가 여러 개입니다. 교차점에서 벗어나 위치·방향을 조정하세요.' };
  return { road_segment_id: candidates[0].id, reason: null };
}

/** 서버 POST /scenarios/{id}/virtual-cameras 본문. ID는 저장 스냅샷의 것을 그대로 쓴다. */
export function virtualCameraRegistration(record, site) {
  if (!cameraId.test(record?.id) || !Number.isInteger(record?.number) || record.number < 1 || record.number > 999999
      || typeof record.session_id !== 'string' || record.id !== `virtual-cctv-${record.session_id}-${record.number}`
      || !Number.isInteger(record.display_number) || record.display_number < 1 || record.display_number > 999999) {
    fail('가상 CCTV ID·설치 번호·표시 번호가 올바르지 않습니다.');
  }
  const [longitude, latitude] = localPositionToLonLat(record.position, site?.frame);
  const { road_segment_id } = findVirtualCameraRoad(record, site?.roads);
  return { camera_id: record.id, display_number: record.display_number, longitude, latitude,
    heading_deg: record.heading_deg, road_segment_id };
}
