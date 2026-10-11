/* 사진을 참고한 보완을 원본 GIS 입력과 분리한다. 바뀐 원본에 옛 분할을 재적용하지 않는다. */
import { PHOTO_REFERENCE } from "./photo-reference-data.js";

export function getPhotoReference(data) {
  const expected = PHOTO_REFERENCE.church;
  const church = data?.buildings?.find((building) => building.source_id === expected.source_id);
  if (data?.kind !== "REAL_GIS_REVIEW" || data.frame?.metric_crs !== "EPSG:5186"
      || data.frame.source_crs !== "EPSG:4326" || data.frame.units !== "m"
      || data.frame.ground_axes?.join(",") !== "east,north" || data.frame.height_axis !== "up"
      || JSON.stringify(data.frame.origin) !== JSON.stringify(PHOTO_REFERENCE.origin)
      || !church || church.height_m !== expected.height_m || church.height_status !== expected.height_status
      || JSON.stringify(church.polygons) !== JSON.stringify(expected.polygons)) return null;
  const ids = new Set(data.buildings.map((building) => building.source_id));
  const buildings = structuredClone(PHOTO_REFERENCE.buildings.filter((building) =>
    building.photoReference.kind === "photo_partition" || !ids.has(building.source_id)));
  const added = buildings.filter((building) => building.photoReference.kind === "gis_context").length;
  return {
    buildings,
    replacementSourceIds: [expected.source_id],
    summary: `교회 A동 후보 14.93m(대장 참고), B동 후보 6.6m(2층 추정) · 주변 ${added}동 보완. 교회·주요 상가의 창틀·입구·외벽과 울타리는 제공된 로드뷰를 참고한 표시용 추정입니다. 지붕이 보이는 4동은 단순 경사지붕, 나머지는 평옥상으로 표시합니다. 동 분할·명칭 대응·지붕색·지붕 경사와 외관 치수는 현장 미확인입니다.`,
  };
}
