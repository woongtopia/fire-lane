/* 같은 출처의 3D 촬영 탭 발견·열기·수명 표시. 촬영 접수·분석은 기존 회차 처리기가 맡는다.
   메시지 정본: src/contracts/capture_executor.schema.json, CONNECT §5.3. */
export const CAPTURE_EXECUTOR_CHANNEL="firelane-capture-executor";
export const CAPTURE_EXECUTOR_HEARTBEAT_MS=2000;
export const CAPTURE_EXECUTOR_SILENCE_MS=8000;
const PROBE_WAIT_MS=300;
const identifier=value=>typeof value==="string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const activeStates=new Set(["starting","waiting","running"]);
const states=new Set([...activeStates,"stopped","error"]);

export function readExecutorStatus(value){
  if(!value || value.version!==1 || value.type!=="status" || !identifier(value.scenario_id)
    || !identifier(value.executor_tab_id) || !identifier(value.instance_id) || !states.has(value.state)
    || Object.keys(value).some(key=>!["version","type","scenario_id","executor_tab_id","instance_id","state","message"].includes(key))
    || value.message!==undefined && (typeof value.message!=="string" || !value.message.length || value.message.length>1000))return null;
  return {...value};
}

export function captureExecutorUrl(pageUrl,{scenarioId,executorTabId}){
  if(!identifier(scenarioId) || !identifier(executorTabId))throw new Error("시나리오·촬영 탭 ID를 확인해 주세요.");
  const page=new URL(pageUrl);
  if(!["http:","https:"].includes(page.protocol))throw new Error("공통 서버 주소에서 3D 촬영 탭을 열어 주세요.");
  const url=new URL("/scene3d/integrated/",page.origin);
  url.searchParams.set("scenario_id",scenarioId);url.searchParams.set("executor_tab_id",executorTabId);
  return url.href;
}

export function createCaptureExecutor({pageUrl=globalThis.location?.href,Channel=globalThis.BroadcastChannel,
  openWindow=(...args)=>globalThis.open(...args),schedule=setTimeout,cancel=clearTimeout,now=()=>Date.now(),onChange=()=>{}}={}){
  let channel=null,scope=null,key=null,destroyed=false,probeTimer=null,monitorTimer=null,ownedWindow=null;
  let generation=0,lastContact=null,openingAt=null,connected=false;
  const instances=new Map();
  let state={status:"idle",message:"",canOpen:false};
  const publish=(status,message,canOpen=false)=>{
    state={status,message,canOpen};onChange({...state});
  };
  function clearTimers(){
    if(probeTimer!==null)cancel(probeTimer);
    if(monitorTimer!==null)cancel(monitorTimer);
    probeTimer=monitorTimer=null;
  }
  function probe(){
    try {channel?.postMessage({version:1,type:"probe",scenario_id:scope.scenarioId,executor_tab_id:scope.executorTabId});}
    catch { /* 채널 실패는 기존 서버 촬영 요청을 중단하지 않는다. */ }
  }
  function liveInstance(){
    const recent=[...instances.values()].filter(item=>now()-item.receivedAt<CAPTURE_EXECUTOR_SILENCE_MS);
    const priority={running:0,waiting:1,starting:2};
    return recent.filter(item=>activeStates.has(item.state)).sort((a,b)=>priority[a.state]-priority[b.state]
      || a.instance_id.localeCompare(b.instance_id))[0];
  }
  function showActive(item){
    connected=true;
    const messages={starting:"3D 촬영 탭에서 시나리오를 준비하고 있습니다.",
      waiting:"3D 촬영 탭 연결됨 · 촬영 요청을 기다립니다.",running:"3D 촬영 탭 연결됨 · 촬영·분석 진행 중입니다."};
    publish(item.state,messages[item.state]);
  }
  function inspect(){
    if(!scope || destroyed)return;
    const live=liveInstance();
    if(live){showActive(live);return;}
    let closed=false;
    try {closed=ownedWindow?.key===key && ownedWindow.ref.closed===true;}catch { /* 창 참조 대신 상태 응답을 기다린다. */ }
    if(closed){publish("closed","3D 촬영 탭이 닫혔습니다. 다시 열어 주세요.",true);return;}
    if(["stopped","error","blocked"].includes(state.status))return;
    if(now()-(lastContact ?? openingAt ?? now())>=CAPTURE_EXECUTOR_SILENCE_MS){
      publish("unconfirmed","3D 촬영 탭의 응답이 없습니다. 탭 연결을 확인해 주세요.",true);
    }
  }
  function monitor(){
    if(!scope || destroyed)return;
    inspect();probe();
    monitorTimer=schedule(monitor,CAPTURE_EXECUTOR_HEARTBEAT_MS);
  }
  function receive(event){
    const item=readExecutorStatus(event?.data);
    if(!scope || destroyed || !item || item.scenario_id!==scope.scenarioId || item.executor_tab_id!==scope.executorTabId)return;
    // 최초 탐색의 종료된 탭은 재사용 대상이 아니다. 연결한 뒤의 중지는 수동 재개로 남긴다.
    if(!connected && !activeStates.has(item.state))return;
    lastContact=now();instances.set(item.instance_id,{...item,receivedAt:lastContact});
    const live=liveInstance();
    if(live){
      if(probeTimer!==null)cancel(probeTimer);probeTimer=null;
      showActive(live);
    }else if(item.state==="stopped" || item.state==="error"){
      if(probeTimer!==null)cancel(probeTimer);probeTimer=null;
      publish(item.state,item.state==="stopped" ? "3D 촬영 탭의 요청 대기가 중지됐습니다. 다시 열어 주세요."
        : `3D 촬영 탭을 준비하지 못했습니다.${item.message ? ` ${item.message}` : " 탭의 안내를 확인해 주세요."}`,true);
    }
  }
  function connectChannel(){
    if(channel)return;
    try {channel=typeof Channel==="function" ? new Channel(CAPTURE_EXECUTOR_CHANNEL) : null;
      channel?.addEventListener("message",receive);}catch {channel=null;}
  }
  function open(){
    if(destroyed || !scope)return false;
    if(probeTimer!==null)cancel(probeTimer);probeTimer=null;
    let opened;
    try {opened=openWindow(captureExecutorUrl(pageUrl,scope),`firelane-capture-${scope.executorTabId}`);}
    catch {opened=null;}
    if(!opened){publish("blocked","3D 촬영 탭이 열리지 않았습니다. 아래 버튼을 눌러 열어 주세요.",true);return false;}
    try {opened.opener=null;}catch { /* 고정된 같은 출처 창만 열며 opener 연결은 사용하지 않는다. */ }
    openingAt=now();ownedWindow={key,ref:opened,openedAt:openingAt};connected=true;lastContact=null;instances.clear();
    publish("opening","3D 촬영 탭을 열었습니다. 시나리오 준비와 연결을 기다립니다.");
    return true;
  }
  function reset(){
    generation++;clearTimers();scope=null;key=null;instances.clear();lastContact=openingAt=null;connected=false;
    if(!destroyed)publish("idle","");
  }
  return {
    ensure(value){
      if(destroyed)return false;
      try {captureExecutorUrl(pageUrl,value);}catch {reset();return false;}
      const nextKey=JSON.stringify([value.scenarioId,value.executorTabId]);
      if(key===nextKey)return true;
      reset();scope={scenarioId:value.scenarioId,executorTabId:value.executorTabId};key=nextKey;
      connectChannel();const revision=generation;
      let reuseOwned=ownedWindow?.key===key;
      try {if(reuseOwned && ownedWindow.ref.closed===true)reuseOwned=false;}catch { /* 닫힘을 확인하지 못하면 응답을 기다린다. */ }
      if(reuseOwned){
        // 경로 변경은 회차 문맥만 바꾼다. 같은 설정의 준비 중인 창을 다시 열어 복원을 중단하지 않는다.
        openingAt=ownedWindow.openedAt;connected=true;
        publish("opening","3D 촬영 탭을 열었습니다. 시나리오 준비와 연결을 기다립니다.");
        inspect();
      }else{
        publish("checking","같은 시나리오의 3D 촬영 탭을 확인하고 있습니다.");
        probeTimer=schedule(()=>{probeTimer=null;if(!destroyed && scope && revision===generation && !liveInstance())open();},PROBE_WAIT_MS);
      }
      monitorTimer=schedule(monitor,CAPTURE_EXECUTOR_HEARTBEAT_MS);
      probe();return true;
    },
    open,reset,getState:()=>({...state}),
    destroy(){
      if(destroyed)return;reset();destroyed=true;
      channel?.removeEventListener("message",receive);
      try {channel?.close();}catch { /* 이미 닫힌 채널 */ }
      channel=null;ownedWindow=null;
    },
  };
}
