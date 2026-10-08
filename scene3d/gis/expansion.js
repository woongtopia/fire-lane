/* 확장 도로·건물을 기존 GIS 기준점에 합친다. 원본 장면과 GCTV 해시는 바꾸지 않는다. */
import { inspectGisCandidates } from "./objects.js";
import { applyBuildingAdjustments } from "./building-adjustments.js";
import { applyRoadWidthReview } from "./road-width-review.js";

const HASH = /^[a-f0-9]{64}$/;
const REQUIRED_SOURCES = ["roads", "buildings", "poi"];
const fail = (message) => { throw new Error(`GIS 확장 자료 오류: ${message}`); };
const text = (value) => typeof value === "string" && Boolean(value.trim());
const sourceId = (value) => text(value) || (Number.isSafeInteger(value) && value >= 0);
const key = (value) => `${typeof value}:${value}`;

function inspectIds(items, label, partialRoads = false) {
  if (!Array.isArray(items)) fail(`${label} 목록이 없습니다.`);
  const ids = new Map(), sources = new Map();
  for (const item of items) {
    if (!text(item?.id) || ids.has(item.id)) fail(`${label} ID가 없거나 중복입니다.`);
    if (!(label.includes("roads") ? text(item.source_id) : sourceId(item.source_id))) {
      fail(`${label} source_id 유형이 잘못됐습니다.`);
    }
    const source = key(item.source_id);
    if (sources.has(source)) {
      const previous = sources.get(source);
      const isPart = (road) => !road.selected && road.id.startsWith(`${road.source_id}:part:`)
        && /^\d+$/.test(road.id.slice(`${road.source_id}:part:`.length));
      if (!partialRoads || !isPart(previous) || !isPart(item)) fail(`${label} source_id가 중복입니다.`);
    }
    ids.set(item.id, item.source_id);
    sources.set(source, item);
  }
  return { ids, sources };
}

function inspectSources(sources, label) {
  if (!Array.isArray(sources)) fail(`${label} sources가 없습니다.`);
  const byRole = new Map(), byPath = new Map();
  for (const source of sources) {
    if (!text(source?.role) || !text(source.path) || !HASH.test(source.sha256)) {
      fail(`${label} 출처의 role·path·SHA-256이 유효하지 않습니다.`);
    }
    if (byRole.has(source.role)) fail(`${label} 출처 role이 중복입니다.`);
    if (byPath.has(source.path) && byPath.get(source.path).sha256 !== source.sha256) {
      fail(`${label} 같은 출처 경로의 SHA-256이 다릅니다.`);
    }
    byRole.set(source.role, source);
    byPath.set(source.path, source);
  }
  for (const role of REQUIRED_SOURCES) if (!byRole.has(role)) fail(`${label} ${role} 원본 출처가 없습니다.`);
  return { byRole, byPath };
}

function heightSummary(buildings, sources, base, extension) {
  const count = (status) => buildings.filter((building) => building.height_status === status).length;
  const matchStatus = (building) => (building.height_adjustment?.original.height_source ?? building.height_source)?.match?.status;
  const matchCount = (status) => buildings.filter((building) => matchStatus(building) === status).length;
  const ledger = sources.find((source) => source.role === "building_ledger");
  const registered = count("REGISTERED_HEIGHT"), ledgerEstimate = count("LEDGER_FLOORS_ESTIMATE");
  const gisEstimate = count("GIS_FLOORS_ESTIMATE"), userEstimate = count("USER_FLOORS_ESTIMATE");
  return {
    total_buildings: buildings.length, registered_height_count: registered,
    ledger_floor_estimate_count: ledgerEstimate, gis_floor_estimate_count: gisEstimate,
    user_floor_estimate_count: userEstimate,
    unknown_height_count: buildings.length - registered - ledgerEstimate - gisEstimate - userEstimate,
    estimated_count: ledgerEstimate + gisEstimate + userEstimate,
    ledger_matched_count: matchCount("MATCHED"), ledger_ambiguous_count: matchCount("AMBIGUOUS"),
    ledger_unmatched_count: buildings.filter((building) => {
      const status = matchStatus(building);
      return status == null || status === "UNMATCHED" || status === "LEDGER_NOT_SUPPLIED";
    }).length,
    ledger_rejected_count: buildings.filter((building) => matchStatus(building)?.startsWith("REJECTED_")).length,
    ledger_supplied: Boolean(ledger), ledger_file_name: ledger?.file_name ?? ledger?.path.split(/[\\/]/).at(-1) ?? null,
    ledger_sha256: ledger?.sha256 ?? null,
    height_per_floor_m: base.height_summary?.height_per_floor_m ?? extension.height_summary?.height_per_floor_m ?? null,
  };
}

/** 모든 입력을 검사한 다음 독립 복사본을 반환한다. 선택 구간·기존 건물은 원본 우선이다. */
export function mergeGisExpansion(base, extension, baseHash) {
  if (base?.kind !== "REAL_GIS_REVIEW" || base.version !== 1
      || extension?.kind !== "GIS_AREA_EXPANSION" || extension.version !== 1) fail("지원하지 않는 자료형입니다.");
  if (!HASH.test(baseHash) || extension.base_site_sha256 !== baseHash) fail("원본 장면 SHA-256이 다릅니다. 확장 자료를 다시 생성해 주세요.");
  if (JSON.stringify(base.frame) !== JSON.stringify(extension.frame)) fail("기준점·좌표계 frame이 다릅니다.");
  if (!extension.selection || typeof extension.selection !== "object" || Array.isArray(extension.selection)
      || !text(extension.selection.label)) fail("확장 범위 selection.label이 없습니다.");
  const baseRoads = inspectIds(base.roads, "base.roads", true);
  const extraRoads = inspectIds(extension.roads, "extension.roads");
  const baseBuildings = inspectIds(base.buildings, "base.buildings");
  const extraBuildings = inspectIds(extension.buildings, "extension.buildings");
  for (const [original, additional, label] of [[baseRoads, extraRoads, "도로"], [baseBuildings, extraBuildings, "건물"]]) {
    for (const [id, source] of additional.ids) {
      if (original.ids.has(id) && original.ids.get(id) !== source) fail(`${label} ID에 다른 source_id가 연결됐습니다.`);
    }
  }
  for (const [source, building] of extraBuildings.sources) {
    if (baseBuildings.sources.has(source) && baseBuildings.sources.get(source).id !== building.id) {
      fail("기존 건물 source_id의 ID가 바뀌었습니다.");
    }
  }
  const originalSources = inspectSources(base.sources, "base");
  inspectSources(extension.sources, "extension");
  for (const source of extension.sources) {
    const sameRole = originalSources.byRole.get(source.role), samePath = originalSources.byPath.get(source.path);
    if ((sameRole && (sameRole.sha256 !== source.sha256 || sameRole.path !== source.path))
        || (samePath && samePath.sha256 !== source.sha256)) fail(`공유 원본 출처가 바뀌었습니다 (${source.role}).`);
  }
  // 필수 원본 role 존재 검사는 양쪽 모두 수행한다. 새 출처는 추가하되 공유 원본은 한 번만 남긴다.
  const sources = [...base.sources, ...extension.sources.filter((source) => !originalSources.byRole.has(source.role))];
  const originalGeometry = inspectGisCandidates(base);
  const expansionGeometry = inspectGisCandidates({ ...extension, kind: "REAL_GIS_REVIEW", landmarks: [] });
  const selectedSources = new Set(base.roads.filter((road) => road.selected).map((road) => key(road.source_id)));
  const retainedRoads = base.roads.filter((road) => road.selected || !extraRoads.sources.has(key(road.source_id)));
  const roads = applyRoadWidthReview([...retainedRoads, ...extension.roads.filter((road) => !selectedSources.has(key(road.source_id)))
    .map((road) => ({ ...road, selected: false }))], base.frame);
  const addedBuildings = extension.buildings.filter((building) => !baseBuildings.sources.has(key(building.source_id)));
  const buildings = applyBuildingAdjustments(
    [...base.buildings, ...addedBuildings.map((building) => ({ ...building, areaExpansion: true }))],
    base.frame, base.height_summary?.height_per_floor_m,
  );
  const bounds = [base.bounds, extension.bounds, originalGeometry.bounds, expansionGeometry.bounds]
    .reduce((result, next) => [Math.min(result[0], next[0]), Math.min(result[1], next[1]),
      Math.max(result[2], next[2]), Math.max(result[3], next[3])]);
  const merged = structuredClone({
    ...base, roads, buildings, sources, bounds,
    warnings: [...new Set([...(base.warnings || []), ...(extension.warnings || [])])],
    height_summary: heightSummary(buildings, sources, base, extension),
    area_expansion: {
      base_site_sha256: baseHash, selection: extension.selection,
      added_buildings: addedBuildings.length,
      added_roads: extension.roads.filter((road) => !baseRoads.sources.has(key(road.source_id))).length,
      replaced_context_roads: base.roads.length - retainedRoads.length,
    },
  });
  // 병합 후에도 ID 충돌·기하 오류가 없는지 검사하며 source 객체는 절대 수정하지 않는다.
  inspectIds(merged.roads, "merged.roads", true);
  inspectIds(merged.buildings, "merged.buildings");
  const displayed = inspectGisCandidates(merged);
  merged.bounds = [Math.min(merged.bounds[0], displayed.bounds[0]), Math.min(merged.bounds[1], displayed.bounds[1]),
    Math.max(merged.bounds[2], displayed.bounds[2]), Math.max(merged.bounds[3], displayed.bounds[3])];
  const reviewedRoads = roads.filter((road) => road.width_review);
  if (reviewedRoads.length) merged.warnings.push(`도로 표시 시험 보정: ${reviewedRoads.map((road) => `${road.seg_id} ${road.width_review.width_m}m (${road.width_review.geometry_adjustment ? "접속부 보정·GIS 폭 유지" : "지도 측정 폭 보정"})`).join(" · ")}. 넓힌 두 구간을 잇고 북쪽 도로를 완만하게 연결합니다. 원본 GIS는 보존하며 현장 실측값이 아닙니다. scene3d/data/GCTV14_도로폭_보정안.md 참조.`);
  return merged;
}

/** 확장 파일 누락을 이전 좁은 장면으로 숨기지 않는다. */
export async function loadGisExpansion(base, baseHash, url, fetcher = fetch) {
  let response;
  try { response = await fetcher(url, { cache: "no-store" }); }
  catch (error) { fail(`확장 파일을 읽지 못했습니다: ${error.message}`); }
  if (!response?.ok) fail(`확장 파일을 읽지 못했습니다 (HTTP ${response?.status ?? "알 수 없음"}). 프로젝트 루트에서 .venv\\Scripts\\python.exe scene3d\\gis\\build_expansion.py 명령을 실행해 주세요.`);
  let extension;
  try { extension = await response.json(); }
  catch { fail("확장 파일이 유효한 JSON이 아닙니다."); }
  return mergeGisExpansion(base, extension, baseHash);
}
