/* scene3d/core/readiness.js — 장면 불러오기와 편집 준비 판정
   ════════════════════════════════════════════════════════════
   순서: 계약 → 장면 파일 → 입력 검증 → 모드 대조 → 모델 준비 → 준비됨.
   앞 단계가 통과하지 못하면 뒤 단계를 건너뛰고 편집을 막는다. 그 뒤 앱이
   3D 화면을 만든 결과를 settleView 로 넘겨 최종 상태를 정한다.
   주소 해석은 app/request.js, 화면 문구는 app/status-text.js 가 맡는다.

   ★ 편집 가능(editable)은 READY 하나뿐이다. 다른 상태에서 편집을 여는
     경로를 두지 않는다.
   ★ 모델 파일 로드 실패를 상자 모형으로 대체하지 않는다. 상자는 장면이
     처음부터 합성 시험용(SYNTHETIC_FIXTURE)으로 선언한 경우에만 쓴다.
   ★ CCTV 광학값이 없으면 고정 시점만 미준비로 표시하고 편집 준비는 막지
     않는다(PLAN #21). 합성 장면의 준비됨은 실제 장면 검증이 아니다.
   ★ fetch·모델 로더·사건 로거는 인자로 받는다. 이 모듈은 브라우저·Three.js
     없이 돈다. 편집을 막는 이유 하나마다 사건 한 줄을 남긴다(core/events.js).
   ════════════════════════════════════════════════════════════ */
import { EVENT, errorName, safeLogId, silentLog } from "./events.js";
import {
  SOURCE_KIND, isSafeRelativePath, parseScenePackageText, readContract, validateScenePackage,
} from "./scene-package.js";

export const STATE = Object.freeze({
  LOADING: "LOADING",
  SCENE_LOAD_FAILED: "SCENE_LOAD_FAILED",
  UNSUPPORTED_VERSION: "UNSUPPORTED_VERSION",
  MODE_MISMATCH: "MODE_MISMATCH",
  REQUIRED_INPUT_MISSING: "REQUIRED_INPUT_MISSING",
  MODEL_LOAD_FAILED: "MODEL_LOAD_FAILED",
  VIEW_FAILED: "VIEW_FAILED",
  READY: "READY",
});

/** 앱에서 고르는 모드와 장면이 선언해야 하는 종류. */
export const MODE = Object.freeze({ fixture: SOURCE_KIND.SYNTHETIC, real: SOURCE_KIND.REAL });

export const LOAD_ERROR = Object.freeze({
  CONTRACT_LOAD_FAILED: "CONTRACT_LOAD_FAILED",
  SCENE_FETCH_FAILED: "SCENE_FETCH_FAILED",
  MODE_MISMATCH: "MODE_MISMATCH",
  MODEL_LOAD_FAILED: "MODEL_LOAD_FAILED",
  VIEW_FAILED: "VIEW_FAILED",
  UNEXPECTED: "UNEXPECTED_ERROR",
});

function result(state, fields) {
  return {
    state,
    editable: state === STATE.READY,
    mode: fields.mode,
    reasons: fields.reasons ?? [],
    notices: fields.notices ?? [],
    values: fields.values ?? [],
    camera: fields.camera ?? { status: "NOT_READY", testValues: false, reason: "장면을 읽지 못했다", items: [] },
    sceneInfo: fields.sceneInfo ?? null,
    contract: fields.contract ? { version: fields.contract.version, status: fields.contract.status } : null,
    // 화면에 그릴 장면. 입력 검증을 통과하고 모드가 맞을 때만 넘긴다.
    scene: fields.scene ?? null,
  };
}

const failure = (code, message, path = "") => [{ code, path, message }];
const errorText = (e) => (e && typeof e.message === "string" ? e.message : String(e));
const httpStatus = (e) => (e && Number.isInteger(e.status) ? e.status : undefined);

/**
 * 결과에서 로그에 남길 식별 값. 입력에서 온 값은 검증된 형식일 때만 남긴다.
 * 장면 ID 는 경로 구간과 같은 허용 문자(영문·숫자·_·-·.)일 때만, 장면 종류는 코드가
 * 아는 값일 때만 남긴다. URL·좌표·자유 문장이 로그로 새지 않게 한다.
 */
const KINDS = new Set(Object.values(SOURCE_KIND));
function ids(r) {
  return {
    mode: r.mode,
    scene_id: safeLogId(r.sceneInfo?.scene_id),
    source_kind: KINDS.has(r.sceneInfo?.source_kind) ? r.sceneInfo.source_kind : undefined,
    contract_version: r.contract?.version,
  };
}

/**
 * 편집을 막는 이유마다 한 줄. 첫 줄의 사건 이름은 상태가 정한다.
 * 장면 식별 값은 첫 줄에만 둔다. 이유가 많아도 줄마다 되풀이하지 않는다.
 */
function logBlocked(log, r, event) {
  r.reasons.forEach((reason, i) => {
    const head = i === 0 ? ids(r) : { mode: r.mode };
    log.emit(i === 0 ? event : EVENT.INPUT_INVALID, { ...head, state: r.state, code: reason.code, path: reason.path });
  });
}

/**
 * 장면을 불러와 편집 준비 상태를 정한다.
 * deps.fetchContract() → 계약 JSON 객체
 * deps.fetchText(url)  → 장면 파일 문자열. 실패 시 status 가 있으면 로그에 남긴다
 * deps.loadModel(model, sceneUrl) → { ok: true } 일 때만 모델 준비로 본다
 * deps.log             → core/events.js 의 로거. 기본은 아무것도 남기지 않는다
 * deps.scenePath       → 로그에 남길 scene3d 기준 경로(허용 문자일 때만)
 */
export async function loadScene({ mode, sceneUrl, scenePath, fetchContract, fetchText, loadModel, log = silentLog }) {
  if (!Object.hasOwn(MODE, mode)) {
    throw new Error(`알 수 없는 모드: ${mode}. 주소 해석(app/request.js)을 먼저 거친다`);
  }
  const expected = MODE[mode];
  log.emit(EVENT.SCENE_LOAD_STARTED, { mode, scene_path: isSafeRelativePath(scenePath) ? scenePath : undefined });

  let contract;
  try {
    const read = readContract(await fetchContract());
    if (!read.ok) {
      const r = result(STATE.SCENE_LOAD_FAILED, { mode, reasons: failure(LOAD_ERROR.CONTRACT_LOAD_FAILED, `계약 파일을 쓸 수 없다: ${read.message}`) });
      log.emit(EVENT.CONTRACT_LOAD_FAILED, { mode, state: r.state, code: LOAD_ERROR.CONTRACT_LOAD_FAILED, cause: "CONTRACT_INVALID" });
      return r;
    }
    contract = read.contract;
  } catch (e) {
    const r = result(STATE.SCENE_LOAD_FAILED, { mode, reasons: failure(LOAD_ERROR.CONTRACT_LOAD_FAILED, `계약 파일을 읽지 못했다: ${errorText(e)}`) });
    log.emit(EVENT.CONTRACT_LOAD_FAILED, { mode, state: r.state, code: LOAD_ERROR.CONTRACT_LOAD_FAILED,
      cause: "CONTRACT_UNREADABLE", http_status: httpStatus(e), error: errorName(e) });
    return r;
  }

  let text;
  try {
    text = await fetchText(sceneUrl);
  } catch (e) {
    const r = result(STATE.SCENE_LOAD_FAILED, { mode, contract, reasons: failure(LOAD_ERROR.SCENE_FETCH_FAILED, `장면 파일을 읽지 못했다: ${errorText(e)}`) });
    log.emit(EVENT.SCENE_LOAD_FAILED, { ...ids(r), state: r.state, code: LOAD_ERROR.SCENE_FETCH_FAILED,
      http_status: httpStatus(e), error: errorName(e) });
    return r;
  }
  const parsed = parseScenePackageText(text);
  if (!parsed.ok) {
    const r = result(STATE.SCENE_LOAD_FAILED, { mode, contract, reasons: failure(parsed.code, parsed.message) });
    log.emit(EVENT.SCENE_LOAD_FAILED, { ...ids(r), state: r.state, code: parsed.code });
    return r;
  }

  const pkg = parsed.pkg;
  const v = validateScenePackage(pkg, contract);
  const sceneInfo = v.verdict === "UNSUPPORTED_VERSION" || pkg === null || typeof pkg !== "object" ? null : {
    scene_id: pkg.scene_id ?? null,
    scene_version: pkg.scene_version ?? null,
    source_kind: pkg.source_kind ?? null,
    package_version: pkg.package_version ?? null,
  };
  const common = { mode, contract, notices: v.notices, values: v.values, camera: v.camera, sceneInfo };

  if (v.verdict === "UNSUPPORTED_VERSION") {
    // 받은 버전 원값은 남기지 않는다. 코드·경로와 계약 버전으로 진단한다.
    const r = result(STATE.UNSUPPORTED_VERSION, { ...common, reasons: v.issues });
    logBlocked(log, r, EVENT.INPUT_INVALID);
    return r;
  }
  if (v.sourceKind && v.sourceKind !== expected) {
    const mismatch = failure(LOAD_ERROR.MODE_MISMATCH,
      `선택한 모드(${mode})는 ${expected} 장면을 받는데 이 장면은 ${v.sourceKind}다`, "source_kind");
    const r = result(STATE.MODE_MISMATCH, { ...common, reasons: [...mismatch, ...v.issues] });
    logBlocked(log, r, EVENT.MODE_MISMATCH);
    return r;
  }
  if (v.verdict !== "VALID") {
    const r = result(STATE.REQUIRED_INPUT_MISSING, { ...common, reasons: v.issues });
    logBlocked(log, r, EVENT.INPUT_INVALID);
    return r;
  }

  let model;
  try {
    model = await loadModel(pkg.vehicle_asset.model, sceneUrl);
  } catch (e) {
    model = { ok: false, code: "LOADER_THREW", message: errorText(e), error: errorName(e) };
  }
  if (!model || model.ok !== true) {
    const message = model && typeof model.message === "string" ? model.message : "모델 로더가 성공 결과를 돌려주지 않았다";
    const r = result(STATE.MODEL_LOAD_FAILED, { ...common, scene: pkg,
      reasons: failure(LOAD_ERROR.MODEL_LOAD_FAILED, `차량 모델을 준비하지 못했다: ${message}`, "vehicle_asset.model") });
    log.emit(EVENT.MODEL_LOAD_FAILED, { ...ids(r), state: r.state, code: LOAD_ERROR.MODEL_LOAD_FAILED,
      path: "vehicle_asset.model", model_kind: pkg.vehicle_asset.model.kind,
      cause: model && typeof model.code === "string" ? model.code : "LOADER_NO_RESULT", error: model?.error });
    return r;
  }
  return result(STATE.READY, { ...common, scene: pkg });
}

/**
 * 3D 화면을 만들지 못했을 때의 결과. 준비됨이었으면 VIEW_FAILED 로 바꿔 편집을 막고,
 * 이미 막힌 상태면 그 상태를 두고 이유만 더한다. 입력 결과 객체는 고치지 않는다.
 */
export function withViewFailure(r, message) {
  const reason = { code: LOAD_ERROR.VIEW_FAILED, path: "", message: `3D 화면을 만들지 못했다: ${message}` };
  const state = r.state === STATE.READY ? STATE.VIEW_FAILED : r.state;
  return { ...r, state, editable: false, reasons: [...r.reasons, reason] };
}

/**
 * 앱이 3D 화면을 만든 결과로 최종 상태를 정한다. viewError 는 null 또는 오류 객체다.
 * 화면 생성에 실패하면 view_failed, 편집할 수 있으면 edit_ready 를 남긴다.
 */
export function settleView(r, viewError, log = silentLog) {
  if (viewError !== null && viewError !== undefined) {
    const next = withViewFailure(r, errorText(viewError));
    log.emit(EVENT.VIEW_FAILED, { ...ids(r), state: next.state, code: LOAD_ERROR.VIEW_FAILED, error: errorName(viewError) });
    return next;
  }
  if (r.editable) log.emit(EVENT.EDIT_READY, { ...ids(r), state: r.state });
  return r;
}

/** 예상하지 못한 예외. 화면이 "불러오는 중"에 남지 않게 실패 결과로 바꾼다. */
export function unexpectedFailure(mode, e, log = silentLog) {
  const r = result(STATE.SCENE_LOAD_FAILED, { mode,
    reasons: failure(LOAD_ERROR.UNEXPECTED, `예상하지 못한 오류로 장면을 열지 못했다: ${errorText(e)}`) });
  log.emit(EVENT.UNEXPECTED_ERROR, { mode: Object.hasOwn(MODE, mode ?? "") ? mode : undefined,
    state: r.state, code: LOAD_ERROR.UNEXPECTED, error: errorName(e) });
  return r;
}

export const loadingResult = (mode) => result(STATE.LOADING, { mode, camera: { status: "NOT_READY", testValues: false, reason: "장면을 불러오는 중", items: [] } });
