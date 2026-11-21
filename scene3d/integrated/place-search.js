/* GIS 이름 검색과 화면 이동용 좌표. 원본 좌표·이름·표시 높이를 변경하지 않는다. */
import { pointInClosedPolygon } from "../core/geometry.js";

const HASH = /^[a-f0-9]{64}$/u;
const fail = (message) => { throw new Error(`장소 검색 자료 오류: ${message}`); };
const text = (value) => typeof value === "string" ? value.trim() : "";
const point = (value) => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite);
const sourceKey = (value) => `${typeof value}:${value}`;
const validSourceId = (value) => (Number.isSafeInteger(value) && value >= 0) || Boolean(text(value));
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/** 같은 검색어로 Enter를 다시 누를 때에도 사용할 정규형. 한글 띄어쓰기도 허용한다. */
export function normalizePlaceQuery(value) {
  return String(value ?? "").normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sourcesByRole(sources, label) {
  if (!Array.isArray(sources)) fail(`${label} sources가 없습니다.`);
  const result = new Map();
  for (const source of sources) {
    if (!text(source?.role) || !text(source.path) || !HASH.test(source.sha256) || result.has(source.role)) {
      fail(`${label} 출처 role·path·SHA-256이 잘못됐거나 중복입니다.`);
    }
    result.set(source.role, source);
  }
  for (const role of ["buildings", "poi"]) if (!result.has(role)) fail(`${label} ${role} 출처가 없습니다.`);
  return result;
}

function ringArea(ring) {
  const [ox, oy] = ring[0];
  let twice = 0;
  for (let i = 1; i + 1 < ring.length; i++) {
    twice += (ring[i][0] - ox) * (ring[i + 1][1] - oy) - (ring[i + 1][0] - ox) * (ring[i][1] - oy);
  }
  return twice / 2;
}

const inside = (p, polygon) => pointInClosedPolygon(p, polygon[0])
  && !polygon.slice(1).some((ring) => pointInClosedPolygon(p, ring));

// 외곽 중심이 오목한 건물 밖이나 중정에 떨어지면, 꼭짓점 사이 수평선의 내부 구간을 쓴다.
// 이 점은 표시·화면 이동용이며 건물 출입구나 통행 가능 지점이라는 뜻이 아니다.
function representativePoint(polygon) {
  const ring = polygon[0], [ox, oy] = ring[0];
  let area = 0, east = 0, north = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const cross = (a[0] - ox) * (b[1] - oy) - (b[0] - ox) * (a[1] - oy);
    area += cross;
    east += (a[0] - ox + b[0] - ox) * cross;
    north += (a[1] - oy + b[1] - oy) * cross;
  }
  const centroid = [ox + east / (3 * area), oy + north / (3 * area)];
  if (point(centroid) && inside(centroid, polygon)) return centroid;
  const levels = [...new Set(polygon.flat().map((p) => p[1]))].sort((a, b) => a - b);
  let best = null, width = 0;
  for (let row = 1; row < levels.length; row++) {
    const y = levels[row - 1] + (levels[row] - levels[row - 1]) / 2, xs = [];
    for (const boundary of polygon) {
      for (let i = 0; i < boundary.length; i++) {
        const a = boundary[i], b = boundary[(i + 1) % boundary.length];
        if ((a[1] > y) !== (b[1] > y)) xs.push(a[0] + (b[0] - a[0]) * (y - a[1]) / (b[1] - a[1]));
      }
    }
    xs.sort((a, b) => a - b);
    for (let i = 1; i < xs.length; i++) {
      const candidate = [xs[i - 1] + (xs[i] - xs[i - 1]) / 2, y];
      if (xs[i] - xs[i - 1] > width && inside(candidate, polygon)) {
        best = candidate;
        width = xs[i] - xs[i - 1];
      }
    }
  }
  if (!best) fail("건물 내부의 이름 표시 위치를 구할 수 없습니다.");
  return best;
}

function buildingGeometry(building) {
  const polygons = building.polygons;
  if (!Array.isArray(polygons) || !polygons.length || polygons.some((polygon) => !Array.isArray(polygon)
      || !polygon.length || polygon.some((ring) => !Array.isArray(ring) || ring.length < 3 || !ring.every(point)))) {
    fail(`${building.id} 건물 외곽 좌표가 유효하지 않습니다.`);
  }
  const parts = polygons.map((polygon) => ({ polygon,
    area: Math.abs(ringArea(polygon[0])) - polygon.slice(1).reduce((sum, ring) => sum + Math.abs(ringArea(ring)), 0),
  })).sort((a, b) => b.area - a.area);
  if (!(parts[0].area > 0)) fail(`${building.id} 건물 면적이 없습니다.`);
  const height = building.height_m;
  if (height != null && (!Number.isFinite(height) || height < 0)) fail(`${building.id} 건물 높이가 유효하지 않습니다.`);
  return { point: representativePoint(parts[0].polygon),
    points: polygons.flatMap((polygon) => polygon[0].map((p) => [...p])), height_m: height ?? 0 };
}

function locationStatus(p, bounds) {
  return p[0] < bounds[0] || p[1] < bounds[1] || p[0] > bounds[2] || p[1] > bounds[3]
    ? "OUTSIDE_SITE_BOUNDS" : "IN_SITE_BOUNDS";
}

function entryOrder(a, b) {
  return compare(normalizePlaceQuery(a.label), normalizePlaceQuery(b.label))
    || compare(a.kind, b.kind) || compare(a.id, b.id);
}

/**
 * 화면에 실제 반영된 site(높이 보정 포함)와 동일 원본·좌표계의 POI 봉투를 받는다.
 * POI는 포함 건물의 표시 높이/외곽만 재사용하며 원본 위치를 건물 중심으로 옮기지 않는다.
 * 범위 밖 POI와 현재 장면에 없는 건물 연결도 명시 상태와 함께 보존한다.
 */
export function createPlaceSearchIndex(site, bundle) {
  const frame = site?.frame;
  if (!frame || frame.metric_crs !== "EPSG:5186" || frame.units !== "m" || !point(frame.origin)
      || canonical(frame.ground_axes) !== canonical(["east", "north"]) || frame.height_axis !== "up") {
    fail("장면의 미터 단위 동·북 좌표계 frame이 유효하지 않습니다.");
  }
  if (bundle?.version !== 1 || !Array.isArray(bundle.places) || canonical(frame) !== canonical(bundle.frame)) {
    fail("장소 자료 version·목록 또는 장면과의 기준점·좌표계 frame이 다릅니다.");
  }
  const sources = sourcesByRole(site.sources, "장면"), placeSources = sourcesByRole(bundle.sources, "장소");
  for (const role of ["poi", "buildings"]) {
    const a = sources.get(role), b = placeSources.get(role);
    if (a.path !== b.path || a.sha256 !== b.sha256) fail(`${role} 출처 경로·SHA-256이 장면과 다릅니다. 장소 자료를 다시 생성해 주세요.`);
  }
  if (!Array.isArray(site.bounds) || site.bounds.length !== 4 || !site.bounds.every(Number.isFinite)
      || site.bounds[0] > site.bounds[2] || site.bounds[1] > site.bounds[3] || !Array.isArray(site.buildings)) {
    fail("장면 범위 또는 건물 목록이 유효하지 않습니다.");
  }
  const buildings = new Map(), ids = new Set(), geometries = new Map(), entries = [];
  const geometryOf = (building) => {
    if (!geometries.has(building.id)) geometries.set(building.id, buildingGeometry(building));
    return geometries.get(building.id);
  };
  for (const building of site.buildings) {
    if (!text(building?.id) || ids.has(building.id) || !validSourceId(building.source_id)
        || buildings.has(sourceKey(building.source_id)) || building.source_path !== sources.get("buildings").path) {
      fail("건물 ID·출처가 잘못됐거나 중복입니다.");
    }
    ids.add(building.id);
    buildings.set(sourceKey(building.source_id), building);
    const originalName = building.source_properties?.BULD_NM;
    if (Object.hasOwn(building.source_properties ?? {}, "BULD_NM") && text(building.name) !== text(originalName)) {
      fail(`${building.id} 이름이 원본 GIS 건물명과 다릅니다.`);
    }
    const label = text(building.name);
    if (!label) continue;
    const geometry = geometryOf(building);
    entries.push({ id: building.id, label, kind: "building", ...geometry, address: "",
      source_path: building.source_path, source_id: building.source_id,
      source_feature_index: building.source_feature_index, building_source_id: building.source_id,
      location_status: locationStatus(geometry.point, site.bounds) });
  }
  for (const place of bundle.places) {
    if (!Number.isSafeInteger(place?.source_feature_index) || place.source_feature_index < 0
        || place.id !== `poi-record:${place.source_feature_index}` || ids.has(place.id)
        || !text(place.label) || !point(place.point) || !point(place.source_lonlat)
        || Math.abs(place.source_lonlat[0]) > 180 || Math.abs(place.source_lonlat[1]) > 90
        || place.source_path !== sources.get("poi").path
        || (place.building_source_id !== null && !validSourceId(place.building_source_id))
        || !text(place.building_match_reason)) fail("POI의 ID·이름·좌표·원본 출처 또는 건물 연결 근거가 유효하지 않습니다.");
    ids.add(place.id);
    const building = buildings.get(sourceKey(place.building_source_id));
    // 양자화된 경계에서 포함 관계가 달라질 수 있어, 생성기의 원본 GIS 포함 판정을 재판정하지 않는다.
    const geometry = building ? geometryOf(building) : null;
    entries.push({ id: place.id, label: place.label.trim(), kind: "poi", point: [...place.point],
      points: geometry ? geometry.points.map((p) => [...p]) : [[...place.point]], height_m: geometry?.height_m ?? 0,
      address: text(place.address), source_path: place.source_path, source_id: null,
      source_feature_index: place.source_feature_index, source_lonlat: [...place.source_lonlat],
      building_source_id: place.building_source_id, building_match_reason: place.building_match_reason,
      building_status: building ? "IN_SITE" : place.building_source_id === null ? "UNMATCHED" : "NOT_IN_SITE",
      location_status: locationStatus(place.point, site.bounds) });
  }
  return entries.sort(entryOrder);
}

/** 이름 완전 일치 → 이름 부분 일치 → 주소 일치. 중복 이름은 안정적인 ID 순서로 모두 반환한다. */
export function searchPlaces(index, query) {
  if (!Array.isArray(index)) throw new TypeError("장소 검색 인덱스가 필요합니다.");
  const normalized = normalizePlaceQuery(query);
  if (!normalized) return [];
  return index.map((entry) => {
    const name = normalizePlaceQuery(entry.label), address = normalizePlaceQuery(entry.address);
    const rank = name === normalized ? 0 : name.includes(normalized) ? 1 : address.includes(normalized) ? 2 : -1;
    return { entry, rank };
  }).filter(({ rank }) => rank >= 0).sort((a, b) => a.rank - b.rank || entryOrder(a.entry, b.entry))
    .map(({ entry }) => entry);
}
