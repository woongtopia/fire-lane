/* 저장한 촬영 한 건의 등록·분석 접점. 장면 편집과 API 실패를 분리한다. */
import { ANALYSIS_TRIAL_DEFAULTS, buildAnalysisInput, listAnalysisRoads } from '../cctv/analysis-input.js';
import { createAnalysisRun, normalizeAnalysisApiBase } from '../cctv/analysis-api.js';
import { getCaptureRegistrationError } from '../cctv/camera-registration.js';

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
const missingCaptureRoad = '촬영 방향의 도로를 장면 자료에서 찾지 못했습니다';

export function bindAnalysisPanel({ root, site, createRun = createAnalysisRun,
  objectUrls = URL, now = () => new Date().toISOString() }) {
  const doc = root.ownerDocument ?? root;
  const node = id => root.querySelector(`#${id}`);
  const dialog = node('analysis-dialog'), opener = node('open-analysis');
  if (!dialog || !opener) return null;
  const form = node('analysis-form'), image = node('analysis-image');
  const fields = ['api-base','vehicle-id','privacy-ref','road','scenario','scene-version',
    'expected','expected-width','basis'];
  const roads = listAnalysisRoads(site), byId = new Map(roads.map(r => [r.analysis_id, r]));
  let capture = null, run = null, state = null, input = null, imageUrl = null, disposed = false;
  let generation = 0, imageReady = false;
  let capturedRoadId = '';
  let selectedCamera;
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
  function registrationError() {
    if (selectedCamera === null) return '등록 GCTV를 선택한 뒤 촬영하세요.';
    if (selectedCamera) {
      const virtual = selectedCamera.position_status === 'USER_PLACED_VIRTUAL'
        || selectedCamera.installation?.kind === 'USER_PLACED_VIRTUAL';
      const error = getCaptureRegistrationError(virtual && capture?.metadata.camera.site_id === selectedCamera.site_id
        ? capture.metadata.camera : selectedCamera);
      if (error) return error;
    }
    return capture ? getCaptureRegistrationError(capture.metadata.camera) : null;
  }
  function captureRoadError() {
    return capture && (!byId.has(capturedRoadId) || value('road') !== capturedRoadId) ? missingCaptureRoad : null;
  }
  function lock() {
    const blocked = registrationError();
    opener.disabled = !capture || Boolean(blocked);
    opener.title = blocked ?? '';
    const availability = node('analysis-availability');
    if (availability) { availability.textContent = blocked ?? ''; availability.hidden = !blocked; }
    // 같은 요청의 재시도는 입력을 고정한다. 별도 조건은 새 촬영으로 분리한다.
    for (const name of fields) node(`analysis-${name}`).disabled = Boolean(run);
    node('analysis-road').readOnly = true;
    node('analysis-scenario').readOnly = Boolean(capture?.metadata.camera.server_registration);
    node('analysis-submit').disabled = !capture || !imageReady || Boolean(run) || Boolean(blocked) || Boolean(captureRoadError());
    node('analysis-retry').disabled = !run || Boolean(blocked) || Boolean(state?.busy) || ['succeeded','failed','cancelled'].includes(state?.status);
    node('analysis-stop').disabled = !state?.busy;
    node('analysis-export').disabled = !input || !state;
  }
  function roadNote() {
    const road = byId.get(value('road'));
    node('analysis-road-note').textContent = road
      ? `${road.analysis_label} · ${!road.analysis_available ? road.analysis_reason
        : typeof road.analysis_width_m === 'number' && Number.isFinite(road.analysis_width_m)
          ? `장면 GIS 폭 ${road.analysis_width_m} m (참고) · 분석 기준 폭은 서버에서 확인`
          : '장면 GIS 폭 미확정 · 분석 기준 폭은 서버에서 확인'}`
      : missingCaptureRoad;
  }
  function vehicleNote() {
    node('analysis-vehicle-note').textContent=value('vehicle-id')===ANALYSIS_TRIAL_DEFAULTS.vehicleProfileId
      ? `팀 임시 판정 차량 폭 ${ANALYSIS_TRIAL_DEFAULTS.decisionWidthM} m · 3D 중형 모형 폭 ${ANALYSIS_TRIAL_DEFAULTS.sceneModelWidthM} m. 서로 다른 시험 조건이며 모형 치수는 유지합니다.`
      : '선택한 ID의 판정 제원은 서버에서 확인합니다. 3D 모형의 치수와 자동으로 같아지지 않습니다.';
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
    if (!capture || disposed || registrationError()) return;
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
  listen(node('analysis-road'),'input',roadNote);
  listen(node('analysis-vehicle-id'),'input',vehicleNote);
  listen(form,'submit',event=>{
    event.preventDefault();
    if (run || disposed || !capture || !imageReady) return;
    try {
      const blocked = registrationError() || captureRoadError();
      if (blocked) throw new Error(blocked);
      const registered = capture.metadata.camera.server_registration;
      if (registered && normalizeAnalysisApiBase(value('api-base')) !== registered.api_base) {
        throw new Error('가상 CCTV를 저장한 서버와 분석 API 주소가 다릅니다. 같은 서버 주소를 사용하세요.');
      }
      // 팀 사이트의 같은 출처 로그인 세션으로 등록·분석한다.
      if (node('analysis-expected-width').validity?.badInput) throw new Error('기대 통행 폭은 0 이상인 숫자로 입력하거나 비워 두세요.');
      const next = buildAnalysisInput({capture,road:byId.get(value('road')),scenarioId:value('scenario'),
        sceneVersion:value('scene-version'),expectedOutcome:value('expected'),expectedBasis:value('basis'),
        expectedFreeWidthM:value('expected-width')==='' ? null : Number(value('expected-width')),
        configId:ANALYSIS_TRIAL_DEFAULTS.configId,vehicleProfileId:value('vehicle-id'),
        privacyReviewRef:value('privacy-ref')});
      const current = generation;
      const nextRun = createRun({input:next,apiBase:value('api-base') || '/api/v1',onChange:snapshot=>{
        if (!disposed && current===generation) showState(snapshot);
      }});
      input = next; run = nextRun;
      showState(run.snapshot());
      void run.start().catch(()=>{if(!disposed && generation===current){note('분석 요청을 시작하지 못했습니다. 같은 요청 재시도로 확인하세요.',true);lock();}});
    } catch (error) { note(error.message || '분석 입력을 확인하세요.',true); }
  });
  listen(node('analysis-retry'),'click',async()=>{
    if(!run || state?.busy || registrationError())return;
    const current=generation;
    try { await run.retry(); }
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
  if(!value('vehicle-id'))node('analysis-vehicle-id').value=ANALYSIS_TRIAL_DEFAULTS.vehicleProfileId;
  vehicleNote();lock();
  return {
    open,
    setSelection(camera) {
      if (disposed) return;
      selectedCamera = camera ? {site_id:camera.id, source_feature_index:camera.source_feature_index,
        cctv_site_id:camera.source_properties?.cctv_site_id, position_status:camera.position_status,
        source_path:camera.source_path, source_sha256:camera.source_sha256,
        team_source_feature_index:camera.team_source_feature_index,
        installation:camera.installation ? structuredClone(camera.installation) : undefined} : null;
      lock();
      if (registrationError() && dialog.open) dialog.close();
    },
    setCapture(next) {
      if (disposed) return;
      generation++; run?.dispose(); run=null; state=null; input=null;
      if(imageUrl)objectUrls.revokeObjectURL(imageUrl);
      capture={blob:next.blob,metadata:structuredClone(next.metadata),filename:next.filename};
      imageReady=false; imageUrl=objectUrls.createObjectURL(capture.blob); image.src=imageUrl;
      const camera=capture.metadata.camera;
      const directionRoadId=camera.server_registration?.road_segment_id
        ?? (typeof camera.direction_id==='string' ? camera.direction_id.split(':')[1] : '');
      capturedRoadId=byId.has(directionRoadId) ? directionRoadId : '';
      node('analysis-capture-label').textContent=`${camera.display_label ?? camera.display_name ?? `GCTV ${camera.gctv_number}`} · ${capture.filename} · ${capture.metadata.captured_at}`;
      node('analysis-scene-version').value=`capture-${capture.metadata.captured_at.replace(/[^0-9]/g,'')}`;
      // 새 사진에 저장 당시의 연결만 넘긴다. 확인할 ID가 없으면 이전 입력을 재사용하지 않는다.
      const scenarioId=camera.server_registration?.scenario_id ?? capture.metadata.scenario_id;
      node('analysis-scenario').value=typeof scenarioId==='string' && scenarioId.trim().length<=256
        && !/[\u0000-\u001f\u007f]/.test(scenarioId) ? scenarioId.trim() : '';
      if (camera.server_registration) {
        node('analysis-api-base').value=camera.server_registration.api_base;
      }
      node('analysis-expected').value=''; node('analysis-basis').value=''; node('analysis-road').value=capturedRoadId;
      node('analysis-expected-width').value='';
      node('analysis-identifiers').textContent=''; node('analysis-result').textContent='분석 전';
      roadNote(); lock();
      const blocked = registrationError() || captureRoadError();
      note(blocked ?? '촬영 방향의 도로를 자동 지정했습니다. 기대 결과를 지정한 뒤 등록·분석을 요청하세요. ROI와 기준 폭은 서버에서 준비합니다.',Boolean(blocked));
    },
    dispose() {
      if(disposed)return;
      disposed=true; generation++;run?.dispose();
      listeners.splice(0).forEach(fn=>fn());
      if(imageUrl)objectUrls.revokeObjectURL(imageUrl);
      image.removeAttribute('src'); capture=null;input=null;state=null;run=null;
      opener.disabled=true; if(dialog.open)dialog.close();
    },
  };
}
