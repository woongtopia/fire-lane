import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {createTrialState} from '../vehicles/playground/state.js';
import {syntheticTrialRoad} from '../fixtures/trial-road.js';
import {isFireEngineProfile} from '../vehicles/catalog.js';
import {createRotatePointer,readAngleInput,rotateKey,ROTATE_STEP_DEG} from '../app/press.js';

// 실제 통합 컨트롤러·공용 회전 포인터·배치 상태를 실행한다. DOM·차량 화면·광선/지면·오류 정리는
// 합성 대역이며, 모델 자세 적용·GPU 렌더링 검증은 model-layer 테스트와 브라우저 검사가 담당한다.
const source=readFileSync(new URL('../vehicles/playground/main.js',import.meta.url),'utf8').replaceAll('\r\n','\n');
function between(startText,endText) {
  const start=source.indexOf(startText),end=source.indexOf(endText,start+startText.length);
  assert.ok(start>=0 && end>start,`공유 포인터 제어 경계: ${startText}`);
  return source.slice(start,end);
}
const controller=[
  between('function say(', 'function disposeTree('),
  between('function setMode(', 'function roadSegments('),
  between("  listen(window,'keydown'", '  bindPointer();'),
].join('\n');
const html=readFileSync(new URL('./index.html',import.meta.url),'utf8');
const copy=record=>({...record,center_m:[...record.center_m],dimensions_m:{...record.dimensions_m}});

function element(tagName='BUTTON') {
  const attributes=new Map(),classes=new Set(),listeners=new Map();
  return {
    tagName,value:'',disabled:false,hidden:false,textContent:'',dataset:{},children:[],listeners,
    classList:{contains:name=>classes.has(name),toggle(name,on){on?classes.add(name):classes.delete(name);}},
    setAttribute(name,value){attributes.set(name,String(value));},
    append(...children){this.children.push(...children);},replaceChildren(...children){this.children=children;},
    addEventListener(name,handler,options){
      if(!listeners.has(name))listeners.set(name,[]);
      listeners.get(name).push({handler,options});
    },
    removeEventListener(name,handler){listeners.set(name,(listeners.get(name)??[]).filter(entry=>entry.handler!==handler));},
    emit(name,event){for(const {handler} of listeners.get(name)??[])handler(event);},
    closest:()=>null,remove(){},
  };
}

function pointer(heading,{radius=10,...changes}={}) {
  const radians=heading*Math.PI/180;
  return {
    pointerId:1,isPrimary:true,button:2,buttons:2,shiftKey:false,
    // 합성 위쪽 시점: 화면 아래(+y)는 지면 남쪽(-north)이다.
    clientX:Math.sin(radians)*radius,clientY:-Math.cos(radians)*radius,
    preventDefault(){this.defaultPrevented=true;},stopImmediatePropagation(){this.stopped=true;},
    ...changes,
  };
}

function fixture({heading=0,site={bounds:[-40,-40,40,40],buildings:[]},neighbor=null}={}) {
  const nodes=new Map([...html.matchAll(/<([\w-]+)\b[^>]*\bid="([^"]+)"/g)]
    .map(([,tag,id])=>[id,element(tag.toUpperCase())]));
  const get=id=>{assert.ok(nodes.has(id),`화면 DOM 접점: ${id}`);return nodes.get(id);};
  const document={activeElement:null,createElement:tag=>element(tag.toUpperCase()),querySelectorAll:()=>[]};
  const canvas=element('CANVAS'),window=element('WINDOW'),captures=new Set(),captureLog=[];
  canvas.setPointerCapture=id=>{captures.add(id);captureLog.push(['capture',id]);};
  canvas.hasPointerCapture=id=>captures.has(id);
  canvas.releasePointerCapture=id=>{
    captures.delete(id);captureLog.push(['release',id]);
    // 캡처 해제 직후의 사건도 회전을 다시 취소하거나 확정하지 않아야 한다.
    canvas.emit('lostpointercapture',{pointerId:id});
  };
  const state=createTrialState({
    site:{kind:'SYNTHETIC_FIXTURE',...site,
      ...(site.roads===undefined?{roads:syntheticTrialRoad(site.bounds)}:{})},
    profile:{model_id:'synthetic-car',name:'합성 시험 차량',dimensions_m:{length:4,body_width:1.8,mirror_width:2,height:1.5}},
  });
  const records=new Map(),failures=[],moves=[],candidates=[],handlePicks=[];
  const draw=record=>records.set(record.id,copy(record));
  const layer={
    candidate:null,handle:null,add:draw,
    move(record){moves.push(copy(record));draw(record);},
    remove:id=>records.delete(id),
    restore(record,index){
      const ordered=[...records];draw(record);ordered.splice(index,0,[record.id,records.get(record.id)]);
      records.clear();ordered.forEach(([id,value])=>records.set(id,value));
    },
    matches(expected){
      const actual=[...records.values()];
      return expected.length===actual.length && expected.every((record,index)=>record.id===actual[index]?.id
        && record.heading_deg===actual[index].heading_deg
        && record.center_m.every((value,axis)=>value===actual[index].center_m[axis]));
    },
    select(id){this.selected=id;},
    clearCandidate(){this.candidate=null;},
    setCandidate(center,angle,ok,modelId){this.candidate={center:[...center],heading:angle,ok,modelId};candidates.push(this.candidate);},
    showRotateHandle(pose){this.handle=copy(pose);},hideRotateHandle(){this.handle=null;},
    pickRotateArrow(ray,occluders){handlePicks.push({ray,occluders});return true;},
  };
  const added=state.add([0,0],heading,layer.add);assert.equal(added.ok,true);
  if(neighbor)assert.equal(state.add(neighbor,0,layer.add).ok,true);
  let planeEnabled=true,renderCount=0,renderFailure=null;
  const fixedMeshes=[{name:'합성 고정시설'}];
  const context={
    isFireEngineProfile,profile:{model_id:'synthetic-car'},
    state,layer,document,window,$:id=>nodes.get(id)??null,labelNodes:new Map(),cleanups:[],fixedMeshes,
    createRotatePointer,readAngleInput,rotateKey,ROTATE_STEP_DEG,
    selectedId:added.record.id,selectedModelId:'synthetic-car',mode:'idle',drag:null,pending:null,
    rotatePointer:null,rotatePointerId:null,virtualCameraEditor:null,failed:false,disposed:false,integrated:true,sceneCaptureBusy:false,scenarioBusy:false,
    buildToolbar:null,captureWorker:null,virtualEditState:{selectedId:null,mode:'idle'},
    view:{
      domElement:canvas,controls:{enabled:true},render(){
        renderCount++;
        if(renderFailure){const error=renderFailure;renderFailure=null;context.fail(error);}
      },focus(){},
      rayAt:(x,y)=>({x,y}),
      groundPlanePick:(x,y)=>planeEnabled && !context.disposed?{ok:true,point:[x,-y]}:{ok:false,reason:'합성 평면 교점 없음'},
      groundPick:()=>assert.fail('삼각형 조작이 배치 지면 선택으로 넘어가면 안 됩니다.'),
    },
    rayPick:()=>assert.fail('삼각형 조작이 차량 선택으로 넘어가면 안 됩니다.'),
    poseForPoint:()=>assert.fail('삼각형 조작에 추가 차량의 방향을 사용하면 안 됩니다.'),
    fail(error){
      context.failed=true;context.disposed=true;failures.push(error.message);
      for(const cleanup of context.cleanups.splice(0).reverse())cleanup();
      context.view.controls.enabled=false;
      get('status').textContent=`합성 화면 준비 실패: ${error.message}`;get('status').dataset.state='error';
    },
  };
  runInNewContext(controller,context);
  context.bindPointer();context.select(added.record.id);context.setMode('idle');
  return {
    context,state,layer,canvas,get,records,failures,moves,candidates,captures,captureLog,handlePicks,fixedMeshes,
    id:added.record.id,renders:()=>renderCount,setPlaneEnabled:enabled=>{planeEnabled=enabled;},
    failNextRender:message=>{renderFailure=new Error(message);},
    emit(name,event){canvas.emit(name,event);return event;},
    blur(){window.emit('blur',{});},
    key(key,changes={}){
      const event={key,code:`Key${key.toUpperCase()}`,target:element(),preventDefault(){this.defaultPrevented=true;},...changes};
      window.emit('keydown',event);return event;
    },
  };
}

function assertIdle(f) {
  assert.equal(f.context.mode,'idle');assert.equal(f.context.rotatePointerId,null);
  assert.equal(f.context.rotatePointer.holding(),false);assert.equal(f.context.pending,null);
  assert.equal(f.layer.candidate,null);assert.equal(f.context.view.controls.enabled,true);
  assert.equal(f.get('viewport').dataset.rotating,'false');assert.equal(f.captures.size,0);
  assert.deepEqual(f.failures,[]);
}

test('자동 촬영 중에는 좌우 드래그가 편집을 시작하지 않고 해제 후 회전을 다시 허용한다',()=>{
  const f=fixture(),before=f.state.snapshot(),history=f.state.undoInfo();
  f.context.sceneCaptureBusy=true;f.context.view.controls.enabled=false;
  for(const button of [0,2]) {
    const buttons=button===0?1:2;
    f.emit('pointerdown',pointer(0,{button,buttons}));
    f.emit('pointermove',pointer(90,{button,buttons}));
    f.emit('pointerup',pointer(90,{button,buttons:0}));
  }
  assert.equal(f.context.mode,'idle');assert.equal(f.context.drag,null);
  assert.equal(f.context.rotatePointerId,null);assert.equal(f.context.rotatePointer.holding(),false);
  assert.equal(f.context.selectedId,f.id);assert.equal(f.context.view.controls.enabled,false);
  assert.equal(f.captures.size,0);assert.equal(f.handlePicks.length,0);assert.equal(f.moves.length,0);
  assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  assert.deepEqual(f.failures,[]);
  f.context.sceneCaptureBusy=false;f.context.view.controls.enabled=true;
  f.emit('pointerdown',pointer(0));f.emit('pointermove',pointer(90));
  f.emit('pointerup',pointer(90,{buttons:0}));
  assertIdle(f);assert.equal(f.state.get(f.id).heading_deg,90);
  assert.equal(f.state.undoInfo().count,history.count+1);
});

test('자동 촬영 중 이동·삭제·회전 단축키는 배치를 보존하고 Escape는 촬영만 중단한다',()=>{
  const f=fixture(),before=f.state.snapshot(),history=f.state.undoInfo();let stops=0;
  f.context.sceneCaptureBusy=true;f.context.automaticCapture={stop(){stops++;}};
  for(const key of ['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Delete','q','e'])f.key(key);
  const escape=f.key('Escape');
  assert.equal(escape.defaultPrevented,true);assert.equal(stops,1);
  assert.equal(f.context.selectedId,f.id);assert.equal(f.moves.length,0);
  assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  assert.deepEqual(f.failures,[]);
  f.context.sceneCaptureBusy=false;
  f.key('ArrowUp');
  assert.deepEqual(f.state.get(f.id).center_m,[0,1]);assert.equal(f.state.undoInfo().count,history.count+1);
});

test('GIS 자동 촬영의 Escape는 서버 보고를 담당하는 연결기를 통해 중지한다',()=>{
  const f=fixture(),before=f.state.snapshot();let workerStops=0,directStops=0;
  f.context.sceneCaptureBusy=true;
  f.context.captureWorker={snapshot:()=>({active:true}),stop(){workerStops++;return Promise.resolve();}};
  f.context.automaticCapture={stop(){directStops++;}};
  f.key('Escape');
  assert.equal(workerStops,1);assert.equal(directStops,0);
  assert.deepEqual(f.state.snapshot(),before);
});

test('통합 화면 Escape는 회전 중 미확정 조작만 취소하고 두 번째 입력에 선택만 해제한다',()=>{
  const f=fixture(),before=f.state.snapshot(),history=f.state.undoInfo();
  f.emit('pointerdown',pointer(0));
  f.emit('pointermove',pointer(75));
  assert.equal(f.context.mode,'rotate');
  f.key('Escape');
  assertIdle(f);
  assert.equal(f.context.selectedId,f.id,'회전 취소 시 선택은 유지한다');
  assert.deepEqual(f.state.snapshot(),before);
  assert.deepEqual(f.state.undoInfo(),history);
  f.key('Escape');
  assertIdle(f);
  assert.equal(f.context.selectedId,null);
  assert.equal(f.get('selection').hidden,true);
  assert.equal(f.layer.handle,null);
  assert.equal(f.get('undo').disabled,false,'선택 해제 후에도 기존 추가 이력을 되돌릴 수 있다');
  assert.deepEqual(f.state.snapshot(),before);
  assert.deepEqual(f.state.undoInfo(),history);
});

test('실제 삼각형 우클릭 드래그는 잡은 방위에서 1°로 미리보기하고 한 번 확정·Undo한다',()=>{
  const f=fixture({heading:25}),before=f.state.snapshot(),history=f.state.undoInfo();
  const down=f.emit('pointerdown',pointer(40));
  assert.equal(down.defaultPrevented,true);assert.equal(down.stopped,true);
  assert.equal(f.context.rotatePointerId,1);assert.equal(f.context.view.controls.enabled,false);
  assert.equal(f.context.mode,'idle','움직이기 전에는 회전을 시작하지 않는다');
  assert.equal(f.get('rotation-heading').disabled,true);assert.equal(f.get('undo').disabled,true);
  assert.equal(f.handlePicks[0].occluders,f.fixedMeshes);
  assert.equal(f.canvas.listeners.get('pointerdown')[0].options.capture,true);

  f.emit('pointermove',pointer(67.6));
  assert.equal(f.context.mode,'rotate');assert.equal(f.layer.candidate.heading,53);
  assert.equal(f.layer.candidate.ok,true);assert.equal(f.layer.handle.heading_deg,53);
  assert.deepEqual(f.layer.candidate.center,[0,0]);assert.equal(f.layer.candidate.modelId,'synthetic-car');
  assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  assert.equal(f.records.get(f.id).heading_deg,25,'확정 차량은 미리보기 도중 바꾸지 않는다');
  assert.match(f.get('status').textContent,/방향 53°/);
  f.emit('pointermove',pointer(69.2));
  assert.equal(f.layer.candidate.heading,54);
  f.emit('pointerup',pointer(69.2,{buttons:0}));
  assertIdle(f);
  assert.equal(f.state.get(f.id).heading_deg,54);assert.equal(f.records.get(f.id).heading_deg,54);
  assert.equal(f.state.undoInfo().count,history.count+1);assert.equal(f.state.undoInfo().next.kind,'ROTATE');
  assert.equal(f.moves.length,1);assert.equal(f.context.selectedId,f.id);assert.equal(f.layer.handle.heading_deg,54);
  assert.equal(f.get('rotation-heading').disabled,false);assert.equal(f.get('undo').disabled,false);
  f.context.undoLastEdit();
  assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  assert.equal(f.records.get(f.id).heading_deg,25);assert.equal(f.context.selectedId,null);
  assert.equal(f.layer.handle,null);assert.equal(f.moves.length,2);assert.ok(f.renders()>1);
});

test('Shift 15°와 일반 1°는 마지막 미리보기 단위로 확정한다',()=>{
  for(const [shift,upShift,expected] of [[true,false,15],[false,true,22]]) {
    const f=fixture();
    f.emit('pointerdown',pointer(0));f.emit('pointermove',pointer(22.2,{shiftKey:shift}));
    assert.equal(f.layer.candidate.heading,expected);assert.equal(f.layer.handle.heading_deg,expected);
    f.emit('pointerup',pointer(22.2,{shiftKey:upShift,buttons:0}));
    assertIdle(f);assert.equal(f.state.get(f.id).heading_deg,expected);
    assert.equal(f.moves.length,1);
  }
});

for(const cancelKind of ['Escape','blur','pointercancel','lostpointercapture']) {
  test(`${cancelKind}는 누름과 회전 미리보기를 취소하고 늦은 뗌을 무시한다`,()=>{
    for(const preview of [false,true]) {
      const f=fixture({heading:12}),before=f.state.snapshot(),history=f.state.undoInfo();
      f.emit('pointerdown',pointer(0));
      if(preview){f.emit('pointermove',pointer(60));assert.equal(f.layer.candidate.heading,72);}
      if(cancelKind==='Escape')assert.equal(f.key('Escape').defaultPrevented,true);
      else if(cancelKind==='blur')f.blur();
      else f.emit(cancelKind,{pointerId:1});
      assertIdle(f);
      assert.equal(f.context.selectedId,f.id);assert.equal(f.layer.handle.heading_deg,12);
      assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
      f.emit('pointerup',pointer(60,{buttons:0}));
      assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
      assert.equal(f.moves.length,0);assert.deepEqual(f.failures,[]);
    }
  });
}

test('삼각형 회전이 건물·차량·도로·화면 경계에 걸리면 붉은 미리보기 뒤 원래 방향과 이력을 지킨다',()=>{
  const cases=[
    {options:{site:{bounds:[-40,-40,40,40],buildings:[{polygons:[[[[1.5,-0.5],[3,-0.5],[3,0.5],[1.5,0.5]]]]}]}},code:'OVERLAP_BUILDING'},
    {options:{neighbor:[2.7,0]},code:'OVERLAP_TRIAL_VEHICLE'},
    {options:{site:{bounds:[-40,-40,40,40],buildings:[],roads:syntheticTrialRoad([-0.1,-20,0.1,20])}},code:'OUTSIDE_ROAD'},
    {options:{site:{bounds:[-1.1,-10,5,10],buildings:[]}},code:'OUT_OF_TRIAL_BOUNDS'},
  ];
  for(const {options,code} of cases) {
    const f=fixture(options),before=f.state.snapshot(),history=f.state.undoInfo();
    f.emit('pointerdown',pointer(0));f.emit('pointermove',pointer(90));
    assert.equal(f.context.pending.check.code,code);assert.equal(f.layer.candidate.ok,false);
    assert.equal(f.layer.candidate.heading,90);assert.equal(f.get('status').dataset.state,'error');
    f.emit('pointerup',pointer(90,{buttons:0}));
    assertIdle(f);assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
    assert.equal(f.moves.length,0);assert.equal(f.layer.handle.heading_deg,0);
    assert.match(f.get('status').textContent,/기존 방향을 유지/);
  }
});

test('삼각형을 눌렀다 놓거나 원래 방향으로 돌아오면 회전 이력을 만들지 않는다',()=>{
  for(const roundTrip of [false,true]) {
    const f=fixture(),before=f.state.snapshot(),history=f.state.undoInfo();
    f.emit('pointerdown',pointer(0));
    if(roundTrip){f.emit('pointermove',pointer(80));f.emit('pointermove',pointer(0));}
    f.emit('pointerup',pointer(0,{buttons:0}));
    assertIdle(f);assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
    assert.equal(f.moves.length,0);assert.equal(f.context.selectedId,f.id);assert.equal(f.layer.selected,f.id);
  }
});

test('다른 포인터·보조 버튼·편집키는 진행 중인 삼각형 포인터를 빼앗거나 확정하지 않는다',()=>{
  const f=fixture(),before=f.state.snapshot(),history=f.state.undoInfo();
  f.emit('pointerdown',pointer(0));f.emit('pointermove',pointer(32.1));
  for(const isPrimary of [false,true]) {
    for(const name of ['pointerdown','pointermove','pointerup','pointercancel','lostpointercapture']) {
      f.emit(name,pointer(110,{pointerId:2,isPrimary}));
      assert.equal(f.context.rotatePointerId,1);assert.equal(f.context.mode,'rotate');
      assert.equal(f.layer.candidate.heading,32);assert.equal(f.context.rotatePointer.holding(),true);
    }
  }
  f.emit('pointerup',pointer(90,{button:0}));
  f.emit('pointerup',pointer(90,{isPrimary:false}));
  for(const key of ['q','e','ArrowRight','Delete'])f.key(key);
  assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  assert.deepEqual(f.captureLog,[['capture',1]]);assert.equal(f.handlePicks.length,1);
  f.emit('pointermove',pointer(48.1));f.emit('pointerup',pointer(48.1,{buttons:0}));
  assertIdle(f);assert.equal(f.state.get(f.id).heading_deg,48);assert.equal(f.moves.length,1);
  assert.equal(f.state.undoInfo().count,history.count+1);
});

test('같은 화면 x에서 삼각형을 위에서 아래로 끌면 반대 방향인 180°로 회전한다',()=>{
  const f=fixture(),before=f.state.snapshot(),history=f.state.undoInfo();
  const top=pointer(0,{clientX:0,clientY:-10}),bottom=pointer(180,{clientX:0,clientY:10});
  f.emit('pointerdown',top);f.emit('pointermove',bottom);
  assert.equal(f.layer.candidate.heading,180);assert.equal(f.layer.candidate.ok,true);
  assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  f.emit('pointerup',{...bottom,buttons:0});
  assertIdle(f);assert.equal(f.state.get(f.id).heading_deg,180);
  assert.equal(f.state.undoInfo().count,history.count+1);
  f.context.undoLastEdit();assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
});

test('원주 드래그는 360° 경계를 양방향으로 지나도 포인터 방위를 따라가고 한 번만 기록한다',()=>{
  for(const [heading,start,angles] of [[350,350,[355,359,1,15,359,350,340]],[10,10,[5,1,359,345,1,10,20]]]) {
    const f=fixture({heading}),before=f.state.snapshot(),history=f.state.undoInfo();
    f.emit('pointerdown',pointer(start));
    for(const angle of angles) {
      f.emit('pointermove',pointer(angle));
      assert.equal(f.layer.candidate.heading,angle);
      assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
    }
    f.emit('pointerup',pointer(angles.at(-1),{buttons:0}));
    assertIdle(f);assert.equal(f.state.get(f.id).heading_deg,angles.at(-1));
    assert.equal(f.moves.length,1);assert.equal(f.state.undoInfo().count,history.count+1);
  }
});

test('시작점·드래그·뗀 위치의 지면 교점이나 중심 방위를 구할 수 없으면 기존 방향·이력을 지킨다',()=>{
  for(const cause of ['start-plane','start-center','move-plane','move-center','up-plane','up-center']) {
    const f=fixture({heading:12}),before=f.state.snapshot(),history=f.state.undoInfo();
    if(cause==='start-plane')f.setPlaneEnabled(false);
    f.emit('pointerdown',pointer(0,cause==='start-center'?{radius:0}:{}));
    f.setPlaneEnabled(true);f.emit('pointermove',pointer(30));
    if(cause.startsWith('start'))assert.equal(f.layer.candidate,null);
    else assert.equal(f.layer.candidate.heading,42);
    if(cause==='move-plane')f.setPlaneEnabled(false);
    if(cause.startsWith('move')) {
      f.emit('pointermove',pointer(50,cause==='move-center'?{radius:0}:{}));
      assert.equal(f.layer.candidate,null);assert.equal(f.context.pending,null);
      assert.equal(f.get('status').dataset.state,'error');
    }
    if(cause==='up-plane')f.setPlaneEnabled(false);
    f.emit('pointerup',pointer(50,{buttons:0,...(cause.endsWith('center')&&!cause.startsWith('start')?{radius:0}:{})}));
    assertIdle(f);assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
    assert.equal(f.records.get(f.id).heading_deg,12);assert.equal(f.moves.length,0);
    assert.match(f.get('status').textContent,/기존 방향을 유지/);
  }
});

test('드래그 중 교점을 잃었다가 복구하면 유효한 마지막 방위만 확정한다',()=>{
  const f=fixture(),history=f.state.undoInfo();
  f.emit('pointerdown',pointer(0));f.emit('pointermove',pointer(30));
  f.setPlaneEnabled(false);f.emit('pointermove',pointer(60));assert.equal(f.layer.candidate,null);
  f.setPlaneEnabled(true);f.emit('pointermove',pointer(90));assert.equal(f.layer.candidate.heading,90);
  f.emit('pointerup',pointer(90,{buttons:0}));
  assertIdle(f);assert.equal(f.state.get(f.id).heading_deg,90);
  assert.equal(f.moves.length,1);assert.equal(f.state.undoInfo().count,history.count+1);
});

test('삼각형 포인터 캡처 실패는 외부로 예외를 누출하지 않고 편집을 종료한다',()=>{
  const f=fixture(),before=f.state.snapshot(),history=f.state.undoInfo();
  f.canvas.setPointerCapture=()=>{throw new Error('합성 캡처 실패');};
  assert.doesNotThrow(()=>f.emit('pointerdown',pointer(0)));
  assert.equal(f.context.failed,true);assert.equal(f.context.disposed,true);
  assert.deepEqual(f.failures,['합성 캡처 실패']);
  assert.equal(f.get('status').textContent,'합성 화면 준비 실패: 합성 캡처 실패');
  f.emit('pointermove',pointer(45));f.emit('pointerup',pointer(45,{buttons:0}));
  assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  assert.equal(f.moves.length,0);assert.equal(f.candidates.length,0);
});

for(const stage of ['시작','확정']) {
  test(`삼각형 회전 ${stage}의 render 실패는 후속 회전을 중단하고 최초 실패 안내를 유지한다`,()=>{
    const f=fixture(),before=f.state.snapshot(),history=f.state.undoInfo();
    f.emit('pointerdown',pointer(0));
    if(stage==='확정')f.emit('pointermove',pointer(45));
    const previews=f.candidates.length;
    f.failNextRender('합성 렌더 실패');
    assert.doesNotThrow(()=>f.emit(stage==='시작'?'pointermove':'pointerup',pointer(45)));
    assert.equal(f.context.failed,true);assert.equal(f.context.disposed,true);
    assert.deepEqual(f.failures,['합성 렌더 실패']);
    assert.equal(f.get('status').textContent,'합성 화면 준비 실패: 합성 렌더 실패');
    assert.equal(f.candidates.length,previews,'실패한 렌더 뒤에 미리보기를 다시 그리지 않는다');
    assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
    assert.equal(f.moves.length,0);
  });
}

const rightPointer=(heading,changes={})=>pointer(heading,{button:2,buttons:2,...changes});

test('초록 삼각형의 우클릭 원주 드래그는 화면을 움직이지 않고 한 번 회전·Undo한다',()=>{
  const f=fixture({heading:25}),before=f.state.snapshot(),history=f.state.undoInfo();
  f.context.rayPick=()=>({id:f.id});
  const down=f.emit('pointerdown',rightPointer(0));
  assert.equal(down.stopped,true);assert.equal(f.context.view.controls.enabled,false);
  assert.equal(f.handlePicks.length,1,'초록 삼각형을 맞혀야 회전한다');
  f.emit('pointermove',rightPointer(30));
  assert.equal(f.layer.candidate.heading,55);assert.equal(f.layer.candidate.ok,true);
  assert.deepEqual(f.state.snapshot(),before);
  f.emit('pointerup',rightPointer(30,{button:0}));
  assert.equal(f.context.rotatePointerId,1,'다른 버튼을 놓아도 회전을 확정하지 않는다');
  f.emit('pointerup',rightPointer(30,{buttons:0}));
  assertIdle(f);assert.equal(f.state.get(f.id).heading_deg,55);
  assert.equal(f.state.undoInfo().count,history.count+1);
  f.context.undoLastEdit();assert.deepEqual(f.state.snapshot(),before);
});

test('객체 본체 우클릭은 소비하고 빈 곳은 화면 회전에 남기며 객체 방향은 유지한다',()=>{
  for(const integrated of [true,false])for(const hit of [null,{id:'different'},{id:'trial-vehicle-1'}]) {
    const f=fixture(),before=f.state.snapshot(),history=f.state.undoInfo();f.context.integrated=integrated;
    f.layer.pickRotateArrow=()=>false;f.context.rayPick=()=>hit;
    const down=f.emit('pointerdown',rightPointer(0));
    assert.equal(down.stopped,hit?true:undefined);assert.equal(f.context.rotatePointerId,null);
    assert.equal(f.context.view.controls.enabled,true);assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  }
});

test('삼각형 왼쪽 클릭과 고리 클릭은 회전을 시작하지 않는다',()=>{
  for(const arrow of [true,false]) {
    const f=fixture(),before=f.state.snapshot(),history=f.state.undoInfo();
    f.layer.pickRotateArrow=()=>arrow;f.context.rayPick=()=>null;
    f.emit('pointerdown',pointer(0,{button:0}));f.emit('pointermove',pointer(90,{button:0}));f.emit('pointerup',pointer(90,{button:0,buttons:0}));
    assert.equal(f.context.rotatePointerId,null);assert.equal(f.context.rotatePointer.holding(),false);
    assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  }
});

test('독립 차량 화면에서도 초록 삼각형 우클릭으로만 회전한다',()=>{
  const f=fixture();f.context.integrated=false;
  f.emit('pointerdown',rightPointer(0));f.emit('pointermove',rightPointer(30));f.emit('pointerup',rightPointer(30,{buttons:0}));
  assertIdle(f);assert.equal(f.state.get(f.id).heading_deg,30);
});

test('우클릭 회전은 클릭만 하면 이력이 없고 Shift의 마지막 미리보기 단위로 확정한다',()=>{
  const f=fixture(),history=f.state.undoInfo();f.context.rayPick=()=>({id:f.id});
  f.emit('pointerdown',rightPointer(0));f.emit('pointerup',rightPointer(0,{buttons:0}));
  assertIdle(f);assert.deepEqual(f.state.undoInfo(),history);
  f.emit('pointerdown',rightPointer(0));f.emit('pointermove',rightPointer(22,{shiftKey:true}));
  assert.equal(f.layer.candidate.heading,15);
  f.emit('pointerup',rightPointer(22,{shiftKey:false,buttons:0}));
  assertIdle(f);assert.equal(f.state.get(f.id).heading_deg,15);
});

test('우클릭 회전도 겹침을 거부하며 Esc·포커스·포인터 취소 뒤 기존 방향을 보존한다',()=>{
  for(const cancelKind of ['Escape','blur','pointercancel','lostpointercapture','collision']) {
    const f=fixture(cancelKind==='collision'?{neighbor:[2.7,0]}:{}),before=f.state.snapshot(),history=f.state.undoInfo();
    f.context.rayPick=()=>({id:f.id});
    f.emit('pointerdown',rightPointer(0));f.emit('pointermove',rightPointer(90));
    if(cancelKind==='Escape')f.key('Escape');
    else if(cancelKind==='blur')f.blur();
    else if(cancelKind==='collision')assert.equal(f.layer.candidate.ok,false);
    else f.emit(cancelKind,{pointerId:1});
    f.emit('pointerup',rightPointer(90,{buttons:0}));
    assertIdle(f);assert.deepEqual(f.state.snapshot(),before);assert.deepEqual(f.state.undoInfo(),history);
  }
});
