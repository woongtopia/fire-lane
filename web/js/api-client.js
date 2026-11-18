/* 화면에서 공통 API(/api/v1)를 부르는 공통 도우미(DECISIONS §319, 09 §1·§1.2).

   화면과 API는 같은 주소(로컬 Compose web의 127.0.0.1:8080)에서 만난다. 이 모듈은
   - 토큰과 데이터셋을 화면에서 입력받아 이 탭의 sessionStorage에만 보관한다.
     localStorage·쿠키·URL·로그에 넣지 않으며 탭을 닫으면 사라진다.
   - 팀 사이트 로그인 방식(DECISIONS §399)에서는 토큰을 받지 않는다. 서버가 준 HttpOnly
     세션 쿠키를 같은 출처 요청에 싣고, sessionStorage에는 고른 데이터셋만 {login:true}로 둔다.
   - 공개 시연은 서버의 공개 연결 응답을 확인하고 {public:true,dataset}만 저장한다.
     계정·토큰·쿠키 없이 데이터셋 헤더로 공용 자료를 요청한다.
   - Authorization(토큰 방식)·X-Dataset-Id를 모든 요청에, Idempotency-Key를 POST·PUT에 붙인다.
     재전송할 때는 처음 키를 그대로 넘긴다(같은 요청은 서버가 기존 결과를 돌려준다).
   - 실패를 빈 결과로 바꾸지 않는다. 모든 실패는 ApiError로 던지고, 서버의 공통 오류
     {error: {code, message, fields, request_id}}를 그대로 담는다.

   사용 예(지혜·진욱): 이 모듈의 apiFetch를 가져와 한 줄로 부른다.
     const {items} = await apiFetch("/roads/status", {query: {vehicle_profile_id: "vehicle-midsize-pumper-team-v1"}});

   IN    화면 입력(토큰·데이터셋) 또는 로그인 세션, 기능 경로·질의·본문
   OUT   API 응답 JSON 또는 ApiError
   PARAM SESSION_KEY(sessionStorage 항목 이름), LOGIN_PATH(로그인 세션 API)
*/

export const API_PREFIX = "/api/v1";
export const DATASETS = ["real", "simulation"];
export const SESSION_KEY = "firelane.api.session";
export const LOGIN_PATH = "/session";
// 팀 사이트의 GIS·3D 기본 데이터셋(DECISIONS §398). 권한이 없으면 허용된 첫 데이터셋을 쓴다.
const LOGIN_DEFAULT_DATASET = "simulation";
// CONNECT §3·§6의 첫 통합 실행 기본값. 실제 제원은 /catalog 응답을 확인한다.
export const ANALYSIS_DEFAULTS = Object.freeze({
  vehicleProfileId:"vehicle-midsize-pumper-team-v1",configId:"cfg-segformer-b2-corridor-v1",
});
const WRITE_METHODS = new Set(["POST", "PUT"]);

export class ApiError extends Error {
  /* status: HTTP 상태(0은 요청 전 실패), code·fields·requestId: 공통 오류 항목 */
  constructor({status, code, message, fields = {}, requestId = null}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.fields = fields;
    this.requestId = requestId;
  }
}

function sessionStore(storage) {
  return storage ?? globalThis.sessionStorage;
}

export function saveSession({token, dataset}, storage) {
  const value = typeof token === "string" ? token.trim() : "";
  if (!value || /\s/.test(value)) throw new ApiError({status: 0, code: "invalid_input",
    message: "토큰을 공백 없이 입력하세요.", fields: {token: "토큰이 비었거나 공백이 있습니다."}});
  if (!DATASETS.includes(dataset)) throw new ApiError({status: 0, code: "invalid_input",
    message: "데이터셋을 고르세요.", fields: {dataset: "real 또는 simulation"}});
  sessionStore(storage).setItem(SESSION_KEY, JSON.stringify({token: value, dataset}));
}

export function readSession(storage) {
  let parsed = null;
  try {
    parsed = JSON.parse(sessionStore(storage).getItem(SESSION_KEY) ?? "null");
  } catch {
    parsed = null;
  }
  if (!parsed || !DATASETS.includes(parsed.dataset)) return null;
  if (parsed.public === true) return {public: true, dataset: parsed.dataset};
  if (typeof parsed.token === "string") return {token: parsed.token, dataset: parsed.dataset};
  return parsed.login === true ? {login: true, dataset: parsed.dataset} : null;
}

export function clearSession(storage) {
  sessionStore(storage).removeItem(SESSION_KEY);
}

/* 로그인 방식: 서버가 허용한 데이터셋 중 이전 선택 → 팀 기본값 → 첫 값을 고른다. 비밀은 저장하지 않는다. */
export function useLoginAccount(account, storage, dataset) {
  const allowed = DATASETS.filter(value => account?.datasets?.includes(value));
  if (!allowed.length) throw new ApiError({status: 0, code: "forbidden",
    message: "이 계정으로 사용할 수 있는 데이터셋이 없습니다."});
  const previous = readSession(storage);
  const chosen = [dataset, previous?.login ? previous.dataset : null, LOGIN_DEFAULT_DATASET]
    .find(value => allowed.includes(value)) ?? allowed[0];
  sessionStore(storage).setItem(SESSION_KEY, JSON.stringify({login: true, dataset: chosen}));
  return chosen;
}

function publicDatasets(access) {
  if (access?.access_mode !== "public" || !Array.isArray(access.datasets)
    || access.datasets.length !== DATASETS.length || !DATASETS.every(value => access.datasets.includes(value)))
    throw new ApiError({status: 0, code: "unexpected_response", message: "공개 연결 응답 형식이 올바르지 않습니다."});
  return DATASETS;
}

/* 공개 시연의 탭 설정은 데이터셋뿐이다. 기존 로그인·토큰 방식의 선택은 이어받지 않는다. */
export function usePublicAccess(access, storage, dataset) {
  const allowed = publicDatasets(access), previous = readSession(storage);
  if (dataset !== undefined && !allowed.includes(dataset)) throw new ApiError({status: 0, code: "invalid_input",
    message: "데이터셋을 고르세요.", fields: {dataset: "real 또는 simulation"}});
  const chosen = dataset ?? (previous?.public ? previous.dataset : LOGIN_DEFAULT_DATASET);
  sessionStore(storage).setItem(SESSION_KEY, JSON.stringify({public: true, dataset: chosen}));
  return chosen;
}

// 로그인 방식의 요청이 401을 받으면(만료·로그아웃) 화면의 로그인 표시가 바로 알 수 있게 한다.
const authRequiredListeners = new Set();
export function subscribeAuthRequired(listener) {
  authRequiredListeners.add(listener);
  return () => authRequiredListeners.delete(listener);
}

async function sessionRequest(method, {fetchImpl, signal, credentials = "same-origin"} = {}) {
  try {
    return await (fetchImpl ?? globalThis.fetch)(`${API_PREFIX}${LOGIN_PATH}`, {method,
      headers: {"Accept": "application/json"}, credentials, cache: "no-store", redirect: "error", signal});
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new ApiError({status: 0, code: "network_error", message: "로그인 상태를 확인하지 못했습니다. 연결을 확인하세요."});
  }
}

/* 현재 로그인 계정 {actor_id, role, datasets, expires_at}. 로그인하지 않았으면 null이다. */
export async function readLoginAccount(options) {
  const response = await sessionRequest("GET", options);
  if (response.status === 401) return null;
  if (!response.ok) throw await failure(response);
  const account = await response.json().catch(() => null);
  if (typeof account?.actor_id !== "string" || !Array.isArray(account.datasets))
    throw new ApiError({status: response.status, code: "unexpected_response", message: "로그인 상태 응답 형식이 올바르지 않습니다."});
  return account;
}

/* 공개 서버인지 확인할 뿐 사용자 세션을 만들거나 서버의 공용 식별자를 보관하지 않는다. */
export async function readPublicAccess(options) {
  const response = await sessionRequest("GET", {...options, credentials: "omit"});
  if (!response.ok) throw await failure(response);
  const access = await response.json().catch(() => null);
  publicDatasets(access);
  return {access_mode: "public", datasets: [...access.datasets]};
}

/* 서버 세션을 지운 뒤에만 이 탭의 데이터셋 선택을 지운다. 실패하면 로그인 상태가 남았다고 알린다. */
export async function logout({storage, ...options} = {}) {
  const response = await sessionRequest("DELETE", options);
  if (!response.ok) throw await failure(response);
  clearSession(storage);
}

export function newBrowserId(random=globalThis.crypto) {
  if(typeof random.randomUUID==="function")return random.randomUUID();
  // HTTP LAN에서는 randomUUID가 없어도 getRandomValues로 같은 UUID v4 형식을 만들 수 있다.
  const bytes=random.getRandomValues(new Uint8Array(16));
  bytes[6]=(bytes[6] & 0x0f) | 0x40;
  bytes[8]=(bytes[8] & 0x3f) | 0x80;
  const hex=Array.from(bytes,byte=>byte.toString(16).padStart(2,"0")).join("");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}

export function newIdempotencyKey() {
  return `web-${newBrowserId()}`;
}

function url(path, query) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//"))
    throw new TypeError("API path must start with a single /");
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(query ?? {})) {
    for (const item of Array.isArray(value) ? value : [value])
      if (item !== undefined && item !== null) search.append(name, String(item));
  }
  const text = search.toString();
  return `${API_PREFIX}${path}${text ? `?${text}` : ""}`;
}

async function failure(response) {
  const requestId = response.headers.get("X-Request-Id");
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const error = body && typeof body === "object" ? body.error : null;
  if (error && typeof error.code === "string" && typeof error.message === "string")
    return new ApiError({status: response.status, code: error.code, message: error.message,
      fields: error.fields && typeof error.fields === "object" ? error.fields : {},
      requestId: typeof error.request_id === "string" ? error.request_id : requestId});
  // nginx 502 같은 API 밖 응답도 실패로 남긴다. 본문 원문은 화면에 옮기지 않는다.
  return new ApiError({status: response.status, code: "unexpected_response",
    message: `API가 예상하지 못한 응답을 보냈습니다(HTTP ${response.status}).`, requestId});
}

export async function apiFetch(path, options = {}) {
  const {method = "GET", query, body, idempotencyKey, signal, storage, fetchImpl,
    responseType = "json", serverSession = false} = options;
  if (!["json", "blob"].includes(responseType)) throw new TypeError("Unsupported API response type");
  // 명시한 사진 호출만 같은 출처의 서버 인증을 사용한다. 비밀은 서버에 둔다.
  const session = serverSession ? null : readSession(storage);
  if (!session && !serverSession) throw new ApiError({status: 0, code: "authentication_required",
    message: "로그인하거나 토큰과 데이터셋을 먼저 입력하세요."});
  // 로그인 방식만 HttpOnly 쿠키를 싣는다. 토큰·공개 방식은 쿠키를 보내지 않는다.
  const sameOrigin = serverSession || session.login === true;
  const verb = method.toUpperCase();
  const headers = {"Accept": responseType === "blob" ? "image/jpeg, image/png, image/webp" : "application/json",
    ...(session?.token ? {"Authorization": `Bearer ${session.token}`} : {}),
    ...(session ? {"X-Dataset-Id": session.dataset} : {})};
  if (WRITE_METHODS.has(verb)) headers["Idempotency-Key"] = idempotencyKey ?? newIdempotencyKey();
  let payload;
  if (body instanceof FormData) payload = body;  // 사진 등록: 브라우저가 multipart 경계를 정한다
  else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const target = url(path, query);  // 잘못된 경로는 연결 실패가 아니라 호출 오류(TypeError)다
  let response;
  try {
    response = await (fetchImpl ?? globalThis.fetch)(target,
      {method: verb, headers, body: payload, signal, credentials: sameOrigin ? "same-origin" : "omit", cache: "no-store"});
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new ApiError({status: 0, code: "network_error",
      message: "API에 연결하지 못했습니다. 웹·API 실행과 주소를 확인하세요."});
  }
  if (!response.ok) {
    const error = await failure(response);
    if (session?.login && response.status === 401)
      for (const listener of [...authRequiredListeners]) try { listener(error); } catch { /* 표시 오류가 요청 실패를 바꾸지 않는다 */ }
    throw error;
  }
  if (response.status === 204) return null;
  if (responseType === "blob") {
    const mediaType = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
    if (!["image/jpeg", "image/png", "image/webp"].includes(mediaType))
      throw new ApiError({status: response.status, code: "unexpected_response",
        message: "사진 응답의 파일 형식이 올바르지 않습니다.", requestId: response.headers.get("X-Request-Id")});
    return response.blob();
  }
  try {
    return await response.json();
  } catch {
    throw new ApiError({status: response.status, code: "unexpected_response",
      message: "API 응답이 JSON이 아닙니다.", requestId: response.headers.get("X-Request-Id")});
  }
}

export function formatApiError(error) {
  if (!(error instanceof ApiError)) return "알 수 없는 오류가 발생했습니다.";
  const lines = [`${error.message} (${error.code}${error.status ? `, HTTP ${error.status}` : ""})`];
  for (const [field, reason] of Object.entries(error.fields)) lines.push(`- ${field}: ${reason}`);
  if (error.requestId) lines.push(`요청 번호: ${error.requestId}`);
  return lines.join("\n");
}

export function showApiError(element, error) {
  // 서버 문구를 HTML로 해석하지 않는다.
  element.textContent = formatApiError(error);
  element.hidden = false;
  element.setAttribute("role", "alert");
}

/* real·simulation 선택은 라디오 버튼으로 보인다(2026-11-17 사용자 요청). 값이 둘뿐이라 목록을 펼칠 필요가 없다.
   묶음(fieldset)의 value 로 읽고 쓰고, 고르면 라디오의 change 가 묶음까지 올라온다. */
function datasetChoice(doc, values = []) {
  const group = doc.createElement("fieldset");
  group.className = "api-dataset-choice";
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", "데이터셋");
  Object.defineProperty(group, "value", {
    get: () => group.querySelector("input:checked")?.value ?? "",
    set(value) { for (const input of group.querySelectorAll("input")) input.checked = input.value === value; },
  });
  group.setOptions = list => group.replaceChildren(...list.map(value => {
    const label = doc.createElement("label"), input = doc.createElement("input");
    Object.assign(input, {type: "radio", name: "dataset", value});
    label.append(input, value);
    return label;
  }));
  group.setOptions(values);
  return group;
}

export function mountTokenForm(container, {storage, onChange} = {}) {
  /* 토큰 입력 칸을 만든다. 저장하면 입력 칸을 비우고 sessionStorage에만 남긴다. */
  const doc = container.ownerDocument;
  const form = doc.createElement("form");
  form.className = "api-token-form";
  const token = doc.createElement("input");
  Object.assign(token, {type: "password", name: "token", autocomplete: "off", placeholder: "API 토큰"});
  token.setAttribute("aria-label", "API 토큰");
  const dataset = datasetChoice(doc, DATASETS);
  dataset.value = DATASETS[0];
  const save = doc.createElement("button");
  Object.assign(save, {type: "submit", textContent: "토큰 저장"});
  const clear = doc.createElement("button");
  Object.assign(clear, {type: "button", textContent: "토큰 지우기"});
  const status = doc.createElement("output");
  const message = doc.createElement("p");
  message.hidden = true;
  const render = () => {
    const current = readSession(storage);
    status.textContent = current ? `토큰 저장됨(${current.dataset})` : "토큰 없음";
    if (current) dataset.value = current.dataset;
  };
  form.addEventListener("submit", event => {
    event.preventDefault();
    try {
      saveSession({token: token.value, dataset: dataset.value}, storage);
      message.hidden = true;
    } catch (error) {
      showApiError(message, error);
    } finally {
      token.value = "";
    }
    render();
    onChange?.(readSession(storage));
  });
  clear.addEventListener("click", () => {
    clearSession(storage);
    render();
    onChange?.(null);
  });
  form.append(token, dataset, save, clear, status, message);
  container.append(form);
  render();
  return form;
}

export function mountLoginStatus(container, {account, storage, fetchImpl, onChange, reload} = {}) {
  /* 팀 사이트 로그인 표시. 토큰 칸 대신 로그인한 사용자·데이터셋 선택·로그아웃만 둔다.
     미로그인·만료·로그아웃 뒤에는 다시 로그인 버튼이 페이지를 새로 열어 서버의 로그인 화면으로 보낸다. */
  const doc = container.ownerDocument;
  const restart = reload ?? (() => doc.defaultView.location.reload());
  const form = doc.createElement("form");
  form.className = "api-token-form api-login-status";
  const status = doc.createElement("output");
  const dataset = datasetChoice(doc);
  const action = doc.createElement("button");
  action.type = "button";
  const message = doc.createElement("p");
  message.hidden = true;
  let signedIn = Boolean(account);
  const render = () => {
    dataset.setOptions(signedIn ? DATASETS.filter(item => account.datasets.includes(item)) : []);
    dataset.hidden = !signedIn;
    if (signedIn) {
      dataset.value = readSession(storage)?.dataset ?? "";
      status.textContent = `${account.actor_id}(${account.role}) 로그인됨`;
      action.textContent = "로그아웃";
    } else {
      status.textContent = "로그인이 필요합니다(만료 또는 로그아웃).";
      action.textContent = "다시 로그인";
    }
  };
  dataset.addEventListener("change", () => {
    useLoginAccount(account, storage, dataset.value);
    render();
    onChange?.(readSession(storage));
  });
  action.addEventListener("click", async () => {
    if (!signedIn) return restart();
    action.disabled = true;
    try {
      await logout({storage, fetchImpl});
      signedIn = false;
      restart();
    } catch (error) {
      showApiError(message, error);
    } finally {
      action.disabled = false;
      render();
    }
  });
  const unsubscribe = subscribeAuthRequired(() => {
    if (!form.isConnected) return unsubscribe();
    signedIn = false;
    render();
  });
  form.addEventListener("submit", event => event.preventDefault());
  form.append(status, dataset, action, message);
  container.append(form);
  render();
  return form;
}

export function mountPublicDataset(container, {access, storage, onChange} = {}) {
  const allowed = publicDatasets(access), doc = container.ownerDocument;
  const form = doc.createElement("form");
  form.className = "api-token-form api-public-dataset";
  const label = doc.createElement("span");
  label.textContent = "데이터셋";
  const dataset = datasetChoice(doc, allowed);
  dataset.value = usePublicAccess(access, storage);
  dataset.addEventListener("change", () => {
    usePublicAccess(access, storage, dataset.value);
    onChange?.(readSession(storage));
  });
  form.addEventListener("submit", event => event.preventDefault());
  form.append(label, dataset);
  container.append(form);
  return form;
}
