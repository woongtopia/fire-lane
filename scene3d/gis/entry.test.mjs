import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("./main.js", import.meta.url), "utf8");
// 실제 부팅 코드에서 3D 렌더링에 전달하기 전까지의 요청·자료 검증을 실행한다.
const bootstrap = source.slice(source.indexOf("async function main() {") + "async function main() {".length,
  source.indexOf("  describe(data);"));
const load = (fetch) => runInNewContext(`(async () => {${bootstrap}\nreturn data;})()`, {
  fetch, performance: { now: () => 0 },
});
const siteUrl = new URL("./generated/site.json", import.meta.url);

test("GIS 화면은 기존 site만 요청하고 확장 자료 없이 원본 구역을 전달한다", {
  skip: existsSync(siteUrl) ? false : "로컬 GIS 기준 자료 없음",
}, async () => {
  const site = JSON.parse(readFileSync(siteUrl, "utf8")), before = structuredClone(site), calls = [];
  const data = await load(async (url, options) => {
    calls.push([url, options.cache]);
    assert.equal(url, "./generated/site.json", "확장 자료가 없어도 기존 장면만으로 준비해야 한다");
    return { ok: true, json: async () => site };
  });
  assert.deepEqual(calls, [["./generated/site.json", "no-store"]]);
  assert.equal(data, site);
  assert.deepEqual(data, before);
  assert.equal(data.roads.length, 24);
  assert.equal(data.buildings.length, 78);
  assert.equal(data.area_expansion, undefined);
});

test("기준 자료 누락이나 잘못된 형식은 확장 자료로 대체하지 않고 오류를 남긴다", async () => {
  await assert.rejects(load(async () => ({ ok: false, status: 404 })), /HTTP 404.*build_scene\.py/);
  await assert.rejects(load(async () => ({ ok: true, json: async () => ({ kind: "GIS_AREA_EXPANSION" }) })),
    /실제 GIS 확인용 자료 형식이 아닙니다/);
});
