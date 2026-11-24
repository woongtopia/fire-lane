/* FireLane GIS 자료를 읽는 한 곳.
   자료는 이 앱에 넣지 않고 팀 GIS 서버 주소(VITE_GIS_URL)에서 받아 온다.
   주소를 바꿀 때는 .env 한 줄만 고친다. */

export const GIS_URL = (import.meta.env.VITE_GIS_URL || "/gis").replace(/\/$/, "");

/* index.html 이 읽어 둔 팀 GIS 설정(판정 색, 카메라, 배경 지도 키). 못 읽었으면 null. */
export const CONFIG = window.FIRELANE_CONFIG || null;

/* 팀 설정에 적힌 차량 제원 파일 주소는 GIS 화면 기준의 상대 주소(./data/...)다.
   이 앱에서 팀 코드가 그 파일을 읽을 때도 GIS 서버에서 받도록 앞에 GIS 주소를 붙인다. 값은 복사하지 않는다. */
if (CONFIG) {
  for (const key of ["vehicleProfiles", "vehicleSpec", "fleetVehicles"]) {
    if (typeof CONFIG[key] === "string" && CONFIG[key].startsWith("./")) CONFIG[key] = `${GIS_URL}/${CONFIG[key].slice(2)}`;
  }
}

async function getJson(path) {
  const response = await fetch(`${GIS_URL}${path}`);
  if (!response.ok) throw new Error(`자료를 읽지 못했습니다 (${response.status}) ${path}`);
  return response.json();
}

/* 지도를 그리는 데 필요한 자료. view.json 을 먼저 받아 그 안의 build 값을
   뒤 주소에 붙인다. 자료가 바뀌면 build 가 바뀌어 옛 자료를 다시 쓰지 않는다. */
export async function loadGisData() {
  const view = await getJson(`/data/view.json?t=${Date.now()}`);
  const stamp = view.build ? `?v=${view.build}` : "";
  const names = ["segments", "buildings", "boundary", "mask", "stations", "poi"];
  const optional = name => getJson(`/data/${name}.json${stamp}`).catch(() => null);
  const [routeVehicle, apartments, buildingInfo, ...files] = await Promise.all([
    /* 차량별 통행 가능 여부와 비용. 없으면 경로 계산이 거리 기준으로 바뀐다. */
    optional("route_vehicle"),
    /* 장소 검색용 보충 자료(아파트 동, 건물 이름·입주업체). 없으면 그 장소만 검색에서 빠진다. */
    optional("apartment_candidates"),
    optional("building_info"),
    ...names.map(name => getJson(`/data/${name}.geojson${stamp}`)),
  ]);
  return { view, routeVehicle, apartments, buildingInfo, ...Object.fromEntries(names.map((name, index) => [name, files[index]])) };
}

/* 도로 판정이 새로 나왔는지 확인한다. view.json 의 build 값이 knownBuild 와 같으면 null,
   달라졌으면 새 도로(segments)와 차량별 통행 자료를 받아 돌려준다. */
export async function loadRoadUpdate(knownBuild) {
  const view = await getJson(`/data/view.json?t=${Date.now()}`);
  if (!view.build || view.build === knownBuild) return null;
  const stamp = `?v=${view.build}`;
  const [segments, routeVehicle] = await Promise.all([
    getJson(`/data/segments.geojson${stamp}`),
    getJson(`/data/route_vehicle.json${stamp}`).catch(() => null),
  ]);
  return { build: view.build, segments, routeVehicle };
}
