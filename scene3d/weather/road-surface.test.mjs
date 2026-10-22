import assert from "node:assert/strict";
import test from "node:test";
import { buildRoadSurfaceGeometry, clipSurfacePatch, createRoadSurfaceWeather } from "./road-surface.js";
import { SURFACE_PARAMETERS as P } from "./surface-spec.js";

const rectangle = (left, bottom, right, top) => [
  [[left, bottom, 0.005], [right, bottom, 0.005], [right, top, 0.005]],
  [[left, bottom, 0.005], [right, top, 0.005], [left, top, 0.005]],
];
const road = () => ({ triangles: rectangle(-2, 0, 2, 40),
  boundaries: [{ id: "road", widthM: 4, segments: [[[-2, 0], [-2, 40]], [[2, 40], [2, 0]]] }],
  paths: [{ id: "road", widthM: 4, points: [[0, 0], [0, 40]] }] });
const area = ({ positions }) => {
  let total = 0;
  for (let i = 0; i < positions.length; i += 9) total += Math.abs(
    (positions[i + 3] - positions[i]) * (positions[i + 8] - positions[i + 2])
    - (positions[i + 5] - positions[i + 2]) * (positions[i + 6] - positions[i])) / 2;
  return total;
};
const points = ({ positions }) => Array.from({ length: positions.length / 3 }, (_, i) => [positions[i * 3], -positions[i * 3 + 2]]);
const weather = (mode, strength) => ({ mode, strength, seed: 82917 });

test("snow starts at exposed sides and monotonically grows inward without changing inputs", () => {
  const input = road(), before = JSON.stringify(input);
  const low = buildRoadSurfaceGeometry(input, weather("snow", 0.1));
  const mid = buildRoadSurfaceGeometry(input, weather("snow", 0.5));
  const high = buildRoadSurfaceGeometry(input, weather("snow", 1));
  assert.ok(low.positions.length > 0);
  assert.ok(points(low).every(([x]) => Math.abs(x) > 1.8), "weak snowfall stays at both road edges");
  assert.ok(Math.min(...points(high).map(([x]) => Math.abs(x))) < 0.7, "strong snow reaches toward center");
  assert.ok(area(low) < area(mid) && area(mid) < area(high));
  for (const result of [low, mid, high]) {
    assert.ok(points(result).every(([x, y]) => x >= -2 - 1e-6 && x <= 2 + 1e-6 && y >= -1e-6 && y <= 40 + 1e-6));
  }
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(buildRoadSurfaceGeometry(input, weather("snow", 1)), high);
});

test("puddles keep seeded positions and grow at higher intensity rather than rerolling", () => {
  const input = road();
  const low = buildRoadSurfaceGeometry(input, weather("rain", 0.1));
  const high = buildRoadSurfaceGeometry(input, weather("rain", 1));
  assert.ok(low.stats.patches >= 2);
  assert.deepEqual(low.centers, high.centers);
  assert.ok(area(high) > area(low) * 3);
  assert.deepEqual(buildRoadSurfaceGeometry(input, weather("rain", 1)), high);
  assert.notDeepEqual(buildRoadSurfaceGeometry(input, { ...weather("rain", 1), seed: 19 }).centers, high.centers);
  assert.ok(points(high).every(([x, y]) => x >= -2 - 1e-6 && x <= 2 + 1e-6 && y >= -1e-6 && y <= 40 + 1e-6));
  assert.equal(high.colors.length, high.positions.length / 3 * 4);
  assert.equal(high.details.length, high.positions.length / 3 * 4);
  const radii = Array.from({ length: high.details.length / 4 }, (_, i) => {
    const [x, y, phase] = high.details.slice(i * 4, i * 4 + 3);
    return Math.hypot(x, y) / (1 + P.puddle_outline_wobble * Math.sin(Math.atan2(y, x) * P.puddle_outline_lobes + phase));
  });
  assert.ok(radii.some((radius) => radius > 1.05), "damp asphalt rim surrounds the original water outline");
  assert.ok(radii.some((radius) => radius < P.puddle_inner_radius_fraction), "water interior is retained");
  assert.ok(radii.every((radius) => radius <= P.puddle_wet_outer_scale + 0.015), "wet rim is bounded");
});

test("snow banks have bounded visual relief and continuous coordinates for irregular melted edges", () => {
  const result = buildRoadSurfaceGeometry(road(), weather("snow", 0.5));
  const heights = result.positions.filter((_, i) => i % 3 === 1);
  assert.ok(Math.max(...heights) - Math.min(...heights) > 0.025, "snow is raised above its thin melted boundary");
  assert.ok(heights.every((value) => value >= 0.005 + P.visual_elevation_m - 1e-7
    && value <= 0.005 + P.visual_elevation_m + P.snow_bank_height_m));
  assert.equal(result.details.length, result.positions.length / 3 * 4);
  const across = result.details.filter((_, i) => i % 4 === 1);
  assert.ok(across.some((value) => Math.abs(value) > 0.95));
  assert.ok(across.some((value) => Math.abs(Math.abs(value) - P.snow_bank_ridge_fraction) < 1e-7));
  assert.ok(result.details.every(Number.isFinite));
  // The visual bank remains one merged mesh, rather than a separate object per snow lump.
  assert.ok(result.stats.triangles < 500);
});

test("triangles preserve holes and disconnected roads even when a surface patch covers them", () => {
  // Two strips with a three-metre empty gap, supplied as already triangulated GIS.
  const input = { triangles: [...rectangle(-3, 0, -1.5, 4), ...rectangle(1.5, 0, 3, 4)],
    boundaries: [{ id: "outer", widthM: 20, segments: [[[-3, 0], [-3, 4]], [[3, 4], [3, 0]]] }], paths: [] };
  const output = buildRoadSurfaceGeometry(input, weather("snow", 1));
  assert.ok(output.positions.length);
  for (let i = 0; i < output.positions.length; i += 9) {
    const xs = [output.positions[i], output.positions[i + 3], output.positions[i + 6]];
    assert.ok(xs.every((x) => x <= -1.5 + 1e-6) || xs.every((x) => x >= 1.5 - 1e-6), "no triangle bridges the hole");
  }
});

test("clip supports either GIS triangle winding and excludes wholly outside patches", () => {
  const polygon = [[-1, -1], [3, -1], [3, 3], [-1, 3]], triangle = [[0, 0], [2, 0], [0, 2]];
  const area2 = (points) => Math.abs(points.reduce((sum, p, i) => {
    const q = points[(i + 1) % points.length]; return sum + p[0] * q[1] - p[1] * q[0];
  }, 0)) / 2;
  assert.equal(area2(clipSurfacePatch(polygon, triangle)), 2);
  assert.equal(area2(clipSurfacePatch(polygon, triangle.toReversed())), 2);
  assert.deepEqual(clipSurfacePatch([[5, 5], [6, 5], [5, 6]], triangle), []);
});

test("dry modes and zero intensity emit no surface, invalid input rejects", () => {
  for (const mode of ["clear", "overcast", "fog", "rain", "snow"]) {
    const output = buildRoadSurfaceGeometry(road(), weather(mode, ["rain", "snow"].includes(mode) ? 0 : 1));
    assert.equal(output.positions.length, 0);
  }
  for (const strength of [-1, 1.1, NaN, Infinity, "0.5"]) assert.throws(() => buildRoadSurfaceGeometry(road(), weather("snow", strength)));
});

function fixture() {
  const resources = [], failures = { material: false };
  class Resource {
    constructor() { this.disposals = 0; resources.push(this); }
    dispose() { this.disposals++; }
  }
  class BufferAttribute {
    constructor(array, itemSize) { this.array = array; this.itemSize = itemSize; this.count = array.length / itemSize; }
    getX(i) { return this.array[i * this.itemSize]; }
    getY(i) { return this.array[i * this.itemSize + 1]; }
    getZ(i) { return this.array[i * this.itemSize + 2]; }
  }
  class BufferGeometry extends Resource {
    constructor() { super(); this.attributes = {}; }
    setAttribute(name, attribute) { this.attributes[name] = attribute; }
    getAttribute(name) { return this.attributes[name]; }
    getIndex() { return null; }
    computeVertexNormals() {}
    computeBoundingSphere() {}
  }
  class DataTexture extends Resource {}
  class MeshStandardMaterial extends Resource {
    constructor(properties) { if (failures.material) throw new Error("material failure"); super(); Object.assign(this, properties); }
  }
  class Mesh {
    constructor(geometry, material) { this.geometry = geometry; this.material = material; this.userData = {}; this.visible = true; }
    removeFromParent() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); this.parent = null; }
    updateMatrixWorld() { this.matrixUpdated = true; }
  }
  const input = road(), geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(new Float32Array(input.triangles.flatMap((triangle) => triangle.flatMap(([x, north, y]) => [x, y, -north]))), 3));
  const roadMesh = new Mesh(geometry, {});
  roadMesh.userData = { role: "gis_min_width_band" };
  const group = { children: [roadMesh], userData: { roadBoundarySegments: input.boundaries },
    traverse(visit) { this.children.forEach(visit); }, add(mesh) { this.children.push(mesh); mesh.parent = this; } };
  return { THREE: { BufferAttribute, BufferGeometry, DataTexture, MeshStandardMaterial, Mesh }, group, roadMesh, resources, failures };
}

test("one merged surface owns new resources and hides on clear, preserving original GIS", () => {
  const f = fixture(), original = f.roadMesh.geometry, controller = createRoadSurfaceWeather(f.THREE, f);
  controller.set(weather("snow", 0.5));
  assert.equal(f.group.children.length, 2);
  const overlay = f.group.children[1];
  assert.equal(overlay.userData.weatherSurface, true);
  assert.equal(overlay.matrixUpdated, true);
  controller.restore();
  assert.deepEqual(f.group.children, [f.roadMesh]);
  assert.equal(overlay.geometry.disposals, 1);
  assert.equal(overlay.material.disposals, 1);
  assert.equal(overlay.material.map.disposals, 1);
  assert.equal(original.disposals, 0);
  controller.set(weather("snow", 1));
  controller.set(weather("clear", 0));
  assert.deepEqual(f.group.children, [f.roadMesh]);
  controller.dispose(); controller.dispose();
  assert.throws(() => controller.set(weather("snow", 1)), /정리/);
});

test("hidden source road is never drawn and failed allocation preserves previous overlay", () => {
  const f = fixture(), controller = createRoadSurfaceWeather(f.THREE, f);
  controller.set(weather("snow", 0.5));
  const prior = f.group.children[1];
  f.failures.material = true;
  assert.throws(() => controller.set(weather("snow", 1)), /material failure/);
  assert.equal(f.group.children[1], prior);
  assert.equal(prior.geometry.disposals, 0);
  assert.equal(f.resources.at(-1).disposals, 1, "failed attempt texture was released");
  assert.equal(f.resources.at(-2).disposals, 1, "failed attempt geometry was released");
  f.failures.material = false;
  f.roadMesh.visible = false;
  controller.set(weather("snow", 1));
  assert.deepEqual(f.group.children, [f.roadMesh]);
  controller.dispose();
});

test("unchanged weather and particle phase reuse the merged geometry", () => {
  const f = fixture(), controller = createRoadSurfaceWeather(f.THREE, f);
  const first = controller.set(weather("snow", 0.5)), count = f.resources.length;
  assert.equal(controller.set({ ...weather("snow", 0.5), phase_s: 45 }), first);
  assert.equal(f.resources.length, count);
  const material = f.group.children.at(-1).material;
  const shader = { uniforms: {}, vertexShader: "#include <common>\n#include <begin_vertex>",
    fragmentShader: "#include <common>\n#include <color_fragment>\n#include <roughnessmap_fragment>\n#include <normal_fragment_maps>" };
  material.onBeforeCompile(shader);
  assert.equal(shader.uniforms.weatherSurfacePhase.value, 45);
  controller.updatePhase(3.25);
  assert.equal(shader.uniforms.weatherSurfacePhase.value, 3.25);
  assert.equal(f.resources.length, count);
  for (const invalid of [-1, Infinity, NaN, "4"]) assert.throws(() => controller.updatePhase(invalid));
  assert.equal(shader.uniforms.weatherSurfacePhase.value, 3.25, "bad phase leaves existing detail untouched");
  controller.dispose();
});

test("indexed GIS roads and existing EN centerlines produce clipped rain patches", () => {
  const f = fixture(), { BufferAttribute, BufferGeometry, Mesh } = f.THREE;
  f.roadMesh.geometry.setAttribute("position", new BufferAttribute(new Float32Array([
    -2, 0.005, 0, 2, 0.005, 0, 2, 0.005, -40, -2, 0.005, -40,
  ]), 3));
  const index = new BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1);
  f.roadMesh.geometry.getIndex = () => index;
  const pathGeometry = new BufferGeometry();
  pathGeometry.setAttribute("position", new BufferAttribute(new Float32Array([0, 0.06, 0, 0, 0.06, -40]), 3));
  const path = new Mesh(pathGeometry, {});
  path.userData = { role: "gis_road_centerline", id: "road", widthM: 4 };
  path.visible = false; // Realistic mode hides the line, but it remains the fixed location reference.
  f.group.add(path);
  const controller = createRoadSurfaceWeather(f.THREE, f), result = controller.set(weather("rain", 1));
  assert.equal(result.roadTriangles, 2);
  assert.ok(result.centers.length >= 2);
  assert.ok(result.centers.every(([east, north]) => Math.abs(east) < 2 && north > 0 && north < 40));
  assert.equal(f.group.children.at(-1).userData.mode, "rain");
  assert.equal(f.group.children.at(-1).geometry.getAttribute("color").itemSize, 4);
  assert.equal(f.group.children.at(-1).material.transparent, true);
  assert.equal(f.group.children.at(-1).material.depthWrite, false);
  assert.equal(f.group.children.at(-1).material.emissiveIntensity, 0.15);
  const overlay = f.group.children.at(-1), count = f.resources.length;
  assert.equal(overlay.geometry.getAttribute("weatherDetail").itemSize, 4);
  const compile = () => {
    const shader = { uniforms: {}, vertexShader: "#include <common>\n#include <begin_vertex>",
      fragmentShader: "#include <common>\n#include <color_fragment>\n#include <roughnessmap_fragment>\n#include <normal_fragment_maps>" };
    overlay.material.onBeforeCompile(shader);
    return shader;
  };
  const mainShader = compile(), captureShader = compile();
  controller.updatePhase(2.5);
  assert.equal(mainShader.uniforms.weatherSurfacePhase, captureShader.uniforms.weatherSurfacePhase,
    "main and isolated capture renderer share the same frozen ripple phase");
  assert.equal(captureShader.uniforms.weatherSurfacePhase.value, 2.5);
  assert.equal(f.resources.length, count, "ripple motion allocates neither geometry nor textures");
  controller.dispose();
  assert.equal(pathGeometry.disposals, 0);
});

test("cleanup attempts every resource and failed replacement reattaches previous CPU-backed surface", () => {
  const f = fixture(), controller = createRoadSurfaceWeather(f.THREE, f);
  controller.set(weather("snow", 0.5));
  const original = f.group.children[1], disposeGeometry = original.geometry.dispose.bind(original.geometry);
  original.geometry.dispose = () => { disposeGeometry(); throw new Error("cleanup failed"); };
  assert.throws(() => controller.set(weather("snow", 1)), /정리/);
  assert.equal(f.group.children.length, 2);
  assert.equal(f.group.children[1], original);
  assert.equal(original.material.disposals, 1);
  assert.equal(original.material.map.disposals, 1);
  original.geometry.dispose = disposeGeometry;
  controller.dispose();
});
