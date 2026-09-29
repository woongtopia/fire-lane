/* 사진에서 확인한 면에만 붙이는 얕은 외관 부품. 모든 치수·반복은 표시용 비율 추정이다. */
import { groundToWorldXYZ } from "../view/ground-frame.js";

const PROFILES = Object.freeze({
  "church-white": { frame: "whiteFrame", glass: "greenGlass", band: "white", pitch: 5.4, width: 0.8, tall: 0.4 },
  "church-metal": { frame: "metal", glass: "glass", band: "concrete", pitch: 3.8, width: 0.32, tall: 0.62 },
  "corner-bakery": { frame: "whiteFrame", glass: "glass", band: "white", pitch: 4.6, width: 0.74, tall: 0.64 },
  salabout: { frame: "orange", glass: "glass", band: "concrete", pitch: 4.2, width: 0.77, tall: 0.67 },
  menji: { frame: "darkFrame", glass: "greenGlass", band: "darkFrame", pitch: 4.1, width: 0.86, tall: 0.72 },
  "brick-house": { frame: "whiteFrame", glass: "glass", band: "white", pitch: 3.6, width: 0.6, tall: 0.5 },
  "grey-office": { frame: "darkFrame", glass: "glass", band: "concrete", pitch: 2.8, width: 0.42, tall: 0.63 },
});
const LIFT = 0.02;
const validPoint = (value) => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite);

function faceFrame(face) {
  if (!validPoint(face?.a) || !validPoint(face?.b) || !validPoint(face?.outward)) {
    throw new Error("로드뷰 확인 면에는 유효한 a·b·outward 좌표가 필요합니다.");
  }
  const dx = face.b[0] - face.a[0], dn = face.b[1] - face.a[1];
  const length = Math.hypot(dx, dn);
  if (!Number.isFinite(length) || length <= 0) throw new Error("로드뷰 확인 면의 길이가 유효하지 않습니다.");
  const tangent = [dx / length, dn / length];
  // Preserve the supplied outward side without shearing boxes when its vector is rounded.
  const along = tangent[0] * face.outward[0] + tangent[1] * face.outward[1];
  const normal = [face.outward[0] - along * tangent[0], face.outward[1] - along * tangent[1]];
  const n = Math.hypot(...normal);
  if (!Number.isFinite(n) || n < 1e-8) throw new Error("로드뷰 확인 면의 바깥 방향이 유효하지 않습니다.");
  return { a: face.a, tangent, outward: normal.map((value) => value / n), length };
}

/** Append a local box directly as triangles; no BoxGeometry or geometry merging dependency. */
function appendBox(bucket, face, left, bottom, width, height, back, depth) {
  const { a, tangent: t, outward: n } = face;
  const world = ([u, y, d]) => groundToWorldXYZ([a[0] + t[0] * u + n[0] * d, a[1] + t[1] * u + n[1] * d], y + LIFT);
  const p = [
    [left, bottom, back], [left + width, bottom, back],
    [left + width, bottom + height, back], [left, bottom + height, back],
    [left, bottom, back + depth], [left + width, bottom, back + depth],
    [left + width, bottom + height, back + depth], [left, bottom + height, back + depth],
  ].map(world);
  const u = groundToWorldXYZ(t), v = [0, 1, 0], w = groundToWorldXYZ(n);
  const negative = (vector) => vector.map((value) => -value);
  const faces = [
    [[4, 5, 6, 7], w, width, height], [[1, 0, 3, 2], negative(w), width, height],
    [[5, 1, 2, 6], u, depth, height], [[0, 4, 7, 3], negative(u), depth, height],
    [[7, 6, 2, 3], v, width, depth], [[0, 1, 5, 4], negative(v), width, depth],
  ];
  for (const [indices, normal, spanU, spanV] of faces) {
    const q = indices.map((index) => p[index]);
    const ab = q[1].map((value, i) => value - q[0][i]);
    const ac = q[2].map((value, i) => value - q[0][i]);
    const cross = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
    // Faces may follow either footprint winding. Ensure front faces point outwards.
    const order = cross.reduce((sum, value, i) => sum + value * normal[i], 0) >= 0
      ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2];
    const uv = [[0, 0], [spanU, 0], [spanU, spanV], [0, spanV]];
    for (const index of order) {
      bucket.position.push(...q[index]);
      bucket.normal.push(...normal);
      bucket.uv.push(...uv[index]);
    }
  }
  bucket.parts++;
}

function detailFace(reference, face, front, add) {
  const profile = PROFILES[reference.profile];
  const H = reference.height_m, L = face.length, floors = reference.floors;
  const level = H / floors;
  const inset = Math.min(0.45, L * 0.055);
  const usable = L - inset * 2;
  const scale = Math.min(1, L / 4, level / 2.4);
  const relief = 0.11 * scale;
  const bar = Math.min(0.085 * scale, level * 0.06, usable * 0.04);
  const doorWidth = Math.min(usable * 0.3, reference.profile === "church-white" ? 3.3 : 1.7);
  const doorHeight = Math.min(level * 0.78, 2.5);
  const doorLeft = (L - doorWidth) / 2;
  const box = (material, left, bottom, width, height, back = 0.015 * scale, depth = relief) => {
    // Clamp to the known face and building height, so small buildings never inherit full-size props.
    const x0 = Math.max(0, left), x1 = Math.min(L, left + width);
    const y0 = Math.max(0, bottom), y1 = Math.min(H, bottom + height);
    if (x1 <= x0 || y1 <= y0 || depth <= 0) return;
    add(material, face, x0, y0, x1 - x0, y1 - y0, back, depth);
  };
  const window = (left, bottom, width, height, frame = profile.frame, glass = profile.glass, grid = false) => {
    const trim = Math.min(bar, width / 12, height / 12);
    box(glass, left + trim, bottom + trim, width - trim * 2, height - trim * 2, 0.012 * scale, 0.018 * scale);
    box(frame, left, bottom, trim, height);
    box(frame, left + width - trim, bottom, trim, height);
    box(frame, left, bottom, width, trim);
    box(frame, left, bottom + height - trim, width, trim);
    const divisions = grid ? Math.max(2, Math.min(5, Math.round(width / (0.7 * scale)))) : width > 1.7 * scale ? 2 : 1;
    for (let i = 1; i < divisions; i++) box(frame, left + width * i / divisions - trim * 0.35, bottom, trim * 0.7, height);
    if (grid) box(frame, left, bottom + height * 0.48, width, trim * 0.7);
    box(profile.band, left - trim * 0.45, bottom - trim, width + trim * 0.9, trim, 0.01 * scale, relief * 1.5);
  };

  // Thin base, floor seams and roof coping are visible only on supplied faces.
  box(reference.profile === "church-metal" ? "metal" : "darkBase", inset * 0.2, 0.01, L - inset * 0.4, Math.min(level * 0.08, 0.25));
  for (let floor = 1; floor < floors; floor++) {
    const bandHeight = Math.min(level * (reference.profile === "church-white" ? 0.09 : 0.055), 0.3);
    box(profile.band, 0, level * floor - bandHeight * 0.5, L, bandHeight, 0.016 * scale, relief * 1.25);
  }
  const coping = Math.min(level * 0.09, 0.25);
  box(profile.band, 0, H - coping, L, coping, 0.008 * scale, relief * 1.65);

  for (let floor = 0; floor < floors; floor++) {
    const height = Math.min(level * profile.tall, level - coping * 1.5);
    const bottom = level * floor + level * (floor === 0 ? 0.16 : 0.23);
    const ranges = front && floor === 0
      ? [[inset, doorLeft - bar * 3], [doorLeft + doorWidth + bar * 3, L - inset]]
      : [[inset, L - inset]];
    for (const [start, end] of ranges) {
      if (end - start <= bar * 8) continue;
      const count = Math.max(1, Math.min(18, Math.round((end - start) / profile.pitch)));
      const step = (end - start) / count;
      const width = step * profile.width;
      for (let column = 0; column < count; column++) {
        const left = start + step * column + (step - width) / 2;
        window(left, bottom, width, height, profile.frame, profile.glass, reference.profile === "menji");
      }
    }
  }

  if (reference.profile === "church-metal") {
    // Shallow ribs hint at the photographed metal cladding; no unseen side is generated.
    const count = Math.min(90, Math.max(2, Math.round(L / (0.6 * scale))));
    for (let i = 0; i <= count; i++) box("metal", L * i / count, 0.02, 0.018 * scale, H - coping, 0.006 * scale, 0.022 * scale);
  }
  if (reference.profile === "salabout") {
    const corner = Math.min(0.18 * scale, L * 0.025);
    box("orange", 0, 0.05, corner, H - 0.05, 0.01 * scale, relief * 1.2);
    box("orange", L - corner, 0.05, corner, H - 0.05, 0.01 * scale, relief * 1.2);
  }
  if (!front) return;

  const entranceFrame = reference.profile === "menji" ? "yellow" : profile.frame;
  const entranceGlass = reference.profile === "corner-bakery" ? "darkBase" : profile.glass;
  window(doorLeft, 0.035, doorWidth, doorHeight, entranceFrame, entranceGlass, reference.profile === "menji");
  box("metal", doorLeft + doorWidth * 0.83, doorHeight * 0.46, Math.min(0.035 * scale, doorWidth * 0.035), doorHeight * 0.19, relief, relief * 0.6);
  box("stone", doorLeft - bar, 0.005, doorWidth + bar * 2, Math.min(0.07 * scale, level * 0.03), 0.005 * scale, Math.min(0.38 * scale, doorWidth * 0.25));

  if (reference.profile === "church-white") {
    // 사진의 여러 층 높이 흰 기둥과 돌출 입구를 참고한다. 실측 구조가 아니다.
    const pillarWidth = Math.min(0.42 * scale, usable * 0.055);
    const headerWidth = Math.min(usable * 0.52, Math.max(doorWidth * 2.8, L * 0.28));
    const left = (L - headerWidth) / 2;
    const pillarHeight = Math.min(H - coping * 2, level * 2.85);
    for (let i = 0; i < 4; i++) {
      const x = left + (headerWidth - pillarWidth) * i / 3;
      box("white", x, 0.03, pillarWidth, pillarHeight, 0.7 * scale, 0.45 * scale);
    }
    box("white", left - 0.18 * scale, pillarHeight, headerWidth + 0.36 * scale,
      Math.min(0.48 * scale, level * 0.14), 0.02 * scale, 1.4 * scale);
  } else if (reference.profile === "corner-bakery") {
    box("whiteFrame", inset, level * 0.79, usable, level * 0.14, 0.015 * scale, relief * 1.4);
    box("white", inset, level * 0.77, usable, Math.min(0.09 * scale, level * 0.035), 0.02 * scale, 0.4 * scale);
  } else if (reference.profile === "salabout") {
    box("orange", inset, level * 0.79, usable, level * 0.13, 0.015 * scale, relief * 1.4);
    box("orange", inset, level * 0.77, usable, Math.min(0.09 * scale, level * 0.035), 0.02 * scale, 0.48 * scale);
  } else if (reference.profile === "menji") {
    box("yellow", 0, level * 0.82, L, level * 0.16, 0.016 * scale, relief * 1.15);
  }
}

function detailFence(fence, add) {
  if (!["white", "green"].includes(fence?.style) || !Array.isArray(fence.points) || fence.points.length < 2
      || !fence.points.every(validPoint) || !Number.isFinite(fence.baseHeight) || fence.baseHeight < 0
      || !Number.isFinite(fence.height) || fence.height <= 0) throw new Error("로드뷰 울타리 경로·종류·높이가 유효하지 않습니다.");
  const white = fence.style === "white";
  const material = white ? "fenceWhite" : "fenceGreen";
  const B = fence.baseHeight, H = fence.height;
  const thickness = white ? 0.075 : 0.055;
  for (let i = 1; i < fence.points.length; i++) {
    const a = fence.points[i - 1], b = fence.points[i];
    if (a[0] === b[0] && a[1] === b[1]) continue;
    const face = faceFrame({ a, b, outward: [a[1] - b[1], b[0] - a[0]] });
    const L = face.length;
    const box = (name, u, y, width, height, depth) => {
      if (width > 0 && height > 0 && depth > 0) add(name, face, u, y - LIFT, width, height, -depth / 2, depth);
    };
    if (B > 0) box(white ? "stone" : "concrete", 0, 0, L, B, white ? 0.28 : 0.22);
    const posts = Math.max(1, Math.ceil(L / 2));
    for (let post = i === 1 ? 0 : 1; post <= posts; post++) {
      box(material, L * post / posts - thickness / 2, B, thickness, H, thickness);
    }
    const rods = Math.max(1, Math.ceil(L / (white ? 0.22 : 0.25)));
    const rodWidth = Math.min(white ? 0.025 : 0.014, L / rods * 0.35);
    for (let rod = 1; rod < rods; rod++) {
      box(material, L * rod / rods - rodWidth / 2, B + H * 0.08, rodWidth, H * 0.86, rodWidth);
    }
    const levels = white ? [0.13, 0.88] : [0.08, 0.29, 0.5, 0.71, 0.92];
    const rail = Math.min(white ? 0.045 : 0.018, H * 0.05);
    for (const fraction of levels) box(material, 0, B + H * fraction - rail / 2, L, rail, rail);
  }
}

function detailPaving(paving, add) {
  const bounds = paving?.bounds;
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)
      || bounds[2] <= bounds[0] || bounds[3] <= bounds[1]
      || !["asphalt", "concrete"].includes(paving.material)
      || !Number.isFinite(paving.height) || paving.height <= 0) throw new Error("로드뷰 포장면의 범위·재질·높이가 유효하지 않습니다.");
  const face = faceFrame({ a: bounds.slice(0, 2), b: [bounds[2], bounds[1]], outward: [0, 1] });
  // The provided height is the top above ground; do not add the facade display lift.
  add(paving.material, face, 0, -LIFT, bounds[2] - bounds[0], paving.height, 0, bounds[3] - bounds[1]);
}

/**
 * materials is an external mat(name) function. This owner disposes only its geometries.
 * All parts are batched by material name and start hidden; source meshes stay untouched.
 */
export function createRoadviewDetails(THREE, group, materials) {
  const references = [];
  group.traverse((object) => {
    if (object.userData?.role === "gis_building" && object.userData.roadviewReference) {
      references.push({ reference: object.userData.roadviewReference, id: object.userData.id });
    }
  });
  const site = group.userData?.roadviewSite;
  const fences = site?.fences ?? [], paving = site?.paving ?? [];
  if (!Array.isArray(fences) || !Array.isArray(paving)) {
    throw new Error("로드뷰 부지의 울타리·포장면 목록이 유효하지 않습니다.");
  }
  if (!references.length && !fences.length && !paving.length) return { setVisible() {}, dispose() {} };
  if (typeof materials !== "function") throw new Error("로드뷰 외관에는 mat(name) 재질 함수가 필요합니다.");
  const buckets = new Map();
  const geometries = new Set(), meshes = [];
  let disposed = false;
  const addFor = (id, profile) => (material, face, ...dimensions) => {
    if (!buckets.has(material)) buckets.set(material, { position: [], normal: [], uv: [], parts: 0, ids: new Set(), profiles: new Set() });
    const bucket = buckets.get(material);
    bucket.ids.add(id);
    bucket.profiles.add(profile);
    appendBox(bucket, face, ...dimensions);
  };
  function dispose() {
    if (disposed) return;
    disposed = true;
    const errors = [];
    for (const mesh of meshes) {
      try { group.remove(mesh); } catch (error) { errors.push(error); }
    }
    for (const geometry of geometries) {
      try { geometry.dispose(); } catch (error) { errors.push(error); }
    }
    meshes.length = 0;
    geometries.clear();
    buckets.clear();
    if (errors.length) throw new AggregateError(errors, "로드뷰 외관 도형 정리에 실패했습니다.");
  }
  try {
    for (const { reference, id } of references) {
      if (!Object.hasOwn(PROFILES, reference.profile) || !Number.isFinite(reference.height_m) || reference.height_m <= 0
          || !Number.isInteger(reference.floors) || reference.floors < 1 || reference.floors > 64
          || !Array.isArray(reference.faces)) throw new Error("로드뷰 외관 프로필·높이·층수·확인 면이 유효하지 않습니다.");
      const add = addFor(id, reference.profile);
      reference.faces.forEach((face, index) => detailFace(reference, faceFrame(face), index === 0, add));
    }
    fences.forEach((fence, index) => detailFence(fence, addFor(fence.label || `fence:${index}`, "site-fence")));
    paving.forEach((area, index) => detailPaving(area, addFor(area.label || `paving:${index}`, "site-paving")));
    for (const [name, bucket] of buckets) {
      if (!bucket.position.length) continue;
      const geometry = new THREE.BufferGeometry();
      geometries.add(geometry);
      geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(bucket.position), 3));
      geometry.setAttribute("normal", new THREE.BufferAttribute(new Float32Array(bucket.normal), 3));
      geometry.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(bucket.uv), 2));
      const material = materials(name);
      if (!material) throw new Error(`로드뷰 외관 재질이 없습니다: ${name}`);
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = `로드뷰 참고 외관 · ${name}`;
      mesh.userData = {
        role: "roadview_detail", editable: false, fixed: true, reference_only: true,
        materialName: name, profiles: [...bucket.profiles], buildingIds: [...bucket.ids],
        estimatedParts: bucket.parts, dimension_status: "PHOTO_RATIO_ESTIMATE",
      };
      mesh.visible = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      meshes.push(mesh);
    }
    // Add only after traversing and constructing, so source traversal cannot see new parts.
    for (const mesh of meshes) group.add(mesh);
  } catch (error) {
    try { dispose(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "로드뷰 외관 생성과 정리에 실패했습니다.");
    }
    throw error;
  }
  return {
    setVisible(value) {
      if (disposed) return;
      for (const mesh of meshes) mesh.visible = Boolean(value);
    },
    dispose,
  };
}
