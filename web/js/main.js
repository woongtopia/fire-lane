/* 기본 GIS 진입점. */
import { startMap } from "./app.js";
import { createCctvPhotoSupport } from "./ui/cctv-photo-support.js";
import { createLiveView } from "./ui/live-view.js";
import { S } from "./state.js";
import { CONFIG } from "./config-access.js";
import { initOD } from "./ui/od.js";
import { createRoutePhotos } from "./ui/route-photos.js";
import { createRouteReview } from "./ui/route-review.js";
import { getCctvIconUrl } from "./icons/cctv.js";
import { roadWidths, stopRoadWidthsOnPageHide } from "./demo/road-widths.js";
import { createPhotoReview } from "./demo/photo-review.js";
import { createSharedManualJudgments } from "./shared-manual-judgments.js";
import { createIncidentFrameReview } from "./road-assessment/incident-frame-review.js";
import { setServerVehicleProfiles,setVehicle,onVehicleChange,registeredVehicleId } from "./ui/vehicle.js";
import { blockedIncidentRoads,createSharedIncident,incidentRoadColors } from "./shared-incident.js";
import { createSharedIncidentPanel } from "./ui/shared-incident-panel.js";
import { apartmentPlaces } from "./apartment-candidates.js";
import { createMapAssessment } from "./ui/map-assessment.js";
import { cctvPhotoAccess } from "./ui/cctv-photo-access.js";
import { mountLoginStatus, mountPublicDataset, mountTokenForm, newBrowserId,useLoginAccount,usePublicAccess } from "./api-client.js";
import { widthEdgePolicy, widthOriginalText, widthPassabilityText, describeRealPhotoOriginal } from "./road-assessment/width-policy.js";
import { initPanelResize } from "./ui/panel-resize.js";
import { initPanelCollapse } from "./ui/panel-collapse.js";
import { createCapturePanel } from "./ui/capture-panel.js";
import { createRealDispatchAnalysis } from "./ui/real-dispatch-analysis.js";
import { createVirtualCameras } from "./ui/virtual-cameras.js";
import { CAPTURE_INTERVAL_MS } from "./ui/destination-capture.js";
import { setDispatchMode, setDispatchHandler, setDispatchSituation } from "./ui/toggles.js";
import { setDispatchScope } from "./layers/dispatch-scope.js";
import { createRealCctvSites } from "./layers/real-cctv-sites.js";
import { createPhotoWindow } from "./ui/photo-window.js";
import { createVehiclePositions } from "./ui/vehicle-positions.js";
import { attachVehiclePositions } from "./layers/vehicle-positions.js";

// 저장소 루트에서 서비스하는 로컬 GIS에서만 별도 실험 경로를 표시한다.
const localStudy = ["localhost", "127.0.0.1", "[::1]"].includes(window.location?.hostname)
  && window.location.pathname.includes("/web/");
const jisanComparison = localStudy && new URLSearchParams(window.location.search).get("compare") === "jisan-a";
if (localStudy) document.getElementById("jisan-compare-link")?.removeAttribute("hidden");
if (jisanComparison) {
  document.body.classList.add("jisan-comparison");
  document.getElementById("jisan-compare-panel").hidden = false;
}

// 좌측 패널 오른쪽 가장자리를 끌어 너비를 바꾼다(2026-10-28 사용자 요청). 지도·사진창 초기화와 무관하다.
initPanelResize();
// 패널 오른쪽 경계의 탭으로 패널을 옆으로 접고 펼친다. 손잡이 뒤에 붙으므로 너비 조절 다음에 부른다.
initPanelCollapse();

const nearbyCctvs = () => ({cctvFeatures:S.DATA.cctv?.features,
  virtualCameraState:virtualCameras?.getState(),
  radiusM:CONFIG.markers.find(spec => spec.data === "cctv")?.cover?.radius});

const cctvDistance = (a,b) =>
  new maplibregl.LngLat(...a).distanceTo(
    new maplibregl.LngLat(...b)
  );

let capture=null,virtualCameras=null,virtualTimer=null,virtualSuspended=false;
const sharedPhotoApi = {...cctvPhotoAccess,
  loadSource:photo=>photo?.example ? capture?.loadSource(photo) : cctvPhotoAccess.loadSource(photo),
};
const judgmentFrames=createIncidentFrameReview();
const sharedJudgments=createSharedManualJudgments({request:sharedPhotoApi.readWidths});
const sharedIncident=createSharedIncident({request:sharedPhotoApi.readWidths});
const manualReview = createPhotoReview({frames:judgmentFrames,sharedApi:sharedJudgments,dispatch:sharedIncident,
  photoStore:roadWidths,getFeatures:() => S.DATA.segRaw || [],fetchImpl:sharedPhotoApi.fetchEvidence,
  describeOriginal:(_roadId,vehicle,feature,photo,proof)=>{
    if(photo?.shared && photo.dataset==="real")return describeRealPhotoOriginal(photo,_roadId,vehicle,
      {photoStore:roadWidths,directionSnapshot:sharedIncident.state().snapshot,proof});
    if(!feature)return "AI 원본: 확인할 결과 없음";
    const original=widthEdgePolicy(vehicle?.width,{photoStore:roadWidths,
      vehicleProfileId:roadWidths.getVehicleSelection().id,sharedWidthComparison:true})
      (feature.properties,{meters:feature.properties.length_m ?? 0}).properties;
    // 사진창에도 판정의 출처를 넘겨 도면 비교를 AI 분석 결과로 표시하지 않는다.
    // 사진창 다섯 줄(#345)의 AI 추정 폭은 차감 전 사진 폭이다. 도면 폭은 AI 추정 폭으로 넘기지 않는다.
    return {text:widthOriginalText(original),passability:widthPassabilityText(original.demo_verdict),
      verdict:original.demo_verdict || "unknown",source:original.demo_width_source,
      widthM:["shared","photo"].includes(original.demo_width_source) ? original.demo_effective_width_m : null,
      reason:original.demo_reason};
  }});
// autoFocus:false — CCTV 클릭·←/→ 사진 전환에도 보던 지도 화면을 유지한다(2026-10-28 사용자 요청, DECISIONS §363).
// 선택 CCTV·연결 도로 강조는 그대로 하고 위치 이동(flyTo)만 하지 않는다.
/* 상황 상태(2026-10-30 사용자 결정, DECISIONS §390). 출동 버튼은 화면 모드 토글이 아니라 '이번 상황이 진행 중인가'의 스위치다.
   - idle   : 출발지·도착지 중 하나가 비어 있다. 자동 갱신은 종전처럼 돌고 버튼은 누를 수 없다.
   - active : 두 장소가 정해지면 자동으로 들어간다. 출동 모드 표시 + 사진·도로 상태 자동 갱신.
   - ended  : 관제팀이 버튼을 눌러 종료했다. 새 요청·자동 갱신·늦은 응답 반영을 멈추고 마지막 사진·경로·판단은 남긴다.
   simulation(촬영 반복)과 real(게시 사진·도로 상태 조회) 모두 이 한 상태를 따른다. 장소가 바뀌면 새 신고로 보고 다시 active 가 된다. */
const situation={state:"idle",key:null};
let endpoints={from:null,to:null},sharedSettings=null,incidentPanel=null;
let boundIncidentId=null;
function getIncidentEvidence(){
  const {snapshot,binding}=sharedIncident.state();
  if(!snapshot?.confirmed_roads || snapshot.incident_id!==boundIncidentId || binding?.id!==boundIncidentId
    || sharedSettings?.mode!=="shared" || sharedSettings.dataset!==snapshot.dataset
    || registeredVehicleId(S.vehicle)!==snapshot.vehicle_profile_id)return null;
  return snapshot;
}
// real 출동: 촬영 대신 도착지 150m 안 CCTV의 등록 사진을 이 신고의 관측으로 분석 요청한다(#448, DECISIONS §441).
// 링크로 참관하는 화면과 종료한 상황에서는 보내지 않는다.
const realAnalysis=createRealDispatchAnalysis({access:sharedPhotoApi,getCctvs:()=>S.DATA.cctv?.features || [],
  distance:(a,b)=>cctvDistance(a,b),onState:state=>capture?.setRealAnalysisStatus?.(state.message)});
function syncRealAnalysis(){
  const snapshot=getIncidentEvidence();
  const wanted=snapshot?.dataset==="real" && situation.state==="active" && !sharedIncident.state().observer;
  void realAnalysis.update(wanted ? {incidentId:snapshot.incident_id,
    destination:{lon:snapshot.destination[0],lat:snapshot.destination[1]},
    vehicleProfileId:snapshot.vehicle_profile_id,observations:snapshot.direction_observations} : null);
}
let localIncidentKey=null;
function syncIncident(user=false){
  const job=incidentPanel?.sync({user});
  if(sharedSettings?.mode==="local" && situation.key!==localIncidentKey){
    localIncidentKey=situation.key;manualReview.setIncident(localIncidentKey ? newBrowserId() : null);
  }
  return job;
}
const situationEnded=()=>situation.state==="ended";
// 팀 추가 CCTV 지점은 real·simulation에서 같은 위치로 보인다. 로컬 사진 모드는 현장 사진이므로 real로 본다.
const realCctvSites=createRealCctvSites();
function syncRealCctvSites(){
  if(!sharedSettings)return; // 다시 연결하는 동안에는 직전 표시를 유지한다.
  const dataset=sharedSettings.mode==="shared" ? sharedSettings.dataset : "real";
  return realCctvSites.setDataset(dataset).then(changed=>{
    if(!changed)return;
    virtualCameras?.syncDisplay();
    // 공용 사진 목록이 팀 추가 지점 파일보다 먼저 오면 그 지점의 사진은 지점을 못 찾아 빠진다.
    // 지점을 바꿔 끼운 뒤 한 번 더 읽어 공공 CCTV와 같은 시점에 보이게 한다(DECISIONS §455).
    if(!situationEnded())void photos.refreshSharedPhotos?.({reset:false});
  });
}
function syncVirtualScope(){
  const scope=sharedSettings?.mode==="shared" && sharedSettings.dataset==="simulation" && !capture?.usesExample()
    ? {dataset:"simulation",scenarioId:capture?.scenarioId()} : null;
  void virtualCameras?.setScope(scope?.scenarioId ? scope : null);
  scheduleVirtualRefresh();
}
function scheduleVirtualRefresh(){
  const timerWindow=document.defaultView ?? window;
  if(virtualTimer!==null)timerWindow.clearTimeout(virtualTimer);
  virtualTimer=null;
  if(!virtualCameras?.getState().scenarioId || virtualSuspended || situationEnded())return;
  virtualTimer=timerWindow.setTimeout(()=>{if(!document.hidden)refreshVirtualScene();else scheduleVirtualRefresh();},CAPTURE_INTERVAL_MS);
}
function refreshVirtualScene(){
  if(virtualSuspended || situationEnded() || !virtualCameras?.getState().scenarioId)return;
  void virtualCameras.refresh();
  scheduleVirtualRefresh();
}
// CCTV 사진창은 지도를 가리지 않도록 별도 브라우저 창에 띄운다(2026-10-30 사용자 요청). 팝업을 막으면 본 화면 안에 띄운다.
const photoWindow = createPhotoWindow();
const photos = createCctvPhotoSupport({analysis:true,autoFocus:false,focusMode:"location",review:manualReview,getCctvIconUrl,photoWindow,
  getIncidentEvidence,
  // 경로 밖 CCTV를 누르면 옆 3D 탭에 그 CCTV의 지금 화면을 요청한다(#459, CONNECT §5.4).
  liveView:createLiveView(),
  sharedApi:sharedPhotoApi,onAnalysisChange:event=>{roadWidths.noteAnalysis?.(event);
    // once 조회는 일시정지를 지나치므로 종료 상태에서는 부르지 않는다.
    if(!situationEnded())void roadWidths.refreshShared({once:true});},
  // 새로고침 뒤에도 저장 근거를 찾되 simulation의 회차 밖 도로색 차단과 분리한다(DECISIONS §395·§397).
  getPublishedResultId:roadId=>roadWidths.getPublishedResultId?.(roadId) ?? null,
  getCaptureCameraRoads:contextId=>roadWidths.getCaptureCameraRoads(contextId),
  getNearbyRoads:() => ({features:S.DATA.segRaw,radiusM:nearbyCctvs().radiusM})});
// 게시 결과와 일치하는 완료 사진을 먼저 반영하고 같은 실행 흐름에서 도로색·경로를 갱신한다.
roadWidths.setAnalysisPublisher?.(event=>photos.applyAnalysis(event));
let pollingAllowed=true;
const captureOwnsPolling=()=>capture?.ownsRoadPolling?.() ?? Boolean(capture?.getState()?.contextId);
const endpointsKey=(from,to)=>from && to ? JSON.stringify([from.c,from.roadC ?? null,to.c,to.roadC ?? null]) : null;
let situationDestination=null; // 현재 상황의 도착지 [lon,lat]. 출동 중 CCTV·소화전 표시 범위(150m)의 중심이다.
function updateDispatchScope(destination){
  setDispatchScope(destination);
  photos.syncReviewSigns?.();
}
function enterSituation(state){
  situation.state=state;
  setDispatchMode(state==="active");
  setDispatchSituation(state);
  // 출동 중에만 도착지 주변 150m 안의 CCTV·소화전을 보인다(2026-10-30 사용자 요청). 종료·대기에서는 전체로 되돌린다.
  updateDispatchScope(state==="active" ? situationDestination : null);
  virtualCameras?.syncDisplay();
}
/* 상황 종료. 촬영 반복·접수 회차 취소(simulation), 도로 상태 조회 중단(real·simulation), 브라우저 분석 조회 취소,
   사진 목록의 늦은 응답 차단. 사진·도로 근거·경로·판단은 지우지 않으며 종료 뒤 한 번 더 조회하지도 않는다. */
function endSituation(){
  if(situation.state!=="active")return;
  enterSituation("ended");
  scheduleVirtualRefresh();
  incidentPanel?.pause();
  realAnalysis.stop();
  sharedPhotoApi.cancelAnalyses?.();
  roadWidths.pauseShared?.({clearPending:true});
  photos.holdShared?.();
  void capture?.endSituation();
}
/* 관제 재개(같은 출발·도착·차량). simulation 은 같은 문맥으로 새 회차를 접수하고 real 은 조회를 다시 시작한다.
   종료 당시 사진은 새 사진이 올 때까지 그대로 보이며 새로 확인된 결과처럼 표시하지 않는다. */
function resumeSituation(){
  if(situation.state!=="ended")return;
  enterSituation("active");
  refreshVirtualScene();
  incidentPanel?.resume();
  photos.releaseShared?.();
  void capture?.openSituation();
  if(pollingAllowed && !captureOwnsPolling())void roadWidths.resumeShared?.();
}
const onEndpointsChange=({from,to})=>{
  pollingAllowed=Boolean(from && to);
  const key=endpointsKey(from,to);
  // 종료한 상황의 장소가 그대로면 다시 켜지 않는다(복원·재지정으로 같은 값이 다시 올 때).
  if(situationEnded() && key && key===situation.key)return;
  sharedPhotoApi.cancelAnalyses?.();
  roadWidths.pauseShared?.({clearPending:true});
  const endpointsChanged=situation.key!==key;
  endpoints={from,to};
  situation.key=key;
  if(endpointsChanged)void syncIncident(true);
  situationDestination=key ? [...to.c] : null;
  if(key){
    // 두 장소가 모두 정해졌다 — 새 신고. 종료 상태였어도 새 장소면 다시 시작한다.
    if(situation.state!=="active"){photos.releaseShared?.();enterSituation("active");incidentPanel?.resume();}
    else updateDispatchScope(situationDestination);
    void capture?.openSituation({update:false});
  } else if(situation.state!=="idle"){
    enterSituation("idle");
    void capture?.openSituation({update:false});
  }
  void capture?.updateDestination(to,key);
  if(pollingAllowed && !captureOwnsPolling())void roadWidths.resumeShared?.();
};
setDispatchHandler(()=>{
  if(situation.state==="active")endSituation();
  else if(situation.state==="ended")resumeSituation();
  // idle: 출발지·도착지를 정하면 자동으로 시작한다. 버튼으로는 켜지 않는다.
});
setDispatchSituation("idle");
let assessment = null, routing = null;
await startMap({
  initOD:() => { if (jisanComparison) return;
    routing = initOD({routeOptions:() => {
      const pending=manualReview.pendingRechecks().filter(row=>row.review_reason==="persistent_frame_change" && row.review_analysis_result_id
        && ["red","yellow"].includes(row.review_ai_color));
      return {...assessment?.options(pending),reviewedRoad:manualReview.approvedRouteRoad(),
        previousReviewedRoad:pending.length ? manualReview.approvedRouteRoad(pending) : null,
        judgmentIds:manualReview.routeJudgmentIds(),incidentId:incidentPanel?.boundId() ?? situation.key,
        incidentEvidence:getIncidentEvidence()};
    },onEndpointsChange,onRouteShown:() => capture?.routeShown(),
    routePhotos:context => createRoutePhotos({
      ...context,
      photos,
      getNearbyCctvs:nearbyCctvs,
      getCctvIconUrl,
      distance:cctvDistance,
    }),
    // 선택 경로의 노랑 구간 사진을 모아 보고 판단하는 창. 저장 뒤 재계산은 assessment의 판단 구독이 맡는다.
    routeReview:context => createRouteReview({...context,photos,review:manualReview,
      getCctvFeatures:() => S.DATA.cctv?.features,
      resolvePhotoSource:photos.resolvePhotoSource ?? null})}); },
  onMapReady:() => {
    if (jisanComparison) {
      import("./ui/jisan-comparison.js").then(({showJisanComparison}) => showJisanComparison(S.map, S.DATA.cctv))
        .catch(error => { document.getElementById("compare-status").textContent = "경로 비교를 열 수 없습니다. " + error.message; });
      return;
    }
    assessment = createMapAssessment({photoStore:roadWidths,manualReview,
      getConfirmedRoadColors:()=>{
        const snapshot=getIncidentEvidence();
        return snapshot ? incidentRoadColors(snapshot) : null;
      },
      onRouteChange:() => {routing?.refresh({frame:false});void capture?.refreshVehicle();}});
    assessment.refresh();
  },
  onMarkerClick:photos.onMarkerClick,
});
photos.attachToMap(S.map);
// 같은 주소에 열린 운전자 내비 탭의 차량 위치를 지도에 그린다(docs/CONNECT.md §5.5). 내비 탭이 없으면 아무것도 그리지 않는다.
const vehiclePositions=jisanComparison ? null : createVehiclePositions();
const detachVehiclePositions=vehiclePositions ? attachVehiclePositions(S.map,vehiclePositions) : null;
if(!jisanComparison){
  virtualCameras=createVirtualCameras({request:sharedPhotoApi.readWidths,
    getStaticSiteIds:()=>S.DATA.cctv?.features?.map(f=>f.properties?.cctv_site_id) ?? [],
    onPick:camera=>photos.openVirtualCamera(camera),
    onChange:state=>{
      photos.setVirtualCameraScenario?.(state);
      roadWidths.setVirtualCameraScope?.(state.status==="ready" ? {scenarioId:state.scenarioId,cameras:state.items} : null);
      capture?.setVirtualStatus?.(state);
    }});
  virtualCameras.attachToMap(S.map);
}
const incidentHost=document.getElementById("shared-incident");
function recoveredPoint(snapshot,prefix){
  const c=snapshot[prefix],roadC=snapshot[prefix+"_road"],name=snapshot[prefix+"_name"] || (prefix==="origin" ? "신고 출발지" : "신고 지점");
  const complexId=snapshot[prefix+"_complex_id"],apartmentId=snapshot[prefix+"_apartment_id"];
  if(complexId || apartmentId){
    const place=apartmentPlaces(S.DATA.apartments).find(p=>String(p.apartmentId)===String(apartmentId) && p.complexId===complexId
      && p.c[0]===c[0] && p.c[1]===c[1]);
    if(!place)throw new Error("이 신고의 아파트 동과 지도 자료가 일치하지 않습니다.");
    return {...place,name,roadC:roadC ?? place.roadC};
  }
  return {name,c,src:"shared-incident",...(roadC ? {roadC,roadSelection:"manual"} : {})};
}
if(incidentHost && !jisanComparison)incidentPanel=createSharedIncidentPanel({
  host:incidentHost,browser:window,store:sharedIncident,input:()=>({...endpoints,mode:sharedSettings?.mode,dataset:sharedSettings?.dataset,
    vehicle:S.vehicle,registered:Boolean(registeredVehicleId(S.vehicle)),scenarioId:capture?.scenarioId(),example:capture?.usesExample()}),
  async restore(snapshot,isCurrent){
    const catalog=await sharedPhotoApi.readWidths("/catalog",{signal:AbortSignal.timeout(15000)});
    if(!isCurrent())return;
    if(catalog.dataset_id!==snapshot.dataset || !catalog.vehicle_profiles?.some(p=>p.id===snapshot.vehicle_profile_id && p.input_width_m>0))
      throw new Error("이 신고의 원래 차량이 서버 목록에 없습니다.");
    const from=recoveredPoint(snapshot,"origin"),to=recoveredPoint(snapshot,"destination");
    setServerVehicleProfiles(catalog.vehicle_profiles);setVehicle(snapshot.vehicle_profile_id);
    capture?.restoreScenario(snapshot.scenario_id);
    syncVirtualScope();
    if(!routing?.restoreEndpoints)throw new Error("지도에 신고의 출발지와 도착지를 복원하지 못했습니다.");
    routing.restoreEndpoints(from,to);
    endpoints={from,to};
  },
  onBound:id=>{boundIncidentId=id;manualReview.setIncident(id);void capture?.refreshVehicle();
    if(id===null)syncRealAnalysis();},
  onSnapshot:snapshot=>{void capture?.observeSharedIncident?.(snapshot);syncRealAnalysis();}
});
const stopIncidentVehicle=onVehicleChange(()=>void syncIncident());
const vehiclePicker=document.getElementById("veh");
const onIncidentVehicleChange=()=>void syncIncident(true);
vehiclePicker?.addEventListener("change",onIncidentVehicleChange);
// 최초 연결과 촬영 패널의 재연결이 같은 선택란을 사용한다.
let connectionPanel=null,connectionClosed=false,connectionRevision=0;
function mountPhotoConnection(settings){
  const wanted=incidentPanel?.restoreDataset();
  if(wanted && ["real","simulation"].includes(wanted) && settings.dataset!==wanted && !settings.serverSession){
    if(settings.publicAccess)settings.dataset=usePublicAccess(settings.publicAccess,undefined,wanted);
    else if(settings.account?.datasets?.includes(wanted))settings.dataset=useLoginAccount(settings.account,undefined,wanted);
  }
  sharedSettings=settings;
  syncVirtualScope();syncRealCctvSites();
  manualReview.setConnection(settings);
  if(settings.mode!=="local")localIncidentKey=null;
  void syncIncident();
  if(connectionClosed || connectionPanel || settings.mode!=="shared" || settings.serverSession)return;
  const host=document.getElementById("veh");if(!host)return;
  connectionPanel=document.createElement("section");connectionPanel.setAttribute("aria-label","공통 사진 API 연결");
  host.after(connectionPanel);
  // 공개 시연은 데이터셋만, 보호 사이트는 로그인 표시, 직접 연결은 토큰 입력을 제공한다.
  const mount=settings.publicAccess ? mountPublicDataset : settings.login ? mountLoginStatus : mountTokenForm;
  mount(connectionPanel,{account:settings.account,access:settings.publicAccess,onChange:async()=>{
    const revision=++connectionRevision;
    sharedSettings=null;syncVirtualScope();manualReview.setConnection(null);void syncIncident();setServerVehicleProfiles([]);
    sharedPhotoApi.reset();void photos.refreshSharedPhotos();void roadWidths.refreshShared({reset:true});
    await capture?.refreshConnection();
    // real로 돌아오면 조회를 재개한다. 종료한 상황에서는 다시 켜지 않는다.
    if(revision===connectionRevision && !connectionClosed && !situationEnded()
      && pollingAllowed && !captureOwnsPolling())
      void roadWidths.resumeShared?.();
  }});
}
capture=createCapturePanel({host:document.getElementById("od"),photos,roadWidths,access:sharedPhotoApi,
  getCaptureRoads:()=>{
    const snapshot=getIncidentEvidence();
    return {route:routing?.getRoute() ?? null,blockedRoadIds:snapshot ? blockedIncidentRoads(snapshot) : []};
  },
  getIncidentId:()=>sharedSettings?.mode==="shared" && registeredVehicleId(S.vehicle) && !capture?.usesExample()
    ? incidentPanel?.boundId() ?? null : undefined,
  isIncidentObserver:()=>sharedIncident.state().observer,
  hasPendingIncidentLink:()=>Boolean(incidentPanel?.hasPendingLink()),
  onScenarioChange:({user})=>{syncVirtualScope();void syncIncident(user);},onScenarioRefresh:refreshVirtualScene,
  onJudgmentRound:packet=>judgmentFrames.observeRound(packet),
  onJudgmentContext:id=>judgmentFrames.setCaptureContext(id),
  async refreshRoundRoute(round,{signal}){
    const snapshot=await sharedIncident.refreshForRound(round,signal);
    signal.throwIfAborted();
    if(getIncidentEvidence()!==snapshot || !routing)throw new Error("촬영 회차의 신고 경로가 현재 지도와 다릅니다.");
    await routing.waitForRoundRender(snapshot,signal);
  },
  getCctvs:()=>S.DATA.cctv?.features || [],prepareCctvs:syncRealCctvSites,
  distance:cctvDistance,isRoutePending:()=>routing?.isRoutePending() ?? false,
  getVehicleProfileId:()=>assessment ? assessment.captureVehicleProfileId() : roadWidths.getVehicleSelection?.().id,
  setDestination:point=>routing?.setDestination(point),onConnection:mountPhotoConnection});
// 종료한 상황에서는 도로 상태 알림이 와도 사진 목록을 자동으로 다시 읽지 않는다.
const unsubscribeSharedPhotos=roadWidths.subscribe?.(()=>{
  const profiles=roadWidths.getVehicleSelection?.().profiles;
  if(profiles?.length && !capture?.usesExample?.()){
    setServerVehicleProfiles(profiles);void syncIncident();
  }
  if(!situationEnded())void photos.refreshSharedPhotos?.({reset:false});
});
if(sharedPhotoApi.connection)void sharedPhotoApi.connection().then(settings=>{
  mountPhotoConnection(settings);
  return photos.ready.then(()=>photos.refreshSharedPhotos());
}).catch(()=>{}); // 사진창·폭 상태가 연결 실패를 표시하며 지도 부팅은 계속한다.
const onPageHide=event=>{
  virtualSuspended=true;scheduleVirtualRefresh();
  capture?.pause();
  sharedPhotoApi.cancelAnalyses?.();
  roadWidths.pauseShared?.();
  stopRoadWidthsOnPageHide(event);
};
const onPageShow=event=>{
  if(!event.persisted)return;
  virtualSuspended=false;refreshVirtualScene();
  // 페이지 일시 중단만 푼다. 패널의 ended 검사가 종료 상태와 마지막 근거를 유지한다.
  void capture?.resume();
  if(!situationEnded() && pollingAllowed && !captureOwnsPolling())void roadWidths.resumeShared?.();
};
window.addEventListener("pagehide", onPageHide);
window.addEventListener("pageshow", onPageShow);
S.map.on("remove", () => {
  connectionClosed=true;connectionPanel?.remove();connectionPanel=null;
  virtualSuspended=true;scheduleVirtualRefresh();virtualCameras?.destroy();
  detachVehiclePositions?.();vehiclePositions?.destroy();
  unsubscribeSharedPhotos?.();
  stopIncidentVehicle();incidentPanel?.destroy();realAnalysis.destroy();
  vehiclePicker?.removeEventListener("change",onIncidentVehicleChange);
  sharedPhotoApi.cancelAnalyses?.();
  capture?.destroy();
  photoWindow.destroy();
  roadWidths.stop();
  manualReview.destroy();
  window.removeEventListener("pagehide", onPageHide);
  window.removeEventListener("pageshow", onPageShow);
});
void roadWidths.start();
