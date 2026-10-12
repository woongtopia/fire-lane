/* 지도 거리 측정 보정은 원본 도로와 분리한다. 정식 GIS 폭·현장 실측값이 아니다. */
import { ROAD_WIDTH_REVIEW } from "../data/gctv14-road-width-review.generated.js";

export const REVIEW_WIDTH_STATUS = "USER_MAP_WIDTH_ESTIMATE";
export const CONNECTION_REVIEW_STATUS = "GIS_WIDTH_CONNECTION_REVIEW";
export const getRoadDisplayWidth = (road) => road.width_review ?? road.width_display;
export const getRoadDisplayPoints = (road) => road.width_review?.display_points ?? road.points;
export const hasDisplayWidth = (width) => ["GIS_DERIVED_MIN_WIDTH", REVIEW_WIDTH_STATUS, CONNECTION_REVIEW_STATUS].includes(width?.status);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const fail = (reason) => { throw new Error(`도로 폭 보정 오류: ${reason}`); };

/** 중심선·GIS 폭·속성은 보존하고 표시 전용 면과 선만 추가한다. */
export function applyRoadWidthReview(roads, frame, review = ROAD_WIDTH_REVIEW) {
  if (!review.enabled || !same(frame, review.frame)) return roads;
  if (review.version !== 1 || review.status !== "PROVISIONAL_MAP_MEASUREMENT"
      || !/^[a-f0-9]{64}$/.test(review.source_manifest_sha256)) fail("검토 자료 버전·출처가 유효하지 않습니다.");
  const ids = new Set();
  for (const item of review.roads) {
    if (ids.has(item.id)) fail("대상 도로 ID가 중복입니다.");
    ids.add(item.id);
  }
  return roads.map((road) => {
    const item = review.roads.find((target) => target.id === road.id);
    if (!item) return road;
    if (road.source_id !== item.source_id || road.source_path !== item.source_path || road.seg_id !== item.seg_id
        || !same(road.points, item.expected_points) || !same(road.width_display, item.expected_width_display)) {
      fail(`${road.seg_id || road.id}의 원본 선형·폭·출처가 바뀌었습니다. 검토 자료를 다시 확인해 주세요.`);
    }
    if (!Number.isFinite(item.proposed_width_m) || item.proposed_width_m <= 0) fail("표시 폭이 유효하지 않습니다.");
    if (!["width", "connection"].includes(item.review_kind)) fail("보정 종류가 유효하지 않습니다.");
    const connection = item.review_kind === "connection";
    if (connection && (item.proposed_width_m !== road.width_display.width_m
        || item.geometry_adjustment?.kind !== "smooth_connection")) fail("접속부 보정은 원래 GIS 폭을 유지해야 합니다.");
    const evidence = connection ? {
      date: review.evidence.date, method: "USER_REQUESTED_CONNECTION",
      range_m: null, sample_count: null, sample_coordinates: null,
      note: item.geometry_adjustment.note,
    } : structuredClone(review.evidence);
    return { ...road, width_review: {
      status: connection ? CONNECTION_REVIEW_STATUS : REVIEW_WIDTH_STATUS, width_m: item.proposed_width_m,
      width_basis: connection ? "GIS_MIN_WIDTH_RETAINED" : "USER_MAP_RANGE_MIDPOINT",
      source: connection ? road.width_display.source : "user_naver_map_distance",
      source_field: connection ? road.width_display.source_field : "proposed_width_m", field_verified: false,
      review_id: review.review_id, source_manifest_sha256: review.source_manifest_sha256,
      evidence, expansion_side: connection ? null : item.expansion_side ?? review.expansion_side,
      ...(item.display_join ? { display_join: structuredClone(item.display_join) } : {}),
      ...(connection ? { geometry_adjustment: structuredClone(item.geometry_adjustment) } : {}),
      polygons: structuredClone(item.polygons), display_points: structuredClone(item.display_points ?? item.expected_points),
      reason: connection ? "GIS 폭을 유지하고 보정 도로 쪽으로 표시 연결선만 완만하게 이은 시험안. 실제 위치 실측 아님."
        : "사용자 지도 측정에 따른 시험 보정. 원본 GIS와 현장 실측값은 아님.",
    } };
  });
}
