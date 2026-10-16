import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { getPhotoReference } from "./photo-reference.js";
import { getRoadviewBuildingReference, getRoadviewSiteReference, roadviewFaces, ROADVIEW_IMAGES } from "./roadview-reference.js";

test("사진 면은 링 순서와 무관하게 바깥 방향을 선택하고 내부 구멍은 포함하지 않는다", () => {
  const ring = [[0, 0], [10, 0], [10, 8], [0, 8], [0, 0]];
  for (const input of [ring, ring.toReversed()]) {
    const faces = roadviewFaces(input, ["west", "south"]);
    assert.equal(faces.length, 2);
    assert.ok(faces[0].outward[0] < -0.99);
    assert.ok(faces[1].outward[1] < -0.99);
  }
  const building = { id: "building:5108", height_m: 6.6, polygons: [[ring, [[3, 3], [6, 3], [6, 6], [3, 6], [3, 3]]]] };
  const reference = getRoadviewBuildingReference(building);
  assert.equal(reference.faces.length, 2);
  assert.ok(reference.faces.every(({ a, b }) => a[0] === 10 && b[0] === 10 || a[1] === 0 && b[1] === 0));
});

test("현재 사진 대응 8동만 외관을 받고 원본 좌표·대장 높이·사진 근거를 보존한다", () => {
  const site = JSON.parse(readFileSync(new URL("./generated/site.json", import.meta.url), "utf8"));
  const before = JSON.stringify(site);
  const buildings = [...site.buildings, ...getPhotoReference(site).buildings];
  const refs = buildings.map(getRoadviewBuildingReference).filter(Boolean);
  assert.equal(refs.length, 8);
  const imageNumbers = new Set(ROADVIEW_IMAGES.map(({ number }) => number));
  for (const ref of refs) {
    assert.ok(ref.faces.length > 0);
    assert.equal(ref.status, "PHOTO_APPEARANCE_ESTIMATE");
    assert.ok(ref.imageNumbers.every((n) => imageNumbers.has(n)));
    for (const face of ref.faces) {
      assert.ok([...face.a, ...face.b, ...face.outward].every(Number.isFinite));
      assert.ok(Math.abs(Math.hypot(...face.outward) - 1) < 1e-9);
    }
  }
  assert.equal(getRoadviewBuildingReference(site.buildings.find((b) => b.source_id === 34488)), null);
  assert.equal(JSON.stringify(site), before);
  const source = buildings.find((b) => b.source_id === 5108);
  getRoadviewBuildingReference(source).faces[0].a[0] = 1000;
  assert.equal(JSON.stringify(site), before);
  assert.notEqual(getRoadviewBuildingReference(source).faces[0].a[0], 1000);
});

test("삭제한 교회 주변 울타리·포장·도로변 담장은 생성 입력에 포함하지 않는다", () => {
  const a = getRoadviewSiteReference(), b = getRoadviewSiteReference();
  assert.equal(a.status, "PHOTO_APPEARANCE_ESTIMATE");
  assert.deepEqual(a.fences, []);
  assert.deepEqual(a.paving, []);
  assert.equal(a.walls, undefined);
  a.fences.push({ label: "사본 변경 시험" });
  a.paving.push({ label: "사본 변경 시험" });
  a.imageNumbers.push(100);
  assert.deepEqual(b, getRoadviewSiteReference());
});
