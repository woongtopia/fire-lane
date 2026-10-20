import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import test from 'node:test';

const source=readFileSync(new URL('../vehicles/playground/main.js',import.meta.url),'utf8');
const start=source.indexOf('  view.setAfterRender(()=>{');
const end=source.indexOf('  cleanups.push(bindPreviewLayout(',start);
assert.ok(start>=0 && end>start,'공용 컨트롤러의 실제 이름표 배치 함수를 검사한다');

function setup(points,{selected=-1,focused=-1,preview=null,vehicle=false}={}) {
  const makeLabel=(pressed='false')=>({hidden:false,style:{},
    getAttribute:name=>name==='aria-pressed' ? pressed : null,
    getBoundingClientRect(){const x=Number.parseFloat(this.style.left),y=Number.parseFloat(this.style.top);
      return {left:x-35,right:x+35,top:y-26,bottom:y,width:70,height:26};}});
  const cameraLabels=points.map((point,index)=>({camera:{id:`site-${index}`,position:point},el:makeLabel(index===selected?'true':'false')}));
  const before=JSON.stringify(cameraLabels.map(({camera})=>camera));
  const vehicleLabel=makeLabel(),labelNodes=new Map([['vehicle-1',vehicleLabel]]);
  let render,displayRenders=0;
  const context={cameraLabels,labelNodes,placePicker:null,weatherControls:null,virtualCameraEditor:null,document:{activeElement:cameraLabels[focused]?.el},
    display:{render:()=>displayRenders++},state:{snapshot:()=>({placements:vehicle ? [{id:'vehicle-1',center_m:[100,100],dimensions_m:{height:2}}] : []})},
    view:{setAfterRender:fn=>{render=fn;},domElement:{getBoundingClientRect:()=>({left:0,top:0})},
      project:point=>({x:point[0],y:point[1],visible:point[2]!==false})},
    $:()=>({hidden:!preview,getBoundingClientRect:()=>preview})};
  runInNewContext(source.slice(start,end),context);
  return {cameraLabels,vehicleLabel,render,visible:()=>cameraLabels.map(({el})=>!el.hidden),
    assertUnchanged(){assert.equal(JSON.stringify(cameraLabels.map(({camera})=>camera)),before);
      assert.ok(displayRenders>0,'3D 카메라 표식·미리보기 렌더는 계속 실행한다');}};
}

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
