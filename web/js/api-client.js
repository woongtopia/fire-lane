/* 화면에서 공통 API(/api/v1)를 부르는 공통 도우미(DECISIONS §319, 09 §1·§1.2).

   화면과 API는 같은 주소(로컬 Compose web의 127.0.0.1:8080)에서 만난다. 이 모듈은
   - 토큰과 데이터셋을 화면에서 입력받아 이 탭의 sessionStorage에만 보관한다.
     localStorage·쿠키·URL·로그에 넣지 않으며 탭을 닫으면 사라진다.
   - Authorization·X-Dataset-Id를 모든 요청에, Idempotency-Key를 POST·PUT에 붙인다.
     재전송할 때는 처음 키를 그대로 넘긴다(같은 요청은 서버가 기존 결과를 돌려준다).
   - 실패를 빈 결과로 바꾸지 않는다. 모든 실패는 ApiError로 던지고, 서버의 공통 오류
     {error: {code, message, fields, request_id}}를 그대로 담는다.

   사용 예(지혜·진욱): 이 모듈의 apiFetch를 가져와 한 줄로 부른다.
     const {items} = await apiFetch("/roads/status", {query: {vehicle_profile_id: "vehicle-midsize-pumper-team-v1"}});

   IN    화면 입력(토큰·데이터셋), 기능 경로·질의·본문
   OUT   API 응답 JSON 또는 ApiError
   PARAM SESSION_KEY(sessionStorage 항목 이름)
*/

export const API_PREFIX = "/api/v1";
export const DATASETS = ["real", "simulation"];
export const SESSION_KEY = "firelane.api.session";
// CONNECT §3·§6의 첫 통합 실행 기본값. 실제 제원은 /catalog 응답을 확인한다.
export const ANALYSIS_DEFAULTS = Object.freeze({
  vehicleProfileId:"vehicle-midsize-pumper-team-v1",configId:"cfg-segformer-b0-corridor-v1",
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
  return parsed && typeof parsed.token === "string" && DATASETS.includes(parsed.dataset) ? parsed : null;
}

export function clearSession(storage) {
  sessionStore(storage).removeItem(SESSION_KEY);
}

export function newIdempotencyKey() {
  return `web-${globalThis.crypto.randomUUID()}`;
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
    message: "토큰과 데이터셋을 먼저 입력하세요."});
  const verb = method.toUpperCase();
  const headers = {"Accept": responseType === "blob" ? "image/jpeg, image/png, image/webp" : "application/json",
    ...(session ? {"Authorization": `Bearer ${session.token}`, "X-Dataset-Id": session.dataset} : {})};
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
      {method: verb, headers, body: payload, signal, credentials: serverSession ? "same-origin" : "omit", cache: "no-store"});
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    throw new ApiError({status: 0, code: "network_error",
      message: "API에 연결하지 못했습니다. 웹·API 실행과 주소를 확인하세요."});
  }
  if (!response.ok) throw await failure(response);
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

export function mountTokenForm(container, {storage, onChange} = {}) {
  /* 토큰 입력 칸을 만든다. 저장하면 입력 칸을 비우고 sessionStorage에만 남긴다. */
  const doc = container.ownerDocument;
  const form = doc.createElement("form");
  form.className = "api-token-form";
  const token = doc.createElement("input");
  Object.assign(token, {type: "password", name: "token", autocomplete: "off", placeholder: "API 토큰"});
  token.setAttribute("aria-label", "API 토큰");
  const dataset = doc.createElement("select");
  dataset.name = "dataset";
  dataset.setAttribute("aria-label", "데이터셋");
  for (const value of DATASETS) dataset.append(new doc.defaultView.Option(value, value));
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
