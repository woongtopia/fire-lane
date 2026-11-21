/* 3D 클라이언트의 정식 사진·분석 연결. HTTP 규약: outputs/09_API명세서 §1·3·4.1.
   분석 요청은 config·vehicle·photo·client_run 네 필드다. ROI·기준 폭·정답을 분석 요청에 추가하지 않는다.
   촬영 입력은 실행 시작 때 고정하고 재전송은 같은 본문·키를 사용한다.
   토큰은 이 클로저 안에서만 사용하며 파일·브라우저 저장소에 기록하지 않는다.
   토큰을 비우면 팀 사이트 로그인 세션(HttpOnly 쿠키)을 같은 출처 요청에만 싣는다(DECISIONS §399).
   인증 방식은 실행마다 고정한다. 다른 주소의 API는 쿠키를 보내지 않으므로 토큰이 필요하다. */
import { isGisCctvId, isVirtualCctvId, getCaptureRegistrationError } from "./camera-registration.js";
import { ANALYSIS_TRIAL_DEFAULTS } from "./analysis-input.js";

const ID = (value) => typeof value === "string" && value.trim().length > 0 && value.length <= 512;
const OBJECT = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
// 작업 조회의 상세 사유를 촬영 회차의 기존 문자열 계약(500자·NUL 금지) 안에서만 전달한다.
const reasonMessage = (value) => typeof value === "string" && value.trim() && value.length <= 500 && !value.includes("\0")
  ? value : null;
const JOB_STATUSES = new Set(["queued", "running", "succeeded", "failed", "cancelled"]);
const RESULT_KEYS = ["analysis_result_id", "status", "publication_status", "publication_reason_code",
  "road_segment_id", "vehicle_profile_id", "config_id", "raw_free_width_m", "passage_deduction_m",
  "passage_deduction_state", "free_width_m", "vehicle_width_m", "vehicle_width_state", "margin_m",
  "color", "road_status_version", "reason_code", "reason_message"];
const ROAD_KEYS = ["road_segment_id", "vehicle_profile_id", "version", "observation_state", "has_cctv",
  "captured_at", "updated_at", "analysis_result_id", "ai_color", "raw_free_width_m", "free_width_m",
  "effective_passability", "reason_code", "manual_judgment"];
const pick = (value, keys) => Object.fromEntries(keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]));
const sameTimestamp = (value, expected) => expected === null ? value === null
  : typeof value === "string" && Number.isFinite(Date.parse(value)) && Date.parse(value) === Date.parse(expected);

class ApiFailure extends Error {
  constructor(code, message, { status = null, requestId = null } = {}) {
    super(message); this.code = code; this.http_status = status; this.request_id = requestId;
  }
}
const malformed = (message) => { throw new ApiFailure("invalid_response", message); };
function validateToken(token) {
  if (typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token) || token.length > 8192) {
    throw new Error("공백 없는 API 인증 토큰을 입력해 주세요.");
  }
}
const usesSession = (token) => token === undefined || token === null || token === "";

/** 빈 주소와 /api/v1은 현재 페이지 원점이다. 다른 서버는 명시하며 응답의 URL은 따라가지 않는다. */
export function normalizeAnalysisApiBase(value = "", pageUrl = globalThis.location?.href) {
  if (typeof value !== "string") throw new Error("분석 API 서버 주소를 확인해 주세요.");
  let url;
  try { url = new URL(value.trim() || "/api/v1", pageUrl); }
  catch { throw new Error("분석 API 서버 주소를 확인해 주세요."); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && local)) || url.username || url.password
      || url.search || url.hash || !["", "/", "/api/v1", "/api/v1/"].includes(url.pathname)) {
    throw new Error("API 주소는 HTTPS 서버 주소 또는 이 PC의 HTTP 주소와 /api/v1만 사용할 수 있습니다.");
  }
  return `${url.origin}/api/v1`;
}

function fixedInput(input) {
  if (!(input?.blob instanceof Blob) || input.blob.type !== "image/png" || !input.blob.size
      || typeof input.filename !== "string" || !/^[^\\/\r\n]{1,240}\.png$/i.test(input.filename)) {
    throw new Error("분석할 촬영 PNG와 파일 이름이 필요합니다.");
  }
  const { metadata: m, analysis: a, manifest } = input;
  if (!OBJECT(m) || m.source_kind !== "simulation" || !ID(m.road_segment_id)
      || !(isGisCctvId(m.camera_id) || isVirtualCctvId(m.camera_id)) || !ID(m.scenario_id) || !ID(m.scene_version)
      || !["masked", "not_required"].includes(m.masking_status) || !ID(m.privacy_review_ref)
      || !(m.captured_at === null || (typeof m.captured_at === "string" && Number.isFinite(Date.parse(m.captured_at))))
      || !OBJECT(manifest) || !OBJECT(a) || !ID(a.config_id) || !ID(a.vehicle_profile_id)) {
    throw new Error("사진 등록·분석에 필요한 촬영 조건을 확인해 주세요.");
  }
  if (isVirtualCctvId(m.camera_id)) {
    const camera = manifest.capture?.camera, saved = camera?.server_registration;
    if (getCaptureRegistrationError(camera) || camera?.cctv_site_id !== m.camera_id
        || saved?.scenario_id !== m.scenario_id || saved?.road_segment_id !== m.road_segment_id) {
      throw new Error("서버에 저장한 가상 CCTV의 시나리오·도로 연결을 확인해 주세요.");
    }
  }
  const result = structuredClone({ metadata: pick(m, ["road_segment_id", "camera_id", "source_kind", "captured_at",
    "masking_status", "privacy_review_ref", "scenario_id", "scene_version"]), manifest,
  analysis: pick(a, ["config_id", "vehicle_profile_id"]) });
  return { ...result, blob: input.blob, filename: input.filename };
}

/** start/retry는 최종 스냅샷을 반환한다. 입력·토큰 오류 외의 운영 오류는 error 상태로 전달한다.
 * retry({token})는 대기 중이 아닐 때 인증만 교체하며 촬영 입력·실행 ID·재전송 키는 유지한다.
 * 로그인 세션 실행의 retry는 브라우저의 현재 쿠키로 다시 보낸다(다시 로그인한 뒤에도 같은 요청).
 * waitForCapacity 실행만 분석 접수의 429 capacity_exceeded 뒤 같은 요청으로 대기·재전송한다.
 * capacityRetryMs는 작업 조회 주기와 별개이며 중지·회차 만료 확인 전까지 횟수를 제한하지 않는다.
 * stop은 클라이언트 대기만 중단하며 서버 작업을 취소하지 않는다. 새 촬영에는 새 인스턴스를 만든다. */
export function createAnalysisRun(options = {}) {
  return createRun(options);
}

/** 사진 등록까지만 실행한다. 분석·도로 상태 조회는 요청하지 않으며 기존 재시도 규약을 공유한다. */
export function createPhotoRegistration(options = {}) {
  return createRun(options, true);
}

function createRun({ input, apiBase, token, fetcher = fetch, onChange = () => {},
  pollIntervalMs = 1500, maxPolls = 80, requestTimeoutMs = 15000, uuid = () => crypto.randomUUID(),
  waitForCapacity = false, capacityRetryMs = 1500,
  clientRunId: suppliedClientRunId, photoIdempotencyKey, analysisIdempotencyKey,
  beforeStep, onRegistered, pageUrl = globalThis.location?.href } = {}, registrationOnly = false) {
  const base = normalizeAnalysisApiBase(apiBase, pageUrl), frozen = fixedInput(input);
  if (!registrationOnly && frozen.analysis.config_id !== ANALYSIS_TRIAL_DEFAULTS.configId) {
    throw new Error("현재 분석은 SegFormer B2 설정만 사용할 수 있습니다.");
  }
  const registeredApi = frozen.manifest.capture?.camera?.server_registration?.api_base;
  if (isVirtualCctvId(frozen.metadata.camera_id) && registeredApi !== base) {
    throw new Error("가상 CCTV를 저장한 서버와 사진 등록 API 주소가 다릅니다.");
  }
  const session = usesSession(token);
  if (session) {
    let pageOrigin = null;
    try { pageOrigin = new URL(pageUrl).origin; } catch { pageOrigin = null; }
    if (new URL(base).origin !== pageOrigin) {
      throw new Error("다른 주소의 API는 로그인 세션을 쓸 수 없습니다. 현재 화면과 같은 주소의 /api/v1을 사용해 주세요.");
    }
  } else {
    validateToken(token);
  }
  if (typeof fetcher !== "function" || typeof onChange !== "function"
      || !Number.isFinite(pollIntervalMs) || pollIntervalMs < 0 || pollIntervalMs > 60000
      || !Number.isInteger(maxPolls) || maxPolls < 1 || maxPolls > 10000
      || !Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0 || requestTimeoutMs > 300000
      || typeof waitForCapacity !== "boolean"
      || !Number.isFinite(capacityRetryMs) || capacityRetryMs <= 0 || capacityRetryMs > 60000
      || (beforeStep !== undefined && typeof beforeStep !== "function")
      || (onRegistered !== undefined && typeof onRegistered !== "function")) {
    throw new Error("분석 연결의 대기 설정이 유효하지 않습니다.");
  }
  let secret = session ? "" : token;
  const secrets = new Set(session ? [] : [token]);
  const newId = (prefix) => {
    const id = `${prefix}${uuid()}`;
    if (!/^[\x21-\x7e]{1,128}$/.test(id)) throw new Error("분석 실행 식별자를 만들지 못했습니다.");
    return id;
  };
  // 회차 수령 때 확정한 UUID와 키를 받아 재시도·분석 요청에도 그대로 사용한다.
  if (suppliedClientRunId !== undefined && (typeof suppliedClientRunId !== "string"
      || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(suppliedClientRunId))) {
    throw new Error("회차의 분석 실행 식별자는 UUID여야 합니다.");
  }
  for (const key of [photoIdempotencyKey, analysisIdempotencyKey]) {
    if (key !== undefined && (typeof key !== "string" || !/^[\x21-\x7e]{1,128}$/.test(key))) {
      throw new Error("회차의 재전송 키가 올바르지 않습니다.");
    }
  }
  const clientRunId = suppliedClientRunId ?? newId("3d-run-");
  const photoKey = photoIdempotencyKey ?? newId("3d-photo-");
  const analysisKey = analysisIdempotencyKey ?? newId("3d-analysis-");
  let disposed = false, epoch = 0, controller = null, activePromise = null, completedJob = null;
  const state = { client_run_id: clientRunId, photo_id: null, job_id: null,
    stage: "ready", status: "ready", busy: false, result: null, road_status: null,
    publication_state: "pending", outcome: null, reason_code: null, reason_message: null, error: null };
  const scrub = (value) => {
    if (typeof value === "string") {
      for (const known of secrets) value = value.split(known).join("[인증 정보 제거]");
      return value.replace(/Bearer\s+[^\s"<>]+/gi, "Bearer [인증 정보 제거]");
    }
    if (Array.isArray(value)) return value.map(scrub);
    if (OBJECT(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrub(item)]));
    return value;
  };
  const snapshot = () => structuredClone(scrub(state));
  const current = (run) => !disposed && epoch === run;
  const update = (patch, run) => {
    if (!current(run)) return;
    Object.assign(state, scrub(patch));
    try { onChange(snapshot()); } catch { /* 화면 오류가 요청을 중복 실행하지 않는다. */ }
  };
  const headers = (key, json = false) => ({ ...(session ? {} : { Authorization: `Bearer ${secret}` }), "X-Dataset-Id": "simulation",
    ...(key ? { "Idempotency-Key": key } : {}), ...(json ? { "Content-Type": "application/json" } : {}) });
  // 토큰 방식은 쿠키를 보내지 않고, 로그인 방식은 같은 출처의 세션 쿠키만 보낸다.
  const request = (path, options = {}) => new Request(`${base}${path}`, {
    credentials: session ? "same-origin" : "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer", ...options,
  });
  const multipart = new FormData();
  multipart.append("file", frozen.blob, frozen.filename);
  multipart.append("metadata", JSON.stringify(frozen.metadata));
  multipart.append("experiment_manifest", new Blob([JSON.stringify(frozen.manifest)], { type: "application/json" }), "experiment_manifest.json");
  // Request 생성 시 정해진 multipart boundary까지 재사용해야 같은 키·본문 재전송이다.
  let photoRequest = request("/photos", { method: "POST", headers: headers(photoKey), body: multipart });
  let analysisRequest = null;

  async function invokeHook(callback, args, run) {
    if (!current(run)) throw new ApiFailure("stopped", "조회가 중지됐습니다.");
    const signal = controller.signal;
    let rejectAbort;
    const aborted = new Promise((_, reject) => {
      rejectAbort = () => reject(new ApiFailure("stopped", "조회가 중지됐습니다."));
    });
    signal.addEventListener("abort", rejectAbort, { once: true });
    let timeout;
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new ApiFailure("request_hook_failed", "촬영 회차의 진행 확인 시간이 지났습니다.")), requestTimeoutMs);
    });
    try {
      await Promise.race([Promise.resolve().then(() => {
        if (!current(run)) throw new ApiFailure("stopped", "조회가 중지됐습니다.");
        return callback(...args);
      }), aborted, deadline]);
      if (!current(run)) throw new ApiFailure("stopped", "조회가 중지됐습니다.");
    } catch (error) {
      if (!current(run)) throw new ApiFailure("stopped", "조회가 중지됐습니다.");
      // 외부 진행 보고의 오류 원문에는 토큰·주소가 섞일 수 있어 그대로 노출하지 않는다.
      if (error instanceof ApiFailure) throw error;
      throw new ApiFailure("request_hook_failed", "촬영 회차의 상태 확인·진행 보고에 실패했습니다. 같은 실행으로 다시 시도해 주세요.");
    } finally {
      clearTimeout(timeout); signal.removeEventListener("abort", rejectAbort);
    }
  }

  async function exchange(template, expectedStatus, run) {
    if (!current(run)) throw new ApiFailure("stopped", "조회가 중지됐습니다.");
    const deadline = new AbortController(), combined = AbortSignal.any([controller.signal, deadline.signal]);
    let rejectAbort;
    const aborted = new Promise((_, reject) => { rejectAbort = () => reject(new ApiFailure(
      deadline.signal.aborted ? "request_timeout" : "stopped",
      deadline.signal.aborted ? "API 응답 대기 시간이 지났습니다. 같은 요청으로 다시 시도할 수 있습니다." : "조회가 중지됐습니다.")); });
    combined.addEventListener("abort", rejectAbort, { once: true });
    const timeout = setTimeout(() => deadline.abort(), requestTimeoutMs);
    const transport = (async () => {
      let response;
      try { response = await fetcher(template.clone(), { signal: combined }); }
      catch { throw new ApiFailure("connection_failed", "API에 연결하지 못했습니다. 서버 주소·실행 상태와 브라우저 교차 출처 허용(CORS)을 확인해 주세요."); }
      if (!response || !Number.isInteger(response.status) || response.redirected) malformed("API 응답 또는 이동된 서버 주소를 확인할 수 없습니다.");
      let data;
      try { data = await response.json(); }
      catch { throw new ApiFailure("invalid_response", `API가 JSON 응답을 반환하지 않았습니다 (HTTP ${response.status}).`, { status: response.status }); }
      if (response.status !== expectedStatus) {
        const error = OBJECT(data?.error) ? data.error : {};
        // 로그인 세션이 만료·로그아웃되면 다시 로그인한 뒤 같은 요청을 재시도하도록 안내한다.
        const message = session && response.status === 401
          ? "로그인이 필요합니다. 팀 사이트에 다시 로그인한 뒤 같은 요청 재시도를 눌러 주세요."
          : typeof error.message === "string" && error.message.trim() ? error.message : `API 요청이 실패했습니다 (HTTP ${response.status}).`;
        throw new ApiFailure(ID(error.code) ? error.code : "http_error", message,
          { status: response.status, requestId: ID(error.request_id) ? error.request_id : null });
      }
      if (!OBJECT(data)) malformed("API 응답 객체가 유효하지 않습니다.");
      return data;
    })();
    try {
      const data = await Promise.race([transport, aborted]);
      if (!current(run)) throw new ApiFailure("stopped", "조회가 중지됐습니다.");
      return data;
    } finally {
      clearTimeout(timeout); combined.removeEventListener("abort", rejectAbort);
    }
  }

  async function pause(run, intervalMs = pollIntervalMs) {
    if (!intervalMs || !current(run)) return;
    const signal = controller.signal;
    await new Promise((resolve) => {
      const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
      const timer = setTimeout(finish, intervalMs);
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted) finish();
    });
  }

  function checkPhoto(data) {
    if (!ID(data.photo_id) || data.storage_status !== "available"
        || !sameTimestamp(data.captured_at, frozen.metadata.captured_at)
        || ["road_segment_id", "camera_id", "source_kind", "masking_status"]
          .some((key) => data[key] !== frozen.metadata[key])
        || ["scenario_id", "scene_version"].some((key) => Object.hasOwn(data, key) && data[key] !== frozen.metadata[key])) {
      malformed("사진 등록 응답의 사진·도로·촬영 조건이 전송한 내용과 맞지 않습니다.");
    }
  }

  function failedOutcome(job) {
    if (job.status === "cancelled") return "cancelled";
    // 공통 오류와 명시적인 미산출 근거만 분류한다. 미정 사유를 추정해 통행 불가로 만들지 않는다.
    if (["internal_error", "dependency_unavailable", "storage_unavailable"].includes(job.reason_code)) return "execution_error";
    if (job.reason_code === "width_unavailable" || job.result?.vehicle_width_state === "unknown") return "analysis_unavailable";
    return "analysis_failed";
  }

  function checkJob(data, initial = false) {
    if (!ID(data.job_id) || (state.job_id && data.job_id !== state.job_id)
        || data.photo_id !== state.photo_id || data.client_run_id !== clientRunId || !JOB_STATUSES.has(data.status)) {
      malformed("분석 응답의 작업 번호·사진 번호·실행 번호 또는 상태가 맞지 않습니다.");
    }
    if (initial) return;
    if (["queued", "running"].includes(data.status)) {
      if (data.result !== null) malformed("진행 중 분석 응답에 완료 결과가 포함돼 있습니다.");
      return;
    }
    const r = data.result;
    if (data.status === "succeeded") {
      if (!OBJECT(r) || !ID(r.analysis_result_id) || r.status !== "succeeded"
          || !["green", "yellow", "red"].includes(r.color)
          || !["published", "history_only"].includes(r.publication_status)
          || !["raw_free_width_m", "passage_deduction_m", "free_width_m", "vehicle_width_m", "margin_m"].every((key) => Number.isFinite(r[key]))
          || r.raw_free_width_m < 0 || r.passage_deduction_m < 0 || r.vehicle_width_m <= 0
          || r.vehicle_width_state !== "confirmed" || r.passage_deduction_state !== "applied"
          || (r.publication_status === "published" && (!Number.isSafeInteger(r.road_status_version) || r.road_status_version < 0))
          || (r.publication_status === "history_only" && (r.road_status_version !== null || !ID(r.publication_reason_code)))) {
        malformed("분석 성공 응답의 폭·판정·게시 정보가 유효하지 않습니다.");
      }
    } else {
      if (!ID(data.reason_code)) malformed("실패·취소 분석 응답에 사유가 없습니다.");
      if (r !== null && (!OBJECT(r) || (r.color != null) || (r.margin_m != null))) {
        malformed("실패·취소한 분석에 통행 판정 색상 또는 여유 폭이 포함돼 있습니다.");
      }
    }
    if (OBJECT(r)) {
      for (const [key, expected] of [["road_segment_id", frozen.metadata.road_segment_id],
        ["vehicle_profile_id", frozen.analysis.vehicle_profile_id], ["config_id", frozen.analysis.config_id]]) {
        if ((data.status === "succeeded" || Object.hasOwn(r, key)) && r[key] !== expected) {
          malformed("분석 결과의 도로·차량·설정이 요청과 다릅니다.");
        }
      }
    }
  }

  async function verifyPublication(run) {
    const result = state.result;
    if (result.publication_status === "history_only") {
      update({ publication_state: "history_only", reason_code: result.publication_reason_code }, run); return;
    }
    update({ stage: "verifying", publication_state: "unverified" }, run);
    // 등록 GCTV도 시나리오 사진이다. 촬영 때 고정한 시나리오로만 게시 결과를 확인한다.
    const query = new URLSearchParams({ vehicle_profile_id: frozen.analysis.vehicle_profile_id,
      road_segment_id: frozen.metadata.road_segment_id, scenario_id: frozen.metadata.scenario_id });
    const data = await exchange(request(`/roads/status?${query}`, { headers: headers() }), 200, run);
    if (!Array.isArray(data.items) || data.items.length > 1 || data.next_cursor !== null) {
      malformed("현재 도로 상태 응답의 목록·페이지 정보가 맞지 않습니다.");
    }
    const road = data.items[0];
    if (!road) { update({ road_status: null, publication_state: "unverified", reason_code: "road_status_missing" }, run); return; }
    if (road.road_segment_id !== frozen.metadata.road_segment_id || road.vehicle_profile_id !== frozen.analysis.vehicle_profile_id
        || !Number.isSafeInteger(road.version) || road.version < 0) malformed("현재 도로 상태의 도로·차량·버전이 맞지 않습니다.");
    // 관제자 판단 등록·취소와 시나리오 삭제 뒤 복원은 결과를 바꾸지 않고 도로 version만 올린다.
    // 같은 결과 ID면 게시 version 이상이어도 현재 결과다(09 §2.1). 다른 결과 ID의 구분은 그대로다.
    const matches = road.analysis_result_id === result.analysis_result_id && road.version >= result.road_status_version;
    update({ road_status: pick(road, ROAD_KEYS), publication_state: matches ? "current" : road.version > result.road_status_version ? "superseded" : "unverified",
      reason_code: matches ? null : "road_status_changed" }, run);
  }

  async function flow(run) {
    if (!state.photo_id) {
      update({ stage: "registering", status: "registering" }, run);
      if (beforeStep) await invokeHook(beforeStep, ["photo", snapshot()], run);
      const photo = await exchange(photoRequest, 201, run); checkPhoto(photo);
      update({ photo_id: photo.photo_id }, run);
    }
    // 보고가 실패한 재시도는 같은 사진 번호를 다시 보고하고, 사진은 재등록하지 않는다.
    if (onRegistered) await invokeHook(onRegistered, [snapshot()], run);
    if (registrationOnly) {
      update({ stage: "finished", status: "registered", publication_state: "unverified" }, run);
      return;
    }
    while (!state.job_id) {
      if (!current(run)) return;
      update({ stage: "requesting", status: "requesting", reason_code: null, reason_message: null }, run);
      if (beforeStep) await invokeHook(beforeStep, ["analysis", snapshot()], run);
      analysisRequest ??= request("/analysis-jobs", { method: "POST", headers: headers(analysisKey, true),
        body: JSON.stringify({ client_run_id: clientRunId, photo_id: state.photo_id, ...frozen.analysis }) });
      let accepted;
      try { accepted = await exchange(analysisRequest, 202, run); }
      catch (error) {
        if (!waitForCapacity || !(error instanceof ApiFailure)
            || error.http_status !== 429 || error.code !== "capacity_exceeded") throw error;
        // 접수 전 대기이며 분석 실패가 아니다. 서버의 오류 원문 대신 고정된 대기 사유만 표시한다.
        update({ stage: "capacity_wait", status: "capacity_wait", reason_code: "capacity_exceeded" }, run);
        await pause(run, capacityRetryMs);
        continue;
      }
      checkJob(accepted, true);
      update({ job_id: accepted.job_id, stage: "polling", status: accepted.status }, run);
    }
    if (!completedJob) {
      for (let poll = 0; poll < maxPolls; poll++) {
        if (!current(run)) return;
        update({ stage: "polling" }, run);
        if (beforeStep) await invokeHook(beforeStep, ["poll", snapshot()], run);
        const job = await exchange(request(`/analysis-jobs/${encodeURIComponent(state.job_id)}`, { headers: headers() }), 200, run);
        checkJob(job);
        update({ status: job.status, reason_code: job.reason_code ?? null }, run);
        if (["succeeded", "failed", "cancelled"].includes(job.status)) {
          const result = OBJECT(job.result) ? pick(job.result, RESULT_KEYS) : null;
          if (result) result.reason_message = reasonMessage(result.reason_message);
          completedJob = { status: job.status, reason_code: job.reason_code,
            reason_message: reasonMessage(job.reason_message) ?? result?.reason_message ?? null, result };
          update({ result: completedJob.result }, run); break;
        }
        if (poll + 1 < maxPolls) await pause(run);
      }
      if (!completedJob) throw new ApiFailure("poll_timeout", "분석 대기 시간이 지났습니다. 작업 번호는 유지됩니다. 조회를 다시 시도해 주세요.");
    }
    if (!current(run)) return;
    if (completedJob.status === "succeeded") {
      update({ status: "succeeded", outcome: { green: "passable", yellow: "caution", red: "blocked" }[state.result.color] }, run);
      await verifyPublication(run);
    } else {
      // 통신 오류와 서버의 분석 실패를 분리한다. 원인 코드를 임의의 통행 불가로 바꾸지 않는다.
      update({ status: completedJob.status, outcome: failedOutcome(completedJob),
        reason_code: completedJob.reason_code, reason_message: completedJob.reason_message, publication_state: "unverified" }, run);
    }
    update({ stage: "finished" }, run);
  }

  function start() {
    if (disposed) return Promise.resolve(snapshot());
    if (activePromise) return activePromise;
    if (state.stage === "finished") return Promise.resolve(snapshot());
    const run = ++epoch;
    controller = new AbortController();
    update({ busy: true, error: null, outcome: null }, run);
    activePromise = flow(run).catch((error) => {
      if (!current(run)) return;
      const failure = error instanceof ApiFailure ? error : new ApiFailure("client_error", "분석 연결을 처리하지 못했습니다. 촬영 조건과 API 응답을 확인해 주세요.");
      update({ status: ["request_timeout", "poll_timeout"].includes(failure.code) ? "timeout" : "error",
        outcome: "execution_error", error: { code: failure.code, message: failure.message,
          http_status: failure.http_status, request_id: failure.request_id } }, run);
    }).finally(() => {
      if (current(run)) { activePromise = null; update({ busy: false }, run); }
    }).then(snapshot);
    return activePromise;
  }

  function stop() {
    if (disposed || !state.busy) return snapshot();
    ++epoch; controller?.abort(); activePromise = null;
    update({ busy: false, status: "stopped", error: null }, epoch);
    return snapshot();
  }
  function retry({ token: replacement } = {}) {
    if (disposed || activePromise) return start();
    if (session) {
      // 보낸 요청의 쿠키 사용 여부는 바꿀 수 없으므로 토큰으로의 전환은 새 촬영 요청에서 한다.
      if (!usesSession(replacement)) throw new Error("이 요청은 로그인 세션으로 시작했습니다. 토큰을 쓰려면 새로 촬영해 요청해 주세요.");
      return start();
    }
    if (replacement !== undefined) {
      validateToken(replacement);
      secret = replacement; secrets.add(replacement);
      // 본문과 multipart boundary는 유지하고 만료된 인증 헤더만 교체한다.
      photoRequest.headers.set("Authorization", `Bearer ${secret}`);
      analysisRequest?.headers.set("Authorization", `Bearer ${secret}`);
      Object.assign(state, scrub(state));
    }
    return start();
  }
  return { start, retry, stop, snapshot,
    dispose() { if (disposed) return; stop(); disposed = true; ++epoch; controller?.abort();
      Object.assign(state, scrub(state));
      photoRequest = null; analysisRequest = null; secret = ""; secrets.clear(); onChange = () => {}; },
  };
}
