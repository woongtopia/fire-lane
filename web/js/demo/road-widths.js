/* 백엔드의 사진별 폭 결과만 읽는다. 모델·마스크와 경로 판정은 이 모듈에서 다루지 않는다. */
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
  pollMs = 1000, maxPollMs = 600000, requestTimeoutMs = 15000,
} = {}){
  let roads = new Map(), connection = "idle", running = false, pollExpired = false;
  let started = false, stopped = false, timer = null, controller = null, began = 0;
  const listeners = new Set();
  const notify = () => listeners.forEach(listener => listener());
  function accept(value){
    if(value?.schema !== SCHEMA || value.error || !Array.isArray(value.roads) || typeof value.running !== "boolean")
      throw new Error("Invalid road-width response");
    roads = new Map(value.roads.filter(road => typeof road?.road_id === "string")
      .map(road => [road.road_id, road]));
    running = value.running;
    connection = "online";
    notify();
  }
  async function request(method = "GET"){
    controller = new AbortController();
    const timeout = schedule(() => controller?.abort(), requestTimeoutMs);
    try {
      const response = await fetchImpl(method === "POST" ? `${API}/analyze` : API, {
        method, credentials:"same-origin", mode:"same-origin", cache:"no-store",
        signal:controller.signal,
        ...(method === "POST" ? {headers:{"Content-Type":"application/json"}, body:"{}"} : {}),
      });
      if(!response.ok) throw new Error(`Road-width API HTTP ${response.status}`);
      const result = await response.json();
      if(!stopped) accept(result);
    } finally {
      cancel(timeout);
      controller = null;
    }
  }
  function unavailable(){
    if(stopped) return;
    connection = "unavailable";
    running = false;
    notify();
  }
  function next(){
    if(stopped || !running) return;
    if(now() - began >= maxPollMs){
      pollExpired = true;
      notify();
      return;
    }
    timer = schedule(async () => {
      timer = null;
      try { await request(); next(); } catch { unavailable(); }
    }, Math.min(pollMs, maxPollMs - (now() - began)));
  }
  return {
    get(roadId){ return {connection, running, pollExpired, road:roads.get(roadId) ?? null}; },
    subscribe(listener){ listeners.add(listener); return () => listeners.delete(listener); },
    async start(){
      if(started || stopped) return;
      started = true;
      began = now();
      connection = "connecting";
      notify();
      try {
        await request();
        if(stopped) return;
        const needsAnalysis = [...roads.values()].some(road => ["pending", "failed"].includes(road.status)
          || road.observations?.some(observation => ["pending", "failed"].includes(observation.status)));
        if(!running && needsAnalysis) await request("POST");
        next();
      } catch { unavailable(); }
    },
    stop(){
      stopped = true;
      cancel(timer);
      controller?.abort();
      listeners.clear();
    },
  };
}

export const roadWidths = createRoadWidths();

export function stopRoadWidthsOnPageHide(event, store = roadWidths){
  // bfcache 복원에서는 같은 모듈·구독이 재사용된다.
  if(!event.persisted) store.stop();
}

// 대표선 v1을 최소값으로 바꿔 표시하지 않는다. 위치 근거까지 갖춘 새 결과만 쓴다.
function minimumEvidence(observation){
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
  const basis = `${date ? `${date} 촬영` : "촬영일 미확인"} · 사진 분석 영역 안 · 미확인`;
  const mapping = observation.mapping_status === "candidate" ? " · 도로 연결 후보" : "";
  const reason = status !== "estimated" && observation.reason ? `<br>${escapeHTML(observation.reason)}` : "";
  const position = evidence ? `<br>최소 위치: 위에서 ${evidence.position}%<br>분석 범위: 사진 위 ${evidence.start}~${evidence.end}%` : "";
  const alternative = evidence?.alternative ? "<br>분기 우회 후보 · 차량 통행 미검증" : "";
  return `<dl><dt>${label}</dt><dd>${value}</dd></dl><small>${basis}${mapping}${position}${alternative}${reason}</small>`;
}

export function roadWidthTooltipHTML(roadId, store = roadWidths){
  const {connection, road, pollExpired} = store.get(roadId);
  let content;
  if(connection === "idle" || connection === "connecting") content = "분석 서버 확인 중…";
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
