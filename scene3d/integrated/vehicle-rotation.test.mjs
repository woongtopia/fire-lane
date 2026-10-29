import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {createTrialState} from '../vehicles/playground/state.js';
import {syntheticTrialRoad} from '../fixtures/trial-road.js';
import {yawForHeading} from '../view/ground-frame.js';
import {readAngleInput,rotateKey,ROTATE_STEP_DEG} from '../app/press.js';

// 실제 공유 컨트롤러와 상태를 연결한다. DOM·화면만 합성 대역이며 GPU/현장 검증은 아니다.
const source=readFileSync(new URL('../vehicles/playground/main.js',import.meta.url),'utf8').replaceAll('\r\n','\n');
function between(startText,endText) {
  const start=source.indexOf(startText), end=source.indexOf(endText,start+startText.length);
  assert.ok(start>=0 && end>start,`공유 컨트롤러 경계: ${startText}`);
  return source.slice(start,end);
}
const controller=[
  between('function say(', 'function listen('),
  between('const editNames = ', 'function cancel('),
  between('function rotateSelected(', 'function deleteSelected('),
  between('function undoLastEdit(', 'function updateCandidate('),
  between("  if($('rotate'))listen($('rotate'),'click'", "  if($('focus'))listen($('focus'),'click'"),
  between("  listen(window,'keydown'", '  bindPointer();'),
].join('\n');
const htmlFiles=['./index.html','../vehicles/playground/index.html'];

function element(tagName='BUTTON') {
  const attributes=new Map(), classes=new Set(), listeners=new Map();
  return {
    tagName, value:'', disabled:false, hidden:false, textContent:'', dataset:{}, children:[], listeners,
    classList:{add:name=>classes.add(name),contains:name=>classes.has(name),toggle(name,on){on?classes.add(name):classes.delete(name);}},
    setAttribute(name,value){attributes.set(name,String(value));},
    getAttribute:name=>attributes.get(name),
    append(...children){this.children.push(...children);},
    replaceChildren(...children){this.children=children;},
    addEventListener(name,handler){listeners.set(name,handler);},
    remove(){}, blur(){}, closest:()=>null,
  };
}

function fixture(htmlPath='./index.html') {
  const html=readFileSync(new URL(htmlPath,import.meta.url),'utf8');
  const nodes=new Map([...html.matchAll(/<([\w-]+)\b[^>]*\bid="([^"]+)"/g)]
    .map(([,tag,id])=>[id,element(tag.toUpperCase())]));
  const get=id=>{assert.ok(nodes.has(id),`화면의 DOM 접점: ${id}`);return nodes.get(id);};
  const document={activeElement:null,createElement:tag=>element(tag.toUpperCase()),querySelectorAll:()=>[]};
  const bounds=[-40,-40,40,40];
  const state=createTrialState({
    site:{kind:'SYNTHETIC_FIXTURE',bounds,buildings:[],roads:syntheticTrialRoad(bounds)},
    profile:{model_id:'synthetic-car',name:'합성 시험 차량',dimensions_m:{length:4,body_width:1.8,mirror_width:2,height:1.5}},
  });
  const records=new Map(), failures=[];
  let moveCount=0, clearCount=0, renderCount=0, fault=null;
  const draw=record=>records.set(record.id,{id:record.id,center:[...record.center_m],heading:record.heading_deg,yaw:yawForHeading(record.heading_deg)});
  const layer={
    add:draw,
    move(record){moveCount++; if(fault)fault(record,draw);else draw(record);},
    matches(expected){
      return expected.length===records.size && expected.every((record,index)=>{
        const actual=[...records.values()][index];
        return actual?.id===record.id && actual.heading===record.heading_deg
          && actual.yaw===yawForHeading(record.heading_deg)
          && actual.center.every((value,axis)=>value===record.center_m[axis]);
      });
    },
    select(id){this.selected=id;},
    clearCandidate(){clearCount++;},
    showRotateHandle(pose){this.handle=pose;},hideRotateHandle(){this.handle=null;},
    remove:id=>records.delete(id),
    restore(record,index){
      const ordered=[...records];draw(record);const added=records.get(record.id);
      ordered.splice(index,0,[record.id,added]);records.clear();ordered.forEach(([id,value])=>records.set(id,value));
    },
  };
  const added=state.add([0,0],0,layer.add);
  assert.equal(added.ok,true);
  const context={
    state,layer,document,$:id=>nodes.get(id)??null,window:element('WINDOW'),labelNodes:new Map(),readAngleInput,rotateKey,ROTATE_STEP_DEG,
    selectedId:added.record.id,mode:'idle',drag:null,rotatePointerId:null,virtualCameraEditor:null,failed:false,disposed:false,sceneCaptureBusy:false,scenarioBusy:false,
    buildToolbar:null,virtualEditState:{selectedId:null,mode:'idle'},
    integrated:htmlPath==='./index.html',
    view:{render(){renderCount++;},focus(){}},
    listen:(target,name,handler)=>target.addEventListener(name,handler),
    fail(error){context.failed=true;failures.push(error.message);},
    cancel(){context.mode='idle';context.drag=null;},
    deleteSelected:()=>assert.fail('회전 입력이 삭제로 연결되면 안 됩니다.'),
    commitMove:()=>assert.fail('회전 입력이 이동으로 연결되면 안 됩니다.'),
  };
  runInNewContext(controller,context);
  context.sync();
  return {
    context,state,layer,get,document,records,failures,id:added.record.id,html,
    moves:()=>moveCount,clears:()=>clearCount,renders:()=>renderCount,
    setFault:callback=>{fault=callback;},
    emit(id,name,event={}){const handler=get(id).listeners.get(name);assert.equal(typeof handler,'function',`${id}:${name} 연결`);handler(event);},
    key(event){context.window.listeners.get('keydown')(event);},
  };
}

function keyEvent(key,changes={}) {
  return {key,code:`Key${key.toUpperCase()}`,target:element(),preventDefault(){this.defaultPrevented=true;},stopPropagation(){this.stopped=true;},...changes};
}

test('실제 회전 제어는 상태·화면 방향·선택을 갱신하고 ROTATE Undo가 원복한다',()=>{
  const f=fixture(), before=f.state.snapshot(), count=f.state.undoInfo().count;
  f.context.rotateBy(90);
  assert.equal(f.state.get(f.id).heading_deg,90);
  assert.equal(f.records.get(f.id).yaw,0);
  assert.equal(f.context.selectedId,f.id);
  assert.equal(f.state.undoInfo().count,count+1);
  assert.equal(f.state.undoInfo().next.kind,'ROTATE');
  assert.match(f.get('position').textContent,/방향 90\.0°/);
  assert.match(f.get('undo-note').textContent,/마지막 회전 되돌리기/);
  assert.match(f.get('status').textContent,/회전 완료/);
  f.context.undoLastEdit();
  assert.deepEqual(f.state.snapshot(),before);
  assert.equal(f.records.get(f.id).yaw,Math.PI/2);
  assert.equal(f.state.undoInfo().count,count);
  assert.equal(f.context.selectedId,null);
  assert.equal(f.layer.selected,null);
  assert.equal(f.get('rotation-heading').disabled,true);
  assert.match(f.get('status').textContent,/회전 되돌리기 완료/);
  assert.ok(f.renders()>1);
  assert.equal(f.failures.length,0);
});

test('회전은 추가·이동·드래그·선택 없음·종료 상태에서 기록과 화면을 바꾸지 않는다',()=>{
  for(const guard of [{mode:'add'},{mode:'move'},{drag:{pointerId:1}},{selectedId:null},{selectedId:'missing'},{failed:true},{disposed:true}]) {
    const f=fixture(), before=f.state.snapshot(), history=f.state.undoInfo();
    Object.assign(f.context,guard);
    f.context.syncRotation();
    for(const id of ['rotation-heading','apply-rotation'])assert.equal(f.get(id).disabled,true,JSON.stringify(guard));
    f.context.rotateBy(90);f.context.rotateSelected(45);
    assert.deepEqual(f.state.snapshot(),before);
    assert.deepEqual(f.state.undoInfo(),history);
    assert.equal(f.moves(),0);
  }
});

test('각도 입력은 빈값·비유한값·범위 밖을 거부하고 유효한 소수 각도만 확정한다',()=>{
  const f=fixture(), before=f.state.snapshot(), history=f.state.undoInfo();
  for(const value of ['', '   ', 'NaN', 'Infinity', '-0.1', '360', '720', 'abc']) {
    f.get('rotation-heading').value=value;
    f.context.applyRotationInput();
    assert.deepEqual(f.state.snapshot(),before,value);
    assert.deepEqual(f.state.undoInfo(),history,value);
    assert.equal(f.moves(),0);
    assert.equal(f.get('status').dataset.state,'error');
  }
  f.get('rotation-heading').value='45.3';
  f.context.applyRotationInput();
  assert.equal(f.state.get(f.id).heading_deg,45.3);
  assert.equal(f.records.get(f.id).yaw,yawForHeading(45.3));
  const count=f.state.undoInfo().count;
  f.context.applyRotationInput();
  assert.equal(f.state.undoInfo().count,count);
  assert.match(f.get('status').textContent,/현재와 같은 방향/);
});

test('화면이 회전한 다음 throw해도 이전 방향·이력을 복원하고 선택을 유지한다',()=>{
  const f=fixture(), before=f.state.snapshot(), history=f.state.undoInfo();
  f.setFault((record,draw)=>{draw(record);if(record.heading_deg!==0)throw new Error('합성 화면 오류');});
  f.context.rotateBy(90);
  assert.deepEqual(f.state.snapshot(),before);
  assert.deepEqual(f.state.undoInfo(),history);
  assert.equal(f.records.get(f.id).yaw,Math.PI/2);
  assert.equal(f.moves(),2,'회전 적용과 원복을 각각 한 번 수행');
  assert.equal(f.context.selectedId,f.id);
  assert.equal(f.failures.length,0);
  assert.match(f.get('status').textContent,/기존 방향을 유지/);
});

test('화면 원복까지 실패하면 이력은 보존하고 fail 경로로 편집을 중단한다',()=>{
  const f=fixture(), before=f.state.snapshot(), history=f.state.undoInfo();
  f.setFault((record,draw)=>{if(record.heading_deg!==0)draw(record);throw new Error('합성 복원 오류');});
  f.context.rotateBy(90);
  assert.deepEqual(f.state.snapshot(),before);
  assert.deepEqual(f.state.undoInfo(),history);
  assert.equal(f.records.get(f.id).yaw,0);
  assert.equal(f.context.failed,true);
  assert.equal(f.failures.length,1);
  assert.match(f.failures[0],/화면과 차량 기록이 달라/);
  const moves=f.moves();f.context.rotateBy(90);
  assert.equal(f.moves(),moves);
});

test('Q/E는 한 번씩 회전하며 입력창·IME·반복키·수정키·미리보기 크기조절은 건드리지 않는다',()=>{
  const f=fixture();
  const right=keyEvent('e');f.key(right);
  assert.equal(f.state.get(f.id).heading_deg,90);
  assert.equal(right.defaultPrevented,true);
  f.key(keyEvent('Q'));
  assert.equal(f.state.get(f.id).heading_deg,0);
  f.key(keyEvent('ㄷ',{code:'KeyE'}));
  assert.equal(f.state.get(f.id).heading_deg,90,'한글 입력 상태에서도 물리 E 키로 회전');
  f.key(keyEvent('ㅂ',{code:'KeyQ'}));
  assert.equal(f.state.get(f.id).heading_deg,0,'한글 입력 상태에서도 물리 Q 키로 회전');
  const history=f.state.undoInfo(), moves=f.moves();
  for(const changes of [
    ...['INPUT','TEXTAREA','SELECT'].map(tag=>({target:element(tag)})),
    {target:{...element(),isContentEditable:true}},
    {isComposing:true},{repeat:true},{ctrlKey:true},{metaKey:true},{altKey:true},{defaultPrevented:true},
    {target:{...element(),closest:()=>({})}},
  ])f.key(keyEvent('e',changes));
  f.get('preview-card').classList.add('is-resizing');f.key(keyEvent('q'));
  assert.deepEqual(f.state.undoInfo(),history);
  assert.equal(f.moves(),moves);
});

test('통합의 단축키와 독립 화면의 버튼·공통 폼·Undo가 회전 함수로 연결된다',()=>{
  for(const path of htmlFiles) {
    const f=fixture(path);
    assert.match(f.html,/type="module"\s+src="(?:\.\.\/vehicles\/playground\/|\.\/)main\.js"/);
    if(path==='./index.html')f.key(keyEvent('e'));
    else f.emit('rotate','click');
    assert.equal(f.state.get(f.id).heading_deg,90,path);
    if(path==='./index.html')f.key(keyEvent('q'));
    else f.emit('rotate-left','click');
    assert.equal(f.state.get(f.id).heading_deg,0,path);
    f.get('rotation-heading').value='125.5';
    const submit=keyEvent('Enter');f.emit('rotation-form','submit',submit);
    assert.equal(submit.defaultPrevented,true);
    assert.equal(f.state.get(f.id).heading_deg,125.5,path);
    const history=f.state.undoInfo();
    f.get('rotation-heading').value='12';
    const escape=keyEvent('Escape');f.emit('rotation-heading','keydown',escape);
    assert.equal(f.get('rotation-heading').value,'125.5');
    assert.equal(escape.defaultPrevented,true);assert.equal(escape.stopped,true);
    assert.deepEqual(f.state.undoInfo(),history);
    f.emit('undo','click');
    assert.equal(f.state.get(f.id).heading_deg,0,path);
    assert.match(f.get('status').textContent,/회전 되돌리기 완료/);
  }
});
