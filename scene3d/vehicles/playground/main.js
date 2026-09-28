/* 사용자 승인 테스트 화면. 기존 편집 계약/정책·GIS 입력은 수정하지 않는다. */
const $ = (id) => document.getElementById(id);
const integrated = document.body.dataset.screen === 'integrated';
// 진입 HTML이 달라도 동일한 원본 자산을 읽는다.
const assetUrl = (path) => new URL(path, import.meta.url).href;
let view, layer, state, display, template;
let site, profile, selectedId = null, mode = 'idle', drag = null, pending = null;
let disposed = false, failed = false;
let poseForPoint, rayPick;
const labelNodes = new Map();
const cleanups = [];
const buttonIds = ['add','quick-add','perspective','top','all','road-focus', ...(integrated ? ['appearance-toggle'] : ['camera'])];

function say(text, kind = 'ready') {
  $('status').textContent = text;
  $('status').dataset.state = kind;
}

function listen(target, type, handler, options) {
  target.addEventListener(type, handler, options);
  cleanups.push(() => target.removeEventListener(type, handler, options));
}

function disposeTree(root) {
  const geometries = new Set(), materials = new Set(), textures = new Set();
  root?.traverse((object) => {
    if (object.geometry) geometries.add(object.geometry);
    for (const material of [].concat(object.material ?? [])) {
      materials.add(material);
      Object.values(material).forEach((v) => { if (v?.isTexture) textures.add(v); });
    }
  });
  geometries.forEach((r) => r.dispose()); materials.forEach((r) => r.dispose()); textures.forEach((r) => r.dispose());
  root?.clear();
}

function cleanup() {
  if (disposed) return;
  disposed = true;
  for (const fn of cleanups.splice(0).reverse()) { try { fn(); } catch { /* 계속 정리 */ } }
  try { layer?.dispose(); } finally {
    try { display?.dispose(); } finally {
      try { view?.dispose(); } finally { disposeTree(template); template = null; }
    }
  }
}

function fail(error) {
  failed = true;
  try { cleanup(); } catch { /* 최초 오류 유지 */ }
  buttonIds.forEach((id) => { $(id).disabled = true; });
  if ($('undo')) $('undo').disabled = true;
  for (const id of ['camera-focus','show-frustum']) if ($(id)) $(id).disabled=true;
  $('camera-picker')?.querySelectorAll('input, button').forEach((element)=>{element.disabled=true;});
  $('selection').hidden = true;
  $('preview-card').hidden = true;
  $('loading').hidden = false;
  $('loading').classList.add('failed');
  $('loading').querySelector('p').textContent = `테스트 화면을 열지 못했습니다. ${error.message}`;
  say('화면 준비 실패 · 로컬 서버와 모델/GIS 자료를 확인해 주세요.', 'error');
}

async function readBytes(url) {
  const response = await fetch(url, {cache:'no-store', signal:AbortSignal.timeout(25000)});
  if (!response.ok) throw new Error(`${url} (HTTP ${response.status})`);
  return response.arrayBuffer();
}

function deadline(promise, disposeLate = () => {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => { settled = true; reject(new Error('3D 자료 로딩에 25초 이상 걸렸습니다. 인터넷 연결과 로컬 생성 파일을 확인해 주세요.')); },25000);
    promise.then((v) => { if (settled) { disposeLate(v); return; } settled=true; clearTimeout(timer); resolve(v); },
      (e) => { if (settled) return; settled=true; clearTimeout(timer); reject(e); });
  });
}

function setMode(next) {
  mode = next; pending = null;
  layer?.clearCandidate();
  if (view) view.controls.enabled = next === 'idle';
  $('viewport').dataset.mode = next;
  $('add').setAttribute('aria-pressed', String(next === 'add'));
  $('move').setAttribute('aria-pressed', String(next === 'move'));
  $('cancel').hidden = next === 'idle';
  $('instruction').textContent = next === 'add'
    ? '추가할 지면을 클릭하세요. 초록색은 시험 조건을 통과한 위치, 빨간색은 겹침 등으로 추가할 수 없는 위치입니다.'
    : next === 'move' ? '선택한 차량을 옮길 지면을 클릭하세요. Esc를 누르면 원위치로 돌아갑니다.'
      : '차량을 클릭해 선택하고 끌어 이동하세요. 또는 목록에서 선택해 이동·삭제할 수 있습니다.';
  syncUndo();
  view?.render();
}

const editNames = {ADD:'추가',MOVE:'이동',DELETE:'삭제'};

function syncUndo() {
  const button = $('undo');
  if (!button) return;
  const info = state?.undoInfo();
  const busy = mode !== 'idle' || Boolean(drag);
  button.disabled = failed || disposed || busy || !info?.count;
  $('undo-note').textContent = busy ? '진행 중인 배치를 마치거나 취소한 뒤 되돌릴 수 있습니다.'
    : info?.next ? `마지막 ${editNames[info.next.kind]} 되돌리기 · 남은 ${info.count}건`
      : '되돌릴 작업이 없습니다.';
}

function select(id) {
  if (!state || (id && !state.get(id))) return;
  selectedId = id;
  layer.select(id);
  sync();
}

function sync() {
  const records = state.snapshot().placements;
  if (selectedId && !state.get(selectedId)) selectedId = null;
  $('count').textContent = `${records.length}대`;
  if ($('summary-vehicles')) $('summary-vehicles').textContent = `${records.length}대`;
  $('empty').hidden = records.length > 0;
  $('vehicles').replaceChildren(...records.map((record) => {
    const li = document.createElement('li'), button = document.createElement('button');
    button.className = 'vehicle-option'; button.type = 'button';
    button.setAttribute('aria-pressed', String(record.id === selectedId));
    button.dataset.vehicleId = record.id;
    const name = document.createElement('strong'), value = document.createElement('small');
    name.textContent = record.label;
    value.textContent = `${record.center_m[0].toFixed(1)}, ${record.center_m[1].toFixed(1)} m`;
    button.append(name,value);
    button.addEventListener('click', () => { cancel(); select(record.id); view.focus(record.center_m,24); });
    li.append(button); return li;
  }));
  const record = selectedId ? state.get(selectedId) : null;
  // 삭제 후 선택 차량이 없어도 되돌리기는 접근할 수 있어야 한다.
  $('selection').hidden = !record && !($('undo') && state.undoInfo().count);
  $('position').hidden = !record;
  for (const id of ['focus','move','delete']) $(id).disabled = !record;
  document.querySelectorAll('[data-nudge]').forEach((button)=>{button.disabled=!record;});
  if (record) {
    $('selection-name').textContent = record.label;
    $('position').textContent = `동 ${record.center_m[0].toFixed(2)}m · 북 ${record.center_m[1].toFixed(2)}m`;
    $('position').dataset.east = record.center_m[0]; $('position').dataset.north = record.center_m[1];
  } else {
    $('selection-name').textContent = '차량 편집';
    $('position').textContent = '';
    delete $('position').dataset.east; delete $('position').dataset.north;
  }
  syncUndo();
  const ids = new Set(records.map((r) => r.id));
  for (const [id,el] of labelNodes) if (!ids.has(id)) { el.remove(); labelNodes.delete(id); }
  for (const record of records) {
    if (!labelNodes.has(record.id)) {
      const el=document.createElement(integrated ? 'button' : 'span');
      el.className='vehicle-label';
      if (integrated) {
        el.type='button';el.title='시험 차량 선택 · 가까이 보기';
        el.addEventListener('click',()=>{
          if (failed || disposed) return;
          const current=state.get(record.id);
          if (current) {cancel();select(record.id);view.focus(current.center_m,24);}
        });
      }
      $('labels').append(el);labelNodes.set(record.id,el);
    }
    const el=labelNodes.get(record.id); el.textContent=record.label; el.classList.toggle('selected',record.id===selectedId);
  }
  view.render();
}

function cancel() {
  const previous = drag;
  drag = null;
  if (previous && view.domElement.hasPointerCapture(previous.pointerId)) view.domElement.releasePointerCapture(previous.pointerId);
  $('viewport').dataset.dragging = 'false';
  setMode('idle');
}

function commitAdd(point, heading) {
  const result = state.add(point,heading,(record) => layer.add(record));
  if (!result.ok) { say(result.reason,'error'); return false; }
  setMode('idle'); select(result.record.id);
  say(`${result.record.label} 추가 완료 · 임시 차량 ${state.snapshot().placements.length}대`);
  return true;
}

function commitMove(id, point) {
  const result = state.move(id,point,(record) => layer.move(record));
  if (!result.ok) { say(`${result.reason} 기존 위치를 유지합니다.`,'error'); return false; }
  setMode('idle'); select(id); say(`${result.record.label} 이동 완료`);
  return true;
}

function deleteSelected() {
  if (!selectedId || failed) return;
  const id=selectedId;
  cancel();
  const result=state.remove(id,(record) => { if (!layer.remove(record.id)) throw new Error('화면에 차량이 없습니다.'); });
  if (!result.ok) { say(result.reason,'error'); return; }
  select(null); say(`${result.record.label} 삭제 완료 · 기본 시설은 그대로 유지됩니다.`);
}

function undoLastEdit() {
  if (failed || disposed || mode !== 'idle' || drag) return;
  const result = state.undo(({kind,record,index,before,target}) => {
    if (!layer.matches(before)) throw new Error('화면과 차량 기록이 다릅니다.');
    if (kind === 'ADD') {
      if (!layer.remove(record.id)) throw new Error('되돌릴 차량이 화면에 없습니다.');
    } else if (kind === 'MOVE') layer.move(record);
    else if (kind === 'DELETE') layer.restore(record,index);
    else throw new Error('지원하지 않는 되돌리기 작업입니다.');
    if (!layer.matches(target)) throw new Error('차량 화면 복원을 확인하지 못했습니다.');
  });
  if (!result.ok) {
    // 화면이 일부만 바뀌었다면 이력을 소비하지 않고 편집을 중단한다.
    if (!layer.matches(state.snapshot().placements)) {
      fail(new Error('되돌리기 중 화면과 차량 기록이 달라졌습니다. 새로고침해 주세요.'));
      return;
    }
    syncUndo(); say(result.reason,'error'); return;
  }
  layer.clearCandidate(); select(null);
  say(`${result.record.label} ${editNames[result.operation]} 되돌리기 완료 · 이전 상태로 복원했습니다.`);
}

function updateCandidate(clientX,clientY,forcedPoint=null) {
  const hit=forcedPoint ? {ok:true,point:forcedPoint} : view.groundPick(clientX,clientY);
  if (!hit.ok) { pending=null; layer.clearCandidate(); say(hit.reason,'error'); view.render(); return null; }
  const record=selectedId ? state.get(selectedId) : null;
  const heading=(mode==='move' || drag) && record ? record.heading_deg : poseForPoint(hit.point).heading;
  const exclude=mode==='move' || drag ? selectedId : null;
  const check=state.check(hit.point,heading,exclude);
  pending={point:hit.point.slice(),heading,check};
  layer.setCandidate(pending.point,heading,check.ok);
  say(check.ok ? '클릭하거나 드래그를 놓아 시험 배치를 확정하세요. Esc로 취소할 수 있습니다.' : check.reason,check.ok?'trial':'error');
  view.render(); return pending;
}

function bindPointer() {
  const canvas=view.domElement;
  const capture={capture:true};
  listen(canvas,'pointerdown',(e) => {
    if (failed || e.button!==0 || !e.isPrimary) return;
    if (mode!=='idle') {
      e.preventDefault(); e.stopImmediatePropagation();
      const candidate=updateCandidate(e.clientX,e.clientY);
      if (!candidate?.check.ok) return;
      if (mode==='add') commitAdd(candidate.point,candidate.heading);
      else if (selectedId) commitMove(selectedId,candidate.point);
      return;
    }
    const picked=rayPick(e.clientX,e.clientY);
    if (!picked) { select(null); return; }
    e.preventDefault(); e.stopImmediatePropagation();
    select(picked.id);
    const hit=view.groundPick(e.clientX,e.clientY);
    if (!hit.ok) return;
    drag={pointerId:e.pointerId,start:[e.clientX,e.clientY],origin:state.get(picked.id).center_m.slice(),ground:hit.point.slice(),moved:false};
    syncUndo();
    view.controls.enabled=false;
    canvas.setPointerCapture(e.pointerId);
  },capture);
  listen(canvas,'pointermove',(e) => {
    if (failed) return;
    if (drag && drag.pointerId===e.pointerId) {
      e.preventDefault(); e.stopImmediatePropagation();
      if (!drag.moved && Math.hypot(e.clientX-drag.start[0],e.clientY-drag.start[1])<4) return;
      drag.moved=true; $('viewport').dataset.dragging='true';
      const hit=view.groundPick(e.clientX,e.clientY);
      if (!hit.ok) { pending=null; layer.clearCandidate(); say(hit.reason+' 기존 위치를 유지합니다.','error'); view.render(); return; }
      updateCandidate(e.clientX,e.clientY,hit.point.map((n,i)=>n+drag.origin[i]-drag.ground[i]));
    } else if (mode!=='idle') updateCandidate(e.clientX,e.clientY);
  },capture);
  listen(canvas,'pointerup',(e) => {
    if (!drag || drag.pointerId!==e.pointerId) return;
    e.preventDefault(); e.stopImmediatePropagation();
    const previous=drag, candidate=pending;
    drag=null;
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    $('viewport').dataset.dragging='false';
    if (previous.moved && candidate?.check.ok) commitMove(selectedId,candidate.point);
    else {
      setMode('idle');
      if (previous.moved) say('이동할 수 없는 위치라 기존 배치를 유지했습니다.','error');
    }
    view.controls.enabled=true;
    syncUndo();
  },capture);
  const abort=(e) => { if (drag && (!e.pointerId || drag.pointerId===e.pointerId)) { cancel(); say('이동을 취소하고 기존 위치를 유지했습니다.'); } };
  listen(canvas,'pointercancel',abort,capture);
  listen(canvas,'lostpointercapture',abort,capture);
  listen(canvas,'pointerleave',() => { if (mode!=='idle' && !drag) { pending=null; layer.clearCandidate(); view.render(); } });
  listen(window,'blur',() => { if (drag || mode!=='idle') { cancel(); say('포커스가 바뀌어 조작을 취소했습니다.'); } });
}

function roadSegments() {
  const roads=site.roads.filter((r)=>r.selected);
  return (roads.length?roads:site.roads).flatMap((road)=>road.points.slice(1).flatMap((b,i)=>{
    const a=road.points[i],len=Math.hypot(b[0]-a[0],b[1]-a[1]);
    return len>0 ? [{a,b,len,road,heading:((Math.atan2(b[0]-a[0],b[1]-a[1])*180/Math.PI)+360)%360}] : [];
  }));
}

async function initialize() {
  const [modules,siteBytes,cameraBytes,profileBytes]=await deadline(Promise.all([
    Promise.all([import('three'),import('three/addons/controls/OrbitControls.js'),import('three/addons/loaders/GLTFLoader.js'),
      import('./state.js'),import('./model-layer.js'),import('./view.js'),import('../../cctv/review-data.js'),
      import('../../cctv/road-directions.js'),import('../../cctv/display.js'),import('../../cctv/preview-layout.js')]),
    readBytes(assetUrl('../../gis/generated/site.json')),readBytes(assetUrl('../../cctv/generated/cameras.json')),readBytes(assetUrl('../generated/model-info.json')),
  ]));
  if (disposed) return;
  const [THREE,{OrbitControls},{GLTFLoader},{createTrialState},{createVehicleLayer,validateVehicleTemplate},{createTrialView},
    {inspectCctvReview},{deriveRoadDirections},{createCctvDisplay},{bindPreviewLayout}]=modules;
  const decode=(bytes)=>JSON.parse(new TextDecoder().decode(bytes));
  site=decode(siteBytes); profile=decode(profileBytes);
  const cameraData=decode(cameraBytes);
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',siteBytes)),(n)=>n.toString(16).padStart(2,'0')).join('');
  const cameras=inspectCctvReview(cameraData,site,hash);
  const roadSites=deriveRoadDirections(cameras,site);
  state=createTrialState({site,profile});
  const gltf=await deadline(new GLTFLoader().loadAsync(assetUrl('../generated/sportage-2020.glb')),(late)=>disposeTree(late.scene));
  if (disposed) { disposeTree(gltf.scene); return; }
  template=gltf.scene;
  validateVehicleTemplate(THREE,template,profile);
  // 통합 화면만 채팅1의 GIS 예시 재질·조명을 사용한다. 개별 차량 시험 화면은 유지한다.
  view=createTrialView({THREE,OrbitControls,container:$('viewport'),site,gisAppearance:integrated,onFailure:fail});
  if (failed || disposed) { view.dispose(); return; }
  layer=createVehicleLayer({THREE,scene:view.scene,template,profile});
  display=createCctvDisplay({THREE,scene:view.scene,renderer:view.renderer},{cameras,roadSites,previewElement:$('preview-screen'),previewClipElements:[$('preview-card')]});
  display.setFrustumVisible(false);
  const cameraLabels=[];
  view.setAfterRender(()=>{
    display.render();
    const canvasRect=view.domElement.getBoundingClientRect();
    const previewRect=$('preview-card').hidden ? null : $('preview-card').getBoundingClientRect();
    const placeLabel=(el,point,height)=>{
      const p=view.project(point,height);
      // HTML 표식이 같은 canvas의 GCTV 미리보기 위에 겹치지 않게 한다.
      const x=canvasRect.left+p.x,y=canvasRect.top+p.y;
      const overlaps=previewRect && x+45>previewRect.left && x-45<previewRect.right && y>previewRect.top && y-25<previewRect.bottom;
      el.hidden=!p.visible || Boolean(overlaps);
      if (!el.hidden) { el.style.left=`${p.x}px`; el.style.top=`${p.y}px`; }
    };
    for (const record of state.snapshot().placements) {
      const el=labelNodes.get(record.id);
      if (!el) continue;
      placeLabel(el,record.center_m,profile.dimensions_m.height+.4);
    }
    for (const {camera,el} of cameraLabels) placeLabel(el,camera.position,2);
  });
  cleanups.push(bindPreviewLayout({scrollElement:window,resizeElements:[$('preview-card')],onRender:()=>view.render()}));
  const fixedMeshes=[];
  view.scene.traverse((o)=>{if(o.isMesh && ['gis_building','gis_building_footprint'].includes(o.userData.role))fixedMeshes.push(o);});
  rayPick=(x,y)=>{
    const ray=view.rayAt(x,y); if (!ray) return null;
    const hit=layer.pick(ray); if (!hit) return null;
    const blocked=ray.intersectObjects(fixedMeshes,false)[0];
    return blocked && blocked.distance<=hit.distance ? null : hit;
  };
  const segments=roadSegments();
  if (!segments.length) throw new Error('시험 방향을 참고할 도로 중심선이 없습니다.');
  poseForPoint=(p)=>{
    let best=null;
    for (const s of segments) {
      const t=Math.max(0,Math.min(1,((p[0]-s.a[0])*(s.b[0]-s.a[0])+(p[1]-s.a[1])*(s.b[1]-s.a[1]))/(s.len*s.len)));
      const point=s.a.map((n,i)=>n+(s.b[i]-n)*t),distance=Math.hypot(point[0]-p[0],point[1]-p[1]);
      if (!best || distance<best.distance) best={...s,point,distance};
    }
    return best;
  };
  const candidatePoints=segments.flatMap((s)=>{
    const count=Math.max(1,Math.ceil(s.len/3));
    return Array.from({length:count},(_,i)=>({point:s.a.map((v,j)=>v+(s.b[j]-v)*(i+.5)/count),heading:s.heading}));
  });
  const bounds=site.bounds, middle=[(bounds[0]+bounds[2])/2,(bounds[1]+bounds[3])/2];
  const initial=candidatePoints.filter((p)=>state.check(p.point,p.heading).ok).sort((a,b)=>Math.hypot(a.point[0]-middle[0],a.point[1]-middle[1])-Math.hypot(b.point[0]-middle[0],b.point[1]-middle[1]))[0];
  view.focus(initial?.point ?? poseForPoint(middle).point,38);
  if (failed || disposed) return;
  for (const road of site.roads.filter((r)=>r.selected)) {
    const option=document.createElement('option'); option.value=road.id; option.textContent=`${road.seg_id} · ${road.name||'대상 도로'}`; $('road-focus').append(option);
  }
  const cameraOptions=new Map();
  cameras.forEach((camera,i)=>roadSites.get(camera.id).directions.forEach((direction,j)=>{
    const key=direction.id,title=`GCTV ${i+1}-${j+1} · ${direction.label}`;
    cameraOptions.set(key,{camera,direction,title});
    if (!integrated) {
      const option=document.createElement('option');option.value=key;option.textContent=title;$('camera').append(option);
    }
  }));
  let activeCameraKey='';
  const selectCamera=(key)=>{
    if (failed || disposed) return;
    cancel();
    if (failed || disposed) return;
    activeCameraKey=key;
    const selected=cameraOptions.get(key);
    $('preview-card').hidden=!selected;
    if (selected) { display.select(selected.camera.id,selected.direction.id); $('preview-title').textContent=selected.title; }
    if ($('camera-focus')) $('camera-focus').disabled=!selected;
    display.setFrustumVisible(Boolean(selected && $('show-frustum')?.checked));
    for (const {camera,el} of cameraLabels) el.setAttribute('aria-pressed',String(camera.id===selected?.camera.id));
    view.render();
  };
  if (!integrated) listen($('camera'),'change',()=>selectCamera($('camera').value));
  listen($('close-preview'),'click',()=>{
    if (!integrated) {$('camera').value='';selectCamera('');return;}
    // 미리보기만 접고 지점·방향 기억은 유지한다. 다음 방향 선택으로 다시 열린다.
    $('preview-card').hidden=true;display.setFrustumVisible(false);view.render();
  });
  if (integrated) {
    const [{bindCameraPicker},{bindAppearanceControls}]=await deadline(Promise.all([
      import('../../integrated/camera-picker.js'),import('../../gis/appearance-controls.js'),
    ]));
    if (failed || disposed) return;
    // 공용 전환 UI는 예외를 호출자에게 돌려주므로 통합 화면의 기존 실패 경로로 연결한다.
    const appearanceView={
      setGisAppearance(next) { try { view.setGisAppearance(next); } catch (error) { fail(error); } },
      getGisAppearance:()=>view.getGisAppearance(),
    };
    cleanups.push(bindAppearanceControls({button:$('appearance-toggle'),note:$('appearance-note'),
      legend:$('data-color-legend'),getView:()=>appearanceView}));
    const picker=bindCameraPicker({root:$('camera-picker'),cameras,roadSites,onSelect:(selection,{focusSite})=>{
      selectCamera(selection.direction.id);
      if (focusSite && !failed && !disposed) view.focus(roadSites.get(selection.siteId).trial_position,45);
    }});
    cleanups.push(()=>picker.dispose());
    $('show-frustum').disabled=false;
    $('summary-roads').textContent=`${site.roads.length}구간`;
    $('summary-buildings').textContent=`${site.buildings.length}개`;
    $('summary-cameras').textContent=`${cameras.length}곳 · ${cameraOptions.size}방향`;
    listen($('camera-focus'),'click',()=>{
      const selected=cameraOptions.get(activeCameraKey);
      if (selected) {cancel();view.focus(selected.direction.position,45);}
    });
    listen($('show-frustum'),'change',()=>{
      display.setFrustumVisible(Boolean(activeCameraKey && !$('preview-card').hidden && $('show-frustum').checked));view.render();
    });
    cameras.forEach((camera,i)=>{
      const el=document.createElement('button');
      el.type='button';el.className='camera-label';el.textContent=`GCTV ${i+1}`;
      el.title=`원본 GIS 위치 · ${camera.label} · 클릭하면 가상 시점 보기`;
      el.setAttribute('aria-pressed','false');
      listen(el,'click',()=>{
        picker.selectSite(camera.id);
      });
      $('labels').append(el);cameraLabels.push({camera,el});
      cleanups.push(()=>el.remove());
    });
  }
  listen($('add'),'click',()=>{cancel();setMode('add');say('차량을 추가할 빈 지면을 클릭하세요.','trial');});
  listen($('quick-add'),'click',()=>{
    cancel();
    const target=[view.controls.target.x,-view.controls.target.z];
    const pick=candidatePoints.filter((p)=>state.check(p.point,p.heading).ok).sort((a,b)=>Math.hypot(a.point[0]-target[0],a.point[1]-target[1])-Math.hypot(b.point[0]-target[0],b.point[1]-target[1]))[0];
    if (!pick) {say('대상 도로 중심선에 시험 조건을 통과하는 빈 위치를 찾지 못했습니다.','error');return;}
    if(commitAdd(pick.point,pick.heading))view.focus(pick.point,24);
  });
  listen($('cancel'),'click',()=>{cancel();say('조작을 취소했습니다.');});
  listen($('move'),'click',()=>{if(selectedId){cancel();setMode('move');say('차량을 옮길 지면을 클릭하세요.','trial');}});
  listen($('delete'),'click',deleteSelected);
  if ($('undo')) listen($('undo'),'click',()=>{try { undoLastEdit(); } catch (error) { fail(error); }});
  listen($('focus'),'click',()=>{const r=state.get(selectedId);if(r)view.focus(r.center_m,22);});
  for (const button of document.querySelectorAll('[data-nudge]')) listen(button,'click',()=>{
    if(!selectedId)return; const r=state.get(selectedId),delta=button.dataset.nudge.split(',').map(Number);cancel();commitMove(r.id,r.center_m.map((n,i)=>n+delta[i]));
  });
  const changeView=(next)=>{cancel();view.setMode(next);$('perspective').setAttribute('aria-pressed',String(next==='perspective'));$('top').setAttribute('aria-pressed',String(next==='top'));};
  listen($('perspective'),'click',()=>changeView('perspective'));
  listen($('top'),'click',()=>changeView('top'));
  listen($('all'),'click',()=>{cancel();view.fitAll();});
  listen($('road-focus'),'change',()=>{
    const road=site.roads.find((r)=>r.id===$('road-focus').value);
    if(road){cancel();view.focus(road.points[Math.floor(road.points.length/2)],38);}
  });
  listen(window,'keydown',(e)=>{
    if(failed || e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey)return;
    if(['INPUT','SELECT','TEXTAREA'].includes(e.target.tagName)||e.target.isContentEditable)return;
    if(e.key==='Escape'){e.preventDefault();cancel();say('조작을 취소하고 기존 배치를 유지했습니다.');return;}
    if(!selectedId)return;
    if(e.key==='Delete'){e.preventDefault();deleteSelected();return;}
    const delta={ArrowUp:[0,1],ArrowDown:[0,-1],ArrowLeft:[-1,0],ArrowRight:[1,0]}[e.key];
    if(delta){e.preventDefault();const record=state.get(selectedId);cancel();commitMove(record.id,record.center_m.map((n,i)=>n+delta[i]));}
  });
  bindPointer();
  buttonIds.forEach((id)=>{$(id).disabled=false;});
  $('facility-count').textContent=`고정 건물 ${site.buildings.length}개 · GCTV ${cameras.length}곳`;
  $('loading').hidden=true;
  setMode('idle');sync();
  if (failed || disposed) return;
  if (integrated) {
    view.fitAll();
    if (failed || disposed) return;
    say('통합 화면 준비 완료 · 차량 없이 시작합니다. 필요할 때 차량 추가 버튼으로 배치하세요.','trial');
  } else {
    say('준비 완료 · 차량을 추가해 이동·삭제를 시험해 보세요. 실제 통행 판정은 수행하지 않습니다.','trial');
  }
}

window.addEventListener('pagehide',cleanup);
window.addEventListener('pageshow',(e)=>{if(e.persisted)location.reload();});
initialize().catch(fail);
