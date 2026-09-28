/* scene3d/app/status-text.js — 준비 상태를 한국어 화면 문구로 바꾸는 표현 계층
   ════════════════════════════════════════════════════════════
   core/readiness.js 의 결과를 받아 제목·설명 줄·목록 문구를 만든다. 판정을
   바꾸지 않고 DOM 도 만지지 않는다. 사건 로그 코드(core/events.js)와 섞지 않는다.
   ════════════════════════════════════════════════════════════ */
import {
  ADD_ERROR, DELETE_ERROR, DELETE_VIEW_CAUSE, EDIT_BLOCK, EDIT_FAULT, FAULT_BLOCK, MOVE_ERROR, MOVE_VIEW_CAUSE, PICK_CAUSE, PLACEMENT_BASIS, SELECT_CLEAR, SELECT_ERROR,
  TOOL, VEHICLE_PICK_CAUSE,
} from "../core/editor.js";
import { EDIT_KIND, UNDO_ERROR, UNDO_VIEW_CAUSE } from "../core/history.js";
import { CHECK, PLACEMENT_REASON } from "../core/placement.js";
import { STATE } from "../core/readiness.js";

const TITLE = Object.freeze({
  [STATE.LOADING]: "장면을 불러오는 중",
  [STATE.SCENE_LOAD_FAILED]: "장면을 불러오지 못함",
  [STATE.UNSUPPORTED_VERSION]: "지원하지 않는 장면 버전",
  [STATE.MODE_MISMATCH]: "선택한 모드와 장면 종류가 다름",
  [STATE.REQUIRED_INPUT_MISSING]: "편집 필수 입력 누락·오류",
  [STATE.MODEL_LOAD_FAILED]: "차량 모델 로드 실패",
  [STATE.VIEW_FAILED]: "3D 화면 생성 실패",
  [STATE.READY]: "편집 준비됨",
});

const MODE_LABEL = Object.freeze({
  fixture: "합성 시험 모드 — 실제 구간·치수가 아니다",
  real: "실제 자료 모드",
});

const STATUS_LABEL = Object.freeze({ ACTUAL: "실제", TEST: "시험", PENDING: "미정" });

const VIEW_LINE = Object.freeze({
  wait: "3D 화면: 준비 판정 뒤에 그린다",
  none: "3D 화면: 그리지 않음 — 입력 검증을 통과하고 모드가 맞는 장면만 그린다",
  pending: "3D 화면: 준비 중(Three.js 불러오는 중)",
  shown: "3D 화면: 표시됨(VE-B 전 임시 최소 뷰)",
  failed: "3D 화면: 만들지 못함 — 이유는 위 목록에 있다",
});

/** 거부한 요청 화면의 짧은 모드 표시. 장면을 읽기 전이라 합성·실제 설명을 붙이지 않는다. */
const REQUEST_MODE_LABEL = Object.freeze({ fixture: "합성 시험 모드", real: "실제 자료 모드" });

/** 모드 표시. 알 수 없는 모드면 빈 문자열. */
export const modeLabel = (mode) => MODE_LABEL[mode] ?? "";

/** 거부한 요청 화면의 모드 표시. 알 수 없는 모드면 빈 문자열. */
export const requestModeLabel = (mode) => REQUEST_MODE_LABEL[mode] ?? "";

/** 3D 화면 한 줄. kind 는 wait·none·pending·shown·failed 중 하나다. */
export const viewLine = (kind) => VIEW_LINE[kind];

/** 계약 상태 표시. */
export const contractLine = (contract) => (contract
  ? `${contract.version} · ${contract.status === "DRAFT_UNAGREED" ? "합의 전 초안" : contract.status}`
  : "읽지 못함");

/** 화면에 쓸 문장. DOM 없이 만든다. */
export function describeReadiness(r) {
  const title = TITLE[r.state];
  const where = (x) => (x.path ? ` (${x.path})` : "");
  let cameraLine;
  if (r.camera.status === "READY") {
    cameraLine = r.camera.testValues ? "CCTV 고정 시점: 준비됨(시험값)" : "CCTV 고정 시점: 준비됨";
  } else {
    cameraLine = `CCTV 고정 시점: 미준비 — ${r.camera.reason}. 편집 준비와 별개로 판정한다`;
  }
  return {
    title,
    tone: r.state === STATE.READY ? "ok" : r.state === STATE.LOADING ? "wait" : "blocked",
    modeLabel: modeLabel(r.mode),
    editLine: r.editable
      ? (r.mode === "fixture" ? "편집 준비됨(합성 시험 장면). 실제 장면 검증이 아니다" : "편집 준비됨")
      : `편집 차단 — ${title}`,
    reasons: r.reasons.map((x) => `${x.message}${where(x)}`),
    notices: r.notices.map((x) => `${x.message}${where(x)}`),
    cameraLine,
    values: r.values.map((x) => ({
      label: x.label, status: STATUS_LABEL[x.status] ?? x.status, rawStatus: x.status, source: x.source ?? "출처 없음",
    })),
  };
}

// ── 차량 추가 ─────────────────────────────────────────────

/**
 * 추가·이동을 막거나 거부한 이유 코드마다 한 문장. 코드가 새로 생기면 여기에도 문장이 있어야 한다.
 * 지면 점 없음은 누름(추가)·끌기(이동)·미리보기가 함께 쓰므로 "가리킨 곳"으로 적는다.
 */
const PLACEMENT_TEXT = Object.freeze({
  [EDIT_BLOCK.SCENE_NOT_EDITABLE]: "장면이 편집 준비 상태가 아니다",
  [EDIT_BLOCK.VIEW_UNAVAILABLE]: "3D 화면이 없어 차량을 그릴 수 없다",
  [EDIT_BLOCK.POLICY_UNAVAILABLE]: "배치 정책 파일을 쓸 수 없다",
  [EDIT_BLOCK.POLICY_NOT_AGREED]: "배치 정책이 합의되지 않아 실제 자료 모드에서는 추가·이동을 확정하지 않는다",
  [EDIT_BLOCK.MODEL_NOT_DISPLAYABLE]: "이 차량 모델은 아직 화면에 그릴 수 없다(합성 시험 상자·앞 방향 +x 만 지원)",
  [EDIT_BLOCK.VIEW_STATE_DIVERGED]: "화면 표시(차량 목록·위치·선택 표시)와 편집 상태가 어긋나 편집을 막았다. 페이지를 새로 연다",
  [ADD_ERROR.NO_GROUND_POINT]: "가리킨 곳이 보이는 지면이 아니다",
  [ADD_ERROR.VIEW_ATTACH_FAILED]: "차량을 화면에 붙이지 못해 확정하지 않았다",
  [MOVE_ERROR.VIEW_CANNOT_MOVE]: "3D 화면이 차량 이동을 지원하지 않는다",
  [MOVE_ERROR.NOT_SELECTED]: "옮길 차량이 선택되어 있지 않다(보라색으로 선택한 차량만 끌어 옮긴다)",
  [MOVE_ERROR.VIEW_MOVE_FAILED]: "화면에서 차량을 옮기지 못해 확정하지 않았다",
  [DELETE_ERROR.TOOL_NOT_SELECT]: "추가·이동 중에는 삭제하지 않는다. 진행 중인 작업을 끝내거나 Esc 로 취소한다",
  [DELETE_ERROR.NOT_SELECTED]: "삭제할 차량이 선택되어 있지 않다",
  [DELETE_ERROR.VIEW_CANNOT_DELETE]: "3D 화면이 차량 삭제를 지원하지 않는다",
  [DELETE_ERROR.VIEW_DELETE_FAILED]: "화면에서 차량을 지우지 못해 삭제를 확정하지 않았다",
  [UNDO_ERROR.TOOL_NOT_SELECT]: "추가·이동 중에는 되돌리지 않는다. 작업을 끝내거나 Esc 로 취소한다",
  [UNDO_ERROR.EMPTY]: "되돌릴 확정 작업이 없다",
  [UNDO_ERROR.VIEW_CANNOT_UNDO]: "3D 화면이 이 작업의 되돌리기 또는 위치 확인을 지원하지 않는다",
  [UNDO_ERROR.VIEW_UNDO_FAILED]: "화면을 이전 배치로 되돌리지 못했다",
  [EDIT_FAULT.PREVIEW_FAILED]: "미리보기(반투명 차량·판정 줄)를 그리지 못했다",
  [EDIT_FAULT.HANDLER_FAILED]: "화면 조작을 처리하다 예상하지 못한 오류가 났다",
  [EDIT_FAULT.VIEW_RENDER_FAILED]: "시점 또는 화면 크기가 바뀐 뒤 3D 화면을 그리지 못했다",
  [PLACEMENT_REASON.OUT_OF_AREA]: "편집 구역을 벗어난다",
  [PLACEMENT_REASON.AMBIGUOUS_AREA]: "가리킨 곳이 편집 구역 여러 개에 걸쳐 구역을 고를 수 없다",
  [PLACEMENT_REASON.OVERLAP_BUILDING]: "건물과 겹치거나 닿는다",
  [PLACEMENT_REASON.OVERLAP_VEHICLE]: "이미 놓인 차량과 겹치거나 닿는다",
  [PLACEMENT_REASON.GEOMETRY_NOT_COMPUTABLE]: "차량 외곽을 계산할 수 없어(값이 너무 크거나 폭이 반올림으로 사라짐) 검사하지 못했다",
  [PLACEMENT_REASON.CONTACT_UNCERTAIN]: "계산 정밀도로 경계 접촉 여부를 확정하지 못해 배치를 막았다. 경계에서 더 떨어진 위치를 고른다",
});

/** 화면 옮기기가 실패한 단계와 오류 뒤 화면 정리 실패마다 한 문장(편집 차단·옮기기 실패 이유의 cause). */
const VIEW_CAUSE_TEXT = Object.freeze({
  [MOVE_VIEW_CAUSE.NOT_MOVED]: "화면이 차를 옮기지 않았다",
  [MOVE_VIEW_CAUSE.MOVED_ELSEWHERE]: "화면이 차를 다른 자리로 옮겼다",
  [MOVE_VIEW_CAUSE.THREW_AFTER_MOVE]: "화면이 차를 옮긴 뒤 오류를 냈다",
  [MOVE_VIEW_CAUSE.POSE_UNREADABLE]: "옮긴 뒤 화면의 차 위치를 읽지 못했다",
  [DELETE_VIEW_CAUSE.NOT_DELETED]: "화면이 차량을 지우지 않았다",
  [DELETE_VIEW_CAUSE.THREW_AFTER_DELETE]: "화면이 차량을 지운 뒤 오류를 냈다",
  [DELETE_VIEW_CAUSE.IDS_MISMATCH]: "화면의 차량 목록이 확정 기록 또는 삭제 예상 결과와 다르다",
  [DELETE_VIEW_CAUSE.SELECTION_NOT_CLEARED]: "삭제 뒤 화면의 선택 표시가 남아 있다",
  [DELETE_VIEW_CAUSE.IDS_UNREADABLE]: "화면의 차량 목록을 읽지 못했다",
  [DELETE_VIEW_CAUSE.SELECTION_UNREADABLE]: "화면의 선택 표시를 읽지 못했다",
  [UNDO_VIEW_CAUSE.STATE_UNREADABLE]: "되돌리기에 필요한 화면의 차량 목록·위치·선택 표시를 읽지 못했다",
  [UNDO_VIEW_CAUSE.STATE_MISMATCH]: "화면 상태가 확정 기록 또는 되돌릴 배치와 다르다",
  [UNDO_VIEW_CAUSE.NOT_RESTORED]: "화면이 이전 배치로 바뀌지 않았다",
  [UNDO_VIEW_CAUSE.THREW_AFTER_RESTORE]: "화면이 바뀐 뒤 오류를 냈다",
  [FAULT_BLOCK.PREVIEW_NOT_CLEARED]: "미리보기를 지우지 못했다",
  [FAULT_BLOCK.VIEW_NOT_REDRAWN]: "3D 화면을 다시 그리지 못했다",
});

/** 지면 선택 실패 원인마다 한 문장. core/editor.js PICK_CAUSE 와 같은 목록이어야 한다. */
const PICK_CAUSE_TEXT = Object.freeze({
  [PICK_CAUSE.BUILDING_HIT]: "건물이 가린다",
  [PICK_CAUSE.VEHICLE_HIT]: "이미 놓인 차량이 가린다",
  [PICK_CAUSE.CCTV_HIT]: "CCTV 표식이 가린다",
  [PICK_CAUSE.NO_GROUND_HIT]: "지면이 없는 곳(하늘 등)이다",
  [PICK_CAUSE.OUTSIDE_VIEW]: "3D 화면 밖이다",
  [PICK_CAUSE.VIEW_HAS_NO_SIZE]: "3D 화면 크기가 0이다",
  [PICK_CAUSE.UNKNOWN]: "화면이 알 수 없는 이유를 돌려주었다",
});

const CHECK_TEXT = Object.freeze({
  [CHECK.PASSED]: "통과", [CHECK.FAILED]: "실패", [CHECK.NOT_RUN]: "미실행", [CHECK.NOT_CHECKED]: "검사 안 함(정책)",
});
const CHECK_NAMES = Object.freeze([["edit_area", "편집 구역"], ["building", "건물 겹침"], ["vehicle", "차량 겹침"], ["road", "도로면"]]);
const CHECK_NAME = Object.freeze(Object.fromEntries(CHECK_NAMES));

/** 이유 한 줄. 등록되지 않은 코드면 코드를 그대로 보인다. */
export function placementReasonText(reason) {
  const base = PLACEMENT_TEXT[reason.code] ?? reason.code;
  const detail = [];
  if (reason.cause && Object.hasOwn(PICK_CAUSE_TEXT, reason.cause)) detail.push(PICK_CAUSE_TEXT[reason.cause]);
  if (reason.cause && Object.hasOwn(VIEW_CAUSE_TEXT, reason.cause)) detail.push(VIEW_CAUSE_TEXT[reason.cause]);
  if (reason.error) detail.push(`오류 종류 ${reason.error}`);
  if (reason.check) detail.push(`${CHECK_NAME[reason.check] ?? reason.check} 검사`);
  if (reason.area_id) detail.push(`구역 ${reason.area_id}`);
  if (reason.area_ids) detail.push(`구역 ${reason.area_ids.join(", ")}`);
  if (reason.against_id) detail.push(`대상 ${reason.against_id}`);
  if (reason.clearance_m > 0) detail.push(`정책 여유 ${reason.clearance_m} m 포함`);
  const text = detail.length ? `${base} (${detail.join(" · ")})` : base;
  // 정책 읽기 실패의 원인 문장(policy.js 가 만든 것). 화면에만 보이고 로그에는 넣지 않는다.
  return reason.detail ? `${text}: ${reason.detail}` : text;
}

/** 검사별 상태 한 줄. 미실행을 통과로 보이지 않는다. */
export function checksLine(checks) {
  if (!checks) return "";
  return CHECK_NAMES.map(([k, name]) => `${name}: ${CHECK_TEXT[checks[k]] ?? checks[k]}`).join(" · ");
}

const BASIS_TEXT = Object.freeze({
  [PLACEMENT_BASIS.TEST_CONDITION]: "시험 조건 배치 — 실제 배치 검증·통행 판정이 아니다",
  [PLACEMENT_BASIS.AGREED_POLICY]:
    "합의 정책 배치(차량 치수·편집 구역·방향은 실제값, 건물 외곽 등 고정 객체의 값 상태는 확인 안 함) — 실제 배치 검증·통행 판정이 아니다",
});

const SELECT_HINT = "놓인 차량을 한 번 눌렀다 떼면 선택한다(보라색). 선택한 차량을 누른 채 끌면 옮기고, "
  + "다른 곳을 누른 채 끌면 시점이 돈다. 빈 곳을 누르거나 Esc 로 선택을 푼다. "
  + "새 차량은 [추가]를 누른 뒤 편집 구역(주황 면) 안을 누른다. 선택한 차는 [삭제]로 지운다";
const ADDING_HINT = "추가 중: 반투명 차량이 놓일 자리다(빨강이면 놓을 수 없다). 지면을 한 번 눌렀다 떼면 그 자리에 "
  + "차량을 놓는다. 누른 채 움직이면 요청하지 않는다. Esc 로 취소한다(시점 회전은 잠시 멈춘다)";
const MOVING_HINT = "이동 중: 반투명 차량이 옮길 자리다(빨강이면 놓을 수 없다). 떼면 검사를 통과할 때만 옮기고, "
  + "아니면 원래 자리 그대로다. Esc 로 취소한다";

/**
 * 도구 영역. gate 는 editor.gate(), selectGate 는 editor.selectGate() 결과. 편집기가 없으면 null.
 * 선택은 추가와 따로 판정한다. 추가가 막혀도(예: 배치 정책 없음) 선택은 될 수 있다.
 * 이동은 추가와 같은 판정을 쓰고 선택한 차를 끌어서 한다. [이동] 버튼은 끄는 동안 눌린 표시만 한다.
 */
export function describeTools(gate, adding, selectGate = null, moving = false) {
  const enabled = gate?.ok === true;
  const selectEnabled = selectGate?.ok === true;
  const selectBlocked = selectGate && !selectEnabled
    ? `선택은 할 수 없다 — ${selectGate.reasons.map(selectReasonText).join(" / ")}. ` : "";
  let hint;
  if (!gate) hint = "3D 화면과 편집 준비가 끝나야 편집할 수 있다";
  else if (moving) hint = MOVING_HINT;
  else if (!enabled) {
    hint = `추가·이동할 수 없다 — ${gate.reasons.map(placementReasonText).join(" / ")}`
      + (selectEnabled ? " (놓인 차량은 눌러서 선택할 수 있다)" : "");
  } else if (adding) hint = ADDING_HINT;
  else if (selectEnabled) hint = SELECT_HINT;
  else hint = `추가를 누른 뒤 지면을 누른다. ${selectBlocked}`.trim();
  return {
    addEnabled: enabled && !moving,
    addPressed: enabled && adding,
    selectEnabled,
    selectPressed: selectEnabled && !adding && !moving,
    movePressed: moving,
    hint,
  };
}

/** 마지막 추가 결과. */
export function describeAddResult(res) {
  if (!res || res.ignored) return null;
  if (res.aborted) return describeAbort(res);
  if (res.cancelled) return { tone: "wait", title: "추가를 취소했다", lines: [] };
  if (res.dragged) {
    return { tone: "wait", title: "누름 한 번이 아니어서(누른 채 움직였거나 누르는 중에 추가 모드가 바뀌었다) 추가 요청으로 받지 않았다 — 추가 모드는 그대로다. 지면을 한 번 눌렀다 뗀다", lines: [] };
  }
  if (res.ok) {
    const r = res.record;
    return {
      tone: "ok",
      title: `${r.placement_id} 확정 — ${BASIS_TEXT[r.basis] ?? r.basis}`,
      lines: [checksLine(res.checks)],
    };
  }
  return {
    tone: "blocked",
    title: res.blocked
      ? "추가 확정 실패 — 확정 기록은 보존했지만 화면 상태가 달라 편집을 막았다"
      : "추가 거부 — 확정하지 않았다(이전 확정 배치 그대로)",
    lines: [...res.reasons.map(placementReasonText), checksLine(res.checks)].filter(Boolean),
  };
}

/** 확정 배치 한 줄. */
function placementLine(p) {
  const [e, n] = p.center_m;
  return `${p.placement_id} · 구역 ${p.area_id} · 중심 (${e.toFixed(2)}, ${n.toFixed(2)}) m · 방향 ${p.heading_deg}° · `
    + `${p.size_basis === "BODY" ? "차체 기준 외곽" : "미러 포함 외곽"} · ${p.basis === PLACEMENT_BASIS.TEST_CONDITION ? "시험 조건" : "합의 정책"}`;
}

/** 확정 배치 목록. snapshot 은 editor.snapshot() 결과. */
export function describePlacements(snapshot) {
  return snapshot.placements.map(placementLine);
}

// ── 차량 선택 ─────────────────────────────────────────────

/** 선택을 막거나 거부한 이유 코드마다 한 문장. */
const SELECT_TEXT = Object.freeze({
  [SELECT_ERROR.VIEW_CANNOT_SELECT]: "3D 화면이 차량 선택을 지원하지 않는다",
  [SELECT_ERROR.PICK_FAILED]: "누른 곳의 차량을 확인하지 못했다",
  [SELECT_ERROR.UNKNOWN_VEHICLE]: "화면이 확정 배치에 없는 차량을 알려 와 선택하지 않았다",
  [SELECT_ERROR.VIEW_SELECT_FAILED]: "화면에서 차량 강조를 바꾸지 못했다",
});

/** 누른 곳이 차량이 아닐 때의 원인마다 한 문장. core/editor.js VEHICLE_PICK_CAUSE 와 같은 목록이어야 한다. */
const VEHICLE_PICK_TEXT = Object.freeze({
  [VEHICLE_PICK_CAUSE.GROUND_HIT]: "빈 지면을 눌렀다",
  [VEHICLE_PICK_CAUSE.BUILDING_HIT]: "건물을 눌렀다(건물·도로·CCTV 는 고정이라 선택하지 않는다)",
  [VEHICLE_PICK_CAUSE.CCTV_HIT]: "CCTV 표식을 눌렀다(고정 객체라 선택하지 않는다)",
  [VEHICLE_PICK_CAUSE.NO_HIT]: "아무것도 없는 곳(하늘 등)을 눌렀다",
  [VEHICLE_PICK_CAUSE.VIEW_HAS_NO_SIZE]: "3D 화면 크기가 0이다",
  [VEHICLE_PICK_CAUSE.UNKNOWN]: "화면이 알 수 없는 이유를 돌려주었다",
});

/** 선택이 풀린 이유마다 한 문장. */
const SELECT_CLEAR_TEXT = Object.freeze({
  [SELECT_CLEAR.PRESS_MISS]: "차량이 아닌 곳을 눌렀다",
  [SELECT_CLEAR.ESCAPE]: "Esc 로 선택을 풀었다",
  [SELECT_CLEAR.MISMATCH]: "화면의 선택 표시가 편집 상태와 달라 선택을 풀었다. 차량을 다시 눌러 선택한다",
  [SELECT_CLEAR.VIEW_STATE_DIVERGED]: "편집이 막혀 선택을 풀었다",
  [SELECT_CLEAR.DELETE]: "선택한 차량을 삭제해 선택을 풀었다",
  [SELECT_CLEAR.UNDO]: "확정 작업을 되돌려 선택을 풀었다",
});

const MISMATCH_LINE = "화면의 선택 표시가 편집 상태와 달라 선택 표시를 모두 풀었다";

/** 선택 이유 한 줄. 편집 차단 이유는 추가와 같은 문장을 쓴다. */
export function selectReasonText(reason) {
  const base = SELECT_TEXT[reason.code] ?? PLACEMENT_TEXT[reason.code] ?? reason.code;
  const cause = reason.cause && Object.hasOwn(VEHICLE_PICK_TEXT, reason.cause) ? VEHICLE_PICK_TEXT[reason.cause] : null;
  return cause ? `${base} (${cause})` : base;
}

/**
 * 선택한 차량 한 줄. 선택이 없으면 지금 할 수 있는 것을 안내한다.
 * selectGate 는 editor.selectGate() 결과, adding 은 추가 중인지. 선택할 수 없으면 그 이유를,
 * 추가 중이면 '없음'만 보인다(추가 중 안내는 도구 영역에 있다).
 */
export function describeSelection(snapshot, selectedId, { selectGate = null, adding = false, moving = false } = {}) {
  const p = selectedId ? snapshot.placements.find((x) => x.placement_id === selectedId) : null;
  if (p && moving) return `${placementLine(p)} — 이동 중(떼기 전까지 이 확정 배치 그대로)`;
  if (p) return `${placementLine(p)} — ${BASIS_TEXT[p.basis] ?? p.basis}`;
  if (selectGate && !selectGate.ok) return `선택할 수 없음 — ${selectGate.reasons.map(selectReasonText).join(" / ")}`;
  if (adding) return "없음";
  return "없음 — 놓인 차량을 한 번 눌렀다 뗀다";
}

/** 마지막 선택 요청 결과. 바뀐 것이 없으면 null(앱은 결과 줄을 숨긴다). */
export function describeSelectResult(res) {
  if (!res || res.ignored) return null;
  const notes = res.mismatchCleared ? [MISMATCH_LINE] : [];
  if (res.ok && !res.changed) return notes.length ? { tone: "wait", title: "선택을 풀었다", lines: notes } : null;
  if (res.ok && res.selected) {
    return { tone: "ok", title: `${res.selected} 선택 — 확정 배치는 바뀌지 않는다`, lines: notes };
  }
  if (res.ok) {
    const c = res.cleared ?? {};
    const why = c.cause && Object.hasOwn(VEHICLE_PICK_TEXT, c.cause) ? VEHICLE_PICK_TEXT[c.cause] : SELECT_CLEAR_TEXT[c.code];
    return { tone: "wait", title: "선택을 풀었다", lines: [...notes, ...(why ? [why] : [])] };
  }
  return {
    tone: "blocked",
    title: "선택하지 않았다 — 확정 배치는 그대로다",
    lines: [...notes, ...res.reasons.map(selectReasonText)],
  };
}

// ── 차량 이동 ─────────────────────────────────────────────

/**
 * 이동 시작·확정·취소 결과(editor.beginMove·commitMove·cancelMove). 시작에 성공했거나 받지 않은
 * 결과는 null(앱은 결과 줄을 바꾸지 않는다).
 */
export function describeMoveResult(res) {
  if (!res || res.ignored || (res.ok && res.stage === "begin")) return null;
  if (res.aborted) return describeAbort(res);
  const notes = res.mismatchCleared ? [MISMATCH_LINE] : [];
  if (res.cancelled) return { tone: "wait", title: "이동을 취소했다 — 원래 자리 그대로다", lines: notes };
  if (res.ok && !res.changed) return { tone: "wait", title: "같은 자리라 옮기지 않았다", lines: notes };
  if (res.ok) {
    const r = res.record;
    return { tone: "ok", title: `${r.placement_id} 이동 확정 — ${BASIS_TEXT[r.basis] ?? r.basis}`, lines: [...notes, checksLine(res.checks)] };
  }
  // 편집이 막혔으면 화면이 원래대로인지 확인하지 못했다. 확정 기록 보존만 말한다(2026-09-28 검토).
  let title;
  if (res.blocked) {
    title = res.stage === "begin"
      ? "이동을 시작하지 않았다 — 확정 기록은 보존했지만 화면 상태가 달라 편집을 막았다"
      : "이동 확정 실패 — 확정 기록은 보존했지만 화면 상태가 달라 편집을 막았다";
  } else {
    title = res.stage === "begin"
      ? "이동을 시작하지 않았다 — 원래 자리 그대로다"
      : "이동하지 않았다 — 원래 자리 그대로다(이전 확정 배치 보존)";
  }
  return {
    tone: "blocked",
    title,
    lines: [...notes, ...res.reasons.map(placementReasonText), checksLine(res.checks)].filter(Boolean),
  };
}

// ── 차량 삭제 ─────────────────────────────────────────────

/** 삭제 버튼은 편집기의 판정을 그대로 쓴다. 배치 정책으로 추가가 막혀도 삭제는 가능할 수 있다. */
export function describeDeleteTools(gate) {
  return {
    enabled: gate?.ok === true,
    hint: !gate ? "편집 준비가 끝나면 선택한 차량을 삭제할 수 있다"
      : gate.ok ? "[삭제]는 선택한 차량 1대를 바로 지운다. 같은 세션에서는 [되돌리기]로 취소할 수 있다"
        : `삭제할 수 없다 — ${gate.reasons.map(deleteReasonText).join(" / ")}`,
  };
}

/** 삭제도 선택 가능 조건을 공유하므로 선택 오류의 문구를 함께 사용한다. */
function deleteReasonText(reason) {
  return Object.hasOwn(SELECT_TEXT, reason.code) ? selectReasonText(reason) : placementReasonText(reason);
}

/** 삭제 결과. 화면 복구를 확인하지 못한 실패는 확정 기록 보존만 안내한다. */
export function describeDeleteResult(res) {
  if (!res || res.ignored) return null;
  if (res.aborted) return describeAbort(res);
  const notes = res.mismatchCleared ? [MISMATCH_LINE] : [];
  if (res.ok) return {
    tone: "ok", title: `${res.placementId} 삭제 완료 — 선택을 풀었다`,
    lines: [...notes, "다른 차량과 고정 객체는 유지한다. [되돌리기]로 삭제를 취소할 수 있다(새로고침 전)"],
  };
  return {
    tone: "blocked",
    title: res.blocked
      ? "삭제 확정 실패 — 확정 기록은 보존했지만 화면 상태가 달라 편집을 막았다"
      : "삭제하지 않았다 — 이전 확정 배치는 그대로다",
    lines: [...notes, ...res.reasons.map(deleteReasonText)],
  };
}

// ── 확정 작업 되돌리기 ─────────────────────────────────────

const EDIT_KIND_TEXT = Object.freeze({ [EDIT_KIND.ADD]: "추가", [EDIT_KIND.MOVE]: "이동", [EDIT_KIND.DELETE]: "삭제" });

export function describeUndoTools(gate, info) {
  const last = info?.next;
  const label = last ? `${last.placementId} ${EDIT_KIND_TEXT[last.kind]}` : "";
  return { enabled: gate?.ok === true,
    hint: !gate ? "편집 준비가 끝나면 확정 작업을 되돌릴 수 있다"
      : gate.ok ? `다음: ${label} 취소 · 남은 ${info.count}건(최근 최대 ${info.limit}건). 새로고침하면 이력은 사라진다`
        : `되돌릴 수 없다 — ${gate.reasons.map(deleteReasonText).join(" / ")}` };
}

export function describeUndoResult(res) {
  if (!res || res.ignored) return null;
  if (res.aborted) return describeAbort(res);
  const notes = res.mismatchCleared ? [MISMATCH_LINE] : [];
  if (res.ok) return { tone: "ok", title: `${res.placementId} ${EDIT_KIND_TEXT[res.operation]} 되돌리기 완료`,
    lines: [...notes, "직전 확정 배치로 되돌리고 선택을 풀었다. 다시 실행(Redo)·파일 저장은 없다",
      "과거 확정 기록을 복원한 결과이며 실제 배치 검증·통행 판정이 아니다"] };
  return { tone: "blocked", title: res.blocked
    ? "되돌리기 실패 — 확정 기록과 이력은 보존했지만 화면 상태가 달라 편집을 막았다"
    : "되돌리지 않았다 — 이전 확정 배치와 이력은 그대로다",
  lines: [...notes, ...res.reasons.map(deleteReasonText)] };
}

/**
 * 예상 밖 오류로 추가·이동을 취소한 결과(editor.abortOnError). 사건 처리 중 오류는 확정이 끝난 뒤
 * 났을 수도 있어 확정 배치가 바뀌지 않았다고 말하지 않는다. 편집이 막혔으면 화면 상태가 다를 수 있다.
 */
function describeAbort(res) {
  const preview = res.reasons?.[0]?.code === EDIT_FAULT.PREVIEW_FAILED;
  const what = res.tool === TOOL.MOVE ? "이동을" : res.tool === TOOL.ADD ? "추가를" : null;  // 목적어 조사까지
  let title;
  if (res.blocked) title = "편집을 막았다 — 확정 기록은 보존했지만 화면 상태가 다를 수 있다. 페이지를 새로 연다";
  else if (preview && what) title = `미리보기를 그리지 못해 ${what} 취소했다 — 확정 배치는 이 취소로 바뀌지 않는다`;
  else if (what) title = `오류로 ${what} 취소했다 — 확정 배치 목록을 확인한다`;
  else title = preview ? "미리보기를 지우는 중 오류가 났다" : "화면 조작 처리 중 오류가 났다 — 확정 배치 목록을 확인한다";
  const notes = res.mismatchCleared ? [MISMATCH_LINE] : [];
  return { tone: "blocked", title, lines: [...notes, ...res.reasons.map(placementReasonText)] };
}

/**
 * 미리보기 한 줄(editor.previewAdd·previewMove 결과). 없으면 null(앱은 줄을 숨긴다).
 * 포인터를 움직일 때마다 바뀌므로 짧게 쓴다. 확정 판정과 같은 함수의 결과다.
 */
export function describePreview(pv, { moving = false } = {}) {
  if (!pv) return null;
  const head = moving ? "이동 중" : "추가 미리보기";
  if (pv.ok) return { tone: "ok", text: `${head} — 여기에 놓을 수 있다` };
  return { tone: "blocked", text: `${head} — 여기에 놓을 수 없다: ${pv.reasons.map(placementReasonText).join(" / ")}` };
}
