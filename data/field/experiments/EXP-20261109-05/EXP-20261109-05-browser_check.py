import email.parser
import email.policy
import hashlib
import io
import json
import mimetypes
import pathlib
import traceback
import urllib.parse
import urllib.request

from PIL import Image
from playwright.sync_api import sync_playwright

OUT=pathlib.Path('/workspace/firelane-evidence/pr432-camera-gate-20261109');REPO=pathlib.Path('/workspace/fire-lane')
CACHE=pathlib.Path('/workspace/firelane-evidence/scenario-session-20261027/cdn-cache');BASE='http://127.0.0.1:8045';NAV=OUT/'nav-export'
source_hashes={str(p.relative_to(REPO)):hashlib.sha256(p.read_bytes()).hexdigest() for p in (REPO/'scene3d').rglob('*.js')}
checks=[];errors=[];requests=[];scenarios={};registry={};photos=[];jobs={};save_keys={};reg_keys={};reg_fail=False;scenario_posts=0;thumbnail=b''
def check(name,value,actual=None):
 checks.append({'name':name,'passed':bool(value),'actual':json.loads(json.dumps(actual))});print(name,bool(value),json.dumps(actual,ensure_ascii=False)[:700],flush=True)
 if not value:raise AssertionError(name)
def parts(request):
 head=('Content-Type: '+request.headers['content-type']+'\r\nMIME-Version: 1.0\r\n\r\n').encode()
 msg=email.parser.BytesParser(policy=email.policy.default).parsebytes(head+request.post_data_buffer)
 return {p.get_param('name',header='content-disposition'):{'bytes':p.get_payload(decode=True),'filename':p.get_filename()} for p in msg.iter_parts()}
def reply(route,body,status=200):return route.fulfill(status=status,content_type='application/json',body=json.dumps(body))
def photo_response(photo):
 return {'photo_id':photo['photo_id'],**photo['metadata'],'version':1,'label':'가상 CCTV 등록 사진','image_width':1920,'image_height':1080,'sha256':hashlib.sha256((OUT/(photo['photo_id']+'.png')).read_bytes()).hexdigest(),'storage_status':'available'}
def result(job):
 m=photos[int(job['photo_id'].split('-')[-1])-1]['metadata']
 return {'analysis_result_id':'result-'+job['job_id'],'status':'succeeded','publication_status':'published','publication_reason_code':None,'road_segment_id':m['road_segment_id'],'vehicle_profile_id':job['vehicle_profile_id'],'config_id':job['config_id'],'raw_free_width_m':3.2,'passage_deduction_m':.3,'passage_deduction_state':'applied','free_width_m':2.9,'vehicle_width_m':2.5,'vehicle_width_state':'confirmed','margin_m':.4,'color':'green','road_status_version':7,'reason_code':None}
with sync_playwright() as pw:
 browser=pw.chromium.launch(executable_path='/usr/bin/chromium',headless=True,args=['--no-sandbox','--disable-dev-shm-usage','--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader'])
 context=browser.new_context(viewport={'width':1600,'height':1000},accept_downloads=True)
 def route_request(route):
  global reg_fail,scenario_posts,thumbnail
  req=route.request;url=req.url;path=urllib.parse.urlparse(url).path
  if url.startswith('https://cdn.jsdelivr.net/'):
   cached=CACHE/hashlib.sha256(url.encode()).hexdigest()
   if not cached.exists():cached=pathlib.Path('/workspace/firelane-evidence/scenario-gis-20261109/cdn-cache')/hashlib.sha256(url.encode()).hexdigest()
   if not cached.exists():raise FileNotFoundError(url)
   return route.fulfill(status=200,content_type=('text/css' if '.css' in url else 'text/javascript'),body=cached.read_bytes())
  if not url.startswith(BASE+'/'):
   if any(host in url for host in ['api.vworld.kr','basemaps.cartocdn.com']):
    buf=io.BytesIO();Image.new('RGBA',(256,256),(215,218,218,255)).save(buf,format='PNG');return route.fulfill(status=200,content_type='image/png',body=buf.getvalue())
   if 'demotiles.maplibre.org/font/' in url:
    try:
     cached=pathlib.Path('/workspace/firelane-evidence/scenario-gis-20261109/cdn-cache')/hashlib.sha256(url.encode()).hexdigest()
     if not cached.exists():cached.write_bytes(urllib.request.urlopen(url,timeout=15).read())
     return route.fulfill(status=200,body=cached.read_bytes())
    except Exception:return route.abort()
   return route.abort()
  if path=='/api/photo-mode':return reply(route,{'mode':'shared','dataset':'simulation'})
  if path.startswith('/gis/'):
   file=NAV/'web'/path.removeprefix('/gis/')
   if file.is_dir():file=file/'index.html'
   if not file.exists():return reply(route,{'error':'missing GIS export asset '+path},404)
   return route.fulfill(status=200,content_type=mimetypes.guess_type(str(file))[0] or 'application/octet-stream',body=file.read_bytes())
  if path=='/scene3d/vehicles/playground/main.js':
   body=(REPO/'scene3d/vehicles/playground/main.js').read_text()+"\nexport function __virtualEvidence(){return {view,site,virtualCameraState,virtualCameraEditor,display,poseForPoint,virtualCameraSession,fixedMeshes};}\n"
   return route.fulfill(status=200,content_type='text/javascript',body=body)
  if path=='/scene3d/deployment.json':return reply(route,{'capture_mode':'common-api'})
  if path.startswith('/api/v1/'):
   requests.append({'method':req.method,'path':path,'query':urllib.parse.parse_qs(urllib.parse.urlparse(url).query),'key':req.headers.get('idempotency-key'),'dataset':req.headers.get('x-dataset-id'),'authorization_present':'authorization' in req.headers})
   if path=='/api/v1/catalog':return reply(route,{'dataset_id':'simulation','road_graph_version':'synthetic-browser','analysis_configs':[{'id':c,'algorithm_version':'synthetic-browser','passage_deduction_m':.3,'yellow_upper_m':.3} for c in ['cfg-segformer-b0-corridor-v1','cfg-segformer-b2-corridor-v1']],'vehicle_profiles':[{'id':'vehicle-midsize-pumper-team-v1','name':'시험 중형 펌프차','input_width_m':2.5,'width_basis':'test','source_ref':'synthetic-browser'}]})
   if path in ['/api/v1/manual-judgments','/api/v1/incidents','/api/v1/capture-requests']:return reply(route,{'items':[],'next_cursor':None})
   if path=='/api/v1/photos' and req.method=='GET':
    query=urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
    found=[photo_response(p) for p in photos if ('camera_id' not in query or query['camera_id']==[p['metadata']['camera_id']]) and ('scenario_id' not in query or query['scenario_id']==[p['metadata']['scenario_id']])]
    return reply(route,{'items':found,'next_cursor':None})
   if path.startswith('/api/v1/photos/') and req.method=='GET':
    id=path.split('/')[4];photo=next(p for p in photos if p['photo_id']==id)
    if path.endswith('/content'):return route.fulfill(status=200,content_type='image/png',body=(OUT/(id+'.png')).read_bytes())
    if path.endswith('/analysis'):return reply(route,{'items':[],'next_cursor':None})
    return reply(route,photo_response(photo))
   if path=='/api/v1/scenarios' and req.method=='POST':
    scenario_posts+=1;key=req.headers['idempotency-key'];data=parts(req);doc=json.loads(data['document']['bytes']);thumbnail=data['thumbnail']['bytes']
    id=save_keys.get(key,'scenario-'+format(len(scenarios)+1,'x'));save_keys[key]=id
    item={'scenario_id':id,'name':'시나리오 '+str(len(scenarios)+1),'created_at':'2026-11-09T02:00:00+00:00','scene_fingerprint':doc['scene_fingerprint'],'summary':{'object_count':len(doc['placements']),'virtual_camera_count':len(doc['virtual_cameras']),'period':doc['environment']['period'],'weather':doc['environment']['weather']['weather']['mode']},'content_path':f'/api/v1/scenarios/{id}/content','thumbnail_path':f'/api/v1/scenarios/{id}/thumbnail'}
    scenarios[id]={'item':item,'document':doc};(OUT/(id+'.json')).write_text(json.dumps(doc,ensure_ascii=False,indent=2))
    return reply(route,item,201)
   if path=='/api/v1/scenarios':return reply(route,{'items':[s['item'] for s in scenarios.values()],'next_cursor':None})
   if '/scenarios/' in path:
    id=path.split('/')[4]
    if path.endswith('/content'):return reply(route,json.loads(json.dumps(scenarios[id]['document'],sort_keys=True)))
    if path.endswith('/thumbnail'):return route.fulfill(status=200,content_type='image/png',body=thumbnail)
    if path.endswith('/virtual-cameras'):
     if req.method=='GET':return reply(route,{'items':[v for (s,c),v in registry.items() if s==id],'next_cursor':None})
     data=req.post_data_json;key=req.headers['idempotency-key'];slot=(id,data['camera_id'])
     reg_keys.setdefault(slot,[]).append(key)
     if data['display_number']==2 and reg_fail:
      reg_fail=False;return reply(route,{'error':{'code':'service_unavailable','message':'synthetic one-time registration failure'}},503)
     status=200 if slot in registry else 201
     value={**data,'scenario_id':id,'display_name':'가상 CCTV '+str(data['display_number']),'created_at':'2026-11-09T02:00:01Z'};registry[slot]=value
     return reply(route,value,status)
   if path=='/api/v1/photos' and req.method=='POST':
    data=parts(req);meta=json.loads(data['metadata']['bytes']);manifest=json.loads(data['experiment_manifest']['bytes']);id='photo-'+str(len(photos)+1)
    (OUT/(id+'.png')).write_bytes(data['file']['bytes']);(OUT/(id+'.json')).write_text(json.dumps({'metadata':meta,'manifest':manifest},ensure_ascii=False,indent=2))
    photos.append({'photo_id':id,'metadata':meta,'manifest':manifest,'filename':data['file']['filename'],'bytes':len(data['file']['bytes'])})
    return reply(route,{'photo_id':id,**meta,'storage_status':'available'},201)
   if path=='/api/v1/analysis-jobs' and req.method=='POST':
    data=req.post_data_json;id='job-'+str(len(jobs)+1);jobs[id]={'job_id':id,**data}
    return reply(route,{**jobs[id],'status':'queued','requested_at':'2026-11-08T12:01:00Z','result':None},202)
   if path.startswith('/api/v1/analysis-jobs/'):
    job=jobs[path.rsplit('/',1)[-1]];return reply(route,{**job,'status':'succeeded','reason_code':None,'result':result(job)})
   if path=='/api/v1/roads/status':
    if not jobs:return reply(route,{'items':[],'next_cursor':None})
    job=list(jobs.values())[-1];r=result(job)
    return reply(route,{'items':[{'road_segment_id':r['road_segment_id'],'vehicle_profile_id':job['vehicle_profile_id'],'version':7,'analysis_result_id':r['analysis_result_id'],'ai_color':'green','effective_passability':'passable','manual_judgment':None}],'next_cursor':None})
   return reply(route,{'error':{'code':'not_found','message':'unhandled synthetic API'}},404)
  return route.continue_()
 context.route('**/*',route_request);page=context.new_page();page.set_default_timeout(90000);page.on('pageerror',lambda e:errors.append(str(e)))
 def state():return page.evaluate("async()=> (await import('/scene3d/vehicles/playground/main.js')).__virtualEvidence().virtualCameraState.list()")
 def place():
  if page.locator('#tool-placement-panel').is_hidden():page.locator('#tool-placement').click()
  page.locator('#virtual-camera-add').click()
  point=page.evaluate("""async()=>{
   const {view,site,virtualCameraState,poseForPoint}=(await import('/scene3d/vehicles/playground/main.js')).__virtualEvidence();
   const {findVirtualCameraRoad}=await import('/scene3d/cctv/virtual-camera-registration.js');const rect=view.domElement.getBoundingClientRect();
   const choices=[];
   for(const road of site.roads)for(let i=0;i<road.points.length-1;i++){
    const p=road.points[i].map((v,k)=>(v+road.points[i+1][k])/2),screen=view.project(p,0),x=screen.x+rect.left,y=screen.y+rect.top;
    if(!screen.visible||x<rect.left+120||x>rect.right-540||y<rect.top+80||y>rect.bottom-90||document.elementFromPoint(x,y)!==view.domElement)continue;
    if(virtualCameraState.list().some(r=>Math.hypot(r.position[0]-p[0],r.position[1]-p[1])<8)||!virtualCameraState.check(p).ok)continue;
    const heading=poseForPoint(p).heading,mapping=findVirtualCameraRoad({position:p,heading_deg:heading},site.roads);if(!mapping.road_segment_id)continue;
    const hit=view.groundPick(x,y);if(!hit.ok||Math.hypot(hit.point[0]-p[0],hit.point[1]-p[1])>.5)continue;
    choices.push({p,x,y,heading,road:mapping.road_segment_id,rank:Math.hypot(x-(rect.left+rect.width*.35),y-(rect.top+rect.height*.55))});
   }return choices.sort((a,b)=>a.rank-b.rank)[0];
  }""")
  if not point:raise AssertionError('No placeable UI point')
  page.mouse.click(point['x'],point['y']);page.wait_for_timeout(250);return point
 def close_tools():
  if page.locator('#tool-panel-close').is_visible():page.locator('#tool-panel-close').click()
 def capture():
  close_tools();page.locator('#capture-cctv').click();page.wait_for_function("!document.querySelector('#capture-cctv').disabled",timeout=180000)
 try:
  page.goto(BASE+'/scene3d/integrated/',wait_until='networkidle',timeout=120000)
  page.wait_for_function("document.querySelector('#loading').hidden || document.querySelector('#loading').classList.contains('failed')",timeout=120000)
  check('actual integrated 3D loads',page.locator('#loading').is_hidden())
  point=place();point2=place();check('actual UI installs two virtual CCTV',len(state())==2,{'first':point,'second':point2})
  camera_ids=[r['id'] for r in state()]
  def save_scene():
   if page.locator('#tool-scenario').get_attribute('aria-expanded')!='true':page.locator('#tool-scenario').click()
   page.locator('#scenario-save').click()
   page.wait_for_function("document.querySelector('.scenario-library-message').textContent.includes('서버에 저장했습니다')")
   page.locator('#scenario-library-dialog [data-action="close"]').click()
   return list(scenarios)[-1]
  def load_scene(name):
   if page.locator('#tool-scenario').get_attribute('aria-expanded')!='true':page.locator('#tool-scenario').click()
   page.locator('#scenario-load').click()
   page.locator('.scenario-library-card').filter(has_text=name).locator('button').first.click()
   page.wait_for_function("!document.querySelector('#scenario-library-dialog').open")
  def select_camera(id):
   close_tools()
   # Product's existing object selector change event; it calls the same virtual camera editor select as the map label.
   page.locator('#virtual-camera-list').select_option(id,force=True)
  a=save_scene()
  check('initial save confirms both cameras and creates no photos',len(registry)==2 and len(photos)==0)
  initial_registry={k:dict(v) for k,v in registry.items()}
  registry.clear();before=len(requests)
  load_scene('시나리오 1')
  warning=page.locator('#scenario-status').inner_text()
  check('empty registry still restores both scene cameras',len(state())==2,{'state':state(),'warning':warning})
  check('empty registry load visibly requests saving again','2대' in warning and '새로 저장' in warning,warning)
  load_requests=requests[before:]
  check('empty registry load uses GET only without registration or photos',all(r['method']=='GET' for r in load_requests),load_requests)
  page.screenshot(path=str(OUT/'01-missing-camera-load-warning.png'))
  for i,camera_id in enumerate(camera_ids):
   select_camera(camera_id);before=len(requests);capture()
   message=page.locator('#capture-status').inner_text()
   check('missing camera '+str(i+1)+' capture blocked before API',not page.locator('#analysis-dialog').is_visible() and '새로 저장' in message and not any(r['path']=='/api/v1/photos' and r['method']=='POST' for r in requests[before:]),message)
  page.screenshot(path=str(OUT/'02-missing-camera-capture-blocked.png'))
  registry[(a,camera_ids[0])]=initial_registry[(a,camera_ids[0])]
  before=len(requests);load_scene('시나리오 1')
  warning=page.locator('#scenario-status').inner_text()
  check('partial registry warning identifies one missing camera','1대' in warning and '새로 저장' in warning,warning)
  check('partial registry load creates no camera or photo POST',all(r['method']=='GET' for r in requests[before:]),requests[before:])
  select_camera(camera_ids[0]);capture()
  check('confirmed camera opens actual capture registration panel',page.locator('#analysis-dialog').is_visible(),page.locator('#capture-status').inner_text())
  check('confirmed camera selects correct scenario',page.locator('#analysis-scenario').input_value()==a,page.locator('#analysis-scenario').input_value())
  page.screenshot(path=str(OUT/'03-confirmed-camera-register-panel.png'))
  page.locator('#analysis-close').click()
  select_camera(camera_ids[1]);before=len(requests);capture()
  message=page.locator('#capture-status').inner_text()
  check('unconfirmed camera remains blocked despite other confirmed camera',not page.locator('#analysis-dialog').is_visible() and '서버 등록 목록' in message and not any(r['path']=='/api/v1/photos' and r['method']=='POST' for r in requests[before:]),message)
  b=save_scene()
  check('fresh save validates both camera registrations under new scenario',b!=a and len([k for k in registry if k[0]==b])==2,{'new_scenario':b,'camera_ids':[k[1] for k in registry if k[0]==b]})
  select_camera(camera_ids[1]);capture()
  check('fresh capture after successful save opens registration panel',page.locator('#analysis-dialog').is_visible(),page.locator('#capture-status').inner_text())
  check('fresh capture uses new scenario identity',page.locator('#analysis-scenario').input_value()==b,page.locator('#analysis-scenario').input_value())
  page.screenshot(path=str(OUT/'04-fresh-save-capture-eligible.png'))
  page.locator('#analysis-close').click()
  check('no photos or analyses sent without explicit submit',len(photos)==0 and len(jobs)==0)
  check('no browser JavaScript exceptions',not errors,errors)
 except Exception:
  traceback.print_exc()
  try:page.screenshot(path=str(OUT/'failure.png'));print('STATUS',page.locator('#status').inner_text(),page.locator('#capture-status').inner_text(),flush=True)
  except Exception:pass
  raise
 finally:
  evidence={'browser':browser.version,'platform':'Linux','renderer':'SwiftShader','test_kind':'diagnostic actual integrated 3D UI with synthetic shared API/storage; no actual DB/AI/GIS/EC2','baseline_commit':'46dcc154','background_fixture':'External raster tiles served neutral PNG; glyphs and MapLibre actual library; data and GIS modules unchanged','instrumentation':'Read-only state export appended to served main.js; actual UI install/save/load/capture; existing object selector change for camera selection; source on disk unchanged','checks':checks,'js_errors':errors,'requests':requests,'registry':list(registry.values()),'photos':[{k:v for k,v in p.items() if k!='manifest'} for p in photos], 'source_hashes':source_hashes, 'source_changed_during_test':[p for p,h in source_hashes.items() if hashlib.sha256((REPO/p).read_bytes()).hexdigest()!=h]}
  (OUT/'browser-results.json').write_text(json.dumps(evidence,ensure_ascii=False,indent=2)+'\n');browser.close()
