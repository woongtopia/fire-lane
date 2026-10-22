/* 실제 GIS 검토 도형. 원점 차감은 자료 준비 단계가 끝내며 여기서는 [동, 북]만 쓴다.
   도로 띠는 GIS 최소폭으로 만든 등폭 모형이며 실제 연석 경계가 아니다.
   건물은 대장 높이·명시된 층수 추정 높이로 돌출하며 미확인은 평면으로 남긴다.
   표시용 lift·점 크기는 실측 치수가 아니다.
   Three는 기존 뷰가 넘긴다. renderer·scene·입력 보정·편집 상태를 따로 만들지 않는다. */
import { groundToWorldXYZ } from "../view/ground-frame.js";
import { getPhotoReference } from "./photo-reference.js";
import { getRoadviewBuildingReference, getRoadviewSiteReference } from "./roadview-reference.js";
import { getRoofReference } from "./roof-reference.js";
import { getRoadDisplayWidth, getRoadDisplayPoints, hasDisplayWidth, REVIEW_WIDTH_STATUS, CONNECTION_REVIEW_STATUS } from "./road-width-review.js";
import { buildRoadBoundarySegments } from "./road-boundaries.js";
import { buildRoadJunctionDisplay } from "./road-junctions.js";
import { buildJunctionDisplay, JUNCTION_DISPLAY_ROLE } from "./junction-display.js";

const COLORS = Object.freeze({
  context: 0x9aa7af, selected: 0x0098b4, building: 0xe5d8c2,
  outline: 0x8a8172, landmark: 0xd08a27, origin: 0x087f79,
  registeredBuilding: 0x7faea4, estimatedBuilding: 0xd8cbb5,
  registeredEdge: 0x416f68, estimatedEdge: 0x827463,
  roadBand: 0x657d86, roadEdge: 0x3e606c,
  contextBand: 0xd8e1e5, contextEdge: 0xa2b6c0,
});

function fail(message) {
  throw new Error(`GIS 검토 자료 오류: ${message}`);
}

function pointAt(point, path) {
  if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)) {
    fail(`${path}는 유한한 [동, 북] 좌표여야 한다`);
  }
}

function itemsAt(items, path, minimum = 0) {
  if (!Array.isArray(items) || items.length < minimum) fail(`${path}에 필요한 항목이 없다`);
}

function inspectPolygons(polygons, path, pushPoint) {
  itemsAt(polygons, path, 1);
  for (const [j, polygon] of polygons.entries()) {
    itemsAt(polygon, `${path}[${j}]`, 1);
    for (const [k, ring] of polygon.entries()) {
      const ringPath = `${path}[${j}][${k}]`;
      itemsAt(ring, ringPath, 3);
      ring.forEach((p, n) => pushPoint(p, `${ringPath}[${n}]`));
      const [baseE, baseN] = ring[0];
      const area2 = ring.reduce((sum, p, n) => {
        const q = ring[(n + 1) % ring.length];
        return sum + (p[0] - baseE) * (q[1] - baseN) - (q[0] - baseE) * (p[1] - baseN);
      }, 0);
      if (!Number.isFinite(area2) || area2 === 0) fail(`${ringPath}의 면적이 유효하지 않다`);
    }
  }
}

/** 높이는 준비 단계가 정한다. 화면에서 층수 대체·보정·출처 추측을 하지 않는다. */
function inspectBuildingHeight(building, path) {
  const height = building?.height_m;
  const status = building?.height_status;
  const source = building?.height_source;
  if (height === null) {
    // 높이 근거 필드가 없었던 기존 평면 자료와 명시적인 미확인 상태만 허용한다.
    if ((status === undefined || status === "unknown_actual_height") && source == null) return 0;
    if (status === "UNKNOWN_HEIGHT" && source?.kind === "unknown"
        && source.source_field === null && source.source_value === null
        && source.floors === null && source.height_per_floor_m === null) return 0;
    fail(`${path}의 미확인 높이·출처가 맞지 않는다`);
  }
  if (!Number.isFinite(height) || height <= 0) fail(`${path}.height_m은 양수 유한 높이여야 한다`);
  if (!source || typeof source !== "object" || Array.isArray(source)) fail(`${path}.height_source가 없다`);
  if (status === "REGISTERED_HEIGHT") {
    if (source.kind !== "building_ledger" || source.source_field !== "높이(m)"
        || typeof source.source_value !== "string" || !source.source_value.trim()
        || source.height_per_floor_m !== null) fail(`${path}의 대장 높이 출처가 유효하지 않다`);
    const registered = Number(source.source_value.replaceAll(",", "").trim());
    if (!Number.isFinite(registered) || registered <= 0 || Math.abs(height - registered) > 0.000500001) {
      fail(`${path}의 높이와 대장 원값이 맞지 않는다`);
    }
  } else if (status === "USER_FLOORS_ESTIMATE") {
    if (source.kind !== "user_floors" || source.source_field !== "사용자 지정 층수"
        || !Number.isSafeInteger(source.floors) || source.floors <= 0 || source.source_value !== source.floors
        || !Number.isFinite(source.height_per_floor_m) || source.height_per_floor_m <= 0
        || typeof source.source_note !== "string" || !source.source_note.trim()
        || Math.abs(height - source.floors * source.height_per_floor_m) > 0.000500001) {
      fail(`${path}의 사용자 지정 층수·추정 높이 근거가 유효하지 않다`);
    }
  } else if (status === "LEDGER_FLOORS_ESTIMATE" || status === "GIS_FLOORS_ESTIMATE") {
    const ledger = status === "LEDGER_FLOORS_ESTIMATE";
    if (source.kind !== (ledger ? "building_ledger" : "gis_floors")
        || source.source_field !== (ledger ? "지상층수" : "flo")
        || (ledger ? typeof source.source_value !== "string" || !source.source_value.trim()
          : !Number.isFinite(source.source_value) || source.source_value <= 0)
        || !Number.isFinite(source.floors) || source.floors <= 0
        || !Number.isFinite(source.height_per_floor_m) || source.height_per_floor_m <= 0) {
      fail(`${path}의 층수 추정 근거가 유효하지 않다`);
    }
    const sourceFloors = ledger ? Number(source.source_value.replaceAll(",", "").trim()) : source.source_value;
    if (!Number.isFinite(sourceFloors) || sourceFloors !== source.floors) fail(`${path}의 층수와 원값이 맞지 않는다`);
    // 준비 단계의 0.001m 직렬화 반올림만 허용한다. 표시 높이를 다시 계산해 덮지 않는다.
    const estimate = source.floors * source.height_per_floor_m;
    if (!Number.isFinite(estimate) || Math.abs(height - estimate) > 0.000500001) {
      fail(`${path}의 높이와 층수 추정 근거가 맞지 않는다`);
    }
  } else {
    fail(`${path}.height_status를 지원하지 않는다`);
  }
  return height;
}

/** 전체 좌표를 먼저 검사한다. 입력 bounds만 믿고 빈/NaN 도형에 카메라를 맞추지 않는다. */
export function inspectGisCandidates(data) {
  if (data?.kind !== "REAL_GIS_REVIEW") fail("실제 GIS 검토 자료가 아니다");
  const frame = data.frame;
  if (frame?.source_crs !== "EPSG:4326" || frame.metric_crs !== "EPSG:5186"
      || frame.units !== "m" || frame.height_axis !== "up"
      || !Array.isArray(frame.ground_axes) || frame.ground_axes.join(",") !== "east,north") {
    fail("좌표계·단위·축이 맞지 않는다");
  }
  pointAt(frame.origin, "frame.origin");
  itemsAt(data.roads, "roads");
  itemsAt(data.buildings, "buildings");
  itemsAt(data.landmarks, "landmarks");
  const points = [];
  let maxHeight = 0;
  const pushPoint = (point, path) => { pointAt(point, path); points.push(point); };
  for (const [i, road] of data.roads.entries()) {
    itemsAt(road?.points, `roads[${i}].points`, 2);
    if (typeof road.selected !== "boolean") fail(`roads[${i}].selected가 없다`);
    road.points.forEach((p, j) => pushPoint(p, `roads[${i}].points[${j}]`));
    const width = road.width_display;
    if (width !== undefined) {
      const path = `roads[${i}].width_display`;
      if (width?.status === "GIS_DERIVED_MIN_WIDTH") {
        if (!Number.isFinite(width.width_m) || width.width_m <= 0
            || width.source_field !== "width_min_m"
            || !["ngii1k", "ngii", "silpok", "field"].includes(width.source)) fail(`${path}의 폭·출처가 유효하지 않다`);
        inspectPolygons(width.polygons, `${path}.polygons`, pushPoint);
      } else if (!["MISSING_WIDTH", "INVALID_WIDTH", "MISSING_SOURCE"].includes(width?.status)
          || width.width_m !== null || !Array.isArray(width.polygons) || width.polygons.length) {
        fail(`${path}에 유효한 폭이 없는 도로 띠가 있다`);
      }
    }
    if (road.width_review !== undefined) {
      const review = road.width_review, range = review?.evidence?.range_m;
      if (![REVIEW_WIDTH_STATUS, CONNECTION_REVIEW_STATUS].includes(review?.status) || review.field_verified !== false
          || !Number.isFinite(review.width_m) || review.width_m <= 0
          || !/^[a-f0-9]{64}$/.test(review.source_manifest_sha256)) {
        fail(`roads[${i}].width_review의 표시 보정 근거가 유효하지 않다`);
      }
      if (review.status === CONNECTION_REVIEW_STATUS) {
        if (review.width_basis !== "GIS_MIN_WIDTH_RETAINED" || width?.status !== "GIS_DERIVED_MIN_WIDTH"
            || review.width_m !== width.width_m || review.source !== width.source || review.source_field !== width.source_field
            || review.evidence?.method !== "USER_REQUESTED_CONNECTION" || range !== null
            || review.evidence?.sample_count !== null || review.geometry_adjustment?.kind !== "smooth_connection") {
          fail(`roads[${i}].width_review의 접속부 보정·GIS 폭 유지 근거가 유효하지 않다`);
        }
      } else if (review.width_basis !== "USER_MAP_RANGE_MIDPOINT" || review.source !== "user_naver_map_distance"
          || review.source_field !== "proposed_width_m" || review.evidence?.method !== "USER_NAVER_MAP_DISTANCE"
          || !Array.isArray(range) || range.length !== 2 || !range.every(Number.isFinite)
          || range[0] <= 0 || range[0] > review.width_m || range[1] < review.width_m
          || !Number.isSafeInteger(review.evidence.sample_count) || review.evidence.sample_count <= 0
          || !["east_preserve_west", "symmetric"].includes(review.expansion_side)) {
        fail(`roads[${i}].width_review의 지도 측정 보정 근거가 유효하지 않다`);
      }
      itemsAt(review.display_points, `roads[${i}].width_review.display_points`, 2);
      review.display_points.forEach((p, j) => pushPoint(p, `roads[${i}].width_review.display_points[${j}]`));
      inspectPolygons(review.polygons, `roads[${i}].width_review.polygons`, pushPoint);
    }
  }
  for (const [i, building] of data.buildings.entries()) {
    maxHeight = Math.max(maxHeight, inspectBuildingHeight(building, `buildings[${i}]`));
    inspectPolygons(building.polygons, `buildings[${i}].polygons`, pushPoint);
  }
  data.landmarks.forEach((landmark, i) => pushPoint(landmark?.point, `landmarks[${i}].point`));
  if (!points.length) fail("그릴 좌표가 없다");
  if (!Array.isArray(data.bounds) || data.bounds.length !== 4 || !data.bounds.every(Number.isFinite)
      || data.bounds[0] > data.bounds[2] || data.bounds[1] > data.bounds[3]) {
    fail("bounds가 유효하지 않다");
  }
  const bounds = points.reduce((b, [e, n]) => [Math.min(b[0], e), Math.min(b[1], n),
    Math.max(b[2], e), Math.max(b[3], n)], [Infinity, Infinity, -Infinity, -Infinity]);
  if (!Number.isFinite(bounds[2] - bounds[0]) || !Number.isFinite(bounds[3] - bounds[1])) {
    fail("좌표 범위가 유효하지 않다");
  }
  return { points, bounds, maxHeight };
}

/** 외곽 하나와 내부 빈 공간을 그대로 Shape에 옮긴다. MultiPolygon도 각각 별도 면이다. */
function footprintShape(THREE, rings) {
  const pathOf = (ring, PathClass) => {
    const path = new PathClass();
    ring.forEach(([e, n], i) => i ? path.lineTo(e, n) : path.moveTo(e, n));
    path.closePath();
    return path;
  };
  const shape = pathOf(rings[0], THREE.Shape);
  shape.holes = rings.slice(1).map((ring) => pathOf(ring, THREE.Path));
  return shape;
}

export function createGisObjects(THREE, data, { photoReference = false, junctionDisplayReview } = {}) {
  const inspected = inspectGisCandidates(data);
  const displayOnlyJunctions = buildJunctionDisplay(data, junctionDisplayReview);
  const photo = photoReference ? getPhotoReference(data) : null;
  const points = [...inspected.points];
  const bounds = [...inspected.bounds];
  let maxHeight = inspected.maxHeight;
  for (const building of photo?.buildings || []) {
    maxHeight = Math.max(maxHeight, building.height_m);
    for (const point of building.polygons.flat(2)) {
      points.push(point);
      bounds[0] = Math.min(bounds[0], point[0]); bounds[1] = Math.min(bounds[1], point[1]);
      bounds[2] = Math.max(bounds[2], point[0]); bounds[3] = Math.max(bounds[3], point[1]);
    }
  }
  const group = new THREE.Group();
  group.name = "실제 GIS 후보 검토";
  const junctionDisplay = buildRoadJunctionDisplay(data.roads);
  const junctionRoads = new Map(junctionDisplay.roads.map((road) => [road.id, road]));
  const junctionChanges = new Map(junctionDisplay.adjustments.map((change) => [change.id, change]));
  // 현실감 모드의 다듬어진 면과 같은 경계. 페인트 두께는 도로 폭에서 빼지 않는다.
  group.userData.roadBoundarySegments = buildRoadBoundarySegments(junctionDisplay.roads);
  group.userData.roadJunctionAdjustments = junctionDisplay.adjustments;
  group.userData.junctionDisplayOnly = displayOnlyJunctions;
  if (photo) group.userData.roadviewSite = getRoadviewSiteReference();
  // 붙이기 전 실패한 건물 geometry·material도 정리한다. 성공 시에는 기존 content 트리가 소유한다.
  const buildingResources = new Set();
  const own = (resource) => { buildingResources.add(resource); return resource; };
  const geometryOf = (coordinates, lift) => new THREE.BufferGeometry().setFromPoints(
    coordinates.map((p) => new THREE.Vector3(...groundToWorldXYZ(p, lift))),
  );
  const attach = (object, role, source) => {
    object.userData = { role, id: source.id, sourceId: source.source_id };
    group.add(object);
    return object;
  };
  const attachBuilding = (object, role, building) => {
    attach(object, role, building);
    Object.assign(object.userData, {
      height_m: building.height_m,
      height_status: building.height_status,
      height_source: building.height_source,
      editable: false, fixed: true,
    });
    if (building.photoReference) {
      object.userData.photoReference = building.photoReference;
      object.visible = false; // 원본 자료 모드에서는 보완 도형을 숨긴다.
    } else if (photo?.replacementSourceIds.includes(building.source_id)) {
      object.userData.photoReplaced = true;
    }
    if (photo && role === "gis_building" && !building.areaExpansion) {
      const reference = getRoadviewBuildingReference(building);
      if (reference) object.userData.roadviewReference = reference;
    }
    return object;
  };
  try {
    for (const patch of displayOnlyJunctions.patches) {
      for (const rings of patch.polygons) {
        const geometry = own(new THREE.ShapeGeometry(footprintShape(THREE, rings)));
        geometry.rotateX(-Math.PI / 2);
        // 확인된 폭 면보다 낮게 두어 겹친 곳의 원래 도로·마스크를 가리지 않는다.
        geometry.translate(0, 0.0005, 0);
        const band = attach(new THREE.Mesh(geometry, own(new THREE.MeshBasicMaterial({
          color: 0x8b949e, side: THREE.DoubleSide,
        }))), JUNCTION_DISPLAY_ROLE, patch);
        Object.assign(band.userData, { displayOnly: true, widthStatus: "UNKNOWN", widthM: null,
          label: patch.label, editable: false, fixed: true, sources: patch.sources });
        band.visible = true;
      }
    }
    for (const road of data.roads) {
      const width = getRoadDisplayWidth(road);
      const displayPoints = getRoadDisplayPoints(road);
      if (hasDisplayWidth(width)) {
        for (const rings of width.polygons) {
          const geometry = new THREE.ShapeGeometry(footprintShape(THREE, rings));
          geometry.rotateX(-Math.PI / 2);
          geometry.translate(0, road.selected ? 0.005 : 0.001, 0);
          const band = attach(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
            color: road.selected ? COLORS.roadBand : COLORS.contextBand, side: THREE.DoubleSide,
          })), "gis_min_width_band", road);
          band.userData.widthM = width.width_m;
          band.userData.widthSource = width.source;
          band.userData.widthStatus = width.status;
          band.userData.widthReviewId = width.review_id ?? null;
          if (junctionChanges.has(road.id)) band.userData.junctionReplaced = true;
          for (const ring of rings) {
            attach(new THREE.LineLoop(geometryOf(ring, road.selected ? 0.008 : 0.002),
              new THREE.LineBasicMaterial({ color: road.selected ? COLORS.roadEdge : COLORS.contextEdge })), "gis_min_width_edge", road);
          }
        }
        if (junctionChanges.has(road.id)) {
          const displayWidth = getRoadDisplayWidth(junctionRoads.get(road.id));
          for (const rings of displayWidth.polygons) {
            const geometry = own(new THREE.ShapeGeometry(footprintShape(THREE, rings)));
            geometry.rotateX(-Math.PI / 2);
            geometry.translate(0, road.selected ? 0.005 : 0.001, 0);
            const band = attach(new THREE.Mesh(geometry, own(new THREE.MeshBasicMaterial({
              color: road.selected ? COLORS.roadBand : COLORS.contextBand, side: THREE.DoubleSide,
            }))), "gis_road_junction_band", road);
            band.visible = false;
            Object.assign(band.userData, { realisticOnly: true, widthM: width.width_m,
              widthSource: width.source, widthStatus: width.status,
              junctionAdjustment: junctionChanges.get(road.id) });
          }
        }
      }
      const centerline = attach(new THREE.Line(geometryOf(displayPoints, 0.06), new THREE.LineBasicMaterial({
        color: road.selected ? COLORS.selected : COLORS.context,
        transparent: !road.selected, opacity: road.selected ? 1 : 0.65,
      })), "gis_road_centerline", road);
      Object.assign(centerline.userData, {
        widthM: hasDisplayWidth(width) ? width.width_m : null,
        widthStatus: width?.status ?? "MISSING_WIDTH",
      });
      if (road.selected) {
        // 화면 픽셀 크기 표식이며 도로 폭이나 경계가 아니다.
        attach(new THREE.Points(geometryOf(displayPoints, 0.07), new THREE.PointsMaterial({
          color: COLORS.selected, size: 3, sizeAttenuation: false,
        })), "gis_road_vertices", road);
      }
    }
    for (const building of [...data.buildings, ...(photo?.buildings || [])]) {
      const raised = building.height_m !== null;
      const registered = building.height_status === "REGISTERED_HEIGHT";
      const color = !raised ? COLORS.building : registered ? COLORS.registeredBuilding : COLORS.estimatedBuilding;
      for (const rings of building.polygons) {
        const shape = footprintShape(THREE, rings);
        const geometry = own(raised ? new THREE.ExtrudeGeometry(shape, {
          depth: building.height_m, bevelEnabled: false, steps: 1,
        }) : new THREE.ShapeGeometry(shape));
        geometry.rotateX(-Math.PI / 2);
        geometry.translate(0, 0.02, 0); // z-fighting 방지용 lift. 지형·건물 바닥고가 아니다.
        const material = own(new THREE.MeshStandardMaterial({
          color, side: THREE.DoubleSide, roughness: 0.92, metalness: 0,
          flatShading: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
        }));
        const mesh = attachBuilding(new THREE.Mesh(geometry, material), raised ? "gis_building" : "gis_building_footprint", building);
        if (photo && raised && !mesh.userData.photoReplaced && !building.areaExpansion) mesh.userData.roofReference = getRoofReference(building, rings);
        if (raised) {
          // 지붕·바닥 경계와 벽면 모서리만 그린다. 내부 구멍의 벽면도 유지한다.
          const edgeGeometry = own(new THREE.EdgesGeometry(geometry, 25));
          const edgeMaterial = own(new THREE.LineBasicMaterial({
            color: registered ? COLORS.registeredEdge : COLORS.estimatedEdge,
            transparent: true, opacity: 0.75,
          }));
          attachBuilding(new THREE.LineSegments(edgeGeometry, edgeMaterial), "gis_building_outline", building);
        } else {
          for (const ring of rings) {
            const ringGeometry = own(geometryOf(ring, 0.035));
            const ringMaterial = own(new THREE.LineBasicMaterial({ color: COLORS.outline }));
            attachBuilding(new THREE.LineLoop(ringGeometry, ringMaterial), "gis_building_outline", building);
          }
        }
      }
    }
    for (const landmark of data.landmarks) {
      const origin = landmark.point[0] === 0 && landmark.point[1] === 0;
      const color = origin ? COLORS.origin : COLORS.landmark;
      const ring = new THREE.RingGeometry(origin ? 1.3 : 0.9, origin ? 1.65 : 1.2, 40);
      ring.rotateX(-Math.PI / 2);
      const marker = attach(new THREE.Mesh(ring,
        new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide })), "gis_landmark", landmark);
      marker.position.set(...groundToWorldXYZ(landmark.point, 0.09));
      attach(new THREE.Points(geometryOf([landmark.point], 0.1), new THREE.PointsMaterial({
        color, size: origin ? 8 : 6, sizeAttenuation: false,
      })), "gis_landmark_point", landmark);
    }
    return { group, points, bounds, maxHeight,
      roadDisplay: { data: data.roads, realistic: junctionDisplay.roads } };
  } catch (error) {
    group.traverse((object) => {
      if (object.geometry) buildingResources.add(object.geometry);
      if (object.material) [].concat(object.material).forEach((material) => buildingResources.add(material));
    });
    buildingResources.forEach((resource) => resource.dispose());
    group.clear();
    throw error;
  }
}
