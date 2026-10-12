/* 등록 좌표를 옮기지 않고 임시 관찰 방향만 구성한다. 실제 촬영 방위·가림을 확정하지 않는다. */
import { pointInClosedPolygon } from "../core/geometry.js";
import { getRoadDisplayWidth, hasDisplayWidth, REVIEW_WIDTH_STATUS, CONNECTION_REVIEW_STATUS } from "../gis/road-width-review.js";
import { deriveRoadDirections } from "./road-directions.js";

const CARDINALS = Object.freeze([
  { key: "north", label: "북쪽", heading: 0 },
  { key: "east", label: "동쪽", heading: 90 },
  { key: "south", label: "남쪽", heading: 180 },
  { key: "west", label: "서쪽", heading: 270 },
]);
const CLASSIFICATION_NOTE = "GIS 최소 폭으로 만든 도로 표시 면적 기준입니다. 실제 도로·연석 경계 판정이 아니며, 유효한 폭 도형이 없는 도로는 표시 면적에 포함하지 않습니다.";
const REVIEW_CLASSIFICATION_NOTE = "GIS 최소 폭과 사용자 지도 추정 폭으로 만든 표시 면적 기준입니다. 사용자 보정 도로는 보정 표시 면을 사용하며, 현장 실측·실제 연석 경계·통행 가능 폭 판정이 아닙니다. 유효한 폭 도형이 없는 도로는 포함하지 않습니다.";
const CONNECTION_CLASSIFICATION_NOTE = "GIS 폭을 유지한 접속부는 연결 형상만 시험 보정한 표시 면을 사용합니다. 해당 폭은 사용자 지도 측정 폭이나 현장 실측값으로 바꾸지 않습니다.";
const fail = (message) => { throw new TypeError(`GCTV 등록 위치 방향 오류: ${message}`); };
const finitePoint = (point) => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite);
const validId = (id) => typeof id === "string" && Boolean(id.trim());

// 검토용 도형의 구조·유한 좌표만 검사한다. 공유 GIS 변환·배치 확정 규칙을 대신하지 않는다.
function inspectPolygons(polygons, label) {
  if (!Array.isArray(polygons) || !polygons.length) fail(`${label} 다각형이 없습니다.`);
  for (const polygon of polygons) {
    if (!Array.isArray(polygon) || !polygon.length) fail(`${label} 외곽이 없습니다.`);
    for (const ring of polygon) {
      if (!Array.isArray(ring) || ring.length < 3 || !ring.every(finitePoint)) {
        fail(`${label} 외곽 좌표가 잘못됐습니다.`);
      }
      const [east, north] = ring[0];
      const area2 = ring.reduce((sum, point, index) => {
        const next = ring[(index + 1) % ring.length];
        return sum + (point[0] - east) * (next[1] - north) - (next[0] - east) * (point[1] - north);
      }, 0);
      if (!Number.isFinite(area2) || area2 === 0) fail(`${label} 외곽 면적이 유효하지 않습니다.`);
    }
  }
  return polygons;
}

// 바깥 경계는 포함하고 hole 내부와 경계는 제외한다. 별도 거리 허용오차를 만들지 않는다.
function coveredBy(point, polygons) {
  return polygons.some((polygon) => pointInClosedPolygon(point, polygon[0])
    && !polygon.slice(1).some((hole) => pointInClosedPolygon(point, hole)));
}

/** 기존 반환 형식을 유지하지만 모든 trial_position과 direction.position은 등록 좌표 복사본이다. */
export function deriveRegisteredDirections(cameras, site) {
  if (!Array.isArray(cameras)) fail("GCTV 지점 목록이 없습니다.");
  if (!Array.isArray(site?.roads)) fail("GIS 도로 목록이 없습니다.");
  const ids = new Set();
  for (const camera of cameras) {
    if (!validId(camera?.id) || ids.has(camera.id) || !finitePoint(camera.position)) {
      fail("GCTV ID 또는 등록 좌표가 없거나 잘못됐습니다.");
    }
    ids.add(camera.id);
  }
  const roadIds = new Set(), surfaces = [];
  for (const road of site.roads) {
    if (!validId(road?.id) || roadIds.has(road.id)) fail("도로 ID가 없거나 중복입니다.");
    roadIds.add(road.id);
    const width = getRoadDisplayWidth(road);
    if (!hasDisplayWidth(width)) continue;
    if (!Number.isFinite(width.width_m) || width.width_m <= 0) fail("도로 표시 폭이 유효하지 않습니다.");
    surfaces.push({ id: road.id, width, polygons: inspectPolygons(width.polygons, "도로 표시 영역") });
  }
  const buildings = site.buildings ?? [];
  if (!Array.isArray(buildings)) fail("GIS 건물 목록이 잘못됐습니다.");
  const buildingIds = new Set();
  for (const building of buildings) {
    if (!validId(building?.id) || buildingIds.has(building.id)) fail("건물 ID가 없거나 중복입니다.");
    buildingIds.add(building.id);
    inspectPolygons(building.polygons, "건물");
  }
  const memberships = new Map(cameras.map((camera) => [camera.id,
    surfaces.filter((surface) => coveredBy(camera.position, surface.polygons))
      .map((surface) => surface.id).sort((a, b) => a.localeCompare(b))]));
  const onRoad = cameras.filter((camera) => memberships.get(camera.id).length > 0);
  // 방향 선택용으로 도로 기하만 전달한다. 기존 가림 회피·이동 위치와 clearance는 사용하지 않는다.
  const roadDirections = onRoad.length ? deriveRoadDirections(onRoad, { ...site, buildings: [] }) : new Map();
  const result = new Map();
  const classificationNote = [surfaces.some((surface) => surface.width.status === REVIEW_WIDTH_STATUS)
    ? REVIEW_CLASSIFICATION_NOTE : CLASSIFICATION_NOTE,
  ...(surfaces.some((surface) => surface.width.status === CONNECTION_REVIEW_STATUS)
    ? [CONNECTION_CLASSIFICATION_NOTE] : [])].join(" ");
  for (const camera of cameras) {
    const matchedRoadIds = memberships.get(camera.id);
    const matchedRoadSurfaces = matchedRoadIds.map((id) => {
      const { width } = surfaces.find((surface) => surface.id === id);
      return { road_id: id, width_status: width.status, width_m: width.width_m,
        ...([REVIEW_WIDTH_STATUS, CONNECTION_REVIEW_STATUS].includes(width.status) ? {
          field_verified: false, review_id: width.review_id ?? null,
          source_manifest_sha256: width.source_manifest_sha256 ?? null,
        } : {}),
        ...(width.status === CONNECTION_REVIEW_STATUS ? {
          width_basis: width.width_basis ?? null, geometry_method: width.evidence?.method ?? null,
        } : {}),
      };
    });
    const insideRoad = matchedRoadIds.length > 0;
    const positionReason = insideRoad
      ? "GIS 등록 좌표를 그대로 사용합니다. 도로 표시 영역 안의 지점이며, 인근 도로 진행 방향을 임시 촬영 방향으로 참고합니다."
      : "GIS 등록 좌표를 그대로 사용합니다. GIS 도로 표시 영역 밖이므로 북·동·남·서 임시 4방향을 표시합니다.";
    const headingBasis = insideRoad
      ? "인근 GIS 도로의 진행 방향을 참고한 임시 방위각입니다. 등록 좌표에서의 실제 촬영 방향·가림은 확인하지 않았습니다."
      : "GIS 도로 표시 영역 밖의 지점에 적용한 북·동·남·서 임시 4방향입니다. 실제 촬영 방향은 확인하지 않았습니다.";
    const candidates = insideRoad ? roadDirections.get(camera.id)?.directions : CARDINALS.map((cardinal) => ({
      id: `${camera.id}:cardinal:${cardinal.key}`, label: `${cardinal.label} · 임시 4방향`,
      heading_deg: cardinal.heading, source_road_ids: [],
    }));
    if (!candidates?.length) fail(`${camera.id}의 임시 방향을 구성할 수 없습니다.`);
    const directions = candidates.map((direction) => ({
      id: direction.id, label: direction.label, heading_deg: direction.heading_deg,
      position: camera.position.slice(), source_road_ids: direction.source_road_ids.slice(),
      position_reason: positionReason,
      // 이전 가상 진입점의 front_clearance·entry_shift·position_override는 새 위치의 증거가 아니다.
      evidence: { heading_basis: headingBasis, visibility_status: "NOT_VERIFIED_AT_GIS_POSITION" },
    }));
    result.set(camera.id, {
      site_id: camera.id, trial_position: camera.position.slice(), position_reason: positionReason, directions,
      evidence: {
        mode: insideRoad ? "GIS_POSITION_ROAD_DIRECTIONS" : "GIS_POSITION_CARDINAL_FALLBACK",
        road_membership: insideRoad ? "INSIDE_GIS_ROAD_SURFACE" : "OUTSIDE_GIS_ROAD_SURFACE",
        matched_road_ids: matchedRoadIds,
        matched_road_surfaces: matchedRoadSurfaces,
        source_building_ids: buildings.filter((building) => coveredBy(camera.position, building.polygons))
          .map((building) => building.id).sort((a, b) => a.localeCompare(b)),
        source_to_trial_m: 0, position_status: "GIS_POSITION_UNVERIFIED",
        heading_status: "TEMPORARY_NOT_FIELD_CONFIRMED", road_classification_note: classificationNote,
      },
    });
  }
  return result;
}
