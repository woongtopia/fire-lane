/* 로컬 촬영 저장 접점. 이미지와 같은 순간의 시험 설정을 별도 JSON 근거로 연결한다. */
import { CCTV_FRAME_SIZE } from "./capture-frame.js";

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

export async function readCaptureAvailability(fetcher = fetch) {
  const data = await jsonResponse(await fetcher(ENDPOINT, { cache: "no-store", signal: AbortSignal.timeout(10000) }));
  if (!data.available) throw new Error(data.message || "이 서버에서는 촬영 파일을 저장할 수 없습니다.");
  if (data.width !== CCTV_FRAME_SIZE.width || data.height !== CCTV_FRAME_SIZE.height || !data.directory) {
    throw new Error("촬영 저장 서버의 사진 크기 또는 저장 위치가 맞지 않습니다.");
  }
  return data;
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
export function buildCaptureMetadata({ selection, gctvNumber, placementSnapshot, site, cameraData,
  appearanceMode, capturedAt = new Date().toISOString() }) {
  return structuredClone({
    kind: "VIRTUAL_CCTV_CAPTURE", version: 1, source_kind: "simulation", value_status: "TEST",
    captured_at: capturedAt,
    image: { ...CCTV_FRAME_SIZE, mime_type: "image/png", overlays: "NONE" },
    camera: {
      gctv_number: gctvNumber, site_id: selection.siteId, direction_id: selection.directionId,
      settings_status: selection.settingsStatus, config: selection.config, pose: selection.pose,
      reference_model: "Hanwha Vision XNO-6080RG", lens_distortion: "NOT_APPLIED_UNCALIBRATED",
    },
    scene: {
      kind: site.kind, version: site.version, frame: site.frame, bounds: site.bounds,
      sources: site.sources, appearance_mode: appearanceMode,
      base_site_sha256: cameraData.site_sha256,
      base_cameras_sha256: cameraData.camera_expansion?.base_cameras_sha256 ?? null,
      gis_expansion_sha256: cameraData.camera_expansion?.gis_expansion_sha256 ?? null,
      scope_sha256: site.area_expansion?.selection?.scope_sha256 ?? null,
    },
    placement_snapshot: placementSnapshot,
    validation: { real_camera_match: "NOT_VERIFIED", ai_analysis: "NOT_RUN", passability: null },
  });
}

export async function saveCaptureFrame({ blob, gctvNumber, metadata, fetcher = fetch }) {
  if (blob?.type !== "image/png" || !Number.isInteger(gctvNumber) || gctvNumber < 1) {
    throw new Error("저장할 PNG와 GCTV 번호를 확인해 주세요.");
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  const response = await fetcher(ENDPOINT, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(60000),
    body: JSON.stringify({ gctv_number: gctvNumber, image_base64: btoa(binary), metadata }),
  });
  const result = await jsonResponse(response);
  if (response.status !== 201 || typeof result.filename !== "string" || !result.filename
      || typeof result.directory !== "string" || !result.directory
      || result.width !== CCTV_FRAME_SIZE.width || result.height !== CCTV_FRAME_SIZE.height) {
    throw new Error("촬영 저장 완료 응답의 파일 정보가 맞지 않습니다.");
  }
  return result;
}
