const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('C:/Users/aica_/AppData/Local/Temp/firelane-validation-20261111/browser-tests/node_modules/playwright');
const root = 'C:/Users/aica_/AppData/Local/Temp/firelane-477-20261118';
const out = __dirname;
const phase = process.argv[2] || 'before';
const baseline = path.join(out,'baseline');
const sourceRoot = phase === 'before' ? baseline : root;
const modified = ['scene3d/vehicles/playground/main.js','scene3d/cctv/capture-batch.js','scene3d/integrated/automatic-capture.js'];

(async () => {
  const browser = await chromium.launch({ executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe', headless:true, args:['--use-angle=swiftshader','--enable-unsafe-swiftshader'] });
  const context = await browser.newContext({ viewport:{width:1600,height:1000}, deviceScaleFactor:1 });
  const page = await context.newPage();
  const errors=[], network=[], failed=[];
  page.on('pageerror', error=>errors.push(error.message));
  page.on('console', msg=>{if(msg.type()==='error') errors.push(msg.text());});
  page.on('response', response=>{if(response.status()>=400)network.push({status:response.status(),url:response.url()});});
  page.on('requestfailed', request=>failed.push({url:request.url(),failure:request.failure()}));
  await page.route('**/scene3d/**', async route => {
    const relative = new URL(route.request().url()).pathname.slice(1);
    if (!modified.includes(relative)) return route.continue();
    let body = fs.readFileSync(path.join(sourceRoot, relative),'utf8');
    if (relative.endsWith('/automatic-capture.js')) {
      const marker='  let scene = null, busy = false, disposed = false, frameSession = null;';
      if(!body.includes(marker)) throw new Error('Instrumentation marker missing');
      body=body.replace(marker, '  globalThis.__firelaneUiReview = {emit:onChange};\n'+marker);
    }
    await route.fulfill({status:200,contentType:'application/javascript',body});
  });
  const report={phase,baseline:'3e418db4',url:'http://127.0.0.1:8477/scene3d/integrated/',synthetic:true,cases:[],errors,network,failed};
  try {
    const response=await page.goto(report.url,{waitUntil:'domcontentloaded',timeout:60000});
    report.httpStatus=response.status();
    await page.waitForFunction(()=>Boolean(window.__firelaneUiReview),null,{timeout:120000});
    for (const variant of ['success-skip','mixed-skip','skip-only']) {
      const result = await page.evaluate(async variant => {
        const {createCaptureBatch}=await import('/scene3d/cctv/capture-batch.js');
        const cameraId=n=>`CCTV-${String(n).padStart(32,'0')}`;
        const camera=n=>({id:`gis-cctv-site-${n}`,source_feature_index:n,source_properties:{cctv_site_id:cameraId(n)},position_status:'GIS_POSITION_UNVERIFIED'});
        const road=id=>({id,source_id:id,source_id_field:'seg_uid',source_path:'roads.geojson',source_properties:{seg_uid:id,width_min_m:4}});
        const direction=(n,roadId,heading)=>({id:`gis-cctv-site-${n}:${roadId}:${heading}`,source_road_ids:[roadId],heading_deg:0});
        const directions=[direction(1,'road-a','north')];
        if(variant==='mixed-skip')directions.push(direction(1,'road-a','south'));
        const inputs={cameraData:{cameras:[camera(1),camera(2)]},site:{roads:[road('road-a'),road('road-b'),road('road-unseen')]},roadSites:new Map([
          ['gis-cctv-site-1',{directions}],['gis-cctv-site-2',{directions:[direction(2,'road-b','east')]}]
        ])};
        let registrations=0,captures=0;
        const states=[];
        const batch=createCaptureBatch({...inputs,
          capture:async target=>{captures++;return {blob:new Blob([target.direction.id]),filename:'synthetic.png',metadata:{captured_at:'2026-11-18T04:30:00.000Z'}};},
          createRegistration:input=>{
            const n=++registrations;
            const finish=async()=>{
              const common={photo_id:`synthetic-photo-${n}`,job_id:`synthetic-job-${n}`};
              input.onChange(common);
              await input.onRegistered(common);
              return variant==='mixed-skip'&&n===2
                ? {...common,status:'failed',reason_code:'width_unavailable',reason_message:'합성 검증: 통행 폭을 산출하지 못했습니다.'}
                : {...common,status:'succeeded',result:{status:'succeeded',analysis_result_id:`synthetic-result-${n}`}};
            };
            return {start:finish,retry:finish,stop(){},dispose(){}};
          },
          onChange:state=>{states.push(state);window.__firelaneUiReview.emit(state);}
        });
        const result=await batch.start({capture_request_id:`synthetic-${variant}`,context_id:'synthetic-context',scenario_id:'synthetic-scenario',camera_ids:[cameraId(1),cameraId(2)],road_segment_ids:[variant==='skip-only'?'road-unseen':'road-a']},{analyze:true,analysisConcurrency:4,sceneVersion:'synthetic-ui-review'});
        return {variant,result,captures,registrations,updates:states.length,message:document.querySelector('#automatic-capture-message').textContent,note:document.querySelector('#automatic-capture-note').textContent};
      },variant);
      await page.locator('#automatic-capture-progress').screenshot({path:path.join(out,`${phase}-${variant}-panel.png`)});
      await page.screenshot({path:path.join(out,`${phase}-${variant}-full.png`)});
      report.cases.push(result);
      console.log(JSON.stringify({phase,variant,status:result.result.status,message:result.message,captures:result.captures,registrations:result.registrations}));
    }
    report.pageStatus=await page.locator('#status').textContent();
  } catch(error) {
    report.error=error.stack;
    await page.screenshot({path:path.join(out,`${phase}-error.png`)}).catch(()=>{});
    console.error(error.stack);
    process.exitCode=1;
  } finally {
    fs.writeFileSync(path.join(out,`${phase}-results.json`),JSON.stringify(report,null,2)+'\n','utf8');
    console.log(JSON.stringify({phase,httpStatus:report.httpStatus,errorCount:errors.length,network,failed}));
    await browser.close();
  }
})();
