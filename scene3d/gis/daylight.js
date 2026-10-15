/* GIS 검토용 고정 낮 조명. 실제 날짜·태양 위치·현장 포장 재질을 뜻하지 않는다. */

function extentOf(bounds, maxHeight) {
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)
      || bounds[0] > bounds[2] || bounds[1] > bounds[3]
      || !Number.isFinite(maxHeight) || maxHeight < 0) {
    throw new Error("GIS 낮 조명에는 유효한 bounds와 0 이상 높이가 필요합니다.");
  }
  const width = bounds[2] - bounds[0], depth = bounds[3] - bounds[1];
  const span = Math.max(width, depth, maxHeight, 10);
  // 장면 중심을 향하는 기존 낮 조명 위치를 유지한다.
  const distance = Math.hypot(width, depth, maxHeight) + Math.max(20, maxHeight * 2) + 10;
  const groundSize = Math.max(1200, span * 6);
  const center = [bounds[0] + width / 2, maxHeight / 2, -(bounds[1] + depth / 2)];
  if (![width, depth, distance, groundSize, ...center].every(Number.isFinite)) {
    throw new Error("GIS 낮 조명 범위가 유한한 크기를 벗어났습니다.");
  }
  return { center, distance, groundSize };
}

/**
 * 기존 renderer·scene·sun에만 적용한다. 반환 cleanup은 여러 번 불러도 한 번 정리한다.
 * 그림자 표현은 비활성화하며 기존 shadow 객체·그림자맵은 변경하거나 소유하지 않는다.
 */
export function configureGisDaylight(THREE, { renderer, scene, sun, bounds, maxHeight = 0 }) {
  const extent = extentOf(bounds, maxHeight);
  const previous = {
    toneMapping: renderer.toneMapping, exposure: renderer.toneMappingExposure,
    shadowEnabled: renderer.shadowMap.enabled,
    background: scene.background,
    sunColor: sun.color.clone(), sunIntensity: sun.intensity,
    sunPosition: sun.position.clone(), sunTarget: sun.target,
    sunCastShadow: sun.castShadow,
  };
  const hemispheres = [];
  scene.traverse((object) => {
    if (object.isHemisphereLight) hemispheres.push({ object, color: object.color.clone(),
      groundColor: object.groundColor.clone(), intensity: object.intensity });
  });
  const resources = new Set();
  const own = (resource) => { resources.add(resource); return resource; };
  let group = null, active = true;

  function cleanup() {
    if (!active) return;
    active = false;
    const errors = [];
    const attempt = (action) => { try { action(); } catch (error) { errors.push(error); } };
    attempt(() => { if (group) scene.remove(group); });
    attempt(() => {
      renderer.toneMapping = previous.toneMapping;
      renderer.toneMappingExposure = previous.exposure;
      renderer.shadowMap.enabled = previous.shadowEnabled;
      scene.background = previous.background;
    });
    attempt(() => {
      sun.color.copy(previous.sunColor);
      sun.intensity = previous.sunIntensity;
      sun.position.copy(previous.sunPosition);
      sun.target = previous.sunTarget;
      sun.castShadow = previous.sunCastShadow;
    });
    for (const saved of hemispheres) attempt(() => {
      saved.object.color.copy(saved.color);
      saved.object.groundColor.copy(saved.groundColor);
      saved.object.intensity = saved.intensity;
    });
    for (const resource of resources) attempt(() => resource.dispose());
    resources.clear();
    attempt(() => group?.clear());
    if (errors.length) throw new AggregateError(errors, "GIS 낮 조명 자원 정리에 실패했습니다.");
  }

  try {
    group = new THREE.Group();
    group.name = "GIS 시각화용 낮 조명과 바닥";
    group.userData = { role: "gis_presentation_environment", illustrative: true };
    const target = new THREE.Object3D();
    target.position.set(...extent.center);
    group.add(target);

    const size = 64, pixels = new Uint8Array(size * size * 4);
    for (let index = 0; index < size * size; index++) {
      // 재실행해도 같은 미세 입자다. 외부 사진·비동기 다운로드는 사용하지 않는다.
      const shade = 246 + ((Math.imul(index + 1, 1664525) ^ Math.imul(index + 7, 1013904223)) >>> 0) % 10;
      pixels.set([shade, shade, shade, 255], index * 4);
    }
    const texture = own(new THREE.DataTexture(pixels, size, size, THREE.RGBAFormat));
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(extent.groundSize / 4, extent.groundSize / 4);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.magFilter = THREE.LinearFilter;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.generateMipmaps = true;
    texture.anisotropy = Math.min(4, renderer.capabilities?.getMaxAnisotropy?.() ?? 1);
    texture.needsUpdate = true;
    const geometry = own(new THREE.PlaneGeometry(extent.groundSize, extent.groundSize));
    geometry.rotateX(-Math.PI / 2);
    const material = own(new THREE.MeshStandardMaterial({
      color: 0xd6d0c3, map: texture, roughness: 1, metalness: 0, depthWrite: false,
    }));
    const ground = new THREE.Mesh(geometry, material);
    ground.name = "시각화용 중립 바닥 · 실제 보도 경계 아님";
    ground.userData = { role: "gis_presentation_ground", illustrative: true, editable: false, fixed: true };
    ground.position.set(extent.center[0], -0.06, extent.center[2]);
    // 큰 표현용 평면의 깊이 오차가 작은 CCTV viewport에서 도로를 가리지 않게 배경부터 그린다.
    ground.renderOrder = -1;
    group.add(ground);

    if (!hemispheres.length) group.add(new THREE.HemisphereLight(0xe9f1ff, 0xb5a994, 1.25));
    for (const { object } of hemispheres) {
      object.color.set(0xe9f1ff);
      object.groundColor.set(0xb5a994);
      object.intensity = 1.25;
    }
    sun.target = target;
    sun.position.set(...extent.center).addScaledVector(new THREE.Vector3(-0.55, 1, 0.4).normalize(), extent.distance);
    sun.color.set(0xfff1df);
    sun.intensity = 3.15;
    sun.castShadow = false;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1;
    renderer.shadowMap.enabled = false;
    scene.background = new THREE.Color(0xe6edf1);
    scene.add(group);
  } catch (error) {
    try { cleanup(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "GIS 낮 조명 구성과 정리에 실패했습니다.");
    }
    throw error;
  }
  return cleanup;
}
