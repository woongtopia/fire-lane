/* 저장한 실험 경로를 원래 순서·좌표로 겹친다. 현재 출동 경로나 촬영을 시작하지 않는다. */
const STUDY = "../data/field/experiments/EXP-20261105-10/EXP-20261105-10";
const CAMERA_ID = "CCTV-3e3901698cac531b95efc23c717fac6a";
const samePoint = (a, b) => a[0] === b[0] && a[1] === b[1];

async function studyFile(suffix) {
  const response = await fetch(STUDY + suffix);
  if (!response.ok) throw new Error("실험 경로 파일을 읽지 못했습니다.");
  return response.json();
}

// 맞닿은 조각만 이으면 짧은 측정 구간에서도 점선 간격이 유지된다.
export function traceLines(features, trace) {
  const pieces = features.filter(f => f.properties.trace === trace)
    .sort((a, b) => a.properties.order - b.properties.order);
  if (!pieces.length) throw new Error("저장된 경로 선이 없습니다.");
  const lines = [];
  for (const {geometry} of pieces) {
    const coords = geometry.coordinates;
    const last = lines.at(-1);
    if (last && samePoint(last.at(-1), coords[0])) last.push(...coords.slice(1));
    else lines.push([...coords]);
  }
  return lines;
}

function pin(map, coordinate, label, kind) {
  const element = document.createElement("div");
  element.className = "compare-pin " + kind;
  const caption = document.createElement("span");
  caption.textContent = label;
  element.append(caption);
  if (kind === "camera") element.title = "동구 동계천로 162";
  return new maplibregl.Marker({element}).setLngLat(coordinate).addTo(map);
}

export async function showJisanComparison(map, cameras) {
  const [measurements, traces] = await Promise.all([studyFile("-results.json"), studyFile("-routes.geojson")]);
  const result = measurements.results.find(row => row.station === "지산119안전센터"
    && row.destination === "A" && row.vehicleWidthM === 2.41);
  const wide = result?.candidates.find(row => row.distanceAllowancePercent === measurements.primaryCapPercent);
  const camera = cameras?.features.find(f => f.properties.cctv_site_id === CAMERA_ID);
  if (!wide || !camera) throw new Error("지산 → A 비교 자료 또는 CCTV 56 설치점이 없습니다.");

  const original = result.baseline;
  const [station, destination] = result.endpoints.map(p => p.placeCoordinate);
  const cctv = camera.geometry.coordinates;
  const features = [original, wide].map(route => ({
    type:"Feature", properties:{trace:route.trace},
    geometry:{type:"MultiLineString", coordinates:traceLines(traces.features, route.trace)},
  }));
  // 좁고 긴 창에서도 두 끝점이 들어오게 한다. 입체 시설 표지 대신 실제 설치점 하나를 강조한다.
  map.setMaxBounds(null);
  map.setMinZoom(12);
  map.setTerrain(null);
  const contextLayers = new Set(["bg","base","base-tint","bld-3d","seg-l","seg-label"]);
  for (const layer of map.getStyle().layers) {
    if (!contextLayers.has(layer.id)) map.setLayoutProperty(layer.id, "visibility", "none");
  }
  map.setPaintProperty("bg", "background-color", "#131d27");
  map.setPaintProperty("base", "raster-opacity", 0.48);
  map.setPaintProperty("bld-3d", "fill-extrusion-height", 0);
  map.setPaintProperty("bld-3d", "fill-extrusion-opacity", 0.48);
  map.setPaintProperty("seg-l", "line-color", "#657888");
  map.setPaintProperty("seg-l", "line-opacity", 0.75);
  map.setPaintProperty("seg-l", "line-width", ["interpolate",["linear"],["zoom"],13,1,18,3.5]);
  map.addSource("jisan-comparison", {type:"geojson", data:{type:"FeatureCollection", features}});
  const addLine = (id, trace, color, width, extra = {}) => map.addLayer({
    id, type:"line", source:"jisan-comparison", filter:["==", ["get","trace"], trace],
    layout:{"line-join":"round","line-cap":"butt"},
    paint:{"line-color":color,"line-width":width,...extra},
  });
  // 겹치는 구간은 넓은 파란 선 안에 주황 점선을 그려 두 색을 모두 보인다.
  addLine("jisan-original", original.trace, "#48aaff", 8);
  addLine("jisan-wide", wide.trace, "#ff9b45", 4.5, {"line-dasharray":[2.3, 1.35]});

  const markers = [pin(map, station, "지산119안전센터", "station"),
    pin(map, destination, "도착 A", "destination"), pin(map, cctv, "CCTV 56", "camera")];
  map.once("remove", () => markers.forEach(marker => marker.remove()));
  const all = features.flatMap(f => f.geometry.coordinates.flat());
  const originals = traces.features.filter(f => f.properties.trace === original.trace);
  const alternatives = traces.features.filter(f => f.properties.trace === wide.trace);
  const shared = new Set(originals.map(f => JSON.stringify(f.geometry.coordinates)));
  const other = new Set(alternatives.map(f => JSON.stringify(f.geometry.coordinates)));
  const divergence = [...originals.filter(f => !other.has(JSON.stringify(f.geometry.coordinates))),
    ...alternatives.filter(f => !shared.has(JSON.stringify(f.geometry.coordinates)))];
  const focus = (points, animated) => {
    const bounds = new maplibregl.LngLatBounds();
    for (const coordinate of points) bounds.extend(coordinate);
    const small = map.getContainer().clientWidth < 540;
    map.fitBounds(bounds, {padding:{left:small ? 40 : 80, right:small ? 40 : 90, top:48, bottom:48},
      maxZoom:17.6, pitch:0, bearing:0, duration:animated ? 400 : 0});
  };
  const overview = () => focus([...all, station, destination, cctv], false);
  document.getElementById("compare-overview").onclick = overview;
  document.getElementById("compare-fork").onclick = () => focus(
    [...divergence.flatMap(f => f.geometry.coordinates), destination, cctv], true);
  const displayMeters = m => m.toLocaleString("ko-KR", {maximumFractionDigits:1}) + "m";
  document.getElementById("compare-original-m").textContent = displayMeters(original.meters);
  document.getElementById("compare-wide-m").textContent = displayMeters(wide.meters);
  document.getElementById("compare-status").hidden = true;
  document.getElementById("compare-details").hidden = false;
  overview();
}
