import test from "node:test";
import assert from "node:assert/strict";
import {advanceJudgmentFrames, judgmentCaptureFrame} from "../web/js/road-assessment/judgment-frame-policy.js";
import {createIncidentFrameReview} from "../web/js/road-assessment/incident-frame-review.js";

function capture(roundIndex, {image = roundIndex, width = 2, color = "red", reuse, reason = null} = {}) {
  const scope = {contextId: "incident", requestId: `request-${roundIndex}`, roundIndex, scenarioId: "scene",
    vehicleProfileId: "pumper", vehicleWidth: 2.5, configId: "config", dataset: "simulation"};
  const photoId = `photo-${roundIndex}`, sourceRound = reuse ?? roundIndex;
  const capturedAt = new Date(Date.UTC(2026, 10, 6, 2, roundIndex)).toISOString();
  const item = {photo_id: photoId, analysis_photo_id: `photo-${sourceRound}`,
    client_run_id: `run-${roundIndex}`, job_id: `job-${sourceRound}`, analysis_result_id: `result-${sourceRound}`,
    analysis_status: reuse ? "reused" : "succeeded", camera_id: "cctv", direction_id: "east",
    road_segment_id: "road", captured_at: capturedAt, scene_version: `capture-${roundIndex}`};
  const photo = {photoId, version: 1, siteId: "cctv", roadId: "road", dataset: scope.dataset,
    captureContextId: scope.contextId, captureRequestId: scope.requestId, capturedAt,
    sha256: image.toString(16).padStart(64, "0")};
  const result = {analysis_result_id: item.analysis_result_id, status: "succeeded", road_segment_id: "road",
    vehicle_profile_id: "pumper", config_id: "config", vehicle_width_m: 2.5, vehicle_width_state: "confirmed",
    raw_free_width_m: width + 0.3, free_width_m: width, color, passage_deduction_m: 0.3,
    passage_deduction_state: "applied", publication_status: "published", publication_reason_code: reason};
  const analysis = {photo_id: item.analysis_photo_id, job_id: item.job_id, client_run_id: `run-${sourceRound}`,
    status: "succeeded", result};
  return {entry: {item, photo, analysis, analysisSourceVersion:1, verified: true, checking: false}, scope};
}
function frame(index, options) {
  const {entry, scope} = capture(index, options);
  const outcome = judgmentCaptureFrame(entry, scope);
  assert.ok(outcome);
  return outcome;
}
const initial = () => advanceJudgmentFrames(null, frame(1, {width: 3, color: "green"}));
const compare = (state, next, baseline, candidate) =>
  advanceJudgmentFrames(state, next, next.roundIndex, {baseline, candidate});

test("A→B 변화가 C까지 이어지면 판단 사진 A보다 통행폭이 좁아졌을 때만 재검토한다", () => {
  for (const [baselineWidth, baselineColor, width, color, expected] of [
    [2.4, "red", 2.4, "red", false], [2.4, "red", 2.45, "red", false],
    [2.7, "yellow", 2.7, "yellow", false], [3, "green", 3, "green", false],
    [3, "green", 2.05, "red", true], [3, "green", 2.7, "yellow", true],
    [4, "green", 3.5, "green", true],
  ]) {
    const baseline = advanceJudgmentFrames(null, frame(1, {width: baselineWidth, color: baselineColor}));
    const changed = compare(baseline, frame(2, {width, color}), "changed");
    assert.equal(changed.needsReview, false);
    assert.equal(changed.candidate.photoId, "photo-2");
    const confirmed = compare(changed, frame(3, {width, color}), "changed", "unchanged");
    assert.equal(confirmed.needsReview, expected, `${baselineWidth} → ${width} m`);
    if (expected) assert.equal(advanceJudgmentFrames(confirmed, frame(4)), confirmed);
  }
});

test("새 사진에 앞 변화 프레임의 실제 이미지나 검증한 분석 원본이 대응하면 변화 지속을 확인한다", () => {
  const changed = compare(initial(), frame(2), "changed");
  assert.equal(advanceJudgmentFrames(changed, frame(3, {image: 2, reason: "same_frame"})).needsReview, true);
  assert.equal(advanceJudgmentFrames(changed, frame(3, {reuse: 2})).needsReview, false);
  assert.equal(compare(changed, frame(3, {reuse: 2}), undefined, "unchanged").needsReview, true);
  assert.equal(advanceJudgmentFrames(changed, frame(3, {reuse: 9})).needsReview, false);
  const olderSource = compare(initial(), frame(2, {reuse: 9}), "changed");
  assert.equal(advanceJudgmentFrames(olderSource, frame(3, {reuse: 9})).needsReview, false);
  assert.equal(advanceJudgmentFrames(changed, frame(3, {reason: "frame_unchanged"})).needsReview, false);
  assert.equal(compare(changed, frame(3, {image: 2}), "changed", "changed").needsReview, false);
  const mismatch = advanceJudgmentFrames(changed, frame(3, {image: 2, width: 2.4}));
  assert.equal(mismatch.needsReview, false);
  assert.equal(mismatch.candidate, null);
});

test("측정 폭·AI 색·장면버전·사진 ID 변경이나 출처가 불분명한 재사용만으로 첫 변화를 만들지 않는다", () => {
  const base = initial();
  assert.equal(compare(base, frame(2), "unavailable").candidate, null);
  assert.equal(advanceJudgmentFrames(base, frame(2)).candidate, null);
  assert.equal(advanceJudgmentFrames(base, frame(2, {width: 3, color: "green"})).candidate, null);
  assert.equal(compare(base, frame(2, {image: 1}), "changed").candidate, null);
  assert.equal(advanceJudgmentFrames(base, frame(2, {reason: "frame_unchanged"})).candidate, null);
  assert.equal(advanceJudgmentFrames(base, frame(2, {reuse: 1})).candidate, null);
});

function tabCapture(compareFrames){
  const review = createIncidentFrameReview();
  review.setIncident("one");
  async function observe(n, options, incidentId = "one"){
    const {entry, scope} = capture(n, options);
    if (n === 1) review.setCaptureContext({contextId:scope.contextId, config:scope});
    await review.observeRound({...scope, incidentId, entries:[entry], compareFrames});
    return {...entry.photo, url:"/photo", captureItem:entry.item};
  }
  function save(photo){
    return review.save({photo, roadId:"road", vehicleKey:"pumper", decision:"passable", reason:"현장 확인"});
  }
  return {observe, save, status:() => review.inspect("road","pumper").status};
}

test("탭에서 재사용한 폭은 같은 방향의 분석 원본과 같은 장면인 사진에서만 재검토 근거가 된다", async () => {
  for (const [source, comparison, incident, expected] of [
    [2, "unchanged", "one", "needs_review"], [2, "unavailable", "one", "active"],
    [9, "unchanged", "one", "active"], [2, "unchanged", "other", "active"],
  ]) {
    const {observe, save, status} = tabCapture(ref => ref.photoId === "photo-1" ? "changed" : comparison);
    save(await observe(1, {width:3, color:"green"}));
    await observe(2, {width:2});
    await observe(3, {width:2, reuse:source}, incident);
    assert.equal(status(), expected);
  }
});

test("연속 재사용된 판단 사진은 최초 분석 원본과 직접 비교해 폭을 검증한다", async () => {
  for (const [originalToThird, expected] of [["changed","active"],["unchanged","needs_review"]]) {
    const {observe, save, status} = tabCapture((reference,current) => {
      if(reference.photoId === "photo-1" && current.photoId === "photo-3") return originalToThird;
      return reference.photoId === "photo-3" && current.photoId === "photo-4" ? "changed" : "unchanged";
    });
    const original = {width:3,color:"green"};
    await observe(1, original);
    await observe(2, {...original,reuse:1,image:1});
    save(await observe(3, {...original,reuse:1}));
    await observe(4, {width:2});
    await observe(5, {width:2,image:4});
    assert.equal(status(), expected);
  }
});

test("B→C 추가 변화는 새 후보로 교체하고, 비교 실패·되돌림은 연속성을 끊는다", () => {
  const changed = compare(initial(), frame(2), "changed");
  const changedAgain = compare(changed, frame(3), "changed", "changed");
  assert.equal(changedAgain.needsReview, false);
  assert.equal(changedAgain.candidate.photoId, "photo-3");
  assert.equal(compare(changedAgain, frame(4), "changed", "unchanged").needsReview, true);
  for (const [baseline, candidate] of [["unavailable", "changed"], ["unchanged", "unchanged"],
    ["changed", "unavailable"]]) {
    const reset = compare(changed, frame(3), baseline, candidate);
    assert.equal(reset.needsReview, false);
    assert.equal(reset.candidate, null);
  }
  assert.equal(compare(changed, frame(3, {image: 1, width: 3, color: "green"}), undefined, "unchanged").candidate, null);
  const green = compare(changed, frame(3, {width: 3.1, color: "green"}), "changed", "unchanged");
  assert.equal(green.needsReview, false);
  assert.equal(green.candidate.photoId, "photo-3");
});

test("중복·역순·빠진 촬영·실패가 두 개의 연속된 새 프레임으로 집계되지 않는다", () => {
  const base = initial(), changed = compare(base, frame(2), "changed");
  assert.equal(advanceJudgmentFrames(changed, changed.candidate), changed);
  assert.equal(advanceJudgmentFrames(changed, base.baseline), changed);
  assert.equal(advanceJudgmentFrames(changed, frame(3), 2), changed);
  for (const key of ["capturedAt", "photoId", "runId", "requestId"]) {
    const duplicate = {...frame(3), [key]: changed.candidate[key]};
    assert.equal(compare(changed, duplicate, "changed", "unchanged").candidate, null);
  }
  const older = {...frame(3), capturedAt: base.baseline.capturedAt};
  assert.equal(advanceJudgmentFrames(changed, older).needsReview, false);
  const skipped = compare(changed, frame(4), "changed", "unchanged");
  assert.equal(skipped.needsReview, false);
  assert.equal(compare(skipped, frame(5), "changed", "unchanged").needsReview, true);
  const failed = advanceJudgmentFrames(changed, null, 3);
  assert.equal(failed.candidate, null);
  assert.equal(compare(failed, frame(4), "changed", "unchanged").needsReview, false);
});

test("신고·데이터셋·시나리오·차량·설정·도로·CCTV·방향이 다른 프레임을 섞지 않는다", () => {
  const changed = compare(initial(), frame(2), "changed");
  for (const key of ["contextId", "dataset", "scenarioId", "vehicleProfileId", "vehicleWidth",
    "configId", "roadId", "cameraId", "directionId"]) {
    assert.equal(advanceJudgmentFrames(changed, {...frame(3), [key]: "different"}), changed, key);
  }
});

test("명시적인 같은 신고의 촬영 재연결은 판단 기준 사진을 보존하고 새 문맥에서 두 장을 다시 센다", () => {
  const baseline = {...frame(1, {width: 3, color: "green"}), incidentId: "dispatch-1"};
  const state = advanceJudgmentFrames(null, baseline);
  const first = compare(state, {...frame(2), incidentId: baseline.incidentId}, "changed");
  const next = {...frame(3), incidentId: baseline.incidentId, contextId: "new-capture"};
  assert.equal(compare(first, {...next, incidentId: "new-dispatch"}, "changed", "unchanged"), first);
  assert.equal(compare(first, {...next, incidentId: null}, "changed", "unchanged"), first);
  assert.equal(compare(first, next, "changed", "unchanged").needsReview, false);
  const restart = {...first, lastRound: 0, lastFrame: baseline, candidate: null};
  const newCandidate = compare(restart, {...next, roundIndex: 1}, "changed", "unchanged");
  assert.equal(newCandidate.baseline, baseline);
  assert.equal(newCandidate.candidate.photoId, "photo-3");
  const confirmation = {...frame(4), roundIndex: 2, incidentId: next.incidentId, contextId: next.contextId};
  assert.equal(compare(newCandidate, confirmation, "changed", "unchanged").needsReview, true);
});

test("실패·대기·다른 사진·미확인 폭·식별 불가를 애매 판정이나 변화로 대체하지 않는다", () => {
  const corruptions = [
    ({entry}) => { entry.verified = false; }, ({entry}) => { entry.checking = true; },
    ({entry}) => { entry.item.analysis_status = "failed"; }, ({entry}) => { entry.item.captured_at = "bad"; },
    ({entry}) => { delete entry.photo.sha256; }, ({entry}) => { entry.photo.captureRequestId = "old"; },
    ({entry}) => { entry.analysis.is_current = false; }, ({entry}) => { entry.analysis.photo_id = "other"; },
    ({entry}) => { entry.analysis.result.status = "failed"; }, ({entry}) => { entry.analysis.result.color = null; },
    ({entry}) => { entry.analysis.result.color = "green"; }, ({entry}) => { entry.analysis.result.free_width_m = 0; },
    ({entry}) => { entry.analysis.result.vehicle_width_state = "unresolved"; },
    ({entry}) => { entry.item.analysis_photo_id = "other"; },
    ({entry}) => { entry.photo.version = 2; entry.reportedRevision = true; },
    ({entry}) => { entry.photo.version = 2; entry.analysis.version = 2; entry.reportedRevision = false; },
    ({scope}) => { scope.vehicleWidth = 1.9; }, ({scope}) => { scope.vehicleProfileId = "other"; },
  ];
  for (const change of corruptions) {
    const inputs = capture(2);
    change(inputs);
    assert.equal(judgmentCaptureFrame(inputs.entry, inputs.scope), null);
  }
  const reused = capture(3, {reuse:2});
  reused.entry.analysisSourceVersion = 2;
  assert.equal(judgmentCaptureFrame(reused.entry,reused.scope), null);
});
