'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {spawn,execFileSync}=require('node:child_process');
const {chromium}=require('C:/Users/aica_/AppData/Local/Temp/firelane-validation-20261111/browser-tests/node_modules/playwright');
const ROOT='C:/Users/aica_/AppData/Local/Temp/firelane-484-wall-integration-20261116',EXP=path.join(ROOT,'data/field/experiments/EXP-20261117-01'),OUT=path.join(EXP,'draft-followup-02'),origin='http://127.0.0.1:8011';
assert.ok(!fs.existsSync(OUT));fs.mkdirSync(OUT);
const previous=JSON.parse(fs.readFileSync(path.join(EXP,'run-02/e2e/results.json'),'utf8')),scenario=JSON.parse(fs.readFileSync(path.join(EXP,'run-02/e2e/saved-scenario.json'),'utf8')),documentB=JSON.parse(fs.readFileSync(path.join(EXP,'run-02/e2e/saved-scene-content.json'),'utf8')),draftA=previous.editor_draft_before;
assert.equal(JSON.parse(draftA).environment.period,'evening');assert.equal(documentB.environment.period,'day');
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const sources=()=>Object.fromEntries(Object.keys(previous.source_before).map(rel=>[rel,sha(fs.readFileSync(path.join(ROOT,rel)))]));
const report={status:'running',scope:'Actual product 3D rendering/storage/UI only. Reused actual B document and A draft from run-02; scenario content and empty capture list served by synthetic GET API. No actual DB/AI in this followup.',source_before:sources(),checks:[],requests:[],page_errors:[],http_failures:[],console_errors:[],source_document_sha256:sha(JSON.stringify(documentB)),draft_a_sha256:sha(draftA)};
const persist=()=>fs.writeFileSync(path.join(OUT,'results.json'),JSON.stringify(report,null,2)+'\n');
const check=(name,passed,detail)=>{report.checks.push({name,passed,detail});persist();assert.ok(passed,name);};
const log=fs.openSync(path.join(OUT,'static-server.txt'),'w');let server,browser;
async function ready(){const end=Date.now()+45000;while(Date.now()<end){try{const r=await fetch(origin+'/scene3d/integrated/',{signal:AbortSignal.timeout(1000)});if(r.status===200)return;}catch{}await new Promise(r=>setTimeout(r,200));}throw Error('Static server startup timed out');}
(async()=>{try{
 server=spawn(path.join(ROOT,'.venv/Scripts/python.exe'),['tools/serve.py','--scene3d','8011','--host','127.0.0.1'],{cwd:ROOT,windowsHide:true,stdio:['ignore',log,log]});report.owned_server_pid=server.pid;persist();await ready();
 browser=await chromium.launch({headless:true,executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe'});const context=await browser.newContext({viewport:{width:1440,height:1000},serviceWorkers:'block'});context.setDefaultTimeout(30000);
 context.on('page',page=>{page.on('pageerror',e=>report.page_errors.push(e.message));page.on('console',m=>{if(m.type()==='error')report.console_errors.push(m.text().slice(0,500));});page.on('response',r=>{if(r.status()>=400)report.http_failures.push({path:new URL(r.url()).pathname,status:r.status()});});});
 await context.route('**/api/photo-mode',route=>route.fulfill({json:{mode:'shared',auth:'public'}}));
 await context.route('**/scene3d/deployment.json',route=>route.fulfill({json:{capture_mode:'common-api'}}));
 await context.route('**/api/v1/**',route=>{const req=route.request(),u=new URL(req.url());report.requests.push({method:req.method(),path:u.pathname});if(req.method()!=='GET')return route.fulfill({status:405,json:{error:{code:'read_only_diagnostic'}}});if(u.pathname==='/api/v1/scenarios/'+scenario.scenario_id+'/content')return route.fulfill({json:documentB});if(u.pathname==='/api/v1/capture-requests')return route.fulfill({json:{items:[],next_cursor:null}});return route.fulfill({status:404,json:{error:{code:'unconfigured_diagnostic'}}});});
 // Seed only this new browser context, never the user's profile.
 const seed=await context.newPage();await seed.goto(origin+'/scene3d/deployment.json');await seed.evaluate(text=>localStorage.setItem('firelane.scene3d.scenario.v1',text),draftA);await seed.close();
 const executor=await context.newPage();await executor.goto(origin+'/scene3d/integrated/?scenario_id='+encodeURIComponent(scenario.scenario_id)+'&executor_tab_id=review487-draft-followup',{waitUntil:'domcontentloaded'});
 await executor.waitForFunction(id=>{const saved=sessionStorage.getItem('firelane.scene3d.scenario.v1');return saved&&JSON.parse(saved).environment.period==='day'&&document.querySelector('#capture-connection-scenario')?.value===id&&document.querySelector('#capture-connection-status')?.dataset.state==='connected';},scenario.scenario_id,{timeout:90000});
 const after=await executor.evaluate(()=>({local:localStorage.getItem('firelane.scene3d.scenario.v1'),session:sessionStorage.getItem('firelane.scene3d.scenario.v1'),scenario:document.querySelector('#capture-connection-scenario').value,status:document.querySelector('#capture-connection-status').textContent,period:document.querySelector('#time-day').getAttribute('aria-pressed')}));
 check('Actual automatic 3D restores saved B in capture storage',JSON.parse(after.session).environment.period==='day'&&after.scenario===scenario.scenario_id&&after.period==='true',{scenario:after.scenario,period:JSON.parse(after.session).environment.period,status:after.status});
 check('Actual automatic B preserves exact manual A bytes',after.local===draftA,{before:sha(draftA),after:sha(after.local)});await executor.close();
 const manual=await context.newPage();await manual.goto(origin+'/scene3d/integrated/',{waitUntil:'domcontentloaded'});await manual.waitForFunction(()=>{const b=document.querySelector('#tool-scenario');return b&&!b.disabled;},null,{timeout:90000});
 await manual.locator('#tool-environment').click();const restored=await manual.evaluate(()=>({period:document.querySelector('#time-evening').getAttribute('aria-pressed'),status:document.querySelector('#scenario-status').textContent,stored:JSON.parse(localStorage.getItem('firelane.scene3d.scenario.v1')).environment.period}));
 check('Closing capture tab and reopening actual manual editor restores A',restored.period==='true'&&restored.stored==='evening',restored);await manual.screenshot({path:path.join(OUT,'manual-draft-a-restored.png'),timeout:30000});
 check('Followup made no API write requests',report.requests.every(r=>r.method==='GET'),{getRequests:report.requests.length});report.status='passed';
 }catch(error){report.status='failed';report.error=String(error);process.exitCode=1;}
 finally{
 if(browser)await Promise.race([browser.close(),new Promise(resolve=>setTimeout(resolve,10000))]);
 if(server){try{execFileSync('taskkill',['/PID',String(server.pid),'/T','/F'],{stdio:'ignore',windowsHide:true,timeout:15000});report.owned_server_stopped=true;}catch{report.owned_server_stopped=server.exitCode!==null;}}
 fs.closeSync(log);report.source_after=sources();report.changed_source_files=Object.keys(report.source_before).filter(name=>report.source_before[name]!==report.source_after[name]);persist();console.log(JSON.stringify({status:report.status,checks:report.checks.length,error:report.error,changed_source_files:report.changed_source_files,owned_server_stopped:report.owned_server_stopped}));
 }
})();
