/* scene3d/core/policy.js — 배치 정책 계약 초안 읽기
   ════════════════════════════════════════════════════════════
   정본은 src/contracts/placement_policy_draft.json 이다(합의 전 초안). 판정 숫자와
   규칙 이름은 그 파일 한 곳에서 읽는다.

   ★ 코드에 기본 정책을 두지 않는다. 파일을 못 읽거나 형식이 틀리면 차량 추가를 막는다.
     장면 준비 판정(core/readiness.js)은 바꾸지 않는다.
   ★ 이번에 구현한 규칙 이름만 받는다. 모르는 규칙이면 "구현되지 않은 정책"으로 막는다.
     모르는 키(예: 코드가 아직 쓰지 않는 허용오차 숫자)도 조용히 버리지 않고 같은 이유로
     막는다. 버리면 파일에 적힌 규칙 없이 판정하면서 합의 근거를 남기게 된다.
   ★ 합성 시험 모드는 test_condition 만, 실제 자료 모드는 agreed 만 쓴다. agreed 는
     파일 status 가 AGREED 이고 agreement_ref 가 있을 때만 인정한다. 합의 전(null)이면
     실제 자료 모드의 추가는 확정하지 않는다.
   ════════════════════════════════════════════════════════════ */
import { EVENT, errorName, silentLog } from "./events.js";
import { MODE } from "./readiness.js";
import { SOURCE_KIND } from "./scene-package.js";

/** 이 코드가 구현한 규칙. 계약 rules 에 같은 이름이 있어야 한다. */
export const RULE = Object.freeze({
  footprint: "DIMENSIONS_RECTANGLE",
  edit_area: "SINGLE_AREA_CONTAINS",
  clearance: "RECT_OFFSET",
  touching: "COUNTS_AS_OVERLAP",
  road: "NOT_CHECKED",
});

export const POLICY_BASIS = Object.freeze({ TEST_CONDITION: "TEST_CONDITION", AGREED: "AGREED" });

const CONTRACT_NAME = "PlacementPolicy";
/** 정책 파일 status 값. */
const STATUS = Object.freeze({ DRAFT: "DRAFT_UNAGREED", AGREED: "AGREED" });

export const POLICY_ERROR = Object.freeze({
  UNREADABLE: "POLICY_UNREADABLE",
  INVALID: "POLICY_INVALID",
  NOT_IMPLEMENTED: "POLICY_NOT_IMPLEMENTED",
  SCENE_CONTRACT_MISMATCH: "POLICY_SCENE_CONTRACT_MISMATCH",
  NOT_AGREED: "POLICY_NOT_AGREED",
});

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isText = (v) => typeof v === "string" && v.trim() !== "";
const fail = (code, message) => ({ ok: false, code, message });

/** 코드가 모르는 키가 있으면 거부 결과, 없으면 null. */
function unknownKeys(obj, known, where) {
  const extra = Object.keys(obj).filter((k) => !known.includes(k));
  return extra.length
    ? fail(POLICY_ERROR.NOT_IMPLEMENTED, `${where} 의 ${extra.join(", ")} 은 코드가 구현하지 않은 항목이다`)
    : null;
}

const SIDE_KEYS = Object.freeze(["clearance_rule", "clearance_m", "touching_rule"]);
const RULES_KEYS = Object.freeze(["footprint_rule", "edit_area_rule", "road_rule", "source", "building", "vehicle"]);
const TOP_KEYS = Object.freeze(["contract", "contract_version", "status", "status_note", "applies_to_scene_contract",
  "rules", "test_condition", "agreed", "agreement_ref"]);

function readSide(side, where) {
  if (!isObject(side)) return fail(POLICY_ERROR.INVALID, `${where} 규칙이 객체가 아니다`);
  const extra = unknownKeys(side, SIDE_KEYS, where);
  if (extra) return extra;
  if (side.clearance_rule !== RULE.clearance) return fail(POLICY_ERROR.NOT_IMPLEMENTED, `${where}.clearance_rule ${side.clearance_rule} 은 구현되지 않았다`);
  if (side.touching_rule !== RULE.touching) return fail(POLICY_ERROR.NOT_IMPLEMENTED, `${where}.touching_rule ${side.touching_rule} 은 구현되지 않았다`);
  if (!(typeof side.clearance_m === "number" && Number.isFinite(side.clearance_m) && side.clearance_m >= 0)) {
    return fail(POLICY_ERROR.INVALID, `${where}.clearance_m 이 0 이상의 유한한 숫자가 아니다`);
  }
  return { ok: true, side: Object.freeze({ clearance_m: side.clearance_m }) };
}

function readRules(block, where) {
  if (!isObject(block)) return fail(POLICY_ERROR.INVALID, `${where} 가 객체가 아니다`);
  const extra = unknownKeys(block, RULES_KEYS, where);
  if (extra) return extra;
  for (const [key, want] of [["footprint_rule", RULE.footprint], ["edit_area_rule", RULE.edit_area], ["road_rule", RULE.road]]) {
    if (block[key] === undefined) return fail(POLICY_ERROR.INVALID, `${where}.${key} 가 없다`);
    if (block[key] !== want) return fail(POLICY_ERROR.NOT_IMPLEMENTED, `${where}.${key} ${block[key]} 은 구현되지 않았다`);
  }
  if (!isText(block.source)) return fail(POLICY_ERROR.INVALID, `${where}.source 가 없거나 빈 문자열이다`);
  const building = readSide(block.building, `${where}.building`);
  if (!building.ok) return building;
  const vehicle = readSide(block.vehicle, `${where}.vehicle`);
  if (!vehicle.ok) return vehicle;
  return { ok: true, rules: Object.freeze({ building: building.side, vehicle: vehicle.side, source: block.source }) };
}

/** 정책 파일 → { ok, policy } | { ok: false, code, message }. sceneContractVersion 은 읽은 장면 계약 판. */
export function readPolicy(raw, sceneContractVersion) {
  if (!isObject(raw)) return fail(POLICY_ERROR.INVALID, "정책 파일이 JSON 객체가 아니다");
  const need = ["contract", "contract_version", "status", "applies_to_scene_contract", "rules", "test_condition", "agreed", "agreement_ref"];
  const missing = need.filter((k) => !(k in raw));
  if (missing.length) return fail(POLICY_ERROR.INVALID, `정책 파일에 ${missing.join(", ")} 항목이 없다`);
  const extra = unknownKeys(raw, TOP_KEYS, "정책 파일");
  if (extra) return extra;
  if (raw.contract !== CONTRACT_NAME) return fail(POLICY_ERROR.INVALID, `정책 파일의 contract 가 ${CONTRACT_NAME} 가 아니다`);
  if (!isText(raw.contract_version)) return fail(POLICY_ERROR.INVALID, "정책 파일의 contract_version 이 없거나 빈 문자열이다");
  if (!Object.values(STATUS).includes(raw.status)) {
    return fail(POLICY_ERROR.INVALID, `정책 파일의 status 는 ${Object.values(STATUS).join(" 또는 ")} 여야 한다`);
  }
  if (raw.applies_to_scene_contract !== sceneContractVersion) {
    return fail(POLICY_ERROR.SCENE_CONTRACT_MISMATCH,
      `정책은 장면 계약 ${raw.applies_to_scene_contract} 용인데 읽은 장면 계약은 ${sceneContractVersion} 이다`);
  }
  if (!isObject(raw.rules)) return fail(POLICY_ERROR.INVALID, "정책 파일의 rules 가 객체가 아니다");
  const extraGroup = unknownKeys(raw.rules, Object.keys(RULE), "rules");
  if (extraGroup) return extraGroup;
  for (const [group, name] of Object.entries(RULE)) {
    if (!isObject(raw.rules[group]) || !(name in raw.rules[group])) {
      return fail(POLICY_ERROR.INVALID, `정책 파일 rules.${group} 에 코드가 구현한 규칙 ${name} 이 없다`);
    }
  }
  const test = readRules(raw.test_condition, "test_condition");
  if (!test.ok) return test;
  let agreed = null;
  if (raw.agreed !== null) {
    if (raw.status !== STATUS.AGREED || !isText(raw.agreement_ref)) {
      return fail(POLICY_ERROR.INVALID, "agreed 가 있으면 status 가 AGREED 이고 agreement_ref(결정 기록)가 있어야 한다");
    }
    const read = readRules(raw.agreed, "agreed");
    if (!read.ok) return read;
    agreed = read.rules;
  } else if (raw.status === STATUS.AGREED) {
    return fail(POLICY_ERROR.INVALID, "status 가 AGREED 인데 agreed 가 없다");
  }
  return {
    ok: true,
    policy: Object.freeze({ version: raw.contract_version, status: raw.status, testCondition: test.rules, agreed }),
  };
}

/** 모드에 쓸 규칙. 실제 자료 모드는 합의된 규칙이 없으면 거부한다. 모르는 모드는 거부한다. */
export function rulesForMode(policy, mode) {
  const kind = Object.hasOwn(MODE, mode) ? MODE[mode] : undefined;
  if (kind === SOURCE_KIND.REAL) {
    return policy.agreed
      ? { ok: true, basis: POLICY_BASIS.AGREED, rules: policy.agreed }
      : fail(POLICY_ERROR.NOT_AGREED, "배치 정책이 합의되지 않아 실제 자료 모드에서는 차량 추가를 확정하지 않는다");
  }
  if (kind === SOURCE_KIND.SYNTHETIC) return { ok: true, basis: POLICY_BASIS.TEST_CONDITION, rules: policy.testCondition };
  return fail(POLICY_ERROR.INVALID, "알 수 없는 모드라 배치 규칙을 고르지 않는다");
}

/**
 * 정책 파일을 불러와 읽는다. 실패하면 policy_unavailable 사건을 남긴다.
 * deps.fetchPolicy() → 정책 JSON 객체
 */
export async function loadPolicy({ mode, sceneContractVersion, fetchPolicy, log = silentLog }) {
  let read;
  try {
    read = readPolicy(await fetchPolicy(), sceneContractVersion);
  } catch (e) {
    read = { ok: false, code: POLICY_ERROR.UNREADABLE, message: `정책 파일을 읽지 못했다: ${e?.message ?? e}`, error: errorName(e) };
  }
  if (!read.ok) log.emit(EVENT.POLICY_UNAVAILABLE, { mode, code: read.code, error: read.error });
  return read;
}
