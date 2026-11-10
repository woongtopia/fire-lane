/* 서버에 저장한 배치에만 가상 CCTV 사진을 연결한다. 화면 이동·선택은 배치 변경이 아니다. */
import { normalizeAnalysisApiBase } from '../cctv/analysis-api.js';
import { virtualCameraRegistration, findVirtualCameraRoad } from '../cctv/virtual-camera-registration.js';
import { REGISTERED_GCTV_ONLY, UNREGISTERED_VIRTUAL_CAMERA } from '../cctv/camera-registration.js';
import { scenarioSceneContent } from './scenario-session.js';

export const SAVE_VIRTUAL_SCENE = REGISTERED_GCTV_ONLY;

export function createVirtualCameraSession({ site, getState, getApiBase }) {
  let saved = null;
  return {
    setScenario(id, document, registration = null) {
      saved = null;
      if (!id || !document) return;
      const apiBase = normalizeAnalysisApiBase(getApiBase());
      const ids = registration?.camera_ids;
      const known = new Set(document.virtual_cameras.map(camera => camera.id));
      // 이 목록은 API 응답 확인에서 별도로 전달한다. 저장 파일의 자체 선언은 사용하지 않는다.
      const confirmed = registration?.scenario_id === id && registration.api_base === apiBase
        && Array.isArray(ids) && ids.every(cameraId => known.has(cameraId)) && new Set(ids).size === ids.length;
      saved = { id, content: scenarioSceneContent(document), apiBase,
        cameraIds: new Set(confirmed ? ids : []) };
    },
    capture(record) {
      const current = getState();
      if (!record || !current.virtual_cameras.some(item => JSON.stringify(item) === JSON.stringify(record))
          || !saved || saved.content !== scenarioSceneContent(current)) return { error: SAVE_VIRTUAL_SCENE };
      const apiInput = getApiBase();
      let apiBase;
      // 등록 확인 실패는 촬영 정보로 남긴다. 로컬 저장과 서버 전송의 차단은 촬영 모드가 구분한다.
      try { apiBase = normalizeAnalysisApiBase(apiInput); }
      catch { return { error: SAVE_VIRTUAL_SCENE }; }
      if (saved.apiBase !== apiBase) return { error: SAVE_VIRTUAL_SCENE };
      if (!saved.cameraIds.has(record.id)) return { error: UNREGISTERED_VIRTUAL_CAMERA };
      const camera = virtualCameraRegistration(record, site);
      const road = findVirtualCameraRoad(record, site.roads);
      return { scenario_id: saved.id, api_base: saved.apiBase, ...camera,
        road_reason: road.reason ?? null };
    },
  };
}
