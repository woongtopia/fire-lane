/* 지도 모양. 팀 GIS(web/js/map.js, layers/mask.js, layers/segments.js)와
   같은 배경·건물·도로 판정 색을 쓴다. 색과 카메라 값은 CONFIG 에서 가져온다. */
import { CONFIG, GIS_URL } from "./gis.js";
import { VWORLD_KEY, VWORLD_DOMAIN } from "./vworld.js";

const rgb = c => `rgb(${c[0]},${c[1]},${c[2]})`;

/* 위도 35도에서 1m 가 몇 픽셀인지. 도로 선 굵기를 실제 폭(m)으로 그리는 데 쓴다. */
const pixelsPerMeter = zoom =>
  (256 * Math.pow(2, zoom)) / (40075016 * Math.cos((35.15 * Math.PI) / 180));

const verdict = ["coalesce", ["get", "demo_effective_verdict"], ["get", "demo_verdict"], ["get", "verdict"]];

function baseTiles() {
  const vworld = CONFIG.vworld;
  /* 배경 지도 키. vworld.js 에 이 앱의 키가 적혀 있으면 그 키를, 비어 있으면 팀 GIS 설정(config.js)의 키를 쓴다. */
  const key = VWORLD_KEY || vworld?.key;
  if (vworld?.enabled && key) {
    /* V-World 는 등록한 주소에서만 타일을 준다. 이 앱의 키를 쓰면 vworld.js 에 적은 등록 주소를,
       팀 키를 쓰면 지금 화면 주소를 보낸다. 다르게 하려면 .env.local 의 VITE_VWORLD_DOMAIN 에 적는다. */
    const domain = import.meta.env.VITE_VWORLD_DOMAIN || (VWORLD_KEY && VWORLD_DOMAIN) || location.origin;
    return {
      tiles: [`https://api.vworld.kr/req/wmts/1.0.0/${key}/Base/{z}/{y}/{x}.png?domain=${encodeURIComponent(domain)}`],
      attribution: "공간정보 오픈플랫폼(브이월드)",
    };
  }
  return {
    tiles: ["a", "b", "c", "d"].map(s => `https://${s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png`),
    attribution: "© OpenStreetMap · CARTO",
  };
}

export function buildStyle(view) {
  const bounds = [view.maxBounds[0][0], view.maxBounds[0][1], view.maxBounds[1][0], view.maxBounds[1][1]];
  return {
    version: 8,
    glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
    sources: {
      base: { type: "raster", tileSize: 256, maxzoom: 19, bounds, ...baseTiles() },
      dem: {
        type: "raster-dem", tiles: [`${GIS_URL}/data/terrain/{z}/{x}/{y}.png`],
        tileSize: 256, minzoom: 12, maxzoom: 15, encoding: "mapbox",
        bounds: view.terrainBounds || bounds,
      },
    },
    layers: [
      { id: "bg", type: "background", paint: { "background-color": "#0a0d13" } },
      { id: "base", type: "raster", source: "base", paint: { "raster-opacity": 0.82, "raster-saturation": -0.35 } },
    ],
  };
}

const cssColor = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/* 진행 방향(+x)을 가리키는 흰 갈매기 모양. 경로선 위에 일정 간격으로 놓는다. */
function chevronImage() {
  const size = 48;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  context.strokeStyle = "#ffffff";
  context.lineWidth = 7;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.beginPath();
  context.moveTo(16, 10);
  context.lineTo(32, 24);
  context.lineTo(16, 38);
  context.stroke();
  return context.getImageData(0, 0, size, size);
}

const routeWidth = extra => ["interpolate", ["exponential", 1.6], ["zoom"], 13, 5 + extra, 18, 26 + extra, 20, 44 + extra];

/* 안내 경로선. 건물(bld-3d) 아래에 넣어 건물 뒤로 가려지게 한다.
   coordinates 는 출발에서 도착까지 이어진 한 줄이다. */
export function showRoute(map, coordinates) {
  const data = { type: "Feature", properties: {}, geometry: { type: "LineString", coordinates } };
  if (map.getSource("route")) {
    map.getSource("route").setData(data);
    return;
  }
  map.addSource("route", { type: "geojson", data });
  map.addImage("route-chevron", chevronImage(), { pixelRatio: 2 });
  map.addLayer({ id: "route-casing", type: "line", source: "route",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": cssColor("--neutral-0"), "line-width": routeWidth(5) } }, "bld-3d");
  map.addLayer({ id: "route-line", type: "line", source: "route",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": cssColor("--color-route-safe"), "line-width": routeWidth(0) } }, "bld-3d");
  map.addLayer({ id: "route-chevrons", type: "symbol", source: "route",
    layout: {
      "symbol-placement": "line", "symbol-spacing": 60,
      "icon-image": "route-chevron",
      "icon-size": ["interpolate", ["linear"], ["zoom"], 13, 0.4, 18, 1, 20, 1.5],
      "icon-rotation-alignment": "map", "icon-pitch-alignment": "map",
      "icon-allow-overlap": true, "icon-ignore-placement": true,
    } }, "bld-3d");
}

const MARKER_RADIUS = ["interpolate", ["linear"], ["zoom"], 16, 2.5, 18, 4.5, 20, 6.5];

/* 상가 점과 상호. 팀 GIS(web/js/layers/poi.js)와 같은 자료·업종 색·시작 줌을 쓴다.
   한 건물의 여러 상가는 좌표가 같아서, 점과 상호가 같은 상가의 것이 되도록 순서 번호(si)로 함께 정렬한다. */
function addPoi(map, poi) {
  const config = CONFIG.poi;
  const color = ["match", ["get", "cat"],
    ...Object.entries(config.color).filter(([name]) => name !== "other").flat(), config.color.other];
  poi.features.forEach((feature, index) => { feature.properties.si = index; });
  map.addSource("poi", { type: "geojson", data: poi });
  map.addLayer({ id: "poi-dot", type: "circle", source: "poi", minzoom: 16,
    layout: { "circle-sort-key": ["-", 0, ["get", "si"]] },
    paint: {
      "circle-radius": MARKER_RADIUS, "circle-color": color,
      "circle-stroke-color": config.haloColor, "circle-stroke-width": 1,
    } });
  map.addLayer({ id: "poi-label", type: "symbol", source: "poi", minzoom: config.labelFromZoom,
    layout: {
      "text-field": ["get", "name"],
      "text-size": ["interpolate", ["linear"], ["zoom"], 16, 10, 18, 13, 20, 16],
      "text-anchor": "top", "text-offset": [0, 0.7],
      "text-max-width": 8, "text-padding": 3, "text-allow-overlap": false,
      "symbol-sort-key": ["get", "si"],
    },
    paint: { "text-color": color, "text-halo-color": config.haloColor, "text-halo-width": config.haloWidth } });
}

/* 건물 이름. 줌 16 부터 띄우고 서로 겹치면 먼저 온 이름만 남긴다. points 는 routing.js 의 buildingNamePoints 결과다. */
export function showBuildingNames(map, points) {
  if (map.getSource("bld-name")) return;
  map.addSource("bld-name", { type: "geojson", data: points });
  /* 점은 건물의 대표 위치다. 이름을 그 점 바로 아래에 붙여 어느 건물의 이름인지 알 수 있게 한다. */
  map.addLayer({ id: "bld-name-dot", type: "circle", source: "bld-name", minzoom: 16,
    layout: { "circle-sort-key": ["-", 0, ["get", "order"]] },
    paint: {
      "circle-radius": MARKER_RADIUS, "circle-color": cssColor("--neutral-0"),
      "circle-stroke-color": cssColor("--navy-950"), "circle-stroke-width": 1.5,
    } });
  map.addLayer({ id: "bld-name-label", type: "symbol", source: "bld-name", minzoom: 16,
    layout: {
      "text-field": ["get", "name"],
      "text-size": ["interpolate", ["linear"], ["zoom"], 16, 11, 18, 14, 20, 17],
      "text-anchor": "top", "text-offset": [0, 0.7],
      "text-max-width": 8, "text-padding": 4, "text-allow-overlap": false,
      "symbol-sort-key": ["get", "order"],
    },
    paint: {
      "text-color": cssColor("--neutral-0"),
      "text-halo-color": cssColor("--navy-950"), "text-halo-width": 1.6,
    } });
}

export function addGisLayers(map, data) {
  const colors = CONFIG.verdict;

  map.addSource("mask", { type: "geojson", data: data.mask });
  map.addLayer({ id: "mask-l", type: "fill", source: "mask",
    paint: { "fill-color": "#05070b", "fill-opacity": 0.9 } });

  map.addSource("bnd", { type: "geojson", data: data.boundary });
  map.addLayer({ id: "bnd-l", type: "line", source: "bnd",
    paint: { "line-color": "#5c6b82", "line-width": 1.4, "line-dasharray": [3, 2], "line-opacity": 0.75 } });

  map.addSource("seg", { type: "geojson", data: data.segments });
  map.addLayer({ id: "seg-l", type: "line", source: "seg",
    layout: {
      "line-cap": "round", "line-join": "round",
      "line-sort-key": ["case",
        [">", ["coalesce", ["get", "road_bt_m"], 0], 0], ["get", "road_bt_m"],
        [">", ["coalesce", ["get", "width_min_m"], 0], 0], ["get", "width_min_m"], 1],
    },
    paint: {
      "line-color": ["match", verdict,
        "blocked", rgb(colors.blocked.color), "needs_cv", rgb(colors.needs_cv.color),
        "clear", rgb(colors.clear.color), rgb(colors.unknown.color)],
      "line-opacity": 0.92,
      "line-width": ["interpolate", ["exponential", 2], ["zoom"],
        12, ["max", 0.8, ["*", ["coalesce", ["get", "width_min_m"], 1], pixelsPerMeter(12)]],
        20, ["max", 1.2, ["*", ["coalesce", ["get", "width_min_m"], 1], pixelsPerMeter(20)]]],
    } });

  const label = CONFIG.roadLabel;
  map.addLayer({ id: "seg-label", type: "symbol", source: "seg", minzoom: label.fromZoom,
    layout: {
      "symbol-placement": "line", "symbol-spacing": label.spacing,
      "text-field": ["coalesce", ["get", "road_name"], ""], "text-size": label.size,
      "text-max-angle": 30, "text-padding": 2, "text-letter-spacing": 0.02,
      "text-rotation-alignment": "viewport", "text-pitch-alignment": "viewport",
      "text-writing-mode": ["horizontal"],
    },
    paint: {
      "text-color": label.colorDark, "text-halo-color": label.haloDark,
      "text-halo-width": label.haloWidth, "text-opacity": label.opacity,
    } });

  map.addSource("bld", { type: "geojson", data: data.buildings });
  map.addLayer({ id: "bld-3d", type: "fill-extrusion", source: "bld",
    paint: {
      "fill-extrusion-color": ["interpolate", ["linear"], ["get", "flo"],
        1, "#1d2430", 3, "#2b3545", 6, "#3b4759", 12, "#4d5a6f"],
      "fill-extrusion-height": ["interpolate", ["linear"], ["zoom"], 13.6, 0, 14.4, ["get", "h"]],
      "fill-extrusion-opacity": 0.88,
      "fill-extrusion-vertical-gradient": true,
    } });

  if (CONFIG.poi && data.poi) addPoi(map, data.poi);
}
