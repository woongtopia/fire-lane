/* scene3d/app/main.js — 3D 편집 앱 골격의 진입점
   ════════════════════════════════════════════════════════════
   주소 해석(app/request.js) → 장면 불러오기·준비 판정(core/readiness.js)
   → 화면 문구(app/status-text.js)로 DOM 채우기 → 최소 뷰(view, 임시).
   이 파일은 DOM 연결과 흐름 순서만 맡는다.

   ★ 편집기(core/editor.js)는 settleView 결과가 편집 가능하고 3D 화면이 있을 때만
     한 번 만든다. "추가" 버튼 상태와 요청 거부는 모두 editor.gate() 한 판정을 쓴다.
     선택·이동·삭제 버튼은 다음 단위까지 비활성이다.
   ★ 추가 요청 여부는 app/press.js 가 정한다. 누른 뒤 한 번도 움직이지 않고 같은 자리에서
     뗄 때만 요청하며, 끌었다 놓으면(원위치로 돌아와 떼도) 요청하지 않고 추가 모드를
     유지한다. 누르면 포인터를 캔버스에 잡아 캔버스 밖으로 나간 이동도 받는다.
   ★ 배치 정책(src/contracts/placement_policy_draft.json)은 장면 준비 뒤에 읽는다.
     못 읽으면 추가만 막고 장면 준비 판정은 바꾸지 않는다.
   ★ 준비 판정은 나오는 즉시 표시한다. 최소 뷰는 Three.js CDN 에 닿지 못해도
     상태 표시가 살아 있도록 그 뒤에 동적으로 불러온다.
   ★ 사건 로거는 여기서 한 번 만들어 core 에 주입한다. 이 파일도 콘솔을 직접
     부르지 않는다(core/events.js).
   ════════════════════════════════════════════════════════════ */
import { consoleSink, createEventLog } from "../core/events.js";
import { createEditor } from "../core/editor.js";
import { loadPolicy } from "../core/policy.js";
import { STATE, loadScene, loadingResult, settleView, unexpectedFailure } from "../core/readiness.js";
import { loadVehicleModel } from "../view/model-loader.js";
import { createAddPointer } from "./press.js";
import { logRejectedRequest, readRequest } from "./request.js";
import {
  contractLine, describeAddResult, describePlacements, describeReadiness, describeTools, requestModeLabel, viewLine,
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

/** 도구 영역. 추가 버튼은 editor.gate() 로만 켠다. 나머지 버튼은 다음 단위까지 비활성이다. */
function renderTools() {
  const t = describeTools(editor ? editor.gate() : null, editor ? editor.isAdding() : false);
  const add = $("tool-add");
  add.disabled = !t.addEnabled;
  add.setAttribute("aria-pressed", String(t.addPressed));
  $("tools-hint").textContent = t.hint;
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
  }
  if (r.state !== STATE.READY) $("scenes").open = true;
  return r;
}

/** 추가 버튼·지면 누름·Esc 를 편집기에 연결한다. 상태 판단은 편집기가 한다. */
function connectEditing() {
  const stopAdding = (res) => {
    view.setControlsEnabled(true);
    renderTools();
    renderPlacements(res);
  };
  $("tool-add").addEventListener("click", () => {
    if (editor.isAdding()) {
      editor.cancelAdd();
      stopAdding({ cancelled: true });
      return;
    }
    editor.beginAdd();
    view.setControlsEnabled(!editor.isAdding());
    renderTools();
  });
  const canvas = view.domElement;
  const pointer = createAddPointer({ editor, pick: (e) => view.pickGround(e.clientX, e.clientY) });
  canvas.addEventListener("pointerdown", (e) => {
    if (!pointer.down(e)) return;
    // 잡기에 실패해도(합성 사건 등) 캔버스 위의 이동은 그대로 받는다.
    try { canvas.setPointerCapture(e.pointerId); } catch { /* 잡지 않고 진행한다 */ }
  });
  canvas.addEventListener("pointermove", (e) => pointer.move(e));
  canvas.addEventListener("pointercancel", () => pointer.cancel());
  // 누르는 중에 잡기가 풀리면 이동을 놓쳤을 수 있어 다음 뗌을 요청으로 받지 않는다.
  // 정상 뗌 뒤의 해제는 이미 기록이 비어 있어 영향이 없다.
  canvas.addEventListener("lostpointercapture", () => pointer.cancel());
  canvas.addEventListener("pointerup", (e) => {
    const res = pointer.up(e);
    if (!res) return;
    if (res.dragged) {
      renderPlacements(res);
      return;
    }
    view.render();
    stopAdding(res);
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && editor.isAdding()) {
      editor.cancelAdd();
      stopAdding({ cancelled: true });
    }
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
