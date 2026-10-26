import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  captureCameraRegistration, getCaptureRegistrationError, REGISTERED_GCTV_ONLY,
} from "./camera-registration.js";
import { mergeCctvExpansion } from "./expansion-review.js";
import { mergeGisExpansion } from "../gis/expansion.js";

const stableId = "CCTV-3e3901698cac531b95efc23c717fac6a";
const secondStableId = "CCTV-1198976540e158cf8d32e5a83a5ca80e";
const registeredCamera = (index = 56, id = stableId) => ({
  id: `gis-cctv-site-${index}`,
  source_feature_index: index,
  position_status: "GIS_POSITION_UNVERIFIED",
  source_properties: { cctv_site_id: id },
});
const selection = () => ({ siteId: "gis-cctv-site-56", directionIndex: 0 });
const fixture = () => ({ cameras: [registeredCamera(), registeredCamera(51, secondStableId)] });
const metadata = (current, snapshot) => ({ site_id: current.siteId, ...snapshot });
function assertUnavailable(snapshot) {
  assert.equal(snapshot.cctv_site_id, null);
  assert.equal(snapshot.source_feature_index, null);
  assert.ok(snapshot.registration_reason, "local capture must retain a useful registration failure reason");
  assert.ok(getCaptureRegistrationError(metadata(selection(), snapshot)), "API registration must reject the capture");
}

test("registered GCTV uses its source ID regardless of display order or camera direction", () => {
  const data = fixture(), before = structuredClone(data);
  for (const cameras of [data.cameras, [...data.cameras].reverse()]) {
    for (const directionIndex of [0, 1, 3]) {
      const current = { ...selection(), directionIndex };
      const snapshot = captureCameraRegistration(current, { cameras });
      assert.deepEqual(snapshot, {
        cctv_site_id: stableId, source_feature_index: 56, registration_reason: null,
      });
      assert.equal(getCaptureRegistrationError(metadata(current, snapshot)), null);
    }
  }
  assert.deepEqual(data, before, "registration lookup must not reorder or change source data");
});

test("capture registration stays fixed when the active selection and source records later change", () => {
  const current = selection(), data = fixture();
  const snapshot = metadata(current, captureCameraRegistration(current, data));
  current.siteId = "gis-cctv-site-51";
  current.directionIndex = 1;
  data.cameras[0].source_properties.cctv_site_id = secondStableId;
  assert.equal(snapshot.site_id, "gis-cctv-site-56");
  assert.equal(snapshot.cctv_site_id, stableId);
  assert.equal(snapshot.source_feature_index, 56);
  assert.equal(getCaptureRegistrationError(snapshot), null);
});

test("missing registration data returns a local-capture snapshot but blocks API registration", () => {
  for (const data of [undefined, null, {}, { cameras: [] }, { cameras: {} }, { cameras: [registeredCamera(51, secondStableId)] }]) {
    assertUnavailable(captureCameraRegistration(selection(), data));
  }
  assertUnavailable(captureCameraRegistration(null, fixture()));
});

test("source index and ID mismatch, invalid IDs and duplicate mappings cannot silently bind another GCTV", () => {
  const mutations = [
    data => { delete data.cameras[0].source_feature_index; },
    data => { data.cameras[0].source_feature_index = "56"; },
    data => { data.cameras[0].source_feature_index = 51; },
    data => { data.cameras[0].source_feature_index = -1; },
    data => { data.cameras[0].source_feature_index = 56.5; },
    data => { data.cameras[0].source_feature_index = NaN; },
    data => { delete data.cameras[0].source_properties; },
    data => { delete data.cameras[0].source_properties.cctv_site_id; },
    data => { data.cameras[0].source_properties.cctv_site_id = null; },
    data => { data.cameras[0].source_properties.cctv_site_id = 56; },
    data => { data.cameras[0].source_properties.cctv_site_id = "GCTV4"; },
    data => { data.cameras[0].source_properties.cctv_site_id = ` ${stableId}`; },
    data => { data.cameras[0].source_properties.cctv_site_id = stableId.toUpperCase(); },
    data => { data.cameras[0].source_properties.cctv_site_id = stableId.slice(0, -1); },
    data => { data.cameras.push(structuredClone(data.cameras[0])); },
    data => { data.cameras[1].source_properties.cctv_site_id = stableId; },
  ];
  for (const mutate of mutations) {
    const data = fixture();
    mutate(data);
    assertUnavailable(captureCameraRegistration(selection(), data));
  }
  const unrelated = registeredCamera();
  unrelated.id = "gctv-4";
  assertUnavailable(captureCameraRegistration({ siteId: unrelated.id }, { cameras: [unrelated] }));
});

test("user-installed virtual cameras cannot impersonate a registered GCTV through a borrowed ID", () => {
  const snapshot = {
    site_id: "gis-cctv-site-56", cctv_site_id: stableId,
    source_feature_index: 56, registration_reason: null,
  };
  for (const virtualFlag of [
    { installation: { kind: "USER_PLACED_VIRTUAL" } },
    { position_status: "USER_PLACED_VIRTUAL" },
  ]) {
    const result = captureCameraRegistration({ ...selection(), ...virtualFlag }, fixture());
    assertUnavailable(result);
    assert.equal(result.registration_reason, REGISTERED_GCTV_ONLY);
    const source = { ...registeredCamera(), ...virtualFlag };
    assert.equal(captureCameraRegistration(selection(), { cameras: [source] }).registration_reason, REGISTERED_GCTV_ONLY);
    assert.equal(getCaptureRegistrationError({ ...snapshot, ...virtualFlag }), REGISTERED_GCTV_ONLY);
  }
});

test("old or inconsistent capture metadata must be recaptured before common API submission", () => {
  const valid = metadata(selection(), captureCameraRegistration(selection(), fixture()));
  for (const invalid of [
    null, undefined, {}, { site_id: valid.site_id },
    { ...valid, cctv_site_id: null },
    { ...valid, source_feature_index: "56" },
    { ...valid, source_feature_index: 51 },
    { ...valid, site_id: "GCTV4" },
    { ...valid, registration_reason: "원천 자료 불일치" },
  ]) assert.ok(getCaptureRegistrationError(invalid));
});

const snapshotPaths = {
  baseSite: new URL("../gis/generated/site.json", import.meta.url),
  baseData: new URL("./generated/cameras.json", import.meta.url),
  gisExtension: new URL("../gis/generated/expansion.json", import.meta.url),
  extension: new URL("./generated/camera-expansion.json", import.meta.url),
  source: new URL("../../web/data/cctv.geojson", import.meta.url),
};
const snapshotOptions = { skip: !Object.values(snapshotPaths).every(existsSync)
  && "로컬 GIS/GCTV 확장 생성 자료가 없어 실제 104개 CCTV 대조를 건너뜁니다." };
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

test("all 104 actual expanded GCTVs preserve the GIS stable ID, including GCTV4 and the added sites", snapshotOptions, () => {
  const bytes = Object.fromEntries(Object.entries(snapshotPaths).map(([key, path]) => [key, readFileSync(path)]));
  const data = Object.fromEntries(Object.entries(bytes).map(([key, value]) => [key, JSON.parse(value)]));
  const hashes = { site: hash(bytes.baseSite), baseCameras: hash(bytes.baseData), gisExpansion: hash(bytes.gisExtension) };
  const expandedSite = mergeGisExpansion(data.baseSite, data.gisExtension, hashes.site);
  const merged = mergeCctvExpansion(data.baseData, data.baseSite, expandedSite, data.extension, hashes);
  assert.equal(merged.cameras.length, 104);
  assert.equal(data.extension.cameras.length, 100);
  assert.equal(data.source.features.length, 104);
  assert.equal(merged.cameras[3].id, "gis-cctv-site-56", "GCTV4 source mapping changed");
  assert.equal(captureCameraRegistration({ siteId: merged.cameras[3].id }, merged.data).cctv_site_id, stableId);
  const reordered = { cameras: [...merged.cameras].reverse() };
  const seen = new Set();
  for (const camera of merged.cameras) {
    const current = { siteId: camera.id };
    const snapshot = captureCameraRegistration(current, merged.data);
    const expected = data.source.features[camera.source_feature_index].properties.cctv_site_id;
    assert.equal(snapshot.cctv_site_id, expected, `${camera.id}: source GIS ID changed`);
    assert.equal(snapshot.source_feature_index, camera.source_feature_index);
    assert.equal(snapshot.registration_reason, null);
    assert.equal(getCaptureRegistrationError(metadata(current, snapshot)), null);
    assert.deepEqual(captureCameraRegistration(current, reordered), snapshot, `${camera.id}: positional lookup leaked into identity`);
    seen.add(snapshot.cctv_site_id);
  }
  assert.equal(seen.size, 104);
});
