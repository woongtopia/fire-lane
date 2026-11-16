import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { createSurfaceMaterials, createRoadPaintMaterial, createRoadsideFacadeMaterial,
  SURFACE_APPEARANCE_REVISION, ROAD_SIDE_FACADE_SURFACE } from "./surface-materials.js";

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
  assert.equal(first.textures.length, 8);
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
  assert.equal(bundle.textures.filter((texture) => texture.colorSpace === THREE.SRGBColorSpace).length, 7);
  bundle.dispose();
});

test("one bundle owns all shared resources and releases each only once", () => {
  const THREE = recordingThree();
  const bundle = createSurfaceMaterials(THREE);
  const referencedTextures = new Set([bundle.road.map, bundle.junctionRoad.map, bundle.road.bumpMap, bundle.roof.map,
    ...bundle.walls.map((wall) => wall.map)]);
  assert.deepEqual(referencedTextures, new Set(bundle.textures));
  bundle.dispose();
  bundle.dispose();
  assert.equal(THREE.resources.length, 15);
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

test("road textures contain aggregate and broad weathering without changing their metre scale", () => {
  const bundle = createSurfaceMaterials(recordingThree());
  const { data, width, height } = bundle.road.map.image;
  assert.equal(SURFACE_APPEARANCE_REVISION, "weathered-road-v4-medium-gray-window-facade");
  assert.equal(width, 256); assert.equal(height, 256);
  const patchAverages = [];
  for (let y = 0; y < height; y += 32) {
    for (let x = 0; x < width; x += 32) {
      let sum = 0;
      for (let dy = 0; dy < 32; dy++) for (let dx = 0; dx < 32; dx++) sum += data[((y + dy) * width + x + dx) * 4];
      patchAverages.push(sum / (32 * 32));
    }
  }
  assert.ok(Math.max(...patchAverages) - Math.min(...patchAverages) > 8,
    "weathering must remain visible after nearby grains average out");
  assert.ok(bundle.road.roughness >= 0.95);
  assert.equal(bundle.road.metalness, 0);
  assert.ok(bundle.road.bumpScale > 0 && bundle.road.bumpScale <= 0.02);
  bundle.dispose();
});

test("matte road paint is deterministic, off-white or yellow, faded and chipped without alpha holes", () => {
  for (const edge of [false, true]) {
    const THREE = recordingThree(), first = createRoadPaintMaterial(THREE, edge);
    const second = createRoadPaintMaterial(recordingThree(), edge);
    const { material } = first, pixels = material.map.image.data;
    assert.deepEqual(pixels, second.material.map.image.data);
    assert.equal(material.map.colorSpace, THREE.SRGBColorSpace);
    assert.equal(material.map.repeat.x * 2, 1); assert.equal(material.map.repeat.y * 2, 1);
    assert.equal(material.transparent, false); assert.equal(material.opacity, 1);
    assert.equal(material.toneMapped, true);
    assert.equal(material.metalness, 0); assert.ok(material.roughness >= 0.95);
    const redValues = [], blueValues = [];
    for (let p = 0; p < pixels.length; p += 4) {
      assert.equal(pixels[p + 3], 255);
      for (let c = 0; c < 3; c++) assert.ok(pixels[p + c] < 230, "no pure-white paint pixels");
      redValues.push(pixels[p]); blueValues.push(pixels[p + 2]);
    }
    assert.ok(Math.max(...redValues) - Math.min(...redValues) > 70, "both paint and dark wear remain");
    if (!edge) {
      const sum = (values) => values.reduce((total, value) => total + value, 0);
      assert.ok(sum(redValues) > sum(blueValues) * 1.6, "centre paint retains a yellow hue");
    }
    first.dispose(); first.dispose(); second.dispose();
    assert.ok(THREE.resources.every((resource) => resource.disposals === 1));
  }
});

test("paint construction and disposal failures still release all owned textures once", () => {
  const failed = recordingThree({ failMaterialAt: 1 });
  assert.throws(() => createRoadPaintMaterial(failed, true), /synthetic material failure/);
  assert.equal(failed.resources.length, 1);
  assert.equal(failed.resources[0].disposals, 1);
  const THREE = recordingThree({ failDisposeAt: 2 }), paint = createRoadPaintMaterial(THREE, false);
  assert.throws(paint.dispose, AggregateError);
  assert.ok(THREE.resources.every((resource) => resource.disposals === 1));
  assert.doesNotThrow(paint.dispose);
});

const pixelHash = material => createHash("sha256").update(material.map.image.data).digest("hex");

test("실도로 색은 보관한 중간회색 실험과 같고 교차로·차선·요철은 원래 값을 보존한다", () => {
  const bundle = createSurfaceMaterials(recordingThree());
  const paint = createRoadPaintMaterial(recordingThree(), true);
  // EXP-20261116-01/wall-10m의 실제 road-texture-source/target.rgba 지문이다.
  assert.equal(pixelHash(bundle.road), "56fba3bd7aa67d2ac014532561db594e31724f3ba3ae70c1ce2c2eacc94a736b");
  assert.equal(pixelHash(bundle.junctionRoad), "302c5af9b3c637736fb143af586c4fc2b2fd45e3203b851134d93c6f7f6f6b99");
  assert.notEqual(bundle.road.map.image.data, bundle.junctionRoad.map.image.data);
  assert.equal(bundle.road.bumpMap, bundle.junctionRoad.bumpMap);
  for (const key of ["bumpScale", "roughness", "metalness", "color", "side"]) {
    assert.equal(bundle.road[key], bundle.junctionRoad[key]);
  }
  // 적용 전 dev의 차선·지붕 원형. 도로색 변경이 주변 재질로 번지지 않는다.
  assert.equal(pixelHash(paint.material), "5eabc66e7ea9614fcd69cfa9bd9a9b3f8d818eb598a63b5fd7eb86220c70ee29");
  assert.equal(pixelHash(bundle.roof), "46df47528fdb8aea524f618924243385c0196f26d59cef9141c5ed21c26c19ef");
  bundle.dispose(); paint.dispose();
});

test("공유 창문 외벽은 실험 원형과 기존 건물 무늬를 그대로 사용하고 자원을 한 번만 해제한다", () => {
  const THREE = recordingThree(), facade = createRoadsideFacadeMaterial(THREE);
  const buildings = createSurfaceMaterials(recordingThree());
  // EXP-20261116-01/wall-10m/wall-audit-wall_map.rgba 원형이다.
  assert.equal(pixelHash(facade.material), "c62f4da29f995f20cad57b7c61e858f62aa623c1e6a66cf5e900b2505cf25ad7");
  assert.deepEqual(facade.material.map.image.data, buildings.walls[0].map.image.data);
  assert.deepEqual(ROAD_SIDE_FACADE_SURFACE.tile_m, [2.7, 3.3]);
  assert.equal(facade.material.transparent, false); assert.equal(facade.material.opacity, 1);
  assert.equal(THREE.resources.length, 2);
  facade.dispose(); facade.dispose(); buildings.dispose();
  assert.ok(THREE.resources.every(resource => resource.disposals === 1));
});

test("창문 재질 생성·해제 실패에도 소유한 텍스처를 한 번만 정리한다", () => {
  const failed = recordingThree({ failMaterialAt: 1 });
  assert.throws(() => createRoadsideFacadeMaterial(failed), /synthetic material failure/);
  assert.equal(failed.resources.length, 1);
  assert.equal(failed.resources[0].disposals, 1);
  const THREE = recordingThree({ failDisposeAt: 2 });
  const facade = createRoadsideFacadeMaterial(THREE);
  assert.throws(facade.dispose, AggregateError);
  assert.ok(THREE.resources.every(resource => resource.disposals === 1));
  assert.doesNotThrow(facade.dispose);
});
