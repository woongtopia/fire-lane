/* scene3d/core/scene-package.js — ScenePackage 읽기와 입력 검증
   ════════════════════════════════════════════════════════════
   계약 정본은 src/contracts/scene_package_draft.json 이다(합의 전 초안).
   지원 버전·열거값은 그 파일에서 읽는다. 아래 상수는 이 코드가 뜻을 붙여
   쓰는 이름뿐이며, readContract 가 계약 파일과 같은지 먼저 대조한다.

   ★ 빠진 값을 기본값으로 채우지 않는다. 입력 객체를 고치지 않는다.
   ★ Three.js 를 가져오지 않는다. 화면 없이 node --test 로 검사한다.
   ════════════════════════════════════════════════════════════ */

import { simplePolygonProblem } from "./geometry.js";

export const SOURCE_KIND = Object.freeze({ SYNTHETIC: "SYNTHETIC_FIXTURE", REAL: "REAL_SITE" });
/** 이 코드와 view 가 해석하는 좌표 기준. 계약 frame 이 이와 다르면 계약 읽기에서 실패한다. */
export const FRAME = Object.freeze({
  units: "m", groundAxes: Object.freeze(["east", "north"]), heightAxis: "up",
  // 방위각 규약. 저장소의 기존 규약(src/firelane/segkey.py: 도, 북=0, 시계방향)과 같다.
  azimuth: Object.freeze({ zero: "north", direction: "clockwise", unit: "deg" }),
});
export const VALUE_STATUS = Object.freeze({ ACTUAL: "ACTUAL", TEST: "TEST", PENDING: "PENDING" });
export const MODEL_KIND = Object.freeze({ GLTF: "gltf", BOX: "primitive_box" });
const ROLE_GEOMETRY = Object.freeze({ road: "footprint", building: "footprint", cctv: "position" });

export const ISSUE = Object.freeze({
  PARSE_FAILED: "SCENE_PARSE_FAILED",
  NOT_OBJECT: "NOT_OBJECT",
  UNSUPPORTED_VERSION: "UNSUPPORTED_VERSION",
  MISSING: "MISSING_FIELD",
  PENDING: "PENDING_VALUE",
  INVALID: "INVALID_VALUE",
  POLYGON: "INVALID_POLYGON",
  DUPLICATE_ID: "DUPLICATE_ID",
  NOT_FIXED: "BASE_OBJECT_NOT_FIXED",
  TEST_MODEL_IN_REAL: "TEST_MODEL_IN_REAL",
  TEST_VALUE_IN_REAL: "TEST_VALUE_IN_REAL",
  UNKNOWN_REFERENCE: "UNKNOWN_REFERENCE",
  CAMERA_NOT_READY: "CAMERA_NOT_READY",
});

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isText = (v) => typeof v === "string" && v.trim() !== "";
const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
/** 이유 문장에 넣을 받은 값. 직렬화할 수 없으면(깊은 중첩 등) 판정을 멈추지 않고 그렇다고만 적는다. */
const show = (v) => {
  if (v === undefined) return "없음";
  try {
    return JSON.stringify(v);
  } catch {
    return "표시할 수 없는 값";
  }
};
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));

/**
 * 장면·모델 파일의 상대 경로. 영문·숫자·`_`·`-`·`.` 로 된 구간을 `/` 로 이은 것만 받는다.
 * ★ 허용 문자 목록으로 본다. 브라우저 URL 해석기는 탭·개행을 지우고 `%2e%2e` 를
 *   `..` 로 읽으므로, 금지 문자열을 찾는 방식은 scene3d 밖·다른 출처로 풀리는
 *   입력을 놓친다. 구간이 `.` 로 시작할 수 없어 `.`·`..` 도 막힌다. 한글 파일
 *   이름도 받지 않는다.
 */
const SAFE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
export function isSafeRelativePath(p) {
  return typeof p === "string" && p.split("/").every((s) => SAFE_SEGMENT.test(s));
}

/** 경로 구간 하나와 같은 허용 문자로 된 식별자인가. */
export const isSafeId = (v) => typeof v === "string" && SAFE_SEGMENT.test(v);

/** JSON 문자열 → 객체. 실패하면 이유를 돌려준다. */
export function parseScenePackageText(text) {
  if (typeof text !== "string") {
    return { ok: false, code: ISSUE.PARSE_FAILED, message: "장면 파일 내용이 문자열이 아니다" };
  }
  try {
    return { ok: true, pkg: JSON.parse(text) };
  } catch (e) {
    return { ok: false, code: ISSUE.PARSE_FAILED, message: `장면 파일이 올바른 JSON이 아니다: ${e.message}` };
  }
}

/** 계약 파일을 읽어 검증에 쓸 형태로 바꾼다. 코드가 뜻을 붙인 이름과 다르면 실패한다. */
export function readContract(raw) {
  if (!isObject(raw)) return { ok: false, message: "계약 파일이 JSON 객체가 아니다" };
  const need = ["contract_version", "status", "supported_package_versions", "source_kinds",
    "value_statuses", "frame", "base_object_roles", "vehicle", "camera_optics_fields"];
  const missing = need.filter((k) => !(k in raw));
  if (missing.length) return { ok: false, message: `계약 파일에 ${missing.join(", ")} 항목이 없다` };
  const v = raw.vehicle, f = raw.frame;
  if (!isObject(v) || !isObject(f)) return { ok: false, message: "계약 파일의 vehicle·frame이 객체가 아니다" };
  const lists = {
    supported_package_versions: raw.supported_package_versions,
    base_object_roles: raw.base_object_roles,
    "frame.ground_axes": f.ground_axes,
    "vehicle.size_bases": v.size_bases,
    "vehicle.forward_axes": v.forward_axes,
    "vehicle.anchors": v.anchors,
    camera_optics_fields: raw.camera_optics_fields,
  };
  for (const [name, list] of Object.entries(lists)) {
    if (!Array.isArray(list) || list.length === 0 || !list.every(isText)) {
      return { ok: false, message: `계약 파일의 ${name}이 비었거나 문자열 목록이 아니다` };
    }
  }
  for (const [name, obj] of Object.entries({ source_kinds: raw.source_kinds,
    value_statuses: raw.value_statuses, "vehicle.model_kinds": v.model_kinds })) {
    if (!isObject(obj)) return { ok: false, message: `계약 파일의 ${name}이 객체가 아니다` };
  }
  const axes = f.ground_axes;
  if (f.units !== FRAME.units || f.height_axis !== FRAME.heightAxis
    || axes.length !== FRAME.groundAxes.length || axes.some((a, i) => a !== FRAME.groundAxes[i])) {
    return { ok: false, message: `계약 파일의 좌표 기준(units ${show(f.units)}, ground_axes ${show(axes)}, height_axis ${show(f.height_axis)})이 코드가 해석하는 값(${FRAME.units}, [${FRAME.groundAxes.join(", ")}], ${FRAME.heightAxis})과 다르다` };
  }
  const az = f.azimuth;
  if (!isObject(az) || Object.entries(FRAME.azimuth).some(([k, want]) => az[k] !== want)) {
    return { ok: false, message: `계약 파일의 방위각 규약(frame.azimuth ${show(az)})이 코드가 해석하는 값(북 0°, 시계 방향, 도)과 다르다` };
  }
  const aligned = [
    ["source_kinds", Object.keys(raw.source_kinds), Object.values(SOURCE_KIND)],
    ["value_statuses", Object.keys(raw.value_statuses), Object.values(VALUE_STATUS)],
    ["vehicle.model_kinds", Object.keys(v.model_kinds), Object.values(MODEL_KIND)],
    ["base_object_roles", raw.base_object_roles, Object.keys(ROLE_GEOMETRY)],
  ];
  for (const [name, inContract, inCode] of aligned) {
    if (!sameSet(new Set(inContract), new Set(inCode))) {
      return { ok: false, message: `계약 파일의 ${name}(${inContract.join(", ")})이 코드가 처리하는 값(${inCode.join(", ")})과 다르다` };
    }
  }
  return {
    ok: true,
    contract: Object.freeze({
      version: raw.contract_version,
      status: raw.status,
      packageVersions: new Set(raw.supported_package_versions),
      sourceKinds: new Set(Object.keys(raw.source_kinds)),
      valueStatuses: new Set(Object.keys(raw.value_statuses)),
      units: f.units,
      groundAxes: [...f.ground_axes],
      roles: new Set(raw.base_object_roles),
      sizeBases: new Set(v.size_bases),
      forwardAxes: new Set(v.forward_axes),
      anchors: new Set(v.anchors),
      modelKinds: new Set(Object.keys(v.model_kinds)),
      opticsFields: [...raw.camera_optics_fields],
    }),
  };
}

const ROUNDING_EPS = 1e-9;

/** 다각형 [[동, 북], ...]의 문제를 문장으로 돌려준다. 문제가 없으면 null. */
export function polygonProblem(poly) {
  if (!Array.isArray(poly)) return "다각형이 배열이 아니다";
  if (poly.length < 3) return `꼭짓점이 ${poly.length}개다(3개 이상 필요)`;
  if (!poly.every((p) => Array.isArray(p) && p.length === 2 && isNumber(p[0]) && isNumber(p[1]))) {
    return "꼭짓점마다 유한한 숫자 [동, 북] 두 개가 필요하다";
  }
  // 첫 꼭짓점을 원점으로 옮겨 계산한다. 큰 좌표(예: 평면직각 미터)의 곱에서 생기는
  // 반올림을 줄인다. |넓이×2| 가 외곽 상자 대각선² × ROUNDING_EPS 이하이면 0으로 본다.
  // ROUNDING_EPS 는 부동소수 반올림 흡수용이며 배치 허용오차(PLAN #101 미정)가 아니다.
  const [ox, oy] = poly[0];
  const pts = poly.map(([x, y]) => [x - ox, y - oy]);
  let twice = 0, minX = 0, maxX = 0, minY = 0, maxY = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length];
    twice += x1 * y2 - x2 * y1;
    minX = Math.min(minX, x1); maxX = Math.max(maxX, x1);
    minY = Math.min(minY, y1); maxY = Math.max(maxY, y1);
  }
  const diag2 = (maxX - minX) ** 2 + (maxY - minY) ** 2;
  if (!Number.isFinite(twice) || !Number.isFinite(diag2)) return "좌표가 너무 커 넓이를 계산할 수 없다";
  if (Math.abs(twice) <= diag2 * ROUNDING_EPS) return "넓이가 0이다(한 점이거나 한 줄 위의 점)";
  return simplePolygonProblem(poly);
}

function emptyCamera(reason) {
  return { status: "NOT_READY", testValues: false, reason, items: [] };
}

/**
 * ScenePackage 입력 검증.
 * verdict  VALID | UNSUPPORTED_VERSION | INVALID
 * issues   편집을 막는 문제, notices 막지 않는 알림, values 값별 실제·시험·미정
 * camera   CCTV 고정 시점 상태. 편집 준비와 별개이며 issues에 넣지 않는다.
 */
export function validateScenePackage(pkg, contract) {
  const issues = [], notices = [], values = [];
  const add = (code, path, message) => issues.push({ code, path, message });
  if (!isObject(pkg)) {
    add(ISSUE.NOT_OBJECT, "", "장면 자료가 JSON 객체가 아니다");
    return { verdict: "INVALID", sourceKind: null, issues, notices, values, camera: emptyCamera("장면 자료를 읽지 못했다") };
  }
  if (!contract.packageVersions.has(pkg.package_version)) {
    add(ISSUE.UNSUPPORTED_VERSION, "package_version",
      `지원하는 장면 버전은 ${[...contract.packageVersions].join(", ")}이다. 받은 값: ${show(pkg.package_version)}`);
    return { verdict: "UNSUPPORTED_VERSION", sourceKind: null, issues, notices, values,
      camera: emptyCamera("장면 버전을 지원하지 않는다") };
  }

  const kind = contract.sourceKinds.has(pkg.source_kind) ? pkg.source_kind : null;
  if (!kind) add(ISSUE.INVALID, "source_kind", `장면 종류가 ${[...contract.sourceKinds].join(" 또는 ")}가 아니다. 받은 값: ${show(pkg.source_kind)}`);
  const real = kind === SOURCE_KIND.REAL;

  const requireText = (obj, key, path, label) => {
    if (!isText(obj?.[key])) add(obj?.[key] === undefined ? ISSUE.MISSING : ISSUE.INVALID, path, `${label}이 없거나 빈 문자열이다`);
  };
  const valueStatus = (obj, path, label) => {
    const s = obj.value_status;
    if (s === undefined) { add(ISSUE.MISSING, `${path}.value_status`, `${label}의 값 상태(실제·시험·미정)가 없다`); return null; }
    if (!contract.valueStatuses.has(s)) { add(ISSUE.INVALID, `${path}.value_status`, `${label}의 값 상태가 올바르지 않다: ${show(s)}`); return null; }
    values.push({ path, label, status: s, source: isText(obj.source) ? obj.source : null });
    return s;
  };
  const noteTestInReal = (status, path, label) => {
    if (real && status === VALUE_STATUS.TEST) {
      notices.push({ code: ISSUE.TEST_VALUE_IN_REAL, path, message: `${label}에 시험값을 쓴다. 이 값으로 낸 결과는 시험 조건으로만 보고한다` });
    }
  };

  requireText(pkg, "scene_id", "scene_id", "장면 ID");
  requireText(pkg, "scene_version", "scene_version", "장면 판 식별자");

  // ── 좌표 기준 ──
  const frame = pkg.frame;
  if (!isObject(frame)) {
    add(frame === undefined ? ISSUE.MISSING : ISSUE.INVALID, "frame", "좌표 기준(frame)이 없다");
  } else {
    if (frame.units !== contract.units) add(ISSUE.INVALID, "frame.units", `단위가 ${contract.units}가 아니다. 받은 값: ${show(frame.units)}`);
    const axes = frame.ground_axes;
    if (!Array.isArray(axes) || axes.length !== contract.groundAxes.length || axes.some((a, i) => a !== contract.groundAxes[i])) {
      add(ISSUE.INVALID, "frame.ground_axes", `지면 축이 [${contract.groundAxes.join(", ")}]가 아니다. 받은 값: ${show(axes)}`);
    }
    if (real) {
      if (!isText(frame.crs)) add(ISSUE.MISSING, "frame.crs", "실제 장면의 좌표계(crs)가 없다");
      if (!(Array.isArray(frame.origin) && frame.origin.length === 2 && frame.origin.every(isNumber))) {
        add(ISSUE.MISSING, "frame.origin", "실제 장면의 원점(origin [동, 북])이 없거나 숫자가 아니다");
      }
    }
  }

  // ── 편집 구역 ──
  const areas = pkg.edit_areas;
  if (!Array.isArray(areas) || areas.length === 0) {
    add(areas === undefined ? ISSUE.MISSING : ISSUE.INVALID, "edit_areas", "편집 구역이 없다(1개 이상 필요)");
  } else {
    const ids = new Set();
    areas.forEach((a, i) => {
      const path = `edit_areas[${i}]`;
      if (!isObject(a)) { add(ISSUE.INVALID, path, "편집 구역이 객체가 아니다"); return; }
      requireText(a, "area_id", `${path}.area_id`, "편집 구역 ID");
      if (isText(a.area_id)) {
        if (ids.has(a.area_id)) add(ISSUE.DUPLICATE_ID, `${path}.area_id`, `편집 구역 ID가 겹친다: ${a.area_id}`);
        ids.add(a.area_id);
      }
      const problem = polygonProblem(a.polygon);
      if (problem) add(ISSUE.POLYGON, `${path}.polygon`, `편집 구역 경계가 올바르지 않다: ${problem}`);
      // 계약 fields.edit_areas 는 source 를 필수로 적는다. 경계를 어디서 가져왔는지
      // 모르면 실제·시험 여부를 판단할 근거가 없으므로 편집을 막는다.
      if (!isText(a.source)) {
        add(a.source === undefined ? ISSUE.MISSING : ISSUE.INVALID, `${path}.source`,
          `편집 구역 ${a.area_id ?? i}의 출처(source)가 없거나 빈 문자열이다. 경계를 가져온 자료를 적어야 한다`);
      }
      // 차량 기본 방향(합의 전 제안 필드). 추가한 차와 돌린 적 없는 차(AREA_DEFAULT)는 놓을 구역의 이 방향을
      // 따르고, 사용자가 돌린 차(USER_SET)는 자기 절대 방향을 유지한다(core/editor.js HEADING_BASIS).
      const h = a.vehicle_heading, hp = `${path}.vehicle_heading`, name = `편집 구역 ${a.area_id ?? i}의 차량 방향`;
      if (!isObject(h)) {
        add(h === undefined ? ISSUE.MISSING : ISSUE.INVALID, hp, `${name}(vehicle_heading)이 없다`);
      } else {
        const hs = valueStatus(h, hp, name);
        if (hs === VALUE_STATUS.PENDING) add(ISSUE.PENDING, hp, `${name}이 미정이다`);
        else if (!isNumber(h.deg)) add(ISSUE.INVALID, `${hp}.deg`, `${name}(deg)이 유한한 숫자가 아니다. 받은 값: ${show(h.deg)}`);
        if (!isText(h.source)) add(h.source === undefined ? ISSUE.MISSING : ISSUE.INVALID, `${hp}.source`, `${name}의 출처(source)가 없거나 빈 문자열이다`);
        noteTestInReal(hs, hp, name);
      }
      const s = valueStatus(a, path, `편집 구역 ${a.area_id ?? i}`);
      if (s === VALUE_STATUS.PENDING) add(ISSUE.PENDING, path, `편집 구역 ${a.area_id ?? i}의 경계가 미정이다`);
      noteTestInReal(s, path, `편집 구역 ${a.area_id ?? i}`);
    });
  }

  // ── 고정 객체 ──
  const cctvIds = new Set();
  const objects = pkg.base_objects;
  if (!Array.isArray(objects)) {
    add(objects === undefined ? ISSUE.MISSING : ISSUE.INVALID, "base_objects", "고정 객체 목록(base_objects)이 배열이 아니다");
  } else {
    const ids = new Set();
    objects.forEach((o, i) => {
      const path = `base_objects[${i}]`;
      if (!isObject(o)) { add(ISSUE.INVALID, path, "고정 객체가 객체가 아니다"); return; }
      requireText(o, "object_id", `${path}.object_id`, "객체 ID");
      if (isText(o.object_id)) {
        if (ids.has(o.object_id)) add(ISSUE.DUPLICATE_ID, `${path}.object_id`, `객체 ID가 겹친다: ${o.object_id}`);
        ids.add(o.object_id);
      }
      if (o.fixed !== true) add(ISSUE.NOT_FIXED, `${path}.fixed`, `기반 객체 ${o.object_id ?? i}가 고정(fixed: true)으로 표시되지 않았다`);
      if (!contract.roles.has(o.role)) {
        add(ISSUE.INVALID, `${path}.role`, `객체 종류가 ${[...contract.roles].join("·")} 중 하나가 아니다. 받은 값: ${show(o.role)}`);
        return;
      }
      if (ROLE_GEOMETRY[o.role] === "footprint") {
        const problem = polygonProblem(o.footprint);
        if (problem) add(ISSUE.POLYGON, `${path}.footprint`, `${o.object_id ?? i} 외곽이 올바르지 않다: ${problem}`);
      } else {
        const p = o.position;
        if (!(Array.isArray(p) && p.length === 2 && p.every(isNumber))) {
          add(ISSUE.INVALID, `${path}.position`, `${o.object_id ?? i} 위치가 유한한 숫자 [동, 북]가 아니다`);
        } else if (isText(o.object_id)) cctvIds.add(o.object_id);
      }
      if (o.role === "building" && !(isNumber(o.height_m) && o.height_m > 0)) {
        add(ISSUE.INVALID, `${path}.height_m`, `건물 ${o.object_id ?? i}의 높이가 0보다 큰 숫자가 아니다`);
      }
    });
  }

  // ── 주차 차량 자산 ──
  const va = pkg.vehicle_asset;
  if (!isObject(va)) {
    add(va === undefined ? ISSUE.MISSING : ISSUE.INVALID, "vehicle_asset", "주차 차량 자산(vehicle_asset)이 없다");
  } else {
    requireText(va, "asset_id", "vehicle_asset.asset_id", "차량 자산 ID");
    const s = valueStatus(va, "vehicle_asset", "차량 치수");
    if (s === VALUE_STATUS.PENDING) {
      add(ISSUE.PENDING, "vehicle_asset.dimensions_m", "차량 치수가 미정이다");
    } else {
      const d = va.dimensions_m;
      if (!isObject(d)) add(d === undefined ? ISSUE.MISSING : ISSUE.INVALID, "vehicle_asset.dimensions_m", "차량 치수(dimensions_m)가 없다");
      else for (const k of ["length", "width", "height"]) {
        if (!(isNumber(d[k]) && d[k] > 0)) add(ISSUE.INVALID, `vehicle_asset.dimensions_m.${k}`, `차량 ${k}가 0보다 큰 숫자가 아니다. 받은 값: ${show(d[k])}`);
      }
    }
    noteTestInReal(s, "vehicle_asset", "차량 치수");
    const enumField = (key, set, label) => {
      if (!set.has(va[key])) add(va[key] === undefined ? ISSUE.MISSING : ISSUE.INVALID, `vehicle_asset.${key}`, `${label}이 ${[...set].join("·")} 중 하나가 아니다. 받은 값: ${show(va[key])}`);
    };
    enumField("size_basis", contract.sizeBases, "치수 기준(차체·미러 포함)");
    enumField("forward_axis", contract.forwardAxes, "모델 앞 방향");
    enumField("anchor", contract.anchors, "모델 기준점");
    if (real && !isText(va.source)) add(ISSUE.MISSING, "vehicle_asset.source", "실제 장면의 차량 모델 출처·이용조건(source)이 없다");
    const m = va.model;
    if (!isObject(m) || !contract.modelKinds.has(m.kind)) {
      add(m === undefined ? ISSUE.MISSING : ISSUE.INVALID, "vehicle_asset.model", `모델 종류가 ${[...contract.modelKinds].join("·")} 중 하나가 아니다`);
    } else if (m.kind === MODEL_KIND.BOX) {
      if (kind !== SOURCE_KIND.SYNTHETIC) add(ISSUE.TEST_MODEL_IN_REAL, "vehicle_asset.model", "합성 시험용 상자 모형은 합성 장면(SYNTHETIC_FIXTURE)에서만 쓸 수 있다");
    } else if (!isSafeRelativePath(m.uri)) {
      add(ISSUE.INVALID, "vehicle_asset.model.uri", `모델 파일 경로가 장면 파일 기준 상대 경로가 아니다: ${show(m.uri)}`);
    }
  }

  // ── CCTV 고정 시점(편집 준비와 별개) ──
  const camera = cameraStatus(pkg.cameras, cctvIds, contract, real, values, notices);
  return { verdict: issues.length ? "INVALID" : "VALID", sourceKind: kind, issues, notices, values, camera };
}

function cameraStatus(cameras, cctvIds, contract, real, values, notices) {
  if (cameras === undefined || (Array.isArray(cameras) && cameras.length === 0)) {
    return emptyCamera("CCTV 고정 시점 정보가 없다");
  }
  if (!Array.isArray(cameras)) return emptyCamera("cameras가 배열이 아니다");
  const items = cameras.map((c, i) => {
    const path = `cameras[${i}]`;
    if (!isObject(c)) return { camera_id: null, ready: false, status: null, reason: "카메라 항목이 객체가 아니다" };
    const id = isText(c.camera_id) ? c.camera_id : null;
    const status = contract.valueStatuses.has(c.value_status) ? c.value_status : null;
    if (status) values.push({ path, label: `CCTV 시점 ${id ?? i}`, status, source: isText(c.source) ? c.source : null });
    let reason = null;
    if (!id) reason = "카메라 ID가 없다";
    else if (!cctvIds.has(c.cctv_object_id)) reason = `연결할 CCTV 객체를 찾을 수 없다: ${show(c.cctv_object_id)}`;
    else if (!status) reason = `값 상태가 올바르지 않다: ${show(c.value_status)}`;
    else if (status === VALUE_STATUS.PENDING) {
      reason = `값 상태가 미정(PENDING)이다${isText(c.not_ready_reason) ? `: ${c.not_ready_reason}` : ""}`;
    } else if (c.optics === null || c.optics === undefined) {
      reason = `광학값이 없다(${contract.opticsFields.join(", ")})${isText(c.not_ready_reason) ? `: ${c.not_ready_reason}` : ""}`;
    } else if (!isObject(c.optics)) reason = "광학값(optics)이 객체가 아니다";
    else {
      const bad = contract.opticsFields.filter((k) => !isNumber(c.optics[k]));
      if (bad.length) reason = `광학값이 비었거나 숫자가 아니다: ${bad.join(", ")}`;
    }
    if (!reason && real && status === VALUE_STATUS.TEST) {
      notices.push({ code: ISSUE.TEST_VALUE_IN_REAL, path, message: `CCTV 시점 ${id}에 시험값을 쓴다` });
    }
    return { camera_id: id, ready: !reason, status, reason };
  });
  const ready = items.every((x) => x.ready);
  return {
    status: ready ? "READY" : "NOT_READY",
    testValues: items.some((x) => x.ready && x.status === VALUE_STATUS.TEST),
    reason: ready ? null : items.filter((x) => !x.ready).map((x) => `${x.camera_id ?? "(ID 없음)"}: ${x.reason}`).join(" / "),
    items,
  };
}
