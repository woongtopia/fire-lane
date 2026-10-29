import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {rotateKey} from '../app/press.js';

// 공유 컨트롤러의 실제 연결 함수를 합성 ray/layer로 검사한다.
// GPU 렌더·실제 GIS 충돌 경계를 검증하는 테스트는 아니다.
const source=readFileSync(new URL('../vehicles/playground/main.js',import.meta.url),'utf8');
const start=source.indexOf('  rayPick=(x,y)=>{');
const end=source.indexOf('\n  };',start);
assert.ok(start>=0 && end>start,'공유 차량 선택 함수 경계를 확인한다.');

function picker(fixedMeshes) {
  const hit={id:'synthetic-vehicle',distance:10};
  const calls=[];
  const ray={intersectObjects(objects,recursive) {
    calls.push({objects:[...objects],recursive});
    return objects.filter(object=>Number.isFinite(object.distance)).sort((a,b)=>a.distance-b.distance);
  }};
  const layer={pick:()=>hit};
  const view={rayAt:()=>ray};
  const context={fixedMeshes,layer,view,rayPick:null};
  runInNewContext(source.slice(start,end)+'\n  };',context);
  return {pick:()=>context.rayPick(12,34),hit,calls,layer,view};
}

test('숨겨진 원본·사진 보완 건물은 차량 클릭을 가리지 않는다',()=>{
  const hidden={visible:false,distance:2};
  const behind={visible:true,distance:20};
  const p=picker([hidden,behind]);
  assert.equal(p.pick(),p.hit);
  assert.deepEqual(p.calls[0].objects,[behind]);
  assert.equal(p.calls[0].recursive,false);
});

test('현재 보이는 건물이 차량보다 앞이나 같은 거리에 있으면 선택하지 않는다',()=>{
  for (const distance of [2,10]) {
    const p=picker([{visible:true,distance}]);
    assert.equal(p.pick(),null);
  }
});

test('현실감·자료 색상 전환 후에도 매 클릭의 현재 visible 상태를 사용한다',()=>{
  const original={visible:false,distance:2};
  const reference={visible:true,distance:20};
  const p=picker([original,reference]);
  assert.equal(p.pick(),p.hit);
  original.visible=true;
  reference.visible=false;
  assert.equal(p.pick(),null);
  assert.deepEqual(p.calls[1].objects,[original]);
  original.visible=false;
  reference.visible=true;
  assert.equal(p.pick(),p.hit);
});

test('장면 밖 클릭이나 차량이 없는 클릭은 건물 교차 검사를 하지 않는다',()=>{
  const p=picker([{visible:true,distance:2}]);
  p.layer.pick=()=>null;
  assert.equal(p.pick(),null);
  p.view.rayAt=()=>null;
  p.layer.pick=()=>assert.fail('장면 밖에서는 차량 선택을 호출하지 않는다.');
  assert.equal(p.pick(),null);
  assert.equal(p.calls.length,0);
});

test('크기 조절 핸들·드래그 중에는 차량 전역 이동·삭제 단축키가 실행되지 않는다',()=>{
  const keyStart=source.indexOf("  listen(window,'keydown',(e)=>{");
  const keyEnd=source.indexOf('\n  });',keyStart);
  assert.ok(keyStart>=0 && keyEnd>keyStart,'공유 차량 단축키 함수 경계를 확인한다.');
  let handler, resizing=false, cancels=0, deletes=0;
  const moves=[];
  const context={
    virtualCameraEditor:null,window:{}, listen:(_target,_type,fn)=>{handler=fn;}, failed:false, integrated:true, selectedId:'vehicle-1',rotateKey,rotatePointerId:null,drag:null,sceneCaptureBusy:false,scenarioBusy:false,
    $:()=>({classList:{contains:()=>resizing}}), cancel:()=>{cancels++;}, say:()=>{},
    state:{get:()=>({id:'vehicle-1',center_m:[2,3]})},
    commitMove:(id,point)=>moves.push({id,point:[...point]}), deleteSelected:()=>{deletes++;},
  };
  runInNewContext(source.slice(keyStart,keyEnd)+'\n  });',context);
  const key=(name,handle)=>({key:name,target:{tagName:'BUTTON',closest:()=>handle?{}:null},preventDefault(){this.defaultPrevented=true;}});
  handler(key('ArrowUp',true)); handler(key('Delete',true));
  resizing=true;
  handler(key('ArrowUp',false)); handler(key('Delete',false));
  assert.equal(moves.length,0); assert.equal(deletes,0); assert.equal(cancels,0);
  resizing=false;
  context.drag={kind:'resize'};
  handler(key('ArrowUp',false));handler(key('Delete',false));handler(key('q',false));
  assert.equal(moves.length,0);assert.equal(deletes,0);assert.equal(cancels,0);
  context.drag=null;
  handler(key('ArrowUp',false));
  assert.deepEqual(moves,[{id:'vehicle-1',point:[2,4]}],'일반 조작은 기존 1m 이동 유지');
});
