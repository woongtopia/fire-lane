/* User-provided roadview references inform these generic colours and patterns.
   No photographs, window patterns, signage, or survey dimensions are embedded.
   Callers own geometry, metre UVs, normals, and shadow settings. */

export const ROADSIDE_BRICK_SURFACE = Object.freeze({
  revision: "off-white-brick-v1", color: "#cdceca",
  tile_m: Object.freeze([0.96, 0.28]), brick_pitch_m: Object.freeze([0.24, 0.07]),
  mortar_width_m: 0.01, bump_scale_m: 0.003, roughness: 0.97,
});

const PALETTES = Object.freeze({
  white: { rgb: [220, 221, 214], pattern: "plaster", period: [1, 1], roughness: 0.94 },
  concrete: { rgb: [168, 166, 157], pattern: "concrete", period: [1, 1], roughness: 0.97 },
  glass: { color: 0x526d78, roughness: 0.23, metalness: 0.2 },
  greenGlass: { color: 0x53756a, roughness: 0.25, metalness: 0.18 },
  darkFrame: { color: 0x343b3c, roughness: 0.54, metalness: 0.15 },
  whiteFrame: { color: 0xe0e2da, roughness: 0.61, metalness: 0.1 },
  orange: { color: 0xc36339, roughness: 0.76, metalness: 0.06 },
  yellow: { color: 0xd8af2f, roughness: 0.76, metalness: 0.04 },
  redBrick: { rgb: [133, 79, 65], mortar: [131, 126, 113], pattern: "brick", period: [0.5, 0.16], roughness: 0.96, bump: 0.004 },
  paleBrick: { rgb: [214, 215, 203], mortar: [161, 165, 156], pattern: "brick", period: [0.6, 0.16], roughness: 0.94, bump: 0.003 },
  roadsideBrick: {
    rgb: [0, 1, 2].map((channel) => Number.parseInt(ROADSIDE_BRICK_SURFACE.color.slice(1 + channel * 2, 3 + channel * 2), 16)),
    mortar: [155, 154, 149], pattern: "brick", period: ROADSIDE_BRICK_SURFACE.tile_m,
    grid: ROADSIDE_BRICK_SURFACE.tile_m.map((span, axis) => span / ROADSIDE_BRICK_SURFACE.brick_pitch_m[axis]),
    joints: ROADSIDE_BRICK_SURFACE.brick_pitch_m.map((pitch) => ROADSIDE_BRICK_SURFACE.mortar_width_m / pitch),
    textureSize: [256, 64], roughness: ROADSIDE_BRICK_SURFACE.roughness, bump: ROADSIDE_BRICK_SURFACE.bump_scale_m,
  },
  metal: { rgb: [161, 170, 166], pattern: "grooves", period: [0.4, 0.12], roughness: 0.69, metalness: 0.18, bump: 0.002 },
  darkBase: { rgb: [66, 70, 69], mortar: [98, 98, 89], pattern: "brick", period: [0.5, 0.16], roughness: 0.98, bump: 0.004 },
  asphalt: { rgb: [84, 88, 87], pattern: "asphalt", period: [4, 4], roughness: 0.98, bump: 0.012 },
  stone: { rgb: [135, 143, 131], mortar: [96, 103, 94], pattern: "stone", period: [1.2, 0.6], roughness: 1, bump: 0.008 },
  fenceWhite: { color: 0xe5e6dd, roughness: 0.58, metalness: 0.16 },
  fenceGreen: { color: 0x4c855e, roughness: 0.64, metalness: 0.14 },
  roofConcrete: { rgb: [172, 173, 162], pattern: "concrete", period: [2, 2], roughness: 0.98 },
  roofBlue: { rgb: [63, 117, 153], pattern: "grooves", period: [0.7, 0.36], roughness: 0.74, metalness: 0.12, bump: 0.007 },
  roofTile: { rgb: [77, 81, 78], mortar: [60, 63, 61], pattern: "brick", period: [0.52, 0.38], roughness: 0.94, bump: 0.014 },
});

function noise(x, y, seed) {
  let value = Math.imul(x + seed, 374761393) ^ Math.imul(y + seed, 668265263);
  value = Math.imul(value ^ (value >>> 13), 1274126177);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967295;
}

function sampleSurface(x, y, width, height, palette) {
  const u = (x + 0.5) / width, v = (y + 0.5) / height;
  const grain = noise(x, y, 29) - 0.5;
  const slow = Math.sin(u * Math.PI * 2) * Math.cos(v * Math.PI * 2);
  let variation = grain * 5, heightValue = 128;
  let base = palette.rgb;
  if (palette.pattern === "brick" || palette.pattern === "stone") {
    const [columns, rows] = palette.grid ?? [2, 2];
    const [verticalJoint, horizontalJoint] = palette.joints ?? [0.035, 0.07];
    const row = Math.floor(v * rows);
    const along = u * columns + row * 0.5;
    const joint = along % 1 < verticalJoint || (v * rows) % 1 < horizontalJoint;
    const block = noise(Math.floor(along) % columns, row, 53) - 0.5;
    base = joint ? palette.mortar : palette.rgb;
    variation = grain * 7 + block * (palette.pattern === "stone" ? 17 : 12);
    heightValue = joint ? 67 : 157 + grain * (palette.pattern === "stone" ? 45 : 12);
    if (palette.pattern === "stone") variation += slow * 6;
  } else if (palette.pattern === "grooves") {
    // Three horizontal corrugations per 0.12 m tile; no fake window framing.
    const ridge = Math.cos(v * Math.PI * 6);
    variation = grain * 2 + ridge * 9;
    heightValue = 128 + ridge * 47;
  } else if (palette.pattern === "asphalt") {
    variation = grain * 19 + slow * 3 + (noise(x, y, 71) > 0.97 ? 12 : 0);
    heightValue = 121 + grain * 40;
  } else if (palette.pattern === "concrete") {
    variation = grain * 9 + slow * 4;
  }
  return { rgb: base.map((channel) => channel + variation), height: heightValue };
}

function makePixels(width, height, palette) {
  const color = new Uint8Array(width * height * 4);
  const bump = palette.bump ? new Uint8Array(color.length) : null;
  const byte = (value) => Math.max(0, Math.min(255, Math.round(value)));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sample = sampleSurface(x, y, width, height, palette);
      const index = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel++) {
        color[index + channel] = byte(sample.rgb[channel]);
        if (bump) bump[index + channel] = byte(sample.height);
      }
      color[index + 3] = 255;
      if (bump) bump[index + 3] = 255;
    }
  }
  return { color, bump };
}

/**
 * Lazy shared material owner. Until get(name), no Three resource is allocated.
 * Repeated names return one material; meshes must not dispose it themselves.
 * dispose() attempts every owned resource once, including when cleanup throws.
 * A failed get releases only its new resources and leaves cached materials valid.
 *
 * UVs are metres. Tile periods are visual scales, not measured construction:
 * white/concrete 1×1 m, redBrick/darkBase 0.50×0.16 m,
 * paleBrick 0.60×0.16 m, roadsideBrick 0.96×0.28 m (4×4 running bond),
 * stone 1.20×0.60 m, metal 0.40×0.12 m,
 * asphalt 4×4 m. Glass, frames, accent paint and fences are untextured.
 */
export function createRoadviewMaterials(THREE) {
  const cache = new Map();
  const materials = new Set(), textures = new Set();
  let disposed = false;

  function get(name) {
    if (disposed) throw new Error("정리된 거리뷰 참고 재질입니다.");
    if (typeof name !== "string" || !Object.hasOwn(PALETTES, name)) {
      throw new RangeError(`지원하지 않는 거리뷰 참고 재질: ${String(name)}`);
    }
    if (cache.has(name)) return cache.get(name);
    const palette = PALETTES[name];
    const pendingMaterials = [], pendingTextures = [];
    const textureOf = (pixels, width, height, color) => {
      const texture = new THREE.DataTexture(pixels, width, height, THREE.RGBAFormat, THREE.UnsignedByteType);
      pendingTextures.push(texture);
      texture.name = `roadview-${name}-${color ? "color" : "height"}`;
      texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
      texture.repeat.set(1 / palette.period[0], 1 / palette.period[1]);
      texture.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      texture.magFilter = THREE.LinearFilter;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.generateMipmaps = true;
      texture.anisotropy = 4;
      texture.needsUpdate = true;
      return texture;
    };

    try {
      const options = {
        color: palette.color ?? 0xffffff,
        roughness: palette.roughness, metalness: palette.metalness ?? 0,
        side: THREE.DoubleSide,
        // Opaque glazing avoids sorting artifacts and invented views indoors.
        transparent: false, opacity: 1,
      };
      if (palette.pattern) {
        const width = palette.textureSize?.[0] ?? 128;
        const height = palette.textureSize?.[1] ?? (palette.period[0] === palette.period[1] ? 128 : 64);
        const pixels = makePixels(width, height, palette);
        options.map = textureOf(pixels.color, width, height, true);
        if (pixels.bump) {
          options.bumpMap = textureOf(pixels.bump, width, height, false);
          options.bumpScale = palette.bump;
        }
      }
      const material = new THREE.MeshStandardMaterial(options);
      pendingMaterials.push(material);
      material.name = `roadview-${name}`;
      pendingMaterials.forEach((resource) => materials.add(resource));
      pendingTextures.forEach((resource) => textures.add(resource));
      cache.set(name, material);
      return material;
    } catch (error) {
      const errors = [error];
      for (const resource of [...pendingMaterials, ...pendingTextures]) {
        try { resource.dispose(); } catch (cleanupError) { errors.push(cleanupError); }
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, "거리뷰 참고 재질 생성과 정리에 실패했습니다.", { cause: error });
      }
      throw error;
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    const errors = [];
    for (const resource of [...materials, ...textures]) {
      try { resource.dispose(); } catch (error) { errors.push(error); }
    }
    materials.clear();
    textures.clear();
    cache.clear();
    if (errors.length) throw new AggregateError(errors, "거리뷰 참고 재질 정리에 실패했습니다.");
  }

  return { get, dispose };
}
