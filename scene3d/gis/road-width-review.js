/* 표시·배치·촬영은 GIS 원본 중심선과 최소폭 면을 함께 사용한다.
   수동 표시 보정이나 3D 전용 접속 면을 우선하지 않는다. */
export const getRoadDisplayWidth = (road) => road.width_display;
export const getRoadDisplayPoints = (road) => road.points;
export const hasDisplayWidth = (width) => width?.status === "GIS_DERIVED_MIN_WIDTH";
