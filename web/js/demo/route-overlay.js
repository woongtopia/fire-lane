/* 지형 위 native line은 3D 건물의 깊이에 가려진다. 경로 안내선만 화면에
   겹쳐 그리고 map.project()로 지형을 포함한 도로 중심 위치를 따라간다. */
const NS = "http://www.w3.org/2000/svg";

export function createRouteOverlay(map){
  const host = map.getCanvasContainer?.();
  if(!host || !map.project) return null;
  const svg = document.createElementNS(NS,"svg");
  svg.classList.add("route-overlay");
  svg.setAttribute("aria-hidden","true");
  svg.style.display = "none";
  host.appendChild(svg);
  let routes = {}, strokes = [];

  const render = () => {
    if(!strokes.length) return;
    // 같은 중심선을 외곽선과 안내선이 공유하며 좌우 이동은 적용하지 않는다.
    const paths = {};
    for(const [kind,features] of Object.entries(routes)){
      paths[kind] = features.map(f => {
        const points = f.geometry.coordinates.map(c => map.project(c));
        if(points.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return "";
        return points.map((p,i) => `${i ? "L" : "M"}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(" ");
      }).join(" ");
    }
    for(const {path,kind} of strokes)
      if(path.getAttribute("d") !== paths[kind]) path.setAttribute("d",paths[kind]);
  };
  const clear = () => {
    routes = {}; strokes = [];
    svg.replaceChildren();
    svg.style.display = "none";
  };
  const setRoutes = (value,colors) => {
    clear();
    for(const kind of ["baseline","vehicle"])
      if(value[kind]?.length) routes[kind] = value[kind];
    // 모든 외곽선을 먼저 그리고, 공통 도로는 파랑 위 흰 점선으로 구분한다.
    for(const [kind,role,width,color,dash] of [
      ["baseline","halo",9,"#07111f"], ["vehicle","halo",11,"#07111f"],
      ["vehicle","line",7,colors.vehicle], ["baseline","line",4,colors.baseline,"12 8"],
    ]){
      if(!routes[kind]) continue;
      const path = document.createElementNS(NS,"path");
      for(const [key,val] of Object.entries({fill:"none",stroke:color,"stroke-width":width,
        "stroke-linecap":"round","stroke-linejoin":"round","data-route":kind,"data-role":role}))
        path.setAttribute(key,String(val));
      if(dash) path.setAttribute("stroke-dasharray",dash);
      svg.appendChild(path); strokes.push({path,kind});
    }
    svg.style.display = strokes.length ? "block" : "none";
    render();
  };
  const destroy = () => {
    clear(); svg.remove();
    map.off?.("render",render); map.off?.("remove",destroy);
  };
  map.on("render",render);
  map.on("remove",destroy);
  return {setRoutes,clear,destroy};
}
