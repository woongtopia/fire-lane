/* 기본 진입점이 발표 코드를 불러오지 않는지 실제 import 그래프로 확인한다. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";

const web = new URL("../web/",import.meta.url);
const read = path => readFileSync(new URL(path,web),"utf8");
function graph(entry){
  const visited = new Set();
  function visit(url){
    url.search = "";
    if(visited.has(url.href)) return;
    visited.add(url.href);
    const code = readFileSync(url,"utf8");
    const imports = /\b(?:from\s*|import\s*(?:\(\s*)?)["'](\.[^"']+)["']/g;
    for(const [,specifier] of code.matchAll(imports)) visit(new URL(specifier,url));
  }
  visit(new URL(entry,web));
  return [...visited];
}

test("두 지도는 폭·사진 판단을 공유하고 기본 GIS는 발표 단계·비교선·전폭 시연 UI를 읽지 않는다",() => {
  const basic = graph("js/main.js"), demo = graph("js/demo/main.js");
  assert.ok(basic.length > 20,"실제 지도 의존성을 끝까지 순회한다");
  for(const path of ["js/app.js","js/ui/od.js","js/ui/route.js",
    "js/ui/route-photos.js","js/ui/cctv-road-coverage.js",
    "js/ui/cctv-photo-support.js","js/ui/cctv-photos.js","js/ui/photo-zoom.js","js/layers/photo-road.js",
    "js/road-assessment/width-policy.js","js/demo/road-widths.js","js/demo/photo-review.js","js/demo/manual-judgments.js"]){
    assert.ok(basic.includes(new URL(path,web).href));
    assert.ok(demo.includes(new URL(path,web).href));
  }
  for(const file of ["controller.js","route-comparison.js","route-overlay.js","vehicle-width.js"]){
    assert.ok(demo.includes(new URL(`js/demo/${file}`,web).href));
    assert.ok(!basic.includes(new URL(`js/demo/${file}`,web).href));
  }
  assert.ok(basic.includes(new URL("js/ui/vehicle-assessment.js",web).href));
  assert.ok(!demo.includes(new URL("js/ui/vehicle-assessment.js",web).href));
  const index = read("index.html"), demoHTML = read("demo.html");
  assert.match(index,/src="\.\/js\/main\.js\?v=BUILD"/);
  assert.doesNotMatch(index,/demo\.css|js\/demo\//);
  assert.match(index,/href="\.\/cctv-photos\.css\?v=BUILD"/);
  assert.match(index,/href="\.\/vehicle-assessment\.css\?v=BUILD"/);
  assert.match(demoHTML,/src="\.\/js\/demo\/main\.js\?v=BUILD"/);
  assert.match(demoHTML,/href="\.\/demo\.css\?v=BUILD"/);
  assert.match(demoHTML,/href="\.\/cctv-photos\.css\?v=BUILD"/);
  assert.match(demoHTML,/href="\.\/style\.css\?v=BUILD"/);
  assert.doesNotMatch(read("style.css"),/\.compare-|#compare-map-key|\.route-overlay|\.mini-detail-|\.route-detail/);
  assert.match(read("demo.css"),/\.route-overlay/);
});

test("상가 표시 토글·업종 범례·지형 토글·미니맵은 두 지도 화면에서 제거한다",() => {
  for(const entry of ["js/main.js","js/demo/main.js"]){
    assert.ok(graph(entry).every(url => !url.endsWith("/minimap.js")));
  }
  for(const page of ["index.html","demo.html"]){
    const html = read(page);
    assert.doesNotMatch(html,/id="(?:minimap|poi-legend)"|data-t="(?:terrain|poi)"|상가 업종/);
  }
});
