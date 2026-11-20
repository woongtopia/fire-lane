#!/usr/bin/env node
/* #459: 실제 로컬 3D + 같은 출처 BroadcastChannel. 서버 API는 모두 합성 응답이다.
 * 새 브라우저 컨텍스트만 사용하며 EC2·사진 등록·AI·기존 사용자 저장소에 접근하지 않는다. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const ROOT = path.resolve(__dirname, '..'), SCENARIO = 'synthetic-live-459';
const HELP = `#459 현재 화면 브라우저 회귀 (합성 API, 실제 서버·AI 검증 아님)
먼저: uv run --locked python tools/serve.py --scene3d 8011 --host 127.0.0.1
node tools/check_scene3d_live_view.cjs [옵션]
  --url URL                 기본 http://127.0.0.1:8011/scene3d/integrated/ (localhost/127.0.0.1만)
  --playwright-module PATH  설치된 playwright 모듈 경로 (기본 require('playwright'))
  --browser-executable PATH Chrome/Chromium 실행 파일 (기본 Playwright Chromium)
  --output-dir PATH         PNG/JSON/합성 API HAR 폴더 (기본 새 OS 임시 폴더)
  --help                    도움말
기존 프로필·비어 있지 않은 출력 폴더·outputs/는 사용하지 않습니다.
자동 회차 running/paused 보류·늦은 결과 폐기는 Node 단위회귀의 범위입니다.
실패해도 results.json과 가능한 실패 화면을 남기며 종료코드 1을 반환합니다.
`;

function options(argv) {
  const result = { url: 'http://127.0.0.1:8011/scene3d/integrated/' };
  const names = new Map([['--url', 'url'], ['--playwright-module', 'module'],
    ['--browser-executable', 'browser'], ['--output-dir', 'output']]);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--help') return { help: true };
    const key = names.get(argv[i]);
    if (!key || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`잘못된 옵션: ${argv[i]}`);
    result[key] = argv[++i];
  }
  const url = new URL(result.url);
  if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash) throw new Error('인증·쿼리 없는 localhost/127.0.0.1 URL만 허용합니다.');
  result.url = url.href; result.origin = url.origin;
  result.output = path.resolve(result.output ?? path.join(os.tmpdir(), `firelane-459-${Date.now()}`));
  const relative = path.relative(path.join(ROOT, 'outputs'), result.output);
  if (!relative || (!relative.startsWith('..') && !path.isAbsolute(relative))) throw new Error('검사 증빙은 outputs/ 밖에 저장하세요.');
  if (fs.existsSync(result.output) && fs.readdirSync(result.output).length) throw new Error('새 출력 폴더를 사용하세요. 기존 결과는 덮어쓰지 않습니다.');
  return result;
}

async function run(config) {
  fs.mkdirSync(config.output, { recursive: true });
  const report = { started_at: new Date().toISOString(), url: config.url, status: 'running', checks: [],
    scope: '실제 로컬 3D 렌더·PNG·BroadcastChannel + 합성 시나리오 API. HAR도 합성 API 응답 기록이다.',
    synthetic_configuration: { capture_mode: 'common-api', local_capture_available: false },
    limitations: ['실제 GIS 수신 UI·EC2·DB·사진 업로드·AI 통합 미검증', '자동 회차 running/paused 보류는 Node 회귀 범위'],
    api_requests: [], blocked_requests: [], page_errors: [], console_errors: [], http_failures: [], network_failures: [], screenshots: [] };
  try { report.commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { report.commit = null; }
  report.source_sha256 = Object.fromEntries(['integrated/live-view.js', 'integrated/live-capture.js',
    'integrated/scenario-session.js', 'vehicles/playground/main.js'].map(name => [name,
    createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'scene3d', name))).digest('hex')]));
  let browser, context, page, savedDocument, thumbnail, savedItem;
  const check = name => report.checks.push({ name, status: 'pass' });
  const screenshot = async name => { await page.screenshot({ path: path.join(config.output, name) }); report.screenshots.push(name); };
  try {
    const playwright = config.module ? require(path.resolve(config.module)) : require('playwright');
    browser = await playwright.chromium.launch({ executablePath: config.browser, headless: true });
    report.browser = browser.version();
    context = await browser.newContext({ viewport: { width: 1366, height: 900 }, serviceWorkers: 'block',
      recordHar: { path: path.join(config.output, 'synthetic-api.har'), content: 'omit', mode: 'minimal', urlFilter: '**/api/**' } });
    await context.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url()), method = request.method();
      try {
        if (url.origin === config.origin && method === 'GET' && url.pathname === '/scene3d/deployment.json') {
          return await route.fulfill({ json: { capture_mode: 'common-api' } });
        }
        if (url.pathname.startsWith('/api/')) {
          report.api_requests.push({ method, origin: url.origin, path: url.pathname, synthetic: true });
          assert.equal(url.origin, config.origin, '외부 API 요청 금지');
          // 로컬 파일 저장 가능 여부를 읽는 메타 API에는 dataset·인증 헤더가 없다.
          if (method === 'GET' && url.pathname === '/api/scene3d/captures') {
            return await route.fulfill({ json: { available: false, message: '합성 검사에서는 로컬 촬영 파일을 저장하지 않습니다.' } });
          }
          assert.equal(request.headers()['x-dataset-id'], 'simulation');
          if (method === 'POST' && url.pathname === '/api/v1/scenarios') {
            assert.ok(request.headers()['idempotency-key']);
            const form = await new Request(request.url(), { method, headers: request.headers(), body: request.postDataBuffer() }).formData();
            savedDocument = JSON.parse(await form.get('document').text());
            thumbnail = Buffer.from(await form.get('thumbnail').arrayBuffer());
            assert.equal(savedDocument.virtual_cameras.length, 0);
            savedItem = { scenario_id: SCENARIO, name: '현재 화면 검사 · 합성 서버', created_at: new Date().toISOString(),
              scene_fingerprint: savedDocument.scene_fingerprint, summary: { object_count: savedDocument.placements.length,
                virtual_camera_count: 0, period: savedDocument.environment.period, weather: savedDocument.environment.weather.weather.mode },
              content_path: `/api/v1/scenarios/${SCENARIO}/content`, thumbnail_path: `/api/v1/scenarios/${SCENARIO}/thumbnail` };
            return await route.fulfill({ status: 201, json: savedItem });
          }
          if (method === 'GET' && url.pathname === '/api/v1/scenarios') return await route.fulfill({ json: { items: savedItem ? [savedItem] : [], next_cursor: null } });
          if (method === 'GET' && url.pathname === `/api/v1/scenarios/${SCENARIO}/thumbnail` && thumbnail) return await route.fulfill({ contentType: 'image/png', body: thumbnail });
          throw new Error(`예상하지 않은 API 요청: ${method} ${url.pathname}`);
        }
        if (url.origin === config.origin && url.pathname === '/__live-view-check__') return await route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>#459 합성 검사 탭</title>' });
        const cdn = url.origin === 'https://cdn.jsdelivr.net' && url.pathname.startsWith('/npm/three@0.186.0/');
        if (!['GET', 'HEAD'].includes(method) || (url.origin !== config.origin && !cdn)) throw new Error(`범위 밖 요청 차단: ${method} ${url.origin}${url.pathname}`);
        await route.continue();
      } catch (error) { report.blocked_requests.push(error.message); await route.abort().catch(() => {}); }
    });
    context.on('page', current => {
      current.setDefaultTimeout(60000);
      current.on('pageerror', error => report.page_errors.push(error.message));
      current.on('console', message => { if (message.type() === 'error') report.console_errors.push(message.text()); });
      current.on('response', response => { if (response.status() >= 400) report.http_failures.push({ url: new URL(response.url()).pathname, status: response.status() }); });
      current.on('requestfailed', request => report.network_failures.push({ url: new URL(request.url()).origin + new URL(request.url()).pathname, error: request.failure()?.errorText }));
    });
    page = await context.newPage();
    await page.goto(config.url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !document.querySelector('#tool-scenario')?.disabled && document.querySelector('#loading')?.hidden, null, { timeout: 60000 });
    await page.locator('#tool-scenario').click();
    await page.locator('.scenario-connection > summary').click();
    await page.locator('#scenario-save').click();
    await page.waitForFunction(() => document.querySelector('.scenario-library-message')?.textContent.includes('서버에 저장했습니다'));
    assert.ok(savedDocument); assert.equal(await page.locator('#capture-connection-scenario').inputValue(), SCENARIO);
    await page.locator('[data-action=close]').click();
    fs.writeFileSync(path.join(config.output, 'synthetic-saved-scene.json'), JSON.stringify(savedDocument, null, 2));
    check('실제 저장 버튼과 API 클라이언트로 합성 시나리오 ID 연결');
    const peer = await context.newPage();
    await peer.goto(config.origin + '/__live-view-check__');
    const target = await peer.evaluate(async () => {
      const { loadExpandedCctvReview } = await import('/scene3d/cctv/expansion-review.js');
      const [siteBytes, cameraBytes] = await Promise.all(['/scene3d/gis/generated/site.json', '/scene3d/cctv/generated/cameras.json'].map(async url => (await fetch(url)).arrayBuffer()));
      const expanded = await loadExpandedCctvReview({ siteBytes, cameraBytes, gisExpansionUrl: '/scene3d/gis/generated/expansion.json', cameraExpansionUrl: '/scene3d/cctv/generated/camera-expansion.json' });
      const camera = expanded.cameras[2];
      window.liveEvents = []; window.liveErrors = []; window.liveChannel = new BroadcastChannel('firelane-live-view');
      window.liveChannel.onmessage = async ({ data }) => {
        if (data?.type !== 'frame') return;
        try {
          const frames = data.frames && await Promise.all(data.frames.map(async frame => {
            if (!(frame.image instanceof Blob)) throw new Error('받은 그림이 Blob이 아닙니다.');
            const bitmap = await createImageBitmap(frame.image), width = bitmap.width, height = bitmap.height; bitmap.close();
            const base64 = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result.split(',')[1]); reader.onerror = reject; reader.readAsDataURL(frame.image); });
            return { direction_id: frame.direction_id, captured_at: frame.captured_at, type: frame.image.type, size: frame.image.size, width, height, base64 };
          }));
          window.liveEvents.push({ ...data, frames });
        } catch (error) { window.liveErrors.push(error.message); }
      };
      return { camera_id: camera.source_properties.cctv_site_id, directions: expanded.roadSites.get(camera.id).directions.map(value => value.id) };
    });
    report.target = target;
    const watch = (scenario_id, camera_id) => peer.evaluate(value => { window.liveEvents = []; window.liveChannel.postMessage({ type: 'watch', ...value }); }, { scenario_id, camera_id });
    const receive = async (scenario_id, camera_id, kind = 'frames', after = 0) => {
      const match = { scenario_id, camera_id, kind, after };
      await peer.waitForFunction(value => window.liveErrors.length || window.liveEvents.some(event => event.scenario_id === value.scenario_id && event.camera_id === value.camera_id && event[value.kind]
        && (!value.after || event.frames?.every(frame => Date.parse(frame.captured_at) >= value.after))), match);
      assert.deepEqual(await peer.evaluate(() => window.liveErrors), []);
      return peer.evaluate(value => window.liveEvents.find(event => event.scenario_id === value.scenario_id && event.camera_id === value.camera_id && event[value.kind]
        && (!value.after || event.frames?.every(frame => Date.parse(frame.captured_at) >= value.after))), match);
    };
    const saveFrames = (event, prefix) => event.frames.map((frame, index) => {
      const { base64, ...meta } = frame, bytes = Buffer.from(base64, 'base64');
      assert.equal(meta.type, 'image/png'); assert.equal(meta.size, bytes.length); assert.deepEqual([meta.width, meta.height], [1920, 1080]);
      assert.ok(Number.isFinite(Date.parse(meta.captured_at))); assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      const file = `${prefix}-${index + 1}.png`; fs.writeFileSync(path.join(config.output, file), bytes);
      return { ...meta, file, sha256: createHash('sha256').update(bytes).digest('hex') };
    });
    await watch(SCENARIO, target.camera_id);
    const before = await receive(SCENARIO, target.camera_id);
    assert.deepEqual(before.frames.map(frame => frame.direction_id).sort(), [...target.directions].sort());
    report.before = saveFrames(before, 'before'); await screenshot('01-live-before.png');
    check('같은 출처 watch에 실제 CCTV 모든 방향 Blob·1920×1080 PNG 응답');
    await peer.evaluate(() => { window.liveEvents = []; });
    // 숨겨진 기존 quick-add의 실제 편집 handler를 사용한다. 임의 배치나 렌더 결과를 주입하지 않는다.
    await page.locator('#quick-add').evaluate(button => { if (button.disabled) throw new Error('차량 추가가 잠겨 있습니다.'); button.click(); });
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('firelane.scene3d.scenario.v1'))?.placements.length === 1);
    const added = await page.evaluate(() => JSON.parse(localStorage.getItem('firelane.scene3d.scenario.v1')).placements[0]);
    // GCTV3 바로 아래는 사각지대이므로 기존 북쪽 1m 이동 handler로 시야 안까지 옮긴다.
    const editedAt = await page.locator('[data-nudge="0,1"]').evaluate(button => {
      for (let i = 0; i < 12; i++) { if (button.disabled) throw new Error('차량 이동이 잠겨 있습니다.'); button.click(); }
      return Date.now();
    });
    await page.waitForFunction(previous => {
      const current = JSON.parse(localStorage.getItem('firelane.scene3d.scenario.v1'))?.placements[0];
      return current?.id === previous.id && current.center_m[0] === previous.center_m[0]
        && Math.abs(current.center_m[1] - previous.center_m[1] - 12) < 1e-8;
    }, added);
    report.edit = { method: '기존 quick-add + 북쪽 1m 이동 버튼 12회', added,
      moved: await page.evaluate(() => JSON.parse(localStorage.getItem('firelane.scene3d.scenario.v1')).placements[0]) };
    // 이동 전 응답의 늦은 Blob 디코딩은 통과 근거로 삼지 않는다. watch는 다시 보내지 않는다.
    const after = await receive(SCENARIO, target.camera_id, 'frames', editedAt);
    assert.deepEqual(after.frames.map(frame => frame.direction_id).sort(), [...target.directions].sort());
    report.after = saveFrames(after, 'after');
    assert.ok(report.after.some(frame => report.before.find(old => old.direction_id === frame.direction_id)?.sha256 !== frame.sha256), '추가·이동한 차량이 CCTV 그림에 보여야 한다');
    await screenshot('02-live-after.png'); check('기존 차량 추가·북쪽 12m 이동 후 추가 watch 없이 새 PNG·해시 변화');
    for (const [scenarioId, cameraId, label] of [['synthetic-other-459', target.camera_id, '다른 시나리오'], [SCENARIO, 'CCTV-' + '0'.repeat(32), '없는 CCTV']]) {
      await watch(scenarioId, cameraId); const event = await receive(scenarioId, cameraId, 'message');
      assert.ok(event.message.trim()); assert.equal(event.frames, undefined); report.checks.push({ name: `${label}는 그림 없이 안내`, status: 'pass', message: event.message });
    }
    report.photo_or_ai_requests = report.api_requests.filter(value => /photos|upload|analysis|segment/.test(value.path));
    assert.deepEqual(report.photo_or_ai_requests, []); assert.deepEqual(report.blocked_requests, []); assert.deepEqual(report.page_errors, []); assert.deepEqual(report.network_failures, []);
    report.expected_http_failures = report.http_failures.filter(value => value.status === 404 && value.url === '/favicon.ico');
    assert.deepEqual(report.http_failures.filter(value => !report.expected_http_failures.includes(value)), []);
    assert.deepEqual(report.console_errors.filter(value => !(report.expected_http_failures.length && /^Failed to load resource:.*404/.test(value))), []);
    check('사진 업로드·AI 요청 0건 및 예상 밖 콘솔·네트워크 오류 없음'); report.status = 'passed';
  } catch (error) {
    report.status = 'failed'; report.failure = error.stack ?? error.message; process.exitCode = 1;
    if (page) await screenshot('failure.png').catch(() => {});
  } finally {
    if (context) await context.close(); if (browser) await browser.close();
    report.finished_at = new Date().toISOString(); fs.writeFileSync(path.join(config.output, 'results.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(`${report.status}: ${path.join(config.output, 'results.json')}`);
  }
}
try { const config = options(process.argv.slice(2)); if (config.help) console.log(HELP); else run(config).catch(error => { console.error(error.message); process.exitCode = 1; }); }
catch (error) { console.error(error.message); process.exitCode = 1; }
