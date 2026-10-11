/* 실제 GIS를 검토하는 읽기 전용 진입점. 편집용 ScenePackage로 해석하지 않는다. */
import { bindAppearanceControls } from "./appearance-controls.js";
import { getPhotoReference } from "./photo-reference.js";
import { getRoadDisplayWidth, hasDisplayWidth, CONNECTION_REVIEW_STATUS } from "./road-width-review.js";
const $ = (id) => document.getElementById(id);
let view = null;
let currentMode = "perspective";
let labelEntries = [];
let widthSummary = "";
let heightSummary = "";

const HEIGHT_LABELS = Object.freeze({
  REGISTERED_HEIGHT: "대장 높이",
  LEDGER_FLOORS_ESTIMATE: "대장 층수 추정",
  GIS_FLOORS_ESTIMATE: "GIS 층수 추정",
  USER_FLOORS_ESTIMATE: "사용자 지정 층수 추정",
  UNKNOWN_HEIGHT: "높이 미확인",
  PHOTO_LEDGER_REFERENCE: "대장 참고 · 사진 대응 추정",
});

function describeHeights(data) {
  const photo = getPhotoReference(data);
  $("photo-reference-note").hidden = !photo;
  $("photo-reference-note").textContent = photo ? `현실감 보기: ${photo.summary} 자료 색상 보기에서는 원본 GIS로 돌아갑니다.` : "";
  const registered = data.buildings.filter((b) => b.height_status === "REGISTERED_HEIGHT").length;
  const estimated = data.buildings.filter((b) => ["LEDGER_FLOORS_ESTIMATE", "GIS_FLOORS_ESTIMATE", "USER_FLOORS_ESTIMATE"].includes(b.height_status)).length;
  const userEstimates = data.buildings.filter((b) => b.height_status === "USER_FLOORS_ESTIMATE");
  const unknown = data.buildings.length - registered - estimated;
  heightSummary = `건물 ${registered}개는 대장 높이, ${estimated}개는 층수 기반 추정입니다.`;
  $("height-summary").textContent = heightSummary + (unknown ? ` ${unknown}개는 높이 미확인으로 평면 표시합니다.` : "")
    + (userEstimates.length ? ` 사용자 지정: ${userEstimates.map((b) => `${b.name} ${b.height_source.floors}층(${b.height_m}m)`).join(" · ")}.` : "");
  $("height-count").textContent = `${registered + estimated}개 입체 표시`;
  const rows = [...data.buildings, ...(photo?.buildings || [])].map((building) => {
    const landmark = (data.landmarks || []).find((item) =>
      (item.source_id != null && item.source_id === building.source_id)
      || (item.source_feature_index != null && building.height_source?.match?.poi_feature_indices?.includes(item.source_feature_index)));
    return { building, landmark };
  }).sort((a, b) => Number(Boolean(b.building.height_adjustment)) - Number(Boolean(a.building.height_adjustment))
    || Number(Boolean(b.landmark)) - Number(Boolean(a.landmark)));
  $("building-height-rows").replaceChildren(...rows.map(({ building, landmark }) => {
    const row = document.createElement("tr");
    const name = document.createElement("td"), height = document.createElement("td"), basis = document.createElement("td");
    name.textContent = (building.photoReference ? "[보완] " : "") + (landmark?.label || building.name || `건물 ${building.source_id}`);
    height.textContent = Number.isFinite(building.height_m) ? `${Number(building.height_m.toFixed(2))} m` : "미확인";
    basis.textContent = HEIGHT_LABELS[building.height_status] || "높이 미확인";
    row.dataset.heightKind = building.height_status === "REGISTERED_HEIGHT" ? "registered" : "estimated";
    const source = building.height_source;
    row.title = [`GIS 건물 ${building.source_id}`, source?.floors ? `층수 ${source.floors}` : null,
      source?.record_pk ? `건축물대장 ${source.record_pk}` : null, source?.match?.reason, source?.source_note].filter(Boolean).join(" · ");
    row.append(name, height, basis);
    return row;
  }));
}

function midpoint(points) {
  const lengths = points.slice(1).map((p, i) => Math.hypot(p[0] - points[i][0], p[1] - points[i][1]));
  let distance = lengths.reduce((a, b) => a + b, 0) / 2;
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0 && distance <= lengths[i]) {
      const t = distance / lengths[i];
      return points[i].map((n, axis) => n + t * (points[i + 1][axis] - n));
    }
    distance -= lengths[i];
  }
  return points[0];
}

function list(id, lines) {
  $(id).replaceChildren(...lines.map((line) => {
    const li = document.createElement("li");
    li.textContent = line;
    return li;
  }));
}

function describe(data) {
  const selected = data.roads.filter((r) => r.selected);
  const context = data.roads.filter((r) => !r.selected);
  $("road-count").textContent = `${data.roads.length}개`;
  $("building-count").textContent = `${data.buildings.length}개`;
  describeHeights(data);
  const radius = data.selection?.building_selection?.radius_m;
  $("selection-note").textContent = "코너베이크샵까지 포함하는 사용자의 범위 선택을 적용했습니다. 아래 원본 구간의 전체 선형을 표시하며, 구간 끝점이 현장의 정확한 경계로 확정된 것은 아닙니다."
    + (Number.isFinite(radius) ? ` 건물은 중심선에서 ${radius}m 이내에 닿는 외곽 전체를 추린 주변 후보입니다.` : "");
  if (data.area_expansion) $("selection-note").textContent = `${data.area_expansion.selection.label}까지 도로와 건물을 확장했습니다. 아래 세 구간은 기존 GCTV 검토 기준으로 유지합니다. 확장 경계는 첨부 지도를 참고한 표시 범위입니다.`;
  list("road-list", selected.map((r) => `${r.name || "도로명 없음"} · ${r.seg_id || "구간번호 없음"} · ${r.id}`));
  const widthLabels = [];
  const segmentNames = ["남쪽 굽은 구간", "중앙 직선 구간", "북쪽 교차로 앞"];
  $("width-rows").replaceChildren(...selected.map((road, i) => {
    const width = getRoadDisplayWidth(road);
    const ready = hasDisplayWidth(width);
    const tr = document.createElement("tr");
    const name = document.createElement("td"), value = document.createElement("td");
    name.textContent = segmentNames[i] || road.seg_id || road.id;
    value.textContent = ready ? `${width.width_m.toFixed(2)} m` : "미확인";
    tr.title = `${road.id} · ${ready ? `width_min_m · ${width.source} · 현장 검증: ${width.field_verified === true ? "자료상 완료" : "미확인"}` : width?.reason || "폭 자료 없음"}`;
    tr.append(name, value);
    if (ready) widthLabels.push({ point: midpoint(road.points), label: `${width.width_m.toFixed(2)} m`, width: true });
    return tr;
  }));
  const shownContext = context.filter((r) => hasDisplayWidth(getRoadDisplayWidth(r)));
  const reviewed = context.filter((r) => r.width_review);
  const connections = reviewed.filter((r) => r.width_review.status === CONNECTION_REVIEW_STATUS);
  widthSummary = `대상 ${widthLabels.length}개·주변 ${shownContext.length}개 도로 폭 표시${reviewed.length ? ` · 지도 측정 폭 보정 ${reviewed.length - connections.length}개 · 접속부 보정 ${connections.length}개` : ""}.`;
  $("context-width-summary").textContent = `주변 도로 폭 ${context.length}개 보기`;
  $("context-width-rows").replaceChildren(...[...context].sort((a, b) => Number(Boolean(b.width_review)) - Number(Boolean(a.width_review))).map((road) => {
    const width = getRoadDisplayWidth(road);
    const ready = hasDisplayWidth(width);
    const tr = document.createElement("tr");
    const name = document.createElement("td"), value = document.createElement("td");
    name.textContent = `${road.name || "도로명 없음"} · ${road.seg_id || road.id}`;
    const connection = width?.status === CONNECTION_REVIEW_STATUS;
    value.textContent = ready ? `${width.width_m.toFixed(2)} m${connection ? " · 접속부 보정·GIS 폭 유지" : road.width_review ? " · 지도 측정 폭 보정" : ""}` : "미확인";
    tr.title = `${road.id} · ${ready ? `${width.source} · 표본 ${road.source_properties?.n_sample ?? "미확인"}개` : width?.reason || "폭 자료 없음"}`;
    if (road.width_review) tr.title = connection
      ? `GIS 폭 ${width.width_m}m 유지. 보정 도로 쪽으로 약 31m에 걸쳐 완만하게 연결하며 북쪽 끝은 원래 위치를 유지합니다. 표시 연결 추정이며 위치 실측 아님.`
      : `GIS 원래 폭 ${road.width_display.width_m}m → 시험 표시 ${width.width_m}m. 사용자 네이버지도 3곳 측정 9.5~10m의 중간값. 서쪽 경계 유지·동쪽 확장, 현장 실측 아님.`;
    tr.append(name, value);
    return tr;
  }));
  const singleSamples = shownContext.filter((r) => !r.width_review && r.source_properties?.n_sample === 1);
  $("width-quality").hidden = singleSamples.length === 0;
  $("width-quality").textContent = singleSamples.map((r) => `${r.seg_id || r.id}의 ${r.width_display.width_m.toFixed(2)}m 폭은 표본 1개로 산출됐습니다.`).join(" ")
    + " 값을 그대로 표시했으며, 현장 도로 모양과 차이가 날 수 있습니다.";
  $("width-note").textContent = "중심선 양쪽에 표시 폭의 절반씩 적용합니다. 폭은 GIS 단면 표본의 최솟값이며 현장 실측값으로 확인된 것은 아닙니다."
    + " 흰색 양쪽 선은 표시 도로 경계 안쪽에 그리며, 노란 중앙선은 표시 폭 6m 이상에서만 보입니다."
    + (reviewed.length ? " GCTV14 주변 DM00935·DM00936은 사용자 지도 측정 9.5~10m의 중간값 9.75m를 서쪽 경계 유지·동쪽 확장 방식으로 시험 표시하고, 두 표시선의 끝을 연결합니다. 북쪽 DM03263은 GIS 폭 9.69m와 북쪽 끝을 유지한 채 완만하게 잇습니다. 원본 GIS 폭·중심선은 보존합니다." : "")
    + (widthLabels.length + shownContext.length < data.roads.length ? " 폭이 미확인인 구간은 중심선으로 남깁니다." : "");
  list("source-list", (data.sources || []).map((s) => `${s.file_name || s.path} · SHA-256 ${s.sha256}`));
  list("warnings", data.warnings || []);
  const f = data.frame;
  const rows = [
    ["읽어온 좌표", `${f.source_crs} · 경도, 위도`],
    ["미터 좌표계", f.metric_crs],
    ["3D 기준점 (동, 북)", f.origin.map((n) => n.toFixed(3)).join(", ") + " m"],
    ["화면 축", "x = 동, y = 높이, z = −북 · 1단위 = 1m"],
    ["기준점 적용", "미터 좌표에서 기준점을 뺀 로컬 좌표"],
    ["건물 높이", "CSV 대장 높이 우선 · 미확인 높이는 층수 × 3.3m 추정"],
    ["지면", "평면 기준 · 도로 경사와 건물 바닥 표고 미반영"],
  ];
  $("frame-info").replaceChildren(...rows.flatMap(([name, value]) => {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = name;
    dd.textContent = value;
    return [dt, dd];
  }));
  labelEntries = [...widthLabels, ...(data.landmarks || [])].map((landmark) => {
    const el = document.createElement("span");
    el.className = landmark.width ? "map-label width-label" : "map-label";
    el.textContent = landmark.label;
    el.hidden = true;
    $("labels").appendChild(el);
    const building = data.buildings.find((b) => landmark.source_id != null && b.source_id === landmark.source_id);
    return { point: landmark.point, height: Number.isFinite(building?.height_m) ? building.height_m + 0.15 : 0.1,
      el, width: Boolean(landmark.width) };
  });
}

function placeLabels() {
  if (!view) return;
  // 폭은 기준점 오른쪽, 장소명은 왼쪽에 둔다. 가까운 표제가 도로를 가리지 않게 한다.
  const placed = [];
  for (const { point, height, el, width } of labelEntries) {
    const p = view.projectPoint(point, height);
    el.hidden = !p.visible;
    if (!p.visible) continue;
    const half = el.offsetWidth / 2;
    const sideOffset = (width ? 1 : -1) * (half + 16);
    const x = Math.max(half + 6, Math.min($("viewport").clientWidth - half - 6, p.x + sideOffset));
    let y = p.y;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!placed.some((q) => Math.abs(q.x - x) < q.half + half + 6 && Math.abs(q.y - y) < 27)) break;
      y -= 28;
    }
    if (y < 85 || y > $("viewport").clientHeight - 30) { el.hidden = true; continue; }
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    placed.push({ x, y, half });
  }
}

function setMode(mode) {
  if (!view) return;
  currentMode = mode;
  view.fitView(mode);
  $("view-top").setAttribute("aria-pressed", String(mode === "top"));
  $("view-perspective").setAttribute("aria-pressed", String(mode === "perspective"));
}

$("view-top").addEventListener("click", () => setMode("top"));
$("view-perspective").addEventListener("click", () => setMode("perspective"));
$("view-reset").addEventListener("click", () => setMode(currentMode));
const unbindAppearance = bindAppearanceControls({ button: $("appearance-toggle"), note: $("appearance-note"),
  legend: $("data-color-legend"), getView: () => view });

async function main() {
  const started = performance.now();
  const res = await fetch("./generated/site.json", { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`장면 자료를 읽지 못했습니다 (HTTP ${res.status}). 프로젝트 루트에서 .venv\\Scripts\\python.exe scene3d\\gis\\build_scene.py 명령을 실행해 주세요.`);
  }
  // 현재 작업 범위는 GCTV 1~4의 기존 장면이다. 확장 자료는 별도로 보관한다.
  const data = await res.json();
  if (data.kind !== "REAL_GIS_REVIEW") throw new Error("실제 GIS 확인용 자료 형식이 아닙니다.");
  // CDN이 차단돼도 자료 근거와 오류 문구는 남긴다.
  describe(data);
  $("status").textContent = "자료를 읽었습니다. 3D 화면을 준비하는 중입니다.";
  const { createInterimView } = await import("../view/interim-view.js");
  view = createInterimView($("viewport"), { onRender: placeLabels });
  view.showGisCandidates(data);
  $("status").dataset.state = "ready";
  $("status").textContent = `${widthSummary} ${heightSummary}`;
  for (const id of ["view-top", "view-perspective", "view-reset", "appearance-toggle"]) $(id).disabled = false;
  const seconds = (performance.now() - started) / 1000;
  $("load-time").textContent = `이번 화면 준비 ${seconds.toFixed(2)}초`;
  placeLabels();
}

main().catch((error) => {
  try { view?.dispose(); } catch { /* 최초 오류를 표시한다. */ }
  view = null;
  for (const { el } of labelEntries) el.hidden = true;
  $("status").dataset.state = "error";
  $("status").textContent = `화면 준비 실패: ${error.message} Three.js를 불러오지 못했다면 인터넷 연결도 확인해 주세요.`;
});

window.addEventListener("pagehide", () => {
  unbindAppearance();
  view?.dispose();
  view = null;
});

// 브라우저의 뒤로 가기로 문서가 복원되면 pagehide에서 정리한 WebGL도 다시 만든다.
window.addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});
