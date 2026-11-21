// web/js/api-client.js 회귀(DECISIONS §319). 가짜 fetch·저장소로 실제 API 없이 확인한다.
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {
  ApiError, SESSION_KEY, apiFetch, clearSession, formatApiError, logout, mountLoginStatus, mountTokenForm,
  readLoginAccount, readSession, subscribeAuthRequired, useLoginAccount, newBrowserId,
  saveSession, showApiError, readPublicAccess, usePublicAccess, mountPublicDataset,
} from "../web/js/api-client.js";

const require = createRequire(import.meta.url);
const SOURCE = readFileSync(new URL("../web/js/api-client.js", import.meta.url), "utf8");
const TOKEN = "synthetic-token-value";

test("HTTP LAN의 randomUUID 없는 브라우저도 신고와 촬영 요청용 UUID v4를 생성한다",()=>{
  assert.equal(newBrowserId({getRandomValues:bytes=>bytes.fill(255)}),"ffffffff-ffff-4fff-bfff-ffffffffffff");
});

function memoryStorage() {
  const items = new Map();
  return {
    items,
    getItem: key => (items.has(key) ? items.get(key) : null),
    setItem: (key, value) => items.set(key, String(value)),
    removeItem: key => items.delete(key),
  };
}

function signedIn(dataset = "real") {
  const storage = memoryStorage();
  saveSession({token: TOKEN, dataset}, storage);
  return storage;
}

function fakeFetch(...responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({url, init});
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return {calls, fetchImpl};
}

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: {"Content-Type": "application/json", ...headers},
});

test("토큰과 데이터셋은 주어진 sessionStorage에만 남고 지울 수 있다", () => {
  const storage = signedIn("simulation");
  assert.deepEqual(JSON.parse(storage.items.get(SESSION_KEY)), {token: TOKEN, dataset: "simulation"});
  assert.deepEqual(readSession(storage), {token: TOKEN, dataset: "simulation"});
  clearSession(storage);
  assert.equal(readSession(storage), null);
  for (const [token, dataset] of [["", "real"], ["two words", "real"], [TOKEN, "other"]])
    assert.throws(() => saveSession({token, dataset}, storage), ApiError);
  assert.equal(storage.items.size, 0);
  // 토큰을 오래 남는 저장소나 로그로 보내지 않는다.
  assert.doesNotMatch(SOURCE, /\blocalStorage\s*[.[]|document\.cookie|console\.\w+\(/);
});

test("GET은 인증·데이터셋 헤더를 붙이고 재전송 키는 붙이지 않는다", async () => {
  const {calls, fetchImpl} = fakeFetch(json(200, {items: [], next_cursor: null}));
  const body = await apiFetch("/roads/status", {
    storage: signedIn(), fetchImpl,
    query: {vehicle_profile_id: "vehicle-midsize-pumper-team-v1", road_segment_id: ["a", "b"], cursor: null},
  });
  assert.deepEqual(body, {items: [], next_cursor: null});
  const [{url, init}] = calls;
  assert.equal(url, "/api/v1/roads/status?vehicle_profile_id=vehicle-midsize-pumper-team-v1&road_segment_id=a&road_segment_id=b");
  assert.equal(init.method, "GET");
  assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(init.headers["X-Dataset-Id"], "real");
  assert.equal(init.headers["Idempotency-Key"], undefined);
  assert.equal(init.credentials, "omit");
});

test("명시한 서버 인증 호출은 브라우저 토큰 없이 같은 출처에서 요청하며 실패를 보존한다", async () => {
  const {calls, fetchImpl} = fakeFetch(json(201, {photo_id:"p"}), json(401, {error:{code:"authentication_required",message:"서버 인증 필요"}}));
  await apiFetch("/photos", {method:"POST",body:{},serverSession:true,storage:signedIn("simulation"),fetchImpl});
  assert.equal(calls[0].init.headers.Authorization,undefined);
  assert.equal(calls[0].init.headers["X-Dataset-Id"],undefined);
  assert.equal(calls[0].init.credentials,"same-origin");
  assert.ok(calls[0].init.headers["Idempotency-Key"]);
  await assert.rejects(apiFetch("/photos", {serverSession:true,storage:memoryStorage(),fetchImpl}),
    error=>error.status===401 && error.code==="authentication_required");
});

test("POST·PUT은 재전송 키를 자동으로 붙이고, 넘긴 키는 그대로 다시 쓴다", async () => {
  const {calls, fetchImpl} = fakeFetch(json(202, {job_id: "j"}), json(202, {job_id: "j"}), json(200, {}));
  const storage = signedIn();
  await apiFetch("/analysis-jobs", {method: "POST", body: {client_run_id: "run-1"}, storage, fetchImpl});
  await apiFetch("/analysis-jobs", {method: "post", body: {client_run_id: "run-1"}, storage, fetchImpl,
    idempotencyKey: "retry-key-1"});
  await apiFetch("/control-sessions/s/selection", {method: "PUT", body: {}, storage, fetchImpl});
  assert.match(calls[0].init.headers["Idempotency-Key"], /^web-[0-9a-f-]{36}$/);
  assert.equal(calls[1].init.headers["Idempotency-Key"], "retry-key-1");
  assert.equal(calls[1].init.method, "POST");
  assert.ok(calls[2].init.headers["Idempotency-Key"]);
  assert.equal(calls[0].init.headers["Content-Type"], "application/json");
  assert.equal(calls[0].init.body, JSON.stringify({client_run_id: "run-1"}));
});

test("사진처럼 FormData를 보내면 multipart 경계는 브라우저에 맡긴다", async () => {
  const {calls, fetchImpl} = fakeFetch(json(201, {photo_id: "p"}));
  const form = new FormData();
  form.append("metadata", "{}");
  await apiFetch("/photos", {method: "POST", body: form, storage: signedIn(), fetchImpl});
  assert.equal(calls[0].init.body, form);
  assert.equal(calls[0].init.headers["Content-Type"], undefined);
});

test("비공개 사진도 인증·자료 범위를 유지하고 이미지 Blob만 반환한다", async () => {
  const {calls, fetchImpl} = fakeFetch(new Response(new Uint8Array([1, 2, 3]), {
    status: 200, headers: {"Content-Type": "image/jpeg", "Cache-Control": "private, no-store"},
  }), new Response("<html>로그인</html>", {headers: {"Content-Type": "text/html"}}),
  json(403, {error: {code: "permission_denied", message: "조회 권한 없음"}}));
  const options = {storage: signedIn(), fetchImpl, responseType: "blob"};
  const blob = await apiFetch("/photos/p/content", options);
  assert.equal(blob.type, "image/jpeg");
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [1, 2, 3]);
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].init.headers["X-Dataset-Id"], "real");
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[0].init.credentials, "omit");
  await assert.rejects(apiFetch("/photos/p/content", options), error => error.code === "unexpected_response");
  await assert.rejects(apiFetch("/photos/p/content", options), error => error.status === 403);
});

test("공통 오류 형식을 그대로 담아 던지고 빈 결과로 바꾸지 않는다", async () => {
  const error = {code: "invalid_input", message: "입력값을 확인해 주세요.",
    fields: {"query.vehicle_profile_id": "등록되지 않은 차량입니다."}, request_id: "req-1"};
  const {fetchImpl} = fakeFetch(json(422, {error}, {"X-Request-Id": "req-1"}));
  await assert.rejects(apiFetch("/roads/status", {storage: signedIn(), fetchImpl}), thrown => {
    assert.ok(thrown instanceof ApiError);
    assert.deepEqual([thrown.status, thrown.code, thrown.message, thrown.fields, thrown.requestId],
      [422, "invalid_input", error.message, error.fields, "req-1"]);
    return true;
  });
});

test("API 밖 응답·연결 실패·응답 형식 오류도 실패로 남는다", async () => {
  const html = new Response("<html>bad gateway</html>", {status: 502, headers: {"Content-Type": "text/html"}});
  const notJson = new Response("ok", {status: 200, headers: {"X-Request-Id": "req-2"}});
  const {fetchImpl} = fakeFetch(html, new TypeError("connection refused"), notJson);
  const storage = signedIn();
  const codes = [];
  for (let index = 0; index < 3; index++) {
    try {
      await apiFetch("/health", {storage, fetchImpl});
    } catch (error) {
      codes.push([error.code, error.status, error.requestId]);
      assert.doesNotMatch(error.message, /bad gateway|connection refused/);
    }
  }
  assert.deepEqual(codes, [["unexpected_response", 502, null], ["network_error", 0, null],
    ["unexpected_response", 200, "req-2"]]);
});

test("토큰 없이 부르면 요청을 보내지 않고 인증 필요로 멈춘다", async () => {
  const {calls, fetchImpl} = fakeFetch();
  await assert.rejects(apiFetch("/health", {storage: memoryStorage(), fetchImpl}),
    error => error.code === "authentication_required" && error.status === 0);
  assert.equal(calls.length, 0);
  await assert.rejects(apiFetch("//evil.example/x", {storage: signedIn(), fetchImpl}), TypeError);
});

test("오류 표시는 사유·필드·요청 번호를 글자로만 보여 준다", () => {
  const {JSDOM} = require("jsdom");
  const {document} = new JSDOM("<p id=m hidden></p>").window;
  const element = document.getElementById("m");
  const error = new ApiError({status: 409, code: "idempotency_conflict", message: "<b>같은 키</b>",
    fields: {body: "다른 내용"}, requestId: "req-3"});
  showApiError(element, error);
  assert.equal(element.hidden, false);
  assert.equal(element.querySelector("b"), null);
  assert.equal(element.textContent, formatApiError(error));
  assert.match(element.textContent, /idempotency_conflict, HTTP 409/);
  assert.match(element.textContent, /- body: 다른 내용/);
  assert.match(element.textContent, /요청 번호: req-3/);
});

test("토큰 입력 칸은 저장 뒤 비우고 sessionStorage에만 남긴다", () => {
  const {JSDOM} = require("jsdom");
  const {window} = new JSDOM("<div id=root></div>");
  const storage = memoryStorage();
  const changes = [];
  const form = mountTokenForm(window.document.getElementById("root"), {storage, onChange: value => changes.push(value)});
  const [token, dataset, , clear, status, message] = form.children;
  assert.equal(token.type, "password");
  token.value = TOKEN;
  dataset.value = "simulation";
  form.dispatchEvent(new window.Event("submit", {cancelable: true}));
  assert.equal(token.value, "");
  assert.deepEqual(readSession(storage), {token: TOKEN, dataset: "simulation"});
  assert.equal(status.textContent, "토큰 저장됨(simulation)");
  assert.doesNotMatch(form.outerHTML, new RegExp(TOKEN));
  token.value = "with space";
  form.dispatchEvent(new window.Event("submit", {cancelable: true}));
  assert.equal(message.hidden, false);
  clear.click();
  assert.equal(readSession(storage), null);
  assert.equal(status.textContent, "토큰 없음");
  assert.deepEqual(changes.at(-1), null);
});

// 팀 사이트 로그인 방식(DECISIONS §399). 토큰 없이 HttpOnly 쿠키와 데이터셋 선택만 쓴다.
const ACCOUNT = {actor_id: "actor-a", role: "operator", datasets: ["real", "simulation"], expires_at: "2099-01-01T00:00:00Z"};

test("로그인 방식은 토큰 없이 같은 출처 쿠키와 데이터셋 헤더로 요청한다", async () => {
  const storage = memoryStorage();
  assert.equal(useLoginAccount(ACCOUNT, storage), "simulation");
  assert.deepEqual(readSession(storage), {login: true, dataset: "simulation"});
  assert.doesNotMatch(storage.items.get(SESSION_KEY), /token|actor/);
  const {calls, fetchImpl} = fakeFetch(json(201, {photo_id: "p"}), json(200, {items: []}));
  await apiFetch("/photos", {method: "POST", body: new FormData(), storage, fetchImpl});
  await apiFetch("/photos", {storage, fetchImpl});
  for (const {init} of calls) {
    assert.equal(init.headers.Authorization, undefined);
    assert.equal(init.headers["X-Dataset-Id"], "simulation");
    assert.equal(init.credentials, "same-origin");
  }
  assert.ok(calls[0].init.headers["Idempotency-Key"]);
});

test("로그인 데이터셋은 고른 값 → 이전 선택 → 팀 기본값 → 첫 허용값 순서로 정한다", () => {
  const storage = memoryStorage();
  assert.equal(useLoginAccount(ACCOUNT, storage, "real"), "real");
  assert.equal(useLoginAccount(ACCOUNT, storage), "real");
  assert.equal(useLoginAccount({...ACCOUNT, datasets: ["simulation"]}, storage), "simulation");
  assert.equal(useLoginAccount({...ACCOUNT, datasets: ["real"]}, memoryStorage(), "simulation"), "real");
  const tokenTab = signedIn("real");
  assert.equal(useLoginAccount(ACCOUNT, tokenTab), "simulation");  // 토큰 방식의 선택은 따르지 않는다
  assert.deepEqual(readSession(tokenTab), {login: true, dataset: "simulation"});
  assert.throws(() => useLoginAccount({...ACCOUNT, datasets: []}, memoryStorage()), error => error.code === "forbidden");
});

test("로그인 방식의 401(만료·로그아웃)은 화면 구독자에게 알리고 실패로 남는다", async () => {
  const storage = memoryStorage();
  useLoginAccount(ACCOUNT, storage);
  const seen = [];
  const unsubscribe = subscribeAuthRequired(error => seen.push(error.code));
  const expired = () => json(401, {error: {code: "authentication_required", message: "유효한 인증이 필요합니다."}});
  const {fetchImpl} = fakeFetch(expired(), expired());
  await assert.rejects(apiFetch("/photos", {storage, fetchImpl}), error => error.status === 401);
  await assert.rejects(apiFetch("/photos", {storage: signedIn(), fetchImpl}), error => error.status === 401);
  unsubscribe();
  assert.deepEqual(seen, ["authentication_required"]);  // 토큰 방식의 401은 로그인 표시를 바꾸지 않는다
});

test("로그인 상태 조회와 로그아웃은 같은 출처의 /api/v1/session만 부른다", async () => {
  const {calls, fetchImpl} = fakeFetch(json(200, ACCOUNT), json(401, {error: {code: "authentication_required", message: "x"}}),
    new Response("<html>bad gateway</html>", {status: 502}), new TypeError("offline"),
    new Response(null, {status: 204}), json(503, {error: {code: "dependency_unavailable", message: "잠시 뒤"}}));
  assert.deepEqual(await readLoginAccount({fetchImpl}), ACCOUNT);
  assert.equal(await readLoginAccount({fetchImpl}), null);
  await assert.rejects(readLoginAccount({fetchImpl}), error => error.code === "unexpected_response");
  await assert.rejects(readLoginAccount({fetchImpl}), error => error.code === "network_error");
  const storage = memoryStorage();
  useLoginAccount(ACCOUNT, storage);
  await logout({storage, fetchImpl});
  assert.equal(readSession(storage), null);
  useLoginAccount(ACCOUNT, storage);
  await assert.rejects(logout({storage, fetchImpl}), error => error.status === 503);
  assert.deepEqual(readSession(storage), {login: true, dataset: "simulation"});  // 서버 로그아웃 실패를 숨기지 않는다
  assert.deepEqual(calls.map(({url, init}) => [url, init.method, init.credentials]), [
    ["/api/v1/session", "GET", "same-origin"], ["/api/v1/session", "GET", "same-origin"],
    ["/api/v1/session", "GET", "same-origin"], ["/api/v1/session", "GET", "same-origin"],
    ["/api/v1/session", "DELETE", "same-origin"], ["/api/v1/session", "DELETE", "same-origin"],
  ]);
});

test("로그인 표시는 토큰 칸 없이 사용자·허용 데이터셋·로그아웃만 보여 준다", async () => {
  const {JSDOM} = require("jsdom");
  const {window} = new JSDOM("<div id=root></div>");
  const storage = memoryStorage();
  useLoginAccount(ACCOUNT, storage);
  const changes = [], reloads = [];
  const {fetchImpl} = fakeFetch(new Response(null, {status: 204}));
  const form = mountLoginStatus(window.document.getElementById("root"),
    {account: {...ACCOUNT, datasets: ["simulation"]}, storage, fetchImpl, onChange: value => changes.push(value),
      reload: () => reloads.push("reload")});
  const [status, dataset, action] = form.children;
  assert.equal(form.querySelector('input:not([type="radio"])'), null);
  assert.equal(status.textContent, "actor-a(operator) 로그인됨");
  assert.deepEqual([...dataset.querySelectorAll('input[type="radio"]')].map(option => option.value), ["simulation"]);
  dataset.dispatchEvent(new window.Event("change"));
  assert.deepEqual(changes, [{login: true, dataset: "simulation"}]);
  // 다른 요청이 401을 받으면 다시 로그인 안내로 바뀐다.
  await assert.rejects(apiFetch("/photos", {storage, fetchImpl: fakeFetch(
    json(401, {error: {code: "authentication_required", message: "만료"}})).fetchImpl}));
  assert.match(status.textContent, /로그인이 필요합니다/);
  assert.equal(action.textContent, "다시 로그인");
  action.click();
  assert.deepEqual(reloads, ["reload"]);
});

test("로그아웃 버튼은 서버 세션을 지운 뒤 페이지를 다시 연다", async () => {
  const {JSDOM} = require("jsdom");
  const {window} = new JSDOM("<div id=root></div>");
  const storage = memoryStorage();
  useLoginAccount(ACCOUNT, storage);
  const reloads = [];
  const {calls, fetchImpl} = fakeFetch(new Response(null, {status: 204}));
  const form = mountLoginStatus(window.document.getElementById("root"),
    {account: ACCOUNT, storage, fetchImpl, reload: () => reloads.push("reload")});
  form.children[2].click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(calls.map(({init}) => init.method), ["DELETE"]);
  assert.equal(readSession(storage), null);
  assert.deepEqual(reloads, ["reload"]);
  const signedOut = mountLoginStatus(window.document.getElementById("root"), {account: null, storage, reload: () => reloads.push("again")});
  assert.match(signedOut.children[0].textContent, /로그인이 필요합니다/);
  signedOut.children[2].click();
  assert.deepEqual(reloads, ["reload", "again"]);
});

const PUBLIC_ACCESS = {access_mode: "public", datasets: ["real", "simulation"]};

test("공개 연결은 쿠키 없이 확인하고 탭에는 계정 대신 데이터셋만 남긴다", async () => {
  const storage = signedIn("real");
  const {calls, fetchImpl} = fakeFetch(json(200, {...PUBLIC_ACCESS,
    actor_id: "public-demo", role: "reviewer", expires_at: null}), json(201, {request_id: "request-a"}));
  const access = await readPublicAccess({fetchImpl});
  assert.deepEqual(access, PUBLIC_ACCESS);
  assert.equal(usePublicAccess(access, storage), "simulation");
  assert.deepEqual(JSON.parse(storage.items.get(SESSION_KEY)), {public: true, dataset: "simulation"});
  await apiFetch("/capture-requests", {method: "POST", body: {scenario_id: "scenario-a"},
    idempotencyKey: "public-capture-a", storage, fetchImpl});
  assert.ok(calls.every(({init}) => init.credentials === "omit" && init.headers.Authorization === undefined));
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[1].init.headers["X-Dataset-Id"], "simulation");
  assert.equal(calls[1].init.headers["Idempotency-Key"], "public-capture-a");
  assert.equal(usePublicAccess(access, storage, "real"), "real");
  assert.equal(usePublicAccess(access, storage), "real");
  assert.throws(() => usePublicAccess(access, storage, "unknown"), error => error.code === "invalid_input");
});

test("공개 연결 응답이 로그인 계정이거나 허용 목록이 틀리면 인증 방식으로 우회하지 않는다", async () => {
  for (const response of [ACCOUNT, {...PUBLIC_ACCESS, access_mode: "protected"},
    {...PUBLIC_ACCESS, datasets: ["simulation"]}, {...PUBLIC_ACCESS, datasets: ["simulation", "simulation"]}, null]) {
    await assert.rejects(readPublicAccess({fetchImpl: async () => json(200, response)}),
      error => error.code === "unexpected_response");
  }
  await assert.rejects(readPublicAccess({fetchImpl: async () => json(401,
    {error: {code: "authentication_required", message: "x"}})}), error => error.status === 401);
});

test("공개 화면은 로그인·로그아웃·계정·토큰 없이 데이터셋만 전환한다", () => {
  const {JSDOM} = require("jsdom");
  const {window} = new JSDOM("<div id=root></div>");
  const storage = memoryStorage(), changes = [];
  const form = mountPublicDataset(window.document.getElementById("root"),
    {access: PUBLIC_ACCESS, storage, onChange: value => changes.push(value)});
  // real·simulation 은 드롭다운이 아니라 라디오 버튼이다(2026-11-17 사용자 요청).
  const dataset = form.querySelector('[role="radiogroup"]');
  assert.equal(form.querySelector("select"), null);
  assert.equal(dataset.value, "simulation");
  assert.deepEqual([...dataset.querySelectorAll('input[type="radio"]')].map(option => option.value), ["real", "simulation"]);
  assert.equal(form.querySelector('input:not([type="radio"]),button,output'), null);
  assert.doesNotMatch(form.textContent, /로그인|로그아웃|public-demo|reviewer|토큰/);
  for (const value of ["real", "simulation"]) {
    const radio = dataset.querySelector(`input[value="${value}"]`);
    radio.checked = true;
    radio.dispatchEvent(new window.Event("change", {bubbles: true}));
    assert.equal(dataset.value, value);
    assert.deepEqual(readSession(storage), {public: true, dataset: value});
  }
  assert.deepEqual(changes, [{public: true, dataset: "real"}, {public: true, dataset: "simulation"}]);
  window.close();
});
