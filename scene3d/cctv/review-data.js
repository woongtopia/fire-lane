/* CCTV 내부 검토 입력. ScenePackage 계약이나 현장 확정값이 아니다. */

// 높이: 한화비전 XNO-6080RG 촬영설정표 v1.5 2장 기준.
// 기울기: 사용자 요청으로 문서의 하향 30°에서 위로 10° 올린 하향 20° 적용.
// 현장 실측값은 아니며, 수평 화각은 사용자 요청대로 기존 임시 60°를 유지한다.
// 현재 GIS 장면은 평면이므로 경사 보정 없이 평지 기준을 적용한다.
export const TRIAL_OPTICS = Object.freeze({
  height_m: 5, tilt_deg: 20, horizontal_fov_deg: 60,
  aspect_ratio: 16 / 9, preview_depth_m: 180,
});

const fail = (message) => { throw new Error(`CCTV 자료 오류: ${message}`); };
const pair = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
export const TEAM_CCTV_SOURCE_PATH = "web/real-cctv-sites.geojson";

/** Team rows have their own source; null is never a public catalog row. */
export function hasTeamCameraSource(camera, source) {
  return camera?.source_feature_index === null
    && /^CCTV-[a-f0-9]{32}$/.test(camera.id)
    && camera.source_properties?.cctv_site_id === camera.id
    && camera.source_path === TEAM_CCTV_SOURCE_PATH
    && Number.isSafeInteger(camera.team_source_feature_index) && camera.team_source_feature_index >= 0
    && source?.path === TEAM_CCTV_SOURCE_PATH && /^[a-f0-9]{64}$/.test(source.sha256)
    && camera.source_sha256 === source.sha256;
}

/** 새 GIS 장면과 이전 CCTV 변환 결과를 섞지 않는다. SHA는 원본 바이트를 대상으로 한다. */
export function inspectCctvReview(data, site, siteHash) {
  if (data?.kind !== "CCTV_POSITION_REVIEW" || data.version !== 1) fail("지원하지 않는 자료형입니다.");
  if (site?.kind !== "REAL_GIS_REVIEW" || site.version !== 1) fail("지원하지 않는 GIS 장면입니다.");
  if (!/^[a-f0-9]{64}$/.test(siteHash) || data.site_sha256 !== siteHash) {
    fail("GIS 장면이 바뀌었습니다. build_cameras.py를 다시 실행해 주세요.");
  }
  for (const key of ["source_crs", "metric_crs", "origin", "origin_lonlat", "units", "ground_axes", "height_axis"]) {
    if (JSON.stringify(data.frame?.[key]) !== JSON.stringify(site.frame?.[key])) fail(`GIS 좌표 기준이 다릅니다 (${key}).`);
  }
  if (data.frame?.metric_crs !== "EPSG:5186" || data.frame.units !== "m"
      || !pair(data.frame.origin)) fail("미터 좌표 기준이 없습니다.");
  if (typeof data.source?.path !== "string" || !/^[a-f0-9]{64}$/.test(data.source?.sha256)) fail("CCTV 출처가 없습니다.");
  if (!Array.isArray(data.cameras)) fail("CCTV 지점 목록이 없습니다.");
  const ids = new Set();
  for (const camera of data.cameras) {
    if (typeof camera?.id !== "string" || !camera.id.trim() || ids.has(camera.id)) fail("지점 ID가 비어 있거나 중복입니다.");
    ids.add(camera.id);
    if (!pair(camera.position) || !pair(camera.lonlat)
        || Math.abs(camera.lonlat[0]) > 180 || Math.abs(camera.lonlat[1]) > 90) fail("지점 좌표가 잘못됐습니다.");
    const team = camera.source_feature_index === null || camera.source_path !== undefined
      || camera.team_source_feature_index !== undefined || camera.source_sha256 !== undefined;
    if ((team ? !hasTeamCameraSource(camera, data.team_source)
      : !Number.isSafeInteger(camera.source_feature_index) || camera.source_feature_index < 0)
        || typeof camera.label !== "string" || !camera.label.trim()) fail("지점의 원본 행·주소 또는 팀 출처가 없습니다.");
    if (camera.position_status !== "GIS_POSITION_UNVERIFIED") fail("지원하지 않는 위치 확인 상태입니다.");
    // 이 자료형은 미확인 GIS 지점만 받는다. 새 확정값 연결은 검토 후 별도로 추가한다.
    if (["height_m", "heading_deg", "tilt_deg", "horizontal_fov_deg"].some((key) => camera[key] !== null)) {
      fail("미확인 지점에 실제 촬영값이 섞여 있습니다.");
    }
  }
  return data.cameras;
}

/** 도로에서 계산한 가상 위치·방향과 광학 시험값만 사용한다. 원본 CCTV를 덮지 않는다. */
export function trialSettings(direction) {
  if (!pair(direction?.position) || !Number.isFinite(direction.heading_deg)
      || direction.heading_deg < 0 || direction.heading_deg >= 360) fail("가상 도로 시점이 잘못됐습니다.");
  return { ...TRIAL_OPTICS, position: direction.position.slice(), heading_deg: direction.heading_deg };
}
