/* CCTV 지점·방향별 장애 시험 상태. 실제 장비 상태·영상 품질 측정·AI 판정과 구분한다. */
export const CCTV_FAULT_MODES = Object.freeze({
  NORMAL: "normal", CAMERA_OFFLINE: "camera_offline", LENS_OBSCURED: "lens_obscured",
});

const DETAILS = Object.freeze({
  normal: Object.freeze({
    warning: false, reason_code: "NO_SIMULATED_FAULT",
    reason: "영상 입력이 가능합니다. AI 분석은 실행하지 않았습니다.",
    image_available: true, analysis_input_usable: true,
  }),
  camera_offline: Object.freeze({
    warning: true, reason_code: "SIMULATED_CAMERA_OFFLINE",
    reason: "CCTV 고장으로 영상 입력이 없습니다. 입력 영상이 없어 해당 화면의 도로 인식을 실행할 수 없습니다.",
    image_available: false, analysis_input_usable: false,
  }),
  lens_obscured: Object.freeze({
    warning: true, reason_code: "SIMULATED_LENS_OBSCURED",
    reason: "렌즈 이물질로 화면이 가려져 해당 화면의 도로를 인식할 수 없습니다. AI 분석은 실행하지 않았습니다.",
    image_available: true, analysis_input_usable: false,
  }),
});

function validateSiteId(siteId) {
  if (typeof siteId !== "string" || siteId.trim().length === 0 || siteId.trim() !== siteId) {
    throw new TypeError("비어 있지 않은 CCTV 지점 ID가 필요합니다.");
  }
}

function validateDirectionId(directionId) {
  if (typeof directionId !== "string" || directionId.trim().length === 0 || directionId.trim() !== directionId) {
    throw new TypeError("비어 있지 않은 CCTV 방향 ID가 필요합니다.");
  }
}

export function describeCctvFault(siteId, mode = CCTV_FAULT_MODES.NORMAL, directionId = null) {
  validateSiteId(siteId);
  if (directionId !== null) validateDirectionId(directionId);
  if (typeof mode !== "string" || !Object.hasOwn(DETAILS, mode)) {
    throw new TypeError("지원하지 않는 CCTV 장애 상태입니다.");
  }
  return Object.freeze({
    site_id: siteId, direction_id: directionId, mode, source_kind: "SIMULATION", is_mock: true, is_actual_failure: false,
    ...DETAILS[mode], analysis_status: "NOT_RUN", passability: null,
  });
}

/** 메모리 안에서만 유지하며 같은 지점 안에서도 각 방향의 장애를 독립적으로 적용한다. */
export function createCctvFaultSimulation() {
  const modes = new Map();
  function get(siteId, directionId) {
    validateSiteId(siteId);
    validateDirectionId(directionId);
    return describeCctvFault(siteId, modes.get(siteId)?.get(directionId) ?? CCTV_FAULT_MODES.NORMAL, directionId);
  }
  function set(siteId, directionId, mode) {
    validateSiteId(siteId);
    validateDirectionId(directionId);
    // 조회 기본값과 달리 모드 누락을 복구 요청으로 취급하지 않는다.
    if (mode === undefined) throw new TypeError("CCTV 장애 상태를 지정해야 합니다.");
    const status = describeCctvFault(siteId, mode, directionId);
    if (mode === CCTV_FAULT_MODES.NORMAL) {
      const directions = modes.get(siteId);
      directions?.delete(directionId);
      if (directions?.size === 0) modes.delete(siteId);
    } else {
      if (!modes.has(siteId)) modes.set(siteId, new Map());
      modes.get(siteId).set(directionId, mode);
    }
    return status;
  }
  return Object.freeze({
    get, set, clear(siteId, directionId) { return set(siteId, directionId, CCTV_FAULT_MODES.NORMAL); },
    // 정상 화면을 장애 목록으로 오해하지 않도록 현재 장애 화면만 반환한다.
    snapshot() { return Object.freeze([...modes].flatMap(([siteId, directions]) =>
      [...directions].map(([directionId, mode]) => describeCctvFault(siteId, mode, directionId)))); },
  });
}

/** 미리보기와 PNG 합성에 함께 쓰는 임의 이물질 무늬. 면적은 측정값이 아니다. */
export const LENS_OBSCURATION_REGIONS = Object.freeze([
  { x: 0.12, y: 0.22, rx: 0.27, ry: 0.39 },
  { x: 0.42, y: 0.31, rx: 0.31, ry: 0.39 },
  { x: 0.80, y: 0.18, rx: 0.32, ry: 0.34 },
  { x: 0.24, y: 0.70, rx: 0.36, ry: 0.43 },
  { x: 0.63, y: 0.72, rx: 0.37, ry: 0.43 },
  { x: 0.95, y: 0.67, rx: 0.26, ry: 0.43 },
].map((region) => Object.freeze(region)));
export const LENS_OBSCURATION_OPAQUE_RADIUS = 0.7;
export const LENS_OBSCURATION_EFFECT_REVISION = "synthetic-lens-obscuration-v1";

/** 같은 불투명 중심을 RGB에서는 이물질, VISIBLE_ONLY 마스크에서는 비도로 0으로 합성한다. */
export function drawLensObscuration(context, width, height, { mask = false } = {}) {
  if (typeof mask !== "boolean") throw new TypeError("마스크 합성 여부는 boolean이어야 합니다.");
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new TypeError("이물질 효과를 그릴 양의 캔버스 크기가 필요합니다.");
  }
  const methods = mask ? ["getImageData", "putImageData"]
    : ["save", "restore", "setTransform", "translate", "scale", "createRadialGradient", "beginPath", "arc", "fill"];
  if (!context || methods.some((name) => typeof context[name] !== "function")) {
    throw new TypeError("이물질 효과를 그릴 Canvas 2D 문맥이 필요합니다.");
  }
  if (mask) {
    // Canvas path의 antialias 회색은 이진 마스크 계약을 깨므로 픽셀 중심으로 직접 가린다.
    const image = context.getImageData(0, 0, width, height);
    if (image?.data?.length !== width * height * 4) throw new TypeError("도로면 마스크의 RGBA 크기가 맞지 않습니다.");
    for (const region of LENS_OBSCURATION_REGIONS) {
      const x = region.x * width, y = region.y * height;
      const rx = region.rx * width * LENS_OBSCURATION_OPAQUE_RADIUS;
      const ry = region.ry * height * LENS_OBSCURATION_OPAQUE_RADIUS;
      const left = Math.max(0, Math.floor(x - rx)), right = Math.min(width - 1, Math.ceil(x + rx));
      const top = Math.max(0, Math.floor(y - ry)), bottom = Math.min(height - 1, Math.ceil(y + ry));
      for (let row = top; row <= bottom; row++) {
        for (let column = left; column <= right; column++) {
          if (((column + 0.5 - x) / rx) ** 2 + ((row + 0.5 - y) / ry) ** 2 > 1) continue;
          const offset = (row * width + column) * 4;
          image.data[offset] = image.data[offset + 1] = image.data[offset + 2] = 0;
          image.data[offset + 3] = 255;
        }
      }
    }
    context.putImageData(image, 0, 0);
    return;
  }
  context.save();
  try {
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.globalCompositeOperation = "source-over";
    context.globalAlpha = 1;
    for (const region of LENS_OBSCURATION_REGIONS) {
      context.save();
      try {
        context.translate(region.x * width, region.y * height);
        context.scale(region.rx * width, region.ry * height);
        const gradient = context.createRadialGradient(0, 0, 0, 0, 0, 1);
        gradient.addColorStop(0, "rgba(47, 36, 23, 1)");
        gradient.addColorStop(LENS_OBSCURATION_OPAQUE_RADIUS, "rgba(66, 49, 29, 1)");
        gradient.addColorStop(1, "rgba(80, 61, 37, 0)");
        context.fillStyle = gradient;
        context.beginPath();
        context.arc(0, 0, 1, 0, Math.PI * 2);
        context.fill();
      } finally { context.restore(); }
    }
  } finally { context.restore(); }
}
