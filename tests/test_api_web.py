"""로컬 연결 화면의 실제 JS를 실행한다. 합성 응답이며 브라우저·DB 검증은 별도다."""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
PAGE = ROOT / "infra/web/api-check.html"

# 업무 스크립트는 HTML에서 읽는다. 여기에는 DOM과 미완료 HTTP 요청만 제공한다.
RUN_PAGE = r"""
const fs = require('node:fs');
const vm = require('node:vm');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const html = fs.readFileSync(process.argv[1], 'utf8');
const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];
if (scripts.length !== 1) throw new Error('Expected one page script');
const nodes = Object.fromEntries([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [
  '#' + id, {value: '', disabled: false, hidden: false, textContent: '', listeners: {},
    addEventListener(name, callback) { this.listeners[name] = callback; }},
]));
nodes['#token'].value = input.token || '';
nodes['#dataset'].value = input.dataset || 'real';
const storageAccesses = [];
let call, resolveFetch, rejectFetch;
const context = {
  document: {querySelector: selector => nodes[selector]},
  AbortSignal,
  fetch(url, options) {
    call = {url, options, sentHeaders: {...options.headers},
      tokenAtSend: nodes['#token'].value, disabledAtSend: nodes['#check-button'].disabled};
    return new Promise((resolve, reject) => { resolveFetch = resolve; rejectFetch = reject; });
  },
};
for (const name of ['localStorage', 'sessionStorage']) {
  Object.defineProperty(context, name, {get() {
    storageAccesses.push(name);
    throw new Error('Browser storage must not be used');
  }});
}
context.window = context;
vm.runInNewContext(scripts[0][1], context, {filename: 'api-check.html', timeout: 1000});
(async () => {
  let prevented = false;
  const pending = nodes['#check-form'].listeners.submit({preventDefault() { prevented = true; }});
  if (!call) throw new Error('The form did not issue its API request');
  if (input.networkError) rejectFetch(new TypeError('Synthetic connection failure'));
  else resolveFetch({status: input.status,
    headers: new Map([['Content-Type', 'application/json'], ['X-Request-Id', 'req-test']]),
    json: async () => input.body});
  await pending;
  process.stdout.write(JSON.stringify({
    prevented, url: call.url, sentHeaders: call.sentHeaders,
    tokenAtSend: call.tokenAtSend, disabledAtSend: call.disabledAtSend,
    cache: call.options.cache, credentials: call.options.credentials,
    redirect: call.options.redirect, storageAccesses,
    retainedAuthorization: Object.hasOwn(call.options.headers, 'Authorization'),
    tokenAfter: nodes['#token'].value, disabledAfter: nodes['#check-button'].disabled,
    summary: nodes['#summary'].textContent, requestId: nodes['#request-id'].textContent,
    details: nodes['#details'].textContent, detailsHidden: nodes['#details'].hidden,
  }));
})().catch(error => { console.error(error); process.exitCode = 1; });
"""


def run_page(**scenario):
    node = shutil.which("node")
    if node is None:
        pytest.skip("연결 화면 JS 실행 검사에 Node.js가 필요합니다.")
    completed = subprocess.run(
        [node, "-e", RUN_PAGE, str(PAGE)], cwd=ROOT,
        input=json.dumps(scenario), encoding="utf-8", capture_output=True,
        timeout=10, check=True,
    )
    return json.loads(completed.stdout)


def partial_health():
    return {
        "status": "unavailable",
        "dependencies": {
            "api": "ready", "db": "ready", "storage": "unknown",
            "worker": "unknown", "model": "unknown",
        },
    }


def test_token_is_used_only_for_same_origin_request_and_cleared():
    result = run_page(
        token="synthetic-viewer-token", dataset="simulation", status=503, body=partial_health(),
    )
    assert result["prevented"]
    assert result["url"] == "/api/v1/health"
    assert result["sentHeaders"] == {
        "Authorization": "Bearer synthetic-viewer-token", "X-Dataset-Id": "simulation",
    }
    assert result["tokenAtSend"] == result["tokenAfter"] == ""
    assert result["disabledAtSend"] and not result["disabledAfter"]
    assert not result["retainedAuthorization"]
    assert result["storageAccesses"] == []
    assert result["cache"] == "no-store"
    assert result["credentials"] == "omit"
    assert result["redirect"] == "error"


def test_empty_token_uses_the_team_login_session_cookie_on_same_origin():
    """DECISIONS §390: 팀 사이트에 로그인했으면 토큰 없이 같은 출처 쿠키로 확인한다."""
    result = run_page(dataset="simulation", status=503, body=partial_health())
    assert result["sentHeaders"] == {"X-Dataset-Id": "simulation"}
    assert result["credentials"] == "same-origin"
    assert result["storageAccesses"] == []


def test_partial_readiness_preserves_503_and_unknown_dependencies():
    result = run_page(status=503, body=partial_health())
    assert "503" in result["summary"]
    assert "연결 확인됨" in result["summary"]
    assert "unavailable" in result["summary"]
    assert json.loads(result["details"]) == partial_health()
    assert not result["detailsHidden"]
    assert "req-test" in result["requestId"]


@pytest.mark.parametrize("status,code", [(401, "authentication_required"), (403, "forbidden")])
def test_rejected_request_is_not_reported_as_connected(status, code):
    body = {"error": {"code": code, "message": "시험 거절", "request_id": "req-test"}}
    result = run_page(status=status, body=body)
    assert str(status) in result["summary"]
    assert "연결 확인됨" not in result["summary"]
    assert json.loads(result["details"]) == body
    assert "Authorization" not in result["sentHeaders"]
    assert not result["disabledAfter"]


def test_connection_failure_clears_token_and_reenables_check():
    result = run_page(token="synthetic-viewer-token", networkError=True)
    assert "응답을 확인하지 못했습니다" in result["summary"]
    assert "연결 확인됨" not in result["summary"]
    assert not result["disabledAfter"]
    assert result["tokenAfter"] == ""
    assert not result["retainedAuthorization"]
    assert result["storageAccesses"] == []
    assert result["detailsHidden"]
    assert result["details"] == result["requestId"] == ""
