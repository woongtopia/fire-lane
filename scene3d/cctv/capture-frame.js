/* 가상 CCTV의 분석 입력용 PNG. DOM·편집 보조물·실측으로 오해할 표시는 넣지 않는다. */
export const CCTV_FRAME_SIZE = Object.freeze({ width: 1920, height: 1080 });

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

/**
 * 같은 장면·촬영 시점을 별도 비부착 캔버스에 즉시 그린다. 원래 renderer의 target,
 * viewport/scissor, clear 설정, DPR, DOM canvas 크기는 읽기만 하고 바꾸지 않는다.
 * 일반 render target은 Three r186에서 톤 매핑을 생략하므로 기본 framebuffer를 쓴다.
 * visibility와 WebGL 자원은 PNG의 비동기 인코딩을 기다리기 전에 복원·정리한다.
 */
export async function captureCctvFrame({ THREE, renderer, scene, camera, hiddenObjects = [] }) {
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
  try {
    const context = output.getContext("2d");
    if (!context) throw new Error("CCTV PNG를 만들 캔버스를 준비하지 못했습니다.");
    const hidden = new Map();
    for (const object of hiddenObjects) if (object) hidden.set(object, object.visible);
    scene.traverse((object) => {
      if (object.userData?.excludeFromCctvCapture === true) hidden.set(object, object.visible);
    });
    let captureRenderer = null;
    try {
      const attributes = renderer.getContextAttributes();
      captureRenderer = new THREE.WebGLRenderer({
        canvas: document.createElement("canvas"), antialias: attributes.antialias,
        alpha: false, preserveDrawingBuffer: true,
        logarithmicDepthBuffer: renderer.capabilities.logarithmicDepthBuffer,
      });
      captureRenderer.setPixelRatio(1);
      captureRenderer.setSize(width, height, false);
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
    } finally {
      for (const [object, visible] of hidden) object.visible = visible;
      // 자신의 컨텍스트만 종료한다. 공유 scene의 geometry/material/texture는 정리하지 않는다.
      if (captureRenderer) {
        try { captureRenderer.dispose(); }
        finally {
          try { captureRenderer.forceContextLoss(); }
          finally { captureRenderer.domElement.width = captureRenderer.domElement.height = 0; }
        }
      }
    }
    const blob = await new Promise((resolve, reject) => {
      output.toBlob((result) => result ? resolve(result)
        : reject(new Error("CCTV PNG 인코딩에 실패했습니다.")), "image/png");
    });
    return { blob, width, height };
  } finally {
    output.width = output.height = 0;
  }
}
