/* 공통 판단 API(09 §6, PR #414). 화면이 실제 선택 차량과 로그인/데이터셋에 묶은 request를 넘긴다. */
import {newIdempotencyKey} from "./api-client.js";

const text = value => typeof value === "string" && value.trim().length > 0;
const id = value => text(value) && /^[^\s\\{}?#/\u0000-\u001f\u007f]{1,200}$/u.test(value)
  && value !== "." && value !== "..";

const missingAnalysis = row => row?.analysis_result_id===null && row.ai_color===null && row.free_width_m===null;

export function realDirectionObservation(snapshot,roadId,cameraId,{directionId,photoId,version,allowMissingAnalysis=false}){
  if(snapshot?.dataset!=="real")return null;
  const rows=(snapshot.direction_observations ?? []).filter(row=>row.road_segment_id===roadId && row.camera_id===cameraId
    && (directionId==null || row.direction_id===directionId) && (photoId==null || row.photo_id===photoId && row.photo_version===version));
  return rows.length===1 && (id(rows[0].analysis_result_id) || allowMissingAnalysis && missingAnalysis(rows[0])) ? rows[0] : null;
}

function scopeOf({dataset, incidentId, scenarioId, contextId, photo, roadId, vehicleProfileId}) {
  if (!["real", "simulation"].includes(dataset) || !id(vehicleProfileId))
    throw new Error("데이터셋과 공용 서버에 등록된 선택 차량을 확인하세요.");
  if (!photo?.shared || photo.example || photo.dataset !== dataset || !id(roadId)
    || photo.roadId !== roadId || !id(photo.photoId) || !Number.isSafeInteger(photo.version) || photo.version < 1)
    throw new Error("현재 데이터셋의 공유 사진과 연결 도로를 확인하세요.");
  if (dataset === "simulation" && scenarioId != null && !id(scenarioId)) throw new Error("시나리오를 확인하세요.");
  // §6 서버는 독립적인 신고 키가 없다. 등록 때 보낸 관측 범위에서 같은 신고·사진 버전의 이력만 고른다.
  return "\nGIS 신고 근거 " + JSON.stringify([incidentId, scenarioId ?? null, contextId ?? null, photo.version]);
}

function checkIdentity(target, photo, status) {
  const {dataset, roadId, vehicleProfileId, scenarioId} = target;
  const expected = target.photo;
  if (photo?.photo_id !== expected.photoId || photo.road_segment_id !== roadId
    || (expected.siteId && photo.camera_id !== expected.siteId)
    || (dataset === "real" ? !["field_photo", "saved_video_frame"].includes(photo.source_kind)
      : photo.source_kind !== "simulation" || !id(photo.scenario_id) || (scenarioId != null && photo.scenario_id !== scenarioId)))
    throw new Error("공유 사진·도로 또는 시나리오가 바뀌었습니다. 사진을 다시 확인하세요.");
  if (status?.road_segment_id !== roadId || status.vehicle_profile_id !== vehicleProfileId
    || !Number.isSafeInteger(status.version) || status.version < 0)
    throw new Error("이 도로·차량의 현재 버전을 확인할 수 없습니다.");
}

function writeError({photo:expected, dataset, roadId, vehicleProfileId, scenarioId, contextId, incidentId,directionObservation}, photo, status, incident=false) {
  if (!text(incidentId)) return "판단을 기록할 신고를 먼저 시작하세요.";
  if (expected.version !== photo.version) return "현재 공유 사진 버전이 바뀌었습니다. 사진을 다시 확인하세요.";
  const checkReuseAtSave=incident && expected.captureNeedsReuseProof===true && expected.captureItem?.analysis_status==="reused"
    && id(expected.captureItem.analysis_photo_id) && expected.captureItem.analysis_photo_id!==expected.photoId;
  if (dataset === "simulation" && (!id(scenarioId) || !text(contextId) || expected.captureContextId !== contextId
    || (expected.captureVerificationMessage && !checkReuseAtSave) || expected.captureItem?.photo_id !== photo.photo_id
    || expected.captureItem.road_segment_id !== roadId || !["succeeded", "reused"].includes(expected.captureItem.analysis_status)
    || !id(expected.captureItem.analysis_result_id))) return "현재 시나리오·촬영 요청에 연결된 분석 사진이 필요합니다.";
  // 신고 API는 같은 도로에서 먼저 분석한 방향도 그 회차·사진·작업과 대조한다.
  if(incident && dataset==="simulation")return null;
  if(incident && dataset==="real" && directionObservation){
    // 서버가 신고 조회에서 준 정확한 방향의 관측은 같은 도로의 다른 방향이 더 늦게 게시돼도 유효하다.
    const matching=directionObservation?.photo_id===photo.photo_id && directionObservation.photo_version===photo.version
      && directionObservation.camera_id===photo.camera_id && directionObservation.road_segment_id===roadId
      && id(directionObservation.direction_id);
    if(!matching)return "이번 신고의 CCTV 방향과 최신 사진 근거가 다릅니다.";
    const analysis=expected.analysis;
    if(analysis && (analysis.is_current===false || analysis.photo_id!==undefined && analysis.photo_id!==photo.photo_id
      || analysis.version!==undefined && analysis.version!==photo.version
      || analysis.result?.road_segment_id!==undefined && analysis.result.road_segment_id!==roadId))
      return "선택한 사진과 분석 결과가 일치하지 않습니다.";
    if(analysis && !["failed","succeeded"].includes(analysis.status))
      return "이번 신고의 최신 사진 분석 상태를 다시 확인하세요.";
    // history_only 결과는 사진 캐시까지 전달되지 않아 같은 버전의 과거 성공이 남을 수 있다.
    // 성공 ID와 실패 null 모두 최신 신고 방향을 기준으로 삼고 캐시·다른 방향의 값으로 채우지 않는다.
    return id(directionObservation.analysis_result_id) || missingAnalysis(directionObservation)
      ? null : "이번 신고의 최신 사진 분석 상태를 다시 확인하세요.";
  }
  const analysis = expected.analysis;
  if (analysis && (analysis.is_current === false || analysis.status !== "succeeded"
    || analysis.photo_id !== expected.photoId || (analysis.version !== undefined && analysis.version !== expected.version)
    || analysis.result?.road_segment_id !== roadId)) return "선택한 사진과 분석 결과가 일치하지 않습니다.";
  // 현장 사진 목록을 다른 PC에서 연 경우 브라우저에는 이전 분석 작업이 없다.
  // 서버가 이 사진 버전·차량에 대해 증명한 게시 결과를 별도로 읽은 현재 도로 상태와 대조한다.
  if (dataset === "real" && status.observation_state === "current" && Object.hasOwn(photo, "published_analysis")) {
    const proof = photo.published_analysis;
    return proof?.photo_id === expected.photoId && proof.photo_version === expected.version
      && proof.road_segment_id === roadId && proof.vehicle_profile_id === vehicleProfileId
      && id(proof.analysis_result_id) && proof.analysis_result_id === status.analysis_result_id
      ? null : "선택한 사진 버전과 현재 도로·차량의 게시 분석이 다릅니다. 최신 근거를 확인하세요.";
  }
  const resultId = dataset === "simulation" ? expected.captureItem.analysis_result_id : analysis?.result?.analysis_result_id;
  if (analysis && analysis.result.vehicle_profile_id !== vehicleProfileId)
    return "선택한 사진·차량과 분석 결과가 일치하지 않습니다.";
  if (status.observation_state === "current" && id(resultId) && status.analysis_result_id === resultId) return null;
  if (status.observation_state === "missing" && status.analysis_result_id === null && !resultId && dataset === "real") return null;
  return "선택한 사진과 현재 도로·차량의 게시 분석이 다릅니다. 최신 근거를 확인하세요.";
}

function samePhotoVersion(row, target, photo) {
  if (row.evidence_ref !== target.photo.photoId || typeof row.observation_scope !== "string") return false;
  const marker = "\nGIS 신고 근거 ";
  const at = row.observation_scope.lastIndexOf(marker);
  if (at < 0) return false; // §6 기존 기록에 사진 버전이 없으면 이 버전의 판단으로 확정할 수 없다.
  try {
    const parts = JSON.parse(row.observation_scope.slice(at + marker.length));
    return Array.isArray(parts) && parts.length === 4 && text(parts[0])
      && parts[1] === (photo.scenario_id ?? null) && parts[3] === target.photo.version;
  } catch { return false; }
}

export function createSharedManualJudgments({request, createKey = newIdempotencyKey}) {
  let controller = new AbortController();
  const snapshots = new Map(), writes = new Map();

  async function call(path, options, signal) {
    signal.throwIfAborted();
    const result = await request(path, {...options, signal});
    signal.throwIfAborted();
    return result;
  }

  function identify(target) {
    const scope = scopeOf(target);
    const key = JSON.stringify([target.dataset, target.roadId, target.vehicleProfileId, target.photo.photoId, scope]);
    return {scope, key, path:`/roads/${encodeURIComponent(target.roadId)}/manual-judgments`};
  }

  async function inspect(target,{incident=false}={}) {
    identify(target);
    const signal = controller.signal;
    const query = {vehicle_profile_id:target.vehicleProfileId};
    const [photo, roads] = await Promise.all([
      call(`/photos/${encodeURIComponent(target.photo.photoId)}`, target.dataset === "real" ? {query} : {}, signal),
      call("/roads/status", {query:{...query, road_segment_id:target.roadId,
        scenario_id:target.dataset === "simulation" ? target.scenarioId : undefined}}, signal),
    ]);
    const status = roads?.items?.length === 1 ? roads.items[0] : null;
    checkIdentity(target, photo, status);
    return {photo,status,writeError:writeError(target,photo,status,incident)};
  }
  async function read(target) {
    const {scope,key,path}=identify(target);
    const signal=controller.signal,query={vehicle_profile_id:target.vehicleProfileId};
    const {photo,status,writeError:guard}=await inspect(target);
    const history = [], evidenceHistory = [], cursors = new Set();
    let cursor = null;
    do {
      const page = await call(path, {query:{...query, cursor}}, signal);
      if (!Array.isArray(page?.items)) throw new Error("관제 판단 이력 응답을 확인할 수 없습니다.");
      for (const row of page.items) {
        if (row?.road_segment_id !== target.roadId || row.vehicle_profile_id !== target.vehicleProfileId)
          throw new Error("요청과 다른 도로·차량의 이력이 반환되었습니다.");
        if (samePhotoVersion(row, target, photo)) {
          evidenceHistory.push(row);
          if (row.observation_scope.endsWith(scope)) history.push(row);
        }
      }
      cursor = page.next_cursor;
      if (cursor !== null && (!text(cursor) || cursors.has(cursor))) throw new Error("관제 판단 이력의 다음 페이지가 잘못되었습니다.");
      cursors.add(cursor);
    } while (cursor !== null);
    signal.throwIfAborted();
    const snapshot = {status, history, evidenceHistory, writeError:guard};
    // 겹친 읽기의 오래된 버전이 다음 쓰기의 기준이 되지 않는다.
    if (!snapshots.has(key) || snapshots.get(key).status.version <= status.version) snapshots.set(key, snapshot);
    return snapshot;
  }

  async function write(target, action, fields) {
    if (!text(target.incidentId)) throw new Error("판단을 기록할 신고를 먼저 시작하세요.");
    const {key, scope, path} = identify(target);
    const fingerprint = JSON.stringify([key, action, fields]);
    const signal = controller.signal;
    const prior = writes.get(fingerprint);
    if (prior?.pending) return prior.pending;
    const attempt = prior ?? {idempotencyKey:createKey()};
    writes.set(fingerprint, attempt);
    async function send() {
      if (!attempt.body) {
        // 사진 교체만으로 도로 버전이 오르지는 않는다. 근거는 쓰기 직전에 다시
        // 검증하고, 등록의 기대 도로 버전은 관제자가 열어 보았던 값으로 유지한다.
        const viewed = snapshots.get(key);
        const snapshot = await read(target);
        const basis = action === "save" && viewed ? viewed.status : snapshot.status;
        const version = basis.version;
        if (action === "revoke") {
          if (!snapshot.history.some(row => row.judgment_id === fields.judgmentId && row.status !== "revoked"))
            throw new Error("이 신고·사진에 저장된 철회 가능한 판단을 확인하세요.");
          attempt.path = `/manual-judgments/${encodeURIComponent(fields.judgmentId)}/revocation`;
          attempt.body = {expected_status_version:version, reason:fields.reason};
        } else {
          if (snapshot.writeError) throw new Error(snapshot.writeError);
          attempt.path = path;
          attempt.body = {...fields, observation_scope:fields.observation_scope + scope,
            vehicle_profile_id:target.vehicleProfileId, expected_status_version:version,
            based_on_analysis_result_id:basis.analysis_result_id, evidence_ref:target.photo.photoId};
        }
      }
      const row = await call(attempt.path, {method:"POST", body:attempt.body, idempotencyKey:attempt.idempotencyKey}, signal);
      const valid = action === "revoke" ? row?.status === "revoked" && row.judgment_id === fields.judgmentId
        : row?.road_segment_id === target.roadId && row.vehicle_profile_id === target.vehicleProfileId
          && row.decision === fields.decision && row.evidence_ref === target.photo.photoId
          && row.observation_scope === attempt.body.observation_scope && id(row.judgment_id)
          && row.status === (fields.expires_at === null ? "needs_review" : "active");
      if (!valid || row.road_status_version !== attempt.body.expected_status_version + 1)
        throw new Error("서버의 판단 저장 결과를 확인하지 못했습니다. 다시 조회하세요.");
      snapshots.delete(key);
      writes.delete(fingerprint);
      return row;
    }
    attempt.pending = send().catch(async error => {
      signal.throwIfAborted();
      if (!attempt.body || (error.status >= 400 && error.status < 500)) writes.delete(fingerprint);
      if (error.status === 409) {
        snapshots.delete(key);
        // 최신 근거로 자동 덮어쓰지 않는다. 원래 오류도 잃지 않는다.
        try { await read(target); } catch { signal.throwIfAborted(); }
      }
      throw error;
    }).finally(() => { attempt.pending = null; });
    return attempt.pending;
  }

  return {
    read,inspect,
    async save(target, {decision, reason, observationScope, observedAt = null, expiresAt = null}) {
      if (!["passable", "impassable"].includes(decision) || !text(reason) || !text(observationScope))
        throw new Error("판단·사유·사진의 확인 범위를 입력하세요.");
      return write(target, "save", {decision, reason, observation_scope:observationScope, observed_at:observedAt, expires_at:expiresAt});
    },
    async revoke(target, judgmentId, reason) {
      if (!id(judgmentId) || !text(reason)) throw new Error("철회할 판단과 사유를 확인하세요.");
      return write(target, "revoke", {judgmentId, reason});
    },
    reset() {
      controller.abort();
      controller = new AbortController();
      snapshots.clear();
      writes.clear();
    },
  };
}
