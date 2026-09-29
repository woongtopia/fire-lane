/* 독립 시험 화면의 차량 렌더링. 원본 모델/시설과 공통 편집 계약은 변경하지 않는다. */
import { groundToWorldXYZ, yawForHeading } from "../../view/ground-frame.js";

function dimensions(profile) {
  const d = profile?.dimensions_m;
  const bodyOnly = profile?.size_basis === "BODY_ONLY";
  if (!d || ![d.length, d.body_width, d.height].every((v) => Number.isFinite(v) && v > 0)
      || (bodyOnly ? profile.mirror_width_status !== "NOT_MODELED"
        : !Number.isFinite(d.mirror_width) || d.mirror_width < d.body_width)
      || profile.frame?.units !== "m"
      || profile.frame?.forward !== "+X" || profile.frame?.up !== "+Y"
      || profile.frame?.anchor !== "bottom_center" || typeof profile.model_id !== "string" || !profile.model_id.trim()) {
    throw new Error("차량 모델의 치수·방향·바닥 기준점이 올바르지 않습니다.");
  }
  return d;
}

const modelWidth = (profile) => profile.dimensions_m[profile.size_basis === "BODY_ONLY" ? "body_width" : "mirror_width"];

/** 렌더링 치수 대조 오차는 2mm이며 충돌/통행 판정의 허용오차가 아니다. */
export function validateVehicleTemplate(THREE, template, profile) {
  const d = dimensions(profile);
  if (!template?.isObject3D) throw new Error("차량 GLB 장면이 없습니다.");
  template.updateWorldMatrix(true, true);
  let metadata = null, meshCount = 0, mirrorCount = 0;
  const body = new THREE.Box3();
  template.traverse((node) => {
    if (node.userData?.model_id === profile.model_id) metadata = node.userData;
    if (node.isSkinnedMesh || node.isInstancedMesh) throw new Error("이 시험 화면은 정적인 차량 메시만 지원합니다.");
    if (!node.isMesh) return;
    meshCount++;
    if (!node.geometry?.attributes?.position || !node.material) throw new Error("차량 메시의 정점 또는 재질이 없습니다.");
    let mirror = false;
    for (let p = node; p; p = p.parent) {
      if (p.userData?.category === "mirror") mirror = true;
      if (p === template) break;
    }
    if (mirror) mirrorCount++;
    else body.union(new THREE.Box3().setFromObject(node, true));
  });
  const bounds = new THREE.Box3().setFromObject(template, true);
  const size = bounds.getSize(new THREE.Vector3());
  const close = (a, b) => Number.isFinite(a) && Math.abs(a - b) < 0.002;
  if (!meshCount || (profile.size_basis === "BODY_ONLY" ? mirrorCount !== 0 : !mirrorCount) || body.isEmpty()
      || !close(size.x, d.length) || !close(size.y, d.height) || !close(size.z, modelWidth(profile))
      || !close(body.max.z - body.min.z, d.body_width)
      || !close(bounds.min.y, 0) || !close(bounds.min.x + bounds.max.x, 0)
      || !close(bounds.min.z + bounds.max.z, 0)) {
    throw new Error("차량 GLB의 실제 외곽·미러 제외 폭·바닥 중심이 모델 정보와 다릅니다.");
  }
  if (!metadata || ["length", "body_width", "height", "mirror_width"].some((key) => metadata.dimensions_m?.[key] !== d[key])
      || ["units", "forward", "up", "anchor", "status"].some((key) => metadata.frame?.[key] !== profile.frame?.[key])
      || metadata.geometry_status !== profile.geometry_status
      || metadata.size_basis !== profile.size_basis
      || metadata.mirror_width_status !== profile.mirror_width_status
      || ["kind", "sha256", "registered_sha256", "source_hash_reverified", "width_scope", "dimension_status", "external_catalog_verified"]
        .some((key) => metadata.source?.[key] !== profile.source?.[key])) {
    throw new Error("차량 GLB에 보관된 치수·출처 상태가 모델 정보와 다릅니다.");
  }
  return { bounds, bodyBounds: body, meshCount };
}

function pose(record) {
  if (!record || typeof record.id !== "string" || !record.id.trim()
      || !Array.isArray(record.center_m) || record.center_m.length !== 2
      || !Number.isFinite(record.center_m[0]) || !Number.isFinite(record.center_m[1])
      || !Number.isFinite(record.heading_deg)) {
    throw new Error("차량 ID·위치·방향을 확인해 주세요.");
  }
  return { position: groundToWorldXYZ(record.center_m, 0), yaw: yawForHeading(record.heading_deg) };
}

function applyPose(object, transform) {
  object.position.set(...transform.position);
  object.rotation.set(0, transform.yaw, 0);
  object.updateMatrixWorld(true);
}

/** geometry/texture는 template 소유. 각 복제의 material과 선택 표시만 이 레이어가 소유한다. */
export function createVehicleLayer({ THREE, scene, template, profile, models }) {
  const inputs = models === undefined ? [{ template, profile }] : models;
  if (!Array.isArray(inputs) || inputs.length === 0) throw new Error("차량 모델이 없습니다.");
  const catalog = new Map();
  inputs.forEach((input) => {
    dimensions(input?.profile);
    if (!input.template || typeof input.template.clone !== "function") throw new Error("차량 모델 장면이 없습니다.");
    const metadata = JSON.parse(JSON.stringify(input.profile));
    if (catalog.has(metadata.model_id)) throw new Error("차량 model_id가 중복되었습니다.");
    catalog.set(metadata.model_id, { template: input.template, metadata, dims: dimensions(metadata) });
  });
  const defaultModelId = (profile ?? inputs[0].profile)?.model_id;
  if (!catalog.has(defaultModelId)) throw new Error("기본 차량 모델이 등록되지 않았습니다.");
  const defaultModel = catalog.get(defaultModelId);
  const d = defaultModel.dims, width = modelWidth(defaultModel.metadata);
  const group = new THREE.Group();
  group.name = "vehicle-playground-owned-layer";
  group.userData = { purpose: "TEST_ONLY", editable_facilities: false };
  const entries = new Map();
  let disposed = false, selectedId = null, candidate = null;
  const selection = new THREE.Group();
  selection.name = "vehicle-selection-decoration";
  const outline = new THREE.Box3Helper(new THREE.Box3(
    new THREE.Vector3(-d.length / 2, 0, -width / 2),
    new THREE.Vector3(d.length / 2, d.height, width / 2),
  ), 0x155ee8);
  outline.material.depthTest = false;
  outline.material.transparent = true;
  outline.material.opacity = 0.9;
  outline.renderOrder = 5;
  // 선택 장식과 후보는 pick()의 대상 목록에 포함하지 않는다.
  outline.raycast = () => {};
  selection.add(outline);
  selection.visible = false;
  group.add(selection);
  scene.add(group);

  function assertActive() {
    if (disposed) throw new Error("차량 시험 레이어가 이미 종료되었습니다.");
  }

  function recordModel(record, candidateModel = false) {
    const id = record.model_id === undefined && models === undefined ? defaultModelId : record.model_id;
    const model = catalog.get(id);
    if (!model) throw new Error("등록된 차량 model_id가 필요합니다.");
    const actual = record.dimensions_m;
    if (!candidateModel && (models !== undefined || actual !== undefined)) {
      if (!actual || actual.length !== model.dims.length || actual.width !== modelWidth(model.metadata)
          || actual.height !== model.dims.height) throw new Error("배치 차량의 치수가 모델과 다릅니다.");
    }
    if (record.size_basis !== undefined && record.size_basis !== (model.metadata.size_basis === "BODY_ONLY" ? "BODY_ONLY" : "WITH_MIRRORS")) {
      throw new Error("배치 차량의 크기 기준이 모델과 다릅니다.");
    }
    return model;
  }

  function instantiate(record, vehicleModel, ghost = false) {
    const modelMetadata = vehicleModel.metadata;
    const ownedMaterials = new Set();
    try {
      const root = new THREE.Group();
      const model = vehicleModel.template.clone(true);
      root.name = ghost ? "vehicle-placement-candidate" : record.id;
      root.add(model);
      const shared = new Map();
      model.traverse((node) => {
        if (!node.isMesh) return;
        const cloneMaterial = (source) => {
          if (!shared.has(source)) {
            const material = source.clone();
            ownedMaterials.add(material);
            shared.set(source, material);
            if (ghost) {
              material.transparent = true;
              material.opacity = 0.38;
              material.depthWrite = false;
            }
          }
          return shared.get(source);
        };
        node.material = Array.isArray(node.material) ? node.material.map(cloneMaterial) : cloneMaterial(node.material);
        node.castShadow = !ghost;
        node.receiveShadow = !ghost;
        node.userData = { ...node.userData, id: ghost ? null : record.id, vehicle_id: ghost ? null : record.id,
          role: ghost ? "vehicle-candidate" : "vehicle", placement_status: "TEST_ONLY",
          model_id: modelMetadata.model_id, geometry_status: modelMetadata.geometry_status,
          mirror_width_status: modelMetadata.mirror_width_status,
          model_source: JSON.parse(JSON.stringify(modelMetadata.source)) };
      });
      root.userData = { id: ghost ? null : record.id, vehicle_id: ghost ? null : record.id,
        role: ghost ? "vehicle-candidate" : "vehicle", placement_status: "TEST_ONLY",
        model_id: modelMetadata.model_id, profile: JSON.parse(JSON.stringify(modelMetadata)) };
      return { root, ownedMaterials, model: vehicleModel };
    } catch (error) {
      ownedMaterials.forEach((material) => material.dispose());
      throw error;
    }
  }

  function release(entry) {
    group.remove(entry.root);
    entry.ownedMaterials.forEach((material) => material.dispose());
    entry.ownedMaterials.clear();
    entry.root.clear();
  }

  function selectionAt(entry) {
    const d = entry.model.dims, width = modelWidth(entry.model.metadata);
    outline.box.min.set(-d.length / 2, 0, -width / 2);
    outline.box.max.set(d.length / 2, d.height, width / 2);
    selection.position.copy(entry.root.position);
    selection.rotation.copy(entry.root.rotation);
    selection.visible = true;
    selection.updateMatrixWorld(true);
  }

  function insert(record, index) {
    assertActive();
    const transform = pose(record);
    const vehicleModel = recordModel(record);
    if (!Number.isInteger(index) || index < 0 || index > entries.size) {
      throw new Error("차량을 복원할 순서가 올바르지 않습니다.");
    }
    if (entries.has(record.id)) throw new Error("같은 ID의 차량이 이미 있습니다.");
    const ordered = [...entries];
    const nextRoot = ordered[index]?.[1].root;
    const childIndex = nextRoot ? group.children.indexOf(nextRoot) : group.children.length;
    if (childIndex < 0 || (nextRoot && nextRoot.parent !== group)) {
      throw new Error("차량의 실제 화면 순서가 기록과 다릅니다.");
    }
    const entry = instantiate(record, vehicleModel);
    try {
      applyPose(entry.root, transform);
      group.add(entry.root);
      if (entry.root.parent !== group || group.children.filter((node) => node === entry.root).length !== 1) {
        throw new Error("복원한 차량을 화면에 붙이지 못했습니다.");
      }
      // Three.js의 parent/added 이벤트는 add가 처리하고, 자체 자식 목록의 순서만 복원한다.
      group.children.splice(group.children.indexOf(entry.root), 1);
      group.children.splice(childIndex, 0, entry.root);
      ordered.splice(index, 0, [record.id, entry]);
      entries.clear();
      ordered.forEach(([id, value]) => entries.set(id, value));
    } catch (error) {
      release(entry);
      throw error;
    }
    return entry.root;
  }

  function sameVector(value, x, y, z) {
    return value?.x === x && value?.y === y && value?.z === z;
  }

  return {
    add(record) {
      return insert(record, entries.size);
    },
    restore(record, index) {
      return insert(record, index);
    },
    matches(records) {
      // 내부 Map만 맞아도 실제 장면에서 빠지거나 위치·크기가 바뀌었으면 되돌리기를 막는다.
      try {
        if (disposed || !Array.isArray(records) || records.length !== entries.size
            || group.parent !== scene || scene.children.filter((node) => node === group).length !== 1
            || !group.visible || !sameVector(group.position, 0, 0, 0)
            || !sameVector(group.rotation, 0, 0, 0) || !sameVector(group.scale, 1, 1, 1)) return false;
        const actual = group.children.filter((node) => node !== selection && node !== candidate?.root);
        const ordered = [...entries];
        if (actual.length !== records.length) return false;
        for (let index = 0; index < records.length; index++) {
          const record = records[index], transform = pose(record);
          const vehicleModel = recordModel(record);
          const [id, entry] = ordered[index];
          const node = entry.root;
          if (id !== record.id || actual[index] !== node || node.parent !== group || !node.visible
              || node.userData?.id !== id || node.userData?.vehicle_id !== id || node.userData?.role !== "vehicle"
              || entry.model !== vehicleModel || node.userData.model_id !== vehicleModel.metadata.model_id
              || !sameVector(node.position, ...transform.position)
              || !sameVector(node.rotation, 0, transform.yaw, 0) || !sameVector(node.scale, 1, 1, 1)) return false;
        }
        return true;
      } catch {
        return false;
      }
    },
    move(record) {
      assertActive();
      const transform = pose(record);
      const vehicleModel = recordModel(record);
      const entry = entries.get(record.id);
      if (!entry) throw new Error("이동할 차량이 없습니다.");
      if (entry.model !== vehicleModel) throw new Error("이동 중에는 차량 모델을 변경할 수 없습니다.");
      applyPose(entry.root, transform);
      if (selectedId === record.id) selectionAt(entry);
      return entry.root;
    },
    remove(id) {
      assertActive();
      const entry = entries.get(id);
      if (!entry) return false;
      release(entry);
      entries.delete(id);
      if (selectedId === id) { selectedId = null; selection.visible = false; }
      return true;
    },
    select(id) {
      assertActive();
      if (id !== null && !entries.has(id)) throw new Error("선택할 차량이 없습니다.");
      selectedId = id;
      if (id === null) selection.visible = false;
      else selectionAt(entries.get(id));
    },
    setCandidate(center_m, heading_deg, valid, modelId = defaultModelId) {
      assertActive();
      const record = { id: "candidate", center_m, heading_deg, model_id: modelId };
      const transform = pose(record);
      if (typeof valid !== "boolean") throw new Error("배치 후보의 유효 상태가 없습니다.");
      const vehicleModel = recordModel(record, true);
      if (!candidate || candidate.model !== vehicleModel) {
        const replacement = instantiate(record, vehicleModel, true);
        try {
          group.add(replacement.root);
          if (replacement.root.parent !== group) throw new Error("차량 배치 후보를 화면에 붙이지 못했습니다.");
        } catch (error) {
          release(replacement);
          throw error;
        }
        if (candidate) release(candidate);
        candidate = replacement;
      }
      const color = valid ? 0x179460 : 0xd44843;
      candidate.ownedMaterials.forEach((material) => {
        material.color?.setHex(color);
        material.emissive?.setHex(color);
        material.emissiveIntensity = 0.2;
      });
      candidate.root.userData.valid = valid;
      candidate.root.visible = true;
      applyPose(candidate.root, transform);
    },
    clearCandidate() {
      if (candidate) candidate.root.visible = false;
    },
    pick(raycaster) {
      if (disposed) return null;
      group.updateMatrixWorld(true);
      const roots = [...entries.values()].map((entry) => entry.root);
      for (const hit of raycaster.intersectObjects(roots, true)) {
        const id = hit.object.userData?.vehicle_id;
        const entry = entries.get(id);
        if (!entry || !Number.isFinite(hit.distance) || hit.distance < 0) continue;
        // raycaster 대역이 외부 결과를 섞더라도 이 레이어의 실제 자손만 선택한다.
        for (let p = hit.object; p; p = p.parent) {
          if (p === entry.root) return { id, distance: hit.distance };
        }
      }
      return null;
    },
    ids() { return [...entries.keys()]; },
    dispose() {
      if (disposed) return;
      disposed = true;
      entries.forEach(release);
      entries.clear();
      if (candidate) { release(candidate); candidate = null; }
      outline.geometry.dispose();
      outline.material.dispose();
      group.clear();
      scene.remove(group);
    },
  };
}
