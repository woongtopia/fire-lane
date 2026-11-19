/* GIS 촬영 연결 설정과 현재 요청의 근거 목록. 서버가 없는 동안 예시 JSON을 명시적으로 선택한다. */
import {apiFetch,readSession,ANALYSIS_DEFAULTS,newBrowserId} from "../api-client.js";
import {createDestinationCapture,DEFAULT_EXECUTOR_TAB_ID,validateObservedRound} from "./destination-capture.js";
import {createCaptureResults} from "./capture-results.js";
import {createCaptureExample} from "./capture-example.js";
import {createCaptureRoundTiming,createDisplayReporter} from "./capture-round-timing.js";
import {createCaptureExecutor} from "./capture-executor.js";
import {readSceneVersion} from "./scene-version.js";
import {validIncidentId} from "../shared-incident.js";

const EXECUTOR_KEY="firelane.capture.executor";
const executorIdentifier=value=>typeof value==="string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
function rememberExecutor(win,id){
  if(!executorIdentifier(id))return;
  try {win.sessionStorage.setItem(EXECUTOR_KEY,id);}catch { /* 저장 불가 시 현재 문서의 ID만 유지한다. */ }
}
function initialExecutorId(win){
  let previous=null;
  try {
    const incident=new URL(win.location.href).searchParams.get("incident");
    const navigation=win.performance?.getEntriesByType?.("navigation")?.[0]?.type;
    // 공유 신고의 담당 탭 복원과 같은 조건이다. 새 탭은 복사된 sessionStorage를 사용하지 않는다.
    if(validIncidentId(incident) && win.sessionStorage.getItem("firelane.capture-owner.v1")===incident
      && ["reload","back_forward"].includes(navigation))previous=win.sessionStorage.getItem(EXECUTOR_KEY);
  }catch { /* 저장소나 탐색 정보가 없으면 새 문서로 시작한다. */ }
  const id=executorIdentifier(previous) ? previous : `tab-${newBrowserId(win.crypto)}`;
  rememberExecutor(win,id);
  return id;
}

const REAL_IDLE_STATUS="real 모드는 등록 사진을 사용합니다. 출동하면 도착지 150m 안 CCTV의 등록 사진을 자동으로 분석 요청합니다.";

export function createCapturePanel({host,photos,roadWidths,access,getCctvs,getCaptureRoads,distance,getVehicleProfileId,onJudgmentRound,onJudgmentContext,
  setDestination,onConnection,onScenarioChange,onScenarioRefresh,isRoutePending,refreshRoundRoute,
  getIncidentId,isIncidentObserver=()=>false,hasPendingIncidentLink=()=>false,
  fetchImpl=(...args)=>fetch(...args),request=apiFetch,session=readSession,createExecutor=createCaptureExecutor,
  loadExample=async()=>{const response=await fetchImpl("./data/capture-request-example.json");
    if(!response.ok)throw new Error("촬영 예시 JSON을 불러오지 못했습니다.");return response.json();}}){
  if(!host)return null;
  const win=host.ownerDocument.defaultView;
  const automaticExecutorId=initialExecutorId(win);
  const section=host.ownerDocument.createElement("section");section.className="capture-panel";
  section.setAttribute("aria-label","도착지 촬영");
  section.innerHTML=`<details class="panel-fold"><summary>도착지 촬영 · 연결 설정</summary>
    <p>도착지 150m 안의 CCTV를 15초마다 촬영합니다. 진행 중인 회차가 끝나면 다음 회차를 시작합니다.</p>
    <label>연결<select data-capture="mode"><option value="server">공통 서버</option><option value="example">예시 JSON</option></select></label>
    <label>시나리오<input data-capture="scenario" list="capture-saved-scenarios" placeholder="저장된 시나리오 선택 또는 ID 입력" autocomplete="off"></label>
    <datalist id="capture-saved-scenarios"></datalist>
    <button type="button" data-capture="scenario-reload" hidden>시나리오·카메라 새로고침</button>
    <p data-capture="scenario-notice" role="status"></p>
    <label>촬영 탭<input data-capture="executor" value="${automaticExecutorId}" autocomplete="off"></label>
    <label>분석 설정<select data-capture="config" aria-label="촬영 분석 설정"></select></label>
    <div class="capture-actions"><button type="button" class="capture-icon" data-capture="start" aria-label="연결·시작" title="연결·시작"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg></button><button type="button" class="capture-icon" data-capture="stop" aria-label="끝내기" title="끝내기"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M7 5.5h3.5v13H7zM13.5 5.5H17v13h-3.5z" fill="currentColor"/></svg></button></div>
    <div class="capture-actions" data-capture="example-actions" hidden><button type="button" data-capture="location">예시 도착지 선택</button><button type="button" data-capture="obstacle">예시 장애물 추가</button></div>
    </details><p data-capture="virtual-status" role="status" hidden></p><p data-capture="notice"></p><p data-capture="status" role="status" aria-live="polite"></p>
    <p data-capture="executor-status" role="status" hidden></p>
    <button type="button" data-capture="executor-open" hidden>3D 촬영 탭 열기</button>
    <button type="button" data-capture="retry" hidden>같은 요청 다시 확인</button>
    <ul data-capture="items" aria-label="이번 촬영의 방향별 사진"></ul>`;
  /* 시험용 연결 설정과 촬영 근거 목록은 패널 맨 아래에 둔다(2026-11-16, DECISIONS §438).
     출발·도착 바로 아래는 경로·판단이 먼저 읽혀야 하는 자리다. 패널 밖에서 쓰면 종전처럼 host 바로 뒤다. */
  const panel=host.closest?.("#panel");
  // 「레이어」 접는 구역이 패널 맨 아래에 오도록 그 앞에 둔다(2026-11-17 사용자 요청).
  const layerFold=panel?.querySelector("#layer-fold");
  if(layerFold)layerFold.before(section);else if(panel)panel.append(section);else host.after(section);
  const find=name=>section.querySelector(`[data-capture="${name}"]`),mode=find("mode"),scenario=find("scenario"),executor=find("executor"),config=find("config");
  let controller=null,results=null,example=null,catalog=null,connection=null,destination=null,enabled=true,suspended=false,destroyed=false,epoch=0;
  let roundTiming=null;
  let situationKey=null;
  let ended=false; // 관제팀이 상황을 종료한 상태. 반복 요청은 멈추고 사진·도로 근거는 남긴다.
  let entries=[],obstacle=false,serverScenario="",serverExecutor=automaticExecutorId,configuring=Promise.resolve();
  let executorScopeKey=null;
  const executorConnection=createExecutor({pageUrl:win.location.href,Channel:win.BroadcastChannel ?? null,
    openWindow:(url,name)=>win.open(url,name),onChange:state=>{
      find("executor-status").textContent=state.message;
      find("executor-status").hidden=!state.message;
      find("executor-open").hidden=!state.canOpen;
    }});
  const resetExecutor=()=>{executorScopeKey=null;executorConnection.reset();};
  const canConnectExecutor=()=>mode.value==="server" && connection?.mode==="shared" && connection.dataset==="simulation"
    && enabled && !suspended && !ended && !destroyed && !isIncidentObserver()
    && getIncidentId?.()!==null;
  const executorKey=()=>JSON.stringify([scenario.value.trim(),executor.value.trim()]);
  find("executor-open").addEventListener("click",()=>{
    // 사용자 클릭 안에서 즉시 열어 팝업 차단을 피한다. 종료한 신고나 이전 설정의 버튼은 사용하지 않는다.
    if(canConnectExecutor() && executorScopeKey!==null && !scenarioProblem(JSON.parse(executorScopeKey)[0]))executorConnection.open();
  });
  let readShared=null,observerContext=null,observerIncident=null,observedKey=null,observerRead=null;
  let observedExpiresAt=null;
  const choices=section.querySelector("datalist"),details=section.querySelector("details");
  let choiceRead=null,choicesLoaded=false,choiceLoading=null;
  let sceneFingerprint=null,scenarioRows=new Map(),choiceError="";
  const checksScenario=()=>mode.value==="server" && connection?.mode==="shared"
    && connection.dataset==="simulation" && !isIncidentObserver();
  function scenarioProblem(id=scenario.value.trim()){
    if(!checksScenario())return "";
    if(choiceError)return choiceError;
    if(!choicesLoaded)return "현재 3D 자료 버전과 저장 시나리오를 확인하고 있습니다.";
    if(!id)return choices.options.length ? "현재 3D 자료와 맞는 저장 시나리오를 선택해 주세요."
      : "현재 3D 자료와 맞는 저장 시나리오가 없습니다. 3D에서 새 버전의 시나리오를 저장한 뒤 목록을 새로고침해 주세요.";
    const row=scenarioRows.get(id);
    if(!row)return "선택한 시나리오를 서버 목록에서 확인하지 못했습니다. 시나리오·카메라 새로고침 후 다시 선택해 주세요.";
    if(!/^[a-f0-9]{64}$/.test(row.scene_fingerprint ?? ""))return "선택한 시나리오의 자료 버전을 확인할 수 없어 촬영을 시작하지 않았습니다. 다른 저장본을 선택해 주세요.";
    return row.scene_fingerprint===sceneFingerprint ? ""
      : "선택한 시나리오의 자료 버전이 현재 3D와 달라 촬영을 시작하지 않았습니다. 현재 버전에 맞게 새로 저장한 시나리오를 선택해 주세요.";
  }
  // 마지막으로 고른 시나리오는 이 브라우저에 남겨 다음 신고의 자동 선택에 쓴다.
  const SCENARIO_KEY="firelane.capture.scenario";
  const rememberedScenario=()=>{try{return section.ownerDocument.defaultView?.localStorage?.getItem(SCENARIO_KEY) ?? "";}catch{return "";}};
  const rememberScenario=id=>{try{section.ownerDocument.defaultView?.localStorage?.setItem(SCENARIO_KEY,id);}catch{}};
  function clearChoices(){
    choiceRead?.abort();choiceRead=null;choicesLoaded=false;choiceLoading=null;
    sceneFingerprint=null;scenarioRows=new Map();choiceError="";
    choices.replaceChildren();find("scenario-notice").textContent="";
    find("scenario-reload").hidden=true;
  }
  // 진행 중인 목록 읽기가 있으면 그 완료를 기다린다(자동 선택이 빈 목록을 보지 않도록).
  function loadChoices(){
    if(!readShared || mode.value!=="server" || choicesLoaded)return Promise.resolve();
    if(choiceRead)return choiceLoading;
    choiceLoading=readChoices();return choiceLoading;
  }
  async function readChoices(){
    const reader=readShared,waiter=new AbortController(),revision=epoch;choiceRead=waiter;
    const signal=AbortSignal.any([waiter.signal,AbortSignal.timeout(15000)]);
    const current=()=>!destroyed && revision===epoch && choiceRead===waiter && !waiter.signal.aborted;
    choicesLoaded=false;choiceError="";sceneFingerprint=null;
    // 재조회 중에는 이미 예약된 다음 회차도 보류한다. 검증한 같은 설정은 update에서 재개한다.
    if(checksScenario()){resetExecutor();void controller?.hold();}
    const rows=new Map(),cursors=new Set();
    try{
      const [fingerprint]=await Promise.all([readSceneVersion({pageUrl:win.location.href,fetchImpl,signal}),(async()=>{
      let cursor=null;
      do{
        const page=await reader("/scenarios",{query:{cursor,limit:100},signal});
        signal.throwIfAborted();
        if(!Array.isArray(page?.items))throw new Error("저장된 시나리오 목록을 확인할 수 없습니다.");
        for(const row of page.items){
          if(!row?.scenario_id || typeof row.name!=="string" || rows.has(row.scenario_id))
            throw new Error("시나리오 ID와 이름을 확인할 수 없습니다.");
          rows.set(row.scenario_id,{name:row.name,scene_fingerprint:row.scene_fingerprint});
        }
        cursor=page.next_cursor;
        if(cursor!==null && (typeof cursor!=="string" || !cursor || cursors.has(cursor)))
          throw new Error("시나리오 목록의 다음 페이지를 확인할 수 없습니다.");
        cursors.add(cursor);
      }while(cursor!==null);
      })()]);
      signal.throwIfAborted();if(!current())return;
      sceneFingerprint=fingerprint;scenarioRows=rows;
      choices.replaceChildren(...Array.from(rows).filter(([,row])=>row.scene_fingerprint===fingerprint).map(([id,row])=>{
        const option=section.ownerDocument.createElement("option");option.value=id;option.label=row.name;return option;
      }));
      choicesLoaded=true;
      find("scenario-notice").textContent=scenarioProblem();
    }catch(error){
      if(current()){
        choiceError=signal.aborted ? "3D 자료 버전·시나리오 확인 시간이 지났습니다. 시나리오·카메라 새로고침으로 다시 확인해 주세요." : error.message;
        choices.replaceChildren();scenarioRows=new Map();
        find("scenario-notice").textContent=choiceError;
      }
    }finally{if(current()){choiceRead=null;void update();}}
  }
  /* 시나리오를 고르지 않았으면 서버 목록에서 자동으로 고른다(2026-11-10 사용자 요청).
     출발지·도착지만 정해도 촬영이 바로 시작되게 한다. 마지막 선택 → 서버 목록의 첫 항목(최신) 순이며,
     목록을 못 읽거나 비어 있으면 기존처럼 설정 확인 상태로 남긴다. */
  async function autoSelectScenario(revision){
    if(mode.value!=="server" || isIncidentObserver())return;
    await loadChoices();
    if(destroyed || revision!==epoch || mode.value!=="server" || scenario.value.trim() || !choicesLoaded || choiceRead)return;
    // 공유 링크를 여는 중이면 해당 신고에서 저장된 시나리오를 복원한다.
    if(hasPendingIncidentLink())return;
    const options=[...choices.options],remembered=rememberedScenario();
    const pick=options.find(option=>option.value===remembered) ?? options[0];
    if(!pick)return;
    scenario.value=pick.value;serverScenario=pick.value;rememberScenario(pick.value);
    find("scenario-notice").textContent=`시나리오 자동 선택 · ${pick.label || pick.value}`;
    onScenarioChange?.({user:false});
  }
  details.addEventListener("toggle",()=>{if(details.open)void loadChoices();});
  scenario.addEventListener("focus",()=>void loadChoices());
  find("scenario-reload").onclick=async()=>{
    const revision=epoch;
    choiceRead?.abort();choiceRead=null;choicesLoaded=false;
    await loadChoices();
    if(destroyed || revision!==epoch || mode.value!=="server")return;
    await autoSelectScenario(revision);
    onScenarioRefresh?.();onScenarioChange?.({user:false});await update();
  };
  function stopObserverRead(){
    observerRead?.abort();observerRead=null;observedKey=null;observedExpiresAt=null;
  }
  async function observeSharedIncident(incident){
    if(isIncidentObserver())resetExecutor();
    await configuring;
    if(!readShared || !results || !isIncidentObserver() || mode.value!=="server" || !enabled || suspended || ended
      || destroyed || incident?.dataset!=="simulation" || incident.incident_id!==getIncidentId?.())return;
    const ref=incident.latest_capture;
    if(!ref){stopObserverRead();if(observerContext)results.clear();observerContext=null;observerIncident=null;return;}
    const key=JSON.stringify([incident.incident_id,ref.capture_request_id,ref.version]);
    // 만료는 서버가 조회할 때 판정하므로, 같은 버전이어도 기한을 지난 첫 신고 조회에서 다시 읽는다.
    if(key===observedKey && (observedExpiresAt===null || Date.now()<observedExpiresAt))return;
    stopObserverRead();observedKey=key;observerIncident=incident.incident_id;
    const waiter=new AbortController();observerRead=waiter;
    const signal=AbortSignal.any([waiter.signal,AbortSignal.timeout(15000)]);
    try {
      if(observerContext && observerContext!==ref.context_id){results.clear();observerContext=null;}
      if(observerContext)results.beginRound(ref.capture_request_id);
      const round=await readShared(`/capture-requests/${encodeURIComponent(ref.capture_request_id)}`,{signal});
      signal.throwIfAborted();
      if(incident.incident_id!==getIncidentId?.() || !isIncidentObserver())return;
      validateObservedRound(round,incident,ref);
      if(observerContext!==round.context_id){
        observerContext=round.context_id;
        results.begin({contextId:round.context_id,config:{scenarioId:round.scenario_id,
          configId:round.config_id,vehicleProfileId:round.vehicle_profile_id}});
      }
      results.beginRound(ref.capture_request_id);
      await results.apply(round,{contextId:round.context_id,signal});
      if(waiter.signal.aborted)return;
      const expiresAt=Date.parse(round.expires_at);
      if(["pending","running"].includes(round.status) && Number.isFinite(expiresAt))observedExpiresAt=expiresAt;
      find("status").textContent="공유 신고의 촬영 사진과 진행 상태를 표시합니다.";
    } catch(error){
      if(!waiter.signal.aborted){observedKey=null;find("status").textContent=error.message;}
    }
  }
  function showEntries(next){
    entries=next;find("items").replaceChildren(...entries.map(({item,photo,error,needsReuseProof,previousRound})=>{
      const li=section.ownerDocument.createElement("li"),button=section.ownerDocument.createElement("button");
      button.type="button";button.disabled=!photo;
      button.textContent=`${photo?.label || item.camera_id} · ${item.direction_id ?? "방향 미확인"}`;
      button.addEventListener("click",()=>{
        const sameSite=entries.filter(entry=>entry.photo?.siteId===photo?.siteId).map(entry=>entry.photo.url);
        if(photo)photos.openSite(photo.siteId,{photoUrls:sameSite,preferredPhotoUrl:photo.url,
          scopeLabel:previousRound ? "이전 회차의 마지막 사진" : "이번 촬영 요청의 사진"});
      });
      const detail=section.ownerDocument.createElement("small");
      const label={pending:photo ? "사진 수신 · 분석 대기" : "촬영 대기",succeeded:"분석 완료",reused:"이전 분석 재사용",failed:"실패"}[item.analysis_status];
      detail.textContent=[previousRound ? "이전 회차 사진 · 새 사진 미수신" : null,label,item.captured_at ? `촬영 ${item.captured_at}` : "사진 미수신",
        item.scene_version ? `장면 ${item.scene_version}` : null,
        item.analysis_status==="reused" ? `분석 원본 ${item.analysis_photo_id}` : null,
        error || (needsReuseProof ? "원본 방향·재사용 서버 확인 필요" : item.reason_message || item.reason_code)].filter(Boolean).join(" · ");
      li.append(button,detail);return li;
    }));
  }
  const currentVehicle=()=>{
    const value=getVehicleProfileId?.() ?? (getVehicleProfileId ? null : roadWidths.getVehicleSelection?.().id);
    return catalog?.vehicle_profiles?.some(vehicle=>vehicle.id===value) ? value : null;
  };
  function update(){
    if(!canConnectExecutor() || executorScopeKey!==executorKey())resetExecutor();
    // 상황 종료 중에는 차량·도착지 알림으로 촬영을 다시 시작하지 않는다. 재개(openSituation)가 밀린 변경을 한 번에 적용한다.
    if(!controller || destroyed || ended)return Promise.resolve();
    const incidentId=mode.value==="server" ? getIncidentId?.() : undefined;
    const observeOnly=mode.value==="server" && isIncidentObserver();
    if(observerIncident && (!observeOnly || incidentId!==observerIncident)){
      stopObserverRead();observerContext=null;observerIncident=null;results?.clear();
    }
    const input={enabled:enabled && !suspended && incidentId!==null && !observeOnly,
      incidentId,mode:connection?.mode,dataset:connection?.dataset,
      scenarioId:scenario.value.trim(),executorTabId:executor.value.trim(),destination,situationKey,
      vehicleProfileId:currentVehicle(),configId:config.value};
    const problem=scenarioProblem();
    if(problem){
      resetExecutor();const held=controller.hold(input);
      find("scenario-notice").textContent=problem;find("status").textContent=problem;
      find("retry").hidden=false;return held;
    }
    return controller.update(input);
  }
  async function configure(){
    const revision=++epoch;
    resetExecutor();
    clearChoices();
    stopObserverRead();observerContext=null;observerIncident=null;readShared=null;
    const leavingExample=Boolean(example);
    roundTiming=null;
    controller?.destroy();controller=null;results?.clear();results=null;onJudgmentContext?.(null);
    showEntries([]);find("retry").hidden=true;
    find("status").textContent="촬영 연결을 확인하고 있습니다.";
    find("example-actions").hidden=mode.value!=="example";
    const isExample=mode.value==="example";
    find("notice").textContent=isExample ? "예시 JSON 모드 · 실제 촬영·AI 분석·통행 판정이 아닙니다. 끝내기를 누르면 반복을 멈춥니다."
      : "촬영은 simulation 전용 · 같은 시나리오의 3D 촬영 탭을 자동으로 연결합니다. real은 출동 시 등록된 현장 사진을 분석합니다.";
    try {
      let read;
      if(isExample){
        onConnection?.({mode:"example",dataset:"simulation"});
        const data=await loadExample();if(destroyed || revision!==epoch)return;
        example=createCaptureExample(data,{fetchImpl});connection={mode:"shared",dataset:"simulation",serverSession:true};
        scenario.value=data.scenario_id;executor.value=DEFAULT_EXECUTOR_TAB_ID;obstacle=false;
        find("obstacle").textContent="예시 장애물 추가";read=example.request;
      } else {
        example=null;
        const settings=await access.connection();if(destroyed || revision!==epoch)return;
        connection=settings;onConnection?.(settings);
        if(connection.mode!=="shared" || connection.dataset!=="simulation"){
          catalog=null;config.replaceChildren();find("status").textContent=connection.mode==="shared" ? REAL_IDLE_STATUS
            : "real 모드는 등록 사진을 사용하므로 촬영 요청을 보내지 않습니다.";
          if(leavingExample){void photos.refreshSharedPhotos?.();await roadWidths.refreshShared?.({reset:true,once:true});}
          return;
        }
        // 탭 토큰 변경 뒤 이전 요청의 취소가 새 데이터셋으로 향하지 않게 이 연결의 인증을 고정한다.
        const identity=connection.serverSession ? null : session();
        const storage={getItem:()=>JSON.stringify(identity)};
        const serverSession=connection.serverSession;
        read=(path,options={})=>request(path,{...options,serverSession,storage});
        // 저장 시나리오와 가상 CCTV 조회에는 촬영용 차량·분석 설정 목록이 필요하지 않다.
        readShared=read;find("scenario-reload").hidden=false;
        if(details.open)void loadChoices();
      }
      const loadedCatalog=await read("/catalog",{signal:AbortSignal.timeout(15000)});
      if(destroyed || revision!==epoch)return;
      catalog=loadedCatalog;
      if(catalog?.dataset_id!=="simulation" || !Array.isArray(catalog.vehicle_profiles) || !Array.isArray(catalog.analysis_configs))
        throw new Error("simulation 차량·분석 설정 목록을 확인할 수 없습니다.");
      const selected=config.value;
      config.replaceChildren(...catalog.analysis_configs.map(value=>{
        const option=section.ownerDocument.createElement("option");option.value=value.id;option.textContent=value.id;return option;
      }));
      config.value=catalog.analysis_configs.some(value=>value.id===selected) ? selected
        : catalog.analysis_configs.some(value=>value.id===ANALYSIS_DEFAULTS.configId) ? ANALYSIS_DEFAULTS.configId : config.options[0]?.value || "";
      results=createCaptureResults({photos,roadWidths,request:read,catalog,onItems:showEntries,allowSavedPhotos:!isExample,
        onJudgmentRound:isExample ? undefined : onJudgmentRound});
      // 이전 회차의 취소·재전송도 그 회차를 접수한 연결로 보낸다.
      if(!isExample)roundTiming=createCaptureRoundTiming({isRoutePending,onRecord:createDisplayReporter({request:read})});
      let captureContext=null;
      controller=createDestinationCapture({request:read,getCctvs,distance,getCaptureRoads:isExample ? undefined : getCaptureRoads,
        onContext:context=>{if(revision===epoch){
          captureContext=context;
          if(!isExample)onJudgmentContext?.(context ?? null);
          access.cancelAnalyses?.();if(context)roadWidths.pauseShared?.({clearPending:true});
          if(!context && isExample)results.beginRound(null);else results.begin(context);
        }},
        onRound:(round,scope)=>revision===epoch ? results.apply(round,scope) : undefined,
        timing:roundTiming,refreshRoundRoute:isExample ? undefined : refreshRoundRoute,
        onState:state=>{
          if(revision!==epoch || destroyed)return;
          if(!isExample && canConnectExecutor() && state.contextId && state.status==="submitting"
            && captureContext?.contextId===state.contextId && !scenarioProblem(captureContext.config.scenarioId)){
            // 입력 중인 값은 다음 change에서 확정한다. 현재 회차의 고정 설정으로 탭을 연결한다.
            const {scenarioId,executorTabId}=captureContext.config;
            executorScopeKey=JSON.stringify([scenarioId,executorTabId]);
            executorConnection.ensure({scenarioId,executorTabId});
          }else if(!state.contextId || state.status==="held")resetExecutor();
          if(state.contextId && (state.status==="submitting" || state.requestId))results.beginRound(state.requestId);
          // 회차 항목이 있으면 message가 CCTV별 집계를 포함하므로 반경 안 CCTV 전체 수를 덧붙이지 않는다(#416 G8).
          find("status").textContent=`${state.message}${state.cameraIds.length && !state.cameras ? ` · 대상 CCTV ${state.cameraIds.length}곳` : ""}${state.cancellationError ? ` · 이전 요청 취소 확인 실패: ${state.cancellationError}` : ""}`;
          find("retry").hidden=state.status!=="error";
        }});
      await autoSelectScenario(revision);
      if(destroyed || revision!==epoch)return;
      await update();
    } catch(error){
      if(!destroyed && revision===epoch){find("status").textContent=error.message;find("retry").hidden=false;}
    }
  }
  const connect=()=>{configuring=configure();return configuring;};
  mode.addEventListener("change",()=>{
    if(mode.value==="example"){serverScenario=scenario.value;serverExecutor=executor.value;}
    else {scenario.value=serverScenario;executor.value=serverExecutor;}
    enabled=true;void connect();
  });
  for(const field of [scenario,executor,config])field.addEventListener("change",()=>{
    if(field===scenario){
      const problem=scenarioProblem();find("scenario-notice").textContent=problem;
      if(!problem)rememberScenario(scenario.value.trim());
      onScenarioChange?.({user:true});
    }
    if(field===executor && mode.value==="server"){
      serverExecutor=executor.value;rememberExecutor(win,executor.value.trim());
    }
    void update();
  });
  find("start").addEventListener("click",()=>{enabled=true;void connect();});
  find("stop").addEventListener("click",()=>{
    enabled=false;resetExecutor();stopObserverRead();controller?.stop();roadWidths.pauseShared?.({clearPending:true});access.cancelAnalyses?.();
    if(mode.value!=="example"){void photos.refreshSharedPhotos?.();void roadWidths.refreshShared?.({once:true});}
  });
  find("retry").addEventListener("click",()=>{
    if(!controller){void connect();return;}
    if(scenarioProblem()){find("scenario-reload").click();return;}
    void controller.retry();
  });
  find("location").addEventListener("click",async()=>{
    await configuring;if(!example || destroyed)return;
    const point={name:"촬영 연결 예시 지점",c:[example.data.destination.lon,example.data.destination.lat],src:"capture-example"};
    setDestination(point);
  });
  find("obstacle").addEventListener("click",()=>{
    if(!example)return;obstacle=!obstacle;example.setObstacle(obstacle);
    find("obstacle").textContent=obstacle ? "예시 장애물 제거" : "예시 장애물 추가";
    find("status").textContent="예시 배치를 바꿨습니다. 다음 15초 회차에서 사진·분석 결과를 확인합니다.";
  });
  void connect();
  return {element:section,observeSharedIncident,
    routeShown(){roundTiming?.routeShown();},
    setVirtualStatus(state){
      const label=find("virtual-status");
      label.hidden=!state?.scenarioId;
      label.textContent=state?.status==="ready" ? `저장된 시나리오 · 가상 CCTV ${state.items.length}대`
        : state?.status==="error" ? `가상 CCTV 조회 실패 · ${state.error}` : "가상 CCTV 위치를 불러오는 중입니다.";
    },
    // real 출동의 등록 사진 자동 분석 진행 문구(real-dispatch-analysis.js). 다른 연결에서는 표시하지 않는다.
    setRealAnalysisStatus(message){
      if(destroyed || mode.value!=="server" || connection?.mode!=="shared" || connection.dataset!=="real")return;
      find("status").textContent=message || REAL_IDLE_STATUS;
    },
    // 조회 중에도 기존 신고·판단의 정체성은 유지한다. 호환성은 신규 촬영에만 적용한다.
    scenarioId:()=>scenario.value.trim() || null,
    restoreScenario(id){if(mode.value==="server"){
      resetExecutor();scenario.value=id || "";serverScenario=scenario.value;
      find("scenario-notice").textContent=scenarioProblem();
    }},
    updateDestination(point,key=null){
      destination=point?.c ? {lon:point.c[0],lat:point.c[1]} : null;
      situationKey=key;
      return update();
    },
    refreshVehicle:update,
    ownsRoadPolling:()=>mode.value==="example" || Boolean(observerContext || controller?.getState()?.contextId),
    usesExample:()=>mode.value==="example",
    isStopped:()=>!enabled,
    refreshConnection(){if(mode.value==="server")return connect();},
    loadSource:photo=>example?.loadSource(photo),
    // 페이지 숨김·복원. 종료한 상황은 숨김 때도 문맥을 비우지 않고, 복원은 update()가 종료 상태면 건너뛴다.
    pause(){suspended=true;resetExecutor();stopObserverRead();if(!ended)controller?.stop();},resume(){suspended=false;return update();},
    /* 상황 종료·재개(2026-10-30 사용자 결정). 종료는 촬영 반복과 접수 회차만 멈추고 마지막 사진·도로 근거를 유지한다.
       재개는 같은 도착지·차량이면 같은 문맥으로 이어 가고, 종료 중 바뀐 설정이 있으면 그때 새 문맥을 만든다. */
    endSituation(){ended=true;resetExecutor();stopObserverRead();return controller?.hold() ?? Promise.resolve();},
    openSituation({update:apply=true}={}){ended=false;return apply ? update() : Promise.resolve();},
    isEnded:()=>ended,
    destroy(){destroyed=true;epoch++;executorConnection.destroy();clearChoices();stopObserverRead();controller?.destroy();results?.clear();section.remove();},
    getState:()=>controller?.getState() ?? null};
}
