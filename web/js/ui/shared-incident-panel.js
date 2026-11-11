import {dispatchDefinition,sameDispatch,validIncidentId} from "../shared-incident.js";

// URL은 신고 ID와 데이터셋만 공유한다. 위치·차량·판단은 인증된 서버 응답에서 복원한다.
export function createSharedIncidentPanel({host,store,input,restore,onBound,onSnapshot,onReview,
  browser=globalThis.window,pollMs=5000}){
  const doc=host.ownerDocument;
  host.innerHTML=`<strong>공용 신고</strong><p data-notice role="status"></p>
    <button type="button" data-copy hidden>신고 링크 복사</button>
    <input data-link aria-label="공유할 신고 주소" readonly hidden>
    <button type="button" data-retry hidden>다시 연결</button>
    <button type="button" data-leave hidden>링크에서 나가기</button>
    <div data-review hidden><strong role="alert">관제 판단 다시 확인</strong><ul></ul></div>`;
  const el=key=>host.querySelector(`[data-${key}]`);
  const seed=new URL(browser.location.href);
  let link=seed.searchParams.has("incident") ? {id:seed.searchParams.get("incident"),dataset:seed.searchParams.get("incidentDataset")} : null;
  let wanted=null,bound=null,notice="",generation=0,restoring=false,busy=false,paused=false,disposed=false;
  let retryTimer=null,task=null;
  function owner(id,write=false){
    try{
      if(write)browser.sessionStorage.setItem("firelane.capture-owner.v1",id);
      return browser.sessionStorage.getItem("firelane.capture-owner.v1")===id;
    }catch{return false;}
  }
  function writeUrl(id,dataset){
    const url=new URL(browser.location.href);
    if(id){url.searchParams.set("incident",id);url.searchParams.set("incidentDataset",dataset);}
    else{url.searchParams.delete("incident");url.searchParams.delete("incidentDataset");}
    browser.history.replaceState(browser.history.state,"",url);
  }
  function render(){
    if(disposed)return;
    const s=store.state(),snapshot=s.snapshot;
    host.hidden=input().mode==="local" && !link;
    el("notice").textContent=notice || s.error || (bound && s.online ? "같은 신고 링크에서 위치·차량·관제 판단을 확인할 수 있습니다."
      : busy ? "공용 신고 연결 중…" : "출발지·도착지와 서버 기준 차량을 선택하세요.");
    el("copy").hidden=!bound || !s.online;el("retry").hidden=!(s.error || link && !bound && !busy);
    el("leave").hidden=!link || Boolean(bound);
    const todo=s.online && snapshot?.incident_id===bound ? snapshot.judgments.filter(row=>
      row.status==="needs_review" && row.vehicle_profile_id===snapshot.vehicle_profile_id) : [];
    el("review").hidden=!todo.length;
    const list=el("review").querySelector("ul");
    const key=JSON.stringify(todo.map(r=>[r.judgment_id,r.version]));
    if(list.dataset.key===key)return;
    list.dataset.key=key;
    list.replaceChildren(...todo.map(row=>{
      const li=doc.createElement("li"),button=doc.createElement("button");
      button.type="button";button.textContent=`${row.road_segment_id} · 근거 사진 보고 다시 판단`;
      button.addEventListener("click",()=>{if(store.current(row.road_segment_id)?.judgment_id===row.judgment_id)onReview(row);});
      li.append(button);return li;
    }));
  }
  const unsub=store.subscribe(()=>{render();poll();});
  function unbind(){
    if(bound!==null){bound=null;onBound(null);}
    el("link").hidden=true;el("link").value="";
  }
  async function accept(snapshot,epoch,opening){
    if(disposed || !snapshot || epoch!==generation)return;
    if(opening){
      restoring=true;
      try{await restore(snapshot,()=>epoch===generation && !disposed);}
      finally{restoring=false;}
      if(epoch!==generation || disposed)return;
    }
    const current=input(),definition=dispatchDefinition(current);
    if(current.mode!=="shared" || current.dataset!==snapshot.dataset || !sameDispatch(definition,snapshot))
      throw new Error("서버 신고와 현재 위치·차량이 다릅니다. 다시 연결하세요.");
    wanted=JSON.stringify([current.dataset,definition]);notice="";
    if(bound!==snapshot.incident_id){
      bound=snapshot.incident_id;link=null;writeUrl(bound,snapshot.dataset);
      if(!opening)owner(bound,true);
      onBound(bound);
    }
    onSnapshot(snapshot);render();
  }
  function run(promise,epoch,opening){
    busy=true;render();
    const job=Promise.resolve(promise).then(s=>accept(s,epoch,opening)).catch(cause=>{
      if(disposed || epoch!==generation)return;
      notice=cause.message;
      if(!bound)onBound(null);
    }).finally(()=>{if(epoch===generation){busy=false;task=null;render();}});
    task=job;return job;
  }
  function sync({user=false,force=false}={}){
    if(disposed || restoring)return;
    const args=input();
    if(user && link){link=null;wanted=null;++generation;unbind();store.reset();writeUrl(null);busy=false;task=null;}
    if(link){
      const key=JSON.stringify(["open",link,args.mode,args.dataset]);
      if(wanted===key && !force)return task;
      wanted=key;const epoch=++generation;busy=false;unbind();store.reset();
      if(!validIncidentId(link.id)){notice="올바른 신고 링크가 아닙니다.";render();return;}
      if(args.mode!=="shared" || !args.dataset || link.dataset && args.dataset!==link.dataset){
        notice=link.dataset ? `이 신고를 열려면 공용 서버의 ${link.dataset} 데이터셋에 연결하세요.` : "공용 서버 데이터셋에 연결하세요.";
        render();return;
      }
      // 새 창은 opener의 sessionStorage 사본도 받을 수 있다. 원래 탭을 실제로 복원한 경우에만 촬영을 이어 간다.
      const navigation=browser.performance?.getEntriesByType?.("navigation")?.[0]?.type;
      const resumeOwner=owner(link.id) && ["reload","back_forward"].includes(navigation);
      notice="";return run(store.open(link.id,args.dataset,{observer:!resumeOwner}),epoch,true);
    }
    const def=dispatchDefinition(args),ready=args.mode==="shared" && ["real","simulation"].includes(args.dataset) && !args.example && !def.error;
    const key=JSON.stringify([args.dataset,ready ? def : [args.mode,args.example,def.error]]);
    if(wanted===key){
      if(force && store.state().binding && !task)return run(store.refresh(),generation,false);
      return task;
    }
    wanted=key;const epoch=++generation;unbind();busy=false;task=null;store.reset();writeUrl(null);
    if(!ready){notice=def.error || "공용 신고 서버 연결을 확인하세요.";render();return;}
    notice="";return run(store.create(args.dataset,def),epoch,false);
  }
  function poll(){
    if(disposed || paused || !store.state().binding){
      browser.clearTimeout(retryTimer);
      retryTimer=null;
      return;
    }
    if(retryTimer!==null)return;
    retryTimer=browser.setTimeout(async()=>{
      retryTimer=null;
      if(!task && !doc.hidden)await sync({force:true});
      poll();
    },pollMs);
  }
  const onFocus=()=>{if(!paused && !doc.hidden && store.state().binding && !task)void sync({force:true});};
  browser.addEventListener("focus",onFocus);doc.addEventListener("visibilitychange",onFocus);
  el("copy").onclick=async()=>{
    if(!bound)return;
    const url=new URL(browser.location.href);url.search="";url.hash="";
    url.searchParams.set("incident",bound);url.searchParams.set("incidentDataset",store.state().snapshot.dataset);
    try{await browser.navigator.clipboard.writeText(url.href);notice="신고 링크를 복사했습니다.";render();}
    catch{const field=el("link");field.hidden=false;field.value=url.href;field.select();notice="선택된 신고 주소를 복사하세요.";render();}
  };
  el("retry").onclick=()=>void sync({force:true});el("leave").onclick=()=>void sync({user:true});
  poll();render();
  return {sync,hasPendingLink:()=>Boolean(link),restoreDataset:()=>link?.dataset ?? null,restoring:()=>restoring,
    boundId:()=>store.state().online ? bound : null,
    pause(){paused=true;++generation;busy=false;task=null;store.cancelRefresh?.();poll();},
    resume(){paused=false;onFocus();poll();},
    destroy(){disposed=true;++generation;poll();unsub();store.reset();
      browser.removeEventListener("focus",onFocus);doc.removeEventListener("visibilitychange",onFocus);}
  };
}
