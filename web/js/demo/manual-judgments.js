/* 사진 판단 시연 전용. 이 탭의 sessionStorage에만 저장하며 서버 인증·공유 기록이 아니다.
   deadline은 사용자가 명시한 만료 시각(ms), session은 이 탭의 세션 수명이다. */
export const MANUAL_JUDGMENTS_STORAGE_KEY = "firelane.demo.manual-judgments.v1";
export const DEFAULT_MANUAL_REASON = "관제자 확인";
const SCHEMA_VERSION = 2;
const ACTOR = "local-session";
const MAX_TIMEOUT = 2147483647;
const statuses = new Set(["active", "revoked", "superseded", "needs_review"]);
const reviewReasons = new Set(["expired", "evidence_changed"]);
const requiredText = ["roadId", "vehicleKey", "evidenceVersion", "photoUrl", "reason", "scope"];
const legacyRecordKeys = ["id", ...requiredText, "decision", "expiresAt", "actor", "createdAt",
  "updatedAt", "status", "reviewReason", "revokedAt"];
const recordKeys = [...legacyRecordKeys, "validity"];
const isText = value => typeof value === "string" && value.trim().length > 0;
const isTime = value => Number.isSafeInteger(value) && value >= 0;
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isDecision = value => value === "passable" || value === "impassable";
const sameTarget = (record, roadId, vehicleKey) => record.roadId === roadId && record.vehicleKey === vehicleKey;
const copy = record => ({...record});

function validRecord(record, legacy = false) {
  const keys = legacy ? legacyRecordKeys : recordKeys;
  if (!isObject(record) || Object.keys(record).length !== keys.length
    || !keys.every(key => Object.hasOwn(record, key))) return false;
  if (!isText(record.id) || !requiredText.every(key => isText(record[key]) && record[key] === record[key].trim())
    || !isDecision(record.decision) || record.actor !== ACTOR || !statuses.has(record.status)
    || !isTime(record.createdAt) || !isTime(record.updatedAt)
    || record.updatedAt < record.createdAt) return false;
  const validity = legacy ? "deadline" : record.validity;
  if (validity === "session") {
    if (record.expiresAt !== null || record.reviewReason === "expired") return false;
  } else if (validity !== "deadline" || !isTime(record.expiresAt)
    || record.expiresAt <= record.createdAt) return false;
  if (record.status === "needs_review") {
    if (!reviewReasons.has(record.reviewReason)) return false;
  } else if (record.reviewReason !== null) return false;
  return record.status === "revoked"
    ? isTime(record.revokedAt) && record.revokedAt >= record.createdAt && record.revokedAt <= record.updatedAt
    : record.revokedAt === null;
}

function parseRecords(raw) {
  const value = JSON.parse(raw);
  if (!isObject(value) || ![1, SCHEMA_VERSION].includes(value.schemaVersion) || !Array.isArray(value.records)
    || Object.keys(value).length !== 2
    || !value.records.every(record => validRecord(record, value.schemaVersion === 1))) throw new Error("invalid schema");
  // v1의 누락·null 기한을 세션 판단으로 승격하지 않는다. 기존 기한을 먼저 엄격히 검사한다.
  const records = value.records.map(record => value.schemaVersion === 1 ? {...record, validity:"deadline"} : record);
  const ids = new Set(), latest = new Map();
  for (const record of records) {
    if (ids.has(record.id)) throw new Error("duplicate id");
    ids.add(record.id);
    const key = JSON.stringify([record.roadId, record.vehicleKey]);
    // 과거 active가 남은 손상 기록을 최신 기록처럼 복원하지 않는다.
    if (latest.get(key)?.status === "active") throw new Error("multiple current records");
    latest.set(key, record);
  }
  return records;
}

export function createManualJudgments({storage, now = Date.now,
  schedule = (callback, delay) => setTimeout(callback, delay), cancel = clearTimeout} = {}) {
  let records = [], timer = null, destroyed = false, state = "ready", lastError = null;
  const listeners = new Set();
  function notify(event) {
    for (const listener of [...listeners]) {
      try { listener(event); } catch { /* 화면 콜백 실패가 저장·만료 처리를 중단하지 않는다. */ }
    }
  }
  function fail(message, status = state) {
    state = status; lastError = message;
    notify({type:"error", error:message});
    return {ok:false, error:message};
  }
  function discardRestoreHistory() {
    // quota 오류 뒤에는 더 커진 needs_review JSON을 쓸 수 없어도 삭제는 가능하다.
    // 다른 기능의 sessionStorage는 지우지 않고 이 모듈의 복원 기록만 비운다.
    try {
      storage.removeItem(MANUAL_JUDGMENTS_STORAGE_KEY);
      return true;
    } catch { /* 삭제가 막혀도 더 작은 빈 기록으로 덮을 수 있는지 확인한다. */ }
    try {
      storage.setItem(MANUAL_JUDGMENTS_STORAGE_KEY, JSON.stringify({schemaVersion:SCHEMA_VERSION, records:[]}));
      return true;
    } catch { return false; }
  }
  function persist(next, {invalidating = false} = {}) {
    if (!storage || typeof storage.setItem !== "function")
      return fail("이 브라우저에서 탭 임시 저장소를 사용할 수 없습니다.", "unavailable");
    try {
      storage.setItem(MANUAL_JUDGMENTS_STORAGE_KEY, JSON.stringify({schemaVersion:SCHEMA_VERSION, records:next}));
      state = "ready"; lastError = null;
      return {ok:true};
    } catch {
      if (invalidating) {
        const discarded = discardRestoreHistory();
        return fail(discarded
          ? "무효화 저장에 실패해 이 탭의 모든 임시 판단 복원 기록을 삭제했습니다. 현재 화면의 이력은 유지되지만 새로고침하면 다시 확인해야 합니다."
          : "무효화 저장과 이전 복원 기록 삭제가 모두 실패했습니다. 무효화한 판단은 현재 경로에 적용하지 않습니다. 이전 판단이 복원될 수 있으니 새로고침하지 말고 이 탭을 닫아 주세요.",
        "write_error");
      }
      return fail("임시 저장에 실패했습니다. 브라우저 저장 권한이나 용량을 확인해 주세요.", "write_error");
    }
  }
  function armTimer() {
    if (timer !== null) { cancel(timer); timer = null; }
    if (destroyed) return;
    const active = records.filter(record => record.status === "active" && record.validity === "deadline");
    if (!active.length) return;
    const nextExpiry = Math.min(...active.map(record => record.expiresAt));
    timer = schedule(() => { timer = null; expire(); armTimer(); },
      Math.min(MAX_TIMEOUT, Math.max(0, nextExpiry - now())));
    timer?.unref?.();
  }
  function invalidate(predicate, reviewReason, type, time = now()) {
    let changed = false;
    const next = records.map(record => {
      if (record.status !== "active" || !predicate(record)) return record;
      changed = true;
      return {...record, status:"needs_review", reviewReason, updatedAt:Math.max(time, record.createdAt)};
    });
    if (!changed) return;
    // 무효 판단은 저장소 오류가 나더라도 메모리에서 적용을 중단한다.
    records = next;
    const result = persist(next, {invalidating:true});
    armTimer();
    notify({type, ...(result.ok ? {} : {error:result.error})});
  }
  function expire(time = now()) {
    invalidate(record => record.validity === "deadline" && record.expiresAt <= time, "expired", "expire", time);
  }

  try {
    if (storage === undefined) storage = globalThis.document?.defaultView?.sessionStorage ?? globalThis.sessionStorage;
    if (!storage || typeof storage.getItem !== "function" || typeof storage.setItem !== "function")
      throw new Error("unavailable storage");
    const raw = storage.getItem(MANUAL_JUDGMENTS_STORAGE_KEY);
    if (raw !== null) {
      try { records = parseRecords(raw); }
      catch { state = "corrupt"; lastError = "이전 임시 판단 기록이 손상되었거나 지원하지 않는 형식이라 적용하지 않았습니다."; }
    }
  } catch {
    state = "unavailable"; lastError = "이 브라우저에서 탭 임시 저장소를 읽을 수 없습니다.";
  }
  expire();
  armTimer();

  return {
    get status() { return state; },
    get error() { return lastError; },
    save(input) {
      if (destroyed) return {ok:false, error:"종료된 임시 판단 저장소입니다."};
      const time = now();
      if (isObject(input) && (input.reason === undefined || typeof input.reason === "string"))
        input = {...input, reason:input.reason?.trim() || DEFAULT_MANUAL_REASON};
      if (!isObject(input) || !requiredText.every(key => isText(input[key])) || !isDecision(input.decision))
        return {ok:false, error:"도로·차량·사진 근거·판단·확인 범위를 확인해 주세요."};
      const validity = input.validity === undefined ? "deadline" : input.validity;
      if (validity === "session" ? input.expiresAt !== null
        : validity !== "deadline" || !isTime(input.expiresAt) || input.expiresAt <= time)
        return {ok:false, error:"판단 만료 시각은 현재보다 미래여야 합니다."};
      expire(time);
      const fields = Object.fromEntries(requiredText.map(key => [key, input[key].trim()]));
      const record = {id:`${ACTOR}-${time}-${records.length + 1}`, ...fields,
        decision:input.decision, validity, expiresAt:input.expiresAt, actor:ACTOR, createdAt:time, updatedAt:time,
        status:"active", reviewReason:null, revokedAt:null};
      const next = records.map(old => old.status === "active" && sameTarget(old, record.roadId, record.vehicleKey)
        ? {...old, status:"superseded", updatedAt:Math.max(time, old.createdAt)} : old);
      next.push(record);
      const result = persist(next);
      if (!result.ok) return result;
      records = next;
      armTimer();
      notify({type:"save", record:copy(record)});
      return {ok:true, record:copy(record)};
    },
    get({roadId, vehicleKey, evidenceVersion} = {}) {
      if (destroyed || !isText(roadId) || !isText(vehicleKey)) return null;
      roadId = roadId.trim(); vehicleKey = vehicleKey.trim();
      expire();
      invalidate(record => sameTarget(record, roadId, vehicleKey)
        && record.evidenceVersion !== evidenceVersion, "evidence_changed", "invalidate");
      const record = records.find(record => record.status === "active" && sameTarget(record, roadId, vehicleKey));
      return record ? copy(record) : null;
    },
    list() {
      if (!destroyed) expire();
      return records.slice().reverse().map(copy);
    },
    revoke({roadId, vehicleKey} = {}) {
      if (destroyed) return {ok:false, error:"종료된 임시 판단 저장소입니다."};
      if (!isText(roadId) || !isText(vehicleKey)) return {ok:false, error:"취소할 도로와 차량을 지정해 주세요."};
      roadId = roadId.trim(); vehicleKey = vehicleKey.trim();
      const time = now();
      expire(time);
      const current = [...records].reverse().find(record => sameTarget(record, roadId, vehicleKey));
      if (!current || current.status === "revoked") return {ok:true};
      const record = {...current, status:"revoked", reviewReason:null,
        revokedAt:Math.max(time, current.createdAt), updatedAt:Math.max(time, current.createdAt)};
      const next = records.map(old => old.id === current.id ? record : old);
      const result = persist(next);
      if (!result.ok) return result;
      records = next;
      armTimer();
      notify({type:"revoke", record:copy(record)});
      return {ok:true};
    },
    subscribe(listener) {
      if (typeof listener !== "function" || destroyed) return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    destroy() {
      destroyed = true; state = "destroyed";
      if (timer !== null) { cancel(timer); timer = null; }
      listeners.clear();
    },
  };
}
