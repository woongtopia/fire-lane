/* Generic appearance only: these repeatable surfaces are not photographs or
   observations of a particular building. Geometry and metre UVs belong to the
   caller. All materials and textures are shared for the lifetime of one scene. */

const WALL_WIDTH_M = 2.7;
const WALL_HEIGHT_M = 3.3;
export const SURFACE_APPEARANCE_REVISION = "weathered-road-v4-medium-gray-window-facade";
const WALL_PALETTES = [
  { name: "cream-render", base: [206, 199, 180], frame: [178, 176, 165] },
  { name: "muted-brick", base: [153, 112, 91], frame: [174, 165, 147], brick: true },
  { name: "warm-plaster", base: [177, 171, 159], frame: [163, 163, 154] },
  { name: "pale-stone", base: [193, 197, 191], frame: [166, 174, 170], stone: true },
];

// Integer hashing avoids global random state, time dependence, and asset fetches.
function noise(x, y, seed) {
  let value = Math.imul(x + seed, 374761393) ^ Math.imul(y + seed, 668265263);
  value = Math.imul(value ^ (value >>> 13), 1274126177);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967295;
}

function rgbaPixels(size, pixelAt) {
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const rgb = pixelAt(x, y, size);
      const index = (y * size + x) * 4;
      for (let channel = 0; channel < 3; channel++) {
        pixels[index + channel] = Math.max(0, Math.min(255, Math.round(rgb[channel])));
      }
      pixels[index + 3] = 255;
    }
  }
  return pixels;
}

// Smooth, periodic noise provides irregular patches without visible tile seams
// or the regular waves of a single sine. Periods are illustrative, not surveyed.
function patchNoise(x, y, size, cells, seed) {
  const u = x / size * cells, v = y / size * cells;
  const left = Math.floor(u), bottom = Math.floor(v);
  const smooth = (t) => t * t * (3 - 2 * t);
  const mix = (a, b, t) => a + (b - a) * t;
  const at = (a, b) => noise(a % cells, b % cells, seed);
  return mix(mix(at(left, bottom), at(left + 1, bottom), smooth(u - left)),
    mix(at(left, bottom + 1), at(left + 1, bottom + 1), smooth(u - left)), smooth(v - bottom));
}

function asphaltPixel(x, y, size) {
  const grain = (noise(x, y, 13) - 0.5) * 17;
  const weather = (patchNoise(x, y, size, 3, 47) - 0.5) * 24
    + (patchNoise(x, y, size, 13, 59) - 0.5) * 12;
  const aggregate = noise(Math.floor(x / 2), Math.floor(y / 2), 31) > 0.91 ? 15 : 0;
  const pores = noise(x, y, 83) > 0.975 ? -19 : 0;
  return [91, 93, 90].map((channel) => channel + grain + weather + aggregate + pores);
}

function paintPixel(x, y, size, edge) {
  const base = edge ? [211, 207, 193] : [209, 176, 73];
  const fade = 0.72 + patchNoise(x, y, size, 5, 131) * 0.24;
  const grain = (noise(x, y, 149) - 0.5) * 13;
  const weather = patchNoise(x, y, size, 29, 167);
  const chip = noise(x, y, 181) > 0.965 ? 0.82 : 0;
  const wear = Math.max(chip, Math.min(0.85, Math.max(0, weather - 0.59) * 3));
  // Opaque dark flecks suggest exposed aggregate; they remain road pixels in a
  // semantic mask. No transparent holes, road-boundary changes or fake geometry.
  return base.map((channel, index) => (channel * fade) * (1 - wear)
    + [91, 93, 90][index] * wear + grain);
}

function surfaceTexture(THREE, textures, name, size, periodX, periodY, pixelAt, color = true) {
  const texture = new THREE.DataTexture(rgbaPixels(size, pixelAt), size, size,
    THREE.RGBAFormat, THREE.UnsignedByteType);
  textures.push(texture);
  texture.name = name;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(1 / periodX, 1 / periodY);
  texture.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}

function roofPixel(x, y, size) {
  const grain = (noise(x, y, 79) - 0.5) * 10;
  const weather = Math.sin(x / size * Math.PI * 4) * Math.cos(y / size * Math.PI * 2) * 4;
  return [147, 151, 145].map((channel) => channel + grain + weather);
}

function facadePixel(x, y, size, palette, index) {
  const u = (x + 0.5) / size * WALL_WIDTH_M;
  const v = (y + 0.5) / size * WALL_HEIGHT_M;
  const grain = (noise(x, y, 107 + index) - 0.5) * 6;
  const shade = Math.sin(x / size * Math.PI * 2) * 2;
  let color = palette.base.map((channel) => channel + grain + shade);

  if (palette.brick) {
    const row = Math.floor(v / 0.11);
    const across = u / 0.28 + (row % 2) * 0.5;
    const mortar = across % 1 < 0.045 || (v / 0.11) % 1 < 0.11;
    const blockShade = (noise(Math.floor(across), row, 51) - 0.5) * 16;
    color = mortar ? [145 + grain, 132 + grain, 116 + grain]
      : color.map((channel) => channel + blockShade);
  } else if (palette.stone) {
    const joint = (u / 0.675) % 1 < 0.014 || (v / 0.55) % 1 < 0.014;
    if (joint) color = color.map((channel) => channel - 14);
  }

  // Shallow floor bands, inset dark glazing, and sills suggest scale without
  // inventing doors, balconies, signs, collision shapes, or survey attributes.
  if (v < 0.09) color = color.map((channel) => channel - 14);
  const inFrame = u > 0.64 && u < 2.06 && v > 0.99 && v < 2.67;
  if (inFrame) color = palette.frame.map((channel) => channel + grain * 0.3);
  const inGlass = u > 0.71 && u < 1.99 && v > 1.06 && v < 2.60;
  if (inGlass) {
    const sky = (v - 1.06) / 1.54 * 17;
    const reflection = Math.sin((u + v * 0.35) * 3.4) * 4;
    color = [60, 76, 79].map((channel) => channel + sky + reflection);
    if (Math.abs(u - 1.35) < 0.019 || Math.abs(v - 1.86) < 0.013) color = palette.frame;
  }
  if (u > 0.59 && u < 2.11 && v > 0.94 && v <= 0.99) {
    color = palette.base.map((channel) => channel - 28);
  }
  return color;
}

/**
 * Input UVs are metres: roads/roofs use world ground coordinates, walls use
 * horizontal edge distance and height above the footprint. Repeat periods:
 * asphalt 4×4 m, roof 6×6 m, generic facade 2.7×3.3 m. These are visual scales,
 * never building height, surveyed floor count, or a road-width measurement.
 *
 * The caller owns this bundle and calls dispose() once after removing its
 * meshes. Reuse the same wall material on any number of buildings. An extruded
 * mesh can use [roof, walls[index]] (cap materialIndex 0, side materialIndex 1).
 */
export function createSurfaceMaterials(THREE) {
  const textures = [];
  const materials = [];
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const failures = [];
    for (const resource of [...materials, ...textures]) {
      try { resource.dispose(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, "Surface resource cleanup failed");
  };

  const textureOf = (...args) => surfaceTexture(THREE, textures, ...args);

  const materialOf = (name, options) => {
    const material = new THREE.MeshStandardMaterial({
      color: 0xffffff, roughness: 0.94, metalness: 0,
      side: THREE.DoubleSide, ...options,
    });
    materials.push(material);
    material.name = name;
    return material;
  };

  try {
    const roadMap = textureOf("generic-weathered-asphalt-color", 256, 4, 4, asphaltPixel);
    const roadBump = textureOf("generic-weathered-asphalt-height", 256, 4, 4, (x, y) => {
      const aggregate = noise(Math.floor(x / 2), Math.floor(y / 2), 31) > 0.91 ? 18 : 0;
      const value = 113 + noise(x, y, 13) * 28 + aggregate;
      return [value, value, value];
    }, false);
    const junctionRoad = materialOf("generic-weathered-asphalt", {
      map: roadMap, bumpMap: roadBump, bumpScale: 0.012, roughness: 0.98,
    });
    // EXP-20261114-01/EXP-20261116-01: 실도로만 RGB119/121/119로 옮긴다.
    // 기존 정수 픽셀에 차이를 더해 실험과 같은 무늬를 보존한다. 교차로·차선은 원래 색이다.
    const mediumRoadMap = textureOf("generic-medium-gray-asphalt-color", 256, 4, 4,
      (x, y, size) => asphaltPixel(x, y, size).map((value, channel) =>
        Math.round(value) + [28, 28, 29][channel]));
    const road = materialOf("generic-medium-gray-asphalt", {
      map: mediumRoadMap, bumpMap: roadBump, bumpScale: 0.012, roughness: 0.98,
    });
    const roof = materialOf("generic-flat-roof", {
      map: textureOf("generic-flat-roof-color", 128, 6, 6, roofPixel),
      roughness: 0.97,
    });
    const walls = WALL_PALETTES.map((palette, index) => materialOf(`generic-${palette.name}`, {
      map: textureOf(`generic-${palette.name}-color`, 256, WALL_WIDTH_M, WALL_HEIGHT_M,
        (x, y, size) => facadePixel(x, y, size, palette, index)),
    }));
    return { road, junctionRoad, roof, walls, textures, dispose };
  } catch (error) {
    try { dispose(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Surface creation and cleanup failed", { cause: error });
    }
    throw error;
  }
}

/** One shared, matte paint material per colour. UVs are ground metres, with a
 * 2×2 m repeat. Fading/chipping is generic procedural appearance, not field
 * evidence or a change to the nominal 18 cm marking geometry. */
export function createRoadPaintMaterial(THREE, edge) {
  const textures = [];
  let material, disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const failures = [];
    for (const resource of [material, ...textures].filter(Boolean)) {
      try { resource.dispose(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, "Road paint resource cleanup failed");
  };
  try {
    const name = `generic-worn-${edge ? "white" : "yellow"}-road-paint`;
    const map = surfaceTexture(THREE, textures, `${name}-color`, 256, 2, 2,
      (x, y, size) => paintPixel(x, y, size, edge));
    material = new THREE.MeshStandardMaterial({
      map, color: 0xffffff, side: THREE.DoubleSide, roughness: 0.98, metalness: 0,
      transparent: false, opacity: 1, toneMapped: true,
    });
    material.name = name;
    return { material, textures, dispose };
  } catch (error) {
    try { dispose(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Road paint creation and cleanup failed", { cause: error });
    }
    throw error;
  }
}

// #440의 건물형 벽 시험에서 사용한 기존 건물 무늬다. 창문은 불투명 무늬이며
// 실제 건물·층수·개구부·충돌 물체를 추가하지 않는다.
const ROAD_SIDE_FACADE_INDEX = 0;
const ROAD_SIDE_FACADE_TEXTURE_SIZE = 256;
const ROAD_SIDE_FACADE_PALETTE = WALL_PALETTES[ROAD_SIDE_FACADE_INDEX];
export const ROAD_SIDE_FACADE_SURFACE = Object.freeze({
  revision: "cream-window-facade-v1",
  color: `#${ROAD_SIDE_FACADE_PALETTE.base.map(value => value.toString(16).padStart(2, "0")).join("")}`,
  palette: ROAD_SIDE_FACADE_PALETTE.name,
  pattern_source: "scene3d/gis/surface-materials.js:facadePixel/WALL_PALETTES[0]",
  tile_m: Object.freeze([WALL_WIDTH_M, WALL_HEIGHT_M]),
  texture_pixels: Object.freeze([ROAD_SIDE_FACADE_TEXTURE_SIZE, ROAD_SIDE_FACADE_TEXTURE_SIZE]),
  pattern: "OPAQUE_DARK_WINDOWS_CROSS_FRAMES_FLOOR_BANDS_AND_SILLS",
  roughness: 0.94,
  metalness: 0,
  opacity: 1,
  geometry_changed: false,
  basis: "EXISTING_GENERIC_BUILDING_PATTERN_NOT_SURVEYED",
});

/** One shared wall material and color texture, owned by the roadside-wall layer. */
export function createRoadsideFacadeMaterial(THREE) {
  const textures = [];
  let material = null, disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    const errors = [];
    for (const resource of [material, ...textures].filter(Boolean)) {
      try { resource.dispose(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Roadside facade cleanup failed");
  }
  try {
    const map = surfaceTexture(THREE, textures, "roadside-cream-window-facade-color",
      ROAD_SIDE_FACADE_TEXTURE_SIZE, WALL_WIDTH_M, WALL_HEIGHT_M,
      (x, y, size) => facadePixel(x, y, size, ROAD_SIDE_FACADE_PALETTE, ROAD_SIDE_FACADE_INDEX));
    material = new THREE.MeshStandardMaterial({
      map, color: 0xffffff, roughness: ROAD_SIDE_FACADE_SURFACE.roughness,
      metalness: ROAD_SIDE_FACADE_SURFACE.metalness, side: THREE.DoubleSide,
      transparent: false, opacity: ROAD_SIDE_FACADE_SURFACE.opacity,
    });
    material.name = "roadside-cream-window-facade";
    return { material, dispose };
  } catch (error) {
    try { dispose(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Roadside facade creation and cleanup failed");
    }
    throw error;
  }
}
