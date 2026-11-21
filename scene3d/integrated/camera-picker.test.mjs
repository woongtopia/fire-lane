// Synthetic state tests only: no local GIS data, DOM or rendering performance claims.
import test from "node:test";
import assert from "node:assert/strict";
import { createCameraPickerState } from "./camera-picker.js";

function fixture() {
  const cameras = Array.from({ length: 500 }, (_, index) => {
    const number = index + 1;
    const address = number === 137 ? "시험시 숫자로 2"
      : number === 499 ? "시험시 고유로 8877"
      : number <= 43 ? "시험시 묶음로 가" : "시험시 기본로 가";
    return {
      id: `synthetic-site-${5000 + number * 11}`,
      label: `주소와 다른 표시 이름 ${number}`,
      source_properties: { "소재지도로명주소": address },
    };
  });
  const roadSites = new Map(cameras.map((camera) => [camera.id, {
    directions: Array.from({ length: 4 }, (_, index) => ({
      id: `${camera.id}:direction-${index + 1}`,
      label: ["북쪽", "동쪽", "남쪽", "서쪽"][index],
    })),
  }]));
  return { cameras, roadSites };
}

function create(input = fixture()) {
  return { ...input, state: createCameraPickerState(input.cameras, input.roadSites) };
}

const ids = (snapshot) => snapshot.entries.map((entry) => entry.cameraId);
const numbers = (snapshot) => snapshot.entries.map((entry) => entry.number);

test("시나리오 복원은 지점과 저장한 방향을 함께 선택하며 다른 지점 방문 뒤에도 기억한다", () => {
  const { cameras, roadSites, state } = create();
  const site = cameras[0].id, direction = roadSites.get(site).directions[2].id;
  state.syncSelection(site, direction);
  assert.equal(state.snapshot().selection.direction.id, direction);
  state.selectSite(cameras[1].id);
  state.selectSite(site);
  assert.equal(state.snapshot().selection.direction.id, direction);
});

test("500 synthetic sites have 25 pages of 20 without missing or duplicate IDs", () => {
  const { cameras, state } = create();
  const first = state.snapshot();
  assert.equal(first.totalSites, 500);
  assert.equal(first.totalMatches, 500);
  assert.equal(first.pageSize, 20);
  assert.equal(first.pageCount, 25);
  assert.equal(first.page, 0);
  assert.equal(first.selection, null);
  assert.deepEqual(numbers(first), Array.from({ length: 20 }, (_, i) => i + 1));

  const seenIds = [], seenNumbers = [];
  for (let page = 0; page < 25; page++) {
    const current = state.setPage(page);
    assert.equal(current.page, page);
    assert.equal(current.entries.length, 20);
    seenIds.push(...ids(current));
    seenNumbers.push(...numbers(current));
  }
  assert.deepEqual(seenIds, cameras.map((camera) => camera.id));
  assert.equal(new Set(seenIds).size, 500);
  assert.deepEqual(seenNumbers, Array.from({ length: 500 }, (_, i) => i + 1));
});

test("last-page navigation clamps to the available pages", () => {
  const { cameras, state } = create();
  const last = state.setPage(999);
  assert.equal(last.page, 24);
  assert.deepEqual(ids(last), cameras.slice(480).map((camera) => camera.id));
  assert.deepEqual(numbers(last), Array.from({ length: 20 }, (_, i) => i + 481));
  assert.equal(state.setPage(25).page, 24);
  assert.equal(state.setPage(-1).page, 0);
  assert.deepEqual(ids(state.snapshot()), cameras.slice(0, 20).map((camera) => camera.id));
});

test("search resets pagination and its partial last page contains only remaining results", () => {
  const input = fixture();
  input.cameras = input.cameras.slice(0, 43);
  const { cameras, state } = create(input);
  state.setPage(2);
  const filtered = state.setQuery("GCTV");
  assert.equal(filtered.page, 0);
  assert.equal(filtered.totalMatches, 43);
  assert.equal(filtered.pageCount, 3);
  assert.equal(filtered.entries.length, 20);
  const last = state.setPage(2);
  assert.equal(last.entries.length, 3);
  assert.deepEqual(ids(last), cameras.slice(40, 43).map((camera) => camera.id));
  assert.deepEqual(numbers(last), [41, 42, 43]);

  const changed = state.setQuery("GCTV 42");
  assert.equal(changed.page, 0);
  assert.equal(changed.totalMatches, 1);
  assert.equal(changed.pageCount, 1);
  assert.deepEqual(ids(changed), [cameras[41].id]);
  assert.deepEqual(numbers(changed), [42]);
});

test("zero results and clearing search keep a valid page and restore all fixed IDs", () => {
  const { cameras, state } = create();
  state.setPage(24);
  const empty = state.setQuery("없는합성주소");
  assert.equal(empty.page, 0);
  assert.equal(empty.pageCount, 0);
  assert.equal(empty.totalMatches, 0);
  assert.deepEqual(empty.entries, []);
  assert.equal(state.setPage(24).page, 0);

  const restored = state.setQuery("");
  assert.equal(restored.page, 0);
  assert.equal(restored.pageCount, 25);
  assert.equal(restored.totalMatches, 500);
  assert.deepEqual(ids(restored), cameras.slice(0, 20).map((camera) => camera.id));
});

test("bare numbers and explicit GCTV aliases match display numbers while address numbers do not", () => {
  const { cameras, state } = create();
  const address = state.setQuery("2");
  assert.deepEqual(ids(address), [cameras[1].id]);
  assert.deepEqual(numbers(address), [2]);
  assert.ok(address.entries[0].matches.every((match) => match.kind === "displayName"));
  assert.deepEqual(state.setQuery("8877").entries, []);
  assert.deepEqual(state.setQuery("숫자로").entries, []);

  const alias = state.setQuery("GCTV 2");
  assert.deepEqual(ids(alias), [cameras[1].id]);
  assert.deepEqual(numbers(alias), [2]);
  assert.ok(alias.entries[0].matches.every((match) => match.kind === "displayName"));
  assert.deepEqual(ids(state.setQuery("GCTV 499-4")), [cameras[498].id]);
  assert.deepEqual(numbers(state.snapshot()), [499]);
  assert.deepEqual(ids(state.setQuery("GCTV 500")), [cameras[499].id]);
  assert.deepEqual(state.setQuery("GCTV 500-5").entries, []);
  assert.equal(state.snapshot().selection, null, "filtering aliases does not select a camera");
});

test("filter and page changes preserve the selected site and direction outside results", () => {
  const { cameras, roadSites, state } = create();
  const chosenId = cameras[136].id;
  state.selectSite(chosenId);
  const chosen = state.selectDirection(2);
  const filtered = state.setQuery("GCTV 499");
  assert.deepEqual(filtered.selection, chosen);
  assert.equal(filtered.selectedSite.cameraId, chosenId);
  assert.equal(filtered.selectedSite.number, 137);
  assert.equal(filtered.selectedInResults, false);
  assert.deepEqual(filtered.directions, roadSites.get(chosenId).directions);
  assert.deepEqual(state.setQuery("없는합성주소").selection, chosen);
  assert.equal(state.snapshot().selectedInResults, false);

  const restored = state.setQuery("");
  assert.deepEqual(restored.selection, chosen);
  assert.equal(restored.selectedInResults, true);
  assert.ok(!ids(restored).includes(chosenId), "selection may be outside the current page");
  assert.deepEqual(state.setPage(6).selection, chosen);
  assert.ok(ids(state.snapshot()).includes(chosenId));
});

test("each site retains its last direction across searches and site switches", () => {
  const { cameras, state } = create();
  const firstId = cameras[1].id, secondId = cameras[498].id;
  state.selectSite(firstId);
  const firstDirection = state.selectDirection(1);
  state.setQuery("GCTV 499");
  assert.equal(state.selectSite(secondId).directionIndex, 0);
  const secondDirection = state.selectDirection(3);
  state.setQuery("GCTV 2");
  assert.deepEqual(state.selectSite(firstId), firstDirection);
  state.setQuery("");
  state.setPage(24);
  assert.deepEqual(state.selectSite(secondId), secondDirection);
  assert.deepEqual(state.selectSite(firstId), firstDirection);
});

test("twelve directions remain searchable and remembered beyond the numeric shortcut range", () => {
  const input = fixture();
  const cameraId = input.cameras[1].id;
  const directions = Array.from({length: 12}, (_, index) => ({
    id: `${cameraId}:direction-${index + 1}`, label: "합성 도로 가지", heading_deg: index * 30,
  }));
  input.roadSites.set(cameraId, {directions});
  const {cameras, state} = create(input);
  const result = state.setQuery("GCTV 2-12");
  assert.deepEqual(ids(result), [cameraId]);
  assert.equal(result.entries[0].directionCount, 12);
  state.selectSite(cameraId);
  const chosen = state.selectDirection(11);
  assert.equal(chosen.direction.id, directions[11].id);
  assert.deepEqual(state.snapshot().directions, directions);
  state.setQuery("GCTV 499");
  state.selectSite(cameras[498].id);
  assert.deepEqual(state.selectSite(cameraId), chosen);
  assert.deepEqual(state.setQuery("GCTV 2-13").entries, []);
  assert.equal(state.selectDirection(12), null);
  assert.deepEqual(state.snapshot().selection, chosen);
});

test("missing sites, directionless sites and invalid directions do not replace selection", () => {
  const input = fixture();
  input.roadSites.set(input.cameras[449].id, { directions: [] });
  input.roadSites.delete(input.cameras[450].id);
  input.roadSites.set("not-in-camera-list", { directions: [{ id: "orphan-direction" }] });
  const { cameras, state } = create(input);
  assert.equal(state.selectDirection(0), null);
  assert.equal(state.selectSite("missing"), null);
  assert.equal(state.snapshot().selection, null);
  state.selectSite(cameras[0].id);
  const chosen = state.selectDirection(2);

  for (const id of ["missing", "not-in-camera-list", cameras[449].id, cameras[450].id, null, undefined]) {
    assert.equal(state.selectSite(id), null);
    assert.deepEqual(state.snapshot().selection, chosen);
  }
  for (const index of [-1, 4, 0.5, "0", null, undefined, true, NaN, Infinity]) {
    assert.equal(state.selectDirection(index), null);
    assert.deepEqual(state.snapshot().selection, chosen);
  }
});


test("dynamic installations retain numbers and direction memory across removal and restoration", () => {
  const { cameras, roadSites, state } = create();
  const selected = state.selectSite(cameras[0].id);
  const direction = state.selectDirection(3);
  const camera = { id: 'virtual-session-105', display_number: 1, gctv_number: 105,
    position_status: 'USER_PLACED_VIRTUAL', label: '가상 CCTV 1' };
  roadSites.set(camera.id, {directions: [{id: 'virtual-session-105-1', label: '사용자 지정', heading_deg: 20}]});
  state.setQuery('1');
  state.setCameras([...cameras, camera]);
  assert.deepEqual(ids(state.snapshot()), [cameras[0].id, camera.id]);
  assert.deepEqual(numbers(state.snapshot()), [1, 1]);
  assert.deepEqual(state.snapshot().selection, direction);
  state.syncSelection(camera.id);
  assert.equal(state.snapshot().selectedSite.displayName, '가상 CCTV 1');
  state.setCameras(cameras);
  assert.equal(state.snapshot().selection, null);
  assert.equal(state.selectDirection(0), null);
  state.setCameras([...cameras, camera]);
  assert.equal(state.snapshot().selection, null, 'restoring data does not silently restore active selection');
  assert.deepEqual(state.selectSite(selected.siteId), direction);
  state.syncSelection(null);
  assert.equal(state.snapshot().selection, null);
  assert.deepEqual(state.selectSite(selected.siteId), direction, 'explicit clear retains remembered directions');
  state.setQuery('CCTV 1');
  assert.deepEqual(ids(state.snapshot()), [camera.id]);
  const before = state.snapshot();
  assert.throws(() => state.setCameras([...cameras, camera, camera]), /중복/);
  assert.deepEqual(state.snapshot(), before, 'invalid replacements preserve the prior index');
});
