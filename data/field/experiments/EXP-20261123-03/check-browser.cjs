const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('C:/Users/aica_/AppData/Local/Temp/firelane-team-cctv-browser-20261123/node_modules/playwright');
const root=process.cwd(),out=path.join(root,'data/field/experiments/EXP-20261123-03/browser');
fs.mkdirSync(out,{recursive:true});assert.ok(!fs.existsSync(path.join(out,'results.json')),'Preserve previous results');
const report={status:'running',scope:'Actual local 3D manual capture and GIS page. No shared API, AI, DB, or deployment.',checks:[],page_errors:[],console_errors:[],http_failures:[],network_failures:[],captures:[]};
const persist=()=>fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report,null,2)+'\n');
const check=(name,pass,detail)=>{report.checks.push({name,pass,detail});persist();assert.ok(pass,name);};
function attach(page,label){page.on('pageerror',e=>{report.page_errors.push({label,error:e.message});persist();});page.on('console',m=>{if(m.type()==='error'){report.console_errors.push({label,text:m.text()});persist();}});page.on('response',r=>{if(r.status()>=400){report.http_failures.push({label,url:r.url().split('?')[0],status:r.status()});persist();}});page.on('requestfailed',r=>{report.network_failures.push({label,url:r.url().split('?')[0],error:r.failure()?.errorText});persist();});}
let browser,scene,gis;
(async()=>{try{
 browser=await chromium.launch({headless:true,executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe'});
 report.browser=browser.version();const context=await browser.newContext({viewport:{width:1600,height:1100},serviceWorkers:'block'});
 await context.route('**/*',route=>{const r=route.request(),u=new URL(r.url());if(!['GET','HEAD'].includes(r.method())&&!['127.0.0.1','localhost'].includes(u.hostname))return route.abort('blockedbyclient');return route.continue();});
 scene=await context.newPage();attach(scene,'scene3d');await scene.goto('http://127.0.0.1:8036/scene3d/integrated/',{waitUntil:'domcontentloaded'});
 await scene.locator('#camera-search:enabled').waitFor({timeout:120000});
 await scene.locator('#camera-search').fill('GCTV 105');await scene.locator('#camera-search-submit').click();await scene.locator('#camera-results button').first().click();
 await scene.locator('#preview-card').waitFor({state:'visible'});check('GCTV105 selectable',/105/.test(await scene.locator('#preview-title').innerText()),await scene.locator('#preview-site').innerText());
 const directions=scene.locator('#camera-directions button[data-direction-index]');check('Four road directions',await directions.count()===4,await directions.allTextContents());
 report.status_text=await scene.locator('#status').innerText();await scene.screenshot({path:path.join(out,'EXP-20261123-03-GCTV105-overview.png')});
 for(let i=0;i<4;i++){
  await directions.nth(i).click();await scene.locator('#capture-cctv:enabled').waitFor({timeout:15000});
  const response=scene.waitForResponse(r=>r.request().method()==='POST'&&r.url().includes('/api/scene3d/captures'),{timeout:60000});
  await scene.locator('#capture-cctv').click();const res=await response;const saved=await res.json();
  check('Capture '+(i+1)+' saved',res.status()===201,saved);report.captures.push(saved);
  await scene.waitForFunction(()=>document.querySelector('#capture-status')?.dataset.state!=='loading',null,{timeout:30000});
  check('Capture '+(i+1)+' UI ready',await scene.locator('#capture-status').getAttribute('data-state')==='ready',await scene.locator('#capture-status').innerText());
  await scene.screenshot({path:path.join(out,'EXP-20261123-03-GCTV105-direction-'+(i+1)+'.png')});persist();
 }
 gis=await context.newPage();attach(gis,'gis');await gis.goto('http://127.0.0.1:8037/',{waitUntil:'domcontentloaded'});
 await gis.locator('.real-cctv-site').first().waitFor({timeout:90000});
 check('GIS team marker exists',await gis.locator('.real-cctv-site').count()===1,await gis.locator('.real-cctv-site').first().getAttribute('title'));
 await gis.screenshot({path:path.join(out,'EXP-20261123-03-GIS-team-marker.png')});
 report.status='passed';
}catch(e){report.status='failed';report.error=String(e);process.exitCode=1;for(const [name,p] of [['scene3d',scene],['gis',gis]])if(p)try{await p.screenshot({path:path.join(out,'EXP-20261123-03-failure-'+name+'.png')});fs.writeFileSync(path.join(out,'failure-'+name+'-dom.txt'),await p.locator('body').innerText());}catch{}}
finally{persist();if(browser)await browser.close();console.log(JSON.stringify({status:report.status,checks:report.checks.length,captures:report.captures.length,error:report.error,page_errors:report.page_errors,http_failures:report.http_failures}));}
})();
