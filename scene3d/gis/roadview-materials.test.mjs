import assert from "node:assert/strict";
import test from "node:test";
import { createRoadviewMaterials } from "./roadview-materials.js";

const NAMES = ["white", "concrete", "glass", "greenGlass", "darkFrame", "whiteFrame",
  "orange", "yellow", "redBrick", "paleBrick", "metal", "darkBase", "asphalt", "stone",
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
