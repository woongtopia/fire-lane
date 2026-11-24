import { inspectCctvReview, TRIAL_OPTICS } from "./review-data.js";
import { createCctvDisplay } from "./display.js";
import { deriveRoadDirections } from "./road-directions.js";
import { createDirectionSelection } from "./direction-selection.js";
import { bindDirectionShortcuts, DIRECTION_SHORTCUT_LIMIT } from "./direction-shortcuts.js";
import { createCameraSearchIndex, filterCameraSites } from "./camera-search.js";
import { bindPreviewLayout } from "./preview-layout.js";
import { bindPreviewResize } from "./preview-resize.js";
import { bindAppearanceControls } from "../gis/appearance-controls.js";
import { getPhotoReference } from "../gis/photo-reference.js";

const $ = (id) => document.getElementById(id);
let view = null, display = null;
let cameras = [], labels = [], buttons = [];
let data = null, site = null;
let mode = "perspective", showFrustum = true;
let roadSites = new Map(), selection = null;
let unbindDirectionShortcuts = () => {};
const directionButtons = [], directionLists = new Map();
const siteEntries = new Map(), searchNotes = new Map();
let searchIndex = [];

async function readBytes(url, command) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`자료를 읽지 못했습니다 (HTTP ${response.status}). 저장소 루트에서 ${command}를 실행해 주세요.`);
  return response.arrayBuffer();
}

async function sha256(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join("");
}

function describeRows(container, rows, wrap = false) {
  container.replaceChildren(...rows.map(([name, value]) => {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = name;
    dd.textContent = value;
    if (wrap) {
      const item = document.createElement("div");
      item.append(dt, dd);
      return item;
    }
    const fragment = document.createDocumentFragment();
    fragment.append(dt, dd);
    return fragment;
  }));
}

function selectCamera(id) {
  if (!display) return false;
  return showSelection(selection.selectSite(id));
}

function selectDirection(index) {
  if (!display) return false;
  return showSelection(selection.selectDirection(index));
}

function showSelection(chosen) {
  if (!chosen) return false;
  const { siteId: id, direction, directionIndex } = chosen;
  const record = cameras.find((camera) => camera.id === id);
  const roadSite = roadSites.get(id);
  const number = cameras.indexOf(record) + 1;
  const title = `GCTV ${number}-${directionIndex + 1} · ${direction.label}`;
  const { config, pose } = display.select(id, direction.id);
  for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.cameraId === id));
  for (const button of directionButtons) button.setAttribute("aria-pressed", String(button.dataset.directionId === direction.id));
  for (const [siteId, list] of directionLists) list.hidden = siteId !== id;
  $("preview-title").textContent = title;
  $("preview-site").textContent = record.label;
  $("preview-screen").setAttribute("aria-label", `${record.label} · ${title} · 가까운 도로에 임시 배치한 GCTV 가상 화면`);
  const directionCount = roadSite.directions.length;
  $("direction-heading-label").textContent = `도로 가지별 ${directionCount}방향 · 임시`;
  const shortcutCount = Math.min(directionCount, DIRECTION_SHORTCUT_LIMIT);
  $("direction-shortcuts-hint").textContent = `Shift+${shortcutCount === 1 ? "1" : `1~${shortcutCount}`}${directionCount > DIRECTION_SHORTCUT_LIMIT ? " · 전체 방향은 버튼 선택" : ""}`;
  $("preview-card").hidden = false;
  setPreviewCollapsed(false);
  $("preview-body").scrollTop = 0;
  const offset = Math.hypot(...config.position.map((n, i) => n - record.position[i]));
  $("trial-position-note").textContent = `도로 위 임시 위치 · 원본 GIS 지점과 ${offset.toFixed(1)} m 차이. ${direction.position_reason || roadSite.position_reason} 실측 후 필요한 지점의 위치를 조정할 예정입니다.`;
  describeRows($("camera-settings"), [
    ["선택한 GCTV 방향", title],
    ["높이 · 지면 위 · 문서 기준", `${config.height_m.toFixed(1)} m`],
    ["방향 · 북 0°, 시계방향", `${config.heading_deg.toFixed(1)}°`],
    ["아래로 기울기 · 사용자 조정", `${config.tilt_deg.toFixed(1)}° · 기존보다 위로 10°`],
    ["수평 / 수직 화각 · 임시", `${config.horizontal_fov_deg.toFixed(1)}° / ${pose.vertical_fov_deg.toFixed(1)}°`],
    ["화면 비율", "16:9"],
    ["시야 표시 끝거리", `${config.preview_depth_m} m · 광축 기준`],
  ], true);
  describeRows($("source-info"), [
    ["표시명 / 출처", `GCTV ${String(number).padStart(2, "0")} · GIS 자료 출처 CCTV`],
    ["위치 상태", "도로 위 지점은 중앙선만 보정 · 도로 밖은 가까운 큰 도로 우선 · 원본 GIS 좌표 보존 · 현장 미확인"],
    ["경도, 위도", record.lonlat.map((n) => n.toFixed(6)).join(", ")],
    ["로컬 동, 북 (m)", record.position.map((n) => n.toFixed(3)).join(", ")],
    ["임시 촬영 위치 (동, 북 m)", config.position.map((n) => n.toFixed(3)).join(", ")],
    ["위치 차이 / 조정 사유", `${offset.toFixed(3)} m · ${direction.position_reason || roadSite.position_reason}`],
    ["배치 기준 도로", roadSite.evidence?.anchor_road_id ?? "자료 없음"],
    ["방향 근거 도로", direction.source_road_ids.join(", ")],
    ["조준 기준", direction.evidence.heading_basis],
    ["방향 구성", `연결 도로 가지마다 1방향 · 총 ${directionCount}방향 · 방위가 같아도 별도로 표시`],
    ["가상 방향 ID", direction.id],
    ["방향·배치 상태", "도로 중앙선 기준 공통 위치 · 교차부·가림 회피 추가 이동 없음 · 실제 설치 위치·방향 미확인"],
    ["촬영 설정 근거", "한화비전 XNO-6080RG 촬영설정표 v1.5 · 2장 · 기울기는 사용자 요청으로 하향 30°에서 20°로 조정"],
    ["촬영값 상태", "높이는 문서 기준 · 기울기는 사용자 조정 · 화각은 임시값 · 현장 촬영값 미확인"],
    ["지점 ID / 원본 행", `${record.id} / ${record.source_feature_index ?? record.team_source_feature_index} (0부터)`],
    ["GIS 미터 좌표계", `${data.frame.metric_crs} · x=동, y=높이, z=−북`],
    ["GIS 원점 (동, 북)", data.frame.origin.join(", ")],
    ["위치 자료", record.source_path ?? data.source.path],
    ["위치 자료 SHA-256", record.source_sha256 ?? data.source.sha256],
    ["장면 SHA-256", data.site_sha256],
    ...(data.camera_expansion ? [["확장 장면 SHA-256", data.camera_expansion.gis_expansion_sha256]] : []),
    ["목록 선택 기준", data.selection.meaning],
    ["원본 촬영방면", `${record.source_properties?.["촬영방면"] ?? "자료 없음"} · 실제 방위각·화각으로 사용하지 않음`],
    ["장비 표시", "지주·카메라 외형 크기는 위치 확인용 기호"],
  ]);
  updateSearch();
  view?.render();
  return true;
}

function populate() {
  $("camera-count").textContent = `${cameras.length}곳`;
  for (const [index, record] of cameras.entries()) {
    const number = String(index + 1).padStart(2, "0");
    const siteName = `GCTV ${number}`;
    const entry = document.createElement("div");
    entry.className = "camera-entry";
    entry.dataset.cameraId = record.id;
    siteEntries.set(record.id, entry);
    $("camera-list").append(entry);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "camera-option";
    button.dataset.cameraId = record.id;
    button.setAttribute("aria-pressed", "false");
    const count = document.createElement("span"), title = document.createElement("strong"), note = document.createElement("small"), text = document.createElement("span");
    count.className = "number";
    count.textContent = siteName;
    title.textContent = record.label;
    note.textContent = `도로 기준 임시 배치 · ${roadSites.get(record.id).directions.length}방향`;
    text.append(title, note);
    button.append(count, text);
    button.addEventListener("click", () => selectCamera(record.id));
    button.disabled = true;
    entry.append(button);
    buttons.push(button);
    const searchNote = document.createElement("p");
    searchNote.className = "search-match";
    searchNote.hidden = true;
    searchNotes.set(record.id, searchNote);
    entry.append(searchNote);
    const list = document.createElement("div");
    list.className = "direction-list";
    list.hidden = true;
    list.setAttribute("aria-label", `${siteName} 촬영 방향 선택`);
    directionLists.set(record.id, list);
    $("direction-options").append(list);
    for (const [directionIndex, direction] of roadSites.get(record.id).directions.entries()) {
      const directionButton = document.createElement("button");
      directionButton.type = "button";
      directionButton.className = "direction-option";
      directionButton.dataset.directionId = direction.id;
      directionButton.setAttribute("aria-pressed", "false");
      if (directionIndex < DIRECTION_SHORTCUT_LIMIT) directionButton.setAttribute("aria-keyshortcuts", `Shift+${directionIndex + 1}`);
      const directionName = `GCTV ${index + 1}-${directionIndex + 1}`;
      directionButton.title = `${directionName} · ${direction.label}${directionIndex < DIRECTION_SHORTCUT_LIMIT ? ` · Shift+${directionIndex + 1}` : ""}`;
      directionButton.setAttribute("aria-label", `${directionName} · ${direction.label}`);
      const directionTitle = document.createElement("strong"), compass = document.createElement("small");
      directionTitle.textContent = directionName;
      compass.textContent = `${direction.label.split(" · ")[0]} · ${direction.heading_deg.toFixed(1)}°`;
      directionButton.append(directionTitle, compass);
      directionButton.disabled = true;
      directionButton.addEventListener("click", () => selectDirection(directionIndex));
      directionButtons.push(directionButton);
      list.append(directionButton);

      const directionLabel = document.createElement("button");
      directionLabel.type = "button";
      directionLabel.className = "camera-label direction-label";
      directionLabel.dataset.directionId = direction.id;
      directionLabel.textContent = directionName;
      directionLabel.title = `${direction.label} · 가까운 도로에 임시 배치`;
      directionLabel.setAttribute("aria-label", `${directionName} ${direction.label} 가상 방향 선택`);
      directionLabel.setAttribute("aria-pressed", "false");
      directionLabel.hidden = true;
      directionLabel.disabled = true;
      directionLabel.addEventListener("click", () => { selection.selectSite(record.id); selectDirection(directionIndex); });
      directionButtons.push(directionLabel);
      $("labels").append(directionLabel);
      const radians = direction.heading_deg * Math.PI / 180;
      labels.push({ el: directionLabel, position: [direction.position[0] + 8 * Math.sin(radians), direction.position[1] + 8 * Math.cos(radians)],
        height: TRIAL_OPTICS.height_m, camera: true, siteId: record.id });
    }

    const label = document.createElement("button");
    label.type = "button";
    label.className = "camera-label original-label";
    label.dataset.cameraId = record.id;
    label.textContent = siteName;
    label.title = `${siteName} · ${record.label} · 원본 GIS 등록 위치`;
    label.setAttribute("aria-label", `${siteName} ${record.label} 위치 선택`);
    label.setAttribute("aria-pressed", "false");
    label.hidden = true;
    label.disabled = true;
    label.addEventListener("click", () => selectCamera(record.id));
    $("labels").append(label);
    buttons.push(label);
    labels.push({ el: label, position: record.position, height: 0.2, camera: true });
  }
  for (const landmark of site.landmarks.filter((item) => item.id !== "origin")) {
    const label = document.createElement("span");
    label.className = "landmark-label";
    label.textContent = landmark.label;
    label.hidden = true;
    $("labels").append(label);
    labels.push({ el: label, position: landmark.point, height: 0.1 });
  }
}

// 검색은 목록만 바꾼다. 지도·선택·지점별 방향 기억은 그대로 두고 숨겨진 선택을 알린다.
function updateSearch() {
  const query = $("camera-search").value;
  const matches = filterCameraSites(searchIndex, query);
  const visibleIds = new Set(matches.map((entry) => entry.cameraId));
  for (const [id, entry] of siteEntries) entry.hidden = !visibleIds.has(id);
  for (const match of matches) {
    const note = searchNotes.get(match.cameraId);
    const reasons = match.matches.map((reason) => `${reason.label}: ${reason.value}`);
    note.hidden = reasons.length === 0;
    note.textContent = reasons.join(" · ");
  }
  $("search-status").textContent = query.trim()
    ? `검색 결과 ${matches.length} / ${cameras.length}곳` : `전체 ${cameras.length}곳 표시`;
  $("search-empty").hidden = matches.length > 0 || cameras.length === 0;
  $("clear-search").disabled = !query;
  const selected = selection?.current();
  const selectedOutside = Boolean(selected && !visibleIds.has(selected.siteId));
  $("selection-filter-note").hidden = !selectedOutside;
  if (selectedOutside) {
    const number = cameras.findIndex((camera) => camera.id === selected.siteId) + 1;
    $("selection-filter-note").textContent = `현재 선택한 GCTV ${String(number).padStart(2, "0")}는 검색 결과 밖에 있습니다. 지도와 미리보기는 선택을 유지합니다.`;
  }
}

$("camera-search").addEventListener("input", updateSearch);
$("clear-search").addEventListener("click", () => {
  $("camera-search").value = "";
  updateSearch();
  $("camera-search").focus();
});

function placeLabels() {
  if (!view) return;
  const previewRect = $("preview-card").hidden ? null : $("preview-card").getBoundingClientRect();
  const placed = [];
  const overlaps = (a, b) => a.right + 4 > b.left && a.left - 4 < b.right
    && a.bottom + 4 > b.top && a.top - 4 < b.bottom;
  // 원본 GIS 위치 표제를 먼저 배치해 가까운 가상 방향 표제로 덮이지 않게 한다.
  const priority = (label) => !label.camera ? 3 : !label.siteId ? 0
    : label.el.dataset.directionId === selection?.current()?.direction.id ? 1 : 2;
  for (const label of [...labels].sort((a, b) => priority(a) - priority(b))) {
    if (label.siteId && label.siteId !== selection?.current()?.siteId) { label.el.hidden = true; continue; }
    const point = view.projectPoint(label.position, label.height);
    label.el.hidden = !point.visible || point.y < 95;
    if (!label.el.hidden) {
      label.el.style.left = `${point.x}px`;
      label.el.style.top = `${point.y}px`;
      // 미리보기는 같은 canvas의 일부다. 투명 카드 뒤의 지도 HTML 표제도 가린다.
      let rect = label.el.getBoundingClientRect();
      if (label.camera) {
        for (let attempt = 1; attempt <= 3 && placed.some((other) => overlaps(rect, other)); attempt++) {
          label.el.style.top = `${point.y - attempt * 26}px`;
          rect = label.el.getBoundingClientRect();
        }
      }
      label.el.hidden = Boolean(previewRect && overlaps(rect, previewRect))
        || placed.some((other) => overlaps(rect, other));
      if (!label.el.hidden) placed.push(rect);
    }
  }
}

function setMode(next) {
  if (!view) return;
  mode = next;
  view.fitView(mode);
  $("view-top").setAttribute("aria-pressed", String(mode === "top"));
  $("view-perspective").setAttribute("aria-pressed", String(mode === "perspective"));
}

$("view-top").addEventListener("click", () => setMode("top"));
$("view-perspective").addEventListener("click", () => setMode("perspective"));
const unbindAppearance = bindAppearanceControls({ button: $("appearance-toggle"), note: $("appearance-note"), getView: () => view });
$("show-frustum").addEventListener("click", () => {
  if (!display) return;
  showFrustum = !showFrustum;
  display.setFrustumVisible(showFrustum);
  $("show-frustum").setAttribute("aria-pressed", String(showFrustum));
  view.render();
});
const unbindPreviewResize = bindPreviewResize({
  card: $("preview-card"),
  handles: [
    { element: $("preview-resize-left"), axis: "x" },
    { element: $("preview-resize-top"), axis: "y" },
    { element: $("preview-resize-corner"), axis: "both" },
  ],
  getBounds: () => {
    const card = $("preview-card");
    const inset = Number.parseFloat(getComputedStyle(card).right) || 0;
    const max = Math.max(1, card.parentElement.clientWidth - inset * 2);
    return { min: Math.min(320, max), max };
  },
  aspectRatio: TRIAL_OPTICS.aspect_ratio,
  onRender: () => view?.render(),
});

function setPreviewCollapsed(collapsed) {
  $("preview-resize-handles").hidden = collapsed;
  $("preview-body").hidden = collapsed;
  $("collapse-preview").textContent = collapsed ? "펼치기" : "접기";
  $("collapse-preview").setAttribute("aria-expanded", String(!collapsed));
}
$("collapse-preview").addEventListener("click", () => {
  setPreviewCollapsed(!$("preview-body").hidden);
  view?.render();
});

function selectedDirectionCount() {
  const current = selection?.current();
  return display && current ? roadSites.get(current.siteId).directions.length : 0;
}

async function main() {
  const [siteBytes, cameraBytes] = await Promise.all([
    readBytes("../gis/generated/site.json", ".venv\\Scripts\\python.exe scene3d\\gis\\build_scene.py"),
    readBytes("./generated/cameras.json", ".venv\\Scripts\\python.exe scene3d\\cctv\\build_cameras.py"),
  ]);
  // 현재 고도화 범위는 기존 GCTV 1~4 구역이다. 확장 자료는 자동으로 불러오지 않는다.
  site = JSON.parse(new TextDecoder().decode(siteBytes));
  data = JSON.parse(new TextDecoder().decode(cameraBytes));
  cameras = inspectCctvReview(data, site, await sha256(siteBytes));
  const [{ createInterimView }, { inspectGisCandidates }] = await Promise.all([
    import("../view/interim-view.js"), import("../gis/objects.js"),
  ]);
  inspectGisCandidates(site);
  const photo = getPhotoReference(site);
  $("photo-reference-note").hidden = !photo;
  $("photo-reference-note").textContent = photo ? `현실감 보기: ${photo.summary} 자료 색상 보기에서는 원본 GIS로 돌아갑니다.` : "";
  roadSites = deriveRoadDirections(cameras, site);
  searchIndex = createCameraSearchIndex(cameras, roadSites);
  selection = createDirectionSelection(roadSites);
  populate();
  view = createInterimView($("viewport"), {
    onRender: placeLabels,
    viewExtension: (context) => {
      display = createCctvDisplay(context, { cameras, roadSites, previewElement: $("preview-screen"),
        previewClipElements: [$("preview-body"), $("preview-card")] });
      return display;
    },
  });
  view.showGisCandidates(site);
  if (cameras.length) {
    // 가장 북쪽 지점부터 여는 화면 순서일 뿐 추천 설치 위치나 확정 카메라 선택이 아니다.
    const initial = cameras.reduce((north, camera) => camera.position[1] > north.position[1] ? camera : north);
    selectCamera(initial.id);
  }
  $("status").dataset.state = "ready";
  $("status").textContent = cameras.length
    ? `GCTV ${cameras.length}곳 · 도로 방향별 미리보기 ${[...roadSites.values()].reduce((sum, item) => sum + item.directions.length, 0)}개. 실제 설치대수가 아닙니다.`
    : "이 범위의 GCTV 등록 지점이 없습니다. 위치를 임의로 만들지 않았습니다.";
  $("status").hidden = cameras.length > 0;
  for (const button of [...buttons, ...directionButtons]) button.disabled = false;
  unbindDirectionShortcuts = bindDirectionShortcuts(window, selectedDirectionCount, selectDirection);
  for (const id of ["view-top", "view-perspective", "appearance-toggle"]) $(id).disabled = false;
  $("show-frustum").disabled = cameras.length === 0;
  $("camera-search").disabled = false;
  updateSearch();
  placeLabels();
}

main().catch((error) => {
  try { view?.dispose(); } catch { /* 최초 준비 오류를 보존한다. */ }
  view = null;
  display = null;
  $("preview-card").hidden = true;
  for (const label of labels) label.el.hidden = true;
  for (const button of [...buttons, ...directionButtons]) button.disabled = true;
  unbindDirectionShortcuts();
  $("camera-search").disabled = true;
  $("clear-search").disabled = true;
  $("status").dataset.state = "error";
  $("status").hidden = false;
  $("status").textContent = `화면 준비 실패: ${error.message} Three.js가 차단되었다면 인터넷 연결도 확인해 주세요.`;
});

// 크기가 같아도 스크롤·상세 펼침으로 카드 안 미리보기의 위치가 달라질 수 있다.
const unbindPreviewLayout = bindPreviewLayout({
  scrollElement: $("preview-body"),
  resizeElements: [$("preview-screen"), $("preview-body"), $("preview-card")],
  toggleElements: [$("settings-details"), $("source-details")],
  onRender: () => view?.render(),
});
window.addEventListener("pagehide", () => {
  unbindPreviewResize();
  unbindAppearance();
  unbindDirectionShortcuts();
  try { unbindPreviewLayout(); }
  finally {
    try { view?.dispose(); }
    finally { view = null; display = null; }
  }
});
window.addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });
