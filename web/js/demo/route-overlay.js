/* 지형 위 native line은 3D 건물의 깊이에 가려진다. 경로 안내선과 선택 도로 강조를 화면에
   겹쳐 그리고 map.project()로 지형을 포함한 도로 중심 위치를 따라간다. */
import { PHOTO_ROAD_LAYERS, NEARBY_CCTV_ROAD_LAYERS } from "../layers/photo-road.js";
const NS = "http://www.w3.org/2000/svg";
const FOREGROUND_LAYERS = ["m-cctv-sign","od-dot","od-pin"];
const ROAD_HIGHLIGHT_LAYERS = [...PHOTO_ROAD_LAYERS,...NEARBY_CCTV_ROAD_LAYERS];
let overlayNumber = 0;

// 현재 마커의 선언을 그대로 읽는다. 숫자 크기·줌 경계·핀 모양을 복제하지 않는다.
function markerValue(value,properties,zoom){
  if(!Array.isArray(value)) return value;
  if(value[0] === "literal") return value[1];
  if(value[0] === "get") return properties[value[1]];
  if(value[0] === "zoom") return zoom;
  if(value[0] === "match"){
    const input = markerValue(value[1],properties,zoom);
    for(let i=2;i<value.length-1;i+=2)
      if(Array.isArray(value[i]) ? value[i].includes(input) : value[i] === input)
        return markerValue(value[i+1],properties,zoom);
    return markerValue(value.at(-1),properties,zoom);
  }
  if(value[0] === "interpolate" && value[1]?.[0] === "linear"){
    const input = markerValue(value[2],properties,zoom);
    if(input <= value[3]) return value[4];
    for(let i=5;i<value.length;i+=2)
      if(input <= value[i]) return value[i-1]+(value[i+1]-value[i-1])*(input-value[i-2])/(value[i]-value[i-2]);
    return value.at(-1);
  }
  return value;
}

// WebGL 마커를 다시 그리지 않고, 아이콘의 실제 알파 영역에서만 SVG 선을 가린다.
// 지도 자체의 표지판/핀과 클릭 판정은 그대로 남는다.
function createMarkerMask(map,defs,id){
  const mask = document.createElementNS(NS,"mask");
  mask.id = id;
  for(const [key,value] of Object.entries({maskUnits:"userSpaceOnUse",x:0,y:0,width:"100%",height:"100%"}))
    mask.setAttribute(key,String(value));
  const white = document.createElementNS(NS,"rect"), markers = document.createElementNS(NS,"g");
  white.setAttribute("width","100%"); white.setAttribute("height","100%"); white.setAttribute("fill","white");
  markers.setAttribute("fill","black"); markers.setAttribute("data-route-marker-mask","");
  mask.append(white,markers); defs.appendChild(mask);
  const icons = new Map();
  let previous = "";
  function icon(name){
    const image = map.getImage?.(name), pixels = image?.data;
    if(!pixels?.data || !(pixels.width > 0 && pixels.height > 0 && image.pixelRatio > 0)) return null;
    let cached = icons.get(name);
    if(cached?.pixels === pixels.data) return cached;
    const path = cached?.path || document.createElementNS(NS,"g");
    if(!cached){ path.id = `${id}-icon-${icons.size}`; defs.appendChild(path); }
    // 화면 여백 전체를 뚫지 않는다. 투명 픽셀은 경로가 그대로 이어진다.
    const rows = new Map();
    for(let y=0;y<pixels.height;y++){
      let start = 0, alpha = 0;
      for(let x=0;x<=pixels.width;x++){
        const next = x<pixels.width ? pixels.data[(y*pixels.width+x)*4+3] : 0;
        if(next === alpha) continue;
        if(alpha){
          if(!rows.has(alpha)) rows.set(alpha,[]);
          rows.get(alpha).push(`M${start} ${y}h${x-start}v1h${start-x}Z`);
        }
        start = x; alpha = next;
      }
    }
    // 부드러운 글로우의 낮은 alpha까지 경로를 완전히 잘라내지 않는다.
    path.replaceChildren(...[...rows].map(([alpha,segments])=>{
      const shape=document.createElementNS(NS,"path");
      shape.setAttribute("d",segments.join(""));
      shape.setAttribute("fill","black");
      shape.setAttribute("fill-opacity",String(alpha/255));
      return shape;
    }));
    cached = {path,pixels:pixels.data,width:pixels.width,height:pixels.height,pixelRatio:image.pixelRatio};
    icons.set(name,cached); return cached;
  }
  return () => {
    const layers = FOREGROUND_LAYERS.filter(layer => map.getLayer?.(layer)
      && map.getLayoutProperty?.(layer,"visibility") !== "none");
    const features = layers.length && map.queryRenderedFeatures ? map.queryRenderedFeatures({layers}) : [];
    const zoom = map.getZoom?.() ?? 0, items = [], seen = new Set();
    for(const feature of features){
      const layer = feature.layer?.id, coordinate = feature.geometry?.coordinates;
      if(!layers.includes(layer) || feature.geometry?.type !== "Point") continue;
      const point = map.project(coordinate), properties = feature.properties || {};
      if(!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
      const key = JSON.stringify([layer,coordinate,properties.role]);
      if(seen.has(key)) continue;
      seen.add(key);
      const layout = name => markerValue(map.getLayoutProperty?.(layer,name),properties,zoom);
      const paint = name => markerValue(map.getPaintProperty?.(layer,name),properties,zoom);
      if(layer === "od-dot"){
        const radius = (paint("circle-radius") ?? 0)+(paint("circle-stroke-width") ?? 0);
        if(radius > 0) items.push(["circle",{cx:point.x,cy:point.y,r:radius,"data-marker-layer":layer}]);
        continue;
      }
      const shape = icon(layout("icon-image")), size = layout("icon-size") ?? 1;
      if(!shape || !(Number.isFinite(size) && size > 0)) continue;
      // CCTV와 출발/도착 핀은 viewport를 향하는 bottom-anchor 표지판이다.
      const offset = layout("icon-offset") || [0,0], translate = paint("icon-translate") || [0,0];
      const scale = size/shape.pixelRatio;
      const x = point.x+offset[0]*size+translate[0]-shape.width*scale/2;
      const y = point.y+offset[1]*size+translate[1]-shape.height*scale;
      items.push(["use",{href:`#${shape.path.id}`,transform:`translate(${x} ${y}) scale(${scale})`,"data-marker-layer":layer}]);
    }
    const signature = JSON.stringify(items);
    if(signature === previous) return;
    previous = signature;
    markers.replaceChildren(...items.map(([tag,attributes]) => {
      const node = document.createElementNS(NS,tag);
      for(const [key,value] of Object.entries(attributes)) node.setAttribute(key,String(value));
      return node;
    }));
  };
}

// 선택 상태와 원본 형상을 따로 저장하지 않고, 지도에 현재 표시된 강조선만 안내선 위에 옮긴다.
function createRoadHighlights(map,lines){
  const group = document.createElementNS(NS,"g");
  group.setAttribute("data-route-road-highlights","");
  lines.appendChild(group);
  let previous = "";
  return () => {
    const layers = ROAD_HIGHLIGHT_LAYERS.filter(id => map.getLayer?.(id)
      && map.getLayoutProperty?.(id,"visibility") !== "none");
    const features = layers.length && map.queryRenderedFeatures ? map.queryRenderedFeatures({layers}) : [];
    const zoom = map.getZoom?.() ?? 0, items = [];
    for(const id of layers){
      const styles = new Map();
      for(const feature of features){
        if(feature.layer?.id !== id) continue;
        const geometry = feature.geometry;
        const coordinates = geometry?.type === "LineString" ? [geometry.coordinates]
          : geometry?.type === "MultiLineString" ? geometry.coordinates : [];
        const paint = key => markerValue(map.getPaintProperty?.(id,key),feature.properties || {},zoom);
        const width = paint("line-width"), opacity = paint("line-opacity") ?? 1, color = paint("line-color");
        if(!(Number.isFinite(width) && width > 0 && opacity > 0) || typeof color !== "string") continue;
        const attributes = {fill:"none",stroke:color,"stroke-width":width,"stroke-opacity":opacity,
          "stroke-linecap":map.getLayoutProperty?.(id,"line-cap") || "butt",
          "stroke-linejoin":map.getLayoutProperty?.(id,"line-join") || "miter","data-road-layer":id};
        const key = JSON.stringify(attributes);
        if(!styles.has(key)) styles.set(key,{attributes,paths:new Map()});
        const paths = styles.get(key).paths;
        for(const line of coordinates){
          if(!Array.isArray(line) || line.length < 2) continue;
          const points = line.map(c => map.project(c));
          if(points.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) continue;
          const pairs = points.map(p => `${p.x.toFixed(2)},${p.y.toFixed(2)}`);
          const forward = pairs.join(" L"), reverse = [...pairs].reverse().join(" L");
          // 타일 경계의 동일 형상은 방향이 반대여도 한 번만 그리며 서로 다른 조각은 잇지 않는다.
          const shapeKey = forward < reverse ? forward : reverse;
          if(!paths.has(shapeKey)) paths.set(shapeKey,`M${forward}`);
        }
      }
      for(const {attributes,paths} of styles.values())
        if(paths.size) items.push({...attributes,d:[...paths.values()].join(" ")});
    }
    const signature = JSON.stringify(items);
    if(signature === previous) return;
    previous = signature;
    group.replaceChildren(...items.map(attributes => {
      const path = document.createElementNS(NS,"path");
      for(const [key,value] of Object.entries(attributes)) path.setAttribute(key,String(value));
      return path;
    }));
  };
}

export function createRouteOverlay(map){
  const host = map.getCanvasContainer?.();
  if(!host || !map.project) return null;
  const svg = document.createElementNS(NS,"svg");
  svg.classList.add("route-overlay");
  svg.setAttribute("aria-hidden","true");
  svg.style.display = "none";
  host.appendChild(svg);
  let routes = {}, strokes = [], updateMask = null, updateHighlights = null;
  const maskId = `route-marker-mask-${++overlayNumber}`;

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
    updateMask?.();
    updateHighlights?.();
  };
  const clear = () => {
    routes = {}; strokes = []; updateMask = null; updateHighlights = null;
    svg.replaceChildren();
    svg.style.display = "none";
  };
  const setRoutes = (value,colors) => {
    clear();
    for(const kind of ["baseline","vehicle"])
      if(value[kind]?.length) routes[kind] = value[kind];
    const defs = document.createElementNS(NS,"defs"), lines = document.createElementNS(NS,"g");
    svg.append(defs,lines);
    updateMask = createMarkerMask(map,defs,maskId);
    lines.setAttribute("mask",`url(#${maskId})`);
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
      lines.appendChild(path); strokes.push({path,kind});
    }
    updateHighlights = createRoadHighlights(map,lines);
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
