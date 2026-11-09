import {WIDTH_DEDUCTION_M, hasCorrectedWidth} from "./measured-width.js";

const hasId = value => typeof value === "string" && value.trim().length > 0;
const validIndex = value => Number.isSafeInteger(value) && value > 0;

// capture-results가 사진·분석 원본을 대조한 방향 하나만 받는다. scene_version은 촬영 시각으로도
// 생성되므로 사진 변화의 근거로 쓰지 않는다. 화면에서 고른 차량과 분석 차량이 같아야 한다.
export function judgmentCaptureFrame(entry, scope) {
  if (entry?.verified !== true || entry.checking || entry.error || !scope || !validIndex(scope.roundIndex)) return null;
  const {item, photo, analysis} = entry;
  const result = analysis?.result;
  if (!item || !photo || !result || analysis.status !== "succeeded" || analysis.is_current === false
      || result.status !== "succeeded" || !["succeeded", "reused"].includes(item.analysis_status)
      || ![scope.contextId, scope.requestId, item.camera_id, item.direction_id, item.road_segment_id,
        item.photo_id, item.client_run_id, result.config_id, result.vehicle_profile_id,
        item.analysis_result_id, item.job_id].every(hasId)) return null;
  const sourcePhotoId = item.analysis_status === "reused" ? item.analysis_photo_id : item.photo_id;
  const sourceVersion = sourcePhotoId === item.photo_id ? photo.version : entry.analysisSourceVersion;
  const capturedAt = Date.parse(item.captured_at);
  if (!hasId(sourcePhotoId) || analysis.photo_id !== sourcePhotoId
      || (item.analysis_photo_id != null && item.analysis_photo_id !== sourcePhotoId)
      || !validIndex(sourceVersion) || (analysis.version ?? 1) !== sourceVersion
      || (photo.version > 1 && entry.reportedRevision !== true)
      || (item.analysis_status === "reused" ? sourcePhotoId === item.photo_id
        : analysis.client_run_id !== item.client_run_id)
      || item.job_id !== analysis.job_id || result.analysis_result_id !== item.analysis_result_id
      || result.vehicle_profile_id !== scope.vehicleProfileId || result.road_segment_id !== item.road_segment_id
      || (scope.configId != null && scope.configId !== result.config_id)
      || photo.photoId !== item.photo_id || photo.siteId !== item.camera_id || photo.roadId !== item.road_segment_id
      || photo.captureContextId !== scope.contextId || photo.captureRequestId !== scope.requestId
      || (scope.dataset != null && scope.dataset !== photo.dataset) || !hasId(photo.dataset)
      || !validIndex(photo.version) || !Number.isFinite(capturedAt) || Date.parse(photo.capturedAt) !== capturedAt
      || !/^[a-f0-9]{64}$/.test(photo.sha256 ?? "")) return null;

  if (result.vehicle_width_state !== "confirmed" || result.passage_deduction_state !== "applied"
      || !Number.isFinite(scope.vehicleWidth) || scope.vehicleWidth <= 0 || result.vehicle_width_m !== scope.vehicleWidth
      || result.passage_deduction_m !== WIDTH_DEDUCTION_M || !hasCorrectedWidth(result.raw_free_width_m, result.free_width_m)
      || !["red", "yellow", "green"].includes(result.color)
      || (result.color === "red") !== (result.free_width_m < scope.vehicleWidth)) return null;

  const reused = item.analysis_status === "reused"
    || ["same_frame", "frame_unchanged"].includes(result.publication_reason_code);
  return {
    incidentId: scope.incidentId ?? null, contextId: scope.contextId, dataset: photo.dataset, scenarioId: scope.scenarioId ?? null,
    requestId: scope.requestId, roundIndex: scope.roundIndex, vehicleProfileId: scope.vehicleProfileId,
    vehicleWidth: scope.vehicleWidth, configId: result.config_id, cameraId: item.camera_id,
    directionId: item.direction_id, roadId: item.road_segment_id, runId: item.client_run_id,
    photoId: item.photo_id, photoVersion: photo.version, capturedAt, sha256: photo.sha256,
    sourcePhotoId, sourceVersion, resultId: result.analysis_result_id, reused, freeWidth: result.free_width_m, color: result.color,
  };
}

const targetFields = ["dataset", "scenarioId", "vehicleProfileId", "vehicleWidth", "configId",
  "roadId", "cameraId", "directionId"];

export function sameJudgmentTarget(reference, frame) {
  return frame.incidentId === reference.incidentId
    && (hasId(reference.incidentId) || frame.contextId === reference.contextId)
    && targetFields.every(key => frame[key] === reference[key]);
}

function compareFrames(reference, frame, comparison) {
  const sameImage = reference.sha256 === frame.sha256;
  const sameSource = frame.reused && frame.sourcePhotoId === reference.photoId
    && frame.resultId === reference.resultId;
  if (sameImage || sameSource) {
    if (comparison === "changed" || frame.color !== reference.color || frame.freeWidth !== reference.freeWidth)
      return "conflict";
    return sameImage || comparison === "unchanged" ? "unchanged" : "unavailable";
  }
  return ["changed", "unchanged"].includes(comparison) ? comparison : "unavailable";
}

// 누락·실패는 해당 방향의 촬영 회차가 끝날 때 null과 그 roundIndex로 보낸다.
// 같은 회차의 API version 증가나 재조회는 새로운 프레임이 아니다.
export function advanceJudgmentFrames(state, frame, roundIndex = frame?.roundIndex, comparisons = {}) {
  if (!validIndex(roundIndex) || (frame && roundIndex !== frame.roundIndex)) return state;
  if (!state) return frame ? {baseline: frame, lastFrame: frame, lastRound: roundIndex,
    candidate: null, needsReview: false} : null;
  const {baseline, candidate, lastFrame, lastRound} = state;
  if (state.needsReview || roundIndex <= lastRound) return state;
  if (frame && !sameJudgmentTarget(baseline, frame)) return state;

  const next = {...state, lastRound: roundIndex, candidate: null};
  if (!frame || frame.requestId === lastFrame.requestId || frame.runId === lastFrame.runId
      || frame.photoId === lastFrame.photoId || frame.photoId === baseline.photoId
      || frame.capturedAt <= lastFrame.capturedAt) return next;
  next.lastFrame = frame;
  const fromBaseline = compareFrames(baseline, frame, comparisons.baseline);
  if (fromBaseline === "unchanged" || fromBaseline === "conflict") return next;

  // B가 A와 달랐어도 다음 촬영 C가 B와 또 달라졌으면 같은 변화가 이어졌다고 할 수 없다.
  // 이미지 비교로 변화의 지속을 확인한 뒤 관제자가 확인한 A의 차감 후 폭과 C의 폭을 비교한다.
  if (candidate && frame.contextId === candidate.contextId && roundIndex === candidate.roundIndex + 1) {
    const fromCandidate = compareFrames(candidate, frame, comparisons.candidate);
    if (fromCandidate === "unchanged") {
      next.needsReview = frame.freeWidth < baseline.freeWidth;
      if (!next.needsReview) next.candidate = frame;
      return next;
    }
    if (fromCandidate !== "changed") return next;
  }
  if (fromBaseline === "changed") next.candidate = frame;
  return next;
}
