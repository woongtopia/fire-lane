/* 저장한 촬영 한 건의 등록·분석 접점. 장면 편집과 API 실패를 분리한다. */
import { buildAnalysisInput, imagePointFromClient, listAnalysisRoads } from '../cctv/analysis-input.js';
import { createAnalysisRun } from '../cctv/analysis-api.js';

const labels = { ready:'분석 조건을 지정하세요.', registering:'사진 등록 중', requesting:'분석 요청 중',
  queued:'분석 대기', running:'분석 중', succeeded:'분석 완료', failed:'분석 실패',
  cancelled:'서버에서 분석이 취소됐습니다.', error:'연결 또는 응답 오류',
  stopped:'조회 중지 · 서버 작업은 계속될 수 있습니다.', timeout:'조회 시간 초과 · 같은 작업을 다시 조회할 수 있습니다.' };
const colors = { green:'통행 가능', yellow:'주의', red:'통행 불가' };
const passability = {passable:'통행 가능',impassable:'통행 불가',review_required:'검토 필요'};
const publication = { pending:'도로 상태 반영 확인 전', current:'현재 도로 상태 반영 확인',
  history_only:'이력으로만 저장 · 현재 도로 상태에 반영되지 않음',
  superseded:'현재 도로 상태가 다른 결과로 변경됨', unverified:'현재 도로 상태 반영 미확인' };
const metres = value => typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(3)} m` : '미산출';

export function bindAnalysisPanel({ root, site, createRun = createAnalysisRun,
  objectUrls = URL, now = () => new Date().toISOString() }) {
  const doc = root.ownerDocument ?? root;
  const node = id => root.querySelector(`#${id}`);
  const dialog = node('analysis-dialog'), opener = node('open-analysis');
  if (!dialog || !opener) return null;
  const form = node('analysis-form'), image = node('analysis-image'), overlay = node('analysis-roi');
  const fields = ['api-base','api-token','config-id','vehicle-id','privacy-ref','road','scenario','scene-version',
    'expected','basis','roi-input'];
  const roads = listAnalysisRoads(site), byId = new Map(roads.map(r => [r.analysis_id, r]));
  let capture = null, points = [], run = null, state = null, input = null, imageUrl = null, disposed = false;
  let generation = 0, imageReady = false;
  const listeners = [];
  function listen(target, type, handler) {
    target.addEventListener(type, handler);
    listeners.push(() => target.removeEventListener(type, handler));
  }
  function value(name) { return node(`analysis-${name}`).value.trim(); }
  function note(text, error = false) {
    node('analysis-status').textContent = text;
    node('analysis-status').dataset.state = error ? 'error' : 'ready';
  }
  function lock() {
    // 같은 요청의 재시도는 입력을 고정한다. 별도 조건은 새 촬영으로 분리한다.
    for (const name of fields) node(`analysis-${name}`).disabled = Boolean(run);
    node('analysis-api-token').disabled = Boolean(state?.busy);
    for (const id of ['analysis-roi-clear','analysis-roi-undo']) node(id).disabled = Boolean(run) || !capture;
    node('analysis-submit').disabled = !capture || !imageReady || Boolean(run);
    node('analysis-retry').disabled = !run || Boolean(state?.busy) || ['succeeded','failed','cancelled'].includes(state?.status);
    node('analysis-stop').disabled = !state?.busy;
    node('analysis-export').disabled = !input || !state;
    overlay.setAttribute('aria-disabled', String(Boolean(run) || !capture || !imageReady));
  }
  function renderRoi() {
    overlay.replaceChildren();
    if (points.length) {
      const shape = doc.createElementNS('http://www.w3.org/2000/svg', points.length >= 3 ? 'polygon' : 'polyline');
      shape.setAttribute('points', points.map(p => p.join(',')).join(' '));
      shape.setAttribute('class', 'analysis-roi-shape');
      overlay.append(shape);
      for (const [x,y] of points) {
        const circle = doc.createElementNS('http://www.w3.org/2000/svg','circle');
        circle.setAttribute('cx',x); circle.setAttribute('cy',y); circle.setAttribute('r','8');
        overlay.append(circle);
      }
    }
    node('analysis-roi-count').textContent = `${points.length}점 · 원본 1920×1080 픽셀`;
  }
  function updateRoi(next) {
    points = next;
    node('analysis-roi-input').value = JSON.stringify(points);
    renderRoi();
  }
  function roadNote() {
    const road = byId.get(value('road'));
    node('analysis-road-note').textContent = road
      ? `${road.analysis_label} · ${road.analysis_available ? `GIS 기준 폭 ${road.analysis_width_m} m` : road.analysis_reason}`
      : '촬영 사진의 ROI에 해당하는 도로 ID를 선택하세요. 카메라 설치 도로와 다를 수 있습니다.';
  }
  function showState(next) {
    state = next;
    const status = next.stage === 'verifying' && next.busy && next.status === 'succeeded'
      ? '분석 완료 · 도로 상태 반영 확인 중' : labels[next.status] ?? next.status;
    const reason = next.error?.message || next.reason_code;
    note([status, reason].filter(Boolean).join(' · '), ['error','failed','timeout'].includes(next.status));
    node('analysis-identifiers').textContent = [
      next.client_run_id && `실행 ${next.client_run_id}`, next.photo_id && `사진 ${next.photo_id}`,
      next.job_id && `분석 ${next.job_id}`,
    ].filter(Boolean).join('\n');
    const result = next.result;
    const outcome = next.outcome === 'analysis_unavailable' ? '분석 불가'
      : result?.status === 'succeeded' && colors[result?.color] ? colors[result.color]
        : next.outcome === 'execution_error' ? '실행 오류'
          : next.outcome === 'analysis_failed' ? '분석 실패 · 사유 확인 필요' : '판정 없음';
    node('analysis-result').textContent = result ? [
      `분석 판정: ${outcome}`, `추정 폭(차감 전): ${metres(result.raw_free_width_m)}`,
      `판정용 폭: ${metres(result.free_width_m)}`, `차량 폭: ${metres(result.vehicle_width_m)}`,
      publication[next.publication_state] ?? '도로 상태 반영 미확인',
      result.publication_reason_code && `반영 사유: ${result.publication_reason_code}`,
      next.road_status && `조회한 도로 상태 버전: ${next.road_status.version}`,
      next.road_status && `현재 도로 판정: ${passability[next.road_status.effective_passability] ?? '미확인'}`,
      next.road_status?.manual_judgment && `사람 검토: ${passability[next.road_status.manual_judgment.decision] ?? '미확인'} · ${next.road_status.manual_judgment.status ?? ''} · ${next.road_status.manual_judgment.reason ?? ''}`,
    ].filter(Boolean).join('\n') : outcome;
    lock();
  }
  function open() {
    if (!capture || disposed) return;
    if (!dialog.open) dialog.showModal();
  }
  const options = roads.map(road => {
    const option = doc.createElement('option'); option.value = road.analysis_id;
    option.label = road.analysis_label; return option;
  });
  node('analysis-roads').replaceChildren(...options);
  listen(opener,'click',open);
  listen(node('analysis-close'),'click',()=>dialog.close());
  listen(dialog,'keydown',event=>event.stopPropagation());
  listen(image,'load',()=>{
    if (!capture || disposed) return;
    imageReady = image.naturalWidth === 1920 && image.naturalHeight === 1080;
    if (!imageReady) note('촬영 이미지의 실제 크기가 1920×1080이 아닙니다.',true);
    lock();
  });
  listen(image,'error',()=>{imageReady=false;note('저장한 촬영 이미지 미리보기를 읽지 못했습니다.',true);lock();});
  listen(overlay,'click',event=>{
    if (run || !capture || !imageReady || disposed) return;
    const point = imagePointFromClient({clientX:event.clientX,clientY:event.clientY,rect:image.getBoundingClientRect()});
    if (point && points.length < 64) updateRoi([...points,point]);
  });
  listen(node('analysis-roi-undo'),'click',()=>{if(!run)updateRoi(points.slice(0,-1));});
  listen(node('analysis-roi-clear'),'click',()=>{if(!run)updateRoi([]);});
  listen(node('analysis-roi-input'),'change',()=>{
    if (run) return;
    try {
      const next = JSON.parse(value('roi-input'));
      if (!Array.isArray(next) || next.length > 64 || next.some(p=>!Array.isArray(p) || p.length!==2
          || p.some(v=>!Number.isFinite(v)) || p[0]<0 || p[0]>1919 || p[1]<0 || p[1]>1079)) throw new Error();
      points = next; renderRoi();
    } catch { note('ROI 좌표를 [[x,y], ...] 형식과 원본 이미지 범위로 입력하세요.',true); }
  });
  listen(node('analysis-road'),'input',roadNote);
  listen(form,'submit',event=>{
    event.preventDefault();
    if (run || disposed || !capture || !imageReady) return;
    try {
      if (!value('api-base') || !value('api-token')) throw new Error('API 주소와 토큰을 입력하세요. 담당자가 제공한 접속 정보를 사용합니다.');
      const next = buildAnalysisInput({capture,road:byId.get(value('road')),scenarioId:value('scenario'),
        sceneVersion:value('scene-version'),expectedOutcome:value('expected'),expectedBasis:value('basis'),
        roi:JSON.parse(value('roi-input')),configId:value('config-id'),vehicleProfileId:value('vehicle-id'),
        privacyReviewRef:value('privacy-ref')});
      const current = generation;
      const nextRun = createRun({input:next,apiBase:value('api-base'),token:value('api-token'),onChange:snapshot=>{
        if (!disposed && current===generation) showState(snapshot);
      }});
      input = next; run = nextRun;
      showState(run.snapshot());
      void run.start().catch(()=>{if(!disposed && generation===current){note('분석 요청을 시작하지 못했습니다. 같은 요청 재시도로 확인하세요.',true);lock();}});
    } catch (error) { note(error.message || '분석 입력을 확인하세요.',true); }
  });
  listen(node('analysis-retry'),'click',async()=>{
    if(!run || state?.busy)return;
    const current=generation;
    try { await run.retry({token:value('api-token')}); }
    catch(error) { if(!disposed && current===generation)note(error.message || '재시도 입력을 확인하세요.',true); }
  });
  listen(node('analysis-stop'),'click',()=>run?.stop());
  listen(node('analysis-export'),'click',()=>{
    if (!input || !state) return;
    const record = {kind:'SCENE3D_ANALYSIS_CLIENT_RECORD',version:1,exported_at:now(),
      capture_filename:capture.filename,dataset_id:'simulation',registration_metadata:input.metadata,
      experiment_manifest:input.manifest,analysis_input:input.analysis,run:state};
    const url = objectUrls.createObjectURL(new Blob([JSON.stringify(record,null,2)+'\n'],{type:'application/json'}));
    const link = doc.createElement('a'); link.href=url;
    link.download=capture.filename.replace(/\.png$/i,'')+'.analysis.json';
    doc.body.append(link); link.click(); link.remove();
    setTimeout(()=>objectUrls.revokeObjectURL(url),1000);
  });
  lock();
  return {
    open,
    setCapture(next) {
      if (disposed) return;
      generation++; run?.dispose(); run=null; state=null; input=null;
      if(imageUrl)objectUrls.revokeObjectURL(imageUrl);
      capture={blob:next.blob,metadata:structuredClone(next.metadata),filename:next.filename};
      imageReady=false; imageUrl=objectUrls.createObjectURL(capture.blob); image.src=imageUrl;
      const camera=capture.metadata.camera;
      node('analysis-capture-label').textContent=`${camera.display_label ?? camera.display_name ?? `GCTV ${camera.gctv_number}`} · ${capture.filename} · ${capture.metadata.captured_at}`;
      node('analysis-scene-version').value=`capture-${capture.metadata.captured_at.replace(/[^0-9]/g,'')}`;
      node('analysis-expected').value=''; node('analysis-basis').value=''; node('analysis-road').value='';
      node('analysis-identifiers').textContent=''; node('analysis-result').textContent='분석 전';
      opener.disabled=false; updateRoi([]); roadNote(); lock();
      note('저장한 사진을 고정했습니다. 도로·ROI와 기대 결과를 지정한 뒤 등록·분석을 요청하세요.');
    },
    dispose() {
      if(disposed)return;
      disposed=true; generation++;run?.dispose();
      listeners.splice(0).forEach(fn=>fn());
      if(imageUrl)objectUrls.revokeObjectURL(imageUrl);
      node('analysis-api-token').value=''; image.removeAttribute('src'); capture=null;input=null;state=null;run=null;
      opener.disabled=true; if(dialog.open)dialog.close();
    },
  };
}
