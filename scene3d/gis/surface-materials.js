/* Generic appearance only: these repeatable surfaces are not photographs or
   observations of a particular building. Geometry and metre UVs belong to the
   caller. All materials and textures are shared for the lifetime of one scene. */

const WALL_WIDTH_M = 2.7;
const WALL_HEIGHT_M = 3.3;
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

function asphaltPixel(x, y, size) {
  const grain = (noise(x, y, 13) - 0.5) * 20;
  const broad = Math.sin(x / size * Math.PI * 2) * Math.cos(y / size * Math.PI * 4) * 3;
  const aggregate = noise(x, y, 31) > 0.965 ? 12 : 0;
  return [82, 85, 84].map((channel) => channel + grain + broad + aggregate);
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

  const textureOf = (name, size, periodX, periodY, pixelAt, color = true) => {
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
  };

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
    const roadMap = textureOf("generic-asphalt-color", 128, 4, 4, asphaltPixel);
    const roadBump = textureOf("generic-asphalt-height", 128, 4, 4, (x, y) => {
      const value = 114 + noise(x, y, 13) * 28;
      return [value, value, value];
    }, false);
    const road = materialOf("generic-asphalt", { map: roadMap, bumpMap: roadBump, bumpScale: 0.018 });
    const roof = materialOf("generic-flat-roof", {
      map: textureOf("generic-flat-roof-color", 128, 6, 6, roofPixel),
      roughness: 0.97,
    });
    const walls = WALL_PALETTES.map((palette, index) => materialOf(`generic-${palette.name}`, {
      map: textureOf(`generic-${palette.name}-color`, 256, WALL_WIDTH_M, WALL_HEIGHT_M,
        (x, y, size) => facadePixel(x, y, size, palette, index)),
    }));
    return { road, roof, walls, textures, dispose };
  } catch (error) {
    try { dispose(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Surface creation and cleanup failed", { cause: error });
    }
    throw error;
  }
}
