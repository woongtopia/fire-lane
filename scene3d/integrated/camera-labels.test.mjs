import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import test from 'node:test';

const source=readFileSync(new URL('../vehicles/playground/main.js',import.meta.url),'utf8');
const start=source.indexOf('  view.setAfterRender(');
const end=source.indexOf('  cleanups.push(bindPreviewLayout(',start);
assert.ok(start>=0 && end>start,'공용 컨트롤러의 실제 이름표 배치 함수를 검사한다');

function setup(points,{selected=-1,focused=-1,faults=[],preview=null,vehicle=false,places=false}={}) {
  const layoutEvents=[],placeLayouts=[];
  const makeLabel=(id,pressed='false')=>({_hidden:false,style:{},dataset:{},
    get hidden(){return this._hidden;},
    set hidden(value){this._hidden=value;layoutEvents.push({type:'visibility',id,value});},
    getAttribute:name=>name==='aria-pressed' ? pressed : null,
    getBoundingClientRect(){const x=Number.parseFloat(this.style.left),y=Number.parseFloat(this.style.top);
      layoutEvents.push({type:'measure',id});
      return {left:x-35,right:x+35,top:y-26,bottom:y,width:70,height:26};}});
  const cameraLabels=points.map((point,index)=>({camera:{id:`site-${index}`,position:point},el:makeLabel(`camera-${index}`,index===selected?'true':'false')}));
  for (const index of faults) cameraLabels[index].el.dataset.faultMode='failed';
  const before=JSON.stringify(cameraLabels.map(({camera})=>camera));
  const vehicleLabel=makeLabel('vehicle-1'),labelNodes=new Map(vehicle ? [['vehicle-1',vehicleLabel]] : []);
  const toolbarRect={left:0,right:400,top:0,bottom:40},statusRect={left:0,right:400,top:400,bottom:430};
  const measureBlocker=(id,rect)=>({getBoundingClientRect(){layoutEvents.push({type:'measure',id});return rect;}});
  let render,displayRenders=0,weatherDraws=0;
  const context={cameraLabels,labelNodes,placePicker:places ? {render:layout=>placeLayouts.push(layout)} : null,
    weatherControls:{redraw:()=>weatherDraws++},virtualCameraEditor:null,document:{activeElement:cameraLabels[focused]?.el,querySelector:()=>measureBlocker('toolbar',toolbarRect)},
    display:{render:()=>displayRenders++},state:{snapshot:()=>({placements:vehicle ? [{id:'vehicle-1',center_m:[100,100],dimensions_m:{height:2}}] : []})},
    view:{setAfterRender:fn=>{render=fn;},domElement:{getBoundingClientRect:()=>({left:0,top:0})},
      project:point=>({x:point[0],y:point[1],visible:point[2]!==false})},
    $:id=>id==='status' ? measureBlocker(id,statusRect) : {hidden:!preview,getBoundingClientRect:()=>preview}};
  runInNewContext(source.slice(start,end),context);
  return {cameraLabels,vehicleLabel,render,layoutEvents,placeLayouts,visible:()=>cameraLabels.map(({el})=>!el.hidden),
    counters:()=>({displayRenders,weatherDraws}),
    assertUnchanged(){assert.equal(JSON.stringify(cameraLabels.map(({camera})=>camera)),before);
      assert.ok(displayRenders>0,'3D 카메라 표식·미리보기 렌더는 계속 실행한다');}};
}

test('잔물결 프레임은 CCTV만 갱신하고 다음 카메라 이동은 이름표·강수 배치를 복구한다',()=>{
  const scene=setup([[100,100],[105,105]],{vehicle:true,places:true});
  scene.render();
  assert.deepEqual(scene.visible(),[true,false]);
  const events=scene.layoutEvents.length,layouts=scene.placeLayouts.length;
  scene.cameraLabels[1].camera.position=[300,100];
  scene.render({weatherPhaseOnly:true});
  assert.deepEqual(scene.counters(),{displayRenders:2,weatherDraws:1});
  assert.equal(scene.layoutEvents.length,events);
  assert.equal(scene.placeLayouts.length,layouts);
  assert.deepEqual(scene.visible(),[true,false]);
  scene.render();
  assert.deepEqual(scene.counters(),{displayRenders:3,weatherDraws:2});
  assert.equal(scene.placeLayouts.length,layouts+1);
  assert.deepEqual(scene.visible(),[true,true]);
});

test('겹치는 비선택 이름표만 정리하고 등록 지점·3D 표시 데이터는 유지한다',()=>{
  const scene=setup([[100,100],[105,105],[300,100]]);
  scene.render();
  assert.deepEqual(scene.visible(),[true,false,true]);
  assert.equal(scene.cameraLabels.length,3);
  scene.assertUnchanged();
});

test('목록 뒤의 선택 지점이 겹침 배치에서 우선하며 번호·선택 상태는 유지한다',()=>{
  const scene=setup([[100,100],[105,105],[300,100]],{selected:1});
  scene.render();
  assert.deepEqual(scene.visible(),[false,true,true]);
  assert.equal(scene.cameraLabels[1].el.getAttribute('aria-pressed'),'true');
  scene.assertUnchanged();
});

test('키보드 초점 이름표를 숨기지 않고 검색 선택 이름표도 보존한다',()=>{
  const scene=setup([[100,100],[105,105],[110,110]],{selected:0,focused:1});
  scene.render();
  assert.deepEqual(scene.visible(),[true,true,false]);
  scene.assertUnchanged();
});

test('확대·이동으로 화면 좌표가 분리되면 이전에 숨긴 이름표가 다시 나타난다',()=>{
  const scene=setup([[100,100],[105,105]]);
  scene.render();
  assert.deepEqual(scene.visible(),[true,false]);
  scene.cameraLabels[1].camera.position=[300,100];
  scene.render();
  assert.deepEqual(scene.visible(),[true,true]);
});

test('카메라 밖·미리보기 위 이름표는 선택돼도 기존 가림 정책을 유지한다',()=>{
  const scene=setup([[100,100],[300,100,false],[500,100]],{selected:0,
    preview:{left:50,right:150,top:50,bottom:150}});
  scene.render();
  assert.deepEqual(scene.visible(),[false,false,true]);
  scene.assertUnchanged();
});

test('독립 화면의 빈 카메라 이름표 목록과 차량 이름표 배치는 영향을 받지 않는다',()=>{
  const scene=setup([],{vehicle:true});
  scene.render();
  assert.equal(scene.vehicleLabel.hidden,false);
  assert.equal(scene.vehicleLabel.style.left,'100px');
  scene.assertUnchanged();
});

test('고장·선택·키보드 초점 지점은 겹쳐도 보존하고 일반 지점만 숨긴다',()=>{
  const scene=setup([[100,100],[105,105],[110,110],[115,115]],{selected:0,focused:1,faults:[2]});
  scene.render();
  assert.deepEqual(scene.visible(),[true,true,true,false]);
  scene.assertUnchanged();
});

test('겹침으로 숨기기 전에 모든 크기를 읽고 장소 이름표에 차량·채택한 지점 영역을 전달한다',()=>{
  const scene=setup([[100,100],[105,105],[300,100],[305,105]],{vehicle:true,places:true,
    preview:{left:500,right:700,top:200,bottom:350}});
  scene.render();
  assert.deepEqual(scene.visible(),[true,false,true,false]);
  const firstHide=scene.layoutEvents.findIndex(event=>event.type==='visibility' && event.value);
  const lastMeasure=scene.layoutEvents.findLastIndex(event=>event.type==='measure');
  assert.ok(lastMeasure<firstHide,'치수 읽기 사이에 이름표를 숨겨 반복 배치를 유발하지 않는다');
  assert.equal(scene.layoutEvents.filter(event=>event.type==='measure').length,7,'CCTV 4개·차량 1개·도구/상태 2개를 각각 한 번 측정한다');
  const layout=scene.placeLayouts[0];
  assert.equal(layout.occupied.length,3);
  assert.deepEqual(Array.from(layout.occupied,rect=>rect.left),[65,265,65]);
  assert.equal(layout.blocked.length,3,'미리보기·도구·상태 영역도 장소 이름표 가림에 유지한다');
});
