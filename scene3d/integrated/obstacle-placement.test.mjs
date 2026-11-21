import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {createTrialState} from '../vehicles/playground/state.js';
import {syntheticTrialRoad} from '../fixtures/trial-road.js';
import {isFireEngineProfile} from '../vehicles/catalog.js';
import {cubeFromGroundDrag} from '../vehicles/playground/obstacle-drag.js';
import {cubeResizeFromGroundDrag} from '../vehicles/playground/obstacle-resize-drag.js';
import {createRotatePointer,readAngleInput,rotateKey,ROTATE_STEP_DEG} from '../app/press.js';

// 실제 main 컨트롤러·큐브 기하·상태를 연결한다. DOM·광선·GPU 표시는 합성 대역이며
// 실제 화면의 축·치수와 촬영 출력은 model-layer 검사 및 브라우저 검증에서 확인한다.
const source=readFileSync(new URL('../vehicles/playground/main.js',import.meta.url),'utf8').replaceAll('\r\n','\n');
const html=readFileSync(new URL('./index.html',import.meta.url),'utf8');
function between(startText,endText) {
  const start=source.indexOf(startText),end=source.indexOf(endText,start+startText.length);
  assert.ok(start>=0 && end>start,`실제 컨트롤러 경계: ${startText}`);
  return source.slice(start,end);
}
const controller=[
  between('function say(', 'function disposeTree('),
  between('function setMode(', 'function roadSegments('),
  between("  if ($('obstacle-resize-form'))", "  if($('focus'))listen"),
  between("  listen(window,'keydown'", '  bindPointer();'),
].join('\n');
const copy=record=>structuredClone(record);

function element(tagName='BUTTON') {
  const listeners=new Map(),classes=new Set();
  return {
    tagName,value:'',hidden:false,disabled:false,textContent:'',dataset:{},children:[],
    classList:{contains:name=>classes.has(name),toggle(name,on){on?classes.add(name):classes.delete(name);}},
    setAttribute(){},append(...items){this.children.push(...items);},
    replaceChildren(...items){this.children=items;},closest:()=>null,remove(){},blur(){},
    addEventListener(name,handler){if(!listeners.has(name))listeners.set(name,[]);listeners.get(name).push(handler);},
    removeEventListener(name,handler){listeners.set(name,(listeners.get(name)??[]).filter(item=>item!==handler));},
    emit(name,event){for(const handler of listeners.get(name)??[])handler(event);},
  };
}
function pointer(x,y,changes={}) {
  return {pointerId:1,isPrimary:true,button:0,buttons:1,clientX:x,clientY:y,shiftKey:false,
    preventDefault(){this.defaultPrevented=true;},stopImmediatePropagation(){this.stopped=true;},...changes};
}
function fixture({site={bounds:[-40,-40,40,40],buildings:[]},existing=false}={}) {
  const nodes=new Map([...html.matchAll(/<([\w-]+)\b[^>]*\bid="([^"]+)"/g)]
    .map(([,tag,id])=>[id,element(tag.toUpperCase())]));
  const get=id=>{assert.ok(nodes.has(id),`화면 DOM ${id}`);return nodes.get(id);};
  const canvas=element('CANVAS'),window=element('WINDOW'),captures=new Set(),records=new Map();
  const document={activeElement:null,createElement:tag=>element(tag.toUpperCase()),querySelectorAll:()=>[]};
  canvas.setPointerCapture=id=>captures.add(id);
  canvas.hasPointerCapture=id=>captures.has(id);
  canvas.releasePointerCapture=id=>{captures.delete(id);canvas.emit('lostpointercapture',{pointerId:id});};
  const state=createTrialState({site:{kind:'SYNTHETIC_FIXTURE',...site,
    ...(site.roads===undefined?{roads:syntheticTrialRoad(site.bounds)}:{})},
    profile:{model_id:'synthetic-car',name:'합성 차량',dimensions_m:{length:4,body_width:1.8,mirror_width:2,height:1.5}}});
  const failures=[],candidates=[];
  let failAdd=false,renderFailure=false,groundEnabled=true,handleHit=false,pickedId=null,resizeFault=null,resizeCorner=null;
  const draw=record=>records.set(record.id,copy(record));
  const layer={
    candidate:null,handle:null,
    add(record){if(failAdd)throw new Error('합성 큐브 표시 실패');draw(record);},move:draw,
    resize(record){if(resizeFault)resizeFault(record,draw);else draw(record);},
    remove:id=>records.delete(id),restore(record,index){
      const ordered=[...records];ordered.splice(index,0,[record.id,copy(record)]);
      records.clear();ordered.forEach(([id,item])=>records.set(id,item));
    },
    matches:expected=>JSON.stringify(expected)===JSON.stringify([...records.values()]),
    select(id){this.selected=id;},clearCandidate(){this.candidate=null;},
    setCandidate(center,heading,ok,modelId){this.candidate={kind:'vehicle',center:[...center],heading,ok,modelId};candidates.push(this.candidate);},
    setObstacleCandidate(center,side,ok,heading=0){this.candidate={kind:'cube',center:[...center],side,ok,heading};candidates.push(this.candidate);},
    showRotateHandle(record){this.handle=copy(record);},hideRotateHandle(){this.handle=null;},
    showResizeHandles(record){this.resizeHandles=copy(record);},hideResizeHandles(){this.resizeHandles=null;},
    pickResizeHandle:()=>resizeCorner?{corner:[...resizeCorner]}:null,
    pickRotateArrow:()=>handleHit,
  };
  const previous=existing?state.add([-15,-15],0,layer.add).record:null;
  const context={state,layer,document,window,$:id=>nodes.get(id)??null,labelNodes:new Map(),cleanups:[],fixedMeshes:[],
    createRotatePointer,readAngleInput,rotateKey,ROTATE_STEP_DEG,cubeFromGroundDrag,cubeResizeFromGroundDrag,
    isFireEngineProfile,profile:{model_id:'synthetic-car'},
    selectedId:previous?.id??null,selectedModelId:'synthetic-car',mode:'idle',drag:null,pending:null,
    rotatePointer:null,rotatePointerId:null,virtualCameraEditor:null,failed:false,disposed:false,integrated:true,sceneCaptureBusy:false,scenarioBusy:false,
    buildToolbar:null,virtualEditState:{selectedId:null,mode:'idle'},
    view:{domElement:canvas,controls:{enabled:true},focus(){},rayAt:(x,y)=>({x,y}),
      groundPick:(x,y)=>groundEnabled?{ok:true,point:[x,y]}:{ok:false,reason:'합성 지면 없음'},
      groundPlanePick:(x,y)=>groundEnabled?{ok:true,point:[x,y]}:{ok:false,reason:'합성 지면 없음'},
      render(){if(renderFailure){renderFailure=false;context.fail(new Error('합성 렌더 실패'));}},
    },
    rayPick:()=>pickedId?{id:pickedId}:null,poseForPoint:point=>({point,heading:0}),
    fail(error){context.failed=true;context.disposed=true;failures.push(error.message);
      for(const cleanup of context.cleanups.splice(0).reverse())cleanup();
      context.view.controls.enabled=false;
      get('status').textContent=`합성 준비 실패: ${error.message}`;
    },
  };
  runInNewContext(controller,context);
  context.bindPointer();context.setMode('idle');
  return {context,state,layer,canvas,get,records,failures,candidates,captures,previous,
    start(){context.cancel();context.setMode('obstacle');},
    emit(name,event){canvas.emit(name,event);return event;},
    blur(){window.emit('blur',{});},
    key(key){window.emit('keydown',{key,code:key,target:element(),preventDefault(){}});},
    ground(enabled){groundEnabled=enabled;},handle(enabled){handleHit=enabled;},pick(id){pickedId=id;},
    resizeHandle(corner){resizeCorner=corner;},
    failAdding(){failAdd=true;},failNextRender(){renderFailure=true;},
    failResize(callback){resizeFault=callback;},
  };
}
function assertIdle(f) {
  assert.equal(f.context.mode,'idle');assert.equal(f.context.drag,null);assert.equal(f.context.pending,null);
  assert.equal(f.layer.candidate,null);assert.equal(f.captures.size,0);
  assert.equal(f.context.view.controls.enabled,true);assert.deepEqual(f.failures,[]);
}
function drawCube(f,anchor=[0,0],end=[2,5]) {
  f.start();f.emit('pointerdown',pointer(...anchor));f.emit('pointermove',pointer(...end));
  f.emit('pointerup',pointer(...end,{buttons:0}));
  return f.state.get(f.context.selectedId);
}

test('실제 지면 드래그는 m 치수를 미리보기한 뒤 한 번 확정하고 Undo한다',()=>{
  const f=fixture(),empty=f.state.snapshot();
  f.start();const down=f.emit('pointerdown',pointer(0,0));
  assert.equal(down.defaultPrevented,true);assert.equal(down.stopped,true);
  assert.equal(f.context.drag.kind,'obstacle');assert.equal(f.context.view.controls.enabled,false);
  assert.equal(f.captures.has(1),true);
  f.emit('pointermove',pointer(2,5));
  assert.deepEqual(f.layer.candidate,{kind:'cube',center:[2.5,2.5],side:5,ok:true,heading:0});
  assert.match(f.get('obstacle-size').textContent,/5\.00m/);
  assert.deepEqual(f.state.snapshot(),empty);assert.equal(f.state.undoInfo().count,0);
  f.emit('pointerup',pointer(3,6,{buttons:0}));
  assertIdle(f);
  const [record]=f.state.snapshot().placements;
  assert.deepEqual(record.center_m,[3,3]);
  assert.deepEqual(record.dimensions_m,{length:6,width:6,height:6});
  assert.equal(record.object_role,'obstruction');assert.equal(record.source_kind,'OBSTACLE_TRIAL');
  assert.equal(f.context.selectedId,record.id);assert.equal(f.state.undoInfo().count,1);
  assert.equal(f.layer.matches([record]),true);
  f.context.undoLastEdit();assert.deepEqual(f.state.snapshot(),empty);assert.equal(f.records.size,0);
});

for(const cancelKind of ['Escape','blur','pointercancel','lostpointercapture']) {
  test(`${cancelKind}로 장애물 드래그를 취소하면 기존 객체와 이력이 유지된다`,()=>{
    const f=fixture({existing:true}),before=f.state.snapshot(),history=f.state.undoInfo();
    f.start();f.emit('pointerdown',pointer(0,0));f.emit('pointermove',pointer(2,5));
    if(cancelKind==='Escape')f.key('Escape');
    else if(cancelKind==='blur')f.blur();
    else f.emit(cancelKind,{pointerId:1});
    assertIdle(f);assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
    assert.equal(f.context.selectedId,f.previous.id);
    f.emit('pointerup',pointer(2,5,{buttons:0}));
    assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  });
}

test('크기 없는 클릭·지면 상실·건물 겹침·범위 이탈은 큐브를 확정하지 않는다',()=>{
  const cases=[
    {name:'클릭',end:null},
    {name:'지면 상실',end:[2,5],loseGround:true},
    {name:'건물',end:[2,5],site:{bounds:[-40,-40,40,40],buildings:[{polygons:[[[[2,2],[4,2],[4,4],[2,4]]]]}]}},
    {name:'범위',end:[20,20],site:{bounds:[-10,-10,10,10],buildings:[]}},
  ];
  for(const item of cases) {
    const f=fixture({site:item.site}),before=f.state.snapshot();
    f.start();f.emit('pointerdown',pointer(0,0));
    if(item.end)f.emit('pointermove',pointer(...item.end));
    if(item.loseGround)f.ground(false);
    f.emit('pointerup',pointer(...(item.end??[0,0]),{buttons:0}));
    assertIdle(f);assert.deepEqual(f.state.snapshot(),before,item.name);assert.equal(f.state.undoInfo().count,0);
  }
});

test('기존 일반 차량과 큐브의 충돌 후보는 붉게 표시하고 기존 상태를 보존한다',()=>{
  const f=fixture({existing:true}),before=f.state.snapshot();
  f.start();f.emit('pointerdown',pointer(-17,-17));f.emit('pointermove',pointer(-11,-11));
  assert.equal(f.layer.candidate.ok,false);assert.equal(f.context.pending.check.code,'OVERLAP_TRIAL_VEHICLE');
  f.emit('pointerup',pointer(-11,-11,{buttons:0}));assertIdle(f);assert.deepEqual(f.state.snapshot(),before);
});

test('다른 포인터·보조 버튼·비주 포인터 뗌은 진행 중 큐브를 확정하지 않는다',()=>{
  const f=fixture(),before=f.state.snapshot();
  f.start();f.emit('pointerdown',pointer(0,0));f.emit('pointermove',pointer(2,5));
  for(const changes of [{pointerId:2},{button:2},{isPrimary:false}]) {
    f.emit('pointerup',pointer(2,5,{buttons:0,...changes}));
    assert.deepEqual(f.state.snapshot(),before);
    assert.equal(f.context.drag?.pointerId,1);
  }
  f.emit('pointerup',pointer(2,5,{buttons:0}));assertIdle(f);assert.equal(f.state.snapshot().placements.length,1);
});

test('큐브 이동·삼각형 우클릭 회전은 큐브 후보 치수를 유지하고 삭제·Undo로 같은 배치를 복원한다',()=>{
  const f=fixture(),cube=drawCube(f,[0,0],[0,4]),original=f.state.snapshot();
  assert.equal(cube.dimensions_m.length,4);
  f.context.setMode('move');f.context.updateCandidate(12,12);
  assert.deepEqual(f.layer.candidate,{kind:'cube',center:[12,12],side:4,ok:true,heading:0});
  f.context.commitMove(cube.id,[12,12]);assertIdle(f);
  f.handle(true);
  f.emit('pointerdown',pointer(12,22,{button:2,buttons:2}));
  f.emit('pointermove',pointer(22,12,{button:2,buttons:2}));
  assert.equal(f.layer.candidate.kind,'cube');assert.equal(f.layer.candidate.side,4);
  assert.equal(f.layer.candidate.heading,90);
  f.emit('pointerup',pointer(22,12,{button:2,buttons:0}));assertIdle(f);
  assert.equal(f.state.get(cube.id).heading_deg,90);
  f.context.deleteSelected();assert.equal(f.state.get(cube.id),null);
  f.context.undoLastEdit();assert.equal(f.state.get(cube.id).heading_deg,90);
  f.context.undoLastEdit();assert.equal(f.state.get(cube.id).heading_deg,0);
  f.context.undoLastEdit();assert.deepEqual(f.state.snapshot(),original);
  assert.equal(f.layer.matches(original.placements),true);
});

test('큐브 화면 추가 실패는 저장된 객체와 Undo 이력을 바꾸지 않는다',()=>{
  const f=fixture({existing:true}),before=f.state.snapshot(),history=f.state.undoInfo();
  f.failAdding();drawCube(f);
  assertIdle(f);assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  assert.equal(f.layer.matches(before.placements),true);assert.equal(f.get('status').dataset.state,'error');
});

test('뗌의 마지막 미리보기 렌더 실패 뒤에는 큐브를 추가하거나 실패 상태를 덮지 않는다',()=>{
  const f=fixture({existing:true}),before=f.state.snapshot(),history=f.state.undoInfo();
  f.start();f.emit('pointerdown',pointer(0,0));f.emit('pointermove',pointer(2,5));
  f.failNextRender();f.emit('pointerup',pointer(3,6,{buttons:0}));
  assert.equal(f.context.failed,true);assert.equal(f.context.disposed,true);
  assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  assert.equal(f.context.view.controls.enabled,false);
  assert.match(f.get('status').textContent,/합성 준비 실패: 합성 렌더 실패/);
});

function placedCube(f,center=[1,1]) {
  const result=f.state.addObstacle(center,2,f.layer.add);
  assert.equal(result.ok,true);f.context.select(result.record.id);return result.record;
}

function resize(f,value) {
  f.get('obstacle-side').value=String(value);
  f.get('obstacle-resize-form').emit('submit',{preventDefault(){}});
}
function assertPreserved(f,before,history) {
  assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  assert.equal(f.layer.matches(before.placements),true);assert.deepEqual(f.failures,[]);
}

test('선택 상자 입력은 세 치수·목록·표시를 바꾸고 기존 편집과 Undo를 이어간다',()=>{
  const f=fixture(),cube=placedCube(f),initial=f.state.snapshot();
  assert.equal(f.get('obstacle-resize-form').hidden,false);
  resize(f,3.25);
  const resized=f.state.snapshot();
  assert.deepEqual(resized.placements[0],{...cube,dimensions_m:{length:3.25,width:3.25,height:3.25}});
  assert.equal(f.layer.matches(resized.placements),true);
  assert.match(f.get('selection-dimensions').textContent,/3.25 × 폭 3.25 × 높이 3.25 m/);
  assert.match(f.get('vehicles').children[0].children[0].children[1].textContent,/3.25m/);
  assert.match(f.get('undo-note').textContent,/크기 변경/);
  f.context.commitMove(cube.id,[10,10]);const moved=f.state.snapshot();
  f.context.rotateSelected(31);const rotated=f.state.snapshot();
  f.context.deleteSelected();assert.equal(f.state.snapshot().placements.length,0);
  for(const expected of [rotated,moved,resized,initial]) {
    f.context.undoLastEdit();assert.deepEqual(f.state.snapshot(),expected);
    assert.equal(f.layer.matches(expected.placements),true);
  }
  assert.equal(f.state.undoInfo().count,1);
});

for(const action of ['button','Escape','same']) {
  test(`크기 ${action} 취소·동일값은 치수·자세와 Undo를 보존한다`,()=>{
    const f=fixture(),cube=placedCube(f);
    f.context.rotateSelected(37);
    const before=f.state.snapshot(),history=f.state.undoInfo();
    f.get('obstacle-side').value='7';
    if(action==='button')f.get('cancel-resize').emit('click',{});
    else if(action==='Escape')f.get('obstacle-side').emit('keydown',{key:'Escape',preventDefault(){},stopPropagation(){}});
    else resize(f,2);
    assert.equal(f.get('obstacle-side').value,'2');assertPreserved(f,before,history);
    f.context.undoLastEdit();assert.equal(f.state.get(cube.id).heading_deg,0);
  });
}

test('크기 입력 오류·객체 충돌·도로 이탈은 화면과 이전 이력을 보존한다',()=>{
  for(const value of ['',0,-1,'Infinity','bad']) {
    const f=fixture();placedCube(f);
    const before=f.state.snapshot(),history=f.state.undoInfo();resize(f,value);
    assertPreserved(f,before,history);assert.match(f.get('status').textContent,/기존 크기/);
  }
  const f=fixture(),cube=placedCube(f);
  assert.equal(f.state.addObstacle([4,1],2,f.layer.add).ok,true);
  f.context.select(cube.id);
  const before=f.state.snapshot(),history=f.state.undoInfo();resize(f,4);
  assertPreserved(f,before,history);assert.match(f.get('status').textContent,/겹/);
  const road={width_display:{status:'GIS_DERIVED_MIN_WIDTH',width_m:4,
    polygons:[[[[-2,-30],[2,-30],[2,30],[-2,30],[-2,-30]]]]}};
  const g=fixture({site:{bounds:[-40,-40,40,40],buildings:[],roads:[road]}});
  placedCube(g,[0,0]);g.context.rotateSelected(45);
  const onRoad=g.state.snapshot(),roadHistory=g.state.undoInfo();resize(g,3);
  assertPreserved(g,onRoad,roadHistory);assert.match(g.get('status').textContent,/도로/);
});

test('크기 적용 중 표시 실패는 부분 갱신을 복원하고 기존 Undo를 남긴다',()=>{
  const f=fixture();placedCube(f);
  const before=f.state.snapshot(),history=f.state.undoInfo();let first=true;
  f.failResize((record,draw)=>{draw(record);if(first){first=false;throw new Error('합성 부분 갱신 실패');}});
  resize(f,4);assertPreserved(f,before,history);assert.match(f.get('status').textContent,/기존 크기/);
});

test('차량 선택 시 크기 양식을 숨기고 강제 제출도 고정 제원을 바꾸지 않는다',()=>{
  const f=fixture({existing:true});f.context.sync();
  const before=f.state.snapshot(),history=f.state.undoInfo();
  assert.equal(f.get('obstacle-resize-form').hidden,true);
  assert.equal(f.get('obstacle-side').disabled,true);assert.match(f.get('selection-dimensions').textContent,/고정 제원/);
  resize(f,3);assertPreserved(f,before,history);
});

function startResize(f,start=[2,2],corner=[1,1]) {
  f.resizeHandle(corner);const event=f.emit('pointerdown',pointer(...start));
  assert.equal(event.defaultPrevented,true);assert.equal(event.stopped,true);
  assert.equal(f.context.mode,'resize');assert.equal(f.context.drag.kind,'resize');
  assert.equal(f.get('viewport').dataset.resizing,'true');
  assert.equal(f.context.view.controls.enabled,false);
}

test('모서리 드래그는 미리보기만 바꾸고 마지막 뗀 좌표의 치수를 한 번 확정·Undo한다',()=>{
  const f=fixture(),cube=placedCube(f),before=f.state.snapshot(),history=f.state.undoInfo();
  startResize(f);f.emit('pointermove',pointer(6,2));
  assertPreserved(f,before,history);assert.equal(f.layer.candidate.side,6);
  assert.equal(f.layer.resizeHandles.dimensions_m.length,6);
  assert.match(f.get('resize-live-size').textContent,/미리보기.*6.00m/);
  assert.equal(f.get('resize-live-size').dataset.state,'valid');
  for(const id of ['undo','move','delete','rotation-heading','apply-resize'])assert.equal(f.get(id).disabled,true,id);
  f.key('Delete');f.key('ArrowUp');f.key('q');assertPreserved(f,before,history);
  f.context.undoLastEdit();assertPreserved(f,before,history);
  f.emit('pointerup',pointer(6,3,{buttons:0}));assertIdle(f);
  assert.equal(f.get('viewport').dataset.resizing,'false');
  assert.deepEqual(f.state.get(cube.id),{...cube,dimensions_m:{length:7,width:7,height:7}});
  assert.equal(f.state.undoInfo().count,history.count+1);assert.equal(f.layer.matches(f.state.snapshot().placements),true);
  f.context.undoLastEdit();assertPreserved(f,before,history);
});

for(const cancelKind of ['Escape','blur','pointercancel','lostpointercapture']) {
  test(`모서리 ${cancelKind} 취소는 치수·위치·방향과 이력을 보존한다`,()=>{
    const f=fixture();placedCube(f);f.context.rotateSelected(33);
    const before=f.state.snapshot(),history=f.state.undoInfo();startResize(f);
    f.emit('pointermove',pointer(6,2));assertPreserved(f,before,history);
    if(cancelKind==='Escape')f.key('Escape');
    else if(cancelKind==='blur')f.blur();
    else f.emit(cancelKind,{pointerId:1});
    assertIdle(f);assertPreserved(f,before,history);
    assert.equal(f.get('viewport').dataset.resizing,'false');
    f.emit('pointerup',pointer(6,2,{buttons:0}));assertPreserved(f,before,history);
  });
}

test('유효 미리보기 뒤 최종 크기가 잘못되거나 충돌·도로 이탈·평면 상실이면 변경을 거부한다',()=>{
  for(const kind of ['size','overlap','road','plane']) {
    const road={width_display:{status:'GIS_DERIVED_MIN_WIDTH',width_m:4,
      polygons:[[[[-2,-30],[2,-30],[2,30],[-2,30],[-2,-30]]]]}};
    const f=kind==='road'?fixture({site:{bounds:[-40,-40,40,40],buildings:[],roads:[road]}}):fixture();
    const cube=placedCube(f,kind==='road'?[0,0]:[1,1]);
    if(kind==='overlap')assert.equal(f.state.addObstacle([5,1],2,f.layer.add).ok,true);
    f.context.select(cube.id);const before=f.state.snapshot(),history=f.state.undoInfo();
    startResize(f);f.emit('pointermove',pointer(6,-1));
    assert.equal(f.layer.candidate.side,3);assert.equal(f.layer.candidate.ok,true);
    if(kind==='plane')f.ground(false);
    f.emit('pointerup',pointer(kind==='size'?-2:6,2,{buttons:0}));
    assertIdle(f);assertPreserved(f,before,history);
    assert.equal(f.get('status').dataset.state,'error');
  }
});

test('모서리 클릭만 하거나 다른 포인터·보조 버튼으로 뗄 때는 치수를 확정하지 않는다',()=>{
  const f=fixture();placedCube(f);const before=f.state.snapshot(),history=f.state.undoInfo();
  startResize(f);f.emit('pointerup',pointer(2,2,{buttons:0}));assertIdle(f);assertPreserved(f,before,history);
  startResize(f);f.emit('pointermove',pointer(6,2));
  const pending=f.context.pending,candidate=f.layer.candidate;
  for(const changes of [{pointerId:2},{isPrimary:false}]) {
    f.emit('pointermove',pointer(-20,-20,changes));
    assert.equal(f.context.pending,pending);assert.equal(f.layer.candidate,candidate);
  }
  for(const changes of [{pointerId:2},{button:2},{isPrimary:false}]) {
    f.emit('pointerup',pointer(6,2,{buttons:0,...changes}));
    assert.equal(f.context.mode,'resize');assertPreserved(f,before,history);
  }
  f.key('Escape');assertIdle(f);assertPreserved(f,before,history);
});

test('모서리 미리보기 렌더 실패는 크기 확정이나 이력 소비로 이어지지 않는다',()=>{
  const f=fixture();placedCube(f);const before=f.state.snapshot(),history=f.state.undoInfo();
  startResize(f);f.emit('pointermove',pointer(6,2));f.failNextRender();
  f.emit('pointerup',pointer(6,3,{buttons:0}));
  assert.equal(f.context.failed,true);assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  assert.equal(f.records.values().next().value.dimensions_m.length,2);
});
