#!/usr/bin/env node
/* #455 브라우저 회귀: 실제 로컬 화면 + 합성 API. 실제 DB/S3 삭제 검사가 아니다.
 * 브라우저의 모든 쓰기 요청을 가로채며 기존 사용자 프로필을 사용하지 않는다.
 * 실행법: node tools/check_scene3d_scenario_deletion.cjs --help
 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const STORAGE_KEY = 'firelane.scene3d.scenario.v1';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+c/YsAAAAASUVORK5CYII=', 'base64');
const HELP = `#455 시나리오 삭제 브라우저 검증 (합성 API, 실제 DB/S3는 사용하지 않음)

먼저 저장소의 3D 로컬 서버를 실행하세요:
  uv run --locked python tools/serve.py --scene3d 8011 --host 127.0.0.1

node tools/check_scene3d_scenario_deletion.cjs [옵션]
  --url URL                 기본 http://127.0.0.1:8011/scene3d/integrated/
                            http(s)의 localhost/127.0.0.1만 허용
  --playwright-module PATH  설치된 playwright 모듈 경로 (기본: require('playwright'))
  --browser-executable PATH Chrome/Chromium 실행 파일 (생략: Playwright Chromium)
  --output-dir PATH         결과 JSON/스크린샷 폴더 (기본: OS 임시 폴더의 새 실행 폴더)
  --help                    도움말

별도 설치 예 (저장소 의존성을 바꾸지 않음):
  npm install --prefix <임시폴더> playwright@1.56.1
  node tools/check_scene3d_scenario_deletion.cjs --playwright-module <임시폴더>/node_modules/playwright --browser-executable <Chrome경로>

검사: 확인 취소, 403/409 거절, 삭제 성공, 중복/닫기 차단, 같은 키 재시도,
응답 유실 후 재개방, 여러 미확인 요청 선택, 다른 자료 버전 삭제, 390px,
실제 3D의 서버 저장→목록→삭제, 서버 연결 ID 해제와 로컬 장면 보존.
실패해도 results.json과 가능한 실패 화면을 남기고 종료코드 1을 반환합니다.
이미 results.json이 있는 출력 폴더는 덮어쓰지 않습니다.
`;

function options(argv) {
  const result = { url: 'http://127.0.0.1:8011/scene3d/integrated/' };
  const keys = new Map([['--url', 'url'], ['--playwright-module', 'module'],
    ['--browser-executable', 'browser'], ['--output-dir', 'output']]);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--help') return { help: true };
    const key = keys.get(argv[i]);
    if (!key || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`잘못된 옵션: ${argv[i]}`);
    result[key] = argv[++i];
  }
  const url = new URL(result.url);
  if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash) throw new Error('인증·쿼리 없는 localhost/127.0.0.1 URL만 허용합니다.');
  result.url = url.href; result.origin = url.origin;
  result.output = path.resolve(result.output ?? path.join(os.tmpdir(), `firelane-455-${Date.now()}`));
  const outputs = path.relative(path.join(ROOT, 'outputs'), result.output);
  if (!outputs || (!outputs.startsWith('..') && !path.isAbsolute(outputs))) throw new Error('검사 증빙은 outputs/ 밖에 저장하세요.');
  if (fs.existsSync(path.join(result.output, 'results.json'))) throw new Error('기존 results.json을 보존하려면 새 출력 폴더를 사용하세요.');
  return result;
}

function item(id, name = id, fingerprint = 'a'.repeat(64)) {
  return { scenario_id: id, name, created_at: '2026-11-12T00:00:00Z', scene_fingerprint: fingerprint,
    summary: { object_count: 2, virtual_camera_count: 1, period: 'day', weather: 'clear' },
    content_path: `/api/v1/scenarios/${id}/content`, thumbnail_path: `/api/v1/scenarios/${id}/thumbnail` };
}

function mockApi(origin) {
  const api = { items: [], mode: 'success', modes: new Map(), deletions: [], expectedFailures: [], unexpected: [],
    savedDocument: null, thumbnail: PNG, held: null };
  const modes = id => api.modes.get(id) ?? api.mode;
  api.success = async route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop());
    const saved = api.items.find(value => value.scenario_id === id) ?? item(id);
    api.items = api.items.filter(value => value.scenario_id !== id);
    await route.fulfill({ json: { scenario_id: id, name: saved.name, deleted_at: '2026-11-12T01:00:00Z',
      deleted: { virtual_cameras: 1, photos: 2, analysis_jobs: 2, analysis_results: 2, objects: 4 }, changed_roads: [] } });
  };
  api.install = page => page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url()), method = request.method();
    const safeUrl = url.origin + url.pathname;
    try {
      if (url.origin === origin && url.pathname.startsWith('/api/v1/')) {
        assert.equal(request.headers()['x-dataset-id'], 'simulation');
        if (method === 'GET' && url.pathname === '/api/v1/scenarios') {
          return await route.fulfill({ json: { items: api.items, next_cursor: null } });
        }
        if (method === 'GET' && /\/scenarios\/[^/]+\/thumbnail$/.test(url.pathname)) {
          return await route.fulfill({ contentType: 'image/png', body: api.thumbnail });
        }
        if (method === 'POST' && url.pathname === '/api/v1/scenarios') {
          assert.ok(request.headers()['idempotency-key']);
          const form = await new Request(request.url(), { method, headers: request.headers(), body: request.postDataBuffer() }).formData();
          api.savedDocument = JSON.parse(await form.get('document').text());
          api.thumbnail = Buffer.from(await form.get('thumbnail').arrayBuffer());
          const saved = item('synthetic-saved-455', '실제 3D 저장 · 합성 서버', api.savedDocument.scene_fingerprint);
          saved.summary = { object_count: api.savedDocument.placements.length,
            virtual_camera_count: api.savedDocument.virtual_cameras.length, period: api.savedDocument.environment.period,
            weather: api.savedDocument.environment.weather.weather.mode };
          assert.equal(saved.summary.virtual_camera_count, 0, '새 브라우저의 기본 장면에는 가상 CCTV가 없어야 한다');
          api.items = [saved]; return await route.fulfill({ status: 201, json: saved });
        }
        if (method === 'DELETE' && /^\/api\/v1\/scenarios\/[^/]+$/.test(url.pathname)) {
          const id = decodeURIComponent(url.pathname.split('/').pop()), key = request.headers()['idempotency-key'];
          assert.match(key ?? '', /^[\x21-\x7e]{1,128}$/); api.deletions.push({ id, key });
          const mode = modes(id);
          if (mode === 'hold') { api.held = route; return; }
          if (mode === 'lost') {
            api.items = api.items.filter(value => value.scenario_id !== id);
            api.expectedFailures.push({ method, path: url.pathname, reason: '응답 유실 주입' });
            return await route.abort('failed');
          }
          if (mode === 'success') return await api.success(route);
          const status = mode === 'forbidden' ? 403 : 409;
          api.expectedFailures.push({ method, path: url.pathname, status, reason: mode });
          return await route.fulfill({ status, json: { error: { code: mode, message: 'synthetic rejection' } } });
        }
        throw new Error(`예상하지 않은 합성 API 요청: ${method} ${url.pathname}`);
      }
      // 인증·브라우저 프로필이 없는 새 세션이다. 그 밖의 모든 쓰기는 차단한다.
      if (!['GET', 'HEAD'].includes(method) || (request.isNavigationRequest() && url.origin !== origin)) {
        throw new Error(`검증 범위 밖 요청 차단: ${method} ${safeUrl}`);
      }
      await route.continue();
    } catch (error) { api.unexpected.push(error.message); await route.abort().catch(() => {}); }
  });
  return api;
}

const FIXTURE = `<!doctype html><html lang="ko"><meta charset="utf-8">
<link rel="icon" href="data:,">
<link rel="stylesheet" href="/scene3d/integrated/scenario-library.css">
<style>body{font-family:Arial,sans-serif;background:#edf2ed}</style><body>
<p>#455 · 합성 API를 사용한 보관함 검증</p><script type="module">
import {bindScenarioLibrary} from '/scene3d/integrated/scenario-library.js';
import {createScenarioClient} from '/scene3d/integrated/scenario-api.js';
window.deleted=[]; const client=createScenarioClient({getConnection:()=>({apiBase:location.origin+'/api/v1'})});
window.ui=bindScenarioLibrary({root:document.body,client,fingerprint:'a'.repeat(64),
getDocument:()=>({}),getThumbnail:()=>null,restoreDocument:()=>{},onDeleted:id=>deleted.push(id)});
await ui.open();</script></body></html>`;

async function run(config) {
  fs.mkdirSync(config.output, { recursive: true });
  const report = { started_at: new Date().toISOString(), url: config.url,
    scope: '실제 로컬 3D·API 클라이언트 + 브라우저 합성 API. 실제 DB·S3·GIS 통합 검증 아님.',
    checks: [], page_errors: [], console_errors: [], http_failures: [], network_failures: [], screenshots: [], status: 'running' };
  for (const name of ['scenario-api.js', 'scenario-library.js', 'scenario-session.js']) {
    report.source_sha256 ??= {};
    report.source_sha256[name] = createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'scene3d/integrated', name))).digest('hex');
  }
  try { report.commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { report.commit = null; }
  let browser, currentPage;
  const apis = [];
  const check = name => report.checks.push({ name, status: 'pass' });
  const screenshot = async (page, name) => {
    await page.screenshot({ path: path.join(config.output, name) }); report.screenshots.push(name);
  };
  const watch = page => {
    currentPage = page; page.setDefaultTimeout(20000);
    page.on('pageerror', error => report.page_errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') report.console_errors.push(message.text()); });
    page.on('response', response => {
      if (response.status() < 400) return;
      const url = new URL(response.url());
      report.http_failures.push({ method: response.request().method(), url: url.origin + url.pathname, status: response.status() });
    });
    page.on('requestfailed', request => {
      const url = new URL(request.url());
      report.network_failures.push({ method: request.method(), url: url.origin + url.pathname, error: request.failure()?.errorText });
    });
  };
  const confirm = async (page, button, accept = true) => {
    page.once('dialog', dialog => accept ? dialog.accept() : dialog.dismiss()); await button.click();
  };
  const exportScene = async (page, filename) => {
    // 기존 '파일로 저장'은 현재 장면을 읽고 persist(true)한다. 저장소의 오래된 값을 정답으로 삼지 않는다.
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#scenario-export').click()]);
    const destination = path.join(config.output, filename);
    await download.saveAs(destination);
    const document = JSON.parse(fs.readFileSync(destination, 'utf8'));
    const { saved_at, ...expected } = document;
    assert.ok(saved_at, '내보낸 현재 장면의 저장 시각이 필요하다');
    // exportFile의 강제 저장이 실제로 반영됐는지 확인한다. 350ms 추정 대기만으로 대신하지 않는다.
    await page.waitForFunction(({ key, expected }) => {
      const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
      if (!saved) return false;
      delete saved.saved_at;
      return JSON.stringify(saved) === JSON.stringify(expected);
    }, { key: STORAGE_KEY, expected });
    return document;
  };
  try {
    const playwright = config.module ? require(path.resolve(config.module)) : require('playwright');
    browser = await playwright.chromium.launch({ executablePath: config.browser, headless: true });
    report.browser = browser.version();
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 }, serviceWorkers: 'block' }); watch(page);
    const api = mockApi(config.origin); apis.push(api); await api.install(page);
    api.items = [item('synthetic-455', '삭제 확인용 합성 시나리오'), item('old-455', '다른 자료 버전의 합성 시나리오', 'b'.repeat(64))];
    await page.route(`${config.origin}/__scenario_deletion_check`, route => route.fulfill({ contentType: 'text/html', body: FIXTURE }));
    await page.goto(`${config.origin}/__scenario_deletion_check`);
    await page.locator('.scenario-library-card').nth(1).waitFor();
    const del = () => page.locator('[data-action=delete]').first();
    const message = text => page.waitForFunction(value => document.querySelector('.scenario-library-message').textContent.includes(value), text);
    await screenshot(page, '01-library.png');
    await confirm(page, del(), false); assert.equal(api.deletions.length, 0); check('확인 취소: 요청 0건·목록 유지');
    api.mode = 'forbidden'; await confirm(page, del()); await message('권한');
    assert.equal(await page.locator('.scenario-library-card').count(), 2); check('403: 사유 표시·목록 유지');
    api.mode = 'job_not_ready'; await confirm(page, del()); await message('진행 중입니다');
    assert.equal(api.deletions[0].key, api.deletions[1].key); check('409: 진행 중 사유·동일 키 재시도');
    await screenshot(page, '02-rejected.png');
    api.mode = 'hold'; await confirm(page, del()); await page.waitForFunction(() => document.querySelector('[data-action=close]').disabled);
    await page.keyboard.press('Escape'); assert.equal(await page.locator('dialog').evaluate(el => el.open), true);
    await del().evaluate(el => el.click()); assert.equal(api.deletions.length, 3);
    await api.success(api.held); await message('삭제했습니다');
    assert.deepEqual(await page.evaluate(() => deleted), ['synthetic-455']);
    assert.equal(await page.locator('.scenario-library-card').count(), 1); check('삭제 성공·중복/닫기 차단·삭제 알림');
    await page.setViewportSize({ width: 390, height: 844 }); await screenshot(page, '03-mobile.png');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true); check('390px 가로 넘침 없음');
    assert.equal(await page.locator('.scenario-library-card button').first().isDisabled(), true);
    api.mode = 'success'; await confirm(page, del()); await message('표시할 시나리오가 없습니다');
    assert.equal(await page.locator('[data-action=close]').evaluate(el => el === document.activeElement), true);
    check('자료 버전이 다른 시나리오도 삭제·빈 목록 포커스');
    await page.locator('[data-action=close]').click();
    api.items = [item('rejected-a', '거절 장면 A'), item('lost-b', '응답 유실 장면 B')];
    api.modes.set('rejected-a', 'policy_unresolved'); api.modes.set('lost-b', 'lost');
    await page.evaluate(() => ui.open()); await confirm(page, del()); await message('이력');
    await confirm(page, page.locator('[data-action=delete]').nth(1)); await message('확인하지 못했습니다');
    const key = api.deletions.at(-1).key;
    await page.locator('[data-action=close]').click(); await page.evaluate(() => ui.open());
    assert.equal(await page.locator('.scenario-library-card').count(), 1);
    api.modes.set('lost-b', 'success');
    await confirm(page, page.getByRole('button', { name: '응답 유실 장면 B · 삭제 결과 다시 확인', exact: true }));
    await message('삭제했습니다'); assert.equal(api.deletions.at(-1).key, key);
    assert.equal(api.deletions.at(-1).id, 'lost-b'); assert.equal(await page.locator('[data-action=delete-retry]').count(), 1);
    check('재개방 후 없는 카드 재확인·거절된 다른 항목과 독립·동일 키');
    await screenshot(page, '04-retry.png');

    const full = await browser.newPage({ viewport: { width: 1366, height: 900 }, serviceWorkers: 'block', acceptDownloads: true }); watch(full);
    const live = mockApi(config.origin); apis.push(live); await live.install(full);
    await full.goto(config.url, { waitUntil: 'domcontentloaded' });
    await full.waitForFunction(() => !document.querySelector('#tool-scenario')?.disabled, null, { timeout: 60000 });
    assert.equal(await full.locator('#time-day').getAttribute('aria-pressed'), 'true');
    await full.locator('#tool-environment').click();
    await full.locator('#time-night').click();
    await full.locator('#weather-mode').selectOption('snow');
    await full.locator('#weather-animate').uncheck();
    await full.locator('#tool-scenario').click();
    await full.locator('.scenario-connection > summary').click();
    await full.locator('#scenario-save').click();
    await full.waitForFunction(() => document.querySelector('.scenario-library-message').textContent.includes('서버에 저장했습니다'));
    assert.ok(live.savedDocument); assert.equal(await full.locator('#capture-connection-scenario').inputValue(), 'synthetic-saved-455');
    await full.locator('[data-action=close]').click();
    const before = await exportScene(full, 'scene-before-delete.json');
    assert.equal(before.environment.period, 'night');
    assert.equal(before.environment.weather.weather.mode, 'snow');
    assert.equal(before.environment.weather.animated, false);
    const preservedFields = ['placements', 'virtual_cameras', 'environment', 'view', 'faults'];
    for (const field of preservedFields) assert.deepEqual(before[field], live.savedDocument[field], `저장 장면: ${field}`);
    check('실제 UI로 비기본 밤·눈·날씨 정지 설정 및 현재 장면 내보내기');
    await full.locator('#scenario-load').click();
    await full.locator('.scenario-library-card').waitFor(); await screenshot(full, '05-integrated.png');
    await confirm(full, full.locator('[data-action=delete]'), false); assert.equal(live.deletions.length, 0);
    await confirm(full, full.locator('[data-action=delete]'));
    await full.waitForFunction(() => document.querySelectorAll('.scenario-library-card').length === 0);
    assert.equal(await full.locator('#capture-connection-scenario').inputValue(), '');
    await full.locator('[data-action=close]').click();
    assert.equal(await full.locator('#tool-scenario').isDisabled(), false);
    const after = await exportScene(full, 'scene-after-delete.json');
    for (const field of preservedFields) assert.deepEqual(after[field], before[field], `삭제 전후 현재 장면: ${field}`);
    assert.equal(after.environment.period, 'night');
    assert.equal(after.environment.weather.weather.mode, 'snow');
    assert.equal(after.environment.weather.animated, false);
    report.scene_preservation = { method: '기존 파일로 저장 버튼의 현재 장면 내보내기 전후 비교 + 각각의 강제 자동저장 반영 확인',
      before_file: 'scene-before-delete.json', after_file: 'scene-after-delete.json', compared_fields: preservedFields,
      non_default: { period: 'night', weather: 'snow', animated: false },
      limitation: '장애물과 가상 카메라는 초기 빈 목록이다. 비어 있지 않은 배치 보존은 이 검사로 증명하지 않는다.' };
    check('실제 3D 저장→목록→취소/삭제·현재 ID 해제·비기본 장면 보존·조작 잠금 해제');
    await screenshot(full, '06-deleted.png');
    assert.deepEqual(report.page_errors, []); assert.deepEqual(apis.flatMap(value => value.unexpected), []);
    // 합성 응답 유실 1건 외의 네트워크 오류(CDN 포함)는 성공으로 숨기지 않는다.
    const unexpectedNetwork = report.network_failures.filter(value => !(value.method === 'DELETE' && value.url.endsWith('/lost-b')));
    assert.deepEqual(unexpectedNetwork, []);
    const expectedHttp = apis.flatMap(value => value.expectedFailures).filter(value => value.status);
    // readCaptureMode는 이 정확한 404만 local-files로 해석한다. 다른 상태/경로의 오류는 실패다.
    // 근거: scene3d/cctv/capture-mode.js 및 capture-mode.test.mjs의 로컬 실행 계약.
    const localConfiguration = report.http_failures.filter(value => value.method === 'GET'
      && value.url === config.origin + '/scene3d/deployment.json' && value.status === 404);
    report.expected_configuration_responses = localConfiguration.map(value => ({ ...value,
      expected_behavior: '배포 설정이 없는 로컬 서버: readCaptureMode가 local-files를 선택함',
      source: 'scene3d/cctv/capture-mode.js', regression: 'scene3d/cctv/capture-mode.test.mjs' }));
    // 통합 화면에 선언되지 않은 브라우저 기본 favicon 요청은 기능 오류와 구분해 기록한다.
    report.optional_asset_failures = report.http_failures.filter(value => value.method === 'GET'
      && value.url === config.origin + '/favicon.ico' && value.status === 404);
    assert.deepEqual(report.http_failures.filter(value => !expectedHttp.some(expected => value.method === expected.method
      && value.url === config.origin + expected.path && value.status === expected.status)
      && !report.optional_asset_failures.includes(value) && !localConfiguration.includes(value)), []);
    assert.deepEqual(report.console_errors.filter(text => !text.startsWith('Failed to load resource:')
      || !(/403|409|net::ERR_FAILED/.test(text)
        || ((report.optional_asset_failures.length || localConfiguration.length) && /404/.test(text)))), []);
    check('페이지 오류·예상 밖 콘솔/네트워크 오류 없음');
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed'; report.failure = error.message;
    if (currentPage) await screenshot(currentPage, 'failure.png').catch(() => {});
    process.exitCode = 1;
  } finally {
    report.api = apis.map(value => ({ deletions: value.deletions, expected_failures: value.expectedFailures, unexpected_requests: value.unexpected }));
    report.finished_at = new Date().toISOString();
    if (browser) await browser.close();
    fs.writeFileSync(path.join(config.output, 'results.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ status: report.status, passed: report.checks.length, output: config.output,
      failure: report.failure ?? null, note: report.scope }, null, 2));
  }
}

try {
  const config = options(process.argv.slice(2));
  if (config.help) process.stdout.write(HELP);
  else run(config).catch(error => { console.error(error.message); process.exitCode = 1; });
} catch (error) { console.error(error.message); process.exitCode = 1; }
