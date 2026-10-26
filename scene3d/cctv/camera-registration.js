/* 촬영 순간의 등록 GCTV와 GIS 지점 ID를 연결한다. 표시 번호·가상 설치 번호로 ID를 만들지 않는다. */
export const REGISTERED_GCTV_ONLY = "등록 GCTV만 공통 API로 보낼 수 있음";
const MISSING_REGISTRATION = "촬영 사진의 GIS CCTV ID를 확인할 수 없습니다. 등록 GCTV 자료를 확인한 뒤 다시 촬영하세요.";
export const isGisCctvId = value => typeof value === "string" && /^CCTV-[a-f0-9]{32}$/.test(value);
const virtual = camera => camera?.position_status === "USER_PLACED_VIRTUAL"
  || camera?.installation?.kind === "USER_PLACED_VIRTUAL";
const matchesSource = (id, index) => Number.isSafeInteger(index) && index >= 0 && id === `gis-cctv-site-${index}`;

/** 실패는 로컬 촬영을 막지 않는다. 등록 불가 이유를 같은 촬영 JSON에 보존한다. */
export function captureCameraRegistration(selection, cameraData) {
  const unavailable = reason => ({cctv_site_id:null, source_feature_index:null, registration_reason:reason});
  if (virtual(selection)) return unavailable(REGISTERED_GCTV_ONLY);
  const cameras = cameraData?.cameras;
  if (!Array.isArray(cameras)) return unavailable(MISSING_REGISTRATION);
  const matches = cameras.filter(camera => camera?.id === selection?.siteId);
  if (matches.length !== 1) return unavailable(MISSING_REGISTRATION);
  const camera = matches[0], id = camera.source_properties?.cctv_site_id;
  if (virtual(camera)) return unavailable(REGISTERED_GCTV_ONLY);
  if (!matchesSource(camera.id, camera.source_feature_index) || !isGisCctvId(id)
      || cameras.filter(item => item?.source_properties?.cctv_site_id === id).length !== 1) {
    return unavailable(MISSING_REGISTRATION);
  }
  return {cctv_site_id:id, source_feature_index:camera.source_feature_index, registration_reason:null};
}

/** 이미지와 함께 고정한 등록 정보만 사용한다. 나중에 선택한 카메라로 과거 사진을 다시 묶지 않는다. */
export function getCaptureRegistrationError(camera) {
  if (virtual(camera)) return REGISTERED_GCTV_ONLY;
  if (!isGisCctvId(camera?.cctv_site_id) || !matchesSource(camera?.site_id, camera?.source_feature_index)
      || camera.registration_reason) return MISSING_REGISTRATION;
  return null;
}
