import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";

const here = fileURLToPath(new URL(".", import.meta.url));
const snapshot = process.env.FIRELANE_FACADE_SNAPSHOT
  ?? "C:/Users/aica_/AppData/Local/Temp/firelane-facade-20261112-dev";
const source = async path => readFile(path, "utf8");
const dataUrl = text => `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;
const originalSurface = await source(resolve(snapshot, "scene3d/gis/surface-materials.js"));
const overrideSurface = await source(resolve(here, "overrides/scene3d/gis/surface-materials.js"));
const surfaceUrl = dataUrl(overrideSurface);
const surface = await import(surfaceUrl);
const baselineSurface = await import(dataUrl(originalSurface));
const ground = pathToFileURL(resolve(snapshot, "scene3d/view/ground-frame.js")).href;
const candidateSource = (await source(resolve(here, "overrides/scene3d/gis/roadside-walls.js")))
  .replace('"../view/ground-frame.js"', JSON.stringify(ground))
  .replace('"./surface-materials.js"', JSON.stringify(surfaceUrl));
const candidate = await import(dataUrl(candidateSource));
const baseline = await import(pathToFileURL(resolve(snapshot, "scene3d/gis/roadside-walls.js")).href);
const { buildRoadBoundarySegments } = await import(pathToFileURL(resolve(snapshot, "scene3d/gis/road-boundaries.js")).href);

function fixture(boundaries = [], { failAt, disposeFailure } = {}) {
  const resources = [];
  class Resource {
    constructor(kind) { this.kind = kind; this.disposals = 0; resources.push(this); }
    dispose() { this.disposals++; if (this.kind === disposeFailure) throw Error(`dispose ${this.kind}`); }
  }
  class BufferGeometry extends Resource {
    constructor() { super("geometry"); this.attributes = {}; }
    setAttribute(name, value) { this.attributes[name] = value; return this; }
    getAttribute(name) { return this.attributes[name]; }
    computeVertexNormals() { if (failAt === "normals") throw Error("normals"); }
    computeBoundingSphere() {}
  }
  class BufferAttribute { constructor(array, itemSize) { Object.assign(this, { array, itemSize, count: array.length / itemSize }); } }
  class DataTexture extends Resource {
    constructor(data, width, height) {
      if (failAt === "texture") throw Error("texture");
      super("texture"); this.image = { data, width, height };
      this.repeat = { set(x, y) { this.x = x; this.y = y; } };
    }
  }
  class MeshStandardMaterial extends Resource {
    constructor(options) {
      if (failAt === "material") throw Error("material");
      super("material"); Object.assign(this, options);
    }
  }
  class Mesh { constructor(geometry, material) { Object.assign(this, { geometry, material, userData: {} }); } }
  const original = { unchanged: true };
  const group = { children: [original], userData: { roadBoundarySegments: boundaries },
    add(mesh) { this.children.push(mesh); if (failAt === "add") throw Error("add"); },
    remove(mesh) { this.children = this.children.filter(value => value !== mesh); } };
  return { THREE: { BufferGeometry, BufferAttribute, DataTexture, MeshStandardMaterial, Mesh,
    DoubleSide: "double", RGBAFormat: "rgba", UnsignedByteType: "byte", RepeatWrapping: "repeat",
    SRGBColorSpace: "srgb", NoColorSpace: "data", LinearFilter: "linear", LinearMipmapLinearFilter: "mipmap-linear" },
    resources, group, original };
}
const boundary = (segments, overrides = {}) => ({ widthM: 4, widthStatus: "GIS_DERIVED_MIN_WIDTH", segments, ...overrides });
const road = (id, [l,b,r,t], points, width) => ({ id, points,
  width_display: { status: "GIS_DERIVED_MIN_WIDTH", width_m: width,
    polygons: [[[[l,b],[r,b],[r,t],[l,t]]]] } });

test("the existing facade pixels are reused exactly and existing factories stay unchanged", () => {
  assert.ok(overrideSurface.startsWith(originalSurface), "Existing road/building/paint source is untouched; only an export is appended");
  const a = fixture(), b = fixture(), c = fixture();
  const original = baselineSurface.createSurfaceMaterials(a.THREE);
  const first = surface.createRoadsideFacadeMaterial(b.THREE);
  const second = surface.createRoadsideFacadeMaterial(c.THREE);
  assert.deepEqual(first.material.map.image.data, original.walls[0].map.image.data);
  assert.deepEqual(first.material.map.image.data, second.material.map.image.data);
  assert.deepEqual([first.material.map.image.width, first.material.map.image.height], [256, 256]);
  assert.equal(first.material.map.repeat.x, 1 / 2.7);
  assert.equal(first.material.map.repeat.y, 1 / 3.3);
  assert.ok(first.material.map.image.data.every((v, i) => i % 4 !== 3 || v === 255));
  assert.equal(first.material.transparent, false); assert.equal(first.material.opacity, 1);
  assert.equal(first.material.side, "double"); assert.equal(first.material.bumpMap, undefined);
  assert.equal(first.material.roughness, original.walls[0].roughness);
  assert.equal(b.resources.length, 2, "Exactly one material and one texture");
  original.dispose(); first.dispose(); first.dispose(); second.dispose();
  assert.ok([...a.resources, ...b.resources, ...c.resources].every(r => r.disposals === 1));
});

test("positions, metre UVs, junction openings, 6m rule and shadows match the brick original", () => {
  const junction = buildRoadBoundarySegments([
    road("east", [-10,-3,10,3], [[-10,0],[10,0]], 6),
    road("north", [-2,-10,2,10], [[0,-10],[0,10]], 4),
  ]);
  const boundaries = [...junction, boundary([[[0,0],[3,4]], [[3,4],[6,8]], [[2,2],[2,2]]]),
    boundary([[[20,0],[25,0]]], { widthM: 5.999 }), boundary([[[30,0],[35,0]]], { widthM: 6 }),
    boundary([[[40,0],[45,0]]], { widthM: null })];
  const unchanged = structuredClone(boundaries), a = fixture(boundaries), b = fixture(boundaries);
  const old = baseline.createRoadsideWalls(a.THREE, a.group), next = candidate.createRoadsideWalls(b.THREE, b.group);
  for (const key of ["position", "uv"]) {
    const before = old.mesh.geometry.getAttribute(key), after = next.mesh.geometry.getAttribute(key);
    assert.equal(after.itemSize, before.itemSize); assert.equal(after.count, before.count);
    assert.deepEqual(Buffer.from(after.array.buffer), Buffer.from(before.array.buffer), `${key} Float32 bytes`);
  }
  for (const key of ["height_m", "road_width_lt_m", "road_width_basis", "thickness_m", "geometry", "basis", "segment_count", "role"])
    assert.deepEqual(next.mesh.userData[key], old.mesh.userData[key], key);
  assert.equal(next.mesh.castShadow, old.mesh.castShadow);
  assert.equal(next.mesh.receiveShadow, old.mesh.receiveShadow);
  assert.equal(next.mesh.userData.surface.revision, "cream-window-facade-v1");
  assert.equal(next.mesh.userData.surface.geometry_changed, false);
  assert.deepEqual(boundaries, unchanged);
  assert.deepEqual(b.resources.map(r => r.kind).sort(), ["geometry", "material", "texture"]);
  old.dispose(); next.dispose(); next.dispose();
  assert.deepEqual(b.group.children, [b.original]);
  assert.ok(b.resources.every(r => r.disposals === 1));
});

test("empty/invalid input and failure cleanup preserve the scene and release all allocated resources", () => {
  const segments = [boundary([[[0,0],[2,0]]])];
  for (const failAt of ["normals", "texture", "material", "add"]) {
    const f = fixture(segments, { failAt });
    assert.throws(() => candidate.createRoadsideWalls(f.THREE, f.group), new RegExp(failAt));
    assert.deepEqual(f.group.children, [f.original]);
    assert.ok(f.resources.every(r => r.disposals === 1), failAt);
  }
  for (const kind of ["geometry", "material", "texture"]) {
    const f = fixture(segments, { disposeFailure: kind });
    const layer = candidate.createRoadsideWalls(f.THREE, f.group);
    assert.throws(() => layer.dispose(), /정리/); layer.dispose();
    assert.ok(f.resources.every(r => r.disposals === 1));
    assert.deepEqual(f.group.children, [f.original]);
  }
  const empty = fixture([]), layer = candidate.createRoadsideWalls(empty.THREE, empty.group);
  assert.equal(layer.mesh, null); assert.equal(empty.resources.length, 0); layer.dispose();
  const invalid = fixture([boundary([[[0,0],[NaN,1]]])]);
  assert.throws(() => candidate.createRoadsideWalls(invalid.THREE, invalid.group), /유한/);
  assert.equal(invalid.resources.length, 0);
});
