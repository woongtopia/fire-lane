/* 보기 전용 현재 화면. 기존 RGB 촬영만 사용하며 사진 등록·분석·저장은 호출하지 않는다. */
import { captureCameraRegistration, isVirtualCctvId } from '../cctv/camera-registration.js';
import { captureCctvFrame, createCctvFrameSession } from '../cctv/capture-frame.js';

export function createLiveCameraCapture({ THREE, view, display, cameraData, cameraOptions,
  faultSimulation, getWeather, renderFrame = captureCctvFrame,
  createFrameSession = createCctvFrameSession, now = () => new Date().toISOString() }) {
  return async (cameraId, {isCurrent = () => true} = {}) => {
    let siteId;
    if (isVirtualCctvId(cameraId)) {
      siteId = cameraId;
    } else {
      const matches = cameraData.cameras.filter(camera => camera.source_properties?.cctv_site_id === cameraId);
      if (matches.length !== 1) throw new Error('요청한 CCTV를 현재 3D 장면에서 확인할 수 없습니다.');
      siteId = matches[0].id;
      const registration = captureCameraRegistration({siteId}, cameraData);
      if (registration.registration_reason) throw new Error(registration.registration_reason);
    }
    const options = [...cameraOptions.values()].filter(option => option.camera.id === siteId);
    if (!options.length) throw new Error('요청한 CCTV의 촬영 방향이 현재 3D 장면에 없습니다.');
    const ids = options.map(option => option.direction.id);
    if (ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) {
      throw new Error('CCTV 촬영 방향이 없거나 중복되어 현재 화면을 보낼 수 없습니다.');
    }
    const weather = structuredClone(getWeather());
    const frameSession = createFrameSession();
    try {
      const frames = [];
      for (const {direction} of options) {
        if (!isCurrent()) throw new Error('장면이나 촬영 상태가 바뀌어 현재 화면을 다시 준비합니다.');
        const selection = display.getCapture(siteId, direction.id);
        const fault = structuredClone(faultSimulation.get(siteId, direction.id));
        if (!fault?.image_available) throw new Error(fault?.reason || 'CCTV의 현재 영상을 확인할 수 없습니다.');
        const capturedAt = now();
        const frame = await renderFrame({THREE, renderer:view.renderer, scene:view.scene,
          camera:selection.camera, includeRoadMask:false, faultSimulation:fault, weather,
          captureSession:frameSession});
        if (!isCurrent()) throw new Error('장면이나 촬영 상태가 바뀌어 현재 화면을 다시 준비합니다.');
        frames.push({direction_id:direction.id, captured_at:capturedAt, image:frame.blob});
      }
      return frames;
    } finally {
      frameSession.dispose();
    }
  };
}
