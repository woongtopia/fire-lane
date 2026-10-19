// 장애 버튼의 합성 상태와 화면 효과만 검사한다. 실제 CCTV 고장·AI 결과는 아니다.
import test from "node:test";
import assert from "node:assert/strict";
import { createCctvFaultSimulation, describeCctvFault, CCTV_FAULT_MODES, drawLensObscuration,
  LENS_OBSCURATION_REGIONS, LENS_OBSCURATION_OPAQUE_RADIUS } from "./fault-simulation.js";

test("정상 화면도 실제 장비 정상·분석 완료·통행 가능 판정을 만들지 않는다", () => {
  const faults = createCctvFaultSimulation();
  const status = faults.get("site-a", "direction-1");
  assert.equal(status.site_id, "site-a");
  assert.equal(status.direction_id, "direction-1");
  assert.equal(status.mode, CCTV_FAULT_MODES.NORMAL);
  assert.equal(status.warning, false);
  assert.equal(status.image_available, true);
  assert.equal(status.analysis_input_usable, true);
  assert.equal(status.source_kind, "SIMULATION");
  assert.equal(status.is_mock, true);
  assert.equal(status.is_actual_failure, false);
  assert.equal(status.analysis_status, "NOT_RUN");
  assert.equal(status.passability, null);
  assert.match(status.reason, /AI 분석은 실행하지 않았습니다/);
  assert.doesNotMatch(status.reason, /모의|가정/);
  assert.deepEqual(faults.snapshot(), []);
});

test("같은 지점의 방향별 고장·이물질 상태를 독립적으로 구분한다", () => {
  const faults = createCctvFaultSimulation();
  const offline = faults.set("site-a", "direction-1", "camera_offline");
  const dirty = faults.set("site-a", "direction-2", "lens_obscured");
  assert.equal(offline.image_available, false);
  assert.equal(dirty.image_available, true);
  assert.equal(offline.reason_code, "SIMULATED_CAMERA_OFFLINE");
  assert.equal(dirty.reason_code, "SIMULATED_LENS_OBSCURED");
  assert.match(offline.reason, /입력 영상이 없어/);
  assert.match(dirty.reason, /렌즈 이물질로 화면이 가려져/);
  for (const status of [offline, dirty]) {
    assert.equal(status.warning, true);
    assert.equal(status.analysis_input_usable, false);
    assert.equal(status.analysis_status, "NOT_RUN");
    assert.equal(status.passability, null, "인식 불가를 도로 차단으로 바꾸지 않는다");
    assert.equal(status.is_mock, true);
    assert.equal(status.is_actual_failure, false);
    assert.doesNotMatch(status.reason, /모의|가정/);
  }
  assert.equal(faults.get("site-a", "direction-1").mode, "camera_offline");
  assert.equal(faults.get("site-a", "direction-2").mode, "lens_obscured");
  assert.equal(faults.get("site-a", "direction-3").warning, false);
  assert.equal(faults.get("site-b", "direction-1").warning, false);
  assert.deepEqual(faults.snapshot().map((status) => [status.site_id, status.direction_id]),
    [["site-a", "direction-1"], ["site-a", "direction-2"]]);
});

test("복구는 해당 방향만 지우고 같은 지점의 다른 방향과 다른 지점 상태를 보존한다", () => {
  const faults = createCctvFaultSimulation();
  faults.set("site-a", "direction-1", "camera_offline");
  faults.set("site-a", "direction-2", "lens_obscured");
  faults.set("site-b", "direction-1", "lens_obscured");
  const restored = faults.clear("site-a", "direction-1");
  assert.equal(restored.mode, "normal");
  assert.equal(restored.warning, false);
  assert.equal(restored.reason_code, "NO_SIMULATED_FAULT");
  assert.equal(restored.analysis_status, "NOT_RUN");
  assert.equal(restored.passability, null);
  assert.equal(faults.get("site-a", "direction-2").mode, "lens_obscured");
  assert.equal(faults.get("site-b", "direction-1").mode, "lens_obscured");
  assert.deepEqual(faults.snapshot().map((status) => [status.site_id, status.direction_id]),
    [["site-a", "direction-2"], ["site-b", "direction-1"]]);
  faults.set("site-a", "direction-2", "normal");
  assert.deepEqual(faults.snapshot().map((status) => status.site_id), ["site-b"]);
  faults.clear("site-b", "direction-1");
  assert.deepEqual(faults.snapshot(), []);
});

test("조회·스냅샷은 외부 수정으로 상태가 바뀌지 않고 이전 스냅샷도 유지한다", () => {
  const faults = createCctvFaultSimulation();
  const before = faults.set("site-a", "direction-1", "camera_offline");
  const snapshot = faults.snapshot();
  assert.throws(() => { before.mode = "normal"; }, TypeError);
  assert.throws(() => { before.direction_id = "direction-2"; }, TypeError);
  assert.throws(() => { snapshot[0].reason = "통행 가능"; }, TypeError);
  assert.throws(() => { snapshot.push({}); }, TypeError);
  faults.set("site-a", "direction-1", "lens_obscured");
  assert.equal(snapshot[0].mode, "camera_offline");
  assert.equal(faults.get("site-a", "direction-1").mode, "lens_obscured");
  assert.notEqual(faults.get("site-a", "direction-1"), faults.get("site-a", "direction-1"));
});

test("유효하지 않은 지점·방향·모드는 기존 장애 상태를 건드리지 않는다", () => {
  const faults = createCctvFaultSimulation();
  faults.set("site-a", "direction-1", "camera_offline");
  const before = faults.snapshot();
  for (const siteId of [undefined, null, 1, "", " ", " site-a", "site-a "]) {
    assert.throws(() => faults.get(siteId, "direction-1"), TypeError);
    assert.throws(() => faults.set(siteId, "direction-1", "normal"), TypeError);
    assert.throws(() => faults.clear(siteId, "direction-1"), TypeError);
  }
  for (const directionId of [undefined, null, 1, "", " ", " direction-1", "direction-1 "]) {
    assert.throws(() => faults.get("site-a", directionId), TypeError);
    assert.throws(() => faults.set("site-a", directionId, "normal"), TypeError);
    assert.throws(() => faults.clear("site-a", directionId), TypeError);
  }
  for (const mode of [undefined, null, "offline", "", "__proto__", "toString", {}, 1,
    { toString() { return "normal"; } }]) {
    assert.throws(() => faults.set("site-a", "direction-1", mode), TypeError);
  }
  assert.throws(() => faults.set("site-a", "camera_offline"), TypeError, "구형 set 호출을 다른 방향의 장애로 기록하지 않는다");
  assert.deepEqual(faults.snapshot(), before);
});

test("구분 문자가 포함된 지점·방향 조합도 충돌하지 않는다", () => {
  const faults = createCctvFaultSimulation();
  faults.set("site:1", "north", "camera_offline");
  faults.set("site", "1:north", "lens_obscured");
  assert.equal(faults.get("site:1", "north").mode, "camera_offline");
  assert.equal(faults.get("site", "1:north").mode, "lens_obscured");
  faults.clear("site:1", "north");
  assert.equal(faults.get("site", "1:north").mode, "lens_obscured");
});

test("촬영 상태 기술 함수는 방향을 기록하고 구형 호출의 null 방향도 지원한다", () => {
  const legacy = describeCctvFault("site-a", "lens_obscured");
  assert.equal(legacy.direction_id, null);
  const current = describeCctvFault("site-a", "lens_obscured", "direction-2");
  assert.equal(current.direction_id, "direction-2");
  assert.equal(current.source_kind, "SIMULATION");
  assert.equal(current.is_mock, true);
  assert.equal(current.is_actual_failure, false);
  assert.equal(current.analysis_status, "NOT_RUN");
  assert.equal(current.passability, null);
  assert.equal(describeCctvFault("site-a").mode, "normal");
  assert.throws(() => describeCctvFault("site-a", "normal", " direction-1"), TypeError);
});

function canvasHarness({ failOnFill = false } = {}) {
  const operations = [], gradients = [];
  let depth = 0;
  return {
    operations, gradients, get depth() { return depth; },
    save() { depth++; operations.push(["save"]); },
    restore() { depth--; operations.push(["restore"]); },
    setTransform(...args) { operations.push(["setTransform", ...args]); },
    translate(...args) { operations.push(["translate", ...args]); },
    scale(...args) { operations.push(["scale", ...args]); },
    createRadialGradient(...args) {
      const gradient = { args, stops: [], addColorStop(...stop) { this.stops.push(stop); } };
      gradients.push(gradient); return gradient;
    },
    beginPath() {}, arc(...args) { operations.push(["arc", ...args]); },
    fill() { operations.push(["fill"]); if (failOnFill) throw new Error("canvas failed"); },
  };
}

test("이물질은 같은 정규화 무늬로 RGB에 합성하고 캔버스 문맥을 복원한다", () => {
  const canvas = canvasHarness();
  drawLensObscuration(canvas, 1920, 1080);
  assert.equal(canvas.depth, 0);
  assert.equal(canvas.globalCompositeOperation, "source-over");
  assert.equal(canvas.globalAlpha, 1);
  assert.deepEqual(canvas.operations.find((entry) => entry[0] === "setTransform"), ["setTransform", 1, 0, 0, 1, 0, 0]);
  assert.deepEqual(canvas.operations.filter((entry) => entry[0] === "translate"),
    LENS_OBSCURATION_REGIONS.map(({ x, y }) => ["translate", x * 1920, y * 1080]));
  assert.deepEqual(canvas.operations.filter((entry) => entry[0] === "scale"),
    LENS_OBSCURATION_REGIONS.map(({ rx, ry }) => ["scale", rx * 1920, ry * 1080]));
  assert.equal(canvas.gradients.length, LENS_OBSCURATION_REGIONS.length);
  assert.ok(canvas.gradients.every((gradient) => gradient.stops.length === 3
    && gradient.stops[1][0] === LENS_OBSCURATION_OPAQUE_RADIUS && gradient.stops[1][1].endsWith(", 1)")));
  assert.equal(canvas.operations.filter((entry) => entry[0] === "fill").length, LENS_OBSCURATION_REGIONS.length);
  assert.throws(() => { LENS_OBSCURATION_REGIONS[0].x = 0; }, TypeError);
});

test("VISIBLE_ONLY 마스크는 이물질의 완전 불투명 중심만 이진 검정으로 가린다", () => {
  const width = 160, height = 90;
  const image = { data: new Uint8ClampedArray(width * height * 4).fill(255) };
  const canvas = { getImageData(...args) { assert.deepEqual(args, [0, 0, width, height]); return image; },
    putImageData(actual, ...args) { assert.equal(actual, image); assert.deepEqual(args, [0, 0]); } };
  drawLensObscuration(canvas, width, height, { mask: true });
  let black = 0, white = 0;
  for (let row = 0; row < height; row++) {
    for (let column = 0; column < width; column++) {
      const covered = LENS_OBSCURATION_REGIONS.some(({ x, y, rx, ry }) => {
        return (((column + 0.5) / width - x) / (rx * LENS_OBSCURATION_OPAQUE_RADIUS)) ** 2
          + (((row + 0.5) / height - y) / (ry * LENS_OBSCURATION_OPAQUE_RADIUS)) ** 2 <= 1;
      });
      const value = covered ? 0 : 255;
      assert.deepEqual([...image.data.slice((row * width + column) * 4, (row * width + column) * 4 + 4)],
        [value, value, value, 255]);
      if (covered) black++; else white++;
    }
  }
  assert.ok(black > 0 && white > 0, "불투명 중심 밖의 도로 정답은 보존한다");
});

test("잘못된 합성 입력은 그리지 않으며 그리기 오류에도 문맥을 복원한다", () => {
  const canvas = canvasHarness();
  for (const [width, height] of [[0, 1], [1, -1], [NaN, 1], [1, Infinity], ["1920", 1080], [1.5, 2]]) {
    assert.throws(() => drawLensObscuration(canvas, width, height), TypeError);
  }
  assert.throws(() => drawLensObscuration({}, 1920, 1080), TypeError);
  assert.throws(() => drawLensObscuration(canvas, 1920, 1080, { mask: 1 }), TypeError);
  assert.throws(() => drawLensObscuration({ getImageData() { return { data: [] }; }, putImageData() {
    assert.fail("잘못된 RGBA는 기록하지 않는다");
  } }, 1920, 1080, { mask: true }), TypeError);
  assert.deepEqual(canvas.operations, []);
  const broken = canvasHarness({ failOnFill: true });
  assert.throws(() => drawLensObscuration(broken, 1920, 1080), /canvas failed/);
  assert.equal(broken.depth, 0);
});
