/* 기존 GCTV 자료를 보존하고 같은 GIS 표시 범위의 추가 등록 지점을 연결한다. */
import { mergeGisExpansion } from "../gis/expansion.js";
import { inspectCctvReview, hasTeamCameraSource } from "./review-data.js";
import { deriveRoadDirections } from "./road-directions.js";

const HASH = /^[a-f0-9]{64}$/;
const fail = (message) => { throw new Error(`GCTV 확장 자료 오류: ${message}`); };

/** 원본 지점·순서는 보존하고 촬영 위치는 가까운 교차부·도로에 임시 배치한다. */
export function mergeCctvExpansion(baseData, baseSite, expandedSite, extension, hashes) {
  const baseCameras = inspectCctvReview(baseData, baseSite, hashes?.site);
  if (extension?.kind !== "CCTV_AREA_EXPANSION" || extension.version !== 1) fail("지원하지 않는 자료형입니다.");
  for (const [key, field] of [["site", "site_sha256"], ["baseCameras", "base_cameras_sha256"],
    ["gisExpansion", "gis_expansion_sha256"]]) {
    if (!HASH.test(hashes?.[key]) || extension[field] !== hashes[key]) {
      fail(`${field}가 다릅니다. build_camera_expansion.py를 다시 실행해 주세요.`);
    }
  }
  if (extension.source?.path !== baseData.source.path || extension.source?.sha256 !== baseData.source.sha256) {
    fail("기존 지점과 확장 지점의 CCTV 원본 출처가 다릅니다.");
  }
  const scope = expandedSite?.area_expansion?.selection;
  if (expandedSite?.area_expansion?.base_site_sha256 !== hashes.site
      || JSON.stringify(expandedSite.frame) !== JSON.stringify(baseSite.frame)) fail("확장 GIS의 원점·기준 장면이 다릅니다.");
  if (!HASH.test(scope?.scope_sha256) || extension.selection?.scope_sha256 !== scope.scope_sha256
      || !Number.isFinite(scope.display_buffer_m) || scope.display_buffer_m < 0
      || extension.selection?.display_buffer_m !== scope.display_buffer_m
      || typeof extension.selection?.meaning !== "string" || !extension.selection.meaning.trim()) {
    fail("GCTV와 도로·건물의 확장 표시 범위가 다릅니다.");
  }
  const additional = inspectCctvReview({ ...extension, kind: "CCTV_POSITION_REVIEW" }, baseSite, hashes.site);
  const ids = new Set(baseCameras.map((camera) => camera.id));
  const indices = new Set(baseCameras.map((camera) => camera.source_feature_index));
  const teamIndices = new Set();
  const stableIds = new Set(baseCameras.map((camera) => camera.source_properties?.cctv_site_id).filter(Boolean));
  for (const camera of additional) {
    const team = hasTeamCameraSource(camera, extension.team_source);
    const rows = team ? teamIndices : indices, index = team ? camera.team_source_feature_index : camera.source_feature_index;
    const stableId = camera.source_properties?.cctv_site_id;
    if ((!team && camera.id !== `gis-cctv-site-${index}`)
        || ids.has(camera.id) || rows.has(index) || (stableId && stableIds.has(stableId))) fail("추가 지점의 원본 행·ID가 중복되거나 다릅니다.");
    ids.add(camera.id);
    rows.add(index);
    if (stableId) stableIds.add(stableId);
  }
  const order = extension.display_order;
  if (order !== undefined && (!Array.isArray(order) || order.length !== additional.length
      || new Set(order).size !== order.length || order.some((id) => !additional.some((camera) => camera.id === id)))) {
    fail("추가 GCTV 표시 순서가 누락·중복되거나 원본 지점과 다릅니다.");
  }
  if (scope.selection_mode === "all_available_gis" && order === undefined) fail("전체 범위에는 기존 GCTV 번호를 보존한 표시 순서가 필요합니다.");
  const byId = new Map(additional.map((camera) => [camera.id, camera]));
  // 과거 좁은 범위 생성물만 원본 행 오름차순을 허용한다. 전체 범위는 명시된 번호를 유지한다.
  const newCameras = order ? order.map((id) => byId.get(id))
    : [...additional].sort((a, b) => a.source_feature_index - b.source_feature_index);
  const data = structuredClone({
    ...baseData,
    ...(extension.team_source ? { team_source: extension.team_source } : {}),
    cameras: [...baseCameras, ...newCameras],
    selection: { ...extension.selection,
      meaning: `기존 ${baseCameras.length}곳 유지 · ${extension.selection.meaning}` },
    camera_expansion: {
      base_cameras_sha256: hashes.baseCameras, gis_expansion_sha256: hashes.gisExpansion,
      selection: extension.selection, added_sites: newCameras.length,
    },
    warnings: [...new Set([...(baseData.warnings ?? []), ...(extension.warnings ?? [])])],
  });
  const roadSites = deriveRoadDirections(data.cameras, expandedSite);
  for (const camera of data.cameras) {
    if (!roadSites.get(camera.id)?.directions.length) fail(`${camera.id}에 표시할 도로 방향이 없습니다.`);
  }
  return { data, cameras: data.cameras, roadSites };
}

async function sha256(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join("");
}

function decode(bytes, label) {
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  catch { fail(`${label} 파일이 유효한 JSON이 아닙니다.`); }
}

async function readBytes(url, command, fetcher) {
  let response;
  try { response = await fetcher(url, { cache: "no-store" }); }
  catch (error) { fail(`파일을 읽지 못했습니다 (${url}): ${error.message}`); }
  if (!response?.ok) fail(`파일을 읽지 못했습니다 (HTTP ${response?.status ?? "알 수 없음"}). 프로젝트 루트에서 ${command} 명령을 실행해 주세요.`);
  return response.arrayBuffer();
}

/** 두 확장 파일과 기존 바이트 지문을 확인한 뒤 페이지가 한 번에 연결할 자료를 돌려준다. */
export async function loadExpandedCctvReview({ siteBytes, cameraBytes, gisExpansionUrl, cameraExpansionUrl, fetcher = fetch }) {
  const [gisBytes, expansionBytes, siteHash, cameraHash] = await Promise.all([
    readBytes(gisExpansionUrl, ".venv\\Scripts\\python.exe scene3d\\gis\\build_expansion.py", fetcher),
    readBytes(cameraExpansionUrl, ".venv\\Scripts\\python.exe scene3d\\cctv\\build_camera_expansion.py", fetcher),
    sha256(siteBytes), sha256(cameraBytes),
  ]);
  const baseSite = decode(siteBytes, "기존 GIS"), baseData = decode(cameraBytes, "기존 GCTV");
  const site = mergeGisExpansion(baseSite, decode(gisBytes, "확장 GIS"), siteHash);
  const result = mergeCctvExpansion(baseData, baseSite, site, decode(expansionBytes, "확장 GCTV"), {
    site: siteHash, baseCameras: cameraHash, gisExpansion: await sha256(gisBytes),
  });
  return { site, ...result };
}
