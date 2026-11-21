import {realDirectionObservation} from "../shared-manual-judgments.js";
import {DEFAULT_MANUAL_REASON} from "../demo/manual-judgments.js";
import {captureAnalysisMatches,capturePhoto,captureTrafficValue} from "./capture-results.js";

// 최신 회차에서 재검토 도로·차량·카메라·방향이 모두 같은 항목만 선택한다.
async function decisionEvidence(snapshot,row,read){
  if(snapshot.dataset==="real"){
    const observed=row.direction_id && realDirectionObservation(snapshot,row.road_segment_id,row.camera_id,{directionId:row.direction_id});
    if(row.direction_id && !observed)throw new Error("이 신고의 같은 CCTV 방향에서 확인한 최신 사진이 필요합니다.");
    const id=observed?.photo_id ?? row.review_photo_id ?? row.photo_id;
    const version=observed?.photo_version ?? row.review_photo_version ?? row.photo_version;
    const photo=await read(`/photos/${encodeURIComponent(id)}`);
    if(photo.photo_id!==id || photo.version!==version || photo.camera_id!==row.camera_id || photo.road_segment_id!==row.road_segment_id)
      throw new Error("재검토 대상으로 저장한 사진 버전과 도로가 다릅니다.");
    return {id,version,observed};
  }
  const ref=snapshot.latest_capture;
  if(!ref)throw new Error("이 신고의 최신 촬영을 기다리고 있습니다.");
  const capture=await read(`/capture-requests/${encodeURIComponent(ref.capture_request_id)}`);
  if(!capture || !Array.isArray(capture.items) || capture.capture_request_id!==ref.capture_request_id || capture.context_id!==ref.context_id
    || !Number.isSafeInteger(capture.version) || capture.version<ref.version
    || capture.incident_id!==snapshot.incident_id || capture.scenario_id!==snapshot.scenario_id || capture.vehicle_profile_id!==row.vehicle_profile_id)
    throw new Error("이 신고의 최신 회차와 차량을 확인할 수 없습니다.");
  const matching=capture.items.filter(i=>i.camera_id===row.camera_id && i.direction_id===row.direction_id && i.road_segment_id===row.road_segment_id);
  const item=matching.length===1 ? matching[0] : null;
  if(!item?.photo_id)throw new Error("최신 회차에서 같은 방향의 사진이 아직 확인되지 않았습니다. 촬영 상태를 확인하세요.");
  const id=item.photo_id,raw=await read(`/photos/${encodeURIComponent(id)}`);
  const photo=capturePhoto(raw,item,capture),version=photo.version;
  const anchor=capture.capture_request_id===row.review_request_id;
  if(anchor && (row.review_photo_id!==id || row.review_photo_version!==version))
    throw new Error("재검토를 요청한 회차의 근거 사진 버전이 바뀌었습니다.");
  return {id,version,capture,item,raw,anchor};
}

// 저장하기 전에 최신 방향의 분석 근거가 맞는지만 확인한다. AI 판정 글자는 이 창에 적지 않는다(2026-11-13 삭제).
async function latestAnalysis(evidence,row,read){
  const {capture,item,raw,anchor}=evidence;
  if(evidence.observed || !capture)return {};
  if(!["succeeded","reused"].includes(item.analysis_status) || !item.analysis_result_id || !item.job_id)
    throw new Error("최신 회차의 방향별 분석이 아직 확인되지 않았습니다. 완료 뒤 다시 열어 주세요.");
  if(anchor && item.analysis_result_id===row.review_analysis_result_id && ["red","yellow"].includes(row.review_ai_color))return {};
  const sourceId=item.analysis_status==="reused" ? item.analysis_photo_id : item.photo_id;
  if(!sourceId)throw new Error("최신 분석의 원본 사진을 확인할 수 없습니다.");
  const [job,source]=await Promise.all([read(`/analysis-jobs/${encodeURIComponent(item.job_id)}`),
    sourceId===raw.photo_id ? raw : read(`/photos/${encodeURIComponent(sourceId)}`)]);
  if(!captureAnalysisMatches(job,source,item,capture))throw new Error("최신 방향의 사진과 분석 결과가 일치하지 않습니다.");
  if(item.analysis_status==="reused")return {needsReuseProof:true};
  if(!captureTrafficValue(job.result))throw new Error("최신 방향의 새 통행값을 확인할 수 없습니다.");
  return {};
}

// 우회 경로 밖이거나 기존 사진창을 닫아도 최신 근거를 보고 다시 선택할 수 있다.
export function createSharedReviewQuestion({document:doc,store,request,proof}){
  let modal=null,revision=0,source=null,abort=null,unsubscribe=null,toastTimer=null;
  function close(){
    clearTimeout(toastTimer);toastTimer=null;
    revision++;abort?.abort();abort=null;unsubscribe?.();unsubscribe=null;
    if(source)URL.revokeObjectURL(source);source=null;
    modal?.remove();modal=null;
  }
  async function open(row){
    close();
    let snapshot=store.state().snapshot;
    const epoch=revision;
    if(!snapshot || row.status!=="needs_review")return;
    abort=new AbortController();
    const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(15000)]);
    const dialog=doc.createElement("dialog");modal=dialog;
    dialog.className="shared-review-question is-shared-recheck";
    dialog.setAttribute("aria-labelledby","shared-review-question-title");
    // 관제 사진창(cctv-photos.js)과 같은 틀·사진 영역·O·X 판단 모양을 쓴다. 값은 아래에서 textContent로만 넣는다.
    dialog.innerHTML=`<header class="cctv-photo-header"><div class="cctv-photo-toolbar">
        <h2 id="shared-review-question-title">통행 판단 재확인</h2>
        <button type="button" class="cctv-photo-close" data-close aria-label="닫기" title="닫기 (Esc)">✕</button>
      </div></header>
      <div class="cctv-photo-body"><div class="cctv-photo-stage">
        <img class="cctv-photo-image" alt="재확인이 필요한 도로의 최신 CCTV 사진" hidden>
        <p class="cctv-photo-review-toast" role="status" aria-live="polite" aria-atomic="true" hidden></p>
      </div></div>
      <section class="cctv-photo-review-panel" aria-label="통행 판단">
        <div class="cctv-photo-review-controls">
          <fieldset class="cctv-photo-review-decisions" disabled><legend class="cctv-photo-sr-only">현재 사진의 도로 판단</legend>
            <button type="button" class="cctv-photo-decision-passable" value="passable">
              <svg class="cctv-photo-decision-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="3.2"/></svg>
              통행 가능</button>
            <button type="button" class="cctv-photo-decision-impassable" value="impassable">
              <svg class="cctv-photo-decision-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M5 5l14 14M19 5L5 19" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/></svg>
              통행 불가</button>
          </fieldset>
        </div>
        <p class="cctv-photo-review-summary" role="status" aria-live="polite" data-status>근거 사진을 확인하고 있습니다.</p>
      </section>`;
    const status=dialog.querySelector("[data-status]"),buttons=dialog.querySelector("fieldset");
    const image=dialog.querySelector("img");
    const sameRow=()=>{
      const current=store.current(row.road_segment_id,row.vehicle_profile_id);
      return epoch===revision && store.state().snapshot?.incident_id===snapshot.incident_id
        && current?.judgment_id===row.judgment_id && current.version===row.version && current.status==="needs_review";
    };
    let displayedCapture=null,displayedObservation=null,saving=false;
    const isCurrent=()=>{
      const snapshot=store.state().snapshot,ref=snapshot?.latest_capture;
      if(displayedObservation){
        const latest=realDirectionObservation(snapshot,row.road_segment_id,row.camera_id,{directionId:row.direction_id});
        return sameRow() && latest?.photo_id===displayedObservation.photo_id && latest.photo_version===displayedObservation.photo_version
          && latest.analysis_result_id===displayedObservation.analysis_result_id;
      }
      return sameRow() && (!displayedCapture || displayedCapture.capture_request_id===ref?.capture_request_id &&
        displayedCapture.context_id===ref.context_id && displayedCapture.version===ref.version);
    };
    unsubscribe=store.subscribe?.(()=>{
      // 저장 요청 중이거나 반영 알림을 보이는 동안에는 내 저장으로 바뀐 판단 때문에 창을 먼저 닫지 않는다.
      if(saving)return;
      if(!sameRow()){close();return;}
      if(!isCurrent()){
        buttons.disabled=true;image.hidden=true;
        status.textContent=displayedObservation ? "같은 방향의 새 사진이 도착했습니다. 창을 닫고 다시 열어 주세요."
          : "새 촬영 회차가 시작됐습니다. 창을 닫고 다시 열어 주세요.";
      }
    });
    doc.body.append(dialog);
    dialog.addEventListener("close",()=>{if(modal===dialog)close();});dialog.querySelector("[data-close]").onclick=close;
    if(dialog.showModal)dialog.showModal();else dialog.setAttribute("open","");
    try{
      snapshot=await store.refresh?.() ?? snapshot;
      if(!sameRow())throw new Error("신고나 판단이 바뀌었습니다. 목록에서 다시 열어 주세요.");
      displayedCapture=snapshot.dataset==="simulation" ? snapshot.latest_capture : null;
      const read=path=>request(path,{signal});
      const evidence=await decisionEvidence(snapshot,row,read);
      displayedObservation=evidence.observed;
      const {id,version,capture,item}=evidence,requestId=capture?.capture_request_id ?? null;
      const path=`/photos/${encodeURIComponent(id)}`;
      const target={dataset:snapshot.dataset,incidentId:snapshot.incident_id,scenarioId:snapshot.scenario_id,
        contextId:capture?.context_id,roadId:row.road_segment_id,vehicleProfileId:row.vehicle_profile_id,directionObservation:evidence.observed,
        photo:{dataset:snapshot.dataset,shared:true,photoId:id,version,siteId:row.camera_id,roadId:row.road_segment_id,
          captureItem:item,captureContextId:capture?.context_id}};
      const blob=await request(`${path}/content`,{signal,query:{version},responseType:"blob"});
      if(!isCurrent())throw new Error("신고나 판단이 바뀌었습니다.");
      source=URL.createObjectURL(blob);
      image.src=source;
      await image.decode();if(!isCurrent())throw new Error("현재 신고의 근거를 다시 확인하세요.");
      image.hidden=false;
      const [analysis,basis]=await Promise.all([latestAnalysis(evidence,row,read),proof.inspect(target,{incident:true})]);
      if(!isCurrent())throw new Error("촬영 회차가 바뀌었습니다. 창을 닫고 다시 열어 주세요.");
      if(basis.writeError)throw new Error(basis.writeError);
      status.textContent=analysis.needsReuseProof
        ? "공용 서버가 이 방향의 원본과 재사용 사진을 대조한 뒤 판단을 저장합니다."
        : "";
      buttons.disabled=false;
      buttons.onclick=async event=>{
        const decision=event.target.closest("button")?.value;
        if(buttons.disabled || !["passable","impassable"].includes(decision))return;
        buttons.disabled=true;
        if(!isCurrent()){status.textContent="다른 화면에서 판단이 바뀌었습니다. 목록에서 다시 열어 주세요.";return;}
        try{
          await store.refresh?.();
          if(!isCurrent())throw new Error("신고나 촬영 회차가 바뀌었습니다. 창을 닫고 다시 열어 주세요.");
          saving=true;
          await store.save({road_segment_id:row.road_segment_id,vehicle_profile_id:row.vehicle_profile_id,photo_id:id,
            photo_version:version,expected_status_version:basis.status.version,based_on_analysis_result_id:item?.analysis_result_id
              ?? evidence.observed?.analysis_result_id ?? basis.status.analysis_result_id,
            decision,reason:DEFAULT_MANUAL_REASON,observation_scope:"재확인을 요청한 CCTV 사진의 연결 도로 구간",observed_at:new Date().toISOString(),
            expected_judgment_id:row.judgment_id,expected_version:row.version,capture_request_id:requestId,direction_id:row.direction_id});
          if(epoch!==revision)return;
          // 관제 사진창과 같은 반영 알림을 1초 보여 준 뒤 닫는다.
          const toast=dialog.querySelector(".cctv-photo-review-toast");
          toast.textContent="선택이 경로에 반영되었습니다";toast.hidden=false;
          toastTimer=setTimeout(()=>{if(epoch===revision)close();},1000);
        }catch(error){
          saving=false;
          if(epoch===revision){status.textContent=error.message;buttons.disabled=!isCurrent();}
        }
      };
    }catch(error){if(epoch===revision)status.textContent=error.message;}
  }
  return {open,close};
}
