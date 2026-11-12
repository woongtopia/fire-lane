/* #455: 실제 보관함 모듈과 실제 HTTP를 사용한다. API 응답 모의 처리 없음. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function main() {
  const url = new URL(process.env.FIRELANE_LIVE_HTTP_URL);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.protocol, 'http:');
  const output = process.env.FIRELANE_LIVE_HTTP_OUTPUT_DIR;
  const scenario = process.env.FIRELANE_LIVE_HTTP_SCENARIO;
  const target = `${url.origin}/api/v1/scenarios/${encodeURIComponent(scenario)}`;
  assert.ok(output && scenario);
  fs.mkdirSync(output, { recursive: true });
  assert.equal(fs.existsSync(path.join(output, 'browser-results.json')), false);
  const report = { status: 'running', url: url.href, api_mocked: false, checks: [],
    page_errors: [], console_errors: [], http_failures: [], network_failures: [],
    expected_http_failures: [], expected_network_failures: [], deletions: [], screenshots: [] };
  let browser, page;
  const screenshot = async name => {
    await page.screenshot({ path: path.join(output, name) }); report.screenshots.push(name);
  };
  const confirm = async accept => {
    const pending = page.waitForEvent('dialog');
    const clicked = page.locator('[data-action=delete]').click();
    const dialog = await pending;
    assert.equal(dialog.type(), 'confirm');
    assert.match(dialog.message(), /가상 CCTV·사진·분석 결과가 모두 지워집니다/);
    if (accept) await dialog.accept(); else await dialog.dismiss();
    await clicked;
  };
  try {
    const playwright = require(process.env.FIRELANE_PLAYWRIGHT_MODULE || 'playwright');
    browser = await playwright.chromium.launch({ executablePath: process.env.FIRELANE_CHROME_PATH, headless: true });
    report.browser = browser.version();
    page = await browser.newPage({ viewport: { width: 1200, height: 800 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(15000);
    page.on('pageerror', error => report.page_errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') report.console_errors.push(message.text()); });
    page.on('requestfailed', request => report.network_failures.push({
      method: request.method(), path: new URL(request.url()).pathname, error: request.failure()?.errorText }));
    page.on('response', response => {
      if (response.status() >= 400) report.http_failures.push({ method: response.request().method(),
        path: new URL(response.url()).pathname, status: response.status() });
    });
    page.on('request', request => {
      if (request.method() === 'DELETE') report.deletions.push({
        url: request.url(), key: request.headers()['idempotency-key'], dataset: request.headers()['x-dataset-id'] });
    });
    await page.goto(url.href, { waitUntil: 'networkidle' });
    await page.locator('.scenario-library-card').waitFor();
    assert.equal(await page.locator('.scenario-library-card').count(), 1);
    assert.equal(await page.locator('.scenario-library-card').getAttribute('data-scenario-id'), scenario);
    await page.waitForFunction(() => {
      const image = document.querySelector('.scenario-library-card img');
      return image?.src.startsWith('blob:') && image.complete && image.naturalWidth > 0;
    });
    await screenshot('01-live-library.png');
    await confirm(false);
    assert.equal(report.deletions.length, 0);
    assert.equal(await page.locator('.scenario-library-card').count(), 1);
    report.checks.push('확인 취소: DELETE 0건, 카드 유지');

    const responsePending = page.waitForResponse(value => value.request().method() === 'DELETE' && value.url() === target);
    await confirm(true);
    const response = await responsePending;
    assert.equal(response.status(), 200);
    const body = await response.json();
    assert.equal(body.scenario_id, scenario);
    assert.equal(body.deleted.objects, 1);
    await page.waitForFunction(() => document.querySelectorAll('.scenario-library-card').length === 0);
    assert.deepEqual(await page.evaluate(() => window.deleted), [scenario]);
    assert.equal(report.deletions.length, 1);
    const first = report.deletions[0];
    assert.equal(first.url, target); assert.equal(first.dataset, 'simulation');
    assert.match(first.key, /^[\x21-\x7e]{1,128}$/);
    report.checks.push('실제 DELETE 200, 삭제 응답 검증, 카드 제거, 삭제 알림');
    await screenshot('02-live-deleted.png');

    const replay = await page.evaluate(({ id, key }) => window.client.remove(id, { idempotencyKey: key }),
      { id: scenario, key: first.key });
    assert.deepEqual(replay, body);
    assert.equal(report.deletions.length, 2);
    assert.deepEqual(report.deletions[1], first);
    const listing = await page.evaluate(() => window.client.list());
    assert.deepEqual(listing, { items: [], next_cursor: null });
    report.checks.push('같은 요청 키 실제 HTTP 재전송, 동일 응답, 빈 목록 재조회');
    for (const key of ['page_errors', 'console_errors', 'http_failures', 'network_failures']) assert.deepEqual(report[key], [], key);
    report.checks.push('페이지·콘솔·HTTP·네트워크 오류 0');
    report.deleted = body;
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed'; report.error = error.message; process.exitCode = 1;
    if (page) await screenshot('failure.png').catch(() => {});
  } finally {
    if (browser) await browser.close();
    fs.writeFileSync(path.join(output, 'browser-results.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ status: report.status, checks: report.checks.length }));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
