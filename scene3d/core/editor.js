/* scene3d/core/editor.js — 차량 편집 상태(이번 단위: 추가)
   ════════════════════════════════════════════════════════════
   흐름: 준비 확인(gate) → 추가 요청 → 공통 배치 검사(core/placement.js)
         → 확정 기록 완성 → 화면에 붙이기(view.addVehicle) → 메모리 확정.
   유효한 경우에만 확정한다. 무조건 성공시키는 경로를 두지 않는다.

   ★ 화면과 메모리는 함께 바뀌거나 함께 안 바뀐다. 기록(ID 포함)은 화면에 붙이기
     전에 모두 만든다. 붙이기가 실패하면 확정하지 않는다. 붙인 뒤에는 view.vehicleIds()
     가 [기존 ID…, 새 ID] 와 정확히 같을 때만 메모리에 확정한다. 예외 없이 붙지 않았으면
     (화면이 그대로면) 확정하지 않고, 그 밖의 차이면 편집을 막는다(VIEW_STATE_DIVERGED).
     추가 시작과 요청 첫머리에서도 대조해, 이미 어긋난 화면에서는 확정하지 않는다.
   ★ 추가 모드는 여기서 관리한다. 모드가 아닐 때의 클릭은 요청으로 받지 않는다. 한 번
     요청하면 결과와 관계없이 모드를 끝낸다. 추가 모드를 켤 때마다 세션 번호가 바뀌어
     (addSession), 화면 쪽은 누름이 지금 켜진 추가 모드에서 시작됐는지 가릴 수 있다. requestAdd 와 붙이기는 동기라 요청 사이에
     끼어드는 요청이 없다.
   ★ 이번 단위의 화면은 합성 시험 상자(primitive_box, 앞 방향 +x)만 그린다. glTF 모델은
     표시를 구현하지 않았으므로 버튼을 끄고 이유를 보인다.
   ★ 지면 선택 실패 원인은 PICK_CAUSE 한 곳에서 정한다. 목록 밖 원인은 그대로 옮기지
     않고 UNKNOWN 으로 바꾼다(화면 대역이 바뀌어도 로그에 자유 문장이 들어가지 않게).
   ★ 선택·이동·삭제·되돌리기·저장은 이번 범위가 아니다.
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
 * view       { addVehicle(record), vehicleIds() } 또는 null
 * log        core/events.js 로거
 */
export function createEditor({ result, policyRead, view, log = silentLog }) {
  const scene = result.scene;
  const mode = result.mode;
  let placements = [];
  let next = 1;
  let adding = false;
  let session = 0;
  let diverged = false;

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
    adding = false;
    log.emit(EVENT.VIEW_STATE_DIVERGED, { ...head(), code: EDIT_BLOCK.VIEW_STATE_DIVERGED });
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

  /** 추가 모드 시작. 할 수 없으면 모드를 켜지 않고 이유를 돌려준다. */
  function beginAdd() {
    verifyView();
    const g = gate();
    adding = g.ok;
    if (adding) session += 1;
    return g;
  }

  function cancelAdd() {
    adding = false;
  }

  /**
   * 지면 클릭 하나를 추가 요청으로 처리한다. pick 은 view.pickGround 결과
   * ({ ok: true, point: [동, 북] } | { ok: false, cause }).
   */
  function requestAdd(pick) {
    if (!adding) return { ok: false, ignored: true, reasons: [], checks: null };
    adding = false;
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
    isAdding: () => adding,
    /** 지금 켜진 추가 모드의 번호. 추가 모드가 아니면 null. */
    addSession: () => (adding ? session : null),
  });
}
