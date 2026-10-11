/* 사용자 지정 층수를 표시 자료에만 적용한다. 원본 GIS·대장 높이와 외곽은 보존한다. */
const ORIGIN = [193319.86059711163, 283487.9611762134];
const ADJUSTMENTS = [
  {
    sourceId: 5113, name: "광주중앙도서관", floors: 7,
    ring: [[-101.236, 76.457], [-132.515, 45.638], [-152.455, 65.734], [-121.632, 96.997], [-101.236, 76.457]],
  },
  {
    sourceId: 23871, name: "서석초등학교", floors: 3,
    ring: [[-175.897, 35.242], [-168.248, 28.802], [-164.873, 32.793], [-108.23, -14.844],
      [-115.161, -23.049], [-171.167, 24.144], [-188.588, 3.3], [-196.874, 10.296], [-175.897, 35.242]],
  },
];

export function applyBuildingAdjustments(buildings, frame, heightPerFloor) {
  if (frame?.metric_crs !== "EPSG:5186" || frame.units !== "m"
      || JSON.stringify(frame.origin) !== JSON.stringify(ORIGIN)) return buildings;
  return buildings.map((building) => {
    const adjustment = ADJUSTMENTS.find((item) => item.sourceId === building.source_id);
    if (!adjustment) return building;
    if (building.source_path !== "web/data/buildings.geojson" || building.name !== adjustment.name
        || JSON.stringify(building.polygons) !== JSON.stringify([[adjustment.ring]])) {
      throw new Error(`사용자 지정 층수 적용 오류: ${adjustment.name}의 원본 외곽·식별자가 변경됐습니다.`);
    }
    if (!Number.isFinite(heightPerFloor) || heightPerFloor <= 0) {
      throw new Error("사용자 지정 층수 적용 오류: 층당 높이가 유효하지 않습니다.");
    }
    return {
      ...building,
      height_m: Math.round(adjustment.floors * heightPerFloor * 1000) / 1000,
      height_status: "USER_FLOORS_ESTIMATE",
      height_source: {
        kind: "user_floors", source_field: "사용자 지정 층수", source_value: adjustment.floors,
        floors: adjustment.floors, height_per_floor_m: heightPerFloor,
        source_note: "2026-09-30 사용자 지정 층수로 추정한 표시 높이. 대장 높이·현장 실측값이 아님.",
      },
      height_adjustment: {
        date: "2026-09-30", reason: "사용자 지정: 광주중앙도서관 7층, 서석초 긴 본관 3층",
        original: structuredClone(building.height_adjustment?.original ?? {
          height_m: building.height_m, height_status: building.height_status, height_source: building.height_source,
        }),
      },
    };
  });
}
