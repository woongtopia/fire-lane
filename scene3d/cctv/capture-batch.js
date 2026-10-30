/* GIS의 CCTV 목록 한 회차를 촬영·등록한다. 요청 조회 API와 분석 실행은 이 모듈의 책임이 아니다. */
import { captureCameraRegistration, isGisCctvId } from "./camera-registration.js";
import { listAnalysisRoads } from "./analysis-input.js";

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const id = value => typeof value === "string" && value.length > 0 && value.length <= 256
  && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
const fail = message => { throw new Error(message); };
const clone = value => structuredClone(value);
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

function planTargets(request, cameraData, roadSites, site) {
  const roads = new Map(listAnalysisRoads(site).map(road => [road.analysis_id, road]));
  const cameras = cameraData?.cameras ?? [];
  const items = [], targets = [];
  const add = (cameraId, target, reason = null) => {
    items.push({ camera_id: cameraId, site_id: target?.siteId ?? null,
      direction_id: target?.direction?.id ?? null, direction_number: target?.directionNumber ?? null,
      road_segment_id: target?.road?.analysis_id ?? null, status: reason ? "unavailable" : "pending",
      photo_id: null, reason });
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
export function createCaptureBatch({ cameraData, roadSites, site, capture, createRegistration, onChange = () => {} } = {}) {
  if (!Array.isArray(cameraData?.cameras) || !(roadSites instanceof Map) || typeof capture !== "function"
      || typeof createRegistration !== "function" || typeof onChange !== "function") fail("자동 촬영 연결 설정을 확인해 주세요.");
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
    const successes = context.state.items.filter(item => item.status === "registered").length;
    context.state.status = successes === context.state.items.length ? "completed" : successes ? "partial_failed" : "failed";
    context.state.busy = false;
    remember(context); context.settings = null; context.targets = []; clearRun(context); notify();
  };

  async function execute(context, epoch, retrying) {
    for (; context.index < context.targets.length; context.index++) {
      if (!live(context, epoch)) return result(context);
      const item = context.state.items[context.index], target = context.targets[context.index];
      if (item.status === "unavailable" || item.status === "capture_failed") continue;
      if (!context.frame) {
        item.status = "capturing"; item.reason = null; notify();
        if (!live(context, epoch)) return result(context);
        try { context.frame = await capture(target, context.settings); }
        catch (error) {
          if (!live(context, epoch)) return result(context);
          item.status = "capture_failed"; item.reason = reason(error); notify(); continue;
        }
        if (!live(context, epoch)) { context.frame = null; return result(context); }
      }
      item.status = "registering"; item.reason = null; notify();
      if (!live(context, epoch)) return result(context);
      try {
        if (!context.run) {
          const index = context.index;
          context.run = createRegistration({ capture: context.frame, target, settings: context.settings,
            request: context.request, onChange: state => {
              if (!disposed && current === context && context.state.status === "running" && context.index === index
                  && id(state?.photo_id)) { item.photo_id = state.photo_id; notify(); }
            } });
        }
        if (!context.run || typeof context.run.start !== "function" || typeof context.run.retry !== "function") {
          fail("사진 등록 실행기를 준비하지 못했습니다.");
        }
        const registered = await (retrying ? context.run.retry({ token: context.settings.token }) : context.run.start());
        if (!live(context, epoch)) return result(context);
        if (registered?.status !== "registered" || !id(registered?.photo_id)) {
          fail(registered?.error?.message || "사진 등록이 완료되지 않았습니다. 같은 촬영본으로 재시도하세요.");
        }
        item.status = "registered"; item.photo_id = registered.photo_id; item.reason = null;
        clearRun(context); retrying = false; notify();
      } catch (error) {
        if (!live(context, epoch)) return result(context);
        item.status = "registration_failed"; item.reason = reason(error);
        context.state.status = "paused"; context.state.busy = false; notify();
        return result(context);
      }
    }
    if (live(context, epoch)) finish(context);
    return result(context);
  }
  function launch(context, retrying = false) {
    const epoch = ++generation;
    context.state.status = "running"; context.state.busy = true;
    const promise = Promise.resolve().then(() => execute(context, epoch, retrying)).finally(() => {
      if (context.promise === promise) context.promise = null;
    });
    context.promise = promise; notify(); return promise;
  }
  function start(request, settings = {}) {
    if (disposed) fail("자동 촬영 연결이 종료되었습니다.");
    const fixed = fixedRequest(request);
    if (!object(settings)) fail("촬영 등록 조건을 확인해 주세요.");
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
    const planned = planTargets(fixed, cameraData, roadSites, site);
    const fixedSettings = freeze(clone(settings));
    if (typeof settings.token === "string") secrets.add(settings.token);
    current = { request: fixed, settings: fixedSettings, fingerprint, targets: planned.targets, index: 0,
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
