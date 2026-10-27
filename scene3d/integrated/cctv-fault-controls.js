/* 가상 CCTV의 방향 화면별 장애 조작·경고. 실제 장비 상태나 AI 분석을 수행하지 않는다. */
import { CCTV_FAULT_MODES, LENS_OBSCURATION_REGIONS, LENS_OBSCURATION_OPAQUE_RADIUS } from '../cctv/fault-simulation.js';

export function bindCctvFaultControls({ root, simulation, onChange, onFailure }) {
  const doc=root?.ownerDocument;
  if(!doc || !simulation || typeof simulation.get!=='function' || typeof simulation.set!=='function') {
    throw new TypeError('CCTV 장애 조작 화면과 상태가 필요합니다.');
  }
  const get=id=>{const element=root.querySelector(`#${id}`);if(!element)throw new Error(`CCTV 장애 표시가 없습니다: ${id}`);return element;};
  const controls=get('fault-controls'),warning=get('fault-warning'),reason=get('fault-reason');
  const badge=get('fault-preview-badge'),offline=get('fault-offline-screen'),lens=get('fault-lens-overlay');
  const live=get('fault-analysis-state'),scope=get('fault-scope'),footer=get('fault-preview-quality');
  const buttons=[['fault-offline',CCTV_FAULT_MODES.CAMERA_OFFLINE],['fault-dirty',CCTV_FAULT_MODES.LENS_OBSCURED],['fault-reset',CCTV_FAULT_MODES.NORMAL]];
  const summary=[get('fault-summary'),get('fault-map-alert')];
  const svg=name=>doc.createElementNS('http://www.w3.org/2000/svg',name);
  const defs=svg('defs'),gradient=svg('radialGradient');
  gradient.setAttribute('id','simulated-lens-gradient');
  for(const [offset,color,opacity] of [['0%','#2f2417','1'],[`${LENS_OBSCURATION_OPAQUE_RADIUS*100}%`,'#42311d','1'],['100%','#503d25','0']]) {
    const stop=svg('stop');stop.setAttribute('offset',offset);stop.setAttribute('stop-color',color);stop.setAttribute('stop-opacity',opacity);gradient.append(stop);
  }
  defs.append(gradient);
  const ellipses=LENS_OBSCURATION_REGIONS.map(region=>{
    const ellipse=svg('ellipse');for(const [key,value] of Object.entries({cx:region.x,cy:region.y,rx:region.rx,ry:region.ry}))ellipse.setAttribute(key,String(value));
    ellipse.setAttribute('fill','url(#simulated-lens-gradient)');return ellipse;
  });
  lens.replaceChildren(defs,...ellipses);
  let selected=null,busy=false,disposed=false;
  const cleanups=[];
  function render() {
    if(disposed)return;
    const fault=selected?simulation.get(selected.siteId,selected.directionId):null;
    controls.hidden=!selected;
    for(const [id,mode] of buttons) {get(id).disabled=busy||!selected;get(id).setAttribute('aria-pressed',String(fault?.mode===mode));}
    const label=fault?.mode===CCTV_FAULT_MODES.CAMERA_OFFLINE?'CCTV 고장':'렌즈 오염';
    const isOffline=fault?.mode===CCTV_FAULT_MODES.CAMERA_OFFLINE;
    const isDirty=fault?.mode===CCTV_FAULT_MODES.LENS_OBSCURED;
    badge.hidden=!fault?.warning;badge.textContent=fault?.warning?`! ${label}`:'';
    warning.hidden=!fault?.warning;warning.dataset.faultMode=fault?.mode??'normal';
    reason.textContent=fault?.warning?`${fault.reason} 도로 인식: 미실행 · 통행 상태: 미판정.`:'';
    scope.textContent=selected?`${selected.displayName ?? `GCTV ${selected.number}-${selected.directionNumber}`} 화면에만 적용 · 시나리오와 함께 저장`:'';
    offline.hidden=!isOffline;lens.hidden=!isDirty;
    // SVGElement의 hidden 속성은 HTMLElement처럼 자동 반영되지 않는다.
    if(isDirty)lens.removeAttribute('hidden');else lens.setAttribute('hidden','');
    live.textContent=fault?.warning?(isOffline?'영상 없음 · 입력 불가':'오염 영상 · 인식 불가'):'영상 입력 가능 · AI 분석 연동 전(미실행)';
    footer.textContent=fault?.warning?`! ${label} · 분석 입력 불가`:'화각 임시 · 실제 가림 미검증';
    const faults=simulation.snapshot();
    for(const element of summary) {element.hidden=!faults.length;element.textContent=`! CCTV 장애 ${faults.length}화면 · 해당 화면 도로 인식 불가`;
      element.title=faults.map(item=>item.reason).join('\n');}
  }
  for(const [id,mode] of buttons) {
    const handler=()=>{
      if(disposed||busy||!selected)return;
      try {const fault=simulation.set(selected.siteId,selected.directionId,mode);render();onChange?.(selected.siteId,selected.directionId,fault);}
      catch(error){if(onFailure)onFailure(error);else throw error;}
    };
    get(id).addEventListener('click',handler);cleanups.push(()=>get(id).removeEventListener('click',handler));
  }
  render();
  return {
    selectView(selection) {
      if(disposed)return;
      if(selection!==null && (!selection || !Number.isInteger(selection.number) || selection.number<1
          || !Number.isInteger(selection.directionNumber) || selection.directionNumber<1
          || selection.displayName!==undefined && (typeof selection.displayName!=='string' || !selection.displayName.trim()))) {
        throw new TypeError('CCTV 화면과 표시 번호가 필요합니다.');
      }
      if(selection)simulation.get(selection.siteId,selection.directionId);
      selected=selection?{...selection}:null;render();
    },
    setBusy(value){if(typeof value!=='boolean')throw new TypeError('CCTV 조작 대기 상태가 필요합니다.');busy=value;render();},
    dispose(){if(disposed)return;disposed=true;for(const cleanup of cleanups.splice(0))cleanup();},
  };
}
