const {chromium}=require('playwright');const fs=require('node:fs');const path=require('node:path');
const root='C:/Users/aica_/fire-lane/data/field/experiments/EXP-20261111-04';
(async()=>{
 const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
 const report={browser:await browser.version(),runner:'Playwright1.56.1 headless Chrome',scope:'actual product DOM actions and local capture API, no response overrides',cases:[],events:[]};
 const save=()=>fs.writeFileSync(path.join(root,'browser-results.json'),JSON.stringify(report,null,2));
 try{
  for(const mode of ['on','off']){
   const context=await browser.newContext({viewport:{width:1440,height:1000},deviceScaleFactor:1,acceptDownloads:true});
   const page=await context.newPage();
   page.on('pageerror',e=>{report.events.push({mode,kind:'pageerror',text:e.message});save()});
   page.on('console',m=>{if(['error','warning'].includes(m.type())){report.events.push({mode,kind:m.type(),text:m.text()});save()}});
   page.on('response',r=>{if(r.status()>=400){report.events.push({mode,kind:'http',url:r.url(),status:r.status()});save()}});
   await page.goto('http://127.0.0.1:8050/scene3d/integrated/?roadsideWalls='+mode,{waitUntil:'domcontentloaded'});
   await page.waitForFunction(()=>!document.querySelector('#camera-search')?.disabled,{},{timeout:90000});
   const status=await page.locator('#status').innerText();
   if(!status.includes(mode==='on'?'경계벽 있음':'경계벽 없음'))throw new Error(status);
   for(const [number,direction] of [[3,1],[2,1],[100,2]]){
    const camera='GCTV'+number+'-'+direction;
    await page.locator('#camera-search').fill('GCTV '+number);
    await page.locator('#camera-search-submit').click();
    const button=page.locator('#camera-results button').filter({hasText:new RegExp('^GCTV\\s*'+number+'\\s*·')});
    if(await button.count()!==1)throw new Error('Search '+number+': '+await page.locator('#camera-results').innerText());
    await button.click();
    await page.locator('#camera-directions button[data-direction-index="'+(direction-1)+'"]').click();
    await page.waitForFunction(()=>!document.querySelector('#capture-cctv').disabled);
    const responsePromise=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/scene3d/captures',{timeout:60000});
    await page.locator('#capture-cctv').click();
    const response=await responsePromise;const result=await response.json();
    if(response.status()!==201)throw new Error(JSON.stringify(result));
    await page.waitForFunction(()=>document.querySelector('#capture-status').dataset.state!=='loading');
    const captureStatus=await page.locator('#capture-status').innerText();
    if(!captureStatus.includes('저장 완료'))throw new Error(captureStatus);
    await page.screenshot({path:path.join(root,mode+'-'+camera+'-screen.png')});
    report.cases.push({mode,camera,status:'SAVED',http_status:response.status(),saved:result,capture_status:captureStatus});save();
    console.log(JSON.stringify({mode,camera,saved:result.relative_path}));
   }
   await page.locator('#tool-scenario').click();
   const downloadPromise=page.waitForEvent('download');await page.locator('#scenario-export').click();
   const download=await downloadPromise;await download.saveAs(path.join(root,mode+'-scenario.json'));
   report.events.push({mode,kind:'scenario_export',file:mode+'-scenario.json'});save();
   await context.close();
  }
  report.status='PASSED';save();
 }catch(error){report.status='FAILED';report.failure={name:error.name,message:error.message};save();throw error}
 finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
