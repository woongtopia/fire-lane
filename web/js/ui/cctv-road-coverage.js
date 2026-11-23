/* CCTV 설치 지점 가까이에 있는 경로 조각을 표시한다. 실측 촬영 범위를 뜻하지 않는다. */
const validCoordinate = point => Array.isArray(point) && point.length === 2 &&
  point.every(Number.isFinite) && Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90;
const samePoint = (a,b) => a[0] === b[0] && a[1] === b[1];
const interpolate = (a,b,t) => t === 0 ? [...a] : t === 1 ? [...b]
  : [a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];

/* 도로 한 구간에서 설치 지점을 기준으로 촬영 방위(북 0°, 시계 방향)의 앞쪽만 남긴다.
   같은 도로를 양쪽으로 찍는 CCTV에서 고른 방향만 표시하기 위한 것이며 화각·유효 촬영 거리를 뜻하지 않는다. */
export function clipRoadToCctvBearing(feature,coordinates,bearingDeg){
  const result = {type:"FeatureCollection",features:[]};
  const line = feature?.geometry?.coordinates;
  if(feature?.geometry?.type !== "LineString" || !Array.isArray(line) || line.length < 2 ||
    !line.every(validCoordinate) || !validCoordinate(coordinates) ||
    !Number.isFinite(bearingDeg) || bearingDeg < 0 || bearingDeg >= 360) return result;
  const lngScale = Math.cos(coordinates[1]*Math.PI/180), radians = bearingDeg*Math.PI/180;
  // 90° 단위 방위는 sin·cos의 반올림 오차로 설치 지점 옆 선분이 반대쪽에 남지 않게 정확한 축을 쓴다.
  const [east,north] = [[0,1],[1,0],[0,-1],[-1,0]][bearingDeg/90] ?? [Math.sin(radians),Math.cos(radians)];
  const ahead = point => east*(point[0]-coordinates[0])*lngScale+north*(point[1]-coordinates[1]);
  let piece = [];
  const flush = () => {
    if(piece.length > 1) result.features.push({type:"Feature",properties:{...feature.properties},
      geometry:{type:"LineString",coordinates:piece}});
    piece = [];
  };
  for(let i=1;i<line.length;i++){
    const a = line[i-1], b = line[i], first = ahead(a), last = ahead(b);
    if(first <= 0 && last <= 0){ flush(); continue; }
    const start = first <= 0 ? first/(first-last) : 0, end = last <= 0 ? first/(first-last) : 1;
    if(start > 0) flush();
    const from = interpolate(a,b,start), to = interpolate(a,b,end);
    if(!piece.length || !samePoint(piece.at(-1),from)) piece.push(from);
    if(!samePoint(piece.at(-1),to)) piece.push(to);
    if(end < 1) flush();
  }
  flush();
  return result;
}

export function clipRoadsToCctvRadius(features,coordinates,radiusM){
  const result = {type:"FeatureCollection",features:[]};
  if(!Array.isArray(features) || !validCoordinate(coordinates) ||
    !Number.isFinite(radiusM) || radiusM <= 0) return result;
  // 경로 목록과 같은 지역 평면 근사이며, 여기서는 선택한 CCTV의 설치 위도를 기준으로 쓴다.
  const latScale = 111320, lngScale = latScale*Math.cos(coordinates[1]*Math.PI/180);
  const radiusSquare = radiusM*radiusM;
  for(const feature of features){
    const line = feature?.geometry?.coordinates;
    if(feature?.geometry?.type !== "LineString" || !Array.isArray(line) ||
      line.length < 2 || !line.every(validCoordinate)) continue;
    let piece = [];
    const flush = () => {
      if(piece.length > 1) result.features.push({type:"Feature",properties:{...feature.properties},
        geometry:{type:"LineString",coordinates:piece}});
      piece = [];
    };
    for(let i=1;i<line.length;i++){
      const a = line[i-1], b = line[i];
      const x = (a[0]-coordinates[0])*lngScale, y = (a[1]-coordinates[1])*latScale;
      const dx = (b[0]-a[0])*lngScale, dy = (b[1]-a[1])*latScale;
      const length = Math.hypot(dx,dy);
      if(!length) continue;
      const ux = dx/length, uy = dy/length;
      const along = -(x*ux+y*uy), perpendicular = x*uy-y*ux;
      const halfChordSquare = radiusSquare-perpendicular*perpendicular;
      // 원에 닿기만 하는 접점과 원 바깥의 선은 길이가 있는 근접 구간이 아니다.
      if(halfChordSquare <= 0){ flush(); continue; }
      const halfChord = Math.sqrt(halfChordSquare);
      const start = Math.max(0,(along-halfChord)/length);
      const end = Math.min(1,(along+halfChord)/length);
      // 경계 끝점의 반올림 오차가 길이 있는 조각으로 남지 않게 연산 정밀도만 보정한다.
      const roundoff = Number.EPSILON*8*Math.max(1,length,Math.abs(along));
      if((end-start)*length <= roundoff){ flush(); continue; }
      // 원 밖으로 나갔다가 다시 들어온 조각끼리 직선으로 이어 붙이지 않는다.
      if(start > 0) flush();
      const first = interpolate(a,b,start), last = interpolate(a,b,end);
      if(!piece.length || !samePoint(piece.at(-1),first)) piece.push(first);
      if(!samePoint(piece.at(-1),last)) piece.push(last);
      if(end < 1) flush();
    }
    flush();
  }
  return result;
}
