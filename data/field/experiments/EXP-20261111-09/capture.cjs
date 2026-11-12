const {chromium}=require('playwright');const fs=require('node:fs');const path=require('node:path');const cp=require('node:child_process');const crypto=require('node:crypto');
const repo='C:/Users/aica_/fire-lane';const root=repo+'/data/field/experiments/EXP-20261111-09';const phase=process.argv[2];const condition=JSON.parse(fs.readFileSync(path.join(root,'conditions.json'),'utf8')).find(c=>c.id===phase);if(!condition)throw new Error('registered phase required');
const folder=path.join(root,phase);fs.mkdirSync(folder);fs.mkdirSync(path.join(folder,'source'));
const sources=['scene3d/vehicles/playground/main.js','scene3d/vehicles/playground/view.js','scene3d/gis/daylight.js','scene3d/gis/surface-materials.js','scene3d/gis/road-manholes.js','scene3d/gis/roadside-walls.js','scene3d/lighting/time-of-day.js','scene3d/lighting/capture-contract.js','scene3d/cctv/capture-frame.js'];
const sourceHashes={};for(const f of sources){const bytes=fs.readFileSync(path.join(repo,f));sourceHashes[f]=crypto.createHash('sha256').update(bytes).digest('hex');fs.writeFileSync(path.join(folder,'source',path.basename(f)),bytes)}
fs.writeFileSync(path.join(folder,'local-change.patch'),cp.execFileSync('git',['diff','--',...sources],{cwd:repo}));
(async()=>{
 const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
 const report={phase,browser:await browser.version(),runner:'Playwright1.56.1 headless Chrome',base_commit:cp.execFileSync('git',['rev-parse','HEAD'],{cwd:repo,encoding:'utf8'}).trim(),source_hashes:sourceHashes,scope:'actual product code and local capture API; no runtime overrides',cases:[],events:[]};
 const save=()=>fs.writeFileSync(path.join(folder,'browser-results.json'),JSON.stringify(report,null,2));
 try{
  const context=await browser.newContext({viewport:{width:1440,height:1000},deviceScaleFactor:1,acceptDownloads:true});const page=await context.newPage();
  page.on('pageerror',e=>{report.events.push({kind:'pageerror',text:e.message});save()});
  page.on('console',m=>{if(['error','warning'].includes(m.type())){report.events.push({kind:m.type(),text:m.text()});save()}});
  page.on('response',r=>{if(r.status()>=400){report.events.push({kind:'http',url:r.url(),status:r.status()});save()}});
  await page.goto('http://127.0.0.1:8050/scene3d/integrated/',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>!document.querySelector('#camera-search')?.disabled,{},{timeout:90000});
  for(const item of JSON.parse(fs.readFileSync(path.join(root,'cases.json'),'utf8'))){
   const number=item.gctv,direction=item.direction,camera='GCTV'+number+'-'+direction;
   await page.locator('#camera-search').fill('GCTV '+number);await page.locator('#camera-search-submit').click();
   const button=page.locator('#camera-results button').filter({hasText:new RegExp('^GCTV\\s*'+number+'\\s*·')});if(await button.count()!==1)throw new Error('Search '+number+': '+await page.locator('#camera-results').innerText());
   await button.click();await page.locator('#camera-directions button[data-direction-index="'+(direction-1)+'"]').click();await page.waitForFunction(()=>!document.querySelector('#capture-cctv').disabled);
   const [response]=await Promise.all([page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/scene3d/captures',{timeout:60000}),page.locator('#capture-cctv').click()]);const result=await response.json();if(response.status()!==201)throw new Error(JSON.stringify(result));
   await page.waitForFunction(()=>document.querySelector('#capture-status').dataset.state!=='loading');const status=await page.locator('#capture-status').innerText();if(!status.includes('저장 완료'))throw new Error(status);
   const source=path.join(result.directory,result.relative_path),destination=path.join(folder,'original','GCTV'+number);fs.mkdirSync(destination,{recursive:true});
   for(const f of [result.filename,result.metadata_filename,result.road_mask.filename])fs.copyFileSync(path.join(path.dirname(source),f),path.join(destination,f));
   const sidecar=JSON.parse(fs.readFileSync(path.join(destination,result.metadata_filename),'utf8'));if(!condition.walls&&sidecar.metadata.scene.roadside_walls!==null)throw new Error('Walls unexpectedly present');if(condition.walls&&sidecar.metadata.scene.roadside_walls?.revision!=='roadside-walls-v5-white-matte')throw new Error('White wall condition missing');if(sidecar.metadata.lighting.time_of_day.shadow.enabled!==condition.shadows||sidecar.metadata.lighting.time_of_day.shadow.requested_enabled!==condition.shadows)throw new Error('Shadow condition mismatch');if(sidecar.metadata.scene.appearance_revision!==(condition.manholes?'weathered-road-v3-gis-surface-manholes-trial-v1':'weathered-road-v3-gis-surface'))throw new Error('Manhole appearance mismatch');
   await page.screenshot({path:path.join(folder,camera+'-screen.png')});report.cases.push({...item,camera,status:'SAVED',saved:result,local_sidecar:path.join(destination,result.metadata_filename)});save();console.log(JSON.stringify({phase,camera,saved:result.relative_path}));
  }
  await page.locator('#tool-scenario').click();await page.locator('.scenario-connection summary').click();const [download]=await Promise.all([page.waitForEvent('download'),page.locator('#scenario-export').click()]);await download.saveAs(path.join(folder,'scenario.json'));
  report.status='PASSED';save();await context.close();
 }catch(error){report.status='FAILED';report.failure={name:error.name,message:error.message};save();throw error}finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
