'use strict';
// Original product GIS panel and 3D library. No Playwright API interception.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
async function main(){
 const base=new URL(process.env.FIRELANE_LIVE_HTTP_URL),out=process.env.FIRELANE_LIVE_HTTP_OUTPUT_DIR;
 const [removed,kept]=JSON.parse(process.env.FIRELANE_LIVE_HTTP_SCENARIOS);
 assert.equal(base.hostname,'127.0.0.1');assert.equal(base.protocol,'http:');assert.ok(out&&removed&&kept);
 const report={status:'running',scope:'Original GIS scenario selection UI and 3D library in focused two-tab fixtures',api_mocked:false,
  checks:[],page_errors:[],console_errors:[],http_failures:[],network_failures:[],deletions:[],requests:[],screenshots:[]};
 let browser,library,gis;
 const ids=async()=>gis.locator('#capture-saved-scenarios option').evaluateAll(nodes=>nodes.map(n=>n.value).sort());
 const expected=[removed.scenario_id,kept.scenario_id].sort();
 const snap=async(page,name)=>{await page.screenshot({path:path.join(out,name)});report.screenshots.push(name);};
 const confirm=async accept=>{
  const pending=library.waitForEvent('dialog');
  const click=library.locator(`.scenario-library-card[data-scenario-id="${removed.scenario_id}"] [data-action=delete]`).click();
  const dialog=await pending;assert.equal(dialog.type(),'confirm');assert.match(dialog.message(),/가상 CCTV·사진·분석 결과/);
  if(accept)await dialog.accept();else await dialog.dismiss();await click;
 };
 try{
  const pw=require(process.env.FIRELANE_PLAYWRIGHT_MODULE||'playwright');
  browser=await pw.chromium.launch({executablePath:process.env.FIRELANE_CHROME_PATH,headless:true});report.browser=browser.version();
  const context=await browser.newContext({viewport:{width:1350,height:950},serviceWorkers:'block'});
  for(const type of ['library','gis']){
   const page=await context.newPage();if(type==='library')library=page;else gis=page;page.setDefaultTimeout(20000);
   page.on('pageerror',e=>report.page_errors.push({page:type,message:e.message}));
   page.on('console',m=>{if(m.type()==='error')report.console_errors.push({page:type,message:m.text()});});
   page.on('requestfailed',r=>report.network_failures.push({page:type,path:new URL(r.url()).pathname,error:r.failure()?.errorText}));
   page.on('request',r=>{if(new URL(r.url()).pathname.startsWith('/api/'))report.requests.push({page:type,method:r.method(),path:new URL(r.url()).pathname});
    if(r.method()==='DELETE')report.deletions.push({path:new URL(r.url()).pathname,key:r.headers()['idempotency-key'],dataset:r.headers()['x-dataset-id']});});
   page.on('response',r=>{if(r.status()>=400)report.http_failures.push({page:type,status:r.status(),path:new URL(r.url()).pathname});});
  }
  await library.goto(base.origin+'/__library',{waitUntil:'networkidle'});
  await library.locator('.scenario-library-card').first().waitFor();assert.equal(await library.locator('.scenario-library-card').count(),2);
  await gis.goto(base.origin+'/__gis',{waitUntil:'networkidle'});
  await gis.waitForFunction(()=>window.gisReady&&document.querySelectorAll('#capture-saved-scenarios option').length===2);
  await gis.locator('summary').click();assert.deepEqual(await ids(),expected);
  await gis.locator('[data-capture=scenario]').fill(kept.scenario_id);
  await gis.locator('[data-capture=scenario]').dispatchEvent('change');
  await gis.waitForFunction(id=>window.cameraStates.some(s=>s.scenarioId===id&&s.status==='ready'),kept.scenario_id);
  report.checks.push('원형 GIS datalist에 실제 API 저장본2개표시·보존할시나리오선택·카메라조회성공');
  await snap(library,'01-library-two.png');await snap(gis,'02-gis-two.png');
  await confirm(false);assert.equal(report.deletions.length,0);assert.equal(await library.locator('.scenario-library-card').count(),2);
  let requests=report.requests.filter(r=>r.page==='gis'&&r.path==='/api/v1/scenarios').length;
  await gis.locator('[data-capture=scenario-reload]').click();
  await gis.waitForFunction(()=>window.refreshEvents>=1);
  await gis.waitForLoadState('networkidle');assert.deepEqual(await ids(),expected);
  assert.ok(report.requests.filter(r=>r.page==='gis'&&r.path==='/api/v1/scenarios').length>requests);
  report.checks.push('3D삭제확인취소 DELETE0건·GIS실제새로고침후두목록유지');
  const pending=library.waitForResponse(r=>r.request().method()==='DELETE');await confirm(true);
  const response=await pending;assert.equal(response.status(),200);const body=await response.json();assert.equal(body.scenario_id,removed.scenario_id);
  await library.waitForFunction(()=>document.querySelectorAll('.scenario-library-card').length===1);
  assert.equal(await library.locator('.scenario-library-card').getAttribute('data-scenario-id'),kept.scenario_id);
  assert.deepEqual(await library.evaluate(()=>window.deleted),[removed.scenario_id]);assert.equal(report.deletions.length,1);
  assert.equal(report.deletions[0].dataset,'simulation');assert.ok(report.deletions[0].key);
  assert.deepEqual(await ids(),expected,'GIS는삭제전목록을보유: 별도탭에임의직접갱신하지않음');
  requests=report.requests.filter(r=>r.page==='gis'&&r.path==='/api/v1/scenarios').length;
  await gis.locator('[data-capture=scenario-reload]').click();
  await gis.waitForFunction(id=>document.querySelectorAll('#capture-saved-scenarios option').length===1&&document.querySelector('#capture-saved-scenarios option').value===id,kept.scenario_id);
  assert.deepEqual(await ids(),[kept.scenario_id]);assert.equal(await gis.locator('[data-capture=scenario]').inputValue(),kept.scenario_id);
  assert.ok(report.requests.filter(r=>r.page==='gis'&&r.path==='/api/v1/scenarios').length>requests);
  report.checks.push('실제3D삭제200→원형GIS시나리오·카메라새로고침→삭제ID제외·다른ID와선택유지');
  await snap(library,'03-library-one.png');await snap(gis,'04-gis-refreshed-one.png');
  for(const key of ['page_errors','console_errors','http_failures','network_failures'])assert.deepEqual(report[key],[],key);
  assert.equal(report.deletions.length,1);report.checks.push('API응답모의0·실제DELETE1건·예상밖브라우저/HTTP오류0');
  report.before=expected;report.after=await ids();report.deleted=body;report.status='passed';
 }catch(error){report.status='failed';report.error=error.message;process.exitCode=1;
  if(gis)await snap(gis,'failure-gis.png').catch(()=>{});if(library)await snap(library,'failure-library.png').catch(()=>{});
 }finally{if(browser)await browser.close();fs.writeFileSync(path.join(out,'browser-results.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({status:report.status,checks:report.checks.length}));}
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
