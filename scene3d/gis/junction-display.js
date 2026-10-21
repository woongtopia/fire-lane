/* 교차로 자료의 표시 전용 면. 폭·통행·배치·촬영 마스크 정답으로 사용하지 않는다. */
import { JUNCTION_DISPLAY } from "../data/junction-display/geometry.generated.js";

export const JUNCTION_DISPLAY_ROLE = "gis_junction_display_only";
// 기존 3D 입력의 1mm 좌표 반올림을 비교하는 허용치이며 위치 보정 범위가 아니다.
const COORDINATE_TOLERANCE_M = 0.002;
const point = (value) => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite);
const fail = (message) => { throw new Error(`교차로 표시 자료 오류: ${message}`); };

function localPolygons(geometry, origin) {
  const polygons = geometry?.type === "Polygon" ? [geometry.coordinates]
    : geometry?.type === "MultiPolygon" ? geometry.coordinates : null;
  if (!Array.isArray(polygons) || !polygons.length) fail("면 형상이 없습니다.");
  return polygons.map((polygon) => {
    if (!Array.isArray(polygon) || !polygon.length) fail("외곽이 없습니다.");
    return polygon.map((ring) => {
      if (!Array.isArray(ring) || ring.length < 4 || !ring.every(point)
          || ring[0][0] !== ring.at(-1)[0] || ring[0][1] !== ring.at(-1)[1]) fail("면 좌표·닫힘이 유효하지 않습니다.");
      const local = ring.map(([east, north]) => [east - origin[0], north - origin[1]]);
      const [baseE, baseN] = local[0];
      const area = local.slice(1).reduce((sum, p, i) => sum
        + (local[i][0] - baseE) * (p[1] - baseN) - (p[0] - baseE) * (local[i][1] - baseN), 0);
      if (!Number.isFinite(area) || area === 0) fail("면적이 유효하지 않습니다.");
      return local;
    });
  });
}

/** stable UID와 현재 선형·결측을 모두 확인하고 별도 표시 사본만 돌려준다. */
export function buildJunctionDisplay(data, review = JUNCTION_DISPLAY) {
  if (review?.kind !== "JUNCTION_DISPLAY_ONLY" || review.version !== 1
      || !Array.isArray(review.patches) || !Array.isArray(review.sources) || !review.sources.length
      || review.sources.some((source) => typeof source.path !== "string" || !source.path
        || !/^[a-f0-9]{64}$/.test(source.sha256))) fail("종류·버전·출처가 유효하지 않습니다.");
  if (data.frame?.metric_crs !== "EPSG:5186" || !point(data.frame.origin)) fail("좌표계·원점이 유효하지 않습니다.");
  const patches = [], skipped = [], ids = new Set(), uids = new Set();
  for (const patch of review.patches) {
    if (typeof patch.id !== "string" || !patch.id || typeof patch.seg_uid !== "string" || !patch.seg_uid
        || ids.has(patch.id) || uids.has(patch.seg_uid) || patch.display_only !== true || patch.width_status !== "UNKNOWN"
        || !Array.isArray(patch.expected_centerline_5186) || patch.expected_centerline_5186.length < 2
        || !patch.expected_centerline_5186.every(point)) fail("표시 대상·중심선·폭 미확정 상태가 유효하지 않습니다.");
    ids.add(patch.id); uids.add(patch.seg_uid);
    const roads = data.roads.filter((road) => road.source_id === patch.seg_uid);
    const skip = (reason) => skipped.push({ id: patch.id, seg_uid: patch.seg_uid, reason });
    if (roads.length !== 1) { skip(roads.length ? "AMBIGUOUS_SOURCE" : "SOURCE_NOT_PRESENT"); continue; }
    const road = roads[0], width = road.width_display;
    if (width?.status !== "MISSING_WIDTH" || width.width_m !== null || road.width_review
        || road.source_properties?.width_min_m !== null
        || road.source_properties.verdict !== "unknown" || road.source_properties.unknown_reason !== "width"
        || !Array.isArray(width.polygons) || width.polygons.length) { skip("WIDTH_NOT_MISSING"); continue; }
    const expected = patch.expected_centerline_5186;
    if (road.points.length !== expected.length || road.points.some((p, i) => !point(p)
        || Math.hypot(p[0] + data.frame.origin[0] - expected[i][0], p[1] + data.frame.origin[1] - expected[i][1])
          > COORDINATE_TOLERANCE_M)) { skip("CENTERLINE_CHANGED"); continue; }
    patches.push({ id: patch.id, source_id: patch.seg_uid, label: patch.label,
      polygons: localPolygons(patch.metric_geometry, data.frame.origin),
      width_status: "UNKNOWN", display_only: true, sources: structuredClone(review.sources) });
  }
  return { patches, skipped };
}
