/* scene3d/app/main.js — 3D 편집 앱 골격의 진입점
   ════════════════════════════════════════════════════════════
   주소 해석(app/request.js) → 장면 불러오기·준비 판정(core/readiness.js)
   → 화면 문구(app/status-text.js)로 DOM 채우기 → 최소 뷰(view, 임시).
   이 파일은 DOM 연결과 흐름 순서만 맡는다.

   ★ 편집기(core/editor.js)는 settleView 결과가 편집 가능하고 3D 화면이 있을 때만
     한 번 만든다. "추가" 버튼 상태와 요청 거부는 editor.gate(), "선택" 버튼 상태와 선택
     요청 거부는 editor.selectGate() 한 판정을 쓴다. 이동·삭제 버튼은 다음 단위까지 비활성이다.
   ★ 추가·선택 요청 여부는 app/press.js 가 정한다. 누른 뒤 한 번도 움직이지 않고 같은
     자리에서 뗄 때만 요청한다. 추가 중 끌기는 요청하지 않고 추가 모드를 유지하며, 선택
     도구의 끌기는 시점 회전이다. 누르면 포인터를 캔버스에 잡아 캔버스 밖 이동도 받는다.
   ★ Esc 는 진행 중인 누름을 버린 뒤, 추가 중이면 추가 취소, 아니면 선택 해제다(app/press.js pressEscape).
   ★ 배치 정책(src/contracts/placement_policy_draft.json)은 장면 준비 뒤에 읽는다.
     못 읽으면 추가만 막고 장면 준비 판정은 바꾸지 않는다.
   ★ 준비 판정은 나오는 즉시 표시한다. 최소 뷰는 Three.js CDN 에 닿지 못해도
     상태 표시가 살아 있도록 그 뒤에 동적으로 불러온다.
   ★ 사건 로거는 여기서 한 번 만들어 core 에 주입한다. 이 파일도 콘솔을 직접
     부르지 않는다(core/events.js).
   ════════════════════════════════════════════════════════════ */
import { consoleSink, createEventLog } from "../core/events.js";
import { SELECT_CLEAR, createEditor } from "../core/editor.js";
import { loadPolicy } from "../core/policy.js";
import { STATE, loadScene, loadingResult, settleView, unexpectedFailure } from "../core/readiness.js";
import { loadVehicleModel } from "../view/model-loader.js";
import { createAddPointer, createSelectPointer, pressEscape } from "./press.js";
import { logRejectedRequest, readRequest } from "./request.js";
import {
  contractLine, describeAddResult, describePlacements, describeReadiness, describeSelectResult, describeSelection,
  describeTools, requestModeLabel, viewLine,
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

/** 도구 영역. 추가는 editor.gate(), 선택은 editor.selectGate() 로만 켠다. 이동·삭제는 다음 단위까지 비활성이다. */
function renderTools() {
  const t = describeTools(editor ? editor.gate() : null, editor ? editor.isAdding() : false,
    editor ? editor.selectGate() : null);
  const add = $("tool-add");
  add.disabled = !t.addEnabled;
  add.setAttribute("aria-pressed", String(t.addPressed));
  const select = $("tool-select");
  select.disabled = !t.selectEnabled;
  select.setAttribute("aria-pressed", String(t.selectPressed));
  $("tools-hint").textContent = t.hint;
}

/** 선택한 차량 한 줄. */
function renderSelectionLine() {
  $("selection-line").textContent = editor
    ? describeSelection(editor.snapshot(), editor.selectedId(), { selectGate: editor.selectGate(), adding: editor.isAdding() })
    : "없음 — 편집 준비가 끝나면 놓인 차량을 눌러 선택한다";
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

/** 선택 결과 줄. 바뀐 것이 없는 결과면 결과 줄을 숨긴다. */
function renderSelection(res) {
  renderSelectionLine();
  const d = describeSelectResult(res);
  $("select-result").hidden = !d;
  if (d) {
    $("select-result").dataset.tone = d.tone;
    $("select-result-title").textContent = d.title;
    fillList($("select-result-lines"), d.lines);
  }
}

function renderPlacements(last) {
  const d = describeAddResult(last);
  $("add-result").hidden = !d;
  if (d) {
    $("add-result").dataset.tone = d.tone;
    $("add-result-title").textContent = d.title;
    fillList($("add-result-lines"), d.lines);
  }
  fillList($("placement-list"), editor ? describePlacements(editor.snapshot()) : []);
  $("placement-empty").hidden = Boolean(editor && editor.snapshot().placements.length);
  renderSelectionLine();
}

let view = null;

/** 최소 뷰를 만든다. 성공하면 null, 실패하면 오류 객체를 돌려준다. */
async function showScene(pkg) {
  try {
    const { createInterimView } = await import("../view/interim-view.js");
    view = createInterimView($("viewport"));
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
    const viewError = await showScene(r.scene);
    r = settleView(r, viewError, log);
    if (r.editable && view) {
      const policyRead = await loadPolicy({
        mode: r.mode, sceneContractVersion: r.contract?.version, fetchPolicy: () => fetchJson(POLICY_URL), log,
      });
      editor = createEditor({ result: r, policyRead, view, log });
      connectEditing();
    }
    renderStatus(r, viewError === null ? "shown" : "failed");
    renderPlacements(null);
    renderSelection(null);
  }
  if (r.state !== STATE.READY) $("scenes").open = true;
  return r;
}

/** 추가·선택 버튼, 캔버스 누름, Esc 를 편집기에 연결한다. 상태 판단은 편집기가 한다. */
function connectEditing() {
  const stopAdding = (res) => {
    view.setControlsEnabled(true);
    renderTools();
    renderPlacements(res);
  };
  const cancelAdding = () => {
    editor.cancelAdd();
    stopAdding({ cancelled: true });
  };
  $("tool-add").addEventListener("click", () => {
    if (editor.isAdding()) {
      cancelAdding();
      return;
    }
    const before = editor.selectedId();
    editor.beginAdd();
    view.setControlsEnabled(!editor.isAdding());
    renderTools();
    renderSelectionLine();
    noteSelectionLostDuringAdd(before);  // 추가 시작 때 어긋남을 찾아 선택이 풀렸을 수 있다
  });
  // 선택 버튼: 추가 중이면 추가를 취소하고 선택 도구로 돌아간다. 선택 도구에서는 할 일이 없다.
  $("tool-select").addEventListener("click", () => {
    if (editor.isAdding()) cancelAdding();
  });
  const canvas = view.domElement;
  const addPointer = createAddPointer({ editor, pick: (e) => view.pickGround(e.clientX, e.clientY) });
  const selectPointer = createSelectPointer({ editor, pick: (e) => view.pickVehicle(e.clientX, e.clientY) });
  const pointers = [addPointer, selectPointer];
  canvas.addEventListener("pointerdown", (e) => {
    // 도구는 하나만 켜져 있어 많아야 한쪽이 기록한다. 둘 다 불러야 각자 기록을 바꾼다.
    const recorded = pointers.map((p) => p.down(e)).some(Boolean);
    if (!recorded) return;
    // 잡기에 실패해도(합성 사건 등) 캔버스 위의 이동은 그대로 받는다.
    try { canvas.setPointerCapture(e.pointerId); } catch { /* 잡지 않고 진행한다 */ }
  });
  canvas.addEventListener("pointermove", (e) => pointers.forEach((p) => p.move(e)));
  canvas.addEventListener("pointercancel", () => pointers.forEach((p) => p.cancel()));
  // 누르는 중에 잡기가 풀리면 이동을 놓쳤을 수 있어 다음 뗌을 요청으로 받지 않는다.
  // 정상 뗌 뒤의 해제는 이미 기록이 비어 있어 영향이 없다.
  canvas.addEventListener("lostpointercapture", () => pointers.forEach((p) => p.cancel()));
  canvas.addEventListener("pointerup", (e) => {
    // 두 포인터 모두 불러 각자 기록을 비운다. 도구가 하나라 결과는 많아야 하나다.
    const before = editor.selectedId();
    const added = addPointer.up(e);
    const picked = selectPointer.up(e);
    if (added) {
      if (added.dragged) {
        renderPlacements(added);
        return;
      }
      view.render();
      stopAdding(added);
      noteSelectionLostDuringAdd(before);
      return;
    }
    if (picked) {
      view.render();
      renderTools();
      renderSelection(picked);
    }
  });
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const r = pressEscape({ editor, pointers });
    if (r.addCancelled) {
      stopAdding({ cancelled: true });
      return;
    }
    view.render();
    renderTools();
    renderSelection(r.selection);
  });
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
