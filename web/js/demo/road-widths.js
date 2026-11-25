/* 백엔드의 사진별 폭 결과만 읽는다. 모델·마스크와 경로 판정은 이 모듈에서 다루지 않는다. */
import {createSharedPhotoWidths} from "./shared-photo-widths.js";
import {cctvPhotoAccess} from "../ui/cctv-photo-access.js";
import {validDate} from "../ui/cctv-photo-editor.js";
const SCHEMA = "firelane.road-widths.v2";
const API = "/api/road-widths";
const escapeHTML = value => String(value ?? "").replace(/[&<>"']/g,
  character => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[character]));
const validWidth = value => typeof value === "number" && Number.isFinite(value) && value > 0;
const timed = (callback, delay) => {
  const timer = setTimeout(callback, delay);
  timer?.unref?.();
  return timer;
};

export function createRoadWidths({
  fetchImpl = (...args) => globalThis.fetch(...args),
  schedule = timed, cancel = clearTimeout, now = () => Date.now(),
  pollMs = 1000, maxPollMs = 600000, requestTimeoutMs = 15000, idlePollMs = 0, snapshotUrl = null,
} = {}){
  let roads = new Map(), connection = "idle", running = false, pollExpired = false;
  let started = false, stopped = false, paused = false, timer = null, timeoutTimer = null, controller = null, began = 0, generation = 0;
  let endpointMissing = false;
  let source = "live", snapshotCapturedAt = null;
  const listeners = new Set();
  const notify = () => listeners.forEach(listener => listener());
  const current = revision => !stopped && !paused && revision === generation;
  function accept(value, recorded = false){
    if(value?.schema !== SCHEMA || value.error || !Array.isArray(value.roads) || typeof value.running !== "boolean")
      throw new Error("Invalid road-width response");
    if(recorded){
      const meta = value.snapshot, ids = new Set(), photos = new Set();
      const captured = meta?.captured_at;
      if(meta?.kind !== "recorded_demo" || typeof captured !== "string"
        || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(captured)
        || !Number.isFinite(Date.parse(captured)) || value.running || !value.roads.length
        || value.roads.some(road => {
          if(!road || typeof road.road_id !== "string" || !road.road_id || ids.has(road.road_id)
            || !["ready","unavailable","failed"].includes(road.status)
            || !Array.isArray(road.observations) || !road.observations.length) return true;
          ids.add(road.road_id);
          return road.observations.some(observation => {
            if(!observation || observation.road_id !== road.road_id
              || typeof observation.photo_id !== "string" || !observation.photo_id || photos.has(observation.photo_id)
              || !["estimated","unavailable","failed"].includes(observation.status)
              || (observation.status === "estimated" ? !validWidth(observation.width_m) : observation.width_m !== null)) return true;
            photos.add(observation.photo_id);
            return false;
          });
        })) throw new Error("Invalid recorded road-width snapshot");
    }
    source = recorded ? "snapshot" : "live";
    snapshotCapturedAt = recorded ? value.snapshot.captured_at : null;
    roads = new Map(value.roads.filter(road => typeof road?.road_id === "string")
      .map(road => [road.road_id, road]));
    running = value.running;
    connection = "online";
    notify();
  }
  async function request(method = "GET", recorded = false, revision = generation){
    if(!current(revision)) return;
    const requestController = new AbortController();
    controller = requestController;
    const timeout = schedule(() => requestController.abort(), requestTimeoutMs);
    timeoutTimer = timeout;
    try {
      const response = await fetchImpl(recorded ? snapshotUrl : method === "POST" ? `${API}/analyze` : API, {
        method, credentials:"same-origin", mode:"same-origin", cache:"no-store",
        signal:requestController.signal,
        ...(method === "POST" ? {headers:{"Content-Type":"application/json"}, body:"{}"} : {}),
      });
      if(!current(revision)) return;
      if(!response.ok){
        // 조회 경로가 없는 배포에서는 자동 재시도를 멈춘다. 분석 POST·기록 파일 실패와 구분한다.
        if(!recorded && method === "GET" && response.status === 404) endpointMissing = true;
        throw Object.assign(new Error(`Road-width API HTTP ${response.status}`), {status:response.status});
      }
      const result = await response.json();
      if(!current(revision)) return;
      requestController.signal.throwIfAborted();
      accept(result,recorded);
    } finally {
      cancel(timeout);
      if(controller === requestController){controller = null;timeoutTimer = null;}
    }
  }
  function unavailable(revision = generation){
    if(!current(revision)) return;
    connection = "unavailable";
    running = false;
    notify();
  }
  function next(revision = generation){
    if(!current(revision) || endpointMissing || source === "snapshot") return;
    if(running && !pollExpired && now() - began >= maxPollMs){
      pollExpired = true;
      notify();
    }
    if(!current(revision))return;
    // 경로에 쓰는 store는 분석 완료 뒤에도 상태만 재조회한다. 재추론하지 않는다.
    const delay = running && !pollExpired
      ? Math.min(pollMs, maxPollMs - (now() - began)) : idlePollMs;
    if(!(delay > 0)) return;
    timer = schedule(async () => {
      if(!current(revision)) return;
      timer = null;
      try { await request("GET",false,revision); } catch { unavailable(revision); }
      next(revision);
    }, delay);
  }
  function pause(){
    if(stopped)return;
    paused = true;generation++;
    cancel(timer);timer = null;cancel(timeoutTimer);timeoutTimer = null;
    controller?.abort();controller = null;
  }
  async function start(){
    if(started || stopped || paused) return;
    started = true;
    const revision = ++generation;
    began = now();
    connection = "connecting";
    notify();
    try {
      try { await request("GET",false,revision); } catch(error) {
        // API가 없는 정적 배포에서만 명시된 저장 결과를 읽는다. 서버 장애는 숨기지 않는다.
        if(!current(revision) || error.status !== 404 || !snapshotUrl) throw error;
        await request("GET",true,revision);
      }
      if(!current(revision) || source === "snapshot") return;
      const needsAnalysis = [...roads.values()].some(road => ["pending", "failed"].includes(road.status)
        || road.observations?.some(observation => ["pending", "failed"].includes(observation.status)));
      if(!running && needsAnalysis) await request("POST",false,revision);
      next(revision);
    } catch { unavailable(revision); next(revision); }
  }
  return {
    /* apiAbsent: 조회 주소 자체가 없는 정적 서버(404)다. 서버 장애·시간 초과·잘못된 응답과 구분한다(DECISIONS §439). */
    get(roadId){ return {connection, running, pollExpired, source, snapshotCapturedAt, road:roads.get(roadId) ?? null,
      apiAbsent:endpointMissing && connection !== "online"}; },
    subscribe(listener){ listeners.add(listener); return () => listeners.delete(listener); },
    start,pause,
    async resume(){
      if(stopped || (!paused && started))return;
      paused = false;
      if(!started)return start();
      const revision = ++generation;
      if(source === "snapshot")return;
      endpointMissing = false;
      began = now();pollExpired = false;
      // 재개는 조회만 한다. 중단한 초기 분석 POST를 자동으로 다시 보내지 않는다.
      try {await request("GET",false,revision);} catch {unavailable(revision);}
      next(revision);
    },
    stop(){
      pause();
      stopped = true;
      listeners.clear();
    },
  };
}

export const roadWidths = createSharedPhotoWidths({
  base:createRoadWidths({idlePollMs:15000}),
  request:cctvPhotoAccess.readWidths,
});

export function stopRoadWidthsOnPageHide(event, store = roadWidths){
  // bfcache 복원에서는 같은 모듈·구독이 재사용된다.
  if(!event.persisted) store.stop();
}

// 대표선 v1을 최소값으로 바꿔 표시하지 않는다. 위치 근거까지 갖춘 새 결과만 쓴다.
export function minimumEvidence(observation){
  const {source, scan, bottleneck, diagnostics, reference_width_m:reference, width_m:width, ratio} = observation;
  if(observation.method !== "connected-road-minimum-v1"
    || observation.measurement_kind !== "image_roi_minimum"
    || observation.selection_policy !== "widest_complete_corridor"
    || !source || !Number.isSafeInteger(source.width) || !Number.isSafeInteger(source.height)
    || source.width <= 0 || source.height <= 0 || source.width > 100_000_000/source.height
    || !validWidth(reference) || !validWidth(width) || width > reference
    || !validWidth(ratio) || ratio > 1 || Math.abs(width/reference-ratio) > 1e-6
    || !scan || !bottleneck || typeof diagnostics?.multiple_complete_paths !== "boolean") return null;
  const point = value => value && Number.isFinite(value.x) && Number.isFinite(value.y)
    && value.x >= 0 && value.x <= source.width && value.y >= 0 && value.y <= source.height;
  const points = (value, count) => Array.isArray(value) && value.length === count && value.every(point);
  const maskRow = value => Number.isSafeInteger(value) && value >= 0 && value < 1024;
  if(!points(scan.roi_points,4) || !points(bottleneck.reference_line,2) || !points(bottleneck.free_line,2)
    || !maskRow(scan.mask_y_start) || !maskRow(scan.mask_y_end) || scan.mask_y_start >= scan.mask_y_end
    || !Number.isSafeInteger(scan.rows_checked)
    || scan.rows_checked !== scan.mask_y_end-scan.mask_y_start+1
    || !maskRow(bottleneck.mask_y) || bottleneck.mask_y < scan.mask_y_start || bottleneck.mask_y > scan.mask_y_end
    || !["row","row_overlap"].includes(bottleneck.kind)
    || (bottleneck.kind === "row" && bottleneck.mask_y_other !== null)
    || (bottleneck.kind === "row_overlap" && (!maskRow(bottleneck.mask_y_other)
      || bottleneck.mask_y_other < scan.mask_y_start || bottleneck.mask_y_other > scan.mask_y_end
      || Math.abs(bottleneck.mask_y_other-bottleneck.mask_y) !== 1))
    || !validWidth(bottleneck.total_px) || !validWidth(bottleneck.free_px)
    || bottleneck.free_px > bottleneck.total_px || !validWidth(bottleneck.ratio)
    || Math.abs(bottleneck.free_px/bottleneck.total_px-bottleneck.ratio) > 1e-6
    || Math.abs(bottleneck.ratio-ratio) > 1e-6) return null;
  const close = (a,b) => Math.abs(a-b) <= 1e-7+1e-9*Math.max(Math.abs(a),Math.abs(b));
  const [tl,tr,br,bl] = scan.roi_points;
  const [a,b] = bottleneck.reference_line, [c,d] = bottleneck.free_line;
  const yStart = tl.y, yEnd = bl.y, y = a.y;
  if(!close(tl.y,tr.y) || !close(bl.y,br.y) || yStart >= yEnd
    || tl.x >= tr.x || bl.x >= br.x || y < yStart || y > yEnd
    || ![b,c,d].every(p => close(p.y,y)) || !(a.x <= c.x && c.x < d.x && d.x <= b.x)
    || !close(b.x-a.x,bottleneck.total_px) || !close(d.x-c.x,bottleneck.free_px)) return null;
  const fraction = (y-yStart)/(yEnd-yStart);
  if(!close(a.x,tl.x+(bl.x-tl.x)*fraction) || !close(b.x,tr.x+(br.x-tr.x)*fraction)) return null;
  const percent = position => Math.round(position/source.height*100);
  return {position:percent(y),start:percent(yStart),end:percent(yEnd),
    alternative:diagnostics.multiple_complete_paths};
}

// 데모의 사진별 비교 입력. 전체 도로 폭·정식 passability는 생성하지 않는다.
export function photoWidthObservations(roadId, referenceWidth, store = roadWidths){
  const {connection, road, pollExpired, apiAbsent} = store.get(roadId);
  // 분석 API가 없거나(404) 토큰·로그인 없이 연결하지 않은 화면(5500 Live Server 등)에는 사진 근거가 없다.
  // AI를 끈 것과 같이 도면 폭으로 비교한다. 연결한 서버의 장애는 아래의 미확인으로 남긴다(DECISIONS §439).
  if(apiAbsent === true && connection === "unavailable")
    return {kind:"unregistered", observations:[], total:0, reason:"사진 AI 서버 연결 안 함 · 도면 폭 비교"};
  if(connection !== "online") return {kind:"unavailable", observations:[], total:0,
    reason:connection === "idle" || connection === "connecting" ? "AI 서버 확인 중" : "AI 서버 미연결"};
  if(!road) return {kind:"unregistered", observations:[], total:0, reason:"연결 사진 없음 · 도면 폭 비교"};
  const all = Array.isArray(road.observations) ? road.observations : [];
  const observations = all.filter(o => o && o.status === "estimated"
    && road.road_id === roadId && o.road_id === roadId
    && typeof o.photo_id === "string" && o.photo_id.length > 0
    && /^[a-f0-9]{64}$/.test(o.source?.sha256)
    && o.source_sha256 === o.source.sha256
    && validWidth(referenceWidth) && Math.abs(o.reference_width_m-referenceWidth) < 1e-6
    && minimumEvidence(o));
  const complete = all.length > 0 && observations.length === all.length;
  const labels = [
    ["analyzing", pollExpired ? "분석 지연" : "분석 중"],
    ["pending", "분석 대기 · 새로고침으로 시작"],
    ["failed", "분석 실패"],
    ["unavailable", "산출 불가"],
    ["invalid", "근거 불일치 · 재분석 필요"],
  ];
  const counts = new Map();
  for(const observation of all){
    if(observations.includes(observation)) continue;
    const state = labels.some(([key]) => key === observation?.status)
      ? observation.status : "invalid";
    counts.set(state,(counts.get(state) || 0)+1);
  }
  const details = labels.filter(([state]) => counts.has(state))
    .map(([state,label]) => `${counts.get(state)}장 ${label}`).join(" · ");
  const reason = complete ? "연결 사진별 AI 추정 폭 비교"
    : all.length ? `연결 사진 ${all.length}장 중 ${details}`
    : "연결 사진 없음 · 분석 근거 미확인";
  return {kind:complete ? "complete" : "incomplete", observations, total:all.length, reason};
}

function observationHTML(observation, pollExpired){
  const {status, width_m:width, captured_at:capturedAt} = observation;
  const label = escapeHTML(observation.label || observation.photo_id || "연결 사진");
  const evidence = status === "estimated" ? minimumEvidence(observation) : null;
  let value = "산출 불가";
  if(status === "estimated" && validWidth(width))
    value = evidence ? `${width.toFixed(2)} m` : "근거 불일치 · 재분석 필요";
  else if(status === "pending") value = pollExpired ? "분석 대기 · 새로고침 필요" : "분석 대기";
  else if(status === "analyzing") value = pollExpired ? "분석 지연 · 새로고침 필요" : "분석 중…";
  else if(status === "failed") value = "분석 실패";
  const date = typeof capturedAt === "string" ? capturedAt.match(/^\d{4}-\d{2}-\d{2}/)?.[0] : null;
  const recordedOn = observation.demo_recorded_on;
  let dates = date ? `${date} 촬영` : "촬영일 미확인";
  if(typeof recordedOn === "string" && validDate(recordedOn)){
    dates = `시연 영상 녹화일 ${recordedOn} · 원본 촬영일 ${date || "미확인"}`;
  }
  const pipeline = observation.analysis_pipeline === "segformer-dacup-image-minimum-v1" ? "SegFormer + DaCUP · " : "";
  const basis = `${pipeline}${dates} · 사진 분석 영역 안 · 미확인`;
  const mapping = observation.mapping_status === "candidate" ? " · 도로 연결 후보" : "";
  const reason = status !== "estimated" && observation.reason ? `<br>${escapeHTML(observation.reason)}` : "";
  const position = evidence ? `<br>최소 위치: 위에서 ${evidence.position}%<br>분석 범위: 사진 위 ${evidence.start}~${evidence.end}%` : "";
  const alternative = evidence?.alternative ? "<br>분기 우회 후보 · 차량 통행 미검증" : "";
  return `<dl><dt>${label}</dt><dd>${value}</dd></dl><small>${basis}${mapping}${position}${alternative}${reason}</small>`;
}

// 통행 폭 숫자가 없을 때 그 이유를 한마디로 알린다. 없는 값을 0이나 빈칸으로 보이지 않게 한다.
export function roadWidthStatusText(roadId, store = roadWidths){
  const {connection, road, source, captureReason} = store.get(roadId);
  if(connection === "idle" || connection === "connecting") return "확인 중";
  if(connection !== "online") return "서버 미연결";
  if(source === "shared") return captureReason || (road?.analysis_state ? "분석 중" : "사진 관측 없음");
  if(!road) return "연결 사진 없음";
  const states = (Array.isArray(road.observations) ? road.observations : []).map(value => value?.status);
  if([road.status, ...states].some(value => value === "pending" || value === "analyzing")) return "분석 중";
  return states.includes("failed") ? "분석 실패" : "산출 불가";
}

export function roadWidthTooltipHTML(roadId, store = roadWidths){
  const {connection, road, pollExpired,source,dataset,scenarioId,statusVehicle,captureReason} = store.get(roadId);
  let content;
  if(source==="shared" && connection==="online"){
    const status=road?.road_status;
    const basis=road?.capturePhotoTotal
      ? `${road.previousCapture ? "같은 신고의 앞 회차" : "이번 촬영 회차"} · ${road.capturePhotoTotal}방향의 촬영 근거`
      : scenarioId ? `가상 CCTV 연결 도로 · 시나리오 ${escapeHTML(scenarioId)} 게시 결과` : "공통 API 게시 결과";
    content=status?.observation_state==="current"
      ? `차감 전 ${status.raw_free_width_m.toFixed(2)} m · 차감 후 ${status.free_width_m.toFixed(2)} m<br>`
        + `${escapeHTML(statusVehicle?.name)} · ${dataset==="simulation" ? "가상 사진" : "현장 사진"} · ${basis}`
      : escapeHTML(captureReason || "서버의 현재 관측 없음 · 미확인");
  }
  else if(connection === "idle" || connection === "connecting") content = "분석 서버 확인 중…";
  else if(connection !== "online") content = "서버 미연결 · 통행 폭 미확인";
  else if(!road) content = "연결 사진 없음 · 미분석";
  else {
    const observations = Array.isArray(road.observations) ? road.observations.filter(value => value && typeof value === "object") : [];
    content = observations.length ? observations.map(value => observationHTML(value, pollExpired)).join("<br>")
      : road.status === "pending" || road.status === "analyzing" ? "분석 중…"
        : "연결 사진 없음 · 산출 불가";
  }
  return `<div class="basis-v road-width-result"><b>최소 통행 폭(추정)</b><br>${content}</div>`;
}
