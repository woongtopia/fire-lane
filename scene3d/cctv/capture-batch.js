/* GIS의 CCTV 목록을 고정해 순차 촬영한다. analyze 모드는 제한된 슬롯에서 등록·분석·보고를 겹쳐 진행한다. */
import { captureCameraRegistration, isGisCctvId } from "./camera-registration.js";
import { listAnalysisRoads } from "./analysis-input.js";
import { readRequestedRoadIds } from "./capture-road-filter.js";
import { captureAnalysisOutcome } from "./capture-outcome.js";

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
  const requestedRoads = readRequestedRoadIds(request);
  canonical(request);
  return freeze(clone({ ...request, camera_ids: [...new Set(request.camera_ids)],
    road_segment_ids: requestedRoads }));
}

function planTargets(request, cameraData, roadSites, site, analyze, uuid) {
  const roads = new Map(listAnalysisRoads(site).map(road => [road.analysis_id, road]));
  const cameras = cameraData?.cameras ?? [];
  const requestedRoadIds = readRequestedRoadIds(request);
  const requestedRoads = requestedRoadIds === null ? null : new Set(requestedRoadIds);
  const items = [], targets = [];
  const add = (cameraId, target, reason = null, reasonCode = "capture_mapping_unavailable") => {
    const item = { camera_id: cameraId, site_id: target?.siteId ?? null,
      direction_id: target?.direction?.id ?? null, direction_number: target?.directionNumber ?? null,
      road_segment_id: target?.road?.analysis_id ?? null, status: reason ? "unavailable" : "pending",
      photo_id: null, reason, capture_ms: null, registration_ms: null, analysis_ms: null };
    if (analyze) {
      const clientRunId = uuid();
      if (!uuidId(clientRunId) || items.some(existing => existing.client_run_id === clientRunId)) fail("방향별 실행 UUID를 만들지 못했습니다.");
      Object.assign(item, {client_run_id:clientRunId, analysis_status:reason ? "failed" : "pending",
        captured_at:null, scene_version:null, analysis_photo_id:null, job_id:null, analysis_result_id:null,
        publication_reason_code:null,
        reason_code:reason ? reasonCode : null, reason_message:reason});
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
    // 방향의 대표 도로 ID로만 거른다. 연속 도로 근거(source_road_ids)나
    // 걸러진 뒤의 배열 순번으로 다른 방향을 대신 촬영하지 않는다.
    const selected = directions.map((direction, index) => ({ direction, index }))
      .filter(({ direction }) => requestedRoads === null
        || requestedRoads.has(typeof direction?.id === "string" ? direction.id.split(":")[1] : ""));
    if (!selected.length) {
      add(cameraId, null, "요청한 경로 도로를 촬영하는 방향이 이 CCTV에 없습니다.", "no_requested_road");
      continue;
    }
    selected.forEach(({ direction, index }) => {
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
  uuid = () => crypto.randomUUID(), monotonicNow = () => performance.now() } = {}) {
  if (!Array.isArray(cameraData?.cameras) || !(roadSites instanceof Map) || typeof capture !== "function"
      || typeof createRegistration !== "function" || typeof onChange !== "function" || typeof uuid !== "function"
      || typeof monotonicNow !== "function") fail("자동 촬영 연결 설정을 확인해 주세요.");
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
  const elapsed = (start, end = monotonicNow()) => Math.max(0, end - start);
  const result = context => {
    const now = context.endedAt ?? monotonicNow();
    return clone(clean({ ...context.state, elapsed_ms: elapsed(context.startedAt, now),
      items: context.slots.map(slot => ({ ...slot.item,
        capture_ms: slot.item.capture_ms ?? (slot.captureStartedAt === undefined ? null : elapsed(slot.captureStartedAt, now)),
        registration_ms: slot.item.registration_ms ?? (slot.registrationStartedAt === undefined ? null : elapsed(slot.registrationStartedAt, now)),
        analysis_ms: slot.item.analysis_ms ?? (slot.analysisStartedAt === undefined ? null : elapsed(slot.analysisStartedAt, now)),
      })) }));
  };
  const snapshot = () => current ? result(current) : { status: "idle", busy: false, items: [] };
  const live = (context, epoch) => !disposed && current === context && epoch === generation;
  const notify = () => { try { onChange(snapshot()); } catch { /* UI 오류로 촬영을 중복 실행하지 않는다. */ } };
  const reason = error => clean(typeof error?.message === "string" ? error.message.slice(0, 1000) : "촬영·등록 처리를 완료하지 못했습니다.");
  const remember = context => {
    history.set(context.request.capture_request_id, { fingerprint: context.fingerprint, result: result(context) });
    while (history.size > 20) history.delete(history.keys().next().value);
  };
  const clearRun = slot => {
    slot.closed = true;
    try { slot.run?.dispose(); } catch { /* 다른 방향의 실행과 완료 기록은 보존한다. */ }
    slot.run = null; slot.frame = null; slot.captureTask = null; slot.creationTask = null;
  };
  const complete = (context, item) => context.analyze
    ? ["succeeded", "reused", "failed"].includes(item.analysis_status)
    : ["registered", "unavailable", "capture_failed"].includes(item.status);
  const finish = context => {
    if (context.analyze) {
      const status = captureAnalysisOutcome(context.state.items);
      context.state.status = status === "partial" ? "partial_failed" : status;
    } else {
      const successes = context.state.items.filter(item => item.status === "registered").length;
      context.state.status = successes === context.state.items.length ? "completed" : successes ? "partial_failed" : "failed";
    }
    context.state.busy = false; context.endedAt = monotonicNow();
    context.slots.forEach(clearRun); context.settings = null; context.targets = []; remember(context); notify();
  };
  const assertLive = (context, epoch) => { if (!live(context, epoch)) throw new Error("촬영 실행이 중지되었습니다."); };
  const assertSlotLive = (context, slot, epoch) => {
    assertLive(context, epoch);
    if (!slot.active || slot.closed || slot.epoch !== epoch) throw new Error("방향별 촬영 실행이 중지되었습니다.");
  };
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
    try { await hook(context, epoch, "onProgress"); }
    catch (error) { if (live(context, epoch)) context.reportPending = true; throw error; }
  }
  function updateAnalysisItem(context, item, value) {
    if (id(value?.photo_id)) item.photo_id = value.photo_id;
    if (!context.analyze) return;
    if (id(value?.job_id)) item.job_id = value.job_id;
    if (value?.publication_state) item.publication_state = value.publication_state;
    // 서버 재사용도 이번 사진의 succeeded다. 출처 ID·보고 상태 대신 진단 사유만 보존한다.
    const publicationReason = value?.result?.publication_reason_code;
    if (publicationReason === null || typeof publicationReason === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(publicationReason)) {
      item.publication_reason_code = publicationReason;
    }
  }
  function failAnalysis(item, code, message) {
    item.analysis_status = "failed";
    item.reason_code = code; item.reason_message = message; item.reason = message;
  }
  function pause(context, epoch, error, item) {
    if (!live(context, epoch)) return;
    if (item && !complete(context, item)) {
      item.status = context.analyze && item.photo_id ? "analysis_failed" : "registration_failed";
      item.reason = context.state.hook_error?.message || reason(error);
      if (context.analyze) {
        item.reason_code = context.state.hook_error ? "request_report_failed"
          : typeof error?.code === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(error.code) ? error.code
            : item.photo_id ? "analysis_request_failed" : "photo_registration_failed";
        item.reason_message = context.state.hook_error ? "촬영 회차의 상태 확인·진행 보고에 실패했습니다."
          : item.photo_id ? "등록한 사진의 분석 접수·결과 조회를 마치지 못했습니다." : "촬영 사진의 서버 등록을 마치지 못했습니다.";
      }
    }
    ++generation;
    context.state.status = "paused"; context.state.busy = false;
    context.state.error = context.state.hook_error?.message || reason(error);
    // 서버 작업은 취소하지 않는다. 실행기·PNG·사진/작업 ID는 같은 요청의 재시도에 쓴다.
    for (const slot of context.slots) {
      if (slot.active) { try { slot.run?.stop(); } catch { /* 다른 방향도 중지한다. */ } }
      slot.active = false;
    }
    context.interrupt(); notify();
  }

  async function executeSlot(context, slot, epoch, capturedBarrier) {
    const { item, target } = slot;
    try {
      if (!slot.frame) {
        await hook(context, epoch, "beforeStep", "capture");
        item.status = "capturing"; item.reason = null; notify();
        assertLive(context, epoch);
        slot.captureStartedAt ??= monotonicNow();
        let frame;
        try {
          // 일시 중지 중 끝나는 렌더도 같은 슬롯에서 받는다. 재시도로 렌더를 겹치지 않는다.
          slot.captureTask ??= Promise.resolve(capture(target, context.settings));
          frame = await slot.captureTask;
        }
        catch (error) {
          if (!live(context, epoch)) return;
          item.capture_ms = elapsed(slot.captureStartedAt);
          item.status = "capture_failed"; item.reason = reason(error);
          if (context.analyze) failAnalysis(item, error?.captureCode === "camera_unavailable" ? "camera_unavailable" : "capture_failed",
            error?.captureCode === "camera_unavailable" ? "CCTV 고장 또는 영상 입력 상태 때문에 해당 방향을 촬영할 수 없습니다."
              : "해당 방향의 이미지를 촬영하지 못했습니다.");
          notify(); await report(context, epoch); return;
        }
        assertLive(context, epoch);
        slot.frame = frame; item.capture_ms = elapsed(slot.captureStartedAt);
        if (context.analyze) {
          const capturedAt = frame.metadata?.captured_at;
          if (typeof capturedAt !== "string" || !Number.isFinite(Date.parse(capturedAt))) fail("실제 촬영 시각을 확인할 수 없습니다.");
          const sceneVersion = frame.sceneVersion ?? context.settings.sceneVersion;
          if (!id(sceneVersion)) fail("촬영 당시 장면 버전을 확인할 수 없습니다.");
          item.captured_at = capturedAt; item.scene_version = sceneVersion;
        }
      }
      // 렌더가 끝났으므로 다음 방향은 촬영할 수 있다. 사진 등록·선보고·분석은
      // 현재 슬롯에 남겨 최대 동시 수를 지키며, 같은 사진의 선보고 순서도 유지한다.
      capturedBarrier();
      item.status = "registering"; item.reason = null; notify();
      assertLive(context, epoch);
      slot.registrationStartedAt ??= monotonicNow();
      if (!slot.run) {
        if (!slot.creationTask) slot.creationEpoch = epoch;
        slot.creationTask ??= Promise.resolve(createRegistration({ capture: slot.frame, target, settings: context.settings, item:clone(item),
          request: context.request, onChange: state => {
            if (live(context, slot.epoch) && slot.active) {
              updateAnalysisItem(context, item, state); notify();
            }
          }, beforeStep:stage => {
            assertSlotLive(context, slot, slot.epoch); return hook(context, slot.epoch, "beforeStep", stage);
          },
          onRegistered:async state => {
            const activeEpoch = slot.epoch;
            assertSlotLive(context, slot, activeEpoch); updateAnalysisItem(context, item, state);
            item.status = "registered"; notify();
            await report(context, activeEpoch);
            assertSlotLive(context, slot, activeEpoch);
            item.registration_ms ??= elapsed(slot.registrationStartedAt);
            slot.analysisStartedAt ??= monotonicNow();
            item.status = "analyzing"; notify();
          } })).then(run => {
            if (slot.closed) { try { run?.dispose(); } catch { /* 중지 후 생성된 실행기만 정리한다. */ } return null; }
            slot.run = run; return run;
          }).catch(error => { slot.creationTask = null; throw error; });
        await slot.creationTask;
        if (!live(context, epoch)) return;
      }
      if (!slot.run || typeof slot.run.start !== "function" || typeof slot.run.retry !== "function") {
        fail("사진 등록 실행기를 준비하지 못했습니다.");
      }
      // 이전 시도에서 준비 중이던 실행기도 새 토큰을 적용한 뒤 최초 전송한다.
      const retrying = slot.started || slot.creationEpoch !== epoch;
      slot.started = true;
      const registered = await (retrying ? slot.run.retry({ token: context.settings.token }) : slot.run.start());
      assertLive(context, epoch);
      updateAnalysisItem(context, item, registered);
      if (context.analyze) {
        if (registered?.error?.code === "request_hook_failed") fail("촬영 요청 상태를 확인하지 못해 실행을 멈췄습니다.");
        // 도로 상태 후속 조회가 실패해도 검증된 분석 결과 자체는 회차에 보고한다.
        if (registered?.result?.status === "succeeded" && id(registered.result.analysis_result_id)
            && id(item.photo_id) && id(item.job_id)) {
          const reused = registered.analysis_status === "reused";
          if (reused && !id(registered.analysis_photo_id)) fail("재사용한 분석의 원본 사진을 확인할 수 없습니다.");
          Object.assign(item, {status:"analyzed", analysis_status:reused ? "reused" : "succeeded",
            analysis_photo_id:reused ? registered.analysis_photo_id : item.photo_id,
            analysis_result_id:registered.result.analysis_result_id, reason_code:null, reason_message:null, reason:null});
        } else if (["failed", "cancelled"].includes(registered?.status)) {
          item.status = "analysis_failed";
          const code = typeof registered.reason_code === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(registered.reason_code)
            ? registered.reason_code : "analysis_failed";
          const serverReason = registered.reason_message ?? registered.result?.reason_message;
          const message = typeof serverReason === "string" && serverReason.trim() && serverReason.length <= 500
            && !serverReason.includes("\0") ? reason({message:serverReason})
            : registered.outcome === "analysis_unavailable" ? "해당 사진에서 통행 폭을 산출하지 못했습니다."
              : registered.outcome === "execution_error" ? "분석 실행 환경에서 오류가 발생했습니다." : "사진 분석이 완료되지 않았습니다.";
          failAnalysis(item, code, message);
        } else {
          const error = new Error(registered?.error?.message || "사진 등록·분석을 마치지 못했습니다. 같은 실행으로 재시도하세요.");
          error.code = registered?.error?.code; throw error;
        }
        if (slot.analysisStartedAt !== undefined) item.analysis_ms = elapsed(slot.analysisStartedAt);
        await report(context, epoch);
      } else {
        if (registered?.status !== "registered" || !id(registered?.photo_id)) {
          fail(registered?.error?.message || "사진 등록이 완료되지 않았습니다. 같은 촬영본으로 재시도하세요.");
        }
        item.registration_ms = elapsed(slot.registrationStartedAt);
        item.status = "registered"; item.photo_id = registered.photo_id; item.reason = null;
      }
      clearRun(slot); notify();
    } catch (error) { pause(context, epoch, error, slot.captureStartedAt === undefined ? undefined : item); }
    finally {
      capturedBarrier();
      if (slot.epoch === epoch) slot.active = false;
    }
  }

  async function execute(context, epoch) {
    if (!context.begun) {
      await hook(context, epoch, "beforeStart"); context.begun = true;
    }
    if (context.reportPending) {
      await report(context, epoch); context.reportPending = false;
    }
    for (const slot of context.slots) {
      assertLive(context, epoch);
      if (complete(context, slot.item)) { clearRun(slot); continue; }
      const active = () => context.slots.filter(entry => entry.active).map(entry => entry.task);
      while (active().length >= context.concurrency) {
        await Promise.race([...active(), context.interrupted]); assertLive(context, epoch);
      }
      slot.epoch = epoch; slot.active = true;
      let capturedBarrier;
      const captured = new Promise(resolve => { capturedBarrier = resolve; });
      slot.task = executeSlot(context, slot, epoch, capturedBarrier);
      await Promise.race([captured, context.interrupted]); assertLive(context, epoch);
    }
    await Promise.race([Promise.all(context.slots.filter(slot => slot.active).map(slot => slot.task)), context.interrupted]);
    if (live(context, epoch)) finish(context);
    return result(context);
  }
  function launch(context) {
    const epoch = ++generation;
    context.interrupted = new Promise(resolve => { context.interrupt = resolve; });
    context.state.status = "running"; context.state.busy = true;
    context.state.hook_error = null; context.state.error = null;
    const promise = Promise.resolve().then(() => execute(context, epoch)).catch(error => {
      pause(context, epoch, error); return result(context);
    }).finally(() => {
      if (context.promise === promise) context.promise = null;
    });
    context.promise = promise; notify(); return promise;
  }
  function start(request, settings = {}, hooks = {}) {
    if (disposed) fail("자동 촬영 연결이 종료되었습니다.");
    const fixed = fixedRequest(request);
    if (!object(settings)) fail("촬영 등록 조건을 확인해 주세요.");
    const concurrency = settings.analysisConcurrency ?? 1;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4) fail("동시 분석 수는 1~4 사이의 정수여야 합니다.");
    if (!object(hooks) || ["beforeStart", "beforeStep", "onProgress"].some(name => hooks[name] !== undefined && typeof hooks[name] !== "function")) {
      fail("자동 촬영 요청 연결 함수를 확인해 주세요.");
    }
    const { token: _token, ...publicSettings } = settings;
    // 재시도는 이미 수령한 촬영 순서를 유지한다. 같은 도로 집합이면 종전처럼 실행을 재사용한다.
    const fingerprint = canonical({ request: { ...fixed, road_segment_ids: fixed.road_segment_ids?.slice().sort() ?? null },
      settings: publicSettings });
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
    const slots = planned.items.map((item, index) => ({item, target:planned.targets[index], run:null, frame:null, active:false, started:false}));
    if (fixed.road_segment_ids) {
      // GIS는 현재 경로를 먼저, 이번 출동의 차단 도로를 뒤에 보낸다. 여러 CCTV의 방향을 합친 뒤
      // 사진별로 정렬해야 동시 분석 묶음의 앞 자리가 실제로 현재 경로에 돌아간다.
      const priority = new Map(fixed.road_segment_ids.map((id, index) => [id, index]));
      const rank = slot => priority.get(slot.item.road_segment_id) ?? priority.size;
      slots.sort((left, right) => rank(left) - rank(right));
    }
    current = { request: fixed, settings: fixedSettings, fingerprint, targets: planned.targets,
      analyze, concurrency:analyze ? concurrency : 1, hooks:{...hooks}, begun:false, reportPending:false,
      slots,
      startedAt:monotonicNow(), endedAt:null, promise:null, state: { capture_request_id: fixed.capture_request_id,
        context_id: fixed.context_id, scenario_id: fixed.scenario_id, status: "running", busy: true, items: planned.items } };
    return launch(current);
  }
  function retry({ token } = {}) {
    if (disposed || !current || current.state.status !== "paused") return current?.promise ?? Promise.resolve(snapshot());
    if (token !== undefined) {
      if (typeof token !== "string" || !token || /\s/.test(token)) fail("재시도할 API 토큰을 확인해 주세요.");
      secrets.add(token); current.settings = freeze({ ...current.settings, token });
    }
    return launch(current);
  }
  function stop() {
    if (!current || !["running", "paused"].includes(current.state.status)) return snapshot();
    ++generation; current.interrupt();
    for (const slot of current.slots) {
      try { slot.run?.stop(); } catch { /* 서버 등록 취소로 표시하지 않는다. */ }
      slot.active = false;
    }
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
    current.state.status = "cancelled"; current.state.busy = false; current.endedAt = monotonicNow();
    current.slots.forEach(clearRun); current.settings = null; current.targets = []; remember(current); notify();
    return snapshot();
  }
  return { start, retry, stop, snapshot,
    dispose() { if (disposed) return; stop(); disposed = true; ++generation; current = null; history.clear(); secrets.clear(); onChange = () => {}; },
  };
}
