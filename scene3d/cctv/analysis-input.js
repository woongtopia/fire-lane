/* 3D 촬영 스냅샷 → 공통 API 입력. HTTP 필드는 outputs/09 §3.2·3.3을 따른다.
   experiment_manifest의 내부 형식은 3D의 로컬 인계 형식이며 합의된 서버 스키마를 뜻하지 않는다. */
import { CCTV_FRAME_SIZE } from "./capture-frame.js";
import { polygonProblem } from "../core/scene-package.js";

export const EXPECTED_ANALYSIS_OUTCOMES = Object.freeze([
  "passable", "impassable", "review_required", "analysis_unavailable",
]);

const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const positive = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;
const fail = (message) => { throw new Error(message); };

function text(value, label, limit = 256, multiline = false) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > limit
      || (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(value)) {
    fail(`${label}을(를) 확인해 주세요.`);
  }
  return value.trim();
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

/** 잘린 장면 조각은 같은 source_id로 묶는다. 표시용 폭은 분석 기준 폭으로 쓰지 않는다. */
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
      analysis_width_m: width, analysis_available: positive(width),
      analysis_reason: positive(width) ? "" : "GIS 기준 폭이 미확정이어서 분석 요청에 사용할 수 없습니다.",
    });
  }
  return [...unique.values()];
}

/** ROI는 원본 영상의 픽셀 좌표다. 자동 정답 마스크나 도로 기하에서 만들지 않는다. */
export function validateRoi(roi, width = CCTV_FRAME_SIZE.width, height = CCTV_FRAME_SIZE.height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    fail("ROI의 원본 이미지 크기를 확인해 주세요.");
  }
  if (!Array.isArray(roi) || roi.length < 3 || roi.length > 256) {
    fail("ROI는 촬영 이미지 안의 꼭짓점 3~256개로 지정해 주세요.");
  }
  const points = Array.from(roi, (p) => {
    if (!Array.isArray(p) || p.length !== 2 || !Array.from(p).every(Number.isFinite)
        || p[0] < 0 || p[1] < 0 || p[0] > width - 1 || p[1] > height - 1) {
      fail("ROI 좌표는 원본 촬영 이미지의 픽셀 범위 안에 있어야 합니다.");
    }
    return p.slice();
  });
  const problem = polygonProblem(points);
  if (problem) fail(`ROI 다각형을 확인해 주세요: ${problem}`);
  return points;
}

/** rect는 여백을 뺀 실제 이미지 영역이다. 미리보기 크기를 원본 픽셀로 환산한다. */
export function imagePointFromClient({ clientX, clientY, rect,
  imageWidth = CCTV_FRAME_SIZE.width, imageHeight = CCTV_FRAME_SIZE.height } = {}) {
  if (![clientX, clientY, rect?.left, rect?.top, rect?.width, rect?.height].every(Number.isFinite)
      || !positive(rect.width) || !positive(rect.height)
      || !Number.isInteger(imageWidth) || imageWidth < 1 || !Number.isInteger(imageHeight) || imageHeight < 1) return null;
  const x = (clientX - rect.left) / rect.width, y = (clientY - rect.top) / rect.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return [Math.round(x * (imageWidth - 1)), Math.round(y * (imageHeight - 1))];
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
export function buildAnalysisInput({ capture, road, scenarioId, sceneVersion, expectedOutcome, expectedBasis,
  roi, configId, vehicleProfileId, privacyReviewRef } = {}) {
  const snapshot = captureSnapshot(capture), roadId = roadIdentity(road);
  if (road.analysis_available === false) fail(road.analysis_reason || "분석에 사용할 수 없는 도로입니다.");
  const referenceWidth = road.source_properties.width_min_m;
  if (!positive(referenceWidth)) fail("선택한 도로의 GIS 기준 폭이 미확정입니다. 임의의 폭으로 분석을 요청하지 않습니다.");
  const sources = snapshot.metadata.scene.sources;
  const matches = Array.isArray(sources) ? sources.filter((source) => source.role === "roads" && source.path === road.source_path) : [];
  if (matches.length !== 1 || !/^[a-f0-9]{64}$/.test(matches[0].sha256)) {
    fail("촬영 장면과 선택한 도로의 원천 자료 버전을 확인할 수 없습니다.");
  }
  if (!EXPECTED_ANALYSIS_OUTCOMES.includes(expectedOutcome)) fail("분석 전에 기대 결과를 선택해 주세요.");
  const metadata = {
    road_segment_id: roadId, camera_id: null, source_kind: "simulation",
    captured_at: snapshot.metadata.captured_at, masking_status: "not_required",
    privacy_review_ref: text(privacyReviewRef, "가상 자료 확인 근거"),
    scenario_id: text(scenarioId, "시나리오 ID"), scene_version: text(sceneVersion, "장면 버전"),
  };
  const measurement = {
    reference_width_m: referenceWidth, reference_source: "gis",
    reference_ref: `${roadId}:sha256:${matches[0].sha256}`,
    image_width: CCTV_FRAME_SIZE.width, image_height: CCTV_FRAME_SIZE.height,
    roi: validateRoi(roi),
  };
  const analysis = { config_id: text(configId, "분석 설정 ID"),
    vehicle_profile_id: text(vehicleProfileId, "서버 차량 제원 ID"), measurement_input: measurement };
  const manifest = {
    format: "firelane.scene3d-experiment/1", format_status: "LOCAL_CLIENT_MANIFEST",
    source_kind: "simulation", scenario_id: metadata.scenario_id, scene_version: metadata.scene_version,
    capture_filename: snapshot.filename, capture: snapshot.metadata,
    road: { road_segment_id: roadId, source_path: road.source_path, source_sha256: matches[0].sha256,
      source_properties: jsonCopy(road.source_properties) },
    analysis_request: { config_id: analysis.config_id, vehicle_profile_id: analysis.vehicle_profile_id,
      measurement_input: jsonCopy(measurement) },
    expected_result: { outcome: expectedOutcome, basis: text(expectedBasis, "기대 결과 근거", 2000, true),
      declared_before_analysis: true, basis_kind: "USER_DEFINED_SCENARIO_NOT_MODEL_OUTPUT" },
  };
  return frozen({ blob: capture.blob, filename: snapshot.filename, metadata, manifest, analysis });
}
