const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('C:/Users/aica_/AppData/Local/Temp/firelane-team-cctv-browser-20261123/node_modules/playwright');
const out=path.join(process.cwd(),'data/field/experiments/EXP-20261123-03/gis-browser-attempt2');fs.mkdirSync(out,{recursive:true});assert.ok(!fs.existsSync(path.join(out,'results.json')));
const report={status:'running',scope:'Actual GIS map and product state in isolated Chrome. Direct map camera movement only. Shared API and AI not used.',checks:[],errors:[],http_failures:[]};
const save=()=>fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(report,null,2)+'\n');
let browser,page;
(async()=>{try{
 browser=await chromium.launch({headless:true,executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe'});const ctx=await browser.newContext({viewport:{width:1440,height:1000},serviceWorkers:'block'});page=await ctx.newPage();page.on('pageerror',e=>report.errors.push(e.message));page.on('response',r=>{if(r.status()>=400)report.http_failures.push({url:r.url().split('?')[0],status:r.status()});});
 await page.goto('http://127.0.0.1:8037/',{waitUntil:'domcontentloaded'});
 await page.evaluate(async()=>{window.__teamAuditState=(await import('/js/state.js')).S;});
 await page.waitForFunction(()=>window.__teamAuditState?.map?.isStyleLoaded()&&window.__teamAuditState.DATA.cctv?.features.some(f=>f.properties.cctv_site_id==='CCTV-b2353ec753b15bbb98ab7609644b2641'),null,{timeout:90000});
 report.map=await page.evaluate(async()=>{const {S}=await import('/js/state.js');const fs=S.DATA.cctv.features;const team=fs.find(f=>f.properties.cctv_site_id==='CCTV-b2353ec753b15bbb98ab7609644b2641');S.map.jumpTo({center:team.geometry.coordinates,zoom:18.5,pitch:45,bearing:0});return {count:fs.length,team,has_source:Boolean(S.map.getSource('pt-cctv'))};});
 assert.equal(report.map.count,105);assert.deepEqual(report.map.team.geometry.coordinates,[126.925305,35.149974]);
 await page.waitForFunction(()=>window.__teamAuditState.map.queryRenderedFeatures().some(f=>f.properties?.cctv_site_id==='CCTV-b2353ec753b15bbb98ab7609644b2641'),null,{timeout:30000});
 report.rendered=await page.evaluate(async()=>{const {S}=await import('/js/state.js');return S.map.queryRenderedFeatures().filter(f=>f.properties?.cctv_site_id==='CCTV-b2353ec753b15bbb98ab7609644b2641').map(f=>({layer:f.layer.id,id:f.properties.cctv_site_id}));});
 await page.screenshot({path:path.join(out,'EXP-20261123-03-GIS-team-marker.png')});report.checks.push({name:'Actual GIS has 105 points, same team ID and position, rendered marker',pass:true});report.status='passed';
}catch(e){report.status='failed';report.error=String(e);process.exitCode=1;if(page){await page.screenshot({path:path.join(out,'EXP-20261123-03-GIS-failure.png')});fs.writeFileSync(path.join(out,'failure-dom.txt'),await page.locator('body').innerText());}}
finally{save();if(browser)await browser.close();console.log(JSON.stringify({status:report.status,count:report.map?.count,rendered:report.rendered,error:report.error,errors:report.errors,http_failures:report.http_failures}));}
})();
