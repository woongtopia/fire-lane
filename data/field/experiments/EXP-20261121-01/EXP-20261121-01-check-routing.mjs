/* EXP-20261121-01: saved real AI response -> existing GIS assessment and routing.
 * Usage: node <this-file> [saved-road-widths.json] > <routing-result.json>
 * Reads files only; no network, inference, source-data mutation or browser checks.
 * Each target uses two explicit points inside one of its actual line spans.
 * A GIS-only positive control must snap to and traverse that exact road first.
 * This checks road inclusion/exclusion, not a complete dispatch trip or field safety.
 */
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import vm from "node:vm";

const repo = new URL("../../../../", import.meta.url);
const local = path => new URL(path, repo);
const json = path => JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
const input = process.argv[2]
  ? resolve(process.argv[2])
  : fileURLToPath(new URL("EXP-20261121-01-road-widths.json", import.meta.url));
const close = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) < 1e-9;
const samePoint = (a, b) => Array.isArray(a) && Array.isArray(b)
  && close(a[0], b[0]) && close(a[1], b[1]);
const requireValue = (condition, message) => { if (!condition) throw new Error(message); };
const targetPhotos = [7, 8, 9, 10, 11].map(n => `photo-1120-${String(n).padStart(2, "0")}`)
  .concat([1, 2, 3, 4, 5, 6].map(n => `photo-frame-${String(n).padStart(2, "0")}`));

function insideSpan(feature) {
  requireValue(feature.geometry?.type === "LineString", "Target is not a LineString");
  const coordinates = feature.geometry.coordinates;
  let selected = null;
  // This only chooses test input coordinates; projection and routing stay in route.js.
  for (let i = 1; i < coordinates.length; i++) {
    const a = coordinates[i - 1], b = coordinates[i];
    const square = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
    if (Number.isFinite(square) && square > 0 && (!selected || square > selected.square))
      selected = {index: i - 1, a, b, square};
  }
  requireValue(selected, "Target has no usable coordinate span");
  const point = fraction => selected.a.slice(0, 2)
    .map((value, axis) => value + fraction * (selected.b[axis] - value));
  return {coordinate_span_index: selected.index, from: point(0.25), to: point(0.75)};
}

function summary(route, targetId) {
  return {
    ok: route?.ok === true, code: route?.code ?? null, reason: route?.reason ?? null,
    meters: route?.meters ?? null, cost: route?.cost ?? null,
    cost_mode: route?.costMode ?? null,
    road_ids: (route?.features ?? []).map(feature => feature.properties.seg_uid),
    contains_target: route?.features?.some(feature => feature.properties.seg_uid === targetId) ?? false,
    access: route?.access ?? [],
  };
}

function checkExactAccess(route, from, to, label) {
  requireValue(route.access?.length === 2, `${label}: both snapped endpoints are missing`);
  for (const [index, point] of [from, to].entries()) {
    const access = route.access[index];
    requireValue(access.selection === "manual" && access.unverified === false
      && samePoint(access.roadCoordinate, point) && Number.isFinite(access.distance)
      && access.distance < 0.001, `${label}: endpoint ${index} moved or was not precisely snapped`);
  }
}

async function main() {
  globalThis.CONFIG = vm.runInNewContext(readFileSync(local("web/config.js"), "utf8") + "\nCONFIG;");
  const [{S}, policy, {photoWidthObservations}, routing, {vColor}] = await Promise.all([
    import(local("web/js/state.js")),
    import(local("web/js/road-assessment/width-policy.js")),
    import(local("web/js/demo/road-widths.js")),
    import(local("web/js/ui/route.js")),
    import(local("web/js/verdict.js")),
  ]);
  const response = json(input);
  requireValue(response.schema === "firelane.road-widths.v2" && !response.error
    && response.running === false && Array.isArray(response.roads),
  "Expected a completed /api/road-widths response, without an API-level error");
  const features = json(local("web/data/segments.geojson")).features;
  const associations = json(local("web/demo-road-photos.json")).associations;
  const allPhotos = json(local("web/demo-photo-sites.json")).groups
    .flatMap(group => group.photos.map(photo => ({...photo, site_id: group.siteId})));
  const cards = json(local("web/data/fleet_vehicles.json")).vehicles;
  const vehicle = globalThis.CONFIG.fleet.find(entry => entry.id === globalThis.CONFIG.fleetDefault);
  requireValue(vehicle?.id === "pump-js" && vehicle.vehicles.length === vehicle.count,
    "Default vehicle is not the expected pump-js card group");
  const widths = vehicle.vehicles.map(plate => cards.find(card => card.plate === plate)?.width_mm);
  requireValue(widths.every(value => Number.isFinite(value) && value > 0), "Default vehicle cards are incomplete");
  const vehicleWidth = Math.max(...widths) / 1000;
  requireValue(close(vehicleWidth, 2.410), "Default pump-js width changed; review the experiment input");

  const byFeature = new Map(features.map(feature => [feature.properties.seg_uid, feature]));
  const byRoad = new Map(response.roads.map(road => [road.road_id, road]));
  requireValue(byRoad.size === response.roads.length, "Response contains duplicate road IDs");
  const observations = response.roads.flatMap(road => road.observations ?? []);
  requireValue(observations.every(item => ["estimated", "unavailable", "failed"].includes(item.status)),
    "Response still contains unfinished or unsupported photo states");
  requireValue(new Set(observations.map(item => item.photo_id)).size === observations.length,
    "Response contains duplicate photo IDs");
  const targets = new Map();
  for (const photoId of targetPhotos) {
    const matches = associations.filter(item => item.photo_url.endsWith(`/${photoId}.jpg`));
    requireValue(matches.length === 1, `${photoId}: expected exactly one declared road association`);
    const association = matches[0], roadId = association.road_id;
    const photo = allPhotos.find(item => item.url === association.photo_url);
    const observation = observations.find(item => item.photo_id === photoId);
    requireValue(photo && observation?.road_id === roadId && byFeature.has(roadId),
      `${photoId}: photo, response or published road association is missing/mismatched`);
    const digest = createHash("sha256").update(readFileSync(local(`web/${association.photo_url.replace(/^\.\//, "")}`))).digest("hex");
    requireValue(observation.source_sha256 === digest, `${photoId}: response is not for the current image bytes`);
    requireValue(close(observation.reference_width_m, byFeature.get(roadId).properties.width_min_m),
      `${photoId}: response reference width does not match the published road`);
    if (!targets.has(roadId)) targets.set(roadId, []);
    targets.get(roadId).push({photo_id: photoId, site_id: photo.site_id,
      label: photo.label, sha256: digest});
  }
  requireValue(targets.size === 10, "Expected 11 new photos associated with exactly 10 roads");
  // Adapter for the saved live response. No static snapshot fallback and no HTTP calls.
  const store = {get: id => ({connection: "online", source: "live", running: false,
    pollExpired: false, apiAbsent: false, road: byRoad.get(id) ?? null})};
  const aiPolicy = policy.widthEdgePolicy(vehicleWidth, {photoStore: store, forRouting: true});
  const gisPolicy = policy.widthEdgePolicy(vehicleWidth);
  const overview = policy.evaluateWidthOverview(features, vehicleWidth, {photoStore: store});
  const overviewById = new Map(overview.evaluatedFeatures.map(feature => [feature.properties.seg_uid, feature.properties]));
  // initRoute's map setup is stubbed; the production graph and route functions are unchanged.
  S.DATA = {segRaw: features};
  S.map = {addSource() {}, addLayer() {}, hasImage: () => true};
  routing.initRoute(json(local("web/data/route_vehicle.json")));
  const rows = [];
  for (const [roadId, photos] of targets) {
    const feature = byFeature.get(roadId), properties = feature.properties;
    const row = {road_id: roadId, road_name: properties.road_name,
      reference_width_m: properties.width_min_m, length_m: properties.length_m, photos,
      errors: [], route_checks: []};
    rows.push(row);
    try {
      const evidence = photoWidthObservations(roadId, properties.width_min_m, store);
      const decision = aiPolicy(properties, {meters: properties.length_m});
      const overviewProperties = overviewById.get(roadId);
      const keys = ["demo_verdict", "demo_effective_verdict", "demo_margin_m", "demo_weight",
        "demo_required_width_m", "demo_corrected_width_m", "demo_effective_width_m",
        "demo_width_source", "demo_photo_id", "demo_photo_count", "demo_photo_total", "demo_ai_complete"];
      requireValue(keys.every(key => overviewProperties[key] === decision.properties[key]),
        "Displayed overview differs from the routing edge policy");
      row.evidence = {kind: evidence.kind, total: evidence.total, accepted: evidence.observations.length,
        reason: evidence.reason, observations: byRoad.get(roadId).observations.map(item => ({
          photo_id: item.photo_id, status: item.status, width_m: item.width_m, reason: item.reason,
          reference_width_m: item.reference_width_m, ratio: item.ratio,
        }))};
      row.assessment = {denied: decision.denied, cost: decision.cost,
        rgb: vColor(decision.properties.demo_effective_verdict),
        passability_label: policy.widthPassabilityText(decision.properties.demo_effective_verdict),
        ...Object.fromEntries(Object.entries(decision.properties).filter(([key]) => key.startsWith("demo_")))};
      requireValue(evidence.total === photos.length,
        "Unexpected photo evidence count for this newly associated road");
      const expected = decision.denied ? "blocked_endpoint" : decision.cost === null ? "missing_cost" : "included";
      row.expected_routing = expected;
      row.probe = insideSpan(feature);
      for (const reverse of [false, true]) {
        const from = reverse ? row.probe.to : row.probe.from;
        const to = reverse ? row.probe.from : row.probe.to;
        const places = [from, to].map(c => ({c, roadC: c}));
        const control = routing.computeRouteChoices(...places, {edgePolicy: gisPolicy});
        const actual = routing.computeRouteChoices(...places, {edgePolicy: aiPolicy});
        for (const name of ["fast", "safe"]) {
          const check = {direction: reverse ? "reverse" : "forward", candidate: name,
            expected, control: summary(control[name], roadId), actual: summary(actual[name], roadId),
            passed: false, error: null};
          row.route_checks.push(check);
          try {
            requireValue(control[name]?.ok && control[name].meters > 0
              && control[name].features.length > 0
              && control[name].features.every(part => part.properties.seg_uid === roadId),
            "GIS positive control did not exclusively traverse the target; snap/geometry is ambiguous");
            checkExactAccess(control[name], from, to, "GIS control");
            checkExactAccess(actual[name], from, to, "AI policy");
            if (expected === "included") {
              requireValue(actual[name].ok && check.actual.contains_target,
                "An eligible target road was not traversed");
              requireValue(actual[name].features[0].properties.seg_uid === roadId
                && actual[name].features.at(-1).properties.seg_uid === roadId,
              "AI route snapped to a different endpoint road");
            } else {
              requireValue(!actual[name].ok && actual[name].code === expected && !check.actual.contains_target,
                `Expected explicit target exclusion (${expected}); a detour or different failure is not accepted`);
            }
            check.passed = true;
          } catch (error) {
            check.error = error.message;
            row.errors.push(`${check.direction}/${name}: ${error.message}`);
          }
        }
      }
    } catch (error) { row.errors.push(error.message); }
    row.validation_passed = row.errors.length === 0 && row.route_checks.length === 4;
  }
  return {
    experiment_id: "EXP-20261121-01", input,
    purpose: "Saved real AI results through existing display policy and exact on-road bidirectional routing",
    scope: "10 roads, 11 new photos; manual interior points; GIS-only positive control; fast and safe both directions",
    limitations: ["No physical-width or real-vehicle safety validation", "No complete fire-station-to-destination dispatch trip",
      "No browser rendering verification; the map adapter is a stub", "Failed/unavailable AI remains failed/unavailable"],
    vehicle: {id: vehicle.id, width_m: vehicleWidth, basis: "maximum registered width of the default fleet card group",
      raw_pass_line_m: policy.demoPassLine(vehicleWidth), deduction_m: policy.WIDTH_DEDUCTION_M,
      caution_margin_m: policy.CAUTION_MARGIN_M},
    response_counts: {roads: response.roads.length, photos: observations.length},
    overview_counts: overview.displayVerdicts,
    validation_passed: rows.every(row => row.validation_passed),
    route_checks: {total: rows.reduce((n, row) => n + row.route_checks.length, 0),
      passed: rows.reduce((n, row) => n + row.route_checks.filter(check => check.passed).length, 0)},
    roads: rows,
  };
}

try {
  const result = await main();
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  if (!result.validation_passed) process.exitCode = 1;
} catch (error) {
  process.stdout.write(JSON.stringify({experiment_id: "EXP-20261121-01", input,
    validation_passed: false, error: error.message}, null, 2) + "\n");
  process.exitCode = 1;
}
