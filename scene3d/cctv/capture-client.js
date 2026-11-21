/* 로컬 촬영 저장 접점. 이미지와 같은 순간의 시험 설정을 별도 JSON 근거로 연결한다. */
import { CCTV_FRAME_SIZE, ROAD_MASK_CONTRACT } from "./capture-frame.js";
import { CCTV_FAULT_MODES, describeCctvFault, LENS_OBSCURATION_EFFECT_REVISION,
  LENS_OBSCURATION_REGIONS, LENS_OBSCURATION_OPAQUE_RADIUS } from "./fault-simulation.js";
import { describeWeather } from "../weather/weather.js";
import { snapshotCaptureLighting } from "../lighting/capture-contract.js";
import { captureCameraRegistration } from "./camera-registration.js";

const ENDPOINT = "/api/scene3d/captures";

async function jsonResponse(response) {
  let data;
  try { data = await response.json(); }
  catch { throw new Error(`촬영 저장 서버의 응답을 읽지 못했습니다 (HTTP ${response.status}).`); }
  if (!response.ok) {
    const reason = [data?.message, typeof data?.error === "string" ? data.error : data?.error?.message]
      .find((value) => typeof value === "string" && value.trim());
    throw new Error(reason || `촬영 저장 요청 실패 (HTTP ${response.status}).`);
  }
  return data;
}

export async function readCaptureAvailability(fetcher = fetch, { requireRoadMask = false, requireDirectionNames = false } = {}) {
  const data = await jsonResponse(await fetcher(ENDPOINT, { cache: "no-store", signal: AbortSignal.timeout(10000) }));
  if (!data.available) throw new Error(data.message || "이 서버에서는 촬영 파일을 저장할 수 없습니다.");
  if (data.width !== CCTV_FRAME_SIZE.width || data.height !== CCTV_FRAME_SIZE.height || !data.directory) {
    throw new Error("촬영 저장 서버의 사진 크기 또는 저장 위치가 맞지 않습니다.");
  }
  if (requireRoadMask && !matchesMaskContract(data.road_mask)) {
    throw new Error("현재 서버는 흑백(0/255) 도로면 마스크 저장을 지원하지 않습니다. 업데이트한 서버를 종료 후 다시 실행해 주세요.");
  }
  if (requireDirectionNames && data.filename_scheme !== "gctv-direction-v1") {
    throw new Error("현재 서버는 GCTV 방향별 파일명을 지원하지 않습니다. 업데이트한 서버를 종료 후 다시 실행해 주세요.");
  }
  return data;
}

function matchesMaskContract(mask) {
  return mask?.encoding === ROAD_MASK_CONTRACT.encoding && mask.label_space === ROAD_MASK_CONTRACT.label_space
    && mask.labels?.nonroad === ROAD_MASK_CONTRACT.labels.nonroad
    && mask.labels?.road === ROAD_MASK_CONTRACT.labels.road && mask.visibility === ROAD_MASK_CONTRACT.visibility;
}

/** 사용자가 폴더 열기를 요청할 때만 호출한다. 경로는 서버가 GCTV 번호에서 결정한다. */
export async function openCaptureFolder({ gctvNumber, fetcher = fetch }) {
  if (!Number.isInteger(gctvNumber) || gctvNumber < 1 || gctvNumber > 999999) {
    throw new Error("폴더를 열 GCTV 번호를 확인해 주세요.");
  }
  const response = await fetcher(`${ENDPOINT}/open-folder`, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10000),
    body: JSON.stringify({ gctv_number: gctvNumber }),
  });
  const result = await jsonResponse(response);
  if (response.status !== 200 || result?.opened !== true || result.gctv_number !== gctvNumber
      || typeof result.directory !== "string" || !result.directory.trim()) {
    throw new Error("폴더 열기 응답의 GCTV 또는 저장 위치가 맞지 않습니다.");
  }
  return result;
}

/** await 이전에 호출한다. 이후 선택·배치가 바뀌어도 이미 촬영한 순간의 기록을 유지한다. */
export function buildCaptureMetadata({ selection, gctvNumber, directionNumber, placementSnapshot, site, cameraData,
  appearanceMode, appearanceRevision = null, roadMask = false, capturedAt = new Date().toISOString(),
  faultSimulation = null, weather = null, lighting = undefined, roadsideWalls = null, virtualRegistration = null }) {
  const installation = selection.installation;
  if (installation !== undefined && (installation?.kind !== "USER_PLACED_VIRTUAL"
      || installation.position_status !== "USER_PLACED_VIRTUAL"
      || !Number.isInteger(installation.number) || installation.number < 1 || installation.number > 999999
      || installation.number !== gctvNumber
      || !Number.isInteger(installation.display_number) || installation.display_number < 1 || installation.display_number > 999999
      || installation.display_name !== `가상 CCTV ${installation.display_number}`
      || typeof installation.session_id !== "string" || !installation.session_id.trim())) {
    throw new Error("사용자 설치 CCTV의 출처·설치 세션·촬영 번호·표시 번호가 맞지 않습니다.");
  }
  validateDirectionNumber(directionNumber);
  if (directionNumber !== undefined && !installation
      && (typeof selection.directionId !== "string" || !selection.directionId.trim())) {
    throw new Error("GCTV 방향별 촬영에는 선택한 방향 ID가 필요합니다.");
  }
  const fault = faultSimulation === null ? null
    : describeCctvFault(faultSimulation.site_id, faultSimulation.mode, faultSimulation.direction_id);
  if (fault && fault.site_id !== selection.siteId) throw new Error("촬영 지점과 CCTV 장애 상태의 지점이 다릅니다.");
  if (fault && typeof fault.direction_id !== "string") {
    throw new Error("CCTV 장애 상태를 기록하려면 촬영 화면의 방향 ID가 필요합니다.");
  }
  if (fault && fault.direction_id !== selection.directionId) {
    throw new Error("촬영 화면과 CCTV 장애 상태의 방향 ID가 다릅니다.");
  }
  const obscured = fault?.mode === CCTV_FAULT_MODES.LENS_OBSCURED;
  const weatherState = weather === null ? null : describeWeather(weather);
  const lightingState = lighting === undefined ? null : snapshotCaptureLighting(lighting);
  const overlays = [];
  if (["rain", "snow"].includes(weatherState?.mode) && weatherState.strength > 0) {
    overlays.push(`SIMULATED_${weatherState.mode.toUpperCase()}`);
  }
  if (obscured) overlays.push("SIMULATED_LENS_OBSCURATION");
  return structuredClone({
    kind: "VIRTUAL_CCTV_CAPTURE", version: roadMask ? 2 : 1, source_kind: "simulation", value_status: "TEST",
    captured_at: capturedAt,
    image: { ...CCTV_FRAME_SIZE, mime_type: "image/png", overlays: overlays.join("+") || "NONE" },
    ...(weatherState ? { weather: weatherState } : {}),
    ...(lightingState ? { lighting: lightingState } : {}),
    ...(fault ? { fault_simulation: { ...fault,
      ...(obscured ? { effect: {
        kind: "LENS_OBSCURATION", revision: LENS_OBSCURATION_EFFECT_REVISION, basis: "ARBITRARY_TEST_PRESET_NOT_MEASURED",
        regions_normalized: LENS_OBSCURATION_REGIONS, opaque_radius: LENS_OBSCURATION_OPAQUE_RADIUS,
        road_mask_semantics: "OPAQUE_LENS_REGIONS_AS_NONROAD_0",
      } } : {}),
    } } : {}),
    ...(roadMask ? { road_mask: { ...ROAD_MASK_CONTRACT, ...CCTV_FRAME_SIZE,
      basis: "DISPLAYED_SCENE_GEOMETRY", real_world_ground_truth: false } } : {}),
    camera: {
      gctv_number: gctvNumber, site_id: selection.siteId, direction_id: selection.directionId,
      ...captureCameraRegistration(selection, cameraData, virtualRegistration),
      ...(!installation && directionNumber !== undefined ? {
        direction_number: directionNumber, display_label: `GCTV ${gctvNumber}-${directionNumber}`,
      } : {}),
      settings_status: selection.settingsStatus, config: selection.config, pose: selection.pose,
      reference_model: "Hanwha Vision XNO-6080RG", lens_distortion: "NOT_APPLIED_UNCALIBRATED",
      ...(installation ? { position_status: "USER_PLACED_VIRTUAL", display_number: installation.display_number,
        display_name: installation.display_name, display_label: installation.display_name, installation: {
        kind: "USER_PLACED_VIRTUAL", position_status: "USER_PLACED_VIRTUAL",
        session_id: installation.session_id, number: installation.number,
        display_number: installation.display_number, display_name: installation.display_name,
      } } : {}),
    },
    scene: {
      kind: site.kind, version: site.version, frame: site.frame, bounds: site.bounds,
      sources: site.sources, appearance_mode: appearanceMode,
      roadside_walls: roadsideWalls,
      ...(appearanceRevision ? { appearance_revision: appearanceRevision } : {}),
      base_site_sha256: cameraData.site_sha256,
      base_cameras_sha256: cameraData.camera_expansion?.base_cameras_sha256 ?? null,
      gis_expansion_sha256: cameraData.camera_expansion?.gis_expansion_sha256 ?? null,
      scope_sha256: site.area_expansion?.selection?.scope_sha256 ?? null,
    },
    placement_snapshot: placementSnapshot,
    validation: { real_camera_match: "NOT_VERIFIED", ai_analysis: "NOT_RUN", passability: null,
      ...(fault ? { analysis_input_usable: fault.analysis_input_usable,
        input_reason_code: fault.reason_code, input_reason: fault.reason } : {}),
    },
  });
}

function validateDirectionNumber(number) {
  if (number !== undefined && (!Number.isInteger(number) || number < 1 || number > 999999)) {
    throw new Error("촬영할 GCTV 방향 번호를 확인해 주세요.");
  }
}

async function encodedBlob(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return { bytes, base64: btoa(binary) };
}

async function sha256(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((value) => value.toString(16).padStart(2, "0")).join("");
}

export async function saveCaptureFrame({ blob, roadMaskBlob, gctvNumber, metadata, fetcher = fetch }) {
  if (metadata?.fault_simulation?.mode === CCTV_FAULT_MODES.CAMERA_OFFLINE) {
    throw new Error("CCTV 고장으로 입력 영상이 없어 촬영 이미지를 저장할 수 없습니다.");
  }
  if (blob?.type !== "image/png" || !Number.isInteger(gctvNumber) || gctvNumber < 1 || gctvNumber > 999999) {
    throw new Error("저장할 PNG와 GCTV 번호를 확인해 주세요.");
  }
  if ((roadMaskBlob !== undefined && roadMaskBlob?.type !== "image/png") || (metadata?.road_mask && !roadMaskBlob)) {
    throw new Error("같은 촬영 시점의 도로면 마스크 PNG가 없어 이미지와 함께 저장하지 않았습니다.");
  }
  const directionNumber = metadata?.camera?.direction_number;
  validateDirectionNumber(directionNumber);
  const directional = directionNumber !== undefined && metadata?.camera?.installation?.kind !== "USER_PLACED_VIRTUAL";
  if (directional && metadata.camera.gctv_number !== gctvNumber) {
    throw new Error("촬영 조건과 저장할 GCTV 번호가 맞지 않습니다.");
  }
  const [image, mask] = await Promise.all([encodedBlob(blob), roadMaskBlob ? encodedBlob(roadMaskBlob) : undefined]);
  const [imageHash, maskTransportHash] = mask ? await Promise.all([sha256(image.bytes), sha256(mask.bytes)]) : [];
  const response = await fetcher(ENDPOINT, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(60000),
    body: JSON.stringify({ gctv_number: gctvNumber, image_base64: image.base64, metadata,
      ...(mask ? { road_mask_base64: mask.base64 } : {}) }),
  });
  const result = await jsonResponse(response);
  if (response.status !== 201 || typeof result?.filename !== "string" || !result.filename
      || typeof result.directory !== "string" || !result.directory
      || result.width !== CCTV_FRAME_SIZE.width || result.height !== CCTV_FRAME_SIZE.height) {
    throw new Error("촬영 저장 완료 응답의 파일 정보가 맞지 않습니다.");
  }
  if (directional) {
    const match = new RegExp(`^GCTV${gctvNumber}-${directionNumber}_([0-9]{4,})\\.png$`).exec(result.filename);
    const sequence = match && Number(match[1]);
    if (!Number.isSafeInteger(sequence) || sequence < 1
        || result.metadata_filename !== result.filename.replace(/\.png$/, ".json")
        || result.relative_path !== `GCTV${gctvNumber}/${result.filename}`) {
      throw new Error("촬영 저장 응답의 GCTV 방향·파일명이 맞지 않습니다. 저장 폴더의 PNG·마스크·JSON을 확인해 주세요.");
    }
  }
  if (mask && (!matchesMaskContract(result.road_mask)
      || result.road_mask.filename !== result.filename.replace(/\.png$/i, "_road_mask.png")
      || result.road_mask.width !== CCTV_FRAME_SIZE.width || result.road_mask.height !== CCTV_FRAME_SIZE.height
      || !/^[a-f0-9]{64}$/.test(result.road_mask.sha256 ?? "")
      || result.image_sha256 !== imageHash || result.road_mask.paired_image_sha256 !== imageHash
      || result.road_mask.transport_sha256 !== maskTransportHash)) {
    throw new Error("이미지·도로면 마스크의 저장 응답이 촬영 파일과 맞지 않습니다. 저장 폴더의 PNG·마스크·JSON을 확인해 주세요.");
  }
  return result;
}
