// #346 v4: initial/imported scene may have no camera selected; require an enabled capture button only after selection.
// v2 classification remains limited to URL-attributed expected local 404s.
// Original UI import/export and actual renderer; screenshot/capture checks unchanged.
// Run only after EXP05 preregistration. No API mocks, source overrides or AI.
'use strict';
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const crypto=require('node:crypto'),assert=require('node:assert/strict');
const COMMIT='1c20c7f729f8445886e8a31bc1c7029dc57492e1';
const SCENES=['normal','road56-blocked','road54-blocked'];
const CAMERAS=[
 {gctv:4,direction:3,road_id:'DM-193325-283628-1GLE',site_id:'gis-cctv-site-56',direction_id:'gis-cctv-site-56:DM-193325-283628-1GLE:south'},
 {gctv:3,direction:2,road_id:'DM-193327-283490-U9HZ',site_id:'gis-cctv-site-54',direction_id:'gis-cctv-site-54:DM-193327-283490-U9HZ:east'},
];
const SOURCES=[
 'scene3d/integrated/index.html','scene3d/integrated/scenario-session.js','scene3d/integrated/camera-picker.js',
 'scene3d/vehicles/playground/main.js','scene3d/vehicles/playground/view.js','scene3d/vehicles/playground/state.js',
 'scene3d/vehicles/playground/model-layer.js','scene3d/vehicles/catalog.js','scene3d/gis/daylight.js',
 'scene3d/gis/surface-materials.js','scene3d/gis/roadside-walls.js','scene3d/gis/roadview-materials.js',
 'scene3d/lighting/time-of-day.js','scene3d/lighting/capture-contract.js',
 'scene3d/cctv/capture-frame.js','scene3d/cctv/capture-client.js','scene3d/cctv/road-directions.js','scene3d/cctv/capture-mode.js',
];
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const readJson=file=>JSON.parse(fs.readFileSync(file,'utf8'));
function parse(argv){
 const o={},keys=new Set(['repo','base-url','mode','plan','output-root','input-root','playwright-module','chrome']);
 for(let i=0;i<argv.length;i+=2){const k=argv[i]?.replace(/^--/,'');
  assert(argv[i]?.startsWith('--')&&keys.has(k)&&argv[i+1]&&!argv[i+1].startsWith('--'),'Named argument/value required');
  assert(!Object.hasOwn(o,k),'Duplicate argument '+k);o[k]=argv[i+1];}
 for(const k of ['repo','base-url','mode','plan','output-root'])assert(o[k],'Missing --'+k);
 assert(['baseline','capture'].includes(o.mode),'mode must be baseline or capture');
 if(o.mode==='capture')assert(o['input-root'],'Capture needs prepared scenario input root');
 for(const k of ['repo','plan','output-root',...(o['input-root']?['input-root']:[])])assert(path.isAbsolute(o[k]),k+' must be absolute');
 const u=new URL(o['base-url']);assert.equal(u.protocol,'http:');assert(['127.0.0.1','localhost','[::1]'].includes(u.hostname));
 assert(!u.username&&!u.password&&!u.search&&!u.hash&&u.pathname==='/','Loopback origin only');return o;
}
function validateScenario(doc,expected){
 assert.equal(doc.format,'firelane.scene3d-scenario');assert.equal(doc.version,1);
 assert.equal(doc.environment.period,'day');assert.equal(doc.environment.appearance,'realistic');
 assert.equal(doc.environment.weather.weather.mode,'clear');assert.equal(doc.environment.weather.weather.strength,0);
 assert.equal(doc.environment.weather.weather.phase_s,0);assert.deepEqual(doc.virtual_cameras,[]);
 assert(doc.faults.every(f=>f.mode==='normal'),'Fault conditions must be normal');
 if(expected)for(const key of ['scene_fingerprint','placements','virtual_cameras','environment','faults'])assert.deepEqual(doc[key],expected[key],'Imported/exported scene mismatch: '+key);
}
function validateCapture(sc,cam,doc){
 const m=sc.metadata;assert.equal(sc.schema,'firelane.local-cctv-capture.v2');
 assert.equal(sc.width,1920);assert.equal(sc.height,1080);assert.equal(sc.gctv_number,cam.gctv);
 for(const [key,value] of Object.entries({gctv_number:cam.gctv,direction_number:cam.direction,site_id:cam.site_id,direction_id:cam.direction_id}))assert.equal(m.camera[key],value,'Wrong camera '+key);
 assert.equal(m.image.width,1920);assert.equal(m.image.height,1080);assert.equal(m.image.overlays,'NONE');
 assert.equal(m.camera.config.height_m,5);assert.equal(m.camera.config.tilt_deg,20);
 assert.equal(m.camera.config.horizontal_fov_deg,60);assert.equal(m.camera.config.aspect_ratio,16/9);
 assert.deepEqual(m.placement_snapshot.placements,doc.placements,'Rendered capture placement snapshot differs');
 assert.equal(m.lighting.time_of_day.period,'day');assert.equal(m.lighting.time_of_day.shadow.enabled,true);
 assert.equal(m.weather.mode,'clear');assert.equal(m.weather.strength,0);assert.equal(m.weather.phase_s,0);
 assert.equal(m.fault_simulation.mode,'normal');assert.equal(m.scene.appearance_mode,'realistic');
 assert.equal(m.scene.roadside_walls.revision,'roadside-walls-v4');assert.equal(m.scene.roadside_walls.surface.revision,'red-brick-v1');
 assert.equal(m.scene.roadside_walls.height_m,10);assert.equal(m.scene.roadside_walls.road_width_lt_m,6);
 assert.equal(sc.road_mask.label_space,'firelane.visible-road.binary.v2');assert.deepEqual(sc.road_mask.labels,{nonroad:0,road:255});
 assert.equal(sc.road_mask.width,1920);assert.equal(sc.road_mask.height,1080);
 assert.equal(sc.road_mask.paired_image_sha256,sc.image_sha256);
 assert.equal(m.road_mask.real_world_ground_truth,false);assert.equal(m.road_mask.basis,'DISPLAYED_SCENE_GEOMETRY');
 assert.equal(m.validation.ai_analysis,'NOT_RUN');assert.equal(m.validation.passability,null);
}
function classifyEvent(event,base){
 if(!['http','error'].includes(event.kind))return null;
 const raw=event.kind==='http'?event.url:event.location?.url;if(!raw)return null;
 let url;try{url=new URL(raw);}catch{return null;}
 if(url.origin!==new URL(base).origin || url.search || url.hash)return null;
 const is404=event.kind==='http'?event.status===404:/^Failed to load resource: the server responded with a status of 404(?:\s|$)/.test(event.text);
 if(!is404)return null;
 if(url.pathname==='/scene3d/deployment.json')return 'EXPECTED_LOCAL_FILES_FALLBACK: original capture-mode.js readCaptureMode returns local-files on exactly HTTP 404';
 if(url.pathname==='/favicon.ico')return 'EXPECTED_MISSING_OPTIONAL_FAVICON: exact URL and 404 confirmed; not a scene/capture asset';
 return null;
}
async function scenarioPanel(page){
 if((await page.locator('#tool-scenario').getAttribute('aria-expanded'))!=='true')await page.locator('#tool-scenario').click();
 const details=page.locator('.scenario-connection');
 if((await details.getAttribute('open'))===null)await details.locator('summary').click();
}
async function waitCaptureReady(page,{requireSelection=false}={}){
 await page.waitForFunction(requireSelection=>{
  const status=document.querySelector('#capture-status'),button=document.querySelector('#capture-cctv');
  if(status?.dataset.state==='error')throw new Error(status.textContent);
  return status?.dataset.state==='ready'&&status.textContent.includes('저장 위치')&&(!requireSelection||(button&&!button.disabled));
 },requireSelection, {timeout:30000});
}
async function exportScenario(page,file){
 await scenarioPanel(page);
 assert(!fs.existsSync(file),'Export path already exists');
 const [download]=await Promise.all([page.waitForEvent('download'),page.locator('#scenario-export').click()]);
 await download.saveAs(file);
 if((await page.locator('#tool-scenario').getAttribute('aria-expanded'))==='true')await page.locator('#tool-scenario').click();
 return readJson(file);
}
async function run(o){
 const repo=path.resolve(o.repo),out=path.resolve(o['output-root']),planPath=path.resolve(o.plan);
 const plan=readJson(planPath);assert.equal(plan.snapshot_commit??plan.base_commit,COMMIT,'Preregistered snapshot commit differs');
 assert.deepEqual(plan.cameras.map(({gctv,direction,road_id})=>({gctv,direction,road_id})),CAMERAS.map(({gctv,direction,road_id})=>({gctv,direction,road_id})),'Camera plan differs');
 assert(fs.existsSync(path.join(path.dirname(planPath),'inputs.md')),'Preregistered inputs.md missing');
 assert.equal(cp.execFileSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8'}).trim(),COMMIT);
 assert(!fs.existsSync(out),'Use a fresh output directory, never overwrite evidence');fs.mkdirSync(out,{recursive:true});
 const report={schema:'firelane-346-real-render-capture-v4',status:'RUNNING',mode:o.mode,started_at:new Date().toISOString(),
  repo,base_commit:COMMIT,base_url:o['base-url'],plan_path:planPath,plan_sha256:sha(fs.readFileSync(planPath)),
  harness_path:__filename,harness_sha256:sha(fs.readFileSync(__filename)),source_hashes:{},served_sources:[],
  captures:[],scenes:[],events:[],expected_events:[],unexpected_errors:[],ai_model_forwards:0,api_mocked:false,source_overrides:false,
  scope:'Actual original 3D renderer/UI; synthetic scenario geometry and virtual PNG; not actual CCTV, AI inference, API/DB scenario registration or end-to-end route verification'};
 const save=()=>fs.writeFileSync(path.join(out,'browser-results.json'),JSON.stringify(report,null,2)+'\n');
 let browser,currentPage;
 try{
  save();const originals=new Map();
  for(const file of SOURCES){
   const bytes=fs.readFileSync(path.join(repo,file));const committed=cp.execFileSync('git',['show',COMMIT+':'+file],{cwd:repo,maxBuffer:20*1024*1024});
   assert.equal(bytes.toString('utf8').replace(/\r\n/g,'\n'),committed.toString('utf8').replace(/\r\n/g,'\n'),'Modified snapshot source '+file);
   report.source_hashes[file]=sha(bytes);originals.set(file,bytes);
  }
  const pw=require(o['playwright-module']||process.env.FIRELANE_PLAYWRIGHT_MODULE||'playwright');
  browser=await pw.chromium.launch({executablePath:o.chrome||process.env.FIRELANE_CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
  report.browser=browser.version();
  const verifyContext=await browser.newContext();
  for(const [file,bytes] of originals){const r=await verifyContext.request.get(new URL('/'+file,o['base-url']).href);
   assert.equal(r.status(),200,'Missing served source '+file);assert.deepEqual(await r.body(),bytes,'HTTP overrides forbidden: '+file);
   const target=path.join(out,'source',file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,bytes,{flag:'wx'});
   report.served_sources.push({path:file,sha256:sha(bytes)});
  }
  await verifyContext.close();save();
  const sceneIds=o.mode==='baseline'?['baseline']:SCENES;
  for(const id of sceneIds){
   const folder=id==='baseline'?out:path.join(out,id);if(id!=='baseline')fs.mkdirSync(folder);
   const context=await browser.newContext({viewport:{width:1440,height:1000},deviceScaleFactor:1,acceptDownloads:true,serviceWorkers:'block'});
   const page=await context.newPage();currentPage=page;page.setDefaultTimeout(30000);
   page.on('pageerror',e=>{report.events.push({scene:id,kind:'pageerror',text:e.message});save();});
   page.on('console',m=>{if(['error','warning'].includes(m.type())){report.events.push({scene:id,kind:m.type(),text:m.text(),location:m.location()});save();}});
   page.on('requestfailed',r=>{report.events.push({scene:id,kind:'network',url:r.url(),error:r.failure()?.errorText});save();});
   page.on('response',r=>{if(r.status()>=400){report.events.push({scene:id,kind:'http',url:r.url(),status:r.status()});save();}});
   await page.goto(new URL('/scene3d/integrated/',o['base-url']).href,{waitUntil:'domcontentloaded'});
   await page.waitForFunction(()=>document.querySelector('#camera-search')&&!document.querySelector('#camera-search').disabled,{}, {timeout:90000});
   await waitCaptureReady(page);
   let doc,inputHash=null,inputPath=null;
   if(o.mode==='baseline'){
    doc=await exportScenario(page,path.join(folder,'scenario.json'));validateScenario(doc);assert.deepEqual(doc.placements,[]);
    await page.screenshot({path:path.join(folder,'baseline-screen.png')});
   }else{
    inputPath=path.join(o['input-root'],id,'scenario.json');const expected=readJson(inputPath);inputHash=sha(fs.readFileSync(inputPath));validateScenario(expected);
    fs.writeFileSync(path.join(folder,'input-scenario.json'),fs.readFileSync(inputPath),{flag:'wx'});
    await scenarioPanel(page);
    const [chooser]=await Promise.all([page.waitForEvent('filechooser'),page.locator('#scenario-import').click()]);await chooser.setFiles(inputPath);
    await page.waitForFunction(expected=>{const status=document.querySelector('#scenario-status');if(status.dataset.state==='error')throw new Error(status.textContent);
     const text=localStorage.getItem('firelane.scene3d.scenario.v1');return text&&!document.querySelector('#scenario-export').disabled&&JSON.stringify(JSON.parse(text).placements)===JSON.stringify(expected);},expected.placements);
    await waitCaptureReady(page);
    doc=await exportScenario(page,path.join(folder,'scenario.json'));validateScenario(doc,expected);
    for(const cam of CAMERAS){
     const label='GCTV'+cam.gctv+'-'+cam.direction;
     await page.locator('#camera-search').fill('GCTV '+cam.gctv);await page.locator('#camera-search-submit').click();
     const button=page.locator('#camera-results button').filter({hasText:new RegExp('^GCTV\\s*'+cam.gctv+'\\s*·')});assert.equal(await button.count(),1);
     await button.click();await page.locator('#camera-directions button[data-direction-index="'+(cam.direction-1)+'"]').click();
     await waitCaptureReady(page,{requireSelection:true});
     const [response]=await Promise.all([page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/scene3d/captures',{timeout:60000}),page.locator('#capture-cctv').click()]);
     const result=await response.json();assert.equal(response.status(),201,JSON.stringify(result));
     await page.waitForFunction(()=>document.querySelector('#capture-status').dataset.state!=='loading');
     const message=await page.locator('#capture-status').innerText();assert(message.includes('저장 완료'),message);
     assert.match(result.filename,new RegExp('^'+label+'_[0-9]{4,}\\.png$'));
     assert.equal(result.relative_path,'GCTV'+cam.gctv+'/'+result.filename);
     const raw=path.dirname(path.join(result.directory,result.relative_path)),dest=path.join(folder,label);fs.mkdirSync(dest);
     const files={};
     for(const [kind,name] of Object.entries({image:result.filename,road_mask:result.road_mask.filename,sidecar:result.metadata_filename})){
      assert.equal(path.basename(name),name,'Capture filename must be a basename');const bytes=fs.readFileSync(path.join(raw,name)),file=path.join(dest,name);
      fs.writeFileSync(file,bytes,{flag:'wx'});files[kind]={path:file,sha256:sha(bytes)};
     }
     const sidecar=readJson(files.sidecar.path);validateCapture(sidecar,cam,doc);
     assert.equal(files.image.sha256,sidecar.image_sha256);assert.equal(files.image.sha256,result.image_sha256);
     assert.equal(files.road_mask.sha256,sidecar.road_mask.sha256);assert.equal(files.road_mask.sha256,result.road_mask.sha256);
     await page.screenshot({path:path.join(dest,'screen.png')});
     const selected=await exportScenario(page,path.join(dest,'scenario-at-capture.json'));validateScenario(selected,doc);assert.equal(selected.selection.direction_id,cam.direction_id);
     report.captures.push({scene:id,camera:label,...cam,status:'SAVED',message,files,capture_response:result,scenario_at_capture:path.join(dest,'scenario-at-capture.json')});save();
     console.log(JSON.stringify({scene:id,camera:label,status:'SAVED',sidecar:files.sidecar.path}));
    }
    assert.equal(sha(fs.readFileSync(inputPath)),inputHash,'Input changed during capture');
   }
   report.scenes.push({id,status:'EXPORTED',input_path:inputPath,input_sha256:inputHash,scenario_path:path.join(folder,'scenario.json'),scenario_sha256:sha(fs.readFileSync(path.join(folder,'scenario.json'))),placements:doc.placements});save();
   await context.close();currentPage=null;
  }
  for(const file of SOURCES)assert.equal(sha(fs.readFileSync(path.join(repo,file))),report.source_hashes[file],'Product source changed '+file);
  assert.equal(sha(fs.readFileSync(planPath)),report.plan_sha256,'Plan changed');assert.equal(sha(fs.readFileSync(__filename)),report.harness_sha256,'Harness changed');
  assert.equal(report.captures.length,o.mode==='capture'?6:0);
  for(const event of report.events){
   const reason=classifyEvent(event,o['base-url']);
   if(reason)report.expected_events.push({...event,classification:reason});
   else if(['pageerror','error','http','network'].includes(event.kind))report.unexpected_errors.push(event);
  }
  assert.equal(report.unexpected_errors.length,0,'Unexpected browser/network errors: inspect unexpected_errors');
  report.status='PASSED';report.finished_at=new Date().toISOString();report.product_sources_unchanged=true;save();
 }catch(error){report.status='FAILED';report.finished_at=new Date().toISOString();report.failure={name:error.name,message:error.message,stack:error.stack};
  if(currentPage)await currentPage.screenshot({path:path.join(out,'failure-screen.png')}).catch(()=>{});save();throw error;
 }finally{if(browser)await browser.close();}
}
module.exports={parse,validateScenario,validateCapture,classifyEvent,SCENES,CAMERAS,SOURCES};
if(require.main===module)run(parse(process.argv.slice(2))).catch(e=>{console.error(e.stack||e);process.exitCode=1;});
