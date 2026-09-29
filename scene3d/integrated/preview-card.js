/* 통합 GCTV 카드의 표시만 담당한다. 광학 설정·카메라·renderer를 만들거나 바꾸지 않는다.
   출처 항목과 문구는 cctv/main.js showSelection과 동일한 검토 근거를 유지한다. */

import { bindPreviewResize } from "../cctv/preview-resize.js";
import { TRIAL_OPTICS } from "../cctv/review-data.js";

function finite(value) {
  if (!Number.isFinite(value)) throw new TypeError("GCTV 미리보기 수치는 유한한 숫자여야 합니다.");
  return value;
}

const fixed = (value, digits) => finite(value).toFixed(digits);

function coordinates(value, digits) {
  if (!Array.isArray(value) || value.length !== 2) throw new TypeError("GCTV 미리보기 좌표는 숫자 두 개여야 합니다.");
  return value.map((n) => fixed(n, digits)).join(", ");
}

function aspectLabel(value) {
  if (!Number.isFinite(value) || value <= 0) throw new TypeError("GCTV 미리보기 화면 비율이 유효하지 않습니다.");
  // 설정을 덮어쓰지 않는 표시용 약분이다. 보통의 정수 비율이 아니면 소수 비율로 남긴다.
  for (let denominator = 1; denominator <= 100; denominator++) {
    const numerator = Math.round(value * denominator);
    if (numerator > 0 && Math.abs(numerator / denominator - value) < 1e-10) return `${numerator}:${denominator}`;
  }
  return `${value}:1`;
}

/** display.select()가 돌려준 config/pose를 표시한다. 시험 광학 수치를 복제하지 않는다. */
export function buildPreviewDetails({ camera, direction, title, number, roadSite, data, config, pose }) {
  if (!Number.isInteger(number) || number < 1) throw new TypeError("GCTV 표시 번호는 양의 정수여야 합니다.");
  const originalPosition = coordinates(camera.position, 3);
  const trialPosition = coordinates(config.position, 3);
  const offset = Math.hypot(...config.position.map((n, i) => n - camera.position[i]));
  const reason = direction.position_reason || roadSite.position_reason;
  const aspect = aspectLabel(config.aspect_ratio);
  return {
    title,
    site: camera.label,
    screenLabel: `${camera.label} · ${title} · 도로 방향별 GCTV 가상 화면`,
    positionNote: `도로 위 가상 위치 · 원본 GIS 지점과 ${fixed(offset, 1)} m 차이. ${reason}`,
    settingsRows: [
      ["선택한 GCTV 방향", title],
      ["높이 · 지면 위 · 문서 기준", `${fixed(config.height_m, 1)} m`],
      ["방향 · 북 0°, 시계방향", `${fixed(config.heading_deg, 1)}°`],
      ["아래로 기울기 · 평지 기준", `${fixed(config.tilt_deg, 1)}°`],
      ["수평 / 수직 화각 · 임시", `${fixed(config.horizontal_fov_deg, 1)}° / ${fixed(pose.vertical_fov_deg, 1)}°`],
      ["화면 비율", aspect],
      ["시야 표시 끝거리", `${finite(config.preview_depth_m)} m · 광축 기준`],
    ],
    sourceRows: [
      ["표시명 / 출처", `GCTV ${String(number).padStart(2, "0")} · GIS 자료 출처 CCTV`],
      ["위치 상태", "GIS 등록 위치 · 현장 미확인"],
      ["경도, 위도", coordinates(camera.lonlat, 6)],
      ["로컬 동, 북 (m)", originalPosition],
      ["가상 관찰 위치 (동, 북 m)", trialPosition],
      ["위치 차이 / 조정 사유", `${fixed(offset, 3)} m · ${reason}`],
      ["방향 근거 도로", direction.source_road_ids.join(", ")],
      ["조준 기준", direction.evidence.heading_basis],
      ["교차부 방향 구성", roadSite.evidence.exclusion_reason || "연결 도로별 가상 방향 · 선택된 제작 구간 밖의 도로도 포함"],
      ["가상 방향 ID", direction.id],
      ["방향·배치 상태", "연결 도로에서 계산한 MVP 가상 시점 · 실제 설치대수·설치좌표 아님"],
      ["촬영 설정 근거", "한화비전 XNO-6080RG 제품사양과 촬영설정표 v1.5 · 2장"],
      ["촬영값 상태", "높이·평지 기울기는 문서 기준 · 화각은 임시값 · 현장 촬영값 미확인"],
      ["지점 ID / 원본 행", `${camera.id} / ${camera.source_feature_index} (0부터)`],
      ["GIS 미터 좌표계", `${data.frame.metric_crs} · x=동, y=높이, z=−북`],
      ["GIS 원점 (동, 북)", data.frame.origin.join(", ")],
      ["위치 자료", data.source.path],
      ["위치 자료 SHA-256", data.source.sha256],
      ["장면 SHA-256", data.site_sha256],
      ["목록 선택 기준", "대상 중심선 30m 이내 지점 · 화면 문맥용, 촬영 범위 아님"],
      ["원본 촬영방면", `${camera.source_properties?.["촬영방면"] ?? "자료 없음"} · 실제 방위각·화각으로 사용하지 않음`],
      ["장비 표시", "지주·카메라 외형 크기는 위치 확인용 기호"],
    ],
  };
}

export function bindIntegratedPreview({ root, onRender, layout, ResizeObserverCtor = globalThis.ResizeObserver }) {
  if (!root?.ownerDocument || typeof root.querySelector !== "function") throw new TypeError("GCTV 미리보기 카드가 필요합니다.");
  if (onRender !== undefined && typeof onRender !== "function") throw new TypeError("GCTV 미리보기 렌더 요청은 함수여야 합니다.");
  const doc = root.ownerDocument;
  const get = (id) => {
    const element = root.querySelector(`#${id}`);
    if (!element) throw new Error(`GCTV 미리보기 요소가 없습니다: ${id}`);
    return element;
  };
  const title = get("preview-title"), site = get("preview-site"), body = get("preview-body");
  const collapse = get("collapse-preview"), settings = get("camera-settings");
  const positionNote = get("trial-position-note"), source = get("source-info"), screen = get("preview-screen");
  const resizeHandles = get("preview-resize-handles");
  const handles = [
    { element: get("preview-resize-left"), axis: "x" },
    { element: get("preview-resize-top"), axis: "y" },
    { element: get("preview-resize-corner"), axis: "both" },
  ];
  let disposed = false;
  let layoutObserver = null;

  // 창 크기와 안내 문구 줄 수가 달라져도 도구·상태 안내 사이에서만 스크롤한다.
  function fitLayout() {
    if (disposed || !layout) return;
    const scene = layout.scene.getBoundingClientRect();
    const toolbar = layout.toolbar.getBoundingClientRect();
    const status = layout.status.getBoundingClientRect();
    const spaces = {
      "--preview-top-space": Math.max(12, toolbar.bottom - scene.top + 12),
      "--preview-bottom-space": Math.max(12, scene.bottom - status.top + 12),
    };
    for (const [name, pixels] of Object.entries(spaces)) {
      const value = `${Math.ceil(pixels)}px`;
      if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value);
    }
  }
  if (layout && typeof ResizeObserverCtor === "function") {
    layoutObserver = new ResizeObserverCtor(() => {
      if (disposed) return;
      fitLayout();
      onRender?.();
    });
    for (const element of [layout.scene, layout.toolbar, layout.status]) layoutObserver.observe(element);
  }

  function setCollapsed(value) {
    body.hidden = value;
    resizeHandles.hidden = value;
    collapse.textContent = value ? "펼치기" : "접기";
    collapse.setAttribute("aria-expanded", String(!value));
  }

  function rows(values, wrap = false) {
    return values.flatMap(([name, value]) => {
      const dt = doc.createElement("dt"), dd = doc.createElement("dd");
      dt.textContent = name;
      dd.textContent = value;
      if (!wrap) return [dt, dd];
      const item = doc.createElement("div");
      item.append(dt, dd);
      return [item];
    });
  }

  function toggle() {
    if (disposed || collapse.disabled) return;
    setCollapsed(!body.hidden);
    onRender?.();
  }
  collapse.addEventListener("click", toggle);
  let unbindResize;
  try {
    unbindResize = bindPreviewResize({
      card: root, handles,
      getBounds: () => {
        const inset = Number.parseFloat(doc.defaultView.getComputedStyle(root).right) || 0;
        const max = Math.max(1, root.parentElement.clientWidth - inset * 2);
        return { min: Math.min(320, max), max };
      },
      aspectRatio: TRIAL_OPTICS.aspect_ratio,
      onRender: () => onRender?.(),
    });
  } catch (error) {
    collapse.removeEventListener("click", toggle);
    layoutObserver?.disconnect();
    throw error;
  }

  return {
    show(selection) {
      if (disposed) return false;
      // 포맷·노드 생성 오류가 이전 카드의 일부만 바꾸지 않도록 먼저 준비한다.
      const details = buildPreviewDetails(selection);
      const settingRows = rows(details.settingsRows, true), sourceRows = rows(details.sourceRows);
      title.textContent = details.title;
      site.textContent = details.site;
      screen.setAttribute("aria-label", details.screenLabel);
      positionNote.textContent = details.positionNote;
      settings.replaceChildren(...settingRows);
      source.replaceChildren(...sourceRows);
      collapse.disabled = false;
      setCollapsed(false);
      body.scrollTop = 0;
      root.hidden = false;
      fitLayout();
      onRender?.();
      return true;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      collapse.removeEventListener("click", toggle);
      collapse.disabled = true;
      root.hidden = true;
      try { unbindResize(); }
      finally {
        layoutObserver?.disconnect();
        if (layout) {
          root.style.removeProperty("--preview-top-space");
          root.style.removeProperty("--preview-bottom-space");
        }
      }
    },
  };
}
