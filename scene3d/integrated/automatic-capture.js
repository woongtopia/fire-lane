/* GIS가 선정한 목록을 받는 3D 실행부. 요청 조회·진행 보고 HTTP 계약과 분리한다. */
import { createCaptureBatch } from '../cctv/capture-batch.js';
import { createPhotoRegistration, createAnalysisRun, normalizeAnalysisApiBase } from '../cctv/analysis-api.js';
import { buildAnalysisInput, EXPECTED_ANALYSIS_OUTCOMES } from '../cctv/analysis-input.js';
import { buildCaptureMetadata } from '../cctv/capture-client.js';
import { captureCctvFrame, createCctvFrameSession } from '../cctv/capture-frame.js';

export function createAutomaticCapture({ THREE, view, display, site, cameraData, roadSites, cameraOptions,
  state, faultSimulation, appearanceRevision, getWeather, canStart, onBusy = () => {}, onChange = () => {},
  renderFrame = captureCctvFrame, createRegistration = createPhotoRegistration, createAnalysis = createAnalysisRun,
  createFrameSession = createCctvFrameSession,
  now = () => new Date().toISOString(),
  pageUrl = globalThis.location?.href }) {
  let scene = null, busy = false, disposed = false, frameSession = null;
  const releaseFrameSession = () => {
    const previous = frameSession;
    frameSession = null;
    previous?.dispose();
  };
  const setBusy = next => {
    if (busy === next) return;
    busy = next;
    onBusy(next);
  };
  const batch = createCaptureBatch({ cameraData, roadSites, site,
    async capture(target) {
      const option = cameraOptions.get(target.direction.id);
      if (!option || option.camera.id !== target.siteId) throw new Error('촬영 방향과 장면 CCTV가 일치하지 않습니다.');
      const selection = display.getCapture(target.siteId, target.direction.id);
      const fault = scene.faults.get(target.direction.id);
      if (!fault?.image_available) {
        const error = new Error(fault?.reason || '촬영 방향의 영상 입력 상태를 확인할 수 없습니다.');
        error.captureCode = 'camera_unavailable';
        throw error;
      }
      if (scene.weather) view.setWeatherPhase?.(scene.weather.phase_s, {renderFrame:false});
      const metadata = buildCaptureMetadata({selection, gctvNumber:option.number, directionNumber:option.directionNumber,
        placementSnapshot:scene.placements, site, cameraData, appearanceMode:scene.appearance,
        appearanceRevision, roadMask:false, faultSimulation:fault, weather:scene.weather,
        roadsideWalls:scene.roadsideWalls,
        lighting:view.getLightingSnapshot(selection.camera), capturedAt:now()});
      // 공통 사진 API는 RGB와 실험 JSON을 받는다. 수동 촬영의 로컬 마스크 저장은 그대로 둔다.
      const sceneVersion = scene.version;
      frameSession ??= createFrameSession();
      const frame = await renderFrame({THREE, renderer:view.renderer, scene:view.scene, camera:selection.camera,
        includeRoadMask:false, faultSimulation:fault, weather:scene.weather, captureSession:frameSession});
      return {blob:frame.blob, metadata, sceneVersion,
        filename:`GCTV${option.number}-${option.directionNumber}_${metadata.captured_at.replace(/[^0-9]/g,'')}.png`};
    },
    async createRegistration({capture, target, settings, request, item, onChange:changed, beforeStep, onRegistered}) {
      const input = buildAnalysisInput({...settings, capture, road:target.road,
        scenarioId:request.scenario_id, sceneVersion:scene.version});
      if (settings.analyze === true) {
        // 회차·방향으로 만든 키는 조회/보고 재시도와 관계없이 같은 사진·분석 요청을 가리킨다.
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(
          JSON.stringify([request.capture_request_id,item.camera_id,item.direction_id])));
        const key = Array.from(new Uint8Array(digest), byte=>byte.toString(16).padStart(2,'0')).join('');
        return createAnalysis({input, apiBase:settings.apiBase, token:settings.token, onChange:changed, pageUrl,
          clientRunId:item.client_run_id, photoIdempotencyKey:`3d-photo-${key}`, analysisIdempotencyKey:`3d-analysis-${key}`,
          beforeStep,onRegistered,waitForCapacity:true,pollIntervalMs:250,maxPolls:480});
      }
      return createRegistration({input, apiBase:settings.apiBase, token:settings.token, onChange:changed, pageUrl});
    },
    onChange(next) {
      try {
        if (next.status !== 'running') releaseFrameSession();
      } finally {
        setBusy(next.status === 'running' || next.status === 'paused');
        onChange(next);
      }
    },
  });
  return {
    start(request, settings, hooks = {}) {
      if (disposed) throw new Error('3D 자동 촬영 연결이 종료됐습니다.');
      const config = structuredClone(settings ?? {});
      config.apiBase = normalizeAnalysisApiBase(config.apiBase, pageUrl);
      if (config.token === undefined || config.token === null || config.token === '') {
        let pageOrigin = null;
        try { pageOrigin = new URL(pageUrl).origin; } catch { pageOrigin = null; }
        if (new URL(config.apiBase).origin !== pageOrigin) {
          throw new Error('다른 주소의 API는 로그인 세션을 쓸 수 없습니다. 현재 화면과 같은 주소의 /api/v1을 사용해 주세요.');
        }
      } else if (typeof config.token !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(config.token)) {
        throw new Error('simulation 권한의 API 토큰이 필요합니다.');
      }
      if (!EXPECTED_ANALYSIS_OUTCOMES.includes(config.expectedOutcome)
          || typeof config.expectedBasis !== 'string' || !config.expectedBasis.trim()) {
        throw new Error('자동 촬영 전에 시나리오의 기대 결과와 근거를 지정하세요.');
      }
      if (config.expectedFreeWidthM !== undefined && config.expectedFreeWidthM !== null
          && (typeof config.expectedFreeWidthM !== 'number' || !Number.isFinite(config.expectedFreeWidthM) || config.expectedFreeWidthM < 0)) {
        throw new Error('기대 가용 폭은 별도로 확인한 0 이상 숫자 또는 미입력이어야 합니다.');
      }
      for (const key of ['configId','vehicleProfileId','privacyReviewRef']) {
        if (typeof config[key] !== 'string' || !config[key].trim()) throw new Error('촬영 등록에 필요한 설정을 확인하세요.');
      }
      if (config.analyze === true) config.analysisConcurrency = 4;
      // 실행 중인 요청의 중복 여부는 실행기가 판정한다. 장면 스냅샷을 다시 만들지 않는다.
      if (busy || batch.snapshot().capture_request_id === request?.capture_request_id) return batch.start(request, config, hooks);
      if (!canStart()) throw new Error('진행 중인 편집·촬영을 마친 뒤 자동 촬영을 시작하세요.');
      scene = {placements:state.snapshot(), weather:structuredClone(getWeather()), appearance:view.getGisAppearance(),
        roadsideWalls:structuredClone(view.getRoadsideWalls?.() ?? null),
        version:config.sceneVersion || `capture-${now().replace(/[^0-9]/g,'')}`, faults:new Map()};
      for (const {camera,direction} of cameraOptions.values()) {
        scene.faults.set(direction.id, structuredClone(faultSimulation.get(camera.id,direction.id)));
      }
      return batch.start(request, config, hooks);
    },
    retry: options => batch.retry(options),
    stop() { try { return batch.stop(); } finally { releaseFrameSession(); } },
    snapshot: () => batch.snapshot(),
    dispose() {
      if (disposed) return;
      disposed = true;
      try { batch.dispose(); } finally {
        try { releaseFrameSession(); } finally { setBusy(false); scene = null; }
      }
    },
  };
}
