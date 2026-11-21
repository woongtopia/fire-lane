/* scene3d/core/editor.js — 차량 편집 상태(추가·선택·이동·회전·삭제·되돌리기)
   ════════════════════════════════════════════════════════════
   흐름: 준비 확인(gate) → 추가 요청 → 공통 배치 검사(core/placement.js)
         → 확정 기록 완성 → 화면에 붙이기(view.addVehicle) → 메모리 확정.
   유효한 경우에만 확정한다. 무조건 성공시키는 경로를 두지 않는다.

   ★ 화면과 메모리는 함께 바뀌거나 함께 안 바뀐다. 기록(ID 포함)은 화면에 붙이기
     전에 모두 만든다. 붙이기가 실패하면 확정하지 않는다. 붙인 뒤에는 view.vehicleIds()
     가 [기존 ID…, 새 ID] 와 정확히 같을 때만 메모리에 확정한다. 예외 없이 붙지 않았으면
     (화면이 그대로면) 확정하지 않고, 그 밖의 차이면 편집을 막는다(VIEW_STATE_DIVERGED).
     추가 시작과 요청 첫머리에서도 대조해, 이미 어긋난 화면에서는 확정하지 않는다.
   ★ 도구는 값 하나(tool)다. 평소에는 선택(SELECT)이고 추가를 켜면 ADD, 선택한 차를 끄는
     동안은 MOVE, 회전 고리를 끄는 동안은 ROTATE 다. 여러 모드가 함께 켜질 수 없다. 추가 모드가
     아닐 때의 클릭은 추가 요청으로 받지 않는다. 추가·이동·고리 회전은 한 번 요청하면 결과와 관계없이
     끝난다. 도구가 바뀔 때마다 세션 번호가 바뀌어(addSession·selectSession·moveSession·
     rotateSession), 화면 쪽은 누름이 지금 도구에서
     시작됐는지 가릴 수 있다. 요청과 화면 변경은 동기라 요청 사이에 끼어드는 요청이 없다.
   ★ 선택은 차량 ID 하나(selected)다. 확정 배치·기록·스냅샷에 넣지 않는다. 선택 요청도
     "준비 확인 → 요청 → 검사 → 화면에 강조 → 화면이 보고한 강조 확인 → 메모리 반영"
     순서다. 화면 강조와 기억한 선택이 어긋나면 선택만 풀고 계속한다(2026-09-23 사용자
     결정: 저장 기능이 없어 새로고침하면 놓은 차가 모두 사라지므로). 풀지도 못하면 편집을
     막는다. 선택은 배치를 바꾸지 않으므로 배치 정책이 없어도 된다(selectGate).
   ★ 이동은 선택한 차량(화면이 보라색으로 강조한 차)만 옮긴다. 끌기를 시작하면 도구가
     MOVE 가 되고(beginMove), 끄는 동안의 임시 위치는 확정 배치를 바꾸지 않는다(previewMove).
     뗄 때(commitMove) 추가와 같은 순서로 "준비 확인 → 선택 대조 → 공통 배치 검사(자기
     자신은 비교에서 뺀다) → 확정 기록 완성 → 화면에서 옮기기(view.moveVehicle) → 화면이
     보고한 위치(view.vehiclePose) 확인 → 메모리 확정" 을 거친다. 화면이 그대로면 확정하지
     않고, 그 밖의 차이면 편집을 막는다. 거부·취소·실패 때는 이전 확정 배치가 그대로다.
     방향은 기록의 heading_basis 로 정한다. 돌린 적 없는 차(AREA_DEFAULT)는 놓을 구역의 기본
     방향을 따라 다른 방향의 구역으로 옮기면 방향도 바뀌고, 사용자가 돌린 차(USER_SET)는 절대
     방향을 유지한다(2026-09-29 사용자 결정 "절대 방향 유지").
   ★ 회전은 선택한 차량 하나의 방향만 바꾼다(중심·구역·ID·목록 순서는 그대로). 회전 고리 끌기
     (beginRotate → previewRotate → commitRotate)와 버튼·키·각도 입력(requestRotate)이 같은 확정
     경로를 쓴다: 준비 확인 → 선택 대조 → 같은 중심에서 새 방향으로 공통 배치 검사(자기 자신은
     뺀다) → 확정 기록(USER_SET) → 화면에서 옮기기·자세 확인(commitPose, 이동과 같다) → 메모리
     확정. 각도 입력 오류는 고치지 않고 거부한다. 방향은 0 이상 360 미만으로 기록한다.
   ★ 미리보기(previewAdd·previewMove·previewRotate)는 확정과 같은 판정 함수(evaluate)를 쓴다.
     상태를 바꾸지 않고 사건도 남기지 않는다(포인터를 움직일 때마다 불린다).
   ★ 삭제는 선택 도구에서 선택한 확정 차량 하나만 받는다. 정책 없이도 가능하지만 화면의
     차량 목록·강조를 먼저 대조하고, 지운 뒤 남은 목록 순서와 선택 해제까지 확인해야 확정한다.
     일부만 지워졌거나 확인할 수 없으면 이전 기록을 보존하고 편집을 막는다.
   ★ 화면이 옮기지 못했을 때는 실패한 단계(MOVE_VIEW_CAUSE)와 오류 종류를 남긴다. 편집을 막은
     결과에는 blocked 를 붙인다(확정 기록은 보존했지만 화면이 원래대로인지 확인하지 못했다).
   ★ 미리보기 그리기·화면 사건 처리 중 예상 밖 오류는 app 이 잡아 abortOnError 로 넘긴다.
     진행 중인 추가·이동·고리 회전을 취소하고 unexpected_error 를 남긴 뒤 화면을 대조한다.
   ★ 이번 단위의 화면은 합성 시험 상자(primitive_box, 앞 방향 +x)만 그린다. glTF 모델은
     표시를 구현하지 않았으므로 버튼을 끄고 이유를 보인다.
   ★ 지면 선택 실패 원인은 PICK_CAUSE 한 곳에서 정한다. 목록 밖 원인은 그대로 옮기지
     않고 UNKNOWN 으로 바꾼다(화면 대역이 바뀌어도 로그에 자유 문장이 들어가지 않게).
   ★ 되돌리기는 같은 세션의 확정 변경(추가·이동·회전·삭제)만 역순으로 취소한다(core/history.js).
     화면의 ID·자세·강조를 전후 대조한 뒤에만 기록을 바꾸고 이력을 소비한다. 선택과 ID 발급
     순서는 되돌리지 않는다. 저장·다시 실행(Redo)은 없다. 새로 놓은 차를 자동으로 선택하지 않는다.
   ════════════════════════════════════════════════════════════ */
import { EVENT, errorName, safeLogId, silentLog } from "./events.js";
import { normalizeDeg } from "./geometry.js";
import { EDIT_KIND, UNDO_ERROR, UNDO_VIEW_CAUSE, createHistory, undoTarget } from "./history.js";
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
  OUTSIDE_VIEW: "OUTSIDE_VIEW",
  VIEW_HAS_NO_SIZE: "VIEW_HAS_NO_SIZE",
  UNKNOWN: "UNKNOWN_PICK_CAUSE",
});

/**
 * 편집 도구. 값 하나라 여러 모드가 함께 켜질 수 없다. MOVE 는 선택한 차를 끄는 동안, ROTATE 는
 * 선택한 차의 회전 고리를 끄는 동안만 켜진다(버튼·키·각도 입력 회전은 선택 도구에서 바로 확정한다).
 */
export const TOOL = Object.freeze({ SELECT: "SELECT", ADD: "ADD", MOVE: "MOVE", ROTATE: "ROTATE" });

/**
 * 확정 기록의 방향이 어디서 왔는가(heading_basis). 이동할 때의 방향을 정한다.
 * AREA_DEFAULT 놓은 구역의 기본 방향(추가 그대로). 다른 구역으로 옮기면 그 구역의 방향을 따른다.
 * USER_SET     사용자가 돌린 방향. 다른 구역으로 옮겨도 이 절대 방향을 유지한다.
 */
export const HEADING_BASIS = Object.freeze({ AREA_DEFAULT: "AREA_DEFAULT", USER_SET: "USER_SET" });

/** 이동을 시작하지 않았거나 거부한 이유. 지면 점이 없을 때는 추가와 같은 코드를 쓴다. */
export const MOVE_ERROR = Object.freeze({
  VIEW_CANNOT_MOVE: "VIEW_CANNOT_MOVE",
  NOT_SELECTED: "MOVE_TARGET_NOT_SELECTED",
  NO_GROUND_POINT: ADD_ERROR.NO_GROUND_POINT,
  VIEW_MOVE_FAILED: "VIEW_MOVE_FAILED",
});

/**
 * 화면에서 옮기기(view.moveVehicle — 이동·회전이 함께 쓴다)가 실패한 단계(거부 사건의 cause).
 * 유지보수 때 옮기기 함수와 위치 확인 함수 중 어디가 고장 났는지 가르려고 둔다. 오류는 종류 이름만
 * error 로 남기고 본문·좌표는 남기지 않는다. 자세는 중심과 방향을 함께 뜻한다.
 * NOT_MOVED        예외 없이 끝났지만 화면 자세가 옛 자세 그대로다(거부하고 계속)
 * MOVED_ELSEWHERE  새 자세도 옛 자세도 아닌 자세로 놓았다(편집 차단)
 * THREW_AFTER_MOVE 새 자세로 바꾼 뒤 예외를 던졌다(편집 차단)
 * POSE_UNREADABLE  바꾼 뒤 화면 자세를 읽지 못했다(편집 차단)
 */
export const MOVE_VIEW_CAUSE = Object.freeze({
  NOT_MOVED: "VIEW_DID_NOT_MOVE",
  MOVED_ELSEWHERE: "VIEW_MOVED_ELSEWHERE",
  THREW_AFTER_MOVE: "VIEW_THREW_AFTER_MOVE",
  POSE_UNREADABLE: "VIEW_POSE_UNREADABLE",
});

/**
 * 회전을 시작하지 않았거나 거부한 이유. 회전은 배치를 바꾸므로 추가·이동과 같은 준비 판정(gate)도 쓴다.
 * INVALID_ANGLE 각도가 유한한 숫자가 아니거나 0 이상 360 미만이 아니다(고치지 않고 거부한다)
 * NO_ANGLE      고리로 가리킨 곳에서 방향을 정하지 못했다(지면 평면을 가리키지 않았거나 차 중심). 끄는 중 미리보기와 뗌 확정이 함께 쓴다
 */
export const ROTATE_ERROR = Object.freeze({
  TOOL_NOT_SELECT: "ROTATE_TOOL_NOT_SELECT",
  NOT_SELECTED: "ROTATE_TARGET_NOT_SELECTED",
  VIEW_CANNOT_ROTATE: "VIEW_CANNOT_ROTATE",
  INVALID_ANGLE: "ROTATE_ANGLE_INVALID",
  NO_ANGLE: "ROTATE_NO_ANGLE",
  VIEW_ROTATE_FAILED: "VIEW_ROTATE_FAILED",
});

/** 선택한 확정 차량 하나의 삭제를 거부한 이유. 삭제는 배치 정책을 요구하지 않는다. */
export const DELETE_ERROR = Object.freeze({
  TOOL_NOT_SELECT: "DELETE_TOOL_NOT_SELECT",
  NOT_SELECTED: "DELETE_TARGET_NOT_SELECTED",
  VIEW_CANNOT_DELETE: "VIEW_CANNOT_DELETE",
  VIEW_DELETE_FAILED: "VIEW_DELETE_FAILED",
});

/** 삭제 실패 단계. 오류 종류만 함께 기록하며 오류 본문이나 화면이 돌려준 임의 ID는 남기지 않는다. */
export const DELETE_VIEW_CAUSE = Object.freeze({
  NOT_DELETED: "VIEW_DID_NOT_DELETE",
  THREW_AFTER_DELETE: "VIEW_THREW_AFTER_DELETE",
  IDS_MISMATCH: "VIEW_DELETE_IDS_MISMATCH",
  SELECTION_NOT_CLEARED: "VIEW_DELETE_SELECTION_NOT_CLEARED",
  IDS_UNREADABLE: "VIEW_DELETE_IDS_UNREADABLE",
  SELECTION_UNREADABLE: "VIEW_DELETE_SELECTION_UNREADABLE",
});

/**
 * 편집 중 예상 밖 오류가 난 곳(unexpected_error 의 code). app 이 미리보기·화면 사건·뷰 콜백의
 * 오류를 모아 editor.abortOnError 로 넘긴다.
 */
export const EDIT_FAULT = Object.freeze({
  PREVIEW_FAILED: "PREVIEW_FAILED",
  HANDLER_FAILED: "EDIT_HANDLER_FAILED",
  VIEW_RENDER_FAILED: "VIEW_RENDER_FAILED",
});

/**
 * 오류 뒤 정리에서 화면이 편집 상태를 보여 주지 못해 편집을 막은 원인(view_state_diverged 의 cause).
 * PREVIEW_NOT_CLEARED 미리보기를 지우지 못했다(확정 상태가 아닌 차가 남았을 수 있다)
 * VIEW_NOT_REDRAWN    3D 화면을 다시 그리지 못했다(화면에 보이는 것이 옛 상태일 수 있다)
 */
export const FAULT_BLOCK = Object.freeze({
  PREVIEW_NOT_CLEARED: "PREVIEW_NOT_CLEARED",
  VIEW_NOT_REDRAWN: "VIEW_NOT_REDRAWN",
});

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
  DELETE: "VEHICLE_DELETED",
  UNDO: "EDIT_UNDONE",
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
/** 화면이 보고한 자세가 쓸 수 있는 형식인가(중심 [동, 북]과 유한한 방향). */
const isPose = (p) => Boolean(p) && isPoint(p.center_m) && typeof p.heading_deg === "number" && Number.isFinite(p.heading_deg);
/** 화면이 보고한 자세 a 가 기록 b 의 중심·방향과 정확히 같은가. 화면 값은 확인 전이라 형식부터 본다. */
const samePose = (a, b) => isPose(a)
  && a.center_m[0] === b.center_m[0] && a.center_m[1] === b.center_m[1] && a.heading_deg === b.heading_deg;
/** error 가 있을 때만 붙인다(결과·기록에 빈 키를 만들지 않는다). */
const withError = (reason, error) => (error === undefined ? reason : { ...reason, error });
const knownCause = (pick) => (Object.values(PICK_CAUSE).includes(pick?.cause) ? pick.cause : PICK_CAUSE.UNKNOWN);

/**
 * result     settleView 가 돌려준 결과
 * policyRead loadPolicy 결과({ ok, policy } | { ok: false, code })
 * view       { addVehicle(record), vehicleIds(), setSelected(id|null), selectedIds(),
 *              moveVehicle(record), vehiclePose(id), removeVehicle(id), restoreVehicle(record, index) } 또는 null
 *            setSelected 는 없는 ID면 아무것도 바꾸기 전에 던진다. selectedIds 는 강조한 차량 ID 배열이다.
 *            addVehicle·moveVehicle 은 차량의 강조와 차량 목록 순서를 바꾸지 않는다.
 *            moveVehicle 은 같은 ID 차량을 새 기록의 자리·방향으로 옮기며 모두 되거나 아무것도 바뀌지
 *            않는다. vehiclePose 는 화면 차량의 { center_m, heading_deg }(없으면 null)다.
 *            선택 함수가 없는 화면이면 선택만 막고 추가는 계속한다. 이동 함수가 없으면 이동·회전만 막는다
 *            (회전도 moveVehicle·vehiclePose 로 바꾸고 확인한다).
 *            removeVehicle 은 해당 차량 하나와 그 강조만 지우고 나머지 차량의 순서를 보존한다.
 *            삭제 함수가 없으면 삭제만 막는다. 삭제 뒤 ID 목록·강조를 확인한 뒤에만 기록을 바꾼다.
 *            restoreVehicle은 삭제 취소용으로 원래 ID 차량을 원래 순서에 다시 만든다.
 *            되돌리기는 해당 역연산 함수와 vehiclePose가 없으면 막는다(VE-B와 맞출 항목).
 *            누른 곳 판정 pickVehicle(x, y) → { ok: true, placementId } | { ok: false, cause },
 *            지면 판정 pickGround(x, y, 무시할 차량 ID) 와 미리보기 표시(showPreview·hidePreview), 회전
 *            고리(showRotateHandle·hideRotateHandle·pickRotateHandle·pickGroundPlane)는 app 이
 *            부른다(VE-B 와 맞출 항목).
 * log        core/events.js 로거
 */
export function createEditor({ result, policyRead, view, log = silentLog }) {
  const scene = result.scene;
  const mode = result.mode;
  let placements = [];
  const history = createHistory();
  let next = 1;
  let tool = TOOL.SELECT;
  let session = 0;
  let diverged = false;
  let selected = null;
  let movingId = null;          // 끌고 있는 차량 ID. 도구가 MOVE 일 때만 값이 있다
  let rotatingId = null;        // 고리를 돌리고 있는 차량 ID. 도구가 ROTATE 일 때만 값이 있다
  let mismatchCleared = false;  // 이번 요청 중 어긋난 선택을 풀었는가(결과에 붙인다)
  let startSelected = null;     // 이번 선택 요청을 시작할 때의 선택(결과의 changed 를 사실대로 적는다)

  /** 도구를 바꾼다. 바뀔 때만 세션 번호를 올린다. MOVE·ROTATE 를 벗어나면 다루던 차량도 잊는다. */
  function setTool(next) {
    if (tool !== next) {
      tool = next;
      session += 1;
      if (next !== TOOL.MOVE) movingId = null;
      if (next !== TOOL.ROTATE) rotatingId = null;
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

  /** 편집을 막는다. detail 은 막은 원인({ cause, error }, 목록에 있는 코드와 오류 종류만)이다. */
  function markDiverged(detail = {}) {
    diverged = true;
    setTool(TOOL.SELECT);
    log.emit(EVENT.VIEW_STATE_DIVERGED, { ...head(), code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: detail.cause, error: detail.error });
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

  /** 거부 사건을 이유마다 한 줄씩 남긴다. 삭제는 자체 사전·사후 대조를 하므로 중복 조회를 끈다. */
  function logRejected(event, reasons, extra = {}, { checkView = true } = {}) {
    reasons.forEach((x, i) => {
      log.emit(event, {
        ...(i === 0 ? head() : { mode }), ...extra,
        code: x.code, cause: x.cause, area_id: safeLogId(x.area_id), against_id: safeLogId(x.against_id),
        check: ["edit_area", "building", "vehicle", "road"].includes(x.check) ? x.check : undefined, error: x.error,
      });
    });
    if (checkView) verifyView();
  }

  function reject(reasons, checks = null) {
    logRejected(EVENT.PLACEMENT_REJECTED, reasons);
    return { ok: false, reasons, checks, blocked: diverged };
  }

  function basisOf(area, policyBasis) {
    // 값 상태가 계약에 있는 입력만 본다. 고정 객체의 값 상태가 계약에 생기면 여기서 함께 본다.
    // 사용자가 돌린 방향(USER_SET)도 구역 방향의 값 상태를 함께 본다. 근거를 올리지 않는 쪽이며,
    // 화면 문구는 이때 방향을 실제값이 아니라 사용자가 돌린 값으로 적는다(app/status-text.js basisText).
    const statuses = [scene.vehicle_asset.value_status, area.value_status, area.vehicle_heading.value_status];
    const allActual = statuses.every((s) => s === VALUE_STATUS.ACTUAL);
    return policyBasis === POLICY_BASIS.AGREED && allActual && MODE[mode] === SOURCE_KIND.REAL
      ? PLACEMENT_BASIS.AGREED_POLICY : PLACEMENT_BASIS.TEST_CONDITION;
  }

  /**
   * 차량 중심 point 에 놓는 후보를 공통 배치 검사로 판정한다. 추가·이동·회전·미리보기가 모두 이 함수를
   * 쓴다. excludeId 는 비교에서 뺄 확정 차량(옮기거나 돌리는 자기 자신). heading 이 null 이면 구역의
   * 기본 방향이다. 정책이 준비된 뒤에만 부른다.
   * → { ok, reasons, checks, area(구역을 못 고르면 null), check(checkPlacement 결과 또는 null) }
   */
  function evaluate(point, excludeId, heading = null) {
    const picked = pickArea(point, scene.edit_areas);
    if (!picked.ok) return { ok: false, reasons: picked.reasons, checks: picked.checks, area: null, check: null };
    const check = checkPlacement({
      candidate: { center: point, area: picked.area, dims: scene.vehicle_asset.dimensions_m, heading },
      buildings: scene.base_objects.filter((o) => o.role === "building"),
      others: placements.filter((p) => p.placement_id !== excludeId),
      rules: rulesForMode(policyRead.policy, mode).rules,
    });
    return { ok: check.ok, reasons: check.reasons, checks: check.checks, area: picked.area, check };
  }

  /**
   * 검사를 통과한 후보로 확정 기록을 만든다. 추가·이동·회전이 같은 모양의 기록을 쓴다.
   * headingBasis 는 HEADING_BASIS 값(방향이 구역 기본인지 사용자가 돌린 것인지).
   */
  function recordFor(placementId, point, area, check, headingBasis) {
    const asset = scene.vehicle_asset;
    const policyBasis = rulesForMode(policyRead.policy, mode).basis;
    return deepFreeze({
      placement_id: placementId,
      asset_id: asset.asset_id,
      area_id: area.area_id,
      center_m: [point[0], point[1]],
      heading_deg: check.heading,
      heading_basis: headingBasis,
      size_basis: asset.size_basis,
      dimensions_m: { length: asset.dimensions_m.length, width: asset.dimensions_m.width, height: asset.dimensions_m.height },
      footprint_m: check.footprint.map(([e, n]) => [e, n]),
      policy_version: policyRead.policy.version,
      policy_basis: policyBasis,
      basis: basisOf(area, policyBasis),
      checks: { ...check.checks },
    });
  }

  /**
   * 중심 point·방향 heading(null 이면 구역 기본) 후보의 미리보기. 확정과 같은 판정을 내고 그릴 자세를
   * 붙인다. 구역을 못 고르면 자세가 없다(pose: null). 상태를 바꾸거나 사건을 남기지 않는다.
   * → { ok, pose: { center_m, heading_deg, dimensions_m } | null, reasons, checks }
   */
  function previewAt(point, excludeId, heading) {
    const ev = evaluate(point, excludeId, heading);
    const d = scene.vehicle_asset.dimensions_m;
    const pose = ev.check
      ? { center_m: [point[0], point[1]], heading_deg: ev.check.heading,
        dimensions_m: { length: d.length, width: d.width, height: d.height } }
      : null;
    return { ok: ev.ok, pose, reasons: ev.reasons, checks: ev.checks };
  }

  /** 지면 판정 pick 을 받은 미리보기(추가·이동). 지면 점이 없으면 자세가 없다. */
  function preview(pick, excludeId, heading = null) {
    if (!pick?.ok || !isPoint(pick.point)) {
      return { ok: false, pose: null, reasons: [{ code: ADD_ERROR.NO_GROUND_POINT, cause: knownCause(pick) }], checks: null };
    }
    return previewAt(pick.point, excludeId, heading);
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
    if (!pick?.ok || !isPoint(pick.point)) return reject([{ code: ADD_ERROR.NO_GROUND_POINT, cause: knownCause(pick) }]);

    const ev = evaluate(pick.point, null);
    if (!ev.ok) return reject(ev.reasons, ev.checks);
    const record = recordFor(`veh-${next}`, pick.point, ev.area, ev.check, HEADING_BASIS.AREA_DEFAULT);

    const before = placements.map((p) => p.placement_id);
    try {
      view.addVehicle(record);
    } catch (e) {
      return reject([{ code: ADD_ERROR.VIEW_ATTACH_FAILED, error: errorName(e) }], ev.checks);
    }
    const after = viewIds();
    if (!sameIds(after, [...before, record.placement_id])) {
      if (sameIds(after, before)) {
        return reject([{ code: ADD_ERROR.VIEW_ATTACH_FAILED, cause: NOT_ATTACHED }], ev.checks);
      }
      markDiverged();
      return reject([{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED }], ev.checks);
    }
    // 화면에 붙은 것을 확인했다. 여기부터는 예외가 날 수 없는 대입만 한다.
    history.record(EDIT_KIND.ADD, null, record, placements.length);
    placements = [...placements, record];
    next += 1;
    log.emit(EVENT.PLACEMENT_COMMITTED, {
      ...head(), placement_id: record.placement_id, area_id: safeLogId(record.area_id),
    });
    return { ok: true, record, reasons: [], checks: ev.checks };
  }

  /** 추가 모드에서 포인터가 가리키는 곳의 미리보기. 추가 모드가 아니면 null. */
  function previewAdd(pick) {
    return tool === TOOL.ADD ? preview(pick, null) : null;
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
    try { view.setSelected(null); } catch (error) {
      // 해제 뒤 예외여도 아래 확인으로 복구할 수 있다. 실패했던 호출의 원인은 따로 보존한다.
      log.emit(EVENT.SELECTION_REJECTED, { ...head(), code: SELECT_ERROR.VIEW_SELECT_FAILED,
        phase: "CLEAR_MISMATCH", error: errorName(error) });
    }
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

  // ── 삭제 ──────────────────────────────────────────────

  /** 버튼과 요청이 함께 쓰는 순수 판정. 배치 정책은 필요 없고 확정 차량의 선택만 삭제 대상이다. */
  function deleteGate() {
    const reasons = [...selectGate().reasons];
    if (tool !== TOOL.SELECT) reasons.push({ code: DELETE_ERROR.TOOL_NOT_SELECT });
    if (view && (typeof view.removeVehicle !== "function" || typeof view.vehicleIds !== "function")) {
      reasons.push({ code: DELETE_ERROR.VIEW_CANNOT_DELETE });
    }
    if (selected === null || !placements.some((p) => p.placement_id === selected)) {
      reasons.push({ code: DELETE_ERROR.NOT_SELECTED });
    }
    return { ok: reasons.length === 0, reasons };
  }

  /** 삭제 전후 목록을 독립 사본으로 읽는다. 읽기 오류 종류를 보존하고 빈칸 배열도 거부한다. */
  function readDeleteList(method, cause) {
    try {
      const value = view[method]();
      const ids = Array.isArray(value) ? Array.from(value) : null;
      if (ids && ids.every((id) => typeof id === "string")) return { ids };
      return { ids: null, reason: { code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause } };
    } catch (e) {
      return { ids: null, reason: { code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause, error: errorName(e) } };
    }
  }

  function readDeleteState() {
    const ids = readDeleteList("vehicleIds", DELETE_VIEW_CAUSE.IDS_UNREADABLE);
    const marks = readDeleteList("selectedIds", DELETE_VIEW_CAUSE.SELECTION_UNREADABLE);
    return { ids: ids.ids, marks: marks.ids, reasons: [ids.reason, marks.reason].filter(Boolean) };
  }

  /** 삭제 결과의 changed 는 확정 차량이 지워졌을 때만 true다. 선택 복구는 별도 표시한다. */
  function rejectDelete(id, reasons) {
    logRejected(EVENT.DELETE_REJECTED, reasons, { placement_id: id ?? undefined }, { checkView: false });
    const out = { ok: false, changed: false, selected, reasons };
    if (id !== null) out.placementId = id;
    if (diverged) out.blocked = true;
    if (mismatchCleared) out.mismatchCleared = true;
    mismatchCleared = false;
    return out;
  }

  function blockDelete(id, reasons) {
    markDiverged(reasons.find((r) => r.code === EDIT_BLOCK.VIEW_STATE_DIVERGED));
    return rejectDelete(id, reasons);
  }

  /**
   * 사전 강조가 어긋났으면 삭제하지 않고 선택만 푼다. 복구의 읽기 실패도 원인과 오류 종류를 남긴다.
   * 이 정리가 차량 목록까지 바꾸었으면 단순 선택 복구가 아니므로 편집을 막는다.
   */
  function recoverDeleteSelection(id, before) {
    let recoveryError;
    try { view.setSelected(null); } catch (e) { recoveryError = errorName(e); }
    const after = readDeleteState();
    if (after.reasons.length) {
      if (recoveryError !== undefined) after.reasons.push({ code: SELECT_ERROR.VIEW_SELECT_FAILED, error: recoveryError });
      return blockDelete(id, after.reasons);
    }
    if (!sameIds(after.ids, before) || !sameIds(after.marks, [])) {
      const cause = !sameIds(after.ids, before) ? DELETE_VIEW_CAUSE.IDS_MISMATCH : DELETE_VIEW_CAUSE.SELECTION_NOT_CLEARED;
      return blockDelete(id, [withError({ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause }, recoveryError)]);
    }
    selected = null;
    mismatchCleared = true;
    log.emit(EVENT.SELECTION_CLEARED, { ...head(), placement_id: id, code: SELECT_CLEAR.MISMATCH });
    return rejectDelete(id, [withError({ code: DELETE_ERROR.NOT_SELECTED, cause: SELECT_CLEAR.MISMATCH }, recoveryError)]);
  }

  /**
   * 선택한 확정 차량 하나만 지운다. 화면의 남은 ID 순서·강조 해제가 확인돼야 메모리도 확정한다.
   * 화면이 그대로면 거부하고 계속하며, 일부 삭제·조회 실패·삭제 후 예외이면 기록을 보존하고 막는다.
   * 선택 도구의 요청은 거부돼도 세션을 바꿔, 버튼을 누르기 전에 시작한 선택·이동 누름을 무효화한다.
   * 추가·이동 중에는 도구·세션·임시 상태를 바꾸지 않는다.
   */
  function requestDelete() {
    const id = selected;
    log.emit(EVENT.DELETE_REQUESTED, { ...head(), placement_id: id ?? undefined });
    if (tool !== TOOL.SELECT) return rejectDelete(id, [{ code: DELETE_ERROR.TOOL_NOT_SELECT }]);
    session += 1;
    mismatchCleared = false;
    const g = deleteGate();
    if (!g.ok) return rejectDelete(id, g.reasons);

    const before = placements.map((p) => p.placement_id);
    const start = readDeleteState();
    if (start.reasons.length) return blockDelete(id, start.reasons);
    if (!sameIds(start.ids, before)) {
      return blockDelete(id, [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: DELETE_VIEW_CAUSE.IDS_MISMATCH }]);
    }
    if (!sameIds(start.marks, [id])) return recoverDeleteSelection(id, before);

    const remaining = placements.filter((p) => p.placement_id !== id);
    const want = remaining.map((p) => p.placement_id);
    let removeError;
    try { view.removeVehicle(id); } catch (e) { removeError = errorName(e); }
    const after = readDeleteState();
    if (after.reasons.length) {
      // 조회 오류가 삭제 함수 오류를 덮지 않도록 둘 다 남긴다.
      if (removeError !== undefined) after.reasons.push({ code: DELETE_ERROR.VIEW_DELETE_FAILED, error: removeError });
      return blockDelete(id, after.reasons);
    }
    if (removeError === undefined && sameIds(after.ids, want) && sameIds(after.marks, [])) {
      // 화면 삭제와 선택 해제를 확인했다. 여기부터는 예외가 날 수 없는 대입만 한다.
      history.record(EDIT_KIND.DELETE, placements.find((p) => p.placement_id === id), null,
        placements.findIndex((p) => p.placement_id === id));
      placements = remaining;
      selected = null;
      log.emit(EVENT.VEHICLE_DELETED, { ...head(), placement_id: id });
      log.emit(EVENT.SELECTION_CLEARED, { ...head(), placement_id: id, code: SELECT_CLEAR.DELETE });
      return { ok: true, changed: true, placementId: id, selected: null, reasons: [] };
    }
    if (sameIds(after.ids, before) && sameIds(after.marks, [id])) {
      return rejectDelete(id, [removeError === undefined
        ? { code: DELETE_ERROR.VIEW_DELETE_FAILED, cause: DELETE_VIEW_CAUSE.NOT_DELETED }
        : { code: DELETE_ERROR.VIEW_DELETE_FAILED, error: removeError }]);
    }
    let cause;
    if (!sameIds(after.ids, want)) cause = DELETE_VIEW_CAUSE.IDS_MISMATCH;
    else if (!sameIds(after.marks, [])) cause = DELETE_VIEW_CAUSE.SELECTION_NOT_CLEARED;
    else cause = DELETE_VIEW_CAUSE.THREW_AFTER_DELETE;
    return blockDelete(id, [withError({ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause }, removeError)]);
  }

  // ── 이동 ──────────────────────────────────────────────

  const canMove = () => Boolean(view) && typeof view.moveVehicle === "function" && typeof view.vehiclePose === "function";

  /** 이동을 할 수 있는가. 확정 배치를 바꾸므로 추가와 같은 판정(gate)에 화면의 이동 기능을 더한다. */
  function moveGate() {
    const reasons = [...gate().reasons];
    if (view && !canMove()) reasons.push({ code: MOVE_ERROR.VIEW_CANNOT_MOVE });
    return { ok: reasons.length === 0, reasons };
  }

  /** 화면이 보고한 차량 자세. → { pose }(형식은 부른 쪽이 isPose 로 본다) | { pose: null, error: 오류 종류 } */
  function readPose(id) {
    try {
      return { pose: view.vehiclePose(id) ?? null };
    } catch (e) {
      return { pose: null, error: errorName(e) };
    }
  }

  /**
   * 결과에 이번 요청 중 어긋난 선택을 풀었는지 붙이고 표시를 되돌린다. 편집이 막혀 있으면
   * blocked 를 붙인다. 이때 확정 기록은 보존했지만 화면 상태가 달라 "원래 자리 그대로"라고 말할 수 없다.
   */
  function moveResult(res) {
    const out = { ...res, selected };
    if (mismatchCleared) out.mismatchCleared = true;
    if (diverged) out.blocked = true;
    mismatchCleared = false;
    return out;
  }

  function rejectMove(id, reasons, checks = null) {
    logRejected(EVENT.MOVE_REJECTED, reasons, { placement_id: id });
    return moveResult({ ok: false, changed: false, placementId: id, reasons, checks });
  }

  /**
   * 선택한 차량 target 을 끌기 시작한다(포인터가 처음 움직일 때). 선택 도구가 아니면 받지 않는다.
   * 이동할 수 없거나 target 이 지금 강조된 선택이 아니면 도구를 바꾸지 않고 이유를 돌려준다.
   * 시작은 확정 배치를 바꾸지 않아 사건을 남기지 않는다(추가 모드 시작과 같다).
   */
  function beginMove(target) {
    if (tool !== TOOL.SELECT) return { ok: false, ignored: true, reasons: [] };
    mismatchCleared = false;
    verifyView();
    verifySelection();
    const g = moveGate();
    if (!g.ok) return moveResult({ ok: false, stage: "begin", reasons: g.reasons });
    if (selected === null || target !== selected) {
      return moveResult({ ok: false, stage: "begin", reasons: [{ code: MOVE_ERROR.NOT_SELECTED }] });
    }
    setTool(TOOL.MOVE);
    movingId = target;
    return moveResult({ ok: true, stage: "begin", placementId: target });
  }

  /**
   * 옮길 때 쓸 방향. 사용자가 돌린 차는 그 절대 방향을 유지하고, 아니면 null(놓을 구역의 기본 방향)이다.
   * 2026-09-29 사용자 결정 "절대 방향 유지". 돌린 적 없는 차는 이동 기능의 기존 규칙 그대로다.
   */
  const keptHeading = (record) => (record?.heading_basis === HEADING_BASIS.USER_SET ? record.heading_deg : null);
  const placementOf = (id) => placements.find((p) => p.placement_id === id);

  /** 끄는 동안 포인터가 가리키는 곳의 미리보기. 끌고 있는 차는 비교에서 뺀다. 이동 중이 아니면 null. */
  function previewMove(pick) {
    return tool === TOOL.MOVE ? preview(pick, movingId, keptHeading(placementOf(movingId))) : null;
  }

  /**
   * 뗀 곳(pick 은 view.pickGround 결과)으로 끌던 차를 옮긴다. 결과와 관계없이 이동은 끝난다.
   * 유효하고 화면이 새 자리를 보고할 때만 메모리에 확정한다.
   */
  function commitMove(pick) {
    if (tool !== TOOL.MOVE) return { ok: false, ignored: true, changed: false, reasons: [], checks: null };
    const id = movingId;
    setTool(TOOL.SELECT);
    mismatchCleared = false;
    verifyView();
    verifySelection();
    const g = moveGate();
    if (!g.ok) return rejectMove(id, g.reasons);
    const prev = placements.find((p) => p.placement_id === id);
    // 끄는 사이 강조가 어긋나 선택이 풀렸으면 사용자가 보는 보라색 차와 옮길 차가 같다고 할 수 없다.
    if (selected !== id || !prev) return rejectMove(id, [{ code: MOVE_ERROR.NOT_SELECTED }]);
    if (!pick?.ok || !isPoint(pick.point)) return rejectMove(id, [{ code: MOVE_ERROR.NO_GROUND_POINT, cause: knownCause(pick) }]);

    const ev = evaluate(pick.point, id, keptHeading(prev));
    if (!ev.ok) return rejectMove(id, ev.reasons, ev.checks);
    const record = recordFor(id, pick.point, ev.area, ev.check, prev.heading_basis);
    // 같은 자리·방향이면 입력이 같아 판정도 같다. 화면을 건드리지 않고 사건도 남기지 않는다.
    if (samePose(record, prev)) return moveResult({ ok: true, changed: false, record: prev, reasons: [], checks: ev.checks });
    return commitPose(EDIT_KIND.MOVE, prev, record, ev.checks);
  }

  /**
   * 검사를 통과한 새 기록 record 로 화면의 같은 ID 차량을 옮기고(view.moveVehicle), 화면이 보고한 자세가
   * 새 기록과 같을 때만 메모리에 확정한다. 이동·회전이 함께 쓴다(kind 는 EDIT_KIND.MOVE·ROTATE).
   * 화면이 옛 자세 그대로면 거부하고 계속하며, 그 밖의 차이면 실패 단계를 남기고 편집을 막는다.
   */
  function commitPose(kind, prev, record, checks) {
    const rotate = kind === EDIT_KIND.ROTATE;
    const failed = rotate ? ROTATE_ERROR.VIEW_ROTATE_FAILED : MOVE_ERROR.VIEW_MOVE_FAILED;
    const rejectPose = rotate ? rejectRotate : rejectMove;
    const id = prev.placement_id;
    let moveError;
    try {
      view.moveVehicle(record);
    } catch (e) {
      moveError = errorName(e);
    }
    const read = readPose(id);
    const now = read.pose;
    if (moveError === undefined && samePose(now, record)) {
      // 화면이 새 자세를 보고했다. 여기부터는 예외가 날 수 없는 대입만 한다. 목록 순서는 그대로다.
      history.record(kind, prev, record, placements.findIndex((p) => p.placement_id === id));
      placements = placements.map((p) => (p.placement_id === id ? record : p));
      log.emit(rotate ? EVENT.VEHICLE_ROTATED : EVENT.VEHICLE_MOVED,
        { ...head(), placement_id: id, area_id: safeLogId(record.area_id) });
      return moveResult({ ok: true, changed: true, record, previous: prev, reasons: [], checks });
    }
    if (samePose(now, prev)) {
      // 화면 자세가 옛 자세임을 확인했다. 화면과 메모리가 같아 편집은 계속한다.
      return rejectPose(id, [moveError === undefined
        ? { code: failed, cause: MOVE_VIEW_CAUSE.NOT_MOVED }
        : { code: failed, error: moveError }], checks);
    }
    // 화면과 메모리가 같다고 할 수 없다. 어느 단계가 실패했는지와 오류 종류를 남기고 편집을 막는다.
    let detail;
    if (!isPose(now)) detail = withError({ cause: MOVE_VIEW_CAUSE.POSE_UNREADABLE }, read.error);
    else if (samePose(now, record)) detail = withError({ cause: MOVE_VIEW_CAUSE.THREW_AFTER_MOVE }, moveError);
    else detail = withError({ cause: MOVE_VIEW_CAUSE.MOVED_ELSEWHERE }, moveError);
    const reasons = [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, ...detail }];
    // 자세를 못 읽었으면 detail 의 오류는 읽기 오류다. 옮기기 오류도 있었으면 따로 한 줄 남긴다.
    if (!isPose(now) && moveError !== undefined) reasons.push({ code: failed, error: moveError });
    markDiverged(detail);
    return rejectPose(id, reasons, checks);
  }

  /** 끌기 취소(Esc·포인터 잃음). 확정 배치·화면·선택은 그대로다. 사건을 남기지 않는다. */
  function cancelMove() {
    if (tool !== TOOL.MOVE) return { ok: false, ignored: true };
    const id = movingId;
    setTool(TOOL.SELECT);
    return { ok: true, cancelled: true, placementId: id, selected };
  }

  // ── 회전 ──────────────────────────────────────────────

  /**
   * 회전을 할 수 있는가. 버튼·키·각도 입력의 사용 여부, 요청 거부, 고리 끌기 시작이 같은 판정을 쓴다.
   * 배치를 바꾸므로 추가·이동과 같은 준비 판정(gate)에 화면의 자세 변경 기능, 선택 도구, 확정 차량
   * 선택을 더한다.
   */
  function rotateGate() {
    const reasons = [...gate().reasons];
    if (view && !canMove()) reasons.push({ code: ROTATE_ERROR.VIEW_CANNOT_ROTATE });
    if (tool !== TOOL.SELECT) reasons.push({ code: ROTATE_ERROR.TOOL_NOT_SELECT });
    // 편집이 막혔으면 markDiverged 가 선택을 풀었다. 막힌 이유만 보인다(이동 결과와 같다).
    if (!diverged && (selected === null || !placementOf(selected))) reasons.push({ code: ROTATE_ERROR.NOT_SELECTED });
    return { ok: reasons.length === 0, reasons };
  }

  /** 0 이상 360 미만의 유한한 숫자인가. 범위 밖·문자·NaN 은 고치지 않고 거부한다. */
  const isHeading = (h) => typeof h === "number" && Number.isFinite(h) && h >= 0 && h < 360;

  /**
   * 회전 요청의 목표 방향. { to } 는 절대 방향(0 이상 360 미만), { by } 는 지금 확정 방향에 더할 도
   * (유한한 숫자. 결과는 0 이상 360 미만으로 옮긴다). 둘 중 하나만 받는다. 아니면 null.
   */
  function targetHeading(prev, input) {
    const hasTo = Boolean(input) && Object.hasOwn(input, "to");
    const hasBy = Boolean(input) && Object.hasOwn(input, "by");
    if (hasTo === hasBy) return null;
    if (hasTo) return isHeading(input.to) ? normalizeDeg(input.to) : null;
    // 지금 방향은 0 이상 360 미만으로, 더할 값은 360 으로 나눈 나머지(부호 유지)로 줄인 뒤 더한다. 어느 쪽이든 아주
    // 크면 그대로 더할 때 작은 쪽의 정밀도를 잃는다(구역 기본 방향 1e17, 더할 값 2^60 등). 나머지(%)는 정확하고,
    // 부호를 지켜야 ±90° 같은 보통 단계가 줄이기 전과 같은 값이 된다(−90 을 270 으로 바꿔 더하면 반올림이 늘어난다).
    return typeof input.by === "number" && Number.isFinite(input.by)
      ? normalizeDeg(normalizeDeg(prev.heading_deg) + (input.by % 360)) : null;
  }

  function rejectRotate(id, reasons, checks = null, { checkView = true } = {}) {
    logRejected(EVENT.ROTATE_REJECTED, reasons, { placement_id: id ?? undefined }, { checkView });
    return moveResult({ ok: false, changed: false, placementId: id, reasons, checks });
  }

  /**
   * 확정 차량 id 를 같은 중심에서 새 방향으로 돌린다. 대조 → 준비 판정 → 선택 확인 → 목표 방향
   * (resolve(prev), 없으면 badAngle 로 거부) → 공통 배치 검사(자기 자신은 뺀다) → 확정 기록(USER_SET)
   * → 화면 확인·확정(commitPose). 중심·구역·ID·목록 순서는 바꾸지 않는다.
   */
  function rotateTo(id, resolve, badAngle) {
    verifyView();
    verifySelection();
    const g = rotateGate();
    if (!g.ok) return rejectRotate(id, g.reasons);
    const prev = placementOf(id);
    // 요청 사이 강조가 어긋나 선택이 바뀌었으면 사용자가 보는 보라색 차와 돌릴 차가 같다고 할 수 없다.
    if (selected !== id || !prev) return rejectRotate(id, [{ code: ROTATE_ERROR.NOT_SELECTED }]);
    const heading = resolve(prev);
    if (heading === null) return rejectRotate(id, [{ code: badAngle }]);
    // 같은 방향(0°·360° 같은 표기 차이 포함)이면 화면을 건드리지 않고 사건도 남기지 않는다. 방향 근거도 그대로다.
    if (normalizeDeg(prev.heading_deg) === heading) {
      return moveResult({ ok: true, changed: false, record: prev, placementId: id, reasons: [], checks: null });
    }
    const ev = evaluate(prev.center_m, id, heading);
    if (!ev.ok) return rejectRotate(id, ev.reasons, ev.checks);
    return commitPose(EDIT_KIND.ROTATE, prev, recordFor(id, prev.center_m, ev.area, ev.check, HEADING_BASIS.USER_SET), ev.checks);
  }

  /**
   * 버튼·키·각도 입력의 회전 요청. input 은 { to: 절대 방향 } 또는 { by: 더할 도 }. 선택 도구에서
   * 선택한 확정 차량 하나에 바로 적용한다. 추가·이동·고리 회전 중에는 도구·세션·임시 상태를 바꾸지
   * 않고 거부한다. 선택 도구의 요청은 거부돼도 세션을 바꿔, 누르던 선택·이동·회전 누름을 무효화한다.
   */
  function requestRotate(input) {
    const id = selected;
    if (tool !== TOOL.SELECT) {
      return rejectRotate(id, [{ code: ROTATE_ERROR.TOOL_NOT_SELECT }], null, { checkView: false });
    }
    session += 1;
    mismatchCleared = false;
    return rotateTo(id, (prev) => targetHeading(prev, input), ROTATE_ERROR.INVALID_ANGLE);
  }

  /**
   * 선택한 차량 target 의 회전 고리 끌기를 시작한다(포인터가 처음 움직일 때). 선택 도구가 아니면 받지
   * 않는다. 회전할 수 없거나 target 이 지금 강조된 선택이 아니면 도구를 바꾸지 않고 이유를 돌려준다.
   * 시작은 확정 배치를 바꾸지 않아 사건을 남기지 않는다. 성공하면 방향 계산에 쓸 중심과 지금 방향
   * (0 이상 360 미만)을 돌려준다.
   */
  function beginRotate(target) {
    if (tool !== TOOL.SELECT) return { ok: false, ignored: true, reasons: [] };
    mismatchCleared = false;
    verifyView();
    verifySelection();
    const g = rotateGate();
    if (!g.ok) return moveResult({ ok: false, stage: "begin", reasons: g.reasons });
    if (target !== selected) return moveResult({ ok: false, stage: "begin", reasons: [{ code: ROTATE_ERROR.NOT_SELECTED }] });
    const prev = placementOf(target);
    setTool(TOOL.ROTATE);
    rotatingId = target;
    return moveResult({ ok: true, stage: "begin", placementId: target,
      center_m: [prev.center_m[0], prev.center_m[1]], heading_deg: normalizeDeg(prev.heading_deg) });
  }

  /**
   * 고리를 끄는 동안의 미리보기. heading 은 포인터로 계산한 방향(정하지 못했으면 null). 같은 중심에서
   * 확정과 같은 판정을 낸다. 회전 중이 아니면 null.
   */
  function previewRotate(heading) {
    if (tool !== TOOL.ROTATE) return null;
    const prev = placementOf(rotatingId);
    if (!prev) return { ok: false, pose: null, reasons: [{ code: ROTATE_ERROR.NOT_SELECTED }], checks: null };
    if (!isHeading(heading)) {
      return { ok: false, pose: null, checks: null,
        reasons: [{ code: heading === null ? ROTATE_ERROR.NO_ANGLE : ROTATE_ERROR.INVALID_ANGLE }] };
    }
    return previewAt(prev.center_m, rotatingId, normalizeDeg(heading));
  }

  /** 고리를 뗀 방향 heading(정하지 못했으면 null)으로 돌린다. 결과와 관계없이 고리 회전은 끝난다. */
  function commitRotate(heading) {
    if (tool !== TOOL.ROTATE) return { ok: false, ignored: true, changed: false, reasons: [], checks: null };
    const id = rotatingId;
    setTool(TOOL.SELECT);
    mismatchCleared = false;
    return rotateTo(id, () => (isHeading(heading) ? normalizeDeg(heading) : null),
      heading === null ? ROTATE_ERROR.NO_ANGLE : ROTATE_ERROR.INVALID_ANGLE);
  }

  /** 고리 회전 취소(Esc·포인터 잃음). 확정 배치·화면·선택은 그대로다. 사건을 남기지 않는다. */
  function cancelRotate() {
    if (tool !== TOOL.ROTATE) return { ok: false, ignored: true };
    const id = rotatingId;
    setTool(TOOL.SELECT);
    return { ok: true, cancelled: true, placementId: id, selected };
  }

  // ── 되돌리기 ──────────────────────────────────────────

  const undoMethod = (entry) => ({ [EDIT_KIND.ADD]: "removeVehicle", [EDIT_KIND.MOVE]: "moveVehicle",
    [EDIT_KIND.ROTATE]: "moveVehicle", [EDIT_KIND.DELETE]: "restoreVehicle" })[entry?.kind];

  /** 동일 장면 세션의 이미 확정된 기록만 복원한다. 새 배치나 정책 합의로 취급하지 않는다. */
  function undoGate() {
    const reasons = [...selectGate().reasons];
    const entry = history.peek();
    if (tool !== TOOL.SELECT) reasons.push({ code: UNDO_ERROR.TOOL_NOT_SELECT });
    if (!entry) reasons.push({ code: UNDO_ERROR.EMPTY });
    if (view && (typeof view.vehicleIds !== "function" || typeof view.vehiclePose !== "function"
      || (entry && typeof view[undoMethod(entry)] !== "function"))) {
      reasons.push({ code: UNDO_ERROR.VIEW_CANNOT_UNDO });
    }
    return { ok: reasons.length === 0, reasons };
  }

  /** 화면 조회값은 독립 사본으로 읽는다. 임의 ID/자세나 예외 본문을 결과·로그로 내보내지 않는다. */
  function readUndoState() {
    let phase = "READ_IDS";
    try {
      const rawIds = view.vehicleIds();
      const ids = Array.isArray(rawIds) ? Array.from(rawIds) : null;
      if (!ids || ids.some((id) => typeof id !== "string") || new Set(ids).size !== ids.length) throw new TypeError();
      phase = "READ_SELECTION";
      const rawMarks = view.selectedIds();
      const marks = Array.isArray(rawMarks) ? Array.from(rawMarks) : null;
      if (!marks || marks.some((id) => typeof id !== "string")) throw new TypeError();
      phase = "READ_POSES";
      const poses = ids.map((id) => {
        const p = view.vehiclePose(id);
        if (!isPose(p)) throw new TypeError();
        return { center_m: [p.center_m[0], p.center_m[1]], heading_deg: p.heading_deg };
      });
      return { ids, marks, poses };
    } catch (e) {
      return { reason: { code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: UNDO_VIEW_CAUSE.STATE_UNREADABLE,
        phase, error: errorName(e) } };
    }
  }

  const undoPlacementsMatch = (state, records) => !state.reason
    && sameIds(state.ids, records.map((p) => p.placement_id))
    && records.every((p, i) => samePose(state.poses[i], p));

  const undoStateMatches = (state, records, marks) => undoPlacementsMatch(state, records)
    && sameIds(state.marks, marks);

  /** 사전 선택 복구는 성공·거부 모두 알리되 다음 요청까지 남기지 않는다. */
  function undoResult(result) {
    const out = { ...result };
    if (mismatchCleared) out.mismatchCleared = true;
    mismatchCleared = false;
    return out;
  }

  function rejectUndo(entry, reasons, block = false) {
    if (block) markDiverged(reasons[0]);
    const details = { operation: entry?.kind, placement_id: entry?.placementId };
    // 복원 단계는 임의 메시지가 아니라 아래 고정된 phase 값만 남긴다.
    reasons.forEach((r) => log.emit(EVENT.UNDO_REJECTED,
      { ...head(), ...details, code: r.code, cause: r.cause, phase: r.phase, error: r.error }));
    return undoResult({ ok: false, changed: false, selected, reasons, operation: entry?.kind,
      placementId: entry?.placementId, blocked: diverged });
  }

  /**
   * 역연산 한 건. 외부 스냅샷/ID를 인자로 받지 않는다. 도중에 화면이 일부 바뀌면 이전 확정 기록과
   * 이력을 보존하고 편집을 막는다. 무변경 실패는 이력을 소비하지 않아 같은 버튼으로 재시도한다.
   * 성공하면 선택만 해제하고 ID 발급 순서는 유지한다. 새 이력은 만들지 않는다(Redo 없음).
   */
  function requestUndo() {
    mismatchCleared = false;
    const entry = history.peek();
    const details = { operation: entry?.kind, placement_id: entry?.placementId };
    log.emit(EVENT.UNDO_REQUESTED, { ...head(), ...details });
    if (tool !== TOOL.SELECT) return rejectUndo(entry, [{ code: UNDO_ERROR.TOOL_NOT_SELECT }]);
    session += 1;
    const g = undoGate();
    if (!g.ok) return rejectUndo(entry, g.reasons);
    const target = undoTarget(entry, placements);
    let start = readUndoState();
    if (start.reason) return rejectUndo(entry, [start.reason], true);
    if (!target || !undoPlacementsMatch(start, placements)) {
      return rejectUndo(entry, [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: UNDO_VIEW_CAUSE.STATE_MISMATCH }], true);
    }
    if (!sameIds(start.marks, expectedMarks())) {
      // Undo 대상은 선택이 아니라 이력이다. 강조만 정리되면 같은 역작업을 계속할 수 있다.
      if (!clearMismatch()) return rejectUndo(entry,
        [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: UNDO_VIEW_CAUSE.STATE_MISMATCH }]);
      start = readUndoState();
      if (start.reason) return rejectUndo(entry, [start.reason], true);
      // 선택 정리가 차량 목록·순서·자세까지 바꿨다면 단순 강조 복구로 보지 않는다.
      if (!undoStateMatches(start, placements, [])) return rejectUndo(entry,
        [{ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause: UNDO_VIEW_CAUSE.STATE_MISMATCH }], true);
    }
    let applyError;
    let phase = "APPLY";
    try {
      if (entry.kind === EDIT_KIND.ADD) view.removeVehicle(entry.placementId);
      else if (entry.kind === EDIT_KIND.MOVE || entry.kind === EDIT_KIND.ROTATE) view.moveVehicle(entry.before);
      else view.restoreVehicle(entry.before, entry.index);
    } catch (e) { applyError = errorName(e); }
    // 역연산이 아무것도 하지 않았다면 선택까지 풀지 않는다. 그대로 실패한 요청은 재시도할 수 있다.
    const applied = readUndoState();
    const operationMarks = start.marks.filter((id) => target.some((p) => p.placement_id === id));
    const operationRestored = undoStateMatches(applied, target, operationMarks);
    if (applied.reason) return rejectUndo(entry, [applied.reason,
      ...(applyError ? [{ code: UNDO_ERROR.VIEW_UNDO_FAILED, phase, error: applyError }] : [])], true);
    if (applyError !== undefined || !operationRestored) {
      const unchanged = undoStateMatches(applied, placements, start.marks);
      return rejectUndo(entry, [withError({ code: unchanged ? UNDO_ERROR.VIEW_UNDO_FAILED : EDIT_BLOCK.VIEW_STATE_DIVERGED,
        cause: unchanged ? UNDO_VIEW_CAUSE.NOT_RESTORED
          : operationRestored ? UNDO_VIEW_CAUSE.THREW_AFTER_RESTORE : UNDO_VIEW_CAUSE.STATE_MISMATCH,
        phase }, applyError)], !unchanged);
    }
    phase = "CLEAR_SELECTION";
    try { view.setSelected(null); } catch (e) { applyError = errorName(e); }
    const after = readUndoState();
    const failure = withError({ code: UNDO_ERROR.VIEW_UNDO_FAILED, phase }, applyError);
    if (after.reason) return rejectUndo(entry, [after.reason, ...(applyError ? [failure] : [])], true);
    const restored = undoStateMatches(after, target, []);
    if (applyError === undefined && restored) {
      const previousSelected = selected;
      history.consume(entry);
      placements = target;
      selected = null;
      log.emit(EVENT.EDIT_UNDONE, { ...head(), ...details });
      if (previousSelected !== null) log.emit(EVENT.SELECTION_CLEARED,
        { ...head(), placement_id: previousSelected, code: SELECT_CLEAR.UNDO });
      return undoResult({ ok: true, changed: true, selected: null, operation: entry.kind, placementId: entry.placementId, reasons: [] });
    }
    return rejectUndo(entry, [{ ...failure, code: EDIT_BLOCK.VIEW_STATE_DIVERGED,
      cause: restored ? UNDO_VIEW_CAUSE.THREW_AFTER_RESTORE : UNDO_VIEW_CAUSE.STATE_MISMATCH }], true);
  }

  // ── 예상 밖 오류 ──────────────────────────────────────

  /**
   * 미리보기 그리기나 화면 사건 처리 중 예상 밖 오류가 났다(app 이 잡아 부른다. 이 경계는 비동기라
   * 시작 단계의 오류 처리에 잡히지 않는다). 사용자가 보고 판단할 표시를 믿을 수 없으므로 진행 중인
   * 추가·이동·고리 회전을 취소하고, 오류 종류만 unexpected_error 로 남긴다(본문·좌표는 남기지 않는다). 이어서
   * 화면을 대조해 어긋났으면 편집을 막는다. 미리보기를 지우지 못했으면(previewCleared false) 확정
   * 상태가 아닌 차가 화면에 남았을 수 있어 편집을 막는다. redraw 는 app 이 넘기는 3D 다시 그리기다.
   * 이 정리로 바뀐 강조까지 그린 뒤 부르며, 던지거나 false 면 화면이 옛 상태를 보일 수 있어 편집을
   * 막는다(오류 뒤 한 번만 다시 시도한다. 일시적 실패면 여기서 회복한다). 편집을 막았으면 그 원인을
   * 결과 이유에 한 줄 더한다. 이 취소 자체는 확정 배치를 바꾸지 않는다.
   */
  function abortOnError(code, error, { previewCleared = true, redraw = null } = {}) {
    const fault = Object.values(EDIT_FAULT).includes(code) ? code : EDIT_FAULT.HANDLER_FAILED;
    const was = tool;
    const id = movingId ?? rotatingId;
    setTool(TOOL.SELECT);
    log.emit(EVENT.UNEXPECTED_ERROR, { ...head(), code: fault, cause: was, placement_id: id ?? undefined, error: errorName(error) });
    mismatchCleared = false;
    verifyView();
    verifySelection();
    const reasons = [{ code: fault, error: errorName(error) }];
    const block = (cause) => {
      if (diverged) return;
      markDiverged({ cause });
      reasons.push({ code: EDIT_BLOCK.VIEW_STATE_DIVERGED, cause });
    };
    if (!previewCleared) block(FAULT_BLOCK.PREVIEW_NOT_CLEARED);
    if (redraw !== null) {
      let redrawn;
      try {
        redrawn = redraw() !== false;
      } catch {
        redrawn = false;
      }
      if (!redrawn) block(FAULT_BLOCK.VIEW_NOT_REDRAWN);
    }
    return moveResult({ ok: false, aborted: true, tool: was, placementId: id ?? undefined, reasons });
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
    gate, beginAdd, cancelAdd, requestAdd, previewAdd, snapshot,
    selectGate, requestSelect, clearSelection, isSelecting,
    deleteGate, requestDelete,
    undoGate, requestUndo, undoInfo: () => history.info(),
    moveGate, beginMove, previewMove, commitMove, cancelMove, abortOnError,
    rotateGate, requestRotate, beginRotate, previewRotate, commitRotate, cancelRotate,
    isAdding: () => tool === TOOL.ADD,
    isMoving: () => tool === TOOL.MOVE,
    isRotating: () => tool === TOOL.ROTATE,
    /** 끌고 있는 차량 ID. 이동 중이 아니면 null. */
    movingId: () => movingId,
    /** 지금 이동의 번호. 이동 중이 아니면 null. */
    moveSession: () => (tool === TOOL.MOVE ? session : null),
    /** 고리를 돌리고 있는 차량 ID. 고리 회전 중이 아니면 null. */
    rotatingId: () => rotatingId,
    /** 지금 고리 회전의 번호. 고리 회전 중이 아니면 null. */
    rotateSession: () => (tool === TOOL.ROTATE ? session : null),
    /** 지금 켜진 추가 모드의 번호. 추가 모드가 아니면 null. */
    addSession: () => (tool === TOOL.ADD ? session : null),
    /** 지금 선택 도구의 번호. 선택을 받을 수 없으면 null. */
    selectSession: () => (isSelecting() ? session : null),
    /** 선택한 차량 ID. 없으면 null. */
    selectedId: () => selected,
  });
}
