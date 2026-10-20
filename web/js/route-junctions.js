// 측정 구간의 ID·판정은 유지하고 경로 그래프만 공유 정점에서 나눈다.
// 이미 발행된 두 feature의 XY가 정확히 같아야 한다. 근접 투영이나
// 정점이 없는 선분 교차로 새 접속을 추정하지 않는다.
export function sharedVertexCuts(features){
  const coordinates = features.map(feature => {
    const geometry = feature?.geometry, co = geometry?.coordinates;
    return geometry?.type === "LineString" && Array.isArray(co) && co.length >= 2 &&
      co.every(c => Array.isArray(c) && c.length >= 2 && c.slice(0, 2).every(Number.isFinite)) ? co : null;
  });
  const key = c => `${c[0]},${c[1]}`;
  const owner = new Map(), shared = new Set();
  coordinates.forEach((co, fi) => {
    for(const c of co || []){
      const k = key(c);
      if(!owner.has(k)) owner.set(k, fi);
      else if(owner.get(k) !== fi) shared.add(k);
    }
  });
  return coordinates.map(co => co ? co.flatMap((c, i) =>
    i === 0 || i === co.length-1 || shared.has(key(c)) ? [i] : []) : []);
}
