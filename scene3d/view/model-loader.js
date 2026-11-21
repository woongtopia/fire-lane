/* scene3d/view/model-loader.js — 주차 차량 모델 준비 확인
   ════════════════════════════════════════════════════════════
   core/readiness.js 의 loadModel 로 넘긴다. { ok: true } 일 때만 준비로 본다.

   ★ 실패를 상자 모형으로 대체하지 않는다. primitive_box 는 장면이 처음부터
     합성 시험용으로 선언한 경우이며, 장면 종류 검사는 core 가 먼저 한다.
   ★ GLTFLoader 는 gltf 일 때만 불러온다. Three.js CDN 에 닿지 못하면
     그 사실을 실패 이유로 돌려준다. 불러오는 함수는 시험에서 바꿔 끼운다.
   ════════════════════════════════════════════════════════════ */
import { errorName } from "../core/events.js";
import { MODEL_KIND } from "../core/scene-package.js";

const importGltfLoader = () => import("three/addons/loaders/GLTFLoader.js");

/** 실패 원인 코드. 화면 문구(message)와 따로 사건 로그의 cause 로 남는다. */
export const MODEL_FAILURE = Object.freeze({
  UNSUPPORTED_KIND: "UNSUPPORTED_MODEL_KIND",
  URI_UNRESOLVED: "MODEL_URI_UNRESOLVED",
  LOADER_UNAVAILABLE: "LOADER_IMPORT_FAILED",
  FETCH_FAILED: "MODEL_FETCH_FAILED",
});

export async function loadVehicleModel(model, sceneUrl, { importLoader = importGltfLoader } = {}) {
  if (model.kind === MODEL_KIND.BOX) return { ok: true, kind: MODEL_KIND.BOX };
  if (model.kind !== MODEL_KIND.GLTF) {
    return { ok: false, code: MODEL_FAILURE.UNSUPPORTED_KIND, message: `처리할 수 없는 모델 종류다: ${model.kind}` };
  }
  let url;
  try {
    url = new URL(model.uri, sceneUrl).href;
  } catch (e) {
    return { ok: false, code: MODEL_FAILURE.URI_UNRESOLVED, error: errorName(e),
      message: `모델 파일 경로를 해석하지 못했다: ${model.uri} (${e.message})` };
  }
  let GLTFLoader;
  try {
    ({ GLTFLoader } = await importLoader());
  } catch (e) {
    return { ok: false, code: MODEL_FAILURE.LOADER_UNAVAILABLE, error: errorName(e),
      message: `모델 로더를 불러오지 못했다(Three.js CDN 연결 확인): ${e.message}` };
  }
  try {
    const gltf = await new GLTFLoader().loadAsync(url);
    return { ok: true, kind: MODEL_KIND.GLTF, gltf };
  } catch (e) {
    return { ok: false, code: MODEL_FAILURE.FETCH_FAILED, error: errorName(e),
      message: `모델 파일을 읽지 못했다: ${model.uri} (${e?.message ?? e})` };
  }
}
