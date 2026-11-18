'use strict';
const fs=require('node:fs'),path=require('node:path');
module.exports=async function({browser,origin,output}){
 const context=await browser.newContext({viewport:{width:1280,height:900},serviceWorkers:'block'}),page=await context.newPage();
 await page.route('**/__review-diagnostic',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html><head><meta charset="utf-8"><script src="/config.js"></script></head><body><h1>PR487 synthetic browser diagnostics</h1></body></html>'}));
 await page.goto(origin+'/__review-diagnostic');
 let results;
 try {results=await page.evaluate(async()=>{
  const checks=[],pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const record=(name,passed,detail)=>{checks.push({name,passed,detail});};
  const execute=async(name,fn)=>{try{await fn();}catch(error){record(name,false,String(error));}};
  const {createCaptureExecutor:createGIS}=await import('/web/js/ui/capture-executor.js');
  const {createCaptureExecutor:create3D}=await import('/scene3d/integrated/capture-executor.js');
  const channelName='firelane-capture-executor';
  await execute('Review6 initial stopped/error and subsequent user stop',async()=>{
   for(const prior of ['stopped','error']){
    const scope={scenarioId:'old-'+prior,executorTabId:'tab-'+prior},opened=[];
    const sender=new BroadcastChannel(channelName);
    const status=state=>({version:1,type:'status',scenario_id:scope.scenarioId,executor_tab_id:scope.executorTabId,instance_id:'old-instance',state});
    sender.addEventListener('message',event=>{if(event.data.type==='probe')sender.postMessage(status(prior));});
    const exec=createGIS({openWindow:(url,name)=>{opened.push({url,name});return {closed:false};}});
    exec.ensure(scope);await pause(450);record('Review6 '+prior+' does not prevent initial opening',opened.length===1,{opens:opened.length,status:exec.getState()});
    sender.postMessage(status('waiting'));await pause(30);sender.postMessage(status('stopped'));await pause(30);exec.ensure(scope);await pause(350);
    record('Review6 '+prior+' user stop remains manual',opened.length===1&&exec.getState().status==='stopped',{opens:opened.length,status:exec.getState()});
    exec.destroy();sender.close();
   }
  });
  await execute('Review5 in-progress window is retained',async()=>{
   const opened=[],scope={scenarioId:'preparing-scenario',executorTabId:'preparing-tab'};
   const exec=createGIS({openWindow:(url,name)=>{opened.push({url,name});return {closed:false};}});
   exec.ensure(scope);await pause(350);exec.reset();exec.ensure(scope);await pause(350);
   record('Review5 resetting route context keeps same preparing window',opened.length===1,{opens:opened.length,status:exec.getState()});exec.destroy();
  });
  await execute('Review4 running scene wins delayed competition',async()=>{
   let delayed=true;const pending=[],controllers=[];
   class DelayedChannel extends BroadcastChannel{postMessage(value){if(delayed)pending.push(()=>super.postMessage(value));else super.postMessage(value);}}
   function make(id){let stops=0,starts=0,executor;const ctx={scenarioId:'race-scenario',executorTabId:'race-tab'};
    const connection={getScenarioId:()=>ctx.scenarioId,getExecutorTabId:()=>ctx.executorTabId,update:s=>executor.update(s),
     async startAutomatic(_context,prepare){await prepare(new AbortController().signal);starts++;executor.update({active:true,status:'waiting'});return {active:true,status:'waiting'};},
     async stop(){stops++;executor.update({active:false,status:'stopped'});return {active:false,status:'stopped'};}};
    executor=create3D({connection,Channel:DelayedChannel,uuid:()=>id,loadScenario:async()=>{}});controllers.push(executor);
    return {executor,get stops(){return stops;},get starts(){return starts;}};
   }
   const running=make('instance-z');running.executor.contextChanged();running.executor.update({active:true,status:'running'});
   const waiting=make('instance-a');await waiting.executor.startFromUrl(location.origin+'/scene3d/integrated/?scenario_id=race-scenario&executor_tab_id=race-tab');
   delayed=false;for(const send of pending.splice(0))send();await pause(600);
   record('Review4 waiting smaller UUID yields to already-running scene',running.stops===0&&waiting.starts===1&&waiting.stops===1,{runningStops:running.stops,waitingStarts:waiting.starts,waitingStops:waiting.stops});
   controllers.forEach(item=>item.dispose());
  });
  await execute('Review4 stale running then waiting messages retain one executor',async()=>{
   let delayed=true;const pending=[],controllers=[];
   class DelayedChannel extends BroadcastChannel{postMessage(value){if(delayed)pending.push(()=>super.postMessage(value));else super.postMessage(value);}}
   function make(id){let stops=0,stopping=false,executor;
    const connection={getScenarioId:()=> 'stale-scenario',getExecutorTabId:()=> 'stale-tab',update:s=>executor.update(s),
     async stop(){if(stopping)return;stopping=true;stops++;executor.update({active:true,status:'stopping'});await Promise.resolve();executor.update({active:false,status:'stopped'});return {active:false,status:'stopped'};}};
    executor=create3D({connection,Channel:DelayedChannel,uuid:()=>id,loadScenario:async()=>{}});controllers.push(executor);executor.contextChanged();return {executor,get stops(){return stops;}};
   }
   const existing=make('instance-z'),next=make('instance-a');
   existing.executor.update({active:true,status:'running'});existing.executor.update({active:true,status:'waiting'});next.executor.update({active:true,status:'waiting'});
   delayed=false;for(const send of pending.splice(0))send();await pause(650);
   record('Review4 delayed running-to-waiting messages do not stop both tabs',existing.stops===1&&next.stops===0,{existingStops:existing.stops,nextStops:next.stops});controllers.forEach(x=>x.dispose());
  });
  await execute('Review1 real browser storage preserves protected and current drafts',async()=>{
   const {bindScenarioSession,scenarioDocument,SCENARIO_STORAGE_KEY}=await import('/scene3d/integrated/scenario-session.js');
   const html=await (await fetch('/scene3d/integrated/')).text(),fingerprint='a'.repeat(64);
   const base={placements:[],virtual_cameras:[],faults:[],environment:{period:'evening',weather:{weather:{mode:'clear'}}},view:{mode:'perspective'},selection:{},panels:{}};
   for(const savedFingerprint of [fingerprint,'b'.repeat(64)]){
    const draft=JSON.stringify(scenarioDocument(base,savedFingerprint));localStorage.setItem(SCENARIO_STORAGE_KEY,draft);sessionStorage.removeItem(SCENARIO_STORAGE_KEY);
    history.replaceState(null,'','/__review-diagnostic?scenario_id=storage-b&executor_tab_id=storage-tab');
    const fixture=document.createElement('div');fixture.innerHTML=new DOMParser().parseFromString(html,'text/html').body.innerHTML;fixture.querySelectorAll('script').forEach(n=>n.remove());document.body.append(fixture);
    let state=structuredClone(base);state.environment.period='day';
    const next=structuredClone(base);next.environment.period='night';
    const ui=bindScenarioSession({root:fixture,fingerprint,getState:()=>structuredClone(state),restoreState:v=>{state=structuredClone(v);},libraryClient:{document:async()=>scenarioDocument(next,fingerprint)}});
    await ui.loadServerScenario('storage-b');ui.flush();ui.dispose();fixture.remove();
    record('Review1 '+(savedFingerprint===fingerprint?'current':'protected-old')+' local draft survives automatic storage',localStorage.getItem(SCENARIO_STORAGE_KEY)===draft&&JSON.parse(sessionStorage.getItem(SCENARIO_STORAGE_KEY)).environment.period==='night',{editorPeriod:JSON.parse(localStorage.getItem(SCENARIO_STORAGE_KEY)).environment.period,capturePeriod:JSON.parse(sessionStorage.getItem(SCENARIO_STORAGE_KEY)).environment.period});
   }
   history.replaceState(null,'','/__review-diagnostic');localStorage.clear();sessionStorage.clear();
  });
  await execute('Review2 failed restore does not relabel current scene',async()=>{
   const {bindCaptureConnection}=await import('/scene3d/integrated/capture-connection.js');
   const {readScenario}=await import('/scene3d/integrated/scenario-session.js');
   const html=await (await fetch('/scene3d/integrated/')).text();
   const fixture=document.createElement('div');fixture.innerHTML=new DOMParser().parseFromString(html,'text/html').body.innerHTML;
   fixture.querySelectorAll('script').forEach(n=>n.remove());document.body.append(fixture);
   const input=name=>fixture.querySelector('#capture-connection-'+name),starts=[];
   input('scenario').value='scene-a';input('tab').value='tab-a';input('expected').value='normal';input('basis').value='Synthetic regression: retained scene A';
   const ui=bindCaptureConnection({root:fixture,getSettings:()=>({}),onStart:async cfg=>{starts.push(cfg);return {active:true,status:'waiting'};},onStop:async()=>({active:false,status:'stopped'})});
   await ui.startAutomatic({scenarioId:'scene-b',executorTabId:'tab-b'},async()=>readScenario(JSON.stringify({format:'firelane.scene3d-scenario',version:1,scene_fingerprint:'old-fingerprint'}),'new-fingerprint'));
   const after=input('scenario').value;input('form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));await pause(30);
   record('Review2 restore failure retains actual scene identity for manual request',after==='scene-a'&&starts.length===1&&starts[0].scenarioId==='scene-a',{after,started:starts.map(x=>({scenarioId:x.scenarioId,executorTabId:x.executorTabId}))});
   await ui.stop();ui.dispose();fixture.remove();
  });
  await execute('Review3 real DOM draft input does not change submitted round identity',async()=>{
   const {createCapturePanel}=await import('/web/js/ui/capture-panel.js');
   const {createCaptureExample}=await import('/web/js/ui/capture-example.js');
   const {createSharedPhotoWidths}=await import('/web/js/demo/shared-photo-widths.js');
   const data=await (await fetch('/web/data/capture-request-example.json')).json(),calls=[],ensured=[];
   const api=createCaptureExample(data),request=async(p,o={})=>{calls.push({path:p,...o});if(p==='/scenarios')return {items:[],next_cursor:null};return api.request(p,o);};
   const store=createSharedPhotoWidths({base:{get:()=>({connection:'online',source:'snapshot',road:null}),subscribe:()=>()=>{},start:async()=>{},stop(){}},request});
   const host=document.createElement('div');document.body.append(host);
   const panel=createCapturePanel({host,photos:{setCaptureScope(){},replaceCapturePhotos(){return true;},refreshSharedPhotos:async()=>{},openSite(){}},roadWidths:store,
    access:{connection:async()=>({mode:'shared',dataset:'simulation',serverSession:true}),cancelAnalyses(){}},
    getCctvs:()=>[...new Set(data.directions.map(item=>item.camera_id))].map(id=>({type:'Feature',properties:{cctv_site_id:id},geometry:{type:'Point',coordinates:[data.destination.lon,data.destination.lat]}})),distance:()=>1,getVehicleProfileId:()=>data.catalog.vehicle_profiles[0].id,
    createExecutor:()=>({ensure:s=>{ensured.push(s);return true;},reset(){},destroy(){},open(){return true;}}),request,loadExample:async()=>structuredClone(data)});
   await pause(100);const field=name=>panel.element.querySelector('[data-capture="'+name+'"]');
   for(const [name,value] of [['scenario',data.scenario_id],['executor',data.executor_tab_id]]){field(name).value=value;field(name).dispatchEvent(new Event('change'));await pause(30);}
   await panel.updateDestination({c:[data.destination.lon,data.destination.lat]});await pause(300);
   field('scenario').focus();field('scenario').value='unfinished-draft';field('scenario').dispatchEvent(new Event('input',{bubbles:true}));
   const deadline=Date.now()+18000;while(calls.filter(x=>x.path==='/capture-requests'&&x.method==='POST').length<2&&Date.now()<deadline)await pause(100);
   const posts=calls.filter(x=>x.path==='/capture-requests'&&x.method==='POST');const last=posts.at(-1),connected=ensured.at(-1);
   record('Review3 second timed round uses submitted ID despite focused input draft',posts.length>=2&&last.body.scenario_id===data.scenario_id&&connected?.scenarioId===last.body.scenario_id&&connected?.executorTabId===last.body.executor_tab_id,{posts:posts.map(x=>({scenario:x.body.scenario_id,tab:x.body.executor_tab_id})),ensured,draft:field('scenario').value});
   panel.destroy();store.stop();host.remove();
  });
  return checks;
 });
 fs.writeFileSync(path.join(output,'browser-module-diagnostics.json'),JSON.stringify({scope:'Actual Chrome DOM and product modules; synthetic scene/server/window inputs; native BroadcastChannel with controlled delay; no AI inference in this phase',results},null,2)+'\n');
 }finally{await context.close();}
 return results;
};
