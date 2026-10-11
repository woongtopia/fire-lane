import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { getRoofReference } from "./roof-reference.js";
import { getPhotoReference } from "./photo-reference.js";
import { ROADVIEW_IMAGES } from "./roadview-reference.js";

test("지붕선이 확인되지 않은 건물은 높이를 바꾸지 않고 평옥상으로 남긴다", () => {
  const building = { id: "synthetic-unknown-roof", height_m: 6.6,
    polygons: [[[[0, 0], [10, 0], [10, 8], [0, 8], [0, 0]],
      [[3, 3], [3, 5], [5, 5], [5, 3], [3, 3]]]] };
  const before = structuredClone(building);
  const reference = getRoofReference(building, building.polygons[0]);
  assert.equal(reference.kind, "flat");
  assert.equal(reference.status, "FLAT_ROOFTOP_FALLBACK");
  assert.equal(reference.height_m, 6.6);
  assert.equal(reference.rise_m, undefined);
  assert.deepEqual(reference.imageNumbers, []);
  assert.deepEqual(reference.rings, building.polygons[0]);
  reference.rings[1][0][0] += 100;
  assert.deepEqual(building, before);
  for (const height_m of [null, 0, -1, NaN, Infinity]) {
    assert.equal(getRoofReference({ ...building, height_m }, building.polygons[0]), null);
  }
});

test("실제 장면 지붕 참고는 사진 번호·추정 상태를 기록하고 원본 및 보완 높이를 보존한다", () => {
  const site = JSON.parse(readFileSync(new URL("./generated/site.json", import.meta.url), "utf8"));
  const photo = getPhotoReference(site);
  const buildings = [...site.buildings.filter((b) => !photo.replacementSourceIds.includes(b.source_id)), ...photo.buildings];
  const before = structuredClone(buildings);
  const images = new Set(ROADVIEW_IMAGES.map((image) => image.number));
  const pitched = new Set();
  for (const building of buildings) for (const rings of building.polygons) {
    const reference = getRoofReference(building, rings);
    if (building.height_m === null) { assert.equal(reference, null); continue; }
    assert.equal(reference.height_m, building.height_m);
    assert.deepEqual(reference.rings, rings);
    assert.equal(reference.dimensions, "illustrative_not_surveyed");
    if (reference.kind !== "flat") {
      pitched.add(building.source_id);
      assert.equal(reference.status, "PHOTO_ROOF_ESTIMATE");
      assert.ok(reference.rise_m > 0 && Number.isFinite(reference.rise_m));
      assert.ok(reference.imageNumbers.length > 0);
      assert.ok(reference.imageNumbers.every((n) => images.has(n)));
      assert.ok(Math.abs(Math.hypot(...reference.axis) - 1) < 1e-8);
    }
  }
  assert.deepEqual([...pitched].sort((a, b) => a - b), [1587, 5290, 5297, 9493]);
  for (const id of ["building:34488:photo-part-A", "building:34488:photo-part-B", "building:5108", "building:5107"]) {
    const building = buildings.find((b) => b.id === id);
    assert.equal(getRoofReference(building, building.polygons[0]).kind, "flat", "보이지 않는 지붕을 경사로 추정하지 않는다");
  }
  assert.deepEqual(buildings, before);
});
