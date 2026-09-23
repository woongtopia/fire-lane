/* scene3d/core/editor.js — 차량 편집 상태(추가·선택)
   ════════════════════════════════════════════════════════════
   흐름: 준비 확인(gate) → 추가 요청 → 공통 배치 검사(core/placement.js)
         → 확정 기록 완성 → 화면에 붙이기(view.addVehicle) → 메모리 확정.
   유효한 경우에만 확정한다. 무조건 성공시키는 경로를 두지 않는다.

   ★ 화면과 메모리는 함께 바뀌거나 함께 안 바뀐다. 기록(ID 포함)은 화면에 붙이기
     전에 모두 만든다. 붙이기가 실패하면 확정하지 않는다. 붙인 뒤에는 view.vehicleIds()
     가 [기존 ID…, 새 ID] 와 정확히 같을 때만 메모리에 확정한다. 예외 없이 붙지 않았으면
     (화면이 그대로면) 확정하지 않고, 그 밖의 차이면 편집을 막는다(VIEW_STATE_DIVERGED).
     추가 시작과 요청 첫머리에서도 대조해, 이미 어긋난 화면에서는 확정하지 않는다.
   ★ 도구는 값 하나(tool)다. 평소에는 선택(SELECT)이고 추가를 켜면 ADD 다. 두 모드가 함께
     켜질 수 없다. 추가 모드가 아닐 때의 클릭은 추가 요청으로 받지 않는다. 추가는 한 번
     요청하면 결과와 관계없이 끝난다. 도구가 바뀔 때마다 세션 번호가 바뀌어(addSession·
     selectSession), 화면 쪽은 누름이 지금 도구에서 시작됐는지 가릴 수 있다. 요청과 화면
     변경은 동기라 요청 사이에 끼어드는 요청이 없다.
   ★ 선택은 차량 ID 하나(selected)다. 확정 배치·기록·스냅샷에 넣지 않는다. 선택 요청도
     "준비 확인 → 요청 → 검사 → 화면에 강조 → 화면이 보고한 강조 확인 → 메모리 반영"
     순서다. 화면 강조와 기억한 선택이 어긋나면 선택만 풀고 계속한다(2026-09-23 사용자
     결정: 저장 기능이 없어 새로고침하면 놓은 차가 모두 사라지므로). 풀지도 못하면 편집을
     막는다. 선택은 배치를 바꾸지 않으므로 배치 정책이 없어도 된다(selectGate).
   ★ 이번 단위의 화면은 합성 시험 상자(primitive_box, 앞 방향 +x)만 그린다. glTF 모델은
     표시를 구현하지 않았으므로 버튼을 끄고 이유를 보인다.
   ★ 지면 선택 실패 원인은 PICK_CAUSE 한 곳에서 정한다. 목록 밖 원인은 그대로 옮기지
     않고 UNKNOWN 으로 바꾼다(화면 대역이 바뀌어도 로그에 자유 문장이 들어가지 않게).
   ★ 이동·삭제·되돌리기·저장은 이번 범위가 아니다. 새로 놓은 차를 자동으로 선택하지 않는다.
   ════════════════════════════════════════════════════════════ */
import { EVENT, errorName, safeLogId, silentLog } from "./events.js";
import { checkPlacement, pickArea } from "./placement.js";
import { POLICY_BASIS, POLICY_ERROR, rulesForMode } from "./policy.js";
import { MODE } from "./readiness.js";
import { MODEL_KIND, SOURCE_KIND, VALUE_STATUS } from "./scene-package.js";

export const EDIT_BLOCK = Object.freeze({
  SCENE_NOT_EDITABLE: "SCENE_NOT_EDITABLE",
  VIEW_UNAVAILABLE: "VIEW_UNAVAILABLE",
  POLICY_UNAVAILABLE: "POLICY_UNAVAILABLE",
  POLICY_NOT_AGREED: "POLICY_NOT_AGREED",
  MODEL_NOT_DISPLAYABLE: "MODEL_NOT_DISPLAYABLE",
  VIEW_STATE_DIVERGED: "VIEW_STATE_DIVERGED",
});

export const ADD_ERROR = Object.freeze({
  NO_GROUND_POINT: "NO_GROUND_POINT",
  VIEW_ATTACH_FAILED: "VIEW_ATTACH_FAILED",
});

/** 화면(view.pickGround)이 지면 점을 돌려주지 못한 원인. 화면과 문구가 이 목록을 함께 쓴다. */
export const PICK_CAUSE = Object.freeze({
  BUILDING_HIT: "BUILDING_HIT",
  VEHICLE_HIT: "VEHICLE_HIT",
  CCTV_HIT: "CCTV_HIT",
  NO_GROUND_HIT: "NO_GROUND_HIT",
  VIEW_HAS_NO_SIZE: "VIEW_HAS_NO_SIZE",
  UNKNOWN: "UNKNOWN_PICK_CAUSE",
});

/** 편집 도구. 값 하나라 두 모드가 함께 켜질 수 없다. 이동 단위에서 MOVE 를 더한다. */
export const TOOL = Object.freeze({ SELECT: "SELECT", ADD: "ADD" });

/** 선택 요청을 거부한 이유. */
export const SELECT_ERROR = Object.freeze({
  VIEW_CANNOT_SELECT: "VIEW_CANNOT_SELECT",
  PICK_FAILED: "VEHICLE_PICK_FAILED",
  UNKNOWN_VEHICLE: "PICKED_VEHICLE_NOT_CONFIRMED",
  VIEW_SELECT_FAILED: "VIEW_SELECT_FAILED",
});

/** 화면(view.pickVehicle)이 차량을 돌려주지 못한 원인. 지면 판정의 PICK_CAUSE 와 뜻이 달라 따로 둔다. */
export const VEHICLE_PICK_CAUSE = Object.freeze({
  GROUND_HIT: "GROUND_HIT",
  BUILDING_HIT: "BUILDING_HIT",
  CCTV_HIT: "CCTV_HIT",
  NO_HIT: "NO_HIT",
  VIEW_HAS_NO_SIZE: "VIEW_HAS_NO_SIZE",
  UNKNOWN: "UNKNOWN_PICK_CAUSE",
});

/** 확실히 차량이 아닌 곳을 누른 원인. 이때만 선택을 푼다. 원인을 모르면 선택을 그대로 둔다. */
const CLEARS_SELECTION = new Set([
  VEHICLE_PICK_CAUSE.GROUND_HIT, VEHICLE_PICK_CAUSE.BUILDING_HIT, VEHICLE_PICK_CAUSE.CCTV_HIT, VEHICLE_PICK_CAUSE.NO_HIT,
]);

/** 선택이 풀린 이유(selection_cleared 의 code). */
export const SELECT_CLEAR = Object.freeze({
  PRESS_MISS: "PRESS_MISS",
  ESCAPE: "ESCAPE",
  MISMATCH: "SELECTION_MISMATCH",
  VIEW_STATE_DIVERGED: "VIEW_STATE_DIVERGED",
});

/** 선택을 막는 편집 차단 이유. 배치 정책·모델 문제는 선택을 막지 않는다. */
const SELECT_BLOCKS = new Set([EDIT_BLOCK.SCENE_NOT_EDITABLE, EDIT_BLOCK.VIEW_UNAVAILABLE, EDIT_BLOCK.VIEW_STATE_DIVERGED]);

/** 화면 붙이기가 예외 없이 끝났지만 화면에 차량이 붙지 않았다. */
const NOT_ATTACHED = "VIEW_DID_NOT_ATTACH";

/**
 * 확정 배치의 근거.
 * TEST_CONDITION  합성 시험 조건이거나 시험·미정 값 입력이 섞였다.
 * AGREED_POLICY   합의 정책으로 검사했고 값 상태가 있는 입력(차량 치수·편집 구역·방향)이 모두
 *                 실제값이다. 건물 외곽 등 고정 객체는 계약에 값 상태가 없어 확인하지 않았다.
 *                 판정 입력 전부가 실측이라는 뜻이 아니다(PLAN #101).
 */
export const PLACEMENT_BASIS = Object.freeze({ TEST_CONDITION: "TEST_CONDITION", AGREED_POLICY: "AGREED_POLICY" });

const BOX_FORWARD_AXIS = "+x";

function deepFreeze(o) {
  if (o && typeof o === "object") {
    Object.values(o).forEach(deepFreeze);
    Object.freeze(o);
  }
  return o;
}

const isPoint = (p) => Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === "number" && Number.isFinite(v));
const sameIds = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * result     settleView 가 돌려준 결과
 * policyRead loadPolicy 결과({ ok, policy } | { ok: false, code })
 * view       { addVehicle(record), vehicleIds(), setSelected(id|null), selectedIds() } 또는 null
 *            setSelected 는 없는 ID면 아무것도 바꾸기 전에 던진다. selectedIds 는 강조한 차량 ID 배열이다.
 *            addVehicle 은 이미 있는 차량의 강조를 바꾸지 않는다.
 *            선택 함수가 없는 화면이면 선택만 막고 추가는 계속한다. 누른 곳 판정 pickVehicle(x, y)
 *            → { ok: true, placementId } | { ok: false, cause } 은 app 이 부른다(VE-B 와 맞출 항목).
 * log        core/events.js 로거
 */
export function createEditor({ result, policyRead, view, log = silentLog }) {
  const scene = result.scene;
  const mode = result.mode;
  let placements = [];
  let next = 1;
  let tool = TOOL.SELECT;
  let session = 0;
  let diverged = false;
  let selected = null;
  let mismatchCleared = false;  // 이번 요청 중 어긋난 선택을 풀었는가(결과에 붙인다)
  let startSelected = null;     // 이번 선택 요청을 시작할 때의 선택(결과의 changed 를 사실대로 적는다)

  /** 도구를 바꾼다. 바뀔 때만 세션 번호를 올린다. */
  function setTool(next) {
    if (tool !== next) {
      tool = next;
      session += 1;
    }
  }

  const head = () => ({
    mode,
    scene_id: safeLogId(result.sceneInfo?.scene_id),
    contract_version: result.contract?.version,
    policy_version: policyRead?.ok ? policyRead.policy.version : undefined,
  });

  /** 추가를 할 수 있는가. 버튼 상태와 요청 거부가 같은 판정을 쓴다. */
  function gate() {
    const reasons = [];
    if (!result.editable || !scene) reasons.push({ code: EDIT_BLOCK.SCENE_NOT_EDITABLE });
    if (!view) reasons.push({ code: EDIT_BLOCK.VIEW_UNAVAILABLE });
    if (!policyRead?.ok) {
      // detail 은 화면 문구에만 쓴다. reject 는 목록에 있는 키만 로그에 넘긴다.
      reasons.push({ code: EDIT_BLOCK.POLICY_UNAVAILABLE, cause: policyRead?.code, detail: policyRead?.message });
    } else if (!rulesForMode(policyRead.policy, mode).ok) {
      reasons.push({ code: EDIT_BLOCK.POLICY_NOT_AGREED, cause: POLICY_ERROR.NOT_AGREED });
    }
    const asset = scene?.vehicle_asset;
    if (asset && (asset.model?.kind !== MODEL_KIND.BOX || asset.forward_axis !== BOX_FORWARD_AXIS)) {
      reasons.push({ code: EDIT_BLOCK.MODEL_NOT_DISPLAYABLE,
        cause: asset.model?.kind !== MODEL_KIND.BOX ? "MODEL_KIND_NOT_BOX" : "BOX_FORWARD_AXIS_NOT_X" });
    }
    if (diverged) reasons.push({ code: EDIT_BLOCK.VIEW_STATE_DIVERGED });
    return { ok: reasons.length === 0, reasons };
  }

  /** 화면의 차량 ID 목록. 읽지 못하면 null. */
  function viewIds() {
    try {
      return view.vehicleIds();
    } catch {
      return null;
    }
  }

  function markDiverged() {
    diverged = true;
    setTool(TOOL.SELECT);
    log.emit(EVENT.VIEW_STATE_DIVERGED, { ...head(), code: EDIT_BLOCK.VIEW_STATE_DIVERGED });
    if (selected !== null) {
      // 편집이 막혔으니 선택도 푼다. 화면 강조를 못 풀어도 편집이 막혀 있어 쓰일 곳이 없다.
      const prev = selected;
      selected = null;
      try { view?.setSelected?.(null); } catch { /* 편집이 이미 막혔다 */ }
      log.emit(EVENT.SELECTION_CLEARED, { ...head(), placement_id: prev, code: SELECT_CLEAR.VIEW_STATE_DIVERGED });
    }
  }

  /** 화면과 확정 ID 목록을 대조한다. 다르면 편집을 막는다. */
  function verifyView() {
    if (!view || diverged) return;
    if (!sameIds(viewIds(), placements.map((p) => p.placement_id))) markDiverged();
  }

  function reject(reasons, checks = null) {
    reasons.forEach((x, i) => {
      log.emit(EVENT.PLACEMENT_REJECTED, {
        ...(i === 0 ? head() : { mode }),
        code: x.code, cause: x.cause, area_id: safeLogId(x.area_id), against_id: safeLogId(x.against_id), error: x.error,
      });
    });
    verifyView();
    return { ok: false, reasons, checks };
  }

  function basisOf(area, policyBasis) {
    // 값 상태가 계약에 있는 입력만 본다. 고정 객체의 값 상태가 계약에 생기면 여기서 함께 본다.
    const statuses = [scene.vehicle_asset.value_status, area.value_status, area.vehicle_heading.value_status];
    const allActual = statuses.every((s) => s === VALUE_STATUS.ACTUAL);
    return policyBasis === POLICY_BASIS.AGREED && allActual && MODE[mode] === SOURCE_KIND.REAL
      ? PLACEMENT_BASIS.AGREED_POLICY : PLACEMENT_BASIS.TEST_CONDITION;
  }

  /**
   * 추가 모드 시작. 할 수 없으면 모드를 켜지 않고 이유를 돌려준다. 선택은 그대로 둔다.
   * 추가 중에 다시 부르면 도구가 그대로라 세션도 그대로다(세션은 도구가 바뀔 때만 바뀐다).
   */
  function beginAdd() {
    verifyView();
    const g = gate();
    setTool(g.ok ? TOOL.ADD : TOOL.SELECT);
    return g;
  }

  function cancelAdd() {
    if (tool === TOOL.ADD) setTool(TOOL.SELECT);
  }

  /**
   * 지면 클릭 하나를 추가 요청으로 처리한다. pick 은 view.pickGround 결과
   * ({ ok: true, point: [동, 북] } | { ok: false, cause }).
   */
  function requestAdd(pick) {
    if (tool !== TOOL.ADD) return { ok: false, ignored: true, reasons: [], checks: null };
    setTool(TOOL.SELECT);
    log.emit(EVENT.PLACEMENT_REQUESTED, head());

    verifyView();
    const g = gate();
    if (!g.ok) return reject(g.reasons);
    if (!pick?.ok || !isPoint(pick.point)) {
      const cause = Object.values(PICK_CAUSE).includes(pick?.cause) ? pick.cause : PICK_CAUSE.UNKNOWN;
      return reject([{ code: ADD_ERROR.NO_GROUND_POINT, cause }]);
    }

    const picked = pickArea(pick.point, scene.edit_areas);
    if (!picked.ok) return reject(picked.reasons, picked.checks);

    const { rules, basis: policyBasis } = rulesForMode(policyRead.policy, mode);
    const asset = scene.vehicle_asset;
    const check = checkPlacement({
      candidate: { center: pick.point, area: picked.area, dims: asset.dimensions_m },
      buildings: scene.base_objects.filter((o) => o.role === "building"),
      others: placements,
      rules,
    });
    if (!check.ok) return reject(check.reasons, check.checks);

    const record = deepFreeze({
      placement_id: `veh-${next}`,
      asset_id: asset.asset_id,
      area_id: picked.area.area_id,
      center_m: [pick.point[0], pick.point[1]],
      heading_deg: check.heading,
      size_basis: asset.size_basis,
      dimensions_m: { length: asset.dimensions_m.length, width: asset.dimensions_m.width, height: asset.dimensions_m.height },
      footprint_m: check.footprint.map(([e, n]) => [e, n]),
      policy_version: policyRead.policy.version,
      policy_basis: policyBasis,
      basis: basisOf(picked.area, policyBasis),
      checks: { ...check.checks },
    });

    const before = placements.map((p) => p.placement_id);
    try {
      view.addVehicle(record);
    } catch (e) {
      return reject([{ code: ADD_ERROR.VIEW_ATTACH_FAILED, error: errorName(e) }], check.checks);
    }
    const after = viewIds();
    if (!sameIds(after, [...before, record.placement_id])) {
      if (sameIds(after, before)) {
        return reject([{ code: ADD_ERROR.VIEW_ATTACH_FAILED, cause: NOT_ATTACHED }], check.checks);
      }
      markDiverged();
      return reject([{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED }], check.checks);
    }
    // 화면에 붙은 것을 확인했다. 여기부터는 예외가 날 수 없는 대입만 한다.
    placements = [...placements, record];
    next += 1;
    log.emit(EVENT.PLACEMENT_COMMITTED, {
      ...head(), placement_id: record.placement_id, area_id: safeLogId(record.area_id),
    });
    return { ok: true, record, reasons: [], checks: check.checks };
  }

  // ── 선택 ──────────────────────────────────────────────

  const canSelect = () => Boolean(view) && typeof view.setSelected === "function" && typeof view.selectedIds === "function";
  const expectedMarks = () => (selected === null ? [] : [selected]);

  /** 화면이 강조한 차량 ID 배열. 읽지 못하면 null. */
  function viewSelected() {
    try {
      const ids = view.selectedIds();
      return Array.isArray(ids) ? ids : null;
    } catch {
      return null;
    }
  }

  /** 선택을 할 수 있는가. gate() 의 이유 가운데 장면·화면·어긋남만 쓴다. 버튼·누름 받기·요청 거부가 함께 쓴다. */
  function selectGate() {
    const reasons = gate().reasons.filter((x) => SELECT_BLOCKS.has(x.code));
    if (view && !canSelect()) reasons.push({ code: SELECT_ERROR.VIEW_CANNOT_SELECT });
    return { ok: reasons.length === 0, reasons };
  }

  const isSelecting = () => tool === TOOL.SELECT && selectGate().ok;

  /**
   * 화면 강조와 기억한 선택이 어긋났다. 선택을 풀어 둘을 다시 맞춘다(아무것도 선택하지 않음).
   * 화면 강조를 풀지 못하면 편집을 막는다. 맞췄으면 true.
   */
  function clearMismatch() {
    try { view.setSelected(null); } catch { /* 아래 확인에서 걸린다 */ }
    if (!sameIds(viewSelected(), [])) {
      // 선택은 markDiverged 가 풀고 selection_cleared(VIEW_STATE_DIVERGED)를 남긴다.
      markDiverged();
      return false;
    }
    const prev = selected;
    selected = null;
    mismatchCleared = true;
    log.emit(EVENT.SELECTION_CLEARED, { ...head(), placement_id: prev ?? undefined, code: SELECT_CLEAR.MISMATCH });
    return true;
  }

  /** 요청 첫머리에서 화면 강조와 기억한 선택을 대조한다. */
  function verifySelection() {
    if (!view || diverged || !canSelect()) return;
    if (!sameIds(viewSelected(), expectedMarks())) clearMismatch();
  }

  /** 결과에 이번 요청 중 어긋남을 풀었는지와 선택이 실제로 바뀌었는지를 붙인다. */
  function finish(res) {
    const out = { ...res, changed: Boolean(res.changed) || selected !== startSelected, selected };
    if (mismatchCleared) out.mismatchCleared = true;
    mismatchCleared = false;
    return out;
  }

  /** 선택 요청 첫머리. 이번 요청의 기준 상태를 잡는다. */
  function beginSelectRequest() {
    mismatchCleared = false;
    startSelected = selected;
  }

  function rejectSelect(reasons) {
    reasons.forEach((x, i) => {
      log.emit(EVENT.SELECTION_REJECTED, { ...(i === 0 ? head() : { mode }), code: x.code, cause: x.cause, error: x.error });
    });
    return { ok: false, changed: false, selected, reasons };
  }

  /**
   * 화면에 강조를 적용하고, 화면이 보고한 강조가 기대와 같을 때만 메모리에 반영한다.
   * target 이 null 이면 선택을 푼다(cleared 에 이유). 화면이 그대로면 거부하고, 엉뚱하게
   * 바뀌었으면 선택을 풀어 맞춘다(못 풀면 편집을 막는다).
   */
  function applySelection(target, cleared) {
    const before = expectedMarks();
    const want = target === null ? [] : [target];
    // 바꾸다 만 화면이면 선택을 풀어 맞춘다. 풀지도 못하면 편집이 막혔다는 이유를 더한다.
    const settle = (reason) => {
      const blocked = !sameIds(viewSelected(), before) && !clearMismatch();
      return rejectSelect(blocked ? [reason, { code: EDIT_BLOCK.VIEW_STATE_DIVERGED }] : [reason]);
    };
    try {
      view.setSelected(target);
    } catch (e) {
      return settle({ code: SELECT_ERROR.VIEW_SELECT_FAILED, error: errorName(e) });
    }
    const after = viewSelected();
    if (!sameIds(after, want)) return settle({ code: SELECT_ERROR.VIEW_SELECT_FAILED });
    // 화면이 기대대로 강조한 것을 확인했다. 여기부터는 예외가 날 수 없는 대입만 한다.
    const prev = selected;
    selected = target;
    if (target !== null) {
      log.emit(EVENT.VEHICLE_SELECTED, { ...head(), placement_id: target });
      return { ok: true, changed: true, selected: target };
    }
    log.emit(EVENT.SELECTION_CLEARED, { ...head(), placement_id: prev, code: cleared.code, cause: cleared.cause });
    const info = { code: cleared.code, placement_id: prev };
    if (cleared.cause) info.cause = cleared.cause;
    return { ok: true, changed: true, selected: null, cleared: info };
  }

  /**
   * 누름 한 번을 선택 요청으로 처리한다. pick 은 view.pickVehicle 결과
   * ({ ok: true, placementId } | { ok: false, cause }). 선택 도구가 아니면 받지 않는다.
   */
  function requestSelect(pick) {
    if (tool !== TOOL.SELECT) return { ok: false, ignored: true, changed: false, selected, reasons: [] };
    beginSelectRequest();
    verifyView();
    verifySelection();
    const g = selectGate();
    if (!g.ok) return finish(rejectSelect(g.reasons));
    if (!pick?.ok) {
      const cause = Object.values(VEHICLE_PICK_CAUSE).includes(pick?.cause) ? pick.cause : VEHICLE_PICK_CAUSE.UNKNOWN;
      if (!CLEARS_SELECTION.has(cause)) return finish(rejectSelect([{ code: SELECT_ERROR.PICK_FAILED, cause }]));
      if (selected === null) return finish({ ok: true, changed: false, selected: null });
      return finish(applySelection(null, { code: SELECT_CLEAR.PRESS_MISS, cause }));
    }
    const id = pick.placementId;
    // 확정 배치에 없는 ID 는 로그에도 남기지 않는다(화면이 돌려준 값이라 확인 전에는 쓰지 않는다).
    if (typeof id !== "string" || !placements.some((p) => p.placement_id === id)) {
      return finish(rejectSelect([{ code: SELECT_ERROR.UNKNOWN_VEHICLE }]));
    }
    if (id === selected) return finish({ ok: true, changed: false, selected });
    return finish(applySelection(id, null));
  }

  /**
   * Esc 로 선택을 푼다. 추가 중이면 받지 않는다(추가 취소가 먼저다). 이번 대조에서 편집이 막혔으면
   * 성공으로 보고하지 않는다. 원래 막혀 있던 상태의 Esc 는 조용히 둔다.
   */
  function clearSelection() {
    if (tool !== TOOL.SELECT) return { ok: false, ignored: true, changed: false, selected, reasons: [] };
    beginSelectRequest();
    const wasBlocked = diverged;
    verifyView();
    verifySelection();
    if (diverged && !wasBlocked) return finish(rejectSelect([{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED }]));
    if (selected === null) return finish({ ok: true, changed: false, selected: null });
    const g = selectGate();
    if (!g.ok) return finish(rejectSelect(g.reasons));
    return finish(applySelection(null, { code: SELECT_CLEAR.ESCAPE }));
  }

  /** 확정 배치의 독립 사본. 고쳐도 편집 상태에 영향이 없다. 파일 저장이 아니다. */
  function snapshot() {
    return structuredClone({
      scene_id: result.sceneInfo?.scene_id ?? null,
      scene_version: result.sceneInfo?.scene_version ?? null,
      source_kind: result.sceneInfo?.source_kind ?? null,
      contract_version: result.contract?.version ?? null,
      policy_version: policyRead?.ok ? policyRead.policy.version : null,
      placements,
    });
  }

  return Object.freeze({
    gate, beginAdd, cancelAdd, requestAdd, snapshot,
    selectGate, requestSelect, clearSelection, isSelecting,
    isAdding: () => tool === TOOL.ADD,
    /** 지금 켜진 추가 모드의 번호. 추가 모드가 아니면 null. */
    addSession: () => (tool === TOOL.ADD ? session : null),
    /** 지금 선택 도구의 번호. 선택을 받을 수 없으면 null. */
    selectSession: () => (isSelecting() ? session : null),
    /** 선택한 차량 ID. 없으면 null. */
    selectedId: () => selected,
  });
}
