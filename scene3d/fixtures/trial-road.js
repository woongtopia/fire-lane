/* 상태·UI 검사 전용 합성 도로다. 실제 GIS 도로 폭이나 배치 가능 구역을 뜻하지 않는다.
   시험 bounds보다 1m 넓게 만들어 도로 검사가 기존 충돌·회전·범위 검사의 조건을 가리지 않게 한다. */
export function syntheticTrialRoad(bounds) {
  const [minE, minN, maxE, maxN] = bounds;
  const left = minE - 1, right = maxE + 1, bottom = minN - 1, top = maxN + 1;
  return [{
    id: 'synthetic-trial-road', points: [[left, (minN + maxN) / 2], [right, (minN + maxN) / 2]],
    width_display: {status: 'GIS_DERIVED_MIN_WIDTH', width_m: top - bottom,
      polygons: [[[[left, bottom], [right, bottom], [right, top], [left, top], [left, bottom]]]]},
  }];
}
