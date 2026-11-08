/* 서버에 저장한 배치에만 가상 CCTV 사진을 연결한다. 화면 이동·선택은 배치 변경이 아니다. */
import { normalizeAnalysisApiBase } from '../cctv/analysis-api.js';
import { virtualCameraRegistration, findVirtualCameraRoad } from '../cctv/virtual-camera-registration.js';
import { REGISTERED_GCTV_ONLY } from '../cctv/camera-registration.js';
import { scenarioSceneContent } from './scenario-session.js';

export const SAVE_VIRTUAL_SCENE = REGISTERED_GCTV_ONLY;

export function createVirtualCameraSession({ site, getState, getApiBase }) {
  let saved = null;
  return {
    setScenario(id, document) {
      saved = id && document ? { id, content: scenarioSceneContent(document),
        apiBase: normalizeAnalysisApiBase(getApiBase()) } : null;
    },
    capture(record) {
      const current = getState();
      if (!record || !current.virtual_cameras.some(item => JSON.stringify(item) === JSON.stringify(record))
          || !saved || saved.content !== scenarioSceneContent(current)
          || saved.apiBase !== normalizeAnalysisApiBase(getApiBase())) return { error: SAVE_VIRTUAL_SCENE };
      const camera = virtualCameraRegistration(record, site);
      const road = findVirtualCameraRoad(record, site.roads);
      return { scenario_id: saved.id, api_base: saved.apiBase, ...camera,
        road_reason: road.reason ?? null };
    },
  };
}
