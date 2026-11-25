/* 촬영 순간의 등록 GCTV와 GIS 지점 ID를 연결한다. 표시 번호·가상 설치 번호로 ID를 만들지 않는다. */
import { hasTeamCameraSource } from "./review-data.js";
export const REGISTERED_GCTV_ONLY = "가상 CCTV를 등록하려면 현재 장면을 서버에 저장하거나 서버 시나리오를 불러온 뒤 촬영하세요.";
export const UNREGISTERED_VIRTUAL_CAMERA = "이 가상 CCTV는 서버 등록 목록에서 확인되지 않았습니다. 현재 장면을 서버에 새로 저장한 뒤 다시 촬영하세요.";
const MISSING_REGISTRATION = "촬영 사진의 GIS CCTV ID를 확인할 수 없습니다. 등록 GCTV 자료를 확인한 뒤 다시 촬영하세요.";
export const isGisCctvId = value => typeof value === "string" && /^CCTV-[a-f0-9]{32}$/.test(value);
export const isVirtualCctvId = value => typeof value === "string"
  && /^virtual-cctv-[A-Za-z0-9_.-]{1,128}-[1-9][0-9]{0,5}$/.test(value);
const virtual = camera => camera?.position_status === "USER_PLACED_VIRTUAL"
  || camera?.installation?.kind === "USER_PLACED_VIRTUAL";
const matchesSource = (id, index) => Number.isSafeInteger(index) && index >= 0 && id === `gis-cctv-site-${index}`;

/** 실패는 로컬 촬영을 막지 않는다. 등록 불가 이유를 같은 촬영 JSON에 보존한다. */
export function captureCameraRegistration(selection, cameraData, virtualRegistration = null) {
  const unavailable = reason => ({cctv_site_id:null, source_feature_index:null, registration_reason:reason});
  if (virtual(selection)) {
    const result = { cctv_site_id: selection.siteId, source_feature_index: null, registration_reason: null,
      server_registration: virtualRegistration ? structuredClone(virtualRegistration) : null };
    const error = getCaptureRegistrationError({ site_id: selection.siteId, position_status: selection.position_status,
      installation: selection.installation, ...result });
    return error === REGISTERED_GCTV_ONLY || error === UNREGISTERED_VIRTUAL_CAMERA ? unavailable(error) : result;
  }
  const cameras = cameraData?.cameras;
  if (!Array.isArray(cameras)) return unavailable(MISSING_REGISTRATION);
  const matches = cameras.filter(camera => camera?.id === selection?.siteId);
  if (matches.length !== 1) return unavailable(MISSING_REGISTRATION);
  const camera = matches[0], id = camera.source_properties?.cctv_site_id;
  if (virtual(camera)) return unavailable(REGISTERED_GCTV_ONLY);
  const team = hasTeamCameraSource(camera, cameraData.team_source);
  if ((!team && !matchesSource(camera.id, camera.source_feature_index)) || !isGisCctvId(id)
      || cameras.filter(item => item?.source_properties?.cctv_site_id === id).length !== 1) {
    return unavailable(MISSING_REGISTRATION);
  }
  return {cctv_site_id:id, source_feature_index:camera.source_feature_index, registration_reason:null,
    ...(team ? {source_path:camera.source_path, source_sha256:camera.source_sha256,
      team_source_feature_index:camera.team_source_feature_index} : {})};
}

/** 이미지와 함께 고정한 등록 정보만 사용한다. 나중에 선택한 카메라로 과거 사진을 다시 묶지 않는다. */
export function getCaptureRegistrationError(camera) {
  if (virtual(camera)) {
    const saved = camera.server_registration;
    if (saved?.error === UNREGISTERED_VIRTUAL_CAMERA || camera.registration_reason === UNREGISTERED_VIRTUAL_CAMERA) {
      return UNREGISTERED_VIRTUAL_CAMERA;
    }
    if (!isVirtualCctvId(camera.site_id) || camera.cctv_site_id !== camera.site_id || camera.source_feature_index !== null
        || camera.registration_reason || saved?.camera_id !== camera.site_id
        || typeof saved.scenario_id !== 'string' || !/^scenario-[a-f0-9]+$/.test(saved.scenario_id)
        || typeof saved.api_base !== 'string' || !saved.api_base
        || !Number.isSafeInteger(saved.display_number) || saved.display_number < 1 || saved.display_number > 999999
        || !Number.isFinite(saved.longitude) || saved.longitude < -180 || saved.longitude > 180
        || !Number.isFinite(saved.latitude) || saved.latitude < -90 || saved.latitude > 90
        || !Number.isFinite(saved.heading_deg) || saved.heading_deg < 0 || saved.heading_deg >= 360) return REGISTERED_GCTV_ONLY;
    if (typeof saved.road_segment_id !== 'string' || !saved.road_segment_id.trim()) {
      return saved.road_reason || '가상 CCTV 촬영 방향에 연결할 도로를 확인하지 못했습니다. 위치·방향을 조정해 새 시나리오로 저장하세요.';
    }
    return null;
  }
  const team = hasTeamCameraSource({...camera, id:camera?.site_id,
    source_properties:{cctv_site_id:camera?.cctv_site_id}}, {path:camera?.source_path,sha256:camera?.source_sha256});
  if (!isGisCctvId(camera?.cctv_site_id) || (!team && !matchesSource(camera?.site_id, camera?.source_feature_index))
      || camera.registration_reason) return MISSING_REGISTRATION;
  return null;
}
