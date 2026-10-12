/* 로드뷰에서 보이는 지붕만 경사 형태로 지정한다.
   목록에 없거나 지붕선이 가려진 건물은 사용자 요청에 따라 평옥상으로 표시한다.
   지붕 높이·경사는 표시용 추정이며 대장 높이와 GIS 원본을 바꾸지 않는다. */
const unit = (e, n) => { const length = Math.hypot(e, n); return [e / length, n / length]; };
const OBSERVED_ROOFS = {
  // 사진 3·4: 장동로43번길 동쪽의 낮은 파란 경사지붕. 처마 곡선은 단순 네 면으로 표현한다.
  "building:9493": { kind: "hip", material: "roofBlue", axis: unit(9.932, -0.451), rise_m: 1.25,
    images: [3, 4], note: "장동로43번길 파란 지붕 후보 · 항공 배치와 미니맵 대조" },
  // 사진 18: 교회 남쪽 1593 바로 동쪽의 전통 기와지붕. 굽은 처마·용마루 장식은 생략한다.
  "building:5290": { kind: "hip", material: "roofTile", axis: unit(12.031, 3.208), rise_m: 1.45,
    images: [18], note: "교회 남쪽 기와지붕 후보 · 전통 곡면을 단순 경사면으로 표현" },
  "building:1587": { kind: "hip", material: "roofTile", axis: unit(4.29, 9.76), rise_m: 0.9,
    images: [20], note: "백서로221 기와지붕 후보 · 보이는 일부 지붕을 낮은 네 면 경사로 단순화" },
  "building:5297": { kind: "gable", material: "roofTile", axis: unit(0.16, 0.987), rise_m: 1.3,
    images: [19, 20], note: "백서로224번길 입구 남동쪽 기와지붕 후보 · 사진 당시 공사 중" },
};

export function getRoofReference(building, rings) {
  if (!Number.isFinite(building.height_m) || building.height_m <= 0) return null;
  const observed = OBSERVED_ROOFS[building.id];
  return {
    kind: observed?.kind ?? "flat",
    height_m: building.height_m,
    rings: structuredClone(rings),
    material: observed?.material ?? "roofConcrete",
    ...(observed ? { axis: [...observed.axis], rise_m: observed.rise_m, note: observed.note } : {}),
    imageNumbers: [...(observed?.images ?? [])],
    status: observed ? "PHOTO_ROOF_ESTIMATE" : "FLAT_ROOFTOP_FALLBACK",
    dimensions: "illustrative_not_surveyed",
  };
}
