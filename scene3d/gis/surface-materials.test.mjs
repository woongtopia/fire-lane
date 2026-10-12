import assert from "node:assert/strict";
import test from "node:test";
import { createSurfaceMaterials } from "./surface-materials.js";

function recordingThree({ failMaterialAt = 0, failDisposeAt = 0 } = {}) {
  const resources = [];
  let materialCount = 0;
  class Resource {
    constructor() { this.disposals = 0; this.number = resources.push(this); }
    dispose() {
      this.disposals++;
      if (this.number === failDisposeAt) throw new Error("synthetic cleanup failure");
    }
  }
  class DataTexture extends Resource {
    constructor(data, width, height, format, type) {
      super();
      this.image = { data, width, height };
      this.format = format;
      this.type = type;
      this.repeat = { set(x, y) { this.x = x; this.y = y; } };
    }
  }
  class MeshStandardMaterial extends Resource {
    constructor(options) {
      if (++materialCount === failMaterialAt) throw new Error("synthetic material failure");
      super();
      Object.assign(this, options);
    }
  }
  return {
    resources, DataTexture, MeshStandardMaterial,
    RGBAFormat: "rgba", UnsignedByteType: "uint8", RepeatWrapping: "repeat",
    SRGBColorSpace: "srgb", NoColorSpace: "linear-data", DoubleSide: "double",
    LinearFilter: "linear", LinearMipmapLinearFilter: "mipmap-linear",
  };
}

test("generic surfaces are deterministic, bounded, opaque, and need no browser or external assets", () => {
  const first = createSurfaceMaterials(recordingThree());
  const second = createSurfaceMaterials(recordingThree());
  assert.equal(first.walls.length, 4);
  assert.equal(first.textures.length, 7);
  const byteCount = first.textures.reduce((sum, texture) => sum + texture.image.data.byteLength, 0);
  assert.ok(byteCount < 2 * 1024 * 1024, "shared raw textures stay below 2 MiB per scene");
  first.textures.forEach((texture, i) => {
    assert.notEqual(texture, second.textures[i]);
    assert.deepEqual(texture.image.data, second.textures[i].image.data);
    const values = new Set();
    for (let p = 0; p < texture.image.data.length; p += 4) {
      values.add(texture.image.data[p]);
      assert.equal(texture.image.data[p + 3], 255);
    }
    assert.ok(values.size > 10, "surface has real tonal detail rather than a single solid color");
  });
  assert.equal(new Set(first.walls.map((wall) => Buffer.from(wall.map.image.data).toString("base64"))).size, 4);
  first.dispose();
  second.dispose();
});

test("metre UVs preserve facade scale and shared textures filter cleanly at map and CCTV distances", () => {
  const THREE = recordingThree();
  const bundle = createSurfaceMaterials(THREE);
  for (const texture of bundle.textures) {
    assert.equal(texture.wrapS, THREE.RepeatWrapping);
    assert.equal(texture.wrapT, THREE.RepeatWrapping);
    assert.equal(texture.minFilter, THREE.LinearMipmapLinearFilter);
    assert.equal(texture.magFilter, THREE.LinearFilter);
    assert.equal(texture.generateMipmaps, true);
    assert.equal(texture.needsUpdate, true);
  }
  assert.equal(bundle.road.map.repeat.x * 4, 1);
  assert.equal(bundle.road.map.repeat.y * 4, 1);
  assert.equal(bundle.roof.map.repeat.x * 6, 1);
  for (const wall of bundle.walls) {
    assert.equal(wall.map.repeat.x * 2.7, 1);
    assert.equal(wall.map.repeat.y * 3.3, 1);
    assert.equal(wall.metalness, 0);
    assert.ok(wall.roughness >= 0.9);
  }
  assert.equal(bundle.road.bumpMap.colorSpace, THREE.NoColorSpace);
  assert.equal(bundle.road.map.colorSpace, THREE.SRGBColorSpace);
  assert.equal(bundle.textures.filter((texture) => texture.colorSpace === THREE.SRGBColorSpace).length, 6);
  bundle.dispose();
});

test("one bundle owns all shared resources and releases each only once", () => {
  const THREE = recordingThree();
  const bundle = createSurfaceMaterials(THREE);
  const referencedTextures = new Set([bundle.road.map, bundle.road.bumpMap, bundle.roof.map,
    ...bundle.walls.map((wall) => wall.map)]);
  assert.deepEqual(referencedTextures, new Set(bundle.textures));
  bundle.dispose();
  bundle.dispose();
  assert.equal(THREE.resources.length, 13);
  assert.ok(THREE.resources.every((resource) => resource.disposals === 1));
});

test("partial material construction failure releases earlier textures and materials", () => {
  const THREE = recordingThree({ failMaterialAt: 4 });
  assert.throws(() => createSurfaceMaterials(THREE), /synthetic material failure/);
  assert.ok(THREE.resources.length > 0);
  assert.ok(THREE.resources.every((resource) => resource.disposals === 1));
});

test("a disposal error does not leave later GPU resources unattempted or permit double disposal", () => {
  const THREE = recordingThree({ failDisposeAt: 2 });
  const bundle = createSurfaceMaterials(THREE);
  assert.throws(() => bundle.dispose(), AggregateError);
  assert.ok(THREE.resources.every((resource) => resource.disposals === 1));
  assert.doesNotThrow(() => bundle.dispose());
  assert.ok(THREE.resources.every((resource) => resource.disposals === 1));
});

test("construction remains identifiable when failure cleanup also throws", () => {
  const THREE = recordingThree({ failMaterialAt: 3, failDisposeAt: 1 });
  assert.throws(() => createSurfaceMaterials(THREE), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.cause.message, "synthetic material failure");
    assert.equal(error.errors[1].errors[0].message, "synthetic cleanup failure");
    return true;
  });
  assert.ok(THREE.resources.every((resource) => resource.disposals === 1));
});
