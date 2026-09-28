/* 차량 모델 단독 미리보기. 모델과 공통 편집 상태는 바꾸지 않고 관찰 카메라만 움직인다. */
const stage = document.querySelector("#stage");
const status = document.querySelector("#status");
const loading = document.querySelector("#loading");
const labelLayer = document.querySelector("#labels");
const dimensionToggle = document.querySelector("#show-dimensions");
const viewButtons = [...document.querySelectorAll("[data-view]")];
const viewLabel = document.querySelector("#view-label");
const viewNames = { perspective: "입체 보기", front: "정면 보기 · 앞 방향 +X", side: "측면 보기", top: "위에서 보기" };
let disposePreview = () => {};
let terminated = false;

function withDeadline(promise, message, disposeLate = () => {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error(message));
    }, 25000);
    promise.then((value) => {
      if (settled) { disposeLate(value); return; }
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }, (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

function showFailure(error) {
  disposePreview();
  status.dataset.state = "error";
  status.textContent = "차량 모델을 표시하지 못했습니다.";
  loading.hidden = false;
  loading.classList.add("failed");
  loading.querySelector("p").textContent = `차량 미리보기를 열 수 없습니다. ${error.message || "브라우저의 WebGL 지원과 인터넷 연결을 확인한 뒤 다시 열어 주세요."}`;
  dimensionToggle.disabled = true;
  viewButtons.forEach((button) => { button.disabled = true; });
}

function inspectInfo(info) {
  const d = info?.dimensions_m;
  if (!d || ![d.length, d.body_width, d.height, d.mirror_width].every((n) => Number.isFinite(n) && n > 0)
      || d.mirror_width < d.body_width || info.asset !== "sportage-2020.glb"
      || info.frame?.units !== "m" || info.frame?.forward !== "+X"
      || info.frame?.up !== "+Y" || info.frame?.anchor !== "bottom_center") {
    throw new Error("모델 정보의 치수·방향·기준점이 이 미리보기와 맞지 않습니다.");
  }
  return d;
}

function disposeObjects(root) {
  const geometries = new Set(), materials = new Set(), textures = new Set();
  root?.traverse((object) => {
    object.shadow?.dispose();
    if (object.geometry) geometries.add(object.geometry);
    for (const material of [].concat(object.material ?? [])) {
      materials.add(material);
      Object.values(material).forEach((value) => { if (value?.isTexture) textures.add(value); });
    }
  });
  textures.forEach((texture) => texture.dispose());
  geometries.forEach((geometry) => geometry.dispose());
  materials.forEach((material) => material.dispose());
  root?.clear();
}

async function initialize() {
  status.textContent = "3D 모듈과 모델 정보를 불러오는 중";
  let THREE, OrbitControls, GLTFLoader, info;
  try {
    [THREE, { OrbitControls }, { GLTFLoader }, info] = await withDeadline(Promise.all([
      import("three"), import("three/addons/controls/OrbitControls.js"), import("three/addons/loaders/GLTFLoader.js"),
      fetch("./generated/model-info.json", { cache: "no-store" }).then(async (response) => {
        if (!response.ok) throw new Error(`모델 정보를 읽지 못했습니다 (HTTP ${response.status}). 모델 생성 결과를 확인해 주세요.`);
        return response.json();
      }),
    ]), "3D 모듈이나 모델 정보에 25초 동안 응답이 없습니다. 인터넷 연결과 로컬 서버를 확인한 뒤 새로고침해 주세요.");
  } catch (error) {
    throw new Error(`인터넷의 Three.js 모듈 또는 로컬 모델 정보를 읽지 못했습니다. ${error.message}`);
  }
  if (terminated) return;
  const dims = inspectInfo(info);
  document.querySelector("#length-value").textContent = dims.length.toFixed(3);
  document.querySelector("#width-value").textContent = dims.body_width.toFixed(3);
  document.querySelector("#height-value").textContent = dims.height.toFixed(3);
  document.querySelector("#mirror-value").textContent = `${dims.mirror_width.toFixed(3)}m`;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xeceee8);
  let renderer, controls, resizeObserver, model;
  let disposed = false;
  const cleanups = [];
  disposePreview = () => {
    if (disposed) return;
    disposed = true;
    resizeObserver?.disconnect();
    cleanups.forEach((cleanup) => cleanup());
    controls?.dispose();
    disposeObjects(scene);
    renderer?.dispose();
    renderer?.domElement.remove();
    labelLayer.replaceChildren();
  };

  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.domElement.setAttribute("aria-hidden", "true");
    stage.prepend(renderer.domElement);
    const camera = new THREE.PerspectiveCamera(33, 1, 0.05, 100);
    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = false;
    controls.enablePan = false;
    controls.minDistance = 3;
    controls.maxDistance = 22;
    controls.maxPolarAngle = Math.PI / 2 - 0.015;
    controls.target.set(0, dims.height * 0.43, 0);

    scene.add(new THREE.HemisphereLight(0xffffff, 0x657062, 2.7));
    const sun = new THREE.DirectionalLight(0xfff9e8, 3.8);
    sun.position.set(4, 7, 5);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, { left: -5, right: 5, top: 5, bottom: -5, near: 0.5, far: 20 });
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.025;
    scene.add(sun);
    const fill = new THREE.DirectionalLight(0xd5e5ef, 1.5);
    fill.position.set(-4, 3, -5);
    scene.add(fill);

    const floor = new THREE.Mesh(new THREE.PlaneGeometry(80, 80), new THREE.MeshStandardMaterial({ color: 0xeceee8, roughness: 1 }));
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.016;
    floor.receiveShadow = true;
    scene.add(floor);
    const grid = new THREE.GridHelper(12, 12, 0xcbd3c6, 0xd8ded2);
    grid.position.y = -0.012;
    grid.material.transparent = true;
    grid.material.opacity = 0.52;
    scene.add(grid);

    status.textContent = "차량 모델을 불러오는 중";
    let gltf;
    try {
      gltf = await withDeadline(new GLTFLoader().loadAsync("./generated/sportage-2020.glb"),
        "차량 파일을 불러오는 데 25초 이상 걸렸습니다. 로컬 서버를 확인한 뒤 새로고침해 주세요.",
        (lateGltf) => disposeObjects(lateGltf.scene));
    } catch (error) {
      throw new Error(`차량 GLB 파일을 읽지 못했습니다. 모델 생성 결과와 로컬 서버를 확인해 주세요. ${error.message}`);
    }
    if (disposed || terminated) { disposeObjects(gltf.scene); return; }
    model = gltf.scene;
    model.name = info.model_id;
    model.traverse((object) => {
      if (object.isMesh) { object.castShadow = true; object.receiveShadow = true; }
    });
    scene.add(model);
    const bounds = new THREE.Box3().setFromObject(model);
    const size = bounds.getSize(new THREE.Vector3());
    const close = (a, b) => Math.abs(a - b) < 0.002;
    if (!close(size.x, dims.length) || !close(size.y, dims.height) || !close(size.z, dims.mirror_width)
        || !close(bounds.min.y, 0) || !close(bounds.min.x + bounds.max.x, 0)
        || !close(bounds.min.z + bounds.max.z, 0)) {
      throw new Error("차량 모델의 실제 외곽이 치수 정보 또는 바닥 기준점과 맞지 않습니다.");
    }

    const measurements = new THREE.Group();
    scene.add(measurements);
    const projectedLabels = [];
    const makeLabel = (text, point, className = "dimension-label", dimension = true) => {
      const element = document.createElement("span");
      element.className = className;
      element.textContent = text;
      labelLayer.append(element);
      projectedLabels.push({ element, point: new THREE.Vector3(...point), dimension });
    };
    const lineMaterial = new THREE.LineBasicMaterial({ color: 0x678b76, transparent: true, opacity: 0.7 });
    const trialMaterial = new THREE.LineBasicMaterial({ color: 0xae9165, transparent: true, opacity: 0.85 });
    const makeDimension = (a, b, tick, material = lineMaterial) => {
      const points = [a, b];
      for (const point of [a, b]) {
        points.push(point.map((n, axis) => n - tick[axis]), point.map((n, axis) => n + tick[axis]));
      }
      const geometry = new THREE.BufferGeometry().setFromPoints(points.map((p) => new THREE.Vector3(...p)));
      measurements.add(new THREE.LineSegments(geometry, material));
    };
    const halfL = dims.length / 2, halfW = dims.mirror_width / 2;
    makeDimension([-halfL, 0.018, halfW + 0.60], [halfL, 0.018, halfW + 0.60], [0, 0, 0.11]);
    makeLabel(`${dims.length.toFixed(3)}m · 길이`, [0, 0.03, halfW + 0.77]);
    makeDimension([-halfL - 0.55, 0.018, -halfW], [-halfL - 0.55, 0.018, halfW], [0.11, 0, 0], trialMaterial);
    makeLabel(`${dims.mirror_width.toFixed(3)}m · 미러 포함(임시)`, [-halfL - 0.76, 0.1, 0], "dimension-label provisional");
    makeDimension([halfL + 0.52, 0, -halfW - 0.2], [halfL + 0.52, dims.height, -halfW - 0.2], [0.11, 0, 0]);
    makeLabel(`${dims.height.toFixed(3)}m · 높이`, [halfL + 0.58, dims.height * 0.5, -halfW - 0.28]);

    const frontArrow = new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0), new THREE.Vector3(halfL + 0.3, 0.025, 0), 0.75, 0x6b8b72, 0.2, 0.17);
    scene.add(frontArrow);
    makeLabel("앞 방향 +X", [halfL + 0.8, 0.06, 0.25], "front-label", false);
    const projected = new THREE.Vector3();
    const render = () => {
      if (disposed) return;
      renderer.render(scene, camera);
      const { width, height } = stage.getBoundingClientRect();
      for (const label of projectedLabels) {
        projected.copy(label.point).project(camera);
        const visible = (!label.dimension || measurements.visible) && projected.z > -1 && projected.z < 1;
        label.element.hidden = !visible;
        label.element.style.left = `${(projected.x * 0.5 + 0.5) * width}px`;
        label.element.style.top = `${(-projected.y * 0.5 + 0.5) * height}px`;
      }
    };
    const fitDirection = (direction) => {
      direction.normalize();
      const up = new THREE.Vector3(0, 1, 0);
      const right = new THREE.Vector3().crossVectors(up, direction).normalize();
      const vertical = new THREE.Vector3().crossVectors(direction, right).normalize();
      const tangent = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
      let distance = 0;
      for (const x of [-halfL - 1.15, halfL + 1.25]) {
        for (const y of [-0.18, dims.height + 0.3]) {
          for (const z of [-halfW - 0.65, halfW + 1.12]) {
            const offset = new THREE.Vector3(x, y, z).sub(controls.target);
            const depth = offset.dot(direction);
            distance = Math.max(distance, depth + Math.abs(offset.dot(right)) / (tangent * camera.aspect),
              depth + Math.abs(offset.dot(vertical)) / tangent);
          }
        }
      }
      camera.position.copy(controls.target).addScaledVector(direction, distance * 1.08);
      camera.lookAt(controls.target);
      controls.update();
    };
    const selectView = (name) => {
      const directions = {
        perspective: [1.15, 0.72, 1.3], front: [1, 0.11, 0], side: [0, 0.08, 1], top: [0, 1, 0.001],
      };
      fitDirection(new THREE.Vector3(...directions[name]));
      viewButtons.forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.view === name)));
      viewLabel.textContent = viewNames[name];
      render();
    };
    const change = () => render();
    controls.addEventListener("change", change);
    const start = () => {
      viewButtons.forEach((button) => button.setAttribute("aria-pressed", "false"));
      viewLabel.textContent = "자유 시점";
    };
    controls.addEventListener("start", start);
    cleanups.push(() => controls.removeEventListener("change", change), () => controls.removeEventListener("start", start));
    for (const button of viewButtons) {
      const click = () => selectView(button.dataset.view);
      button.addEventListener("click", click);
      button.disabled = false;
      cleanups.push(() => button.removeEventListener("click", click));
    }
    const changeDimensions = () => { measurements.visible = dimensionToggle.checked; render(); };
    dimensionToggle.addEventListener("change", changeDimensions);
    dimensionToggle.disabled = false;
    cleanups.push(() => dimensionToggle.removeEventListener("change", changeDimensions));
    const resize = () => {
      if (disposed) return;
      const width = Math.max(stage.clientWidth, 1), height = Math.max(stage.clientHeight, 1);
      const direction = camera.position.clone().sub(controls.target);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      if (direction.lengthSq()) fitDirection(direction);
      render();
    };
    resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(stage);
    const contextLost = (event) => { event.preventDefault(); showFailure(new Error("WebGL 연결이 끊어졌습니다. 페이지를 다시 열어 주세요.")); };
    renderer.domElement.addEventListener("webglcontextlost", contextLost);
    cleanups.push(() => renderer.domElement.removeEventListener("webglcontextlost", contextLost));
    renderer.setSize(Math.max(stage.clientWidth, 1), Math.max(stage.clientHeight, 1), false);
    camera.aspect = Math.max(stage.clientWidth, 1) / Math.max(stage.clientHeight, 1);
    camera.updateProjectionMatrix();
    selectView("perspective");
    loading.hidden = true;
    status.dataset.state = "ready";
    status.textContent = "모델 준비 완료 · 치수와 바닥 기준점 확인";
  } catch (error) {
    disposePreview();
    throw error;
  }
}

window.addEventListener("pagehide", (event) => {
  if (!event.persisted) { terminated = true; disposePreview(); }
});
initialize().catch(showFailure);
