/* GIS의 CCTV 목록을 고정해 순차 촬영·등록한다. analyze 모드는 같은 대상으로 분석과 진행 보고도 잇는다. */
import { captureCameraRegistration, isGisCctvId } from "./camera-registration.js";
import { listAnalysisRoads } from "./analysis-input.js";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const id = value => typeof value === "string" && value.length > 0 && value.length <= 256
  && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
const fail = message => { throw new Error(message); };
const clone = value => structuredClone(value);
const uuidId = value => typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
function freeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (object(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  if (value === undefined) return "null";
  if (typeof value === "number" && !Number.isFinite(value)) fail("자동 촬영 조건의 숫자를 확인해 주세요.");
  if (!["string", "number", "boolean"].includes(typeof value) && value !== null) fail("자동 촬영 조건은 JSON 값이어야 합니다.");
  return JSON.stringify(value);
}
function fixedRequest(request) {
  if (!object(request) || ![request.capture_request_id, request.context_id, request.scenario_id].every(id)
      || !Array.isArray(request.camera_ids) || !request.camera_ids.length || request.camera_ids.length > 1000
      || !request.camera_ids.every(isGisCctvId)) {
    fail("촬영 요청 ID·시나리오·GIS CCTV ID 목록을 확인해 주세요.");
  }
  canonical(request);
  return freeze(clone({ ...request, camera_ids: [...new Set(request.camera_ids)] }));
}

function planTargets(request, cameraData, roadSites, site, analyze, uuid) {
  const roads = new Map(listAnalysisRoads(site).map(road => [road.analysis_id, road]));
  const cameras = cameraData?.cameras ?? [];
  const items = [], targets = [];
  const add = (cameraId, target, reason = null) => {
    const item = { camera_id: cameraId, site_id: target?.siteId ?? null,
      direction_id: target?.direction?.id ?? null, direction_number: target?.directionNumber ?? null,
      road_segment_id: target?.road?.analysis_id ?? null, status: reason ? "unavailable" : "pending",
      photo_id: null, reason };
    if (analyze) {
      const clientRunId = uuid();
      if (!uuidId(clientRunId) || items.some(existing => existing.client_run_id === clientRunId)) fail("방향별 실행 UUID를 만들지 못했습니다.");
      Object.assign(item, {client_run_id:clientRunId, analysis_status:reason ? "failed" : "pending",
        captured_at:null, scene_version:null, analysis_photo_id:null, job_id:null, analysis_result_id:null,
        reason_code:reason ? "capture_mapping_unavailable" : null, reason_message:reason});
    }
    items.push(item);
    targets.push(target ? freeze(clone(target)) : null);
  };
  for (const cameraId of request.camera_ids) {
    const matches = cameras.filter(camera => camera?.source_properties?.cctv_site_id === cameraId);
    if (matches.length !== 1) {
      add(cameraId, null, matches.length ? "동일한 GIS CCTV ID가 장면 자료에 중복되어 있습니다." : "요청한 CCTV가 현재 3D 장면 자료에 없습니다.");
      continue;
    }
    const camera = matches[0], registration = captureCameraRegistration({ siteId: camera.id }, cameraData);
    if (registration.registration_reason) { add(cameraId, null, registration.registration_reason); continue; }
    const directions = roadSites.get(camera.id)?.directions;
    if (!Array.isArray(directions) || !directions.length) { add(cameraId, null, "CCTV의 촬영 방향을 찾지 못했습니다."); continue; }
    const counts = new Map();
    for (const direction of directions) counts.set(direction?.id, (counts.get(direction?.id) ?? 0) + 1);
    // 잘못되거나 중복된 방향 ID로 서버의 고정 대상 목록을 꾸미지 않는다.
    if (analyze && directions.some(direction => !id(direction?.id)
        || !direction.id.startsWith(`${camera.id}:`) || counts.get(direction.id) !== 1)) {
      add(cameraId, null, "CCTV의 촬영 방향 ID가 없거나 중복되어 있습니다."); continue;
    }
    directions.forEach((direction, index) => {
      const roadId = typeof direction?.id === "string" ? direction.id.split(":")[1] : "";
      const road = roads.get(roadId);
      const target = { cameraId, siteId: camera.id, camera, direction: direction ?? null, directionNumber: index + 1, road: road ?? null };
      if (!id(direction?.id) || !direction.id.startsWith(`${camera.id}:`) || counts.get(direction.id) !== 1) {
        add(cameraId, target, "CCTV의 촬영 방향 ID가 없거나 중복되어 있습니다.");
      } else if (!Array.isArray(direction.source_road_ids) || !direction.source_road_ids.length || !road) {
        add(cameraId, target, "촬영 방향의 도로를 장면 자료에서 찾지 못했습니다.");
      } else if (!road.analysis_available) add(cameraId, target, road.analysis_reason);
      else add(cameraId, target);
    });
  }
  return { items, targets };
}

/** capture와 createRegistration을 주입하므로 HTTP 수신 계약 없이 같은 실행기를 검수할 수 있다. */
export function createCaptureBatch({ cameraData, roadSites, site, capture, createRegistration, onChange = () => {},
  uuid = () => crypto.randomUUID() } = {}) {
  if (!Array.isArray(cameraData?.cameras) || !(roadSites instanceof Map) || typeof capture !== "function"
      || typeof createRegistration !== "function" || typeof onChange !== "function" || typeof uuid !== "function") fail("자동 촬영 연결 설정을 확인해 주세요.");
  let current = null, disposed = false, generation = 0;
  const history = new Map(), secrets = new Set();
  const clean = value => {
    if (typeof value === "string") {
      for (const secret of secrets) if (secret) value = value.split(secret).join("[인증 정보 제거]");
      return value.replace(/Bearer\s+[^\s"<>]+/gi, "Bearer [인증 정보 제거]");
    }
    if (Array.isArray(value)) return value.map(clean);
    if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, clean(entry)]));
    return value;
  };
  const result = context => clone(clean(context.state));
  const snapshot = () => current ? result(current) : { status: "idle", busy: false, items: [] };
  const live = (context, epoch) => !disposed && current === context && epoch === generation;
  const notify = () => { try { onChange(snapshot()); } catch { /* UI 오류로 촬영을 중복 실행하지 않는다. */ } };
  const reason = error => clean(typeof error?.message === "string" ? error.message.slice(0, 1000) : "촬영·등록 처리를 완료하지 못했습니다.");
  const remember = context => {
    history.set(context.request.capture_request_id, { fingerprint: context.fingerprint, result: clone(clean(context.state)) });
    while (history.size > 20) history.delete(history.keys().next().value);
  };
  const clearRun = context => {
    try { context.run?.dispose(); } catch { /* 완료 기록과 다음 방향은 보존한다. */ }
    context.run = null; context.frame = null;
  };
  const finish = context => {
    const successes = context.state.items.filter(item => context.analyze ? item.analysis_status === "succeeded" : item.status === "registered").length;
    context.state.status = successes === context.state.items.length ? "completed" : successes ? "partial_failed" : "failed";
    context.state.busy = false;
    remember(context); context.settings = null; context.targets = []; clearRun(context); notify();
  };

  const assertLive = (context, epoch) => { if (!live(context, epoch)) throw new Error("촬영 실행이 중지되었습니다."); };
  async function hook(context, epoch, name, stage) {
    assertLive(context, epoch);
    const callback = context.hooks[name];
    if (callback) {
      try { await (name === "beforeStep" ? callback(stage, result(context)) : callback(result(context))); }
      catch (error) {
        if (live(context, epoch)) context.state.hook_error = {
          code:"request_hook_failed", stage:name === "beforeStep" ? stage : name,
          http_status:Number.isInteger(error?.http_status ?? error?.status) ? (error.http_status ?? error.status) : null,
          message:"촬영 요청의 수령·진행 상태를 확인하지 못했습니다. 같은 요청의 상태를 확인해 주세요.",
        };
        throw error;
      }
    }
    assertLive(context, epoch);
  }
  async function report(context, epoch) {
    context.reportPending = true;
    await hook(context, epoch, "onProgress");
    context.reportPending = false;
  }
  function updateAnalysisItem(context, item, value) {
    if (!context.analyze) return;
    if (id(value?.photo_id)) item.photo_id = value.photo_id;
    if (id(value?.job_id)) item.job_id = value.job_id;
    if (value?.publication_state) item.publication_state = value.publication_state;
  }
  function failAnalysis(item, code, message) {
    item.analysis_status = "failed";
    item.reason_code = code; item.reason_message = message;
    item.reason = message;
  }

  async function execute(context, epoch, retrying) {
    if (!context.begun) {
      await hook(context, epoch, "beforeStart");
      context.begun = true;
    }
    if (context.reportPending) await report(context, epoch);
    for (; context.index < context.targets.length; context.index++) {
      if (!live(context, epoch)) return result(context);
      const item = context.state.items[context.index], target = context.targets[context.index];
      if (item.status === "unavailable" || item.status === "capture_failed"
          || (context.analyze && ["succeeded", "failed"].includes(item.analysis_status))) {
        // 완료 보고만 재시도한 뒤 다음 방향에 이전 PNG·분석 실행기를 넘기지 않는다.
        clearRun(context); retrying = false; continue;
      }
      if (!context.frame) {
        await hook(context, epoch, "beforeStep", "capture");
        item.status = "capturing"; item.reason = null; notify();
        if (!live(context, epoch)) return result(context);
        try { context.frame = await capture(target, context.settings); }
        catch (error) {
          if (!live(context, epoch)) return result(context);
          item.status = "capture_failed"; item.reason = reason(error);
          if (context.analyze) failAnalysis(item, error?.captureCode === "camera_unavailable" ? "camera_unavailable" : "capture_failed",
            error?.captureCode === "camera_unavailable" ? "CCTV 고장 또는 영상 입력 상태 때문에 해당 방향을 촬영할 수 없습니다."
              : "해당 방향의 이미지를 촬영하지 못했습니다.");
          notify(); await report(context, epoch); continue;
        }
        if (!live(context, epoch)) { context.frame = null; return result(context); }
        if (context.analyze) {
          const capturedAt = context.frame.metadata?.captured_at;
          if (typeof capturedAt !== "string" || !Number.isFinite(Date.parse(capturedAt))) fail("실제 촬영 시각을 확인할 수 없습니다.");
          const sceneVersion = context.frame.sceneVersion ?? context.settings.sceneVersion;
          if (!id(sceneVersion)) fail("촬영 당시 장면 버전을 확인할 수 없습니다.");
          item.captured_at = capturedAt; item.scene_version = sceneVersion;
        }
      }
      item.status = "registering"; item.reason = null; notify();
      if (!live(context, epoch)) return result(context);
      try {
        if (!context.run) {
          const index = context.index;
          context.run = await createRegistration({ capture: context.frame, target, settings: context.settings, item:clone(item),
            request: context.request, onChange: state => {
              if (!disposed && current === context && context.state.status === "running" && context.index === index
                  && id(state?.photo_id)) { item.photo_id = state.photo_id; updateAnalysisItem(context, item, state); notify(); }
            }, beforeStep:stage => hook(context, context.epoch, "beforeStep", stage),
            onRegistered:async state => {
              const activeEpoch = context.epoch;
              assertLive(context, activeEpoch); updateAnalysisItem(context, item, state);
              item.status = "registered"; notify();
              await report(context, activeEpoch);
              assertLive(context, activeEpoch); item.status = "analyzing"; notify();
            } });
          if (!live(context, epoch)) { clearRun(context); return result(context); }
        }
        if (!context.run || typeof context.run.start !== "function" || typeof context.run.retry !== "function") {
          fail("사진 등록 실행기를 준비하지 못했습니다.");
        }
        const registered = await (retrying ? context.run.retry({ token: context.settings.token }) : context.run.start());
        if (!live(context, epoch)) return result(context);
        if (context.analyze) {
          updateAnalysisItem(context, item, registered);
          if (context.state.hook_error || registered?.error?.code === "request_hook_failed") {
            fail("촬영 요청 상태를 확인하지 못해 실행을 멈췄습니다.");
          }
          // 도로 상태 후속 조회가 실패해도 검증된 분석 결과 자체는 회차에 보고한다.
          if (registered?.result?.status === "succeeded" && id(registered.result.analysis_result_id)
              && id(item.photo_id) && id(item.job_id)) {
            Object.assign(item, {status:"analyzed", analysis_status:"succeeded", analysis_photo_id:item.photo_id,
              analysis_result_id:registered.result.analysis_result_id, reason_code:null, reason_message:null, reason:null});
          } else if (["failed", "cancelled"].includes(registered?.status)) {
            item.status = "analysis_failed";
            const code = typeof registered.reason_code === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(registered.reason_code)
              ? registered.reason_code : "analysis_failed";
            failAnalysis(item, code, registered.outcome === "analysis_unavailable" ? "해당 사진에서 통행 폭을 산출하지 못했습니다."
              : registered.outcome === "execution_error" ? "분석 실행 환경에서 오류가 발생했습니다." : "사진 분석이 완료되지 않았습니다.");
          } else {
            const error = new Error(registered?.error?.message || "사진 등록·분석을 마치지 못했습니다. 같은 실행으로 재시도하세요.");
            error.code = registered?.error?.code; throw error;
          }
          await report(context, epoch);
          clearRun(context); retrying = false; notify(); continue;
        }
        if (registered?.status !== "registered" || !id(registered?.photo_id)) {
          fail(registered?.error?.message || "사진 등록이 완료되지 않았습니다. 같은 촬영본으로 재시도하세요.");
        }
        item.status = "registered"; item.photo_id = registered.photo_id; item.reason = null;
        clearRun(context); retrying = false; notify();
      } catch (error) {
        if (!live(context, epoch)) return result(context);
        item.status = context.analyze && item.photo_id ? "analysis_failed" : "registration_failed"; item.reason = reason(error);
        if (context.analyze && item.analysis_status === "pending") {
          item.reason_code = context.state.hook_error ? "request_report_failed"
            : typeof error?.code === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(error.code) ? error.code
              : item.photo_id ? "analysis_request_failed" : "photo_registration_failed";
          item.reason_message = context.state.hook_error ? "촬영 회차의 상태 확인·진행 보고에 실패했습니다."
            : item.photo_id ? "등록한 사진의 분석 접수·결과 조회를 마치지 못했습니다." : "촬영 사진의 서버 등록을 마치지 못했습니다.";
        }
        context.state.status = "paused"; context.state.busy = false; notify();
        return result(context);
      }
    }
    if (live(context, epoch)) finish(context);
    return result(context);
  }
  function launch(context, retrying = false) {
    const epoch = ++generation;
    context.epoch = epoch;
    context.state.status = "running"; context.state.busy = true;
    context.state.hook_error = null; context.state.error = null;
    const promise = Promise.resolve().then(() => execute(context, epoch, retrying)).catch(error => {
      if (live(context, epoch)) {
        context.state.status = "paused"; context.state.busy = false;
        context.state.error = context.state.hook_error?.message || reason(error); notify();
      }
      return result(context);
    }).finally(() => {
      if (context.promise === promise) context.promise = null;
    });
    context.promise = promise; notify(); return promise;
  }
  function start(request, settings = {}, hooks = {}) {
    if (disposed) fail("자동 촬영 연결이 종료되었습니다.");
    const fixed = fixedRequest(request);
    if (!object(settings)) fail("촬영 등록 조건을 확인해 주세요.");
    if (!object(hooks) || ["beforeStart", "beforeStep", "onProgress"].some(name => hooks[name] !== undefined && typeof hooks[name] !== "function")) {
      fail("자동 촬영 요청 연결 함수를 확인해 주세요.");
    }
    const { token: _token, ...publicSettings } = settings;
    const fingerprint = canonical({ request: fixed, settings: publicSettings });
    if (current?.request.capture_request_id === fixed.capture_request_id) {
      if (current.fingerprint !== fingerprint) fail("같은 촬영 요청 ID에 다른 조건을 사용할 수 없습니다.");
      return current.promise ?? Promise.resolve(snapshot());
    }
    const previous = history.get(fixed.capture_request_id);
    if (previous) {
      if (previous.fingerprint !== fingerprint) fail("같은 촬영 요청 ID에 다른 조건을 사용할 수 없습니다.");
      return Promise.resolve(clone(previous.result));
    }
    if (current && ["running", "paused"].includes(current.state.status)) fail("진행 중인 촬영을 완료하거나 중단한 뒤 새 요청을 시작하세요.");
    const analyze = settings.analyze === true;
    const planned = planTargets(fixed, cameraData, roadSites, site, analyze, uuid);
    const fixedSettings = freeze(clone(settings));
    if (typeof settings.token === "string") secrets.add(settings.token);
    current = { request: fixed, settings: fixedSettings, fingerprint, targets: planned.targets, index: 0,
      analyze, hooks:{...hooks}, begun:false, reportPending:false,
      frame: null, run: null, promise: null, state: { capture_request_id: fixed.capture_request_id,
        context_id: fixed.context_id, scenario_id: fixed.scenario_id, status: "running", busy: true, items: planned.items } };
    return launch(current);
  }
  function retry({ token } = {}) {
    if (disposed || !current || current.state.status !== "paused") return current?.promise ?? Promise.resolve(snapshot());
    if (token !== undefined) {
      if (typeof token !== "string" || !token || /\s/.test(token)) fail("재시도할 API 토큰을 확인해 주세요.");
      secrets.add(token); current.settings = freeze({ ...current.settings, token });
    }
    return launch(current, true);
  }
  function stop() {
    if (!current || !["running", "paused"].includes(current.state.status)) return snapshot();
    ++generation;
    try { current.run?.stop(); } catch { /* 서버 등록 취소로 표시하지 않는다. */ }
    for (const item of current.state.items) {
      if (current.analyze && item.analysis_status === "pending") {
        failAnalysis(item, item.reason_code || "capture_stopped",
          item.reason_message || "3D 실행이 중단됐습니다. 이미 등록한 사진·분석 작업은 취소되지 않습니다.");
        item.status = "cancelled"; continue;
      }
      if (["pending", "capturing", "registering", "registration_failed"].includes(item.status)) {
        item.status = item.photo_id ? "registered" : "cancelled";
        item.reason = item.photo_id ? null : "촬영 요청을 중단했습니다. 이미 보낸 사진의 서버 등록 취소를 뜻하지 않습니다.";
      }
    }
    current.state.status = "cancelled"; current.state.busy = false;
    clearRun(current); current.settings = null; current.targets = []; remember(current); notify();
    return snapshot();
  }
  return { start, retry, stop, snapshot,
    dispose() { if (disposed) return; stop(); disposed = true; ++generation; current = null; history.clear(); secrets.clear(); onChange = () => {}; },
  };
}
