import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createRoadviewMaterials, ROADSIDE_BRICK_SURFACE } from "./roadview-materials.js";

const NAMES = ["white", "concrete", "glass", "greenGlass", "darkFrame", "whiteFrame",
  "orange", "yellow", "redBrick", "paleBrick", "roadsideBrick", "metal", "darkBase", "asphalt", "stone",
  "fenceWhite", "fenceGreen", "roofConcrete", "roofBlue", "roofTile"];

// Node-only resource doubles: pixels, cache boundaries, and disposal are tested
// here; actual lighting, geometry UVs, and appearance are browser checks.
function recordingThree() {
  const resources = [];
  const failures = { materialAt: 0, textureAt: 0, repeatAt: 0, disposeIds: new Set() };
  let materialCount = 0, textureCount = 0;
  class Resource {
    constructor(kind) {
      this.kind = kind;
      this.disposals = 0;
      this.id = resources.push(this);
    }
    dispose() {
      this.disposals++;
      if (failures.disposeIds.has(this.id)) throw new Error(`synthetic disposal failure ${this.id}`);
    }
  }
  class DataTexture extends Resource {
    constructor(data, width, height, format, type) {
      const attempt = ++textureCount;
      if (failures.textureAt === attempt) throw new Error("synthetic texture construction failure");
      super("texture");
      this.image = { data, width, height };
      this.format = format;
      this.type = type;
      this.repeat = { set(x, y) {
        if (failures.repeatAt === attempt) throw new Error("synthetic texture configuration failure");
        this.x = x;
        this.y = y;
      } };
    }
  }
  class MeshStandardMaterial extends Resource {
    constructor(options) {
      if (++materialCount === failures.materialAt) throw new Error("synthetic material construction failure");
      super("material");
      Object.assign(this, options);
    }
  }
  return {
    resources, failures, DataTexture, MeshStandardMaterial,
    RGBAFormat: "rgba", UnsignedByteType: "uint8", RepeatWrapping: "repeat",
    SRGBColorSpace: "srgb", NoColorSpace: "linear-data", DoubleSide: "double",
    LinearFilter: "linear", LinearMipmapLinearFilter: "mipmap-linear",
  };
}

test("unused roadview materials allocate no Three resources and reject unknown names", () => {
  const THREE = recordingThree();
  const materials = createRoadviewMaterials(THREE);
  assert.equal(THREE.resources.length, 0);
  for (const name of ["", "unknown", "__proto__", "constructor", "toString", null, undefined,
    1, Symbol("white"), new String("white")]) {
    assert.throws(() => materials.get(name), RangeError);
  }
  assert.equal(THREE.resources.length, 0);
  materials.dispose();
  materials.dispose();
  assert.throws(() => materials.get("white"), /정리된/);
  assert.equal(THREE.resources.length, 0);
});

test("get shares each named material and never allocates unused palette entries", () => {
  const THREE = recordingThree();
  const materials = createRoadviewMaterials(THREE);
  const glass = materials.get("glass");
  assert.equal(THREE.resources.length, 1);
  assert.equal(THREE.resources[0].kind, "material");
  assert.strictEqual(materials.get("glass"), glass);
  const concrete = materials.get("concrete");
  const count = THREE.resources.length;
  for (let i = 0; i < 20; i++) {
    assert.strictEqual(materials.get("glass"), glass);
    assert.strictEqual(materials.get("concrete"), concrete);
  }
  assert.equal(THREE.resources.length, count);
  assert.notStrictEqual(glass, concrete);
  materials.dispose();
  assert.ok(THREE.resources.every((resource) => resource.disposals === 1));
});

test("all named palettes produce finite opaque materials and bounded deterministic RGBA textures", () => {
  const THREE = recordingThree(), secondThree = recordingThree();
  const materials = createRoadviewMaterials(THREE), second = createRoadviewMaterials(secondThree);
  for (const name of NAMES) {
    const material = materials.get(name), duplicate = second.get(name);
    assert.equal(material.name, `roadview-${name}`);
    assert.ok(Number.isInteger(material.color) && material.color >= 0 && material.color <= 0xffffff);
    for (const key of ["roughness", "metalness", "opacity"]) {
      assert.ok(Number.isFinite(material[key]) && material[key] >= 0 && material[key] <= 1, `${name}.${key}`);
    }
    assert.equal(material.transparent, false);
    assert.equal(material.opacity, 1);
    for (const key of ["map", "bumpMap"]) {
      const texture = material[key];
      if (!texture) continue;
      const { data, width, height } = texture.image;
      assert.ok(data instanceof Uint8Array);
      assert.equal(data.length, width * height * 4);
      assert.deepEqual(data, duplicate[key].image.data);
      assert.notStrictEqual(texture, duplicate[key]);
      assert.equal(texture.format, THREE.RGBAFormat);
      assert.equal(texture.type, THREE.UnsignedByteType);
      assert.equal(texture.colorSpace, key === "map" ? THREE.SRGBColorSpace : THREE.NoColorSpace);
      assert.equal(texture.wrapS, THREE.RepeatWrapping);
      assert.equal(texture.wrapT, THREE.RepeatWrapping);
      assert.equal(texture.minFilter, THREE.LinearMipmapLinearFilter);
      assert.equal(texture.generateMipmaps, true);
      assert.equal(texture.needsUpdate, true);
      assert.ok(Number.isFinite(texture.repeat.x) && texture.repeat.x > 0);
      assert.ok(Number.isFinite(texture.repeat.y) && texture.repeat.y > 0);
      const levels = new Set();
      for (let i = 0; i < data.length; i += 4) {
        assert.equal(data[i + 3], 255);
        levels.add(data[i]);
        if (key === "bumpMap") {
          assert.equal(data[i], data[i + 1]);
          assert.equal(data[i], data[i + 2]);
        }
      }
      assert.ok(levels.size > 3, `${name}.${key} contains actual surface variation`);
    }
  }
  const textureBytes = THREE.resources.filter((value) => value.kind === "texture")
    .reduce((sum, texture) => sum + texture.image.data.byteLength, 0);
  assert.ok(textureBytes < 1024 * 1024, "all shared raw textures stay below 1 MiB");
  assert.equal(THREE.resources.filter((value) => value.kind === "material").length, NAMES.length);
  assert.notEqual(materials.get("glass").color, materials.get("greenGlass").color);
  assert.equal(materials.get("asphalt").map.repeat.x * 4, 1);
  assert.equal(materials.get("redBrick").map.repeat.y * 0.16, 1);
  materials.dispose();
  materials.dispose();
  second.dispose();
  assert.ok(THREE.resources.every((resource) => resource.disposals === 1));
  assert.throws(() => materials.get("glass"), /정리된/);
});

test("roadside brick keeps four staggered courses at the declared metre scale with grey recessed joints", () => {
  const THREE = recordingThree(), owner = createRoadviewMaterials(THREE);
  const material = owner.get("roadsideBrick"), spec = ROADSIDE_BRICK_SURFACE;
  assert.equal(spec.revision, "red-brick-v1");
  assert.equal(spec.color, "#a6523d");
  assert.deepEqual(spec.tile_m, [0.96, 0.28]);
  assert.deepEqual(spec.brick_pitch_m, [0.24, 0.07]);
  assert.ok(Object.isFrozen(spec) && Object.isFrozen(spec.tile_m) && Object.isFrozen(spec.brick_pitch_m));
  assert.throws(() => { spec.tile_m[0] = 9; }, TypeError);
  assert.equal(material.roughness, 0.97);
  assert.equal(material.bumpScale, 0.003);
  assert.equal(material.metalness, 0);
  assert.equal(material.map.repeat.x, 1 / spec.tile_m[0]);
  assert.equal(material.map.repeat.y, 1 / spec.tile_m[1]);
  const { data, width, height } = material.bumpMap.image;
  assert.ok(width <= 256 && height <= 128);
  const joint = (x, y) => data[(y * width + x) * 4] < 100;
  const starts = (length, check) => Array.from({length}, (_, i) => i)
    .filter(i => check(i) && (i === 0 || !check(i - 1)));
  const row0 = starts(width, x => joint(x, height / 8));
  const row1 = starts(width, x => joint(x, height * 3 / 8));
  assert.deepEqual(row0, [0, width / 4, width / 2, width * 3 / 4]);
  assert.deepEqual(row1, row0.map(x => x + width / 8), "adjacent rows shift by half a brick");
  assert.deepEqual(starts(height, y => joint(width / 16, y)), [0, height / 4, height / 2, height * 3 / 4]);
  const jointPixels = Array.from({length:width}, (_, x) => joint(x, height / 8)).filter(Boolean).length / 4;
  assert.ok(Math.abs(jointPixels / width * spec.tile_m[0] - spec.mortar_width_m) <= spec.tile_m[0] / width);
  const rgb = (x, y) => [...material.map.image.data.slice((y * width + x) * 4, (y * width + x) * 4 + 3)];
  const brick = rgb(width / 16, height / 8), mortar = rgb(0, height / 8);
  assert.ok(brick[0] > brick[1] + 60 && brick[0] > brick[2] + 80, "brick has a red-brown tone");
  assert.ok(mortar.every(channel => channel >= 115 && channel <= 170), "mortar is visibly grey");
  assert.ok(mortar[1] > brick[1] + 35 && mortar[2] > brick[2] + 35, "grey joints contrast with red bricks");
  for (let n = 0; n < 100; n++) assert.strictEqual(owner.get("roadsideBrick"), material);
  assert.equal(THREE.resources.length, 3, "all wall sections share one material and two textures");
  owner.dispose();
  owner.dispose();
  assert.ok(THREE.resources.every(resource => resource.disposals === 1));
});

test("adding roadside brick preserves existing building brick pixels", () => {
  const owner = createRoadviewMaterials(recordingThree());
  const originalColors = {
    paleBrick: "6a043bf5070aefd6ddd74fd19e6aa2f4ec55bd5d9df91cc70424836fea46ef2d",
    redBrick: "aeba3e72c6d5adc2152bc514e2a45af42faf9cdb132c421fa2868fe4bd16cad2",
    roofTile: "e3d083a48a6342a5ecc92fe08687e7e6e10aab0441061d2a946ddcbe4b99a693",
  };
  for (const [name, hash] of Object.entries(originalColors)) {
    const material = owner.get(name);
    assert.equal(createHash("sha256").update(material.map.image.data).digest("hex"), hash, name);
    assert.equal(createHash("sha256").update(material.bumpMap.image.data).digest("hex"),
      "c72f86e0273dc8b46cfb5972f17188d02b53fbff272e88fe35b53bb21f3ce400", name);
  }
  owner.dispose();
});

test("material failure rolls back only new textures, keeps earlier cache valid, and allows retry", () => {
  const THREE = recordingThree();
  const materials = createRoadviewMaterials(THREE);
  const existing = materials.get("white");
  const kept = THREE.resources.slice();
  THREE.failures.materialAt = 2;
  assert.throws(() => materials.get("redBrick"), /synthetic material construction failure/);
  const rolledBack = THREE.resources.slice(kept.length);
  assert.equal(rolledBack.length, 2);
  assert.ok(rolledBack.every((resource) => resource.disposals === 1));
  assert.ok(kept.every((resource) => resource.disposals === 0));
  assert.strictEqual(materials.get("white"), existing);
  const recovered = materials.get("redBrick");
  assert.strictEqual(materials.get("redBrick"), recovered);
  assert.ok(!rolledBack.includes(recovered.map));
  materials.dispose();
  assert.ok(THREE.resources.every((resource) => resource.disposals === 1));
});

test("texture construction and configuration failures release every earlier texture in that get", () => {
  for (const stage of ["textureAt", "repeatAt"]) {
    const THREE = recordingThree();
    const materials = createRoadviewMaterials(THREE);
    const existing = materials.get("glass");
    THREE.failures[stage] = 2;
    assert.throws(() => materials.get("stone"), /synthetic texture/);
    const rolledBack = THREE.resources.filter((value) => value.kind === "texture");
    assert.ok(rolledBack.length > 0);
    assert.ok(rolledBack.every((resource) => resource.disposals === 1));
    assert.strictEqual(materials.get("glass"), existing);
    assert.equal(existing.disposals, 0);
    materials.get("stone");
    materials.dispose();
    assert.ok(THREE.resources.every((resource) => resource.disposals === 1));
  }
});

test("cleanup failures do not prevent later resources from being released or permit a second disposal", () => {
  const THREE = recordingThree();
  const materials = createRoadviewMaterials(THREE);
  NAMES.forEach((name) => materials.get(name));
  THREE.failures.disposeIds.add(THREE.resources.find((value) => value.kind === "texture").id);
  THREE.failures.disposeIds.add(THREE.resources.find((value) => value.kind === "material").id);
  assert.throws(() => materials.dispose(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    return true;
  });
  assert.ok(THREE.resources.every((resource) => resource.disposals === 1));
  assert.doesNotThrow(() => materials.dispose());
  assert.ok(THREE.resources.every((resource) => resource.disposals === 1));
  assert.throws(() => materials.get("stone"), /정리된/);
});

test("failed get retains its original error when rollback also fails and never adopts failed resources", () => {
  const THREE = recordingThree();
  const materials = createRoadviewMaterials(THREE);
  const existing = materials.get("glass");
  THREE.failures.materialAt = 2;
  THREE.failures.disposeIds.add(2);
  assert.throws(() => materials.get("redBrick"), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause.message, "synthetic material construction failure");
    assert.equal(error.errors.length, 2);
    assert.match(error.errors[1].message, /synthetic disposal failure/);
    return true;
  });
  assert.strictEqual(materials.get("glass"), existing);
  assert.equal(existing.disposals, 0);
  assert.ok(THREE.resources.slice(1).every((resource) => resource.disposals === 1));
  materials.get("redBrick");
  materials.dispose();
  assert.ok(THREE.resources.every((resource) => resource.disposals === 1));
});
