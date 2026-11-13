/* 가상 CCTV PNG. DOM·편집 보조물은 제외하고 명시한 날씨·장애 효과를 영상에 합성한다. */
import { CCTV_FAULT_MODES, describeCctvFault, drawLensObscuration } from "./fault-simulation.js";
import { describeWeather, drawWeatherPrecipitation } from "../weather/weather.js";

export const CCTV_FRAME_SIZE = Object.freeze({ width: 1920, height: 1080 });
export const ROAD_MASK_CONTRACT = Object.freeze({
  encoding: "PNG_UINT8", label_space: "firelane.visible-road.binary.v2",
  labels: Object.freeze({ nonroad: 0, road: 255 }), visibility: "VISIBLE_ONLY",
  includes: Object.freeze(["ROAD_MARKINGS", "ROAD_SHADOWS"]),
  excludes: Object.freeze(["SIDEWALKS", "VEHICLES", "OBSTACLES", "BUILDINGS", "OCCLUDED_ROAD"]),
  model_mapping: Object.freeze({ dataset: "Cityscapes", road_train_id: 0, sidewalk_train_id: 1, sidewalk_included: false }),
});
const ROAD_ROLES = new Set(["gis_min_width_band", "gis_road_marking", "gis_road_edge_marking"]);

function cleanupCapture(actions, primaryError, label) {
  const failures = [];
  for (const action of actions) {
    try { action(); } catch (error) { failures.push(error); }
  }
  if (failures.length) {
    const cause = primaryError ?? failures[0];
    throw new AggregateError([...(primaryError ? [primaryError] : []), ...failures],
      `${cause.message} · ${label} 자원 정리에도 실패했습니다.`, { cause });
  }
}

/** Binary transport and single-channel storage both use black (0) / white (255). */
function renderVisibleRoadMask(THREE, renderer, scene, camera, context) {
  const { width, height } = CCTV_FRAME_SIZE;
  const originals = new Map(), hidden = new Map(), materials = new Map();
  const originalScene = { background: scene.background, fog: scene.fog, overrideMaterial: scene.overrideMaterial };
  let target, primaryError = null;
  try {
    const labelMaterial = (original, road) => {
      // Share the small number of rendering variants, rather than allocate a material per GIS building.
      const key = JSON.stringify([road, original.side, original.visible, original.polygonOffset,
        original.polygonOffsetFactor, original.polygonOffsetUnits, original.clipIntersection,
        original.clippingPlanes?.map((plane) => [plane.normal.x, plane.normal.y, plane.normal.z, plane.constant])]);
      if (!materials.has(key)) {
        materials.set(key, new THREE.MeshBasicMaterial({
          color: road ? 0xffffff : 0x000000, side: original.side, visible: original.visible,
          polygonOffset: original.polygonOffset, polygonOffsetFactor: original.polygonOffsetFactor,
          polygonOffsetUnits: original.polygonOffsetUnits, clippingPlanes: original.clippingPlanes,
          clipIntersection: original.clipIntersection,
          depthWrite: true, depthTest: true, transparent: false, opacity: 1,
          toneMapped: false, fog: false, dithering: false, blending: THREE.NoBlending,
        }));
      }
      return materials.get(key);
    };
    scene.traverse((object) => {
      if (object.userData?.weatherSurface === true
          || ["gis_presentation_ground", "trial_ground_display", "gis_junction_display_only", "gis_road_manhole"].includes(object.userData?.role)) {
        // The neutral background plane is not surveyed ground. Black clear already represents it;
        // adding depth writes to its huge triangles can hide distant roads through depth precision.
        // Snow/water are appearance overlays: underlying road labels and physical occluders remain.
        // Flush manhole details are road appearance; preserve the original pavement and occlusion labels.
        // A display-only junction has no measured width and supplies neither labels nor occlusion.
        // Rendering it black would still write depth over confirmed road pixels.
        hidden.set(object, object.visible);
        object.visible = false;
      } else if (object.isMesh && object.material) {
        originals.set(object, object.material);
        const road = ROAD_ROLES.has(object.userData?.role);
        object.material = Array.isArray(object.material)
          ? object.material.map((material) => labelMaterial(material, road)) : labelMaterial(object.material, road);
      } else if (object.isLine || object.isPoints || object.isSprite) {
        // Survey/editor guides are not physical surfaces and must not punch holes in a road mask.
        hidden.set(object, object.visible);
        object.visible = false;
      }
    });
    scene.background = null;
    scene.fog = null;
    scene.overrideMaterial = null;
    target = new THREE.WebGLRenderTarget(width, height, {
      samples: 0, depthBuffer: true, stencilBuffer: false,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    });
    target.texture.colorSpace = THREE.NoColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.shadowMap.enabled = false;
    renderer.setRenderTarget(target);
    renderer.setClearColor(0x000000, 1);
    renderer.render(scene, camera);
    const gl = renderer.getContext();
    if (gl.isContextLost()) throw new Error("도로면 마스크 촬영 중 3D 그래픽 연결이 끊겼습니다.");
    const pixels = new Uint8Array(width * height * 4);
    renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
    if (gl.getError() !== gl.NO_ERROR) throw new Error("도로면 마스크의 픽셀을 읽지 못했습니다.");
    for (let offset = 0; offset < pixels.length; offset += 4) {
      const value = pixels[offset];
      if ((value !== 0 && value !== 255) || pixels[offset + 1] !== value
          || pixels[offset + 2] !== value || pixels[offset + 3] !== 255) {
        throw new Error("도로면 마스크에 이진 정답 이외의 색이 있어 저장하지 않았습니다.");
      }
    }
    const image = context.createImageData(width, height);
    image.data.set(flipRgbaRows(pixels, width, height));
    context.putImageData(image, 0, 0);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    for (const [object, material] of originals) object.material = material;
    for (const [object, visible] of hidden) object.visible = visible;
    Object.assign(scene, originalScene);
    cleanupCapture([() => renderer.setRenderTarget(null), () => target?.dispose(),
      ...[...materials.values()].map((material) => () => material.dispose())], primaryError, "도로면 마스크");
  }
}

/** WebGL readPixels의 아래→위 행을 PNG/ImageData의 위→아래 행으로 옮긴다. */
export function flipRgbaRows(pixels, width, height) {
  if (!(pixels instanceof Uint8Array) || !Number.isInteger(width) || width <= 0
      || !Number.isInteger(height) || height <= 0 || pixels.length !== width * height * 4) {
    throw new TypeError("CCTV 픽셀 크기와 RGBA 버퍼가 맞지 않습니다.");
  }
  const flipped = new Uint8ClampedArray(pixels.length), stride = width * 4;
  for (let row = 0; row < height; row++) {
    flipped.set(pixels.subarray(row * stride, (row + 1) * stride), (height - 1 - row) * stride);
  }
  return flipped;
}

function disposeFrameRenderer(owner, primaryError = null) {
  const renderer = owner.renderer;
  owner.renderer = null;
  owner.source = null;
  if (!renderer) return;
  // 공유 scene의 geometry/material/texture는 정리하지 않는다.
  cleanupCapture([() => renderer.dispose(), () => renderer.forceContextLoss(),
    () => { renderer.domElement.width = renderer.domElement.height = 0; }], primaryError, "CCTV 촬영");
}

/** 자동 촬영 한 회차만 소유하는 독립 renderer. PNG와 출력 캔버스는 사진마다 분리한다. */
export function createCctvFrameSession() {
  const owner = { renderer: null, source: null };
  let disposed = false;
  return {
    async capture(options) {
      if (disposed) throw new Error("종료된 CCTV 촬영 자원은 다시 사용할 수 없습니다.");
      try {
        if (owner.source && owner.source !== options.renderer) throw new Error("한 촬영 회차에서 원본 3D 화면을 바꿀 수 없습니다.");
        return await captureFrame(options, owner, true);
      } catch (error) {
        disposeFrameRenderer(owner, error);
        throw error;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      disposeFrameRenderer(owner);
    },
  };
}

export function captureCctvFrame({ captureSession = null, ...options }) {
  return captureSession ? captureSession.capture(options) : captureFrame(options, { renderer: null, source: null }, false);
}

/**
 * 같은 장면·촬영 시점을 별도 비부착 캔버스에 즉시 그린다. 원래 renderer의 target,
 * viewport/scissor, clear 설정, DPR, DOM canvas 크기는 읽기만 하고 바꾸지 않는다.
 * 일반 render target은 Three r186에서 톤 매핑을 생략하므로 기본 framebuffer를 쓴다.
 * visibility는 PNG 인코딩 전에 복원한다. 단발 촬영은 GPU도 즉시 정리하고 회차 촬영만 재사용한다.
 */
async function captureFrame({ THREE, renderer, scene, camera, hiddenObjects = [], includeRoadMask = false,
  faultSimulation = null, weather = null }, owner, reuseRenderer) {
  const fault = faultSimulation === null ? null
    : describeCctvFault(faultSimulation.site_id, faultSimulation.mode, faultSimulation.direction_id);
  const faultMode = fault?.mode ?? CCTV_FAULT_MODES.NORMAL;
  if (faultMode === CCTV_FAULT_MODES.CAMERA_OFFLINE) {
    const error = new Error(fault.reason);
    error.code = "SIMULATED_CAMERA_OFFLINE";
    throw error;
  }
  const weatherState = weather === null ? null : describeWeather(weather);
  const { width, height } = CCTV_FRAME_SIZE;
  if (!camera?.isPerspectiveCamera || !Number.isFinite(camera.aspect)
      || Math.abs(camera.aspect - width / height) > 1e-9) {
    throw new Error("1920×1080 촬영에는 16:9 CCTV 시점이 필요합니다.");
  }
  if (renderer.getContext().isContextLost()) throw new Error("3D 그래픽 연결이 끊겨 촬영할 수 없습니다.");
  const document = renderer.domElement.ownerDocument;
  const output = document.createElement("canvas");
  output.width = width;
  output.height = height;
  let maskOutput = null;
  try {
    const context = output.getContext("2d");
    if (!context) throw new Error("CCTV PNG를 만들 캔버스를 준비하지 못했습니다.");
    let maskContext = null;
    if (includeRoadMask) {
      maskOutput = document.createElement("canvas");
      maskOutput.width = width;
      maskOutput.height = height;
      maskContext = maskOutput.getContext("2d");
      if (!maskContext) throw new Error("도로면 마스크 PNG를 만들 캔버스를 준비하지 못했습니다.");
    }
    const hidden = new Map();
    for (const object of hiddenObjects) if (object) hidden.set(object, object.visible);
    scene.traverse((object) => {
      if (object.userData?.excludeFromCctvCapture === true) hidden.set(object, object.visible);
    });
    let captureRenderer = null, primaryError = null;
    try {
      captureRenderer = owner.renderer;
      if (!captureRenderer) {
        const attributes = renderer.getContextAttributes();
        captureRenderer = owner.renderer = new THREE.WebGLRenderer({
          canvas: document.createElement("canvas"), antialias: attributes.antialias,
          alpha: false, preserveDrawingBuffer: true,
          logarithmicDepthBuffer: renderer.capabilities.logarithmicDepthBuffer,
        });
        owner.source = renderer;
        captureRenderer.setPixelRatio(1);
        captureRenderer.setSize(width, height, false);
      }
      if (captureRenderer.getContext().isContextLost()) throw new Error("CCTV 촬영 중 3D 그래픽 연결이 끊겼습니다.");
      captureRenderer.setRenderTarget(null);
      captureRenderer.outputColorSpace = renderer.outputColorSpace;
      captureRenderer.toneMapping = renderer.toneMapping;
      captureRenderer.toneMappingExposure = renderer.toneMappingExposure;
      captureRenderer.localClippingEnabled = renderer.localClippingEnabled;
      captureRenderer.clippingPlanes = renderer.clippingPlanes.slice();
      captureRenderer.sortObjects = renderer.sortObjects;
      captureRenderer.shadowMap.enabled = renderer.shadowMap.enabled;
      captureRenderer.shadowMap.type = renderer.shadowMap.type;
      captureRenderer.setClearColor(renderer.getClearColor(new THREE.Color()), renderer.getClearAlpha());
      const snapshotCamera = camera.clone();
      snapshotCamera.updateMatrixWorld(true);
      for (const object of hidden.keys()) object.visible = false;
      captureRenderer.render(scene, snapshotCamera);
      const gl = captureRenderer.getContext();
      if (gl.isContextLost()) throw new Error("CCTV 촬영 중 3D 그래픽 연결이 끊겼습니다.");
      const pixels = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      if (gl.getError() !== gl.NO_ERROR) throw new Error("CCTV 화면의 픽셀을 읽지 못했습니다.");
      const image = context.createImageData(width, height);
      image.data.set(flipRgbaRows(pixels, width, height));
      context.putImageData(image, 0, 0);
      // No await between RGB and mask: same geometry, visibility, camera and placement instant.
      if (maskContext) renderVisibleRoadMask(THREE, captureRenderer, scene, snapshotCamera, maskContext);
      // Translucent precipitation attenuates RGB; the geometric road labels stay unchanged.
      if (weatherState) drawWeatherPrecipitation(context, width, height, weatherState);
      if (faultMode === CCTV_FAULT_MODES.LENS_OBSCURED) {
        drawLensObscuration(context, width, height);
        if (maskContext) drawLensObscuration(maskContext, width, height, { mask: true });
      }
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      for (const [object, visible] of hidden) object.visible = visible;
      if (!reuseRenderer) disposeFrameRenderer(owner, primaryError);
    }
    const encode = (canvas, label) => new Promise((resolve, reject) => {
      canvas.toBlob((result) => result ? resolve(result)
        : reject(new Error(`${label} PNG 인코딩에 실패했습니다.`)), "image/png");
    });
    const [blob, roadMaskBlob] = await Promise.all([
      encode(output, "CCTV"), maskOutput ? encode(maskOutput, "도로면 마스크") : undefined,
    ]);
    return { blob, width, height, ...(roadMaskBlob ? { roadMaskBlob } : {}) };
  } finally {
    output.width = output.height = 0;
    if (maskOutput) maskOutput.width = maskOutput.height = 0;
  }
}
