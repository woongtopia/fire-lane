/* scene3d/core/events.js — 기계가 읽는 사건 로그(key=value 한 줄에 한 사건)
   ════════════════════════════════════════════════════════════
   화면 문구와 분리한다. 사람이 읽는 이유는 result.reasons[].message 에 있고,
   로그에는 사건 이름과 진단 값(상태·오류 코드·필드 경로·모드·버전)만 남긴다.

   ★ 아래 FIELDS 에 있는 키만 줄에 남긴다. 장면 JSON, 좌표, URL, 화면 문구,
     오류 메시지 본문, 자격증명은 넣지 않는다. 목록 밖 키는 버린다.
     버전은 해당 계약 이름/숫자 버전(선택적 -draft)만 남긴다. 계약의 실행 허용 정책은 바꾸지 않는다.
   ★ 줄은 ASCII 로만 쓴다. 비ASCII 값은 \uXXXX 로 적어 cp949 콘솔에서도 깨지지
     않게 한다. 공백·따옴표·= 가 든 값은 JSON 문자열로 감싼다.
   ★ 출력 실패는 삼킨다. 로그 때문에 장면 로드·준비 판정이 멈추지 않는다.
   ★ 콘솔 호출은 consoleSink 한 곳뿐이다. 다른 모듈은 createEventLog 로 만든
     로거를 주입받아 emit 만 부른다.

   새 사건은 EVENT 에 한 줄을 더한다. 추가·선택·이동·회전·삭제·되돌리기가 같은 형식을 쓴다.
   ════════════════════════════════════════════════════════════ */
import { isSafeId } from "./scene-package.js";

export const EVENT = Object.freeze({
  REQUEST_REJECTED: "request_rejected",
  SCENE_LOAD_STARTED: "scene_load_started",
  CONTRACT_LOAD_FAILED: "contract_load_failed",
  SCENE_LOAD_FAILED: "scene_load_failed",
  INPUT_INVALID: "input_invalid",
  MODE_MISMATCH: "mode_mismatch",
  MODEL_LOAD_FAILED: "model_load_failed",
  VIEW_FAILED: "view_failed",
  EDIT_READY: "edit_ready",
  POLICY_UNAVAILABLE: "policy_unavailable",
  PLACEMENT_REQUESTED: "placement_requested",
  PLACEMENT_REJECTED: "placement_rejected",
  PLACEMENT_COMMITTED: "placement_committed",
  VIEW_STATE_DIVERGED: "view_state_diverged",
  VEHICLE_SELECTED: "vehicle_selected",
  SELECTION_CLEARED: "selection_cleared",
  SELECTION_REJECTED: "selection_rejected",
  VEHICLE_MOVED: "vehicle_moved",
  MOVE_REJECTED: "move_rejected",
  VEHICLE_ROTATED: "vehicle_rotated",
  ROTATE_REJECTED: "rotate_rejected",
  DELETE_REQUESTED: "delete_requested",
  VEHICLE_DELETED: "vehicle_deleted",
  DELETE_REJECTED: "delete_rejected",
  UNDO_REQUESTED: "undo_requested",
  EDIT_UNDONE: "edit_undone",
  UNDO_REJECTED: "undo_rejected",
  UNEXPECTED_ERROR: "unexpected_error",
});

/** 줄에 남길 수 있는 키와 순서. */
export const FIELDS = Object.freeze([
  "mode", "state", "code", "cause", "path", "scene_path", "scene_id", "source_kind",
  "contract_version", "policy_version", "model_kind", "placement_id", "area_id", "against_id",
  "http_status", "operation", "phase", "check", "error",
]);

/**
 * 장면 파일에서 온 식별 값(장면·구역·객체 ID)을 로그에 남길 때 쓴다.
 * 경로 구간과 같은 허용 문자(영문·숫자·_·-·.)일 때만 값을, 아니면 undefined 를 돌려
 * URL·좌표·자유 문장이 로그로 새지 않게 한다.
 */
export const safeLogId = (v) => (isSafeId(v) ? v : undefined);

const KNOWN = new Set(Object.values(EVENT));
const PLAIN = /^[A-Za-z0-9._:/[\]-]+$/;
const VERSION_PREFIX = Object.freeze({ contract_version: "scene-package/", policy_version: "placement-policy/" });
const VERSION_NUMBER = /^[0-9]+(?:\.[0-9]+)*(?:-draft)?/;

/** 현재 두 계약의 버전 표기만 로그에 남긴다. URL·쿼리·자유 문장은 값 전체를 버린다. */
function safeLogVersion(value, prefix) {
  if (typeof value !== "string" || !value.startsWith(prefix)) return undefined;
  const version = value.slice(prefix.length);
  // 전체 일치로 확인한다. 정규식 $ 만 쓰면 마지막 줄바꿈 앞에서도 일치할 수 있다.
  return VERSION_NUMBER.exec(version)?.[0] === version ? value : undefined;
}

const BACKSLASH = String.fromCharCode(92);

/** 0x7E 를 넘는 코드 단위(DEL·한글·서로게이트 등)를 JSON 유니코드 이스케이프(역슬래시 u 네 자리)로 적는다. */
function asciiOnly(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    out += code > 0x7e ? `${BACKSLASH}u${code.toString(16).padStart(4, "0")}` : text[i];
  }
  return out;
}

/** 문자열·유한한 숫자·참거짓만 받는다. 배열·객체 등은 null 을 돌려 키째 버린다. */
function formatValue(value) {
  if (typeof value === "number" ? !Number.isFinite(value) : !["string", "boolean"].includes(typeof value)) return null;
  const text = String(value);
  if (text === "") return null;
  if (PLAIN.test(text)) return text;
  return asciiOnly(JSON.stringify(text));
}

/** 사건 한 줄. 등록하지 않은 사건 이름이면 예외를 던진다(emit 이 삼킨다). */
export function formatEvent(event, fields = {}) {
  if (!KNOWN.has(event)) throw new Error(`등록하지 않은 사건: ${event}`);
  const parts = [`event=${event}`];
  for (const key of FIELDS) {
    const value = VERSION_PREFIX[key] ? safeLogVersion(fields[key], VERSION_PREFIX[key]) : fields[key];
    const text = formatValue(value);
    if (text !== null) parts.push(`${key}=${text}`);
  }
  return parts.join(" ");
}

/** sink(line) 으로 한 줄씩 내보내는 로거. sink 가 실패해도 예외를 밖으로 내지 않는다. */
export function createEventLog(sink) {
  return Object.freeze({
    emit(event, fields) {
      try {
        sink(formatEvent(event, fields));
      } catch {
        // 로그 실패는 본 작업을 멈추지 않는다.
      }
    },
  });
}

export const silentLog = createEventLog(() => {});

/** 브라우저 콘솔 출력. scene3d 안에서 콘솔을 직접 부르는 곳은 여기뿐이다. */
export const consoleSink = (line) => console.info(line);

/** 오류 객체의 종류 이름만 남긴다. 메시지 본문은 URL·값을 담을 수 있어 넣지 않는다. */
export const errorName = (e) =>
  (e && typeof e.name === "string" && /^[A-Za-z]+$/.test(e.name) ? e.name : "unknown");
