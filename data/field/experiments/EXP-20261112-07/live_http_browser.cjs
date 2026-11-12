/* EXP-20261112-07: real browser/rendering/API; no route or AI mocks. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../../../..');
const url = new URL(process.env.FIRELANE_LIVE_HTTP_URL);
assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname), 'Only isolated loopback servers are allowed');
assert.equal(url.protocol, 'http:');
const output = path.resolve(process.env.FIRELANE_LIVE_HTTP_OUTPUT_DIR);
fs.mkdirSync(output, { recursive: true });
assert.ok(!fs.existsSync(path.join(output, 'browser-results.json')), 'Preserve previous run evidence');
const write = (name, value) => fs.writeFileSync(path.join(output, name), JSON.stringify(value, null, 2) + '\n');
const report = { status: 'running', started_at: new Date().toISOString(), checks: [], rounds: [],
  screenshots: [], page_errors: [], console_errors: [], http_failures: [], network_failures: [],
  scope: 'Actual Chrome/WebGL, original 3D worker, loopback API/PostgreSQL and real B2. No API/AI mock. GIS request creation is submitted by this observer; GIS route rendering and EC2 KPI are outside scope.',
  observation_interval_ms: 250, environment_note: 'Current working tree, including existing user 3D appearance edits; no product restoration or experiment-time product edits.' };
const check = (name, passed, detail) => report.checks.push({ name, status: passed ? 'pass' : 'fail', ...(detail === undefined ? {} : { detail }) });
const persist = () => write('browser-results.json', report);
const cleanUrl = value => { try { const parsed = new URL(value); return parsed.origin + parsed.pathname; } catch { return 'unparseable-url'; } };
const sourcePaths = ['scene3d/vehicles/playground/main.js', 'scene3d/cctv/capture-frame.js',
  'scene3d/cctv/capture-batch.js', 'scene3d/cctv/analysis-api.js', 'scene3d/integrated/automatic-capture.js',
  'scene3d/integrated/capture-request-worker.js', 'scene3d/gis/generated/site.json',
  'scene3d/gis/generated/expansion.json', 'scene3d/cctv/generated/cameras.json',
  'scene3d/cctv/generated/camera-expansion.json', 'web/data/cctv.geojson'];
report.source_sha256 = Object.fromEntries(sourcePaths.map(file => [file,
  crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, file))).digest('hex')]));
report.commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();

async function run() {
  const playwright = require(process.env.FIRELANE_LIVE_HTTP_PLAYWRIGHT_MODULE
    || 'C:/Users/aica_/AppData/Local/Temp/firelane-validation-20261111/browser-tests/node_modules/playwright');
  let browser, page;
  const screenshot = async name => { await page.screenshot({ path: path.join(output, name) }); report.screenshots.push(name); };
  const downloadJson = async (selector, name) => {
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator(selector).click()]);
    await download.saveAs(path.join(output, name));
    return JSON.parse(fs.readFileSync(path.join(output, name), 'utf8'));
  };
  try {
    browser = await playwright.chromium.launch({ headless: true, executablePath:
      process.env.FIRELANE_LIVE_HTTP_BROWSER_EXECUTABLE || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
    report.browser = browser.version();
    page = await browser.newPage({ viewport: { width: 1366, height: 900 }, acceptDownloads: true, serviceWorkers: 'block' });
    page.setDefaultTimeout(30000);
    page.on('pageerror', error => report.page_errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') report.console_errors.push({ text: message.text(), url: cleanUrl(message.location().url) }); });
    page.on('response', response => { if (response.status() >= 400) report.http_failures.push({ method: response.request().method(), url: cleanUrl(response.url()), status: response.status() }); });
    page.on('requestfailed', request => report.network_failures.push({ method: request.method(), url: cleanUrl(request.url()), error: request.failure()?.errorText }));
    await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !document.querySelector('#tool-scenario')?.disabled, null, { timeout: 120000 });
    // Use the exact GIS selection helper and its actual MapLibre distance implementation.
    await page.addScriptTag({ url: 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.1.0/dist/maplibre-gl.js' });
    report.targets = await page.evaluate(async () => {
      const [{ selectDestinationCameras }, { loadExpandedCctvReview }, geo, siteBytes, cameraBytes] = await Promise.all([
        import('/web/js/ui/destination-capture.js'), import('/scene3d/cctv/expansion-review.js'),
        fetch('/web/data/cctv.geojson').then(value => value.json()),
        fetch('/scene3d/gis/generated/site.json').then(value => value.arrayBuffer()),
        fetch('/scene3d/cctv/generated/cameras.json').then(value => value.arrayBuffer()),
      ]);
      const destination = { lon: 126.92676, lat: 35.14899 };
      const ids = selectDestinationCameras(geo.features, destination,
        (a, b) => new maplibregl.LngLat(...a).distanceTo(new maplibregl.LngLat(...b)));
      const expanded = await loadExpandedCctvReview({ siteBytes, cameraBytes,
        gisExpansionUrl: '/scene3d/gis/generated/expansion.json', cameraExpansionUrl: '/scene3d/cctv/generated/camera-expansion.json' });
      const cameras = ids.map(id => {
        const camera = expanded.cameras.find(value => value.source_properties.cctv_site_id === id);
        if (!camera) throw new Error(`GIS camera has no 3D counterpart: ${id}`);
        return { camera_id: id, scene_camera_id: camera.id,
          directions: expanded.roadSites.get(camera.id).directions.map(direction => ({ direction_id: direction.id, source_road_ids: direction.source_road_ids })) };
      });
      return { destination, radius_m: 150, camera_ids: ids, cameras,
        directions: cameras.reduce((sum, camera) => sum + camera.directions.length, 0),
        road_filter: 'omitted: original 21-direction issue baseline, not current GIS route filter' };
    });
    write('targets.json', report.targets); persist();
    assert.equal(report.targets.camera_ids.length, 7, 'Expected seven actual GIS cameras');
    assert.equal(report.targets.directions, 21, 'Expected 21 actual 3D directions');
    check('실제 GIS 선택 함수·MapLibre 거리·3D 확장자료: 7 CCTV / 21방향', true);
    console.log('Actual target selection: 7 cameras / 21 directions');

    await page.locator('#tool-scenario').click();
    await page.locator('.scenario-connection > summary').click();
    await page.locator('#scenario-save').click();
    await page.waitForFunction(() => document.querySelector('.scenario-library-message')?.textContent.includes('서버에 저장했습니다'));
    report.scenario_id = await page.locator('#capture-connection-scenario').inputValue();
    assert.ok(report.scenario_id);
    await page.locator('[data-action=close]').click();
    const before = await downloadJson('#scenario-export', 'scene-before.json');
    report.initial_scene = { placements: before.placements.length, virtual_cameras: before.virtual_cameras.length, environment: before.environment };
    await page.locator('#capture-connection > summary').click();
    await page.locator('#capture-connection-expected').selectOption('normal');
    await page.locator('#capture-connection-basis').fill('EXP-20261112-07: 새 브라우저 기본 배치에 추가 장애물 없음. 두 회차의 새 사진과 서버 재사용 경로 진단용이며 독립 통행 폭 정확도 검증이 아님.');
    report.executor_tab_id = await page.locator('#capture-connection-tab').inputValue();
    await page.locator('#capture-connection-start').click();
    await page.waitForFunction(() => document.querySelector('#capture-connection-status')?.dataset.state === 'connected');
    await screenshot('01-connected.png');
    check('실제 UI에서 서버 저장·GIS 요청 대기 연결', true);

    const headers = { 'X-Dataset-Id': 'simulation' };
    const contextId = crypto.randomUUID();
    report.capture_context = { context_id: contextId, incident_id: null,
      explanation: 'Two requests share context/scenario/conditions. Original automatic capture input is unchanged; no incident or baseline is injected.' };
    const terminal = new Set(['completed', 'partial', 'failed', 'cancelled', 'expired']);
    for (let number = 1; number <= 2; number++) {
      const round = { number, started_at: new Date().toISOString(), observations: [] };
      report.rounds.push(round); persist();
      const input = { context_id: contextId, executor_tab_id: report.executor_tab_id, scenario_id: report.scenario_id,
        destination: report.targets.destination, radius_m: 150, camera_ids: report.targets.camera_ids,
        config_id: 'cfg-segformer-b2-corridor-v1', vehicle_profile_id: 'vehicle-midsize-pumper-team-v1' };
      write(`round-${number}-request.json`, input);
      const began = performance.now();
      const response = await page.request.post(url.origin + '/api/v1/capture-requests', {
        headers: { ...headers, 'Idempotency-Key': 'exp-397-' + crypto.randomUUID() }, data: input });
      round.creation_status = response.status();
      round.resource = await response.json(); persist();
      assert.equal(response.status(), 201, 'Actual capture request must be created');
      round.capture_request_id = round.resource.capture_request_id;
      let lastState;
      while (!terminal.has(round.resource.status)) {
        assert.ok(performance.now() - began < 480000, `Round ${number} did not reach a terminal state in 8 minutes`);
        await new Promise(resolve => setTimeout(resolve, 250));
        const current = await page.request.get(url.origin + round.resource.status_path, { headers });
        assert.equal(current.status(), 200);
        round.resource = await current.json();
        const state = `${round.resource.status}:${round.resource.version}`;
        if (state !== lastState) {
          lastState = state; round.observations.push({ elapsed_ms: Math.round(performance.now() - began), status: round.resource.status,
            version: round.resource.version, items: round.resource.items.length,
            succeeded: round.resource.items.filter(item => item.analysis_status === 'succeeded').length,
            failed: round.resource.items.filter(item => item.analysis_status === 'failed').length });
          persist();
        }
      }
      round.request_to_terminal_ms = Math.round(performance.now() - began);
      round.finished_at = new Date().toISOString(); persist();
      await page.waitForFunction(() => !document.querySelector('#automatic-capture-close')?.hidden, null, { timeout: 30000 });
      round.export_file = `round-${number}-export.json`;
      round.snapshot = await downloadJson('#automatic-capture-export', round.export_file);
      round.publication_reasons = {};
      for (const item of round.snapshot.items) {
        const reason = item.publication_reason_code ?? '(null)';
        round.publication_reasons[reason] = (round.publication_reasons[reason] ?? 0) + 1;
      }
      check(`회차 ${number}: 21방향 모두 실제 처리 완료`, round.resource.status === 'completed' && round.resource.items.length === 21,
        { status: round.resource.status, elapsed_ms: round.request_to_terminal_ms, reasons: round.publication_reasons });
      await screenshot(`0${number + 1}-round-${number}.png`);
      await page.locator('#automatic-capture-close').click(); persist();
      console.log(`Round ${number}: ${round.resource.status}, ${round.resource.items.length} items, ${round.request_to_terminal_ms} ms; ${JSON.stringify(round.publication_reasons)}`);
    }
    await page.locator('#capture-connection-stop').click();
    await page.waitForFunction(() => !document.querySelector('#capture-connection-start')?.disabled);
    const after = await downloadJson('#scenario-export', 'scene-after.json');
    for (const field of ['placements', 'virtual_cameras', 'environment', 'faults']) {
      check(`두 회차 사이 장면 조건 유지: ${field}`, JSON.stringify(before[field]) === JSON.stringify(after[field]));
    }
    const allItems = report.rounds.flatMap(round => round.resource.items);
    for (const key of ['photo_id', 'job_id', 'analysis_result_id']) {
      check(`매번 새 ${key}: 42개`, allItems.length === 42 && allItems.every(item => item[key]) && new Set(allItems.map(item => item[key])).size === 42);
    }
    check('서버 재사용도 이번 사진 succeeded 유지', allItems.every(item => item.analysis_status === 'succeeded' && item.analysis_photo_id === item.photo_id));
    const second = report.rounds[1];
    const reuseCount = (second.publication_reasons.same_frame ?? 0) + (second.publication_reasons.frame_unchanged ?? 0);
    check('둘째 회차 21방향 서버 재사용 사유 보존', reuseCount === 21, { reused: reuseCount, expected: 21 });
    report.performance = { second_round_under_15000_ms: second.request_to_terminal_ms <= 15000,
      request_to_terminal_ms: second.request_to_terminal_ms, target_ms: 15000, scope: report.scope };
    check('둘째 회차 15초 기대값', report.performance.second_round_under_15000_ms, report.performance);
    report.optional_asset_failures = report.http_failures.filter(item => item.method === 'GET' && item.status === 404 && item.url === url.origin + '/favicon.ico');
    check('페이지·네트워크 오류 없음', !report.page_errors.length && !report.network_failures.length
      && !report.http_failures.some(item => !report.optional_asset_failures.includes(item))
      && !report.console_errors.some(item => !(item.url === url.origin + '/favicon.ico' && /404/.test(item.text))));
    report.status = 'completed';
    report.acceptance_passed = report.checks.every(item => item.status === 'pass');
  } catch (error) {
    report.status = 'failed'; report.failure = { message: error.message, stack: error.stack };
    if (page) await screenshot('failure.png').catch(() => {});
    process.exitCode = 1;
  } finally {
    report.finished_at = new Date().toISOString(); persist();
    if (browser) await browser.close();
    console.log(JSON.stringify({ status: report.status, acceptance_passed: report.acceptance_passed,
      checks: report.checks.length, failed_checks: report.checks.filter(item => item.status === 'fail').map(item => item.name), failure: report.failure?.message }));
  }
}
run().catch(error => { report.status = 'failed'; report.failure = { message: error.message }; persist(); console.error(error.message); process.exitCode = 1; });
