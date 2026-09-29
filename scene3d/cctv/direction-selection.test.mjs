import test from "node:test";
import assert from "node:assert/strict";
import { createDirectionSelection } from "./direction-selection.js";

function fixture() {
  return new Map([
    ["site-a", { directions: [{ id: "a-east" }, { id: "a-south" }, { id: "a-west" }] }],
    ["site-b", { directions: [{ id: "b-north" }, { id: "b-east" }] }],
    ["site-empty", { directions: [] }],
  ]);
}

const selected = (siteId, directionIndex, directionId) => ({
  siteId, directionIndex, direction: { id: directionId },
});

test("initial state has no selected site and direction-only input cannot create one", () => {
  const state = createDirectionSelection(fixture());
  assert.equal(state.current(), null);
  assert.equal(state.selectDirection(0), null);
  assert.equal(state.current(), null);
  assert.deepEqual(state.selectSite("site-a"), selected("site-a", 0, "a-east"));
});

test("each site remembers its last direction across switches and repeated selections", () => {
  const state = createDirectionSelection(fixture());
  state.selectSite("site-a");
  assert.deepEqual(state.selectDirection(2), selected("site-a", 2, "a-west"));
  assert.deepEqual(state.selectSite("site-b"), selected("site-b", 0, "b-north"));
  assert.deepEqual(state.selectDirection(1), selected("site-b", 1, "b-east"));
  assert.deepEqual(state.selectSite("site-a"), selected("site-a", 2, "a-west"));
  assert.deepEqual(state.selectSite("site-a"), selected("site-a", 2, "a-west"));
  assert.deepEqual(state.selectDirection(2), selected("site-a", 2, "a-west"));
  assert.deepEqual(state.selectSite("site-b"), selected("site-b", 1, "b-east"));
  assert.deepEqual(state.current(), selected("site-b", 1, "b-east"));
});

test("missing or directionless sites return null and preserve the previous selection", () => {
  const sites = fixture();
  sites.set("site-incomplete", {});
  const state = createDirectionSelection(sites);
  assert.equal(state.selectSite("site-empty"), null);
  assert.equal(state.current(), null);
  state.selectSite("site-a");
  state.selectDirection(1);
  for (const id of ["missing", "site-empty", "site-incomplete", null, undefined]) {
    assert.equal(state.selectSite(id), null);
    assert.deepEqual(state.current(), selected("site-a", 1, "a-south"));
  }
});

test("noninteger, coerced, negative and unavailable direction indexes preserve selection", () => {
  const state = createDirectionSelection(fixture());
  state.selectSite("site-b");
  state.selectDirection(1);
  for (const index of [-1, 2, 4, 0.5, "0", null, undefined, true, NaN, Infinity]) {
    assert.equal(state.selectDirection(index), null, String(index));
    assert.deepEqual(state.current(), selected("site-b", 1, "b-east"));
  }
});

test("source records stay unchanged and editing a returned wrapper cannot corrupt state", () => {
  const sites = fixture();
  const before = structuredClone(sites);
  for (const site of sites.values()) {
    site.directions.forEach(Object.freeze);
    Object.freeze(site.directions);
    Object.freeze(site);
  }
  const state = createDirectionSelection(sites);
  const result = state.selectSite("site-a");
  assert.equal(result.direction, sites.get("site-a").directions[0]);
  result.siteId = "tampered";
  result.directionIndex = 99;
  result.direction = { id: "tampered" };
  assert.deepEqual(state.current(), selected("site-a", 0, "a-east"));
  state.selectDirection(2);
  state.selectSite("site-b");
  assert.deepEqual(sites, before);
});

test("shortened lists reset an out-of-range memory to the first direction without later jumping back", () => {
  const sites = fixture();
  const state = createDirectionSelection(sites);
  state.selectSite("site-a");
  state.selectDirection(2);
  sites.get("site-a").directions = [{ id: "a-east" }];
  assert.deepEqual(state.current(), selected("site-a", 0, "a-east"));
  sites.get("site-a").directions = [{ id: "a-east" }, { id: "a-south" }, { id: "a-west" }];
  assert.deepEqual(state.current(), selected("site-a", 0, "a-east"));
  state.selectDirection(2);
  state.selectSite("site-b");
  sites.get("site-a").directions = [{ id: "a-east" }];
  assert.deepEqual(state.selectSite("site-a"), selected("site-a", 0, "a-east"));
});

test("empty or deleted active sites have no current direction and cannot select an absent record", () => {
  const sites = fixture();
  const state = createDirectionSelection(sites);
  state.selectSite("site-a");
  sites.get("site-a").directions = [];
  assert.equal(state.current(), null);
  assert.equal(state.selectDirection(0), null);
  assert.deepEqual(state.selectSite("site-b"), selected("site-b", 0, "b-north"));
  sites.delete("site-b");
  assert.equal(state.current(), null);
  assert.equal(state.selectDirection(0), null);
});

test("separate selection instances do not share remembered directions", () => {
  const sites = fixture();
  const first = createDirectionSelection(sites);
  const second = createDirectionSelection(sites);
  first.selectSite("site-a");
  first.selectDirection(2);
  assert.equal(second.current(), null);
  assert.deepEqual(second.selectSite("site-a"), selected("site-a", 0, "a-east"));
  assert.deepEqual(first.current(), selected("site-a", 2, "a-west"));
});
