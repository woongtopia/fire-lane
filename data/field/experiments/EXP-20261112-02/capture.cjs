// EXP02: reuse EXP09's camera picker, capture API, and scenario export flow.
// Run only after preregistration; no inference, scene mutation, or runtime override.
'use strict';
const fs=require('node:fs');
const path=require('node:path');
const cp=require('node:child_process');
const crypto=require('node:crypto');
const assert=require('node:assert/strict');
const BASE_COMMIT='0f686e9d7483c8b5ad669637595a43e3e72e4b8d';
const CASES=Object.freeze([{gctv:3,direction:1},{gctv:4,direction:4}]);
const SOURCES=[
  'scene3d/vehicles/playground/main.js','scene3d/vehicles/playground/view.js',
  'scene3d/gis/daylight.js','scene3d/gis/surface-materials.js','scene3d/gis/roadside-walls.js',
  'scene3d/lighting/time-of-day.js','scene3d/lighting/capture-contract.js',
  'scene3d/cctv/capture-frame.js','scene3d/cctv/capture-client.js',
];
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
function readArgs(argv){
  const result={};
  const allowed=new Set(['repo','base-url','phase','output-root','playwright-module','chrome']);
  for(let i=0;i<argv.length;i+=2){
    const key=argv[i]?.replace(/^--/,'');
    assert(argv[i]?.startsWith('--')&&allowed.has(key)&&argv[i+1]&&!argv[i+1].startsWith('--'),'Expected named option and value');
    assert(!Object.hasOwn(result,key),'Duplicate option: '+key);result[key]=argv[i+1];
  }
  for(const key of ['repo','base-url','phase','output-root'])assert(result[key],'Missing --'+key);
  assert(['walls','no-walls'].includes(result.phase),'phase must be walls or no-walls');
  const url=new URL(result['base-url']);
  assert(url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname)&&!url.username&&!url.password&&!url.search&&!url.hash,'Loopback HTTP base URL required');
  assert(url.pathname==='/'||url.pathname==='','Base URL must not contain a path');
  assert(path.isAbsolute(result.repo)&&path.isAbsolute(result['output-root']),'Absolute repo/output paths required');
  return result;
}
function expectedServedMain(bytes,phase){
  const original=bytes.toString('utf8'),token='roadsideWalls:integrated,';
  assert.equal(original.split(token).length,2,'Expected exactly one original wall option');
  return phase==='walls'?bytes:Buffer.from(original.replace(token,'roadsideWalls:false,'),'utf8');
}
function validateCapture(sidecar,item,phase){
  const m=sidecar.metadata;
  assert.equal(sidecar.schema,'firelane.local-cctv-capture.v2');
  assert.equal(sidecar.gctv_number,item.gctv);
  assert.equal(sidecar.width,1920);assert.equal(sidecar.height,1080);
  assert.equal(m.camera.gctv_number,item.gctv);assert.equal(m.camera.direction_number,item.direction);
  assert.equal(m.camera.config.height_m,5);assert.equal(m.camera.config.tilt_deg,20);
  assert.equal(m.camera.config.horizontal_fov_deg,60);assert.equal(m.camera.config.aspect_ratio,16/9);
  assert.equal(m.image.width,1920);assert.equal(m.image.height,1080);assert.equal(m.image.overlays,'NONE');
  assert.equal(m.lighting.time_of_day.period,'day');assert.equal(m.lighting.time_of_day.shadow.enabled,true);
  assert.equal(m.weather.mode,'clear');assert.equal(m.weather.strength,0);assert.equal(m.weather.phase_s,0);
  assert.equal(m.fault_simulation.mode,'normal');assert.deepEqual(m.placement_snapshot.placements,[]);
  assert.equal(m.scene.appearance_mode,'realistic');
  assert.equal(m.scene.appearance_revision,'weathered-road-v3-gis-surface');
  if(phase==='walls'){
    const w=m.scene.roadside_walls;
    assert.equal(w.revision,'roadside-walls-v4');assert.equal(w.surface.revision,'red-brick-v1');
    assert.equal(w.height_m,10);assert.equal(w.road_width_lt_m,6);
  }else assert.equal(m.scene.roadside_walls,null);
  assert.equal(sidecar.road_mask.label_space,'firelane.visible-road.binary.v2');
  assert.deepEqual(sidecar.road_mask.labels,{nonroad:0,road:255});
  assert.equal(sidecar.road_mask.width,1920);assert.equal(sidecar.road_mask.height,1080);
  assert.equal(sidecar.road_mask.paired_image_sha256,sidecar.image_sha256);
  assert.equal(m.validation.ai_analysis,'NOT_RUN');
  return true;
}
function roadReference(repo,metadata){
  const prefix=metadata.camera.site_id+':',direction=metadata.camera.direction_id;
  assert(direction.startsWith(prefix),'Direction must identify its registered site');
  const roadId=direction.slice(prefix.length,direction.lastIndexOf(':'));
  const sources=[];let selected;
  for(const file of ['scene3d/gis/generated/site.json','scene3d/gis/generated/expansion.json']){
    const bytes=fs.readFileSync(path.join(repo,file));
    const matches=JSON.parse(bytes).roads.filter(r=>r.id===roadId);assert(matches.length<=1,'Duplicate road ID');
    if(!matches.length)continue;
    const r=matches[0],value={road_id:r.id,seg_id:r.seg_id,reference_width_m:r.source_properties.width_min_m,
      display_width_m:r.width_display.width_m,width_status:r.width_display.status,field_verified:r.width_display.field_verified};
    assert(Number.isFinite(value.reference_width_m)&&value.reference_width_m>0,'Missing GIS reference width');
    assert.equal(value.reference_width_m,value.display_width_m,'GIS and displayed width differ');
    if(selected)assert.deepEqual(value,selected,'Base/expanded GIS reference mismatch');selected=value;
    sources.push({path:path.join(repo,file),sha256:sha(bytes),source_field:'roads[].source_properties.width_min_m',source_path:r.source_path});
  }
  assert(selected,'Camera direction road was not found');
  return {...selected,basis:'GIS_DERIVED_MIN_WIDTH_NOT_FIELD_MEASURED',sources};
}
async function capture(args){
  const repo=path.resolve(args.repo),root=path.resolve(args['output-root']),phase=args.phase;
  assert(fs.existsSync(path.join(root,'inputs.md')),'Preregistration inputs.md must exist');
  const config=JSON.parse(fs.readFileSync(path.join(root,'config.json'),'utf8'));
  assert.equal(config.experiment_id,'EXP-20261112-02');
  assert.equal(path.resolve(config.snapshot_repo),repo);assert.equal(config.snapshot_commit,BASE_COMMIT);
  assert.deepEqual(config.cases.map(({gctv,direction})=>({gctv,direction})),CASES);
  assert.equal(Number(new URL(args['base-url']).port),config.phases.find(p=>p.id===phase)?.port);
  assert.equal(cp.execFileSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8'}).trim(),BASE_COMMIT,'Snapshot HEAD differs');
  const folder=path.join(root,phase);fs.mkdirSync(folder); // Existing attempts must not be overwritten.
  const report={schema:'firelane-exp440-capture-v1',phase,status:'RUNNING',started_at:new Date().toISOString(),
    base_commit:BASE_COMMIT,repo,base_url:args['base-url'],viewport:{width:1440,height:1000},
    cases:[],events:[],source_hashes:{},expected_cases:CASES,
    scope:'Existing product picker and local capture API; HTTP main.js wall-option substitution only; no AI'};
  const save=()=>fs.writeFileSync(path.join(folder,'browser-results.json'),JSON.stringify(report,null,2)+'\n');
  let browser;
  try{
    save();
    for(const file of SOURCES){
      const bytes=fs.readFileSync(path.join(repo,file));
      const original=cp.execFileSync('git',['show',BASE_COMMIT+':'+file],{cwd:repo,maxBuffer:10*1024*1024});
      // Git's text checkout can normalize LF to CRLF, but local source must match the committed text.
      assert.equal(bytes.toString('utf8').replace(/\r\n/g,'\n'),original.toString('utf8').replace(/\r\n/g,'\n'),'Modified snapshot source: '+file);
      report.source_hashes[file]=sha(bytes);
      if(config.source_sha256[file])assert.equal(report.source_hashes[file],config.source_sha256[file],'Preregistered source SHA mismatch: '+file);
      const target=path.join(folder,'source',file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,bytes);
    }
    const playwright=require(args['playwright-module']||'playwright');
    browser=await playwright.chromium.launch({executablePath:args.chrome||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
    report.browser=await browser.version();report.runner='Playwright with installed Chrome';save();
    // A new context has no saved localStorage scene, vehicles, or fault state.
    const context=await browser.newContext({viewport:report.viewport,deviceScaleFactor:1,acceptDownloads:true});
    const mainURL=new URL('/scene3d/vehicles/playground/main.js',args['base-url']).href;
    const served=await context.request.get(mainURL);assert.equal(served.status(),200);
    const servedBytes=await served.body();
    assert.deepEqual(servedBytes,expectedServedMain(fs.readFileSync(path.join(repo,SOURCES[0])),phase),'Served main.js is not the registered wall condition');
    fs.writeFileSync(path.join(folder,'served-main.js'),servedBytes);report.served_main_sha256=sha(servedBytes);save();
    const page=await context.newPage();
    page.on('pageerror',e=>{report.events.push({kind:'pageerror',text:e.message});save();});
    page.on('console',m=>{if(['error','warning'].includes(m.type())){report.events.push({kind:m.type(),text:m.text()});save();}});
    page.on('response',r=>{if(r.status()>=400){report.events.push({kind:'http',url:r.url(),status:r.status()});save();}});
    await page.goto(new URL('/scene3d/integrated/',args['base-url']).href,{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>{const e=document.querySelector('#camera-search');return e&&!e.disabled;},{},{timeout:90000});
    await page.locator('#tool-environment').click();
    await page.locator('#time-day').click();await page.locator('#weather-mode').selectOption('clear');
    // The precipitation animation control is disabled in clear weather; phase is asserted as zero below.
    if(await page.locator('#weather-animate').isEnabled())await page.locator('#weather-animate').uncheck();
    await page.locator('#tool-environment').click();
    for(const item of CASES){
      const number=item.gctv,direction=item.direction,camera='GCTV'+number+'-'+direction;
      await page.locator('#camera-search').fill('GCTV '+number);await page.locator('#camera-search-submit').click();
      const button=page.locator('#camera-results button').filter({hasText:new RegExp('^GCTV\\s*'+number+'\\s*·')});
      assert.equal(await button.count(),1,'Camera search must return exactly one registered site');
      await button.click();await page.locator('#camera-directions button[data-direction-index="'+(direction-1)+'"]').click();
      await page.waitForFunction(()=>!document.querySelector('#capture-cctv').disabled);
      const [response]=await Promise.all([
        page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/scene3d/captures',{timeout:60000}),
        page.locator('#capture-cctv').click(),
      ]);
      const result=await response.json();assert.equal(response.status(),201,JSON.stringify(result));
      await page.waitForFunction(()=>document.querySelector('#capture-status').dataset.state!=='loading');
      const message=await page.locator('#capture-status').innerText();assert(message.includes('저장 완료'),message);
      assert.match(result.filename,new RegExp('^'+camera+'_[0-9]{4,}\\.png$'));
      assert.equal(result.relative_path,'GCTV'+number+'/'+result.filename);
      assert.equal(result.metadata_filename,result.filename.replace(/\.png$/,'.json'));
      assert.equal(result.road_mask.filename,result.filename.replace(/\.png$/,'_road_mask.png'));
      const source=path.join(result.directory,result.relative_path),destination=path.join(folder,'original','GCTV'+number);
      fs.mkdirSync(destination,{recursive:true});
      const files={};
      for(const [key,file] of Object.entries({image:result.filename,ground_truth:result.road_mask.filename,sidecar:result.metadata_filename})){
        const bytes=fs.readFileSync(path.join(path.dirname(source),file)),target=path.join(destination,file);
        fs.writeFileSync(target,bytes,{flag:'wx'});files[key]={path:target,sha256:sha(bytes)};
      }
      const sidecar=JSON.parse(fs.readFileSync(files.sidecar.path,'utf8'));
      validateCapture(sidecar,item,phase);
      assert.equal(files.image.sha256,sidecar.image_sha256);assert.equal(files.image.sha256,result.image_sha256);
      assert.equal(files.ground_truth.sha256,sidecar.road_mask.sha256);assert.equal(files.ground_truth.sha256,result.road_mask.sha256);
      await page.screenshot({path:path.join(folder,camera+'-screen.png')});
      const road_reference=roadReference(repo,sidecar.metadata);
      report.cases.push({...item,camera,status:'SAVED',capture_message:message,saved:result,local_sidecar:files.sidecar.path,files,
        road_id:road_reference.road_id,seg_id:road_reference.seg_id,reference_width_m:road_reference.reference_width_m,road_reference});save();
      console.log(JSON.stringify({phase,camera,status:'SAVED',sidecar:files.sidecar.path}));
    }
    await page.locator('#tool-scenario').click();
    const details=page.locator('.scenario-connection');
    if((await details.getAttribute('open'))===null)await details.locator('summary').click();
    const [download]=await Promise.all([page.waitForEvent('download'),page.locator('#scenario-export').click()]);
    await download.saveAs(path.join(folder,'scenario.json'));
    for(const file of SOURCES)assert.equal(sha(fs.readFileSync(path.join(repo,file))),report.source_hashes[file],'Snapshot changed during capture: '+file);
    const after=await context.request.get(mainURL);assert.equal(after.status(),200);assert.equal(sha(await after.body()),report.served_main_sha256,'Served main.js changed during capture');
    assert.equal(report.events.filter(e=>e.kind==='pageerror').length,0,'Unexpected page errors');
    report.status='PASSED';report.finished_at=new Date().toISOString();save();await context.close();
  }catch(error){
    report.status='FAILED';report.finished_at=new Date().toISOString();report.failure={name:error.name,message:error.message,stack:error.stack};save();throw error;
  }finally{if(browser)await browser.close();}
}
module.exports={readArgs,expectedServedMain,validateCapture,roadReference,CASES};
if(require.main===module)capture(readArgs(process.argv.slice(2))).catch(error=>{console.error(error.stack||error);process.exitCode=1;});
