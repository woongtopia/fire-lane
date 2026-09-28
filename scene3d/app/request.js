/* scene3d/app/request.js — 주소의 mode·scene 해석
   ════════════════════════════════════════════════════════════
   ?mode=fixture|real&scene=<scene3d 기준 상대 경로> 를 읽는다. 모드를 명시해서
   고르게 하고, 장면 경로는 허용 문자 구간만 받는다(core/scene-package.js).
   준비 판정은 core/readiness.js, 화면 문구는 app/status-text.js 가 맡는다.
   ════════════════════════════════════════════════════════════ */
import { EVENT, silentLog } from "../core/events.js";
import { MODE } from "../core/readiness.js";
import { isSafeRelativePath } from "../core/scene-package.js";

export const DEFAULT_FIXTURE = "fixtures/synthetic-straight-road.scene.json";

export const REQUEST_ERROR = Object.freeze({
  MODE_NOT_SELECTED: "MODE_NOT_SELECTED",
  UNKNOWN_MODE: "UNKNOWN_MODE",
  SCENE_NOT_GIVEN: "SCENE_NOT_GIVEN",
  SCENE_PATH_REJECTED: "SCENE_PATH_REJECTED",
});

export function readRequest(search) {
  const q = new URLSearchParams(search);
  const mode = q.get("mode");
  if (mode === null || mode === "") {
    return { ok: false, code: REQUEST_ERROR.MODE_NOT_SELECTED, message: "모드를 고르지 않았다. 합성 시험 모드와 실제 자료 모드 중 하나를 연다" };
  }
  if (!Object.hasOwn(MODE, mode)) {
    return { ok: false, code: REQUEST_ERROR.UNKNOWN_MODE, message: `알 수 없는 모드다: ${mode} (fixture 또는 real)` };
  }
  let scene = q.get("scene");
  if (scene === null || scene === "") {
    if (mode === "real") {
      return { ok: false, mode, code: REQUEST_ERROR.SCENE_NOT_GIVEN,
        message: "실제 장면 파일을 지정하지 않았다. 실제 장면을 인계받은 뒤 ?mode=real&scene=<경로>로 연다" };
    }
    scene = DEFAULT_FIXTURE;
  }
  if (!isSafeRelativePath(scene) || !scene.endsWith(".json")) {
    return { ok: false, mode, code: REQUEST_ERROR.SCENE_PATH_REJECTED,
      message: `장면 경로는 scene3d 기준 상대 경로의 .json 파일이어야 한다: ${scene}` };
  }
  return { ok: true, mode, scenePath: scene };
}

/**
 * 거부한 요청의 사건 한 줄. 코드와 (알려진) 모드만 남긴다. 거부한 경로 원문은
 * 공격 문자열일 수 있어 로그에 넣지 않는다(화면 이유에만 보인다).
 */
export function logRejectedRequest(request, log = silentLog) {
  log.emit(EVENT.REQUEST_REJECTED, { code: request.code, mode: Object.hasOwn(MODE, request.mode ?? "") ? request.mode : undefined });
}
