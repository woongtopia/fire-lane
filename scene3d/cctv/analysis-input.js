/* 3D 촬영 스냅샷 → 공통 API 입력. POST 형식은 outputs/09 §3.2·3.3을 따른다.
   experiment_manifest의 내부 형식은 가연 담당자의 합의가 남은 3D 로컬 인계 형식이다.
   기준 폭 조회·ROI 제안은 서버가 담당하며 클라이언트는 측정 입력을 만들지 않는다. */
import { CCTV_FRAME_SIZE } from "./capture-frame.js";
import { getCaptureRegistrationError } from "./camera-registration.js";

export const EXPECTED_ANALYSIS_OUTCOMES = Object.freeze([
  "normal", "detour", "blocked", "analysis_unavailable",
]);

// 인프라 담당자가 공유한 임시 연결값. 판정 폭을 장면 모델 제원으로 덮어쓰지 않는다.
export const ANALYSIS_TRIAL_DEFAULTS = Object.freeze({
  configId: "cfg-segformer-b2-corridor-v1",
  vehicleProfileId: "vehicle-midsize-pumper-team-v1",
  decisionWidthM: 2.5,
  sceneModelWidthM: 2.31,
});

const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = (message) => { throw new Error(message); };

function text(value, label, limit = 256, multiline = false) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > limit
      || (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(value)) {
    fail(`${label}을(를) 확인해 주세요.`);
  }
  return value.trim();
}

/** 자동 관제의 미설정 기대값과 사람이 사전에 정한 실험 기대값을 구분한다. */
export function captureExpectation({ expectationMode, expectedOutcome, expectedBasis, expectedFreeWidthM = null } = {}) {
  if (expectationMode === 'unassessed') {
    if (expectedOutcome !== null || expectedBasis !== null || expectedFreeWidthM !== null) {
      fail('자동 운영 촬영에는 기대 결과·폭·근거를 지정하지 않습니다.');
    }
    return { scenario:null, expected_free_width_m:null, basis:null, declared_before_analysis:false,
      basis_kind:'UNASSESSED_OPERATIONAL_CAPTURE' };
  }
  if (expectationMode !== undefined || !EXPECTED_ANALYSIS_OUTCOMES.includes(expectedOutcome)) {
    fail('분석 전에 기대 결과를 선택해 주세요.');
  }
  if (expectedFreeWidthM !== null && (typeof expectedFreeWidthM !== 'number'
      || !Number.isFinite(expectedFreeWidthM) || expectedFreeWidthM < 0)) {
    fail('기대 가용 폭은 미입력 또는 0 이상인 유한한 숫자로 지정해 주세요.');
  }
  return { scenario:expectedOutcome, expected_free_width_m:expectedFreeWidthM,
    basis:text(expectedBasis, '기대 결과 근거', 2000, true), declared_before_analysis:true,
    basis_kind:'USER_DEFINED_SCENARIO_NOT_MODEL_OUTPUT' };
}

function frozen(value) {
  if (value && typeof value === "object" && !(value instanceof Blob)) {
    Object.values(value).forEach(frozen);
    Object.freeze(value);
  }
  return value;
}

function jsonCopy(value) {
  const encoded = JSON.stringify(value, (_key, item) => {
    if (typeof item === "number" && !Number.isFinite(item)) fail("촬영 조건에 유효하지 않은 숫자가 있습니다.");
    return item;
  });
  return JSON.parse(encoded);
}

function roadIdentity(road) {
  if (!object(road) || !object(road.source_properties)) fail("촬영 장면의 원본 도로를 선택해 주세요.");
  const id = text(road.source_id, "원본 도로 ID");
  if (road.source_properties.seg_uid !== id || road.source_id_field !== "seg_uid") {
    fail("선택한 도로의 원본 ID 대응이 맞지 않습니다.");
  }
  return id;
}

/** 잘린 장면 조각은 같은 source_id로 묶는다. 미확정 폭은 그대로 서버에 연결한다. */
export function listAnalysisRoads(site) {
  if (!Array.isArray(site?.roads)) fail("분석에 연결할 도로 자료가 없습니다.");
  const unique = new Map();
  for (const road of site.roads) {
    const id = roadIdentity(road), width = road.source_properties.width_min_m;
    const previous = unique.get(id);
    if (previous) {
      if (previous.source_path !== road.source_path || previous.analysis_width_m !== width) {
        previous.analysis_available = false;
        previous.analysis_reason = "동일 도로의 원천 또는 기준 폭이 일치하지 않습니다.";
      }
      continue;
    }
    unique.set(id, { ...jsonCopy(road), analysis_id: id,
      analysis_label: [road.seg_id, road.name, id].filter(Boolean).join(" · "),
      analysis_width_m: width, analysis_available: true, analysis_reason: "",
    });
  }
  return [...unique.values()];
}

function captureSnapshot(capture) {
  const source = capture?.metadata;
  if (!(capture?.blob instanceof Blob) || capture.blob.type !== "image/png" || !capture.blob.size
      || !object(source) || source.kind !== "VIRTUAL_CCTV_CAPTURE" || source.source_kind !== "simulation"
      || source.image?.mime_type !== "image/png" || source.image.width !== CCTV_FRAME_SIZE.width
      || source.image.height !== CCTV_FRAME_SIZE.height) {
    fail("저장한 1920×1080 가상 CCTV PNG와 같은 촬영 조건을 먼저 준비해 주세요.");
  }
  if (!object(source.camera) || !object(source.scene) || !object(source.placement_snapshot)) {
    fail("촬영 시점의 카메라·장면·배치 기록이 필요합니다.");
  }
  const registrationError = getCaptureRegistrationError(source.camera);
  if (registrationError) fail(registrationError);
  if (source.fault_simulation?.image_available === false || source.fault_simulation?.mode === "camera_offline") {
    fail("CCTV 고장으로 촬영 영상이 없어 분석을 요청할 수 없습니다.");
  }
  if (source.captured_at !== null && (typeof source.captured_at !== "string"
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(source.captured_at)
      || !Number.isFinite(Date.parse(source.captured_at))
      || new Date(source.captured_at).toISOString().slice(0, 19) !== source.captured_at.slice(0, 19))) {
    fail("원본 촬영 시각을 확인해 주세요.");
  }
  const filename = text(capture.filename, "촬영 파일명", 255);
  if (!/\.png$/i.test(filename) || /[\\/]/.test(filename)) fail("촬영 PNG의 파일 이름을 확인해 주세요.");
  // UI 연결 설정이나 임의 외부 필드는 전송하지 않는다. 현재 촬영기가 만드는 근거만 복제한다.
  const snapshot = {};
  for (const key of ["kind", "version", "source_kind", "value_status", "captured_at", "image", "camera", "scene",
    "placement_snapshot", "weather", "lighting", "fault_simulation", "road_mask", "validation"]) {
    if (Object.hasOwn(source, key)) snapshot[key] = source[key];
  }
  return { filename, metadata: jsonCopy(snapshot) };
}

/** 분석 전에 고정한 입력이다. 실제 분석 결과나 개인정보 토큰을 추가하는 함수가 아니다. */
export function buildAnalysisInput({ capture, road, scenarioId, sceneVersion, expectedOutcome, expectedFreeWidthM = null,
  expectedBasis, expectationMode, configId, vehicleProfileId, privacyReviewRef } = {}) {
  const snapshot = captureSnapshot(capture), roadId = roadIdentity(road);
  if (road.analysis_available === false) fail(road.analysis_reason || "분석에 사용할 수 없는 도로입니다.");
  const sources = snapshot.metadata.scene.sources;
  const matches = Array.isArray(sources) ? sources.filter((source) => source.role === "roads" && source.path === road.source_path) : [];
  if (matches.length !== 1 || !/^[a-f0-9]{64}$/.test(matches[0].sha256)) {
    fail("촬영 장면과 선택한 도로의 원천 자료 버전을 확인할 수 없습니다.");
  }
  const expectation = captureExpectation({expectationMode, expectedOutcome, expectedBasis, expectedFreeWidthM});
  const metadata = {
    road_segment_id: roadId, camera_id: snapshot.metadata.camera.cctv_site_id, source_kind: "simulation",
    captured_at: snapshot.metadata.captured_at, masking_status: "not_required",
    privacy_review_ref: text(privacyReviewRef, "가상 자료 확인 근거"),
    scenario_id: text(scenarioId, "시나리오 ID"), scene_version: text(sceneVersion, "장면 버전"),
  };
  const registered = snapshot.metadata.camera.server_registration;
  if (registered && (registered.scenario_id !== metadata.scenario_id || registered.road_segment_id !== roadId)) {
    fail("가상 CCTV를 등록한 시나리오·도로와 촬영 사진의 연결이 다릅니다. 같은 저장본에서 다시 촬영하세요.");
  }
  const analysis = { config_id: text(configId, "분석 설정 ID"),
    vehicle_profile_id: text(vehicleProfileId, "서버 차량 제원 ID") };
  const manifest = {
    format: "firelane.scene3d-experiment/2", format_status: "LOCAL_CLIENT_MANIFEST",
    schema_agreement: "PENDING_GAYEON_AGREEMENT",
    source_kind: "simulation", scenario_id: metadata.scenario_id, scene_version: metadata.scene_version,
    capture_filename: snapshot.filename, capture: snapshot.metadata,
    road: { road_segment_id: roadId, source_path: road.source_path, source_sha256: matches[0].sha256,
      source_properties: jsonCopy(road.source_properties) },
    analysis_request: { ...analysis },
    expected_result: expectation,
  };
  if (analysis.vehicle_profile_id === ANALYSIS_TRIAL_DEFAULTS.vehicleProfileId) {
    manifest.vehicle_width_context = {
      vehicle_profile_id: analysis.vehicle_profile_id,
      decision_width_m: ANALYSIS_TRIAL_DEFAULTS.decisionWidthM,
      scene_model_width_m: ANALYSIS_TRIAL_DEFAULTS.sceneModelWidthM,
      status: "TEMPORARY_PROFILE_MODEL_WIDTH_MISMATCH", scene_model_modified: false,
    };
  }
  return frozen({ blob: capture.blob, filename: snapshot.filename, metadata, manifest, analysis });
}
