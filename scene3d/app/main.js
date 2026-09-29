/* scene3d/app/main.js — 3D 편집 앱 골격의 진입점
   ════════════════════════════════════════════════════════════
   주소 해석(app/request.js) → 장면 불러오기·준비 판정(core/readiness.js)
   → 화면 문구(app/status-text.js)로 DOM 채우기 → 최소 뷰(view, 임시).
   이 파일은 DOM 연결과 흐름 순서만 맡는다.

   ★ 편집기(core/editor.js)는 settleView 결과가 편집 가능하고 3D 화면이 있을 때만
     한 번 만든다. "추가" 버튼 상태와 요청 거부는 editor.gate(), "선택" 버튼 상태와 선택
     요청 거부는 editor.selectGate() 한 판정을 쓴다. 이동은 버튼이 아니라 선택한 차를 끌어서
     하며 [이동] 버튼은 끄는 동안 눌린 표시만 한다. 삭제는 editor.deleteGate() 판정으로 버튼을
     켜고, 선택한 차량 하나에 바로 적용한다. 되돌리기는 undoGate() 판정으로 최근 확정 작업을
     취소한다. 추가·이동·고리 회전 중에는 삭제·되돌리기를 하지 않는다.
   ★ 회전은 선택한 차 둘레의 고리를 끌거나, [↺ 90°]·[↻ 90°] 버튼·Q·E 키·각도 입력으로 한다. 버튼·
     입력 칸·키와 고리는 editor.rotateGate() 한 판정으로 켜고, 고리는 그 판정이 통과할 때 선택한 차의
     확정 자세에 보인다(고리를 끄는 동안은 미리보기 방향). 고리 누름은 선택 요청으로 받지 않는다.
   ★ 추가·선택·이동 요청 여부는 app/press.js 가 정한다. 추가·선택은 누른 뒤 한 번도 움직이지
     않고 같은 자리에서 뗄 때만 요청한다. 추가 중 끌기는 요청하지 않고 추가 모드를 유지한다.
     선택 도구에서 선택한 차를 누르면 그 누름이 끝날 때까지 시점 회전을 끄고, 움직이면 이동,
     떼면 이동 확정 요청이다. 다른 곳의 끌기는 시점 회전이다. 누르면 포인터를 캔버스에 잡아
     캔버스 밖 이동도 받는다(캔버스 밖에서 떼면 지면 점이 없어 옮기지 않는다).
   ★ 미리보기(반투명 차량)는 추가 중 포인터가 캔버스 위에 있을 때와 이동·고리 회전 중에 보인다. 포인터
     이동을 화면 그리기 한 번에 하나로 모아 편집기의 미리보기 판정(확정과 같은 함수)을 부른다.
   ★ Esc 는 진행 중인 누름을 버린 뒤, 이동·고리 회전 중이면 그 취소, 추가 중이면 추가 취소, 아니면
     선택 해제다(app/press.js pressEscape). 다만 선택 도구에서 각도 입력 칸에 초점이 있으면 누름만
     버리고 입력 칸을 벗어난다(선택은 그대로). 이동을 Esc 로 취소해도 떼기 전까지 시점 회전은 꺼 둔다.
   ★ 미리보기 그리기·편집 사건·뷰의 시점/크기 변경 오류를 공통 경계(fail)로 모은다. 오류면 진행 중인
     추가·이동·고리 회전을 취소하고 오류 종류만 기록하며(editor.abortOnError) 실패를 안내한다. 정리 단계는
     app/recover.js 가 하나씩 따로 시도한다.
   ★ 배치 정책(src/contracts/placement_policy_draft.json)은 장면 준비 뒤에 읽는다.
     못 읽으면 배치를 바꾸는 추가·이동·회전만 막고 장면 준비 판정은 바꾸지 않는다.
   ★ 준비 판정은 나오는 즉시 표시한다. 최소 뷰는 Three.js CDN 에 닿지 못해도
     상태 표시가 살아 있도록 그 뒤에 동적으로 불러온다.
   ★ 사건 로거는 여기서 한 번 만들어 core 에 주입한다. 이 파일도 콘솔을 직접
     부르지 않는다(core/events.js).
   ════════════════════════════════════════════════════════════ */
import { consoleSink, createEventLog } from "../core/events.js";
import { EDIT_FAULT, SELECT_CLEAR, TOOL, createEditor } from "../core/editor.js";
import { loadPolicy } from "../core/policy.js";
import { STATE, loadScene, loadingResult, settleView, unexpectedFailure } from "../core/readiness.js";
import { loadVehicleModel } from "../view/model-loader.js";
import {
  ROTATE_STEP_DEG, createAddPointer, createMovePointer, createRotatePointer, createSelectPointer, isTyping, pressEscape, readAngleInput,
  rotateKey,
} from "./press.js";
import { recoverFromFault } from "./recover.js";
import { logRejectedRequest, readRequest } from "./request.js";
import {
  contractLine, describeAddResult, describeDeleteResult, describeDeleteTools, describeMoveResult, describePlacements, describePreview, describeReadiness,
  describeRotateResult, describeRotateTools, describeSelectResult, describeSelection, describeTools, describeUndoResult, describeUndoTools,
  requestModeLabel, viewLine,
} from "./status-text.js";

const APP_ROOT = new URL("../", import.meta.url);
const CONTRACT_URL = new URL("../src/contracts/scene_package_draft.json", APP_ROOT);
const POLICY_URL = new URL("../src/contracts/placement_policy_draft.json", APP_ROOT);
const log = createEventLog(consoleSink);

const $ = (id) => document.getElementById(id);

async function fetchText(url) {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    const e = new Error(`HTTP ${res.status} (${new URL(url).pathname})`);
    e.status = res.status;
    throw e;
  }
  return res.text();
}

const fetchJson = async (url) => JSON.parse(await fetchText(url));

function fillList(el, items) {
  el.replaceChildren(...items.map((text) => {
    const li = document.createElement("li");
    li.textContent = text;
    return li;
  }));
  el.hidden = items.length === 0;
}

function fillValues(values) {
  const body = $("values").querySelector("tbody");
  body.replaceChildren(...values.map((v) => {
    const tr = document.createElement("tr");
    for (const text of [v.label, v.status, v.source]) {
      const td = document.createElement("td");
      td.textContent = text;
      tr.appendChild(td);
    }
    tr.dataset.status = v.rawStatus;
    return tr;
  }));
  $("values").hidden = values.length === 0;
}

function fillSceneInfo(r) {
  const rows = [];
  if (r.sceneInfo) {
    rows.push(["장면", `${r.sceneInfo.scene_id ?? "?"} · 판 ${r.sceneInfo.scene_version ?? "?"}`]);
    rows.push(["장면 종류", r.sceneInfo.source_kind ?? "?"]);
    rows.push(["장면 버전", r.sceneInfo.package_version ?? "?"]);
  }
  if (r.scene?.vehicle_asset) rows.push(["차량 모델", r.scene.vehicle_asset.asset_id]);
  rows.push(["계약", contractLine(r.contract)]);
  $("scene-info").replaceChildren(...rows.flatMap(([k, v]) => {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = k;
    dd.textContent = v;
    return [dt, dd];
  }));
}

function renderStatus(r, view) {
  const d = describeReadiness(r);
  $("mode-badge").textContent = d.modeLabel;
  $("mode-badge").dataset.mode = r.mode;
  $("state-title").textContent = d.title;
  $("status").dataset.tone = d.tone;
  $("status").dataset.state = r.state;
  $("edit-line").textContent = d.editLine;
  fillList($("reasons"), d.reasons);
  fillList($("notices"), d.notices);
  $("view-line").textContent = viewLine(view);
  $("camera-line").textContent = d.cameraLine;
  fillValues(d.values);
  fillSceneInfo(r);
  renderTools();
}

let editor = null;

/**
 * 도구 영역. 추가는 editor.gate(), 선택은 editor.selectGate() 로만 켠다. [이동] 은 누를 수 없고
 * 끄는 동안 눌린 표시만 한다. 삭제·되돌리기·회전(버튼·각도 입력)은 각 편집기 gate 판정으로만 켠다.
 */
function renderTools() {
  const t = describeTools(editor ? editor.gate() : null, editor ? editor.isAdding() : false,
    editor ? editor.selectGate() : null, editor ? editor.isMoving() : false, editor ? editor.isRotating() : false);
  const add = $("tool-add");
  add.disabled = !t.addEnabled;
  add.setAttribute("aria-pressed", String(t.addPressed));
  const select = $("tool-select");
  select.disabled = !t.selectEnabled;
  select.setAttribute("aria-pressed", String(t.selectPressed));
  $("tool-move").setAttribute("aria-pressed", String(t.movePressed));
  $("tools-hint").textContent = t.hint;
  const deletion = describeDeleteTools(editor ? editor.deleteGate() : null);
  $("tool-delete").disabled = !deletion.enabled;
  $("delete-hint").textContent = deletion.hint;
  const undo = describeUndoTools(editor ? editor.undoGate() : null, editor ? editor.undoInfo() : null);
  $("tool-undo").disabled = !undo.enabled;
  $("undo-hint").textContent = undo.hint;
  const rotation = describeRotateTools(editor ? editor.rotateGate() : null);
  for (const id of ["rotate-left", "rotate-right", "rotate-angle", "rotate-apply"]) $(id).disabled = !rotation.enabled;
  $("rotate-hint").textContent = rotation.hint;
}

/** 선택한 차량 한 줄. */
function renderSelectionLine() {
  $("selection-line").textContent = editor
    ? describeSelection(editor.snapshot(), editor.selectedId(), { selectGate: editor.selectGate(),
      adding: editor.isAdding(), moving: editor.isMoving(), rotating: editor.isRotating() })
    : "없음 — 편집 준비가 끝나면 놓인 차량을 눌러 선택한다";
}

/** 미리보기 한 줄. pv 는 editor.previewAdd·previewMove·previewRotate 결과 또는 null(숨긴다). */
function renderPreviewLine(pv) {
  const d = describePreview(pv, { moving: editor.isMoving(), rotating: editor.isRotating() });
  const el = $("preview-line");
  el.hidden = !d;
  if (d) {
    el.dataset.tone = d.tone;
    el.textContent = d.text;
  }
}

/**
 * 추가 흐름 도중 차량 목록 어긋남으로 편집이 막히면 편집기가 선택을 푼다. 선택 결과 줄과
 * 3D 강조가 옛 선택을 보이지 않게 다시 그린다. before 는 추가 흐름 전의 선택 ID.
 */
function noteSelectionLostDuringAdd(before) {
  if (before === null || editor.selectedId() !== null) return;
  view.render();
  renderSelection({ ok: true, changed: true, selected: null,
    cleared: { code: SELECT_CLEAR.VIEW_STATE_DIVERGED, placement_id: before } });
}

/** 선택 칸의 결과 줄(선택·이동·삭제 결과). d 가 null 이면 숨긴다. */
function showSelectResult(d) {
  $("select-result").hidden = !d;
  if (d) {
    $("select-result").dataset.tone = d.tone;
    $("select-result-title").textContent = d.title;
    fillList($("select-result-lines"), d.lines);
  }
}

/** 선택 결과 줄. 바뀐 것이 없는 결과면 결과 줄을 숨긴다. */
function renderSelection(res) {
  renderSelectionLine();
  showSelectResult(describeSelectResult(res));
}

/** 이동 결과 줄. 이동을 시작만 한 결과면 결과 줄을 그대로 둔다. */
function renderMove(res) {
  renderSelectionLine();
  const d = describeMoveResult(res);
  if (d) showSelectResult(d);
}

/** 회전 결과 줄. 고리 회전을 시작만 한 결과면 결과 줄을 그대로 둔다. */
function renderRotate(res) {
  renderSelectionLine();
  const d = describeRotateResult(res);
  if (d) showSelectResult(d);
}

function renderPlacementList() {
  fillList($("placement-list"), editor ? describePlacements(editor.snapshot()) : []);
  $("placement-empty").hidden = Boolean(editor && editor.snapshot().placements.length);
  renderSelectionLine();
}

function renderPlacements(last) {
  const d = describeAddResult(last);
  $("add-result").hidden = !d;
  if (d) {
    $("add-result").dataset.tone = d.tone;
    $("add-result-title").textContent = d.title;
    fillList($("add-result-lines"), d.lines);
  }
  renderPlacementList();
}

let view = null;

/** 최소 뷰를 만든다. 성공하면 null, 실패하면 오류 객체를 돌려준다. */
async function showScene(pkg, onError) {
  try {
    const { createInterimView } = await import("../view/interim-view.js");
    view = createInterimView($("viewport"), { onError });
    view.show(pkg);
    return null;
  } catch (e) {
    // 만들다 만 화면은 정리한다. 정리 중 오류는 원래 이유를 가리지 않게 버린다.
    try { view?.dispose(); } catch { /* 원래 오류를 보고한다 */ }
    view = null;
    return e instanceof Error ? e : new Error(String(e));
  }
}

async function main() {
  const request = readRequest(location.search);
  if (!request.ok) {
    logRejectedRequest(request, log);
    $("start").hidden = false;
    $("start-message").textContent = request.message;
    $("status").hidden = true;
    $("scenes").open = true;
    if (request.mode) $("mode-badge").textContent = requestModeLabel(request.mode);
    return;
  }
  renderStatus(loadingResult(request.mode), "wait");
  // request.js 가 허용 문자 경로만 넘기지만, 해석 결과가 scene3d 안인지 한 번 더 본다.
  const sceneUrl = new URL(request.scenePath, APP_ROOT);
  if (sceneUrl.origin !== APP_ROOT.origin || !sceneUrl.pathname.startsWith(APP_ROOT.pathname)
    || sceneUrl.search || sceneUrl.hash) {
    throw new Error("장면 경로가 scene3d 밖으로 풀렸다");
  }
  let r = await loadScene({
    mode: request.mode,
    sceneUrl: sceneUrl.href,
    scenePath: request.scenePath,
    fetchContract: () => fetchJson(CONTRACT_URL),
    fetchText,
    loadModel: loadVehicleModel,
    log,
  });
  renderStatus(r, r.scene ? "pending" : "none");
  if (r.scene) {
    let viewError = null;
    // 정책을 기다리는 동안에도 ResizeObserver가 실행될 수 있다. 편집기 생성 전에는
    // 준비 판정을 실패로 바꾸고, 생성 뒤에는 동일 콜백을 편집 복구 처리기로 연결한다.
    let onViewError = (error) => {
      if (viewError !== null) return;  // 편집 준비 실패는 첫 원인을 보존한다.
      viewError = error;
      r = settleView(r, error, log);
      renderStatus(r, "failed");
    };
    const initialError = await showScene(r.scene, (error) => onViewError(error));
    if (initialError !== null) {
      viewError = initialError;
      r = settleView(r, initialError, log);
    } else if (viewError === null) r = settleView(r, null, log);
    if (r.editable && view) {
      const policyRead = await loadPolicy({
        mode: r.mode, sceneContractVersion: r.contract?.version, fetchPolicy: () => fetchJson(POLICY_URL), log,
      });
      if (r.editable) {
        editor = createEditor({ result: r, policyRead, view, log });
        onViewError = connectEditing();
      }
    }
    renderStatus(r, viewError === null ? "shown" : "failed");
    renderPlacements(null);
    renderSelection(null);
  }
  if (r.state !== STATE.READY) $("scenes").open = true;
  return r;
}

/** 추가·선택 버튼과 회전 버튼·각도 입력, 캔버스 누름·끌기, Esc·Q·E 를 편집기에 연결한다. 상태 판단은 편집기가 한다. */
function connectEditing() {
  const canvas = view.domElement;
  const addPointer = createAddPointer({ editor, pick: (e) => view.pickGround(e.clientX, e.clientY) });
  const selectPointer = createSelectPointer({ editor, pick: (e) => view.pickVehicle(e.clientX, e.clientY) });
  const movePointer = createMovePointer({
    editor,
    pickVehicle: (e) => view.pickVehicle(e.clientX, e.clientY),
    pickGround: (e) => view.pickGround(e.clientX, e.clientY, editor.movingId()),
  });
  // 회전 고리 함수가 없는 화면이면 고리(표시·끌기)만 끈다. 버튼·키·각도 입력 회전은 그대로다
  // (이동·선택이 화면 기능이 없을 때 그 기능만 막는 것과 같다).
  const ringView = ["showRotateHandle", "hideRotateHandle", "pickRotateHandle", "pickGroundPlane"]
    .every((name) => typeof view[name] === "function");
  const rotatePointer = createRotatePointer({
    editor,
    pickHandle: (e) => ringView && view.pickRotateHandle(e.clientX, e.clientY),
    pickPlane: (e) => view.pickGroundPlane(e.clientX, e.clientY),
  });
  const pointers = [addPointer, selectPointer, movePointer, rotatePointer];

  // 선택한 차나 회전 고리를 누른 뒤 뗄 때까지(Esc 로 취소해도) 시점 회전을 끈다. 끄지 않으면 누른 채
  // 움직일 때 시점이 돌기 시작한다.
  let grabbing = false;
  const syncControls = () => view.setControlsEnabled(!editor.isAdding() && !grabbing);

  const recordOf = (id) => (id === null ? null : editor.snapshot().placements.find((p) => p.placement_id === id) ?? null);
  /**
   * 회전 고리. 고리를 끄는 동안은 미리보기 자세(pv. 방향을 정하지 못했으면 확정 자세)에, 그 밖에는
   * 회전할 수 있을 때(editor.rotateGate) 선택한 차의 확정 자세에 보인다. 아니면 숨긴다.
   */
  const syncRotateHandle = (pv = null) => {
    if (!ringView) return;
    let pose = null;
    if (editor.isRotating()) pose = pv?.pose ?? recordOf(editor.rotatingId());
    else if (editor.rotateGate().ok) pose = recordOf(editor.selectedId());
    if (pose) view.showRotateHandle(pose);
    else view.hideRotateHandle();
  };
  /** 회전 고리를 지금 상태에 맞춘 뒤 3D 화면을 다시 그린다. */
  const redraw = () => {
    syncRotateHandle();
    view.render();
  };

  // 미리보기: 포인터 이동을 화면 그리기 한 번에 하나로 모은다. 추가·이동·고리 회전 중이 아니면 숨긴다.
  let hover = null;  // 마지막 포인터 좌표. 추가 중 캔버스를 벗어나면 null
  let frame = 0;
  let previewShown = false;
  /** 미리보기·회전 고리를 지금 상태에 맞추고 3D 화면을 그린다. 오류는 부른 쪽으로 던진다. */
  const drawPreview = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    let pv = null;
    if (editor.isMoving() && hover) pv = editor.previewMove(view.pickGround(hover.x, hover.y, editor.movingId()));
    else if (editor.isRotating()) pv = editor.previewRotate(rotatePointer.heading());
    else if (editor.isAdding() && hover) pv = editor.previewAdd(view.pickGround(hover.x, hover.y));
    if (pv?.pose) view.showPreview(pv.pose, pv.ok);
    else view.hidePreview();
    previewShown = Boolean(pv?.pose);
    syncRotateHandle(pv);
    view.render();
    renderPreviewLine(pv);
  };
  /**
   * 포인터 이동에 따른 미리보기 그리기와 추가 끝의 미리보기 정리. 여기서 난 오류만 미리보기 오류(PREVIEW_FAILED)로
   * 보낸다. 그렸으면 true, 오류를 복구·안내했으면 false.
   */
  const refreshPreview = () => {
    try {
      drawPreview();
      return true;
    } catch (e) {
      fail(EDIT_FAULT.PREVIEW_FAILED, e);
      return false;
    }
  };
  // 추가·이동·고리 회전 중이거나 미리보기가 남아 있을 때만 다시 그린다(선택 도구의 포인터 이동마다 그리지 않는다).
  const schedulePreview = () => {
    if (!frame && (editor.isAdding() || editor.isMoving() || editor.isRotating() || previewShown)) {
      frame = requestAnimationFrame(refreshPreview);
    }
  };

  /**
   * 미리보기·화면 사건·뷰 콜백의 예상 밖 오류. 이 경계는 main() 의 오류 처리에 잡히지 않는다.
   * 정리 순서와 단계별 오류 처리는 app/recover.js 에 있다(다시 그리기가 계속 실패해도 옛 안내를
   * 지우고 오류를 안내한다). 미리보기를 다시 지우려 하지 않는다(매 화면 그리기마다 같은 오류를
   * 되풀이하지 않게).
   */
  const fail = (code, err) => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    previewShown = false;
    recoverFromFault({
      editor, view, code, error: err,
      ui: {
        redraw,
        syncHandle: () => syncRotateHandle(),
        syncControls,
        clearPreviewLine: () => renderPreviewLine(null),
        renderTools,
        renderPlacementList: () => renderPlacements(null),
        renderResult: (res) => {
          if (res.tool === TOOL.ADD) renderPlacements(res);
          else if (res.tool === TOOL.ROTATE) renderRotate(res);
          else renderMove(res);
        },
      },
    });
  };
  /** 편집 사건 처리기를 오류 경계로 감싸 연결한다. */
  const on = (target, type, handler) => target.addEventListener(type, (e) => {
    try {
      handler(e);
    } catch (err) {
      fail(EDIT_FAULT.HANDLER_FAILED, err);
    }
  });

  /** 추가를 끝낸다(확정·거부·취소). 미리보기를 지우고 그렸으면 true, 그 오류를 복구·안내했으면 false. */
  const stopAdding = (res) => {
    syncControls();
    renderTools();
    renderPlacements(res);
    return refreshPreview();
  };
  const cancelAdding = () => {
    editor.cancelAdd();
    stopAdding({ cancelled: true });
  };
  /** 이동·회전이 끝났다(확정·거부·취소). 화면·목록·도구·결과 줄·미리보기를 다시 그린다. */
  const afterPose = (res, render) => {
    syncControls();
    renderTools();
    renderPlacementList();
    render(res);
    // 미리보기를 숨기고 옮기거나 돌린 차·강조·회전 고리를 그린다. 확정 뒤일 수 있으므로 오류는 이 사건 처리의
    // 오류(확정 배치 목록을 확인하라는 안내)로 보낸다. 미리보기 오류로 안내하지 않는다.
    drawPreview();
  };
  const afterMove = (res) => afterPose(res, renderMove);
  const afterRotate = (res) => afterPose(res, renderRotate);
  /** 버튼·키·각도 입력의 회전 요청. 선택 도구의 오래된 누름은 버린다(삭제·되돌리기와 같다). */
  const rotate = (input) => {
    if (editor.isSelecting()) pointers.forEach((p) => p.cancel());
    afterRotate(editor.requestRotate(input));  // 확정 직후 그리기 오류는 afterPose 가 사건 처리 오류로 보낸다
  };
  on($("tool-add"), "click", () => {
    if (editor.isAdding()) {
      cancelAdding();
      return;
    }
    const before = editor.selectedId();
    editor.beginAdd();
    syncControls();
    renderTools();
    renderSelectionLine();
    redraw();  // 추가 중에는 회전 고리를 숨긴다(시작 대조로 편집이 막혔어도 고리를 남기지 않는다)
    noteSelectionLostDuringAdd(before);  // 추가 시작 때 어긋남을 찾아 선택이 풀렸을 수 있다
  });
  // 선택 버튼: 추가 중이면 추가를 취소하고 선택 도구로 돌아간다. 선택 도구에서는 할 일이 없다.
  on($("tool-select"), "click", () => {
    if (editor.isAdding()) cancelAdding();
  });
  on($("tool-delete"), "click", () => {
    // 선택 중의 옛 누름이 삭제 뒤 선택·이동 요청으로 이어지지 않게 한다.
    // 추가·이동 중의 거부 요청은 진행 중인 포인터나 도구를 바꾸지 않는다.
    if (editor.isSelecting()) pointers.forEach((p) => p.cancel());
    const res = editor.requestDelete();
    syncControls();
    renderTools();
    renderPlacements(null);
    showSelectResult(describeDeleteResult(res));
    redraw();
  });
  on($("tool-undo"), "click", () => {
    // 진행 중인 추가·이동은 취소하지 않는다. 선택 도구의 오래된 누름만 버린다.
    if (editor.isSelecting()) pointers.forEach((p) => p.cancel());
    const res = editor.requestUndo();
    syncControls();
    renderTools();
    renderPlacements(null);
    showSelectResult(describeUndoResult(res));
    redraw();
  });
  on($("rotate-left"), "click", () => rotate({ by: -ROTATE_STEP_DEG }));
  on($("rotate-right"), "click", () => rotate({ by: ROTATE_STEP_DEG }));
  on($("rotate-form"), "submit", (e) => {
    e.preventDefault();  // 페이지를 새로 열지 않는다
    rotate(readAngleInput($("rotate-angle").value));
  });
  on(canvas, "pointerdown", (e) => {
    // 도구는 하나만 켜져 있다. 모두 불러야 각자 기록을 바꾼다. 회전 고리가 가장 앞에 맞으면 회전 누름이며
    // 이동·선택 누름으로 받지 않는다(빈 곳 누름으로 보고 선택을 풀지 않게). 아니면 이동 포인터로 선택한
    // 차를 눌렀는지 본다. 둘 중 하나를 눌렀으면 시점 회전을 끈다.
    const staleMove = editor.isMoving();  // 뗌을 놓친 끌기(포인터를 잡지 못하고 캔버스 밖에서 뗀 경우)
    const staleTurn = editor.isRotating();
    const turning = rotatePointer.down(e);  // 새 주 버튼 누름은 놓친 고리 회전을 취소한다
    let grabbed = false;
    if (turning) movePointer.cancel();
    else grabbed = movePointer.down(e);  // 새 주 버튼 누름은 놓친 끌기를 취소한다
    if (staleMove && !editor.isMoving()) afterMove({ ok: true, cancelled: true });
    if (staleTurn && !editor.isRotating()) afterRotate({ ok: true, cancelled: true });
    const added = addPointer.down(e);
    let picked = false;
    if (turning) selectPointer.cancel();
    else picked = selectPointer.down(e);
    if (e.isPrimary && e.button === 0) {
      grabbing = grabbed || turning;
      syncControls();
    }
    if (!(added || picked || grabbed || turning)) return;
    // 잡기에 실패해도(합성 사건 등) 캔버스 위의 이동은 그대로 받는다.
    try { canvas.setPointerCapture(e.pointerId); } catch { /* 잡지 않고 진행한다 */ }
  });
  on(canvas, "pointermove", (e) => {
    addPointer.move(e);
    selectPointer.move(e);
    const m = movePointer.move(e);
    const r = rotatePointer.move(e);
    hover = { x: e.clientX, y: e.clientY };
    if (m?.began) {
      // 이동 시작(도구가 바뀐다) 또는 시작하지 않은 이유. 시작 전 대조로 선택이 풀렸을 수 있다.
      redraw();
      renderTools();
      renderMove(m.began);
    }
    if (r?.began) {
      redraw();
      renderTools();
      renderRotate(r.began);
    }
    schedulePreview();
  });
  on(canvas, "pointerleave", () => {
    // 끄는 중에는 캔버스 밖 좌표도 받는다(이동은 지면 점이 없다고 나오고, 회전은 지면 평면으로 방향을 계산한다)
    if (editor.isMoving() || editor.isRotating()) return;
    hover = null;
    schedulePreview();
  });
  // 누르는 중에 잡기가 풀리면 이동을 놓쳤을 수 있어 다음 뗌을 요청으로 받지 않고 이동도 취소한다.
  // 정상 뗌 뒤의 해제는 이미 기록이 비어 있어 영향이 없다.
  const loseGesture = (e) => {
    // 누름은 주 포인터만 기록한다. 두 번째 손가락의 취소·해제는 진행 중인 이동·회전을 버리지 않는다.
    if (e?.isPrimary === false) return;
    grabbing = false;
    addPointer.cancel();
    selectPointer.cancel();
    const cancelled = movePointer.cancel();
    const turned = rotatePointer.cancel();
    syncControls();
    if (cancelled) afterMove(cancelled);
    if (turned) afterRotate(turned);
  };
  on(canvas, "pointercancel", loseGesture);
  on(canvas, "lostpointercapture", loseGesture);
  on(canvas, "pointerup", (e) => {
    // 모든 포인터를 불러 각자 기록을 비운다. 도구가 하나라 결과는 많아야 하나다.
    const before = editor.selectedId();
    const added = addPointer.up(e);
    const picked = selectPointer.up(e);
    const moved = movePointer.up(e);
    const turned = rotatePointer.up(e);
    if (e.isPrimary) grabbing = false;
    syncControls();
    if (moved) {
      afterMove(moved);
      return;
    }
    if (turned) {
      afterRotate(turned);
      return;
    }
    if (added) {
      if (added.dragged) {
        renderPlacements(added);
        return;
      }
      view.render();
      // 미리보기 정리 오류는 fail 이 이미 복구·안내했다. 선택 해제 안내로 그 안내를 덮거나 같은 오류를 또 기록하지 않는다.
      if (stopAdding(added)) noteSelectionLostDuringAdd(before);
      return;
    }
    if (picked) {
      redraw();
      renderTools();
      renderSelection(picked);
    }
  });
  on(window, "keydown", (e) => {
    if (e.key !== "Escape") {
      // Q·E 회전. 회전할 수 없으면(선택 없음·추가·이동 중 등) 요청하지 않는다. 이유는 회전 안내 줄에 있다.
      const input = rotateKey(e);
      if (!input || !editor.rotateGate().ok) return;
      e.preventDefault();
      rotate(input);
      return;
    }
    // 각도 입력 칸 안의 Esc 는 누름만 버리고 입력을 그만둔다(선택은 풀지 않는다). 선택 도구의 누름은 아직
    // 이동·회전을 시작하지 않았으므로 버려도 확정 배치는 그대로다. 이동·고리 회전·추가 중이면 아래에서 그대로 취소한다.
    if (isTyping(e.target) && editor.isSelecting()) {
      pointers.forEach((p) => p.cancel());
      e.target.blur?.();
      return;
    }
    const r = pressEscape({ editor, pointers });
    if (r.moveCancelled) {
      afterMove({ ok: true, cancelled: true });
      return;
    }
    if (r.rotateCancelled) {
      afterRotate({ ok: true, cancelled: true });
      return;
    }
    if (r.addCancelled) {
      stopAdding({ cancelled: true });
      return;
    }
    redraw();
    renderTools();
    renderSelection(r.selection);
  });
  return (error) => fail(EDIT_FAULT.VIEW_RENDER_FAILED, error);
}

window.addEventListener("pagehide", () => view?.dispose());
// 뒤로 가기 캐시에서 되살아나면 화면 없이 편집 상태만 남을 수 있어 새로 연다.
window.addEventListener("pageshow", (e) => {
  if (e.persisted) location.reload();
});
main().catch((e) => {
  const mode = new URLSearchParams(location.search).get("mode");
  $("start").hidden = true;
  $("status").hidden = false;
  renderStatus(unexpectedFailure(mode, e, log), "none");
  $("scenes").open = true;
});
