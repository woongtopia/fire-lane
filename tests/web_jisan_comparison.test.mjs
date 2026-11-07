import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createRequire} from "node:module";
import test from "node:test";
import {showJisanComparison, traceLines} from "../web/js/ui/jisan-comparison.js";

test("경로별 순서를 복원하고 맞닿은 조각만 이어서 실제 도로 사이에 선을 만들지 않는다", () => {
  const piece = (trace, order, coordinates) => ({properties:{trace, order}, geometry:{type:"LineString", coordinates}});
  const parts = [
    piece("original", 3, [[4,1],[5,1]]),
    piece("wide", 1, [[1,1],[5,1]]),
    piece("original", 2, [[2,1],[3,1]]),
    piece("original", 1, [[1,1],[2,1]]),
  ];
  const before = structuredClone(parts);
  assert.deepEqual(traceLines(parts, "original"), [[[1,1],[2,1],[3,1]],[[4,1],[5,1]]]);
  assert.deepEqual(traceLines(parts, "wide"), [[[1,1],[5,1]]]);
  assert.throws(() => traceLines(parts, "absent"), /경로 선/);
  assert.deepEqual(parts, before);
});

test("지산 비교 지도가 저장소의 실험 자료에서 두 경로선과 거리를 표시한다", async t => {
  const page = new URL("../web/index.html", import.meta.url);
  const {JSDOM} = createRequire(import.meta.url)("jsdom");
  const dom = new JSDOM(await readFile(page, "utf8"));
  const cameras = JSON.parse(await readFile(new URL("data/cctv.geojson", page), "utf8"));
  t.mock.method(globalThis, "fetch", async url => new Response(await readFile(new URL(url, page))));
  globalThis.document = dom.window.document;
  globalThis.maplibregl = {
    Marker: class { setLngLat() { return this; } addTo() { return this; } },
    LngLatBounds: class { extend() {} },
  };
  t.after(() => {
    dom.window.close();
    delete globalThis.document;
    delete globalThis.maplibregl;
  });

  const map = {
    setMaxBounds() {}, setMinZoom() {}, setTerrain() {}, setPaintProperty() {},
    getStyle: () => ({layers: []}), getContainer: () => ({clientWidth: 800}),
    addSource: t.mock.fn(), addLayer() {}, once() {}, fitBounds() {},
  };
  await showJisanComparison(map, cameras);

  const [name, source] = map.addSource.mock.calls[0].arguments;
  assert.equal(name, "jisan-comparison");
  assert.deepEqual(source.data.features.map(f => f.properties.trace), ["R03", "R04"]);
  for (const feature of source.data.features) {
    assert.equal(feature.geometry.type, "MultiLineString");
    assert.ok(feature.geometry.coordinates.flat().length > 1);
  }
  assert.equal(document.getElementById("compare-original-m").textContent, "1,558.7m");
  assert.equal(document.getElementById("compare-wide-m").textContent, "1,597.4m");
  assert.equal(document.getElementById("compare-details").hidden, false);
});
