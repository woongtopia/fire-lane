/* 합성 사진·도로로 임시 판단 저장부터 실제 경로 계산까지 검사한다.
   현장 통행 가능성이나 AI 추정 정확도를 검증하는 자료가 아니다. */
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import test from "node:test";
import vm from "node:vm";
import {createManualJudgments} from "../web/js/demo/manual-judgments.js";
import {createPhotoReview} from "../web/js/demo/photo-review.js";
import {createRoadWidths} from "../web/js/demo/road-widths.js";

globalThis.CONFIG = vm.runInNewContext(
  readFileSync(new URL("../web/config.js", import.meta.url), "utf8") + "\nCONFIG;");
const {S} = await import("../web/js/state.js");
const {widthEdgePolicy, evaluateWidthOverview, widthTooltipHTML, widthOriginalText} = await import("../web/js/road-assessment/width-policy.js");
const {demoPassLine} = await import("../web/js/road-assessment/width-policy.js");
const routing = await import("../web/js/ui/route.js");
const vehicleWidth = 2.5, required = demoPassLine(vehicleWidth);
const vehicle = {id:"test-truck", label:"합성 시험 차량", width:vehicleWidth, required};
const bytes = new Uint8Array([1, 3, 5, 7]);
const sourceHash = createHash("sha256").update(bytes).digest("hex");
const photo = {id:"synthetic-photo", url:"./assets/demo/cctv/synthetic-photo.jpg", label:"합성 시험 사진"};
const roadContext = roadId => ({status:"ready", roadId});
const flush = () => new Promise(resolve => setImmediate(resolve));
const closeTo = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.01, `${actual} ≈ ${expected}`);
const latitude = 35.151, longitude = 126.92, mx = 111320 * Math.cos(latitude * Math.PI / 180);
const point = (x, y = 0) => [longitude + x / mx, latitude + y / 111320];
const endpoint = x => ({c:point(x), roadC:point(x)});
const featureIds = result => result.features.map(feature => feature.properties.seg_uid);

function line(uid, coordinates, length) {
  return {type:"Feature", geometry:{type:"LineString", coordinates},
    properties:{seg_uid:uid, road_name:uid, width_min_m:5, verdict:"clear", length_m:length}};
}
function observation(roadId, width, extra = {}) {
  const ratio = width / 5;
  return {road_id:roadId, photo_id:photo.id, photo_url:photo.url, label:photo.label,
    captured_at:"2026-09-23", status:"estimated", width_m:width, reference_width_m:5, ratio,
    source_sha256:sourceHash, source:{sha256:sourceHash, width:200, height:1000},
    method:"connected-road-minimum-v1", measurement_kind:"image_roi_minimum",
    selection_policy:"widest_complete_corridor", mapping_status:"candidate", human_confirmed:false,
    scan:{mask_y_start:10, mask_y_end:89, rows_checked:80,
      roi_points:[{x:0,y:100}, {x:200,y:100}, {x:200,y:900}, {x:0,y:900}]},
    bottleneck:{kind:"row", mask_y:60, mask_y_other:null,
      reference_line:[{x:0,y:605}, {x:200,y:605}],
      free_line:[{x:0,y:605}, {x:200*ratio,y:605}], total_px:200, free_px:200*ratio, ratio},
    diagnostics:{branch_rows:0, dead_end_runs:0, far_endpoint_count:1, multiple_complete_paths:false},
    reason:"합성 사진 조건부 최소폭", ...extra};
}
function photosFor(roadId, width) {
  let current = {road_id:roadId, status:"ready", observations:[observation(roadId, width)]};
  const listeners = new Set();
  return {
    get:uid => ({connection:"online", source:"snapshot", snapshotCapturedAt:"2026-09-29T04:50:48Z",
      road:uid === roadId ? current : null, pollExpired:false, running:false}),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    publish(road) { current = road; for (const listener of [...listeners]) listener(); },
    get listenerCount() { return listeners.size; },
  };
}
function fakeClock() {
  let time = 1000, nextId = 0;
  const tasks = new Map();
  return {now:() => time,
    schedule:(callback, delay) => { const id = ++nextId; tasks.set(id, {callback, due:time + delay}); return id; },
    cancel:id => tasks.delete(id),
    advance:milliseconds => {
      time += milliseconds;
      for (const [id, task] of [...tasks]) if (task.due <= time) { tasks.delete(id); task.callback(); }
    }};
}
function simpleMap() {
  const sources = new Map(), layers = new Map(), events = new Map(), frames = [];
  const noop = () => {};
  const map = {
    addSource:(id, value) => sources.set(id, {data:value.data, setData(fc) { this.data = fc; }}),
    getSource:id => sources.get(id), addLayer:value => layers.set(value.id, structuredClone(value)),
    getLayer:id => layers.get(id), getStyle:() => ({layers:[...layers.values()]}), moveLayer:noop,
    getPaintProperty:(id, key) => layers.get(id)?.paint?.[key],
    setPaintProperty:(id, key, value) => { (layers.get(id).paint ||= {})[key] = value; },
    getLayoutProperty:(id, key) => layers.get(id)?.layout?.[key],
    setLayoutProperty:(id, key, value) => { (layers.get(id).layout ||= {})[key] = value; },
    getCenter:() => point(50), getZoom:() => 17, getPitch:() => 0, getBearing:() => 0,
    fitBounds:(bounds, options) => frames.push({bounds, options}),
    on(event, layerOrCallback, callback) {
      const name = callback ? `${event}:${layerOrCallback}` : event;
      if (!events.has(name)) events.set(name, new Set());
      events.get(name).add(callback || layerOrCallback);
    },
    off(event, callback) { events.get(event)?.delete(callback); },
    fire(event, payload) { for (const listener of [...(events.get(event) || [])]) listener(payload); },
  };
  return {map, sources, frames};
}
async function setup(t, {detour = false, width = required - 0.2,
  storage:providedStorage, photoStore:providedPhotos} = {}) {
  const roadId = "narrow-road";
  const features = [line(roadId, [point(0), point(100)], 100)];
  if (detour) features.push(line("detour", [point(0), point(50,50), point(100)], Math.sqrt(20000)));
  const costs = Object.fromEntries(features.map(feature => [feature.properties.seg_uid,
    {passable:1, cost:feature.properties.length_m}]));
  S.DATA = {segRaw:features};
  const rig = simpleMap(); S.map = rig.map; S.VIEW = {};
  routing.initRoute(costs);
  const values = new Map(), time = fakeClock();
  const storage = providedStorage || {getItem:key => values.get(key) ?? null,
    setItem:(key,value) => values.set(key,value), removeItem:key => values.delete(key)};
  const store = createManualJudgments({storage, ...time});
  const photoStore = providedPhotos || photosFor(roadId, width);
  const review = createPhotoReview({store, photoStore, getFeatures:() => features,
    describeOriginal:(_id,currentVehicle,feature)=>widthOriginalText(widthEdgePolicy(currentVehicle?.width,{photoStore})
      (feature.properties,{meters:100}).properties),
    pageUrl:() => "http://127.0.0.1:8000/demo.html",
    fetchImpl:async () => ({ok:true, arrayBuffer:async () => bytes.buffer}),
    digest:async data => createHash("sha256").update(new Uint8Array(data)).digest("hex")});
  review.setVehicle(vehicle);
  review.setPhotos([{photos:[photo]}]);
  review.setRoadLinks([{photo_url:photo.url, road_id:roadId}]);
  review.getState(photo, roadContext(roadId));
  await flush();
  assert.equal(review.getState(photo, roadContext(roadId)).enabled, true);
  const options = {photoStore, manualReview:review};
  const edgePolicy = widthEdgePolicy(vehicleWidth, options);
  const compute = (from = endpoint(0), to = endpoint(100)) =>
    routing.computeRouteComparison(from, to, null, {edgePolicy});
  const save = (decision, extra = {}) => review.save(photo, roadContext(roadId),
    {decision, reason:"사진을 보고 내린 합성 시험 판단", scope:"사진에 보이는 입구", expiresAt:5000, ...extra});
  const revoke = () => review.revoke(photo, roadContext(roadId));
  t.after(() => review.destroy());
  return {...rig, roadId, features, costs, storage, photoStore, store, review, time, compute, save, revoke, options, edgePolicy};
}

test("유일 통로의 사람 허용은 초록 가중치 1로 복귀하고 철회하면 차단으로 돌아간다", async t => {
  const rig = await setup(t);
  const before = structuredClone({features:rig.features, costs:rig.costs, source:rig.photoStore.get(rig.roadId)});
  const original = rig.compute();
  assert.equal(original.vehicle.ok, false);
  assert.equal(original.baseline.ok, true);
  assert.equal(original.displayVerdicts.blocked, 1);
  const saved = rig.save("passable");
  assert.equal(saved.ok, true);
  const allowed = rig.compute();
  assert.equal(allowed.vehicle.ok, true);
  assert.deepEqual(featureIds(allowed.vehicle), [rig.roadId]);
  closeTo(allowed.vehicle.meters, 100);
  closeTo(allowed.vehicle.cost, 100);
  assert.equal(allowed.vehicle.costFromLedger, false);
  const p = allowed.vehicle.features[0].properties;
  assert.equal(p.demo_verdict, "blocked");
  assert.equal(p.demo_weight, null);
  assert.equal(p.demo_effective_verdict, "clear");
  assert.equal(p.demo_effective_weight, 1);
  assert.equal(p.demo_manual_id, saved.record.id);
  assert.equal(p.demo_manual_reason, saved.record.reason);
  assert.equal(p.demo_width_source, "photo");
  assert.equal(p.demo_ai_complete, true);
  assert.equal(p.demo_effective_width_m, required - 0.2);
  assert.equal(p.width_min_m, 5);
  assert.equal(p.verdict, "clear");
  assert.deepEqual(allowed.displayVerdicts, {blocked:0, needs_cv:0, clear:1, unknown:0});
  assert.equal(allowed.baseline.excludedMeters, 0);
  assert.deepEqual(evaluateWidthOverview(rig.features, vehicleWidth, rig.options).displayVerdicts,
    {blocked:0, needs_cv:0, clear:1, unknown:0});
  assert.deepEqual({features:rig.features, costs:rig.costs, source:rig.photoStore.get(rig.roadId)}, before);
  assert.equal(rig.revoke().ok, true);
  const revoked = rig.compute();
  assert.equal(revoked.vehicle.ok, false);
  assert.equal(revoked.displayVerdicts.blocked, 1);
  closeTo(revoked.baseline.excludedMeters, 100);
  assert.equal(rig.store.list()[0].status, "revoked");
});

test("라디오 즉시 저장의 탭 유효범위는 경로에 전달하고 툴팁에 1970년 종료일을 만들지 않는다", async t => {
  const rig=await setup(t);
  const saved=rig.review.saveDecision(photo,roadContext(rig.roadId),"passable");
  assert.equal(saved.ok,true);
  assert.equal(saved.record.validity,"session");
  assert.equal(saved.record.expiresAt,null);
  const result=rig.compute();
  assert.equal(result.vehicle.ok,true);
  const properties=result.vehicle.features[0].properties;
  assert.equal(properties.demo_manual_validity,"session");
  assert.equal(properties.demo_manual_expires_at,null);
  assert.match(rig.review.getState(photo,roadContext(rig.roadId)).originalText,/AI 원본: 빨강/);
  const tooltip=widthTooltipHTML(properties);
  assert.match(tooltip,/이 탭에서 유지/);
  assert.match(tooltip,/통행 가능 · 관제자 확인/);
  assert.match(tooltip,/AI 원본: 빨강/);
  assert.equal(saved.record.reason,"관제자 확인");
  assert.match(tooltip,/초기화 또는 근거 변경 시 해제/);
  assert.doesNotMatch(tooltip,/1970|종료:/);
});

test("통행 불가 판단은 우회로를 선택하고 거리 기준 경로와 원본 AI·GIS 값은 유지한다", async t => {
  const rig = await setup(t, {detour:true, width:required + 0.8});
  const before = structuredClone({features:rig.features, costs:rig.costs, source:rig.photoStore.get(rig.roadId)});
  const prior = rig.compute();
  assert.deepEqual(featureIds(prior.vehicle), [rig.roadId]);
  assert.equal(rig.save("impassable").ok, true);
  const blocked = rig.compute();
  assert.deepEqual(featureIds(blocked.vehicle), ["detour"]);
  assert.deepEqual(featureIds(blocked.baseline), [rig.roadId]);
  closeTo(blocked.vehicle.meters, Math.sqrt(20000));
  closeTo(blocked.vehicle.cost, Math.sqrt(20000));
  closeTo(blocked.baseline.cost, 100);
  closeTo(blocked.baseline.excludedMeters, 100);
  assert.deepEqual(blocked.baseline.features[0].geometry, prior.baseline.features[0].geometry);
  const evaluated = rig.edgePolicy(rig.features[0].properties, {meters:100});
  assert.equal(evaluated.denied, true);
  assert.equal(evaluated.cost, null);
  assert.equal(evaluated.properties.demo_verdict, "clear");
  assert.equal(evaluated.properties.demo_effective_verdict, "blocked");
  assert.equal(evaluated.properties.demo_weight, 1);
  assert.equal(evaluated.properties.demo_effective_weight, null);
  assert.deepEqual(blocked.displayVerdicts, {blocked:1, needs_cv:0, clear:1, unknown:0});
  assert.deepEqual(evaluateWidthOverview(rig.features, vehicleWidth, rig.options).displayVerdicts, blocked.displayVerdicts);
  assert.deepEqual({features:rig.features, costs:rig.costs, source:rig.photoStore.get(rig.roadId)}, before);
  assert.deepEqual(featureIds(routing.computeRouteComparison(endpoint(0), endpoint(100)).vehicle), [rig.roadId]);
  assert.equal(rig.save("passable").ok, true);
  const allowed = rig.compute();
  assert.deepEqual(featureIds(allowed.vehicle), [rig.roadId], "관제 확인한 직선 ×1이 초록 우회보다 짧다");
  assert.equal(allowed.displayVerdicts.clear, 1);
  assert.equal(allowed.baseline.excludedMeters, 0);
  assert.deepEqual(rig.store.list().map(record => record.status), ["active", "superseded"]);
  rig.revoke();
  assert.deepEqual(featureIds(rig.compute().vehicle), [rig.roadId]);
});

test("부분 도로를 허용한 경로는 실제 부분 길이 ×1이고 판단을 바꾸면 부분 제외 길이도 갱신한다", async t => {
  const rig = await setup(t);
  const from = endpoint(10), to = endpoint(80);
  rig.save("passable");
  const allowed = rig.compute(from, to);
  assert.equal(allowed.vehicle.ok, true);
  closeTo(allowed.vehicle.meters, 70);
  closeTo(allowed.vehicle.cost, 70);
  closeTo(allowed.vehicle.features[0].properties.length_m, 70);
  closeTo(allowed.baseline.cost, 70);
  assert.equal(rig.features[0].properties.length_m, 100);
  rig.save("impassable");
  const denied = rig.compute(from, to);
  assert.equal(denied.vehicle.ok, false);
  closeTo(denied.baseline.excludedMeters, 70);
  assert.equal(denied.baseline.features[0].properties.demo_manual_decision, "impassable");
  assert.equal(denied.baseline.features[0].properties.demo_verdict, "blocked");
});

test("명시한 만료 시각이 되면 저장 알림으로 경로를 다시 계산하고 원래 차단을 복원한다", async t => {
  const rig = await setup(t);
  rig.save("passable", {expiresAt:2000});
  await flush();
  assert.equal(rig.compute().vehicle.ok, true);
  const recalculated = [];
  rig.review.subscribe(() => recalculated.push(rig.compute()));
  rig.time.advance(1000);
  await flush();
  assert.equal(recalculated.length, 1);
  assert.equal(recalculated[0].vehicle.ok, false);
  assert.equal(recalculated[0].displayVerdicts.blocked, 1);
  assert.equal(rig.store.list()[0].reviewReason, "expired");
});

test("새 분석 근거가 게시되면 허용 경로를 무효화하고 과거 근거로 돌아와도 재적용하지 않는다", async t => {
  const rig = await setup(t);
  rig.save("passable");
  assert.equal(rig.compute().vehicle.ok, true);
  const previous = structuredClone(rig.photoStore.get(rig.roadId).road);
  const updated = structuredClone(previous);
  updated.observations[0].captured_at = "2026-09-24";
  rig.photoStore.publish(updated);
  const after = rig.compute();
  assert.equal(after.vehicle.ok, false);
  assert.equal(after.displayVerdicts.blocked, 1);
  assert.equal(rig.store.list()[0].reviewReason, "evidence_changed");
  rig.photoStore.publish(previous);
  assert.equal(rig.compute().vehicle.ok, false);
  assert.equal(rig.review.get(rig.roadId), null);
});

test("AI 조회 장애와 무효화 저장 실패 뒤 연결 복구·새로고침에도 이전 허용 경로가 살아나지 않는다", async t => {
  let offline = false, nextId = 0;
  const timers = new Map();
  const photoStore = createRoadWidths({idlePollMs:100,
    schedule:(callback, delay) => { const id = ++nextId; timers.set(id, {callback, delay}); return id; },
    cancel:id => timers.delete(id),
    fetchImpl:async () => {
      if (offline) throw new TypeError("synthetic network error");
      return {ok:true, json:async () => ({schema:"firelane.road-widths.v2", running:false,
        roads:[{road_id:"narrow-road", status:"ready", observations:[observation("narrow-road", required - 0.2)]}]})};
    }});
  t.after(() => photoStore.stop());
  const poll = async () => {
    const [id, timer] = [...timers].find(([, task]) => task.delay === 100);
    timers.delete(id);
    await timer.callback();
    await flush();
  };
  await photoStore.start();
  const rig = await setup(t, {photoStore});
  assert.equal(rig.save("passable").ok, true);
  assert.equal(rig.compute().vehicle.ok, true);
  const setItem = rig.storage.setItem;
  rig.storage.setItem = () => { throw new DOMException("synthetic quota error", "QuotaExceededError"); };
  offline = true;
  await poll();
  assert.equal(rig.store.list()[0].status, "needs_review");
  assert.equal(rig.review.get(rig.roadId), null);
  assert.equal(rig.store.status, "write_error");
  offline = false;
  await poll();
  assert.equal(rig.compute().vehicle.ok, false);
  rig.review.destroy();
  rig.storage.setItem = setItem;
  const reloaded = await setup(t, {photoStore, storage:rig.storage});
  assert.equal(reloaded.review.get(rig.roadId), null);
  assert.equal(reloaded.compute().vehicle.ok, false);
  assert.equal(reloaded.compute().displayVerdicts.blocked, 1);
});

test("이전 +0.5m 통과선의 임시 판단은 0.3m 단회 차감 전환과 새로고침 뒤 재사용하지 않는다", async t => {
  const rig=await setup(t,{width:3.5});
  assert.equal(rig.compute().vehicle.ok,true);
  rig.review.setVehicle({...vehicle,required:3});
  const saved=rig.save("impassable");
  assert.equal(saved.ok,true);
  assert.equal(rig.compute().vehicle.ok,false);
  rig.review.setVehicle(vehicle);
  assert.equal(rig.review.get(rig.roadId),null);
  assert.equal(rig.compute().vehicle.ok,true);
  assert.equal(rig.store.list()[0].vehicleKey,JSON.stringify([vehicle.id,2.5,3]));
  rig.review.destroy();
  const reloaded=await setup(t,{width:3.5,storage:rig.storage});
  assert.equal(reloaded.review.get(reloaded.roadId),null);
  assert.equal(reloaded.compute().vehicle.ok,true);
  assert.equal(reloaded.store.list()[0].id,saved.record.id,"과거 기록은 새 정책 값으로 덮지 않는다");
});
