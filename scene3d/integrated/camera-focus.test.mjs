import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../vehicles/playground/main.js", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const start = source.indexOf("const picker=bindCameraPicker(");
const end = source.indexOf("\n    cleanups.push(()=>picker.dispose());", start);
assert.ok(start >= 0 && end > start, "실제 통합 화면의 CCTV 선택 연결을 실행한다");

function fixture(afterSelect = () => {}) {
  // 합성 설정이다. 관찰 화면 이동이 CCTV의 위치·방향·촬영 설정을 바꾸면 안 된다.
  const cameras = [{ id: "synthetic-camera", position: [3, 7], config: { focal_length_mm: 2.8 } }];
  const directions = [{ id: "synthetic-camera:north", heading_deg: 0 },
    { id: "synthetic-camera:east", heading_deg: 90 }];
  const roadSites = new Map([[cameras[0].id, { trial_position: [12, -18], directions }]]);
  const original = structuredClone({ cameras, roadSites: [...roadSites] });
  const calls = [];
  let onSelect;
  const context = {
    cameras, roadSites, failed: false, disposed: false,
    $: (id) => ({ id }),
    bindCameraPicker(options) { onSelect = options.onSelect; return {}; },
    selectCamera(id) { calls.push({ kind: "select", id }); afterSelect(context); },
    view: { focus(position, span, options) {
      calls.push({ kind: "focus", position: [...position], span, options: structuredClone(options) });
    } },
  };
  runInNewContext(source.slice(start, end), context);
  return {
    calls, context,
    select: (focusSite, directionIndex = 0) => onSelect({ siteId: cameras[0].id, direction: directions[directionIndex] }, { focusSite }),
    assertUnchanged: () => assert.deepEqual({ cameras, roadSites: [...roadSites] }, original),
  };
}

test("CCTV 지점 선택은 미리보기를 선택한 뒤 관찰 각도를 보존해 해당 지점으로 이동한다", () => {
  const f = fixture();
  f.select(true);
  assert.deepEqual(f.calls, [
    { kind: "select", id: "synthetic-camera:north" },
    { kind: "focus", position: [12, -18], span: 45, options: { preserveAngle: true } },
  ]);
  f.assertUnchanged();
});

test("CCTV 방향만 선택하면 미리보기만 바꾸고 관찰 시점은 이동하지 않는다", () => {
  const f = fixture();
  f.select(false, 1);
  assert.deepEqual(f.calls, [{ kind: "select", id: "synthetic-camera:east" }]);
  f.assertUnchanged();
});

test("CCTV 선택 전이나 선택 중 실패·종료된 화면에는 focus를 호출하지 않는다", () => {
  for (const flag of ["failed", "disposed"]) for (const timing of ["before", "during"]) {
    const f = fixture((context) => { if (timing === "during") context[flag] = true; });
    if (timing === "before") f.context[flag] = true;
    f.select(true);
    assert.equal(f.calls.some((call) => call.kind === "focus"), false, `${flag}: ${timing}`);
    f.assertUnchanged();
  }
});
