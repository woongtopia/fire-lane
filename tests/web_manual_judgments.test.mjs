import assert from "node:assert/strict";
import test from "node:test";
import {createManualJudgments, MANUAL_JUDGMENTS_STORAGE_KEY} from "../web/js/demo/manual-judgments.js";

// 시연용 합성 판단만 사용한다. 실제 도로 통행 검증 자료가 아니다.
function memoryStorage() {
  const values = new Map();
  return {getItem:key => values.get(key) ?? null, setItem:(key, value) => values.set(key, value),
    removeItem:key => values.delete(key), values};
}
function clock(start = 1000) {
  let time = start, nextId = 0;
  const tasks = new Map();
  return {
    now:() => time,
    schedule:(callback, delay) => { const id = ++nextId; tasks.set(id, {callback, due:time + delay}); return id; },
    cancel:id => tasks.delete(id),
    advance:milliseconds => {
      time += milliseconds;
      for (const [id, task] of [...tasks]) {
        if (task.due <= time) { tasks.delete(id); task.callback(); }
      }
    },
    tasks,
  };
}
const input = extra => ({roadId:"test-road", vehicleKey:"test-vehicle-2m", evidenceVersion:"test-photo-v1",
  photoUrl:"/test-fixtures/alley.jpg", decision:"impassable", reason:"합성 시험 장애물", scope:"사진에 보이는 입구",
  expiresAt:5000, ...extra});
const query = extra => ({roadId:"test-road", vehicleKey:"test-vehicle-2m", evidenceVersion:"test-photo-v1", ...extra});
function fixture() {
  const time = clock(), storage = memoryStorage();
  return {time, storage, store:createManualJudgments({storage, ...time})};
}

test("same evidence restores in a reload and other vehicles or roads never reuse a judgment", () => {
  const {store, storage, time} = fixture();
  const result = store.save(input());
  assert.equal(result.ok, true);
  assert.equal(result.record.actor, "local-session");
  assert.equal(store.get(query()).decision, "impassable");
  assert.equal(store.get(query({vehicleKey:"different-vehicle"})), null);
  assert.equal(store.get(query({roadId:"other-road"})), null);
  store.destroy();
  const reloaded = createManualJudgments({storage, ...time});
  assert.equal(reloaded.get(query()).id, result.record.id);
  assert.equal(reloaded.status, "ready");
  reloaded.destroy();
});

test("replacement and revocation keep history without reviving an earlier judgment", () => {
  const {store, storage, time} = fixture();
  store.save(input());
  time.advance(1);
  store.save(input({decision:"passable", reason:"다시 확인함"}));
  assert.equal(store.get(query()).decision, "passable");
  assert.deepEqual(store.list().map(record => record.status), ["active", "superseded"]);
  assert.deepEqual(store.revoke(query()), {ok:true});
  assert.equal(store.get(query()), null);
  assert.deepEqual(store.list().map(record => record.status), ["revoked", "superseded"]);
  assert.equal(store.list()[0].revokedAt, 1001);
  store.destroy();
  const reloaded = createManualJudgments({storage, ...time});
  assert.equal(reloaded.get(query()), null);
  reloaded.destroy();
});

test("evidence invalidation persists even when the older photo version returns", () => {
  const {store, storage, time} = fixture();
  store.save(input());
  const events = [];
  store.subscribe(event => events.push(event.type));
  assert.equal(store.get(query({evidenceVersion:"test-photo-v2"})), null);
  assert.equal(store.get(query()), null);
  assert.equal(store.list()[0].reviewReason, "evidence_changed");
  assert.deepEqual(events, ["invalidate"]);
  store.destroy();
  const reloaded = createManualJudgments({storage, ...time});
  assert.equal(reloaded.get(query()), null);
  assert.equal(reloaded.list()[0].status, "needs_review");
  reloaded.destroy();
});

test("expiry notifies without a read, and elapsed records cannot be restored", () => {
  const {store, storage, time} = fixture();
  store.save(input({expiresAt:2000}));
  const events = [];
  const unsubscribe = store.subscribe(event => events.push(event.type));
  time.advance(999);
  assert.equal(store.get(query()).status, "active");
  time.advance(1);
  assert.deepEqual(events, ["expire"]);
  assert.equal(store.get(query()), null);
  assert.equal(store.list()[0].reviewReason, "expired");
  assert.equal(time.tasks.size, 0);
  unsubscribe();
  store.destroy();
  const reloaded = createManualJudgments({storage, ...time});
  assert.equal(reloaded.get(query()), null);
  reloaded.destroy();
});

test("records that expired while the page was closed are invalidated on load", () => {
  const {store, storage, time} = fixture();
  store.save(input({expiresAt:2000}));
  store.destroy();
  time.advance(1000);
  const reloaded = createManualJudgments({storage, ...time});
  assert.equal(reloaded.get(query()), null);
  assert.equal(reloaded.list()[0].status, "needs_review");
  reloaded.destroy();
});

test("explicit session judgments have no invented expiry and survive reload only in the same storage", () => {
  const {store, storage, time} = fixture();
  const saved = store.save(input({validity:"session", expiresAt:null}));
  assert.equal(saved.ok, true);
  assert.equal(saved.record.validity, "session");
  assert.equal(saved.record.expiresAt, null);
  assert.equal(time.tasks.size, 0, "세션 판단에 시각 만료 타이머를 만들지 않는다");
  time.advance(365 * 24 * 60 * 60 * 1000);
  assert.equal(store.get(query()).id, saved.record.id);
  store.destroy();
  const reloaded = createManualJudgments({storage, ...time});
  assert.equal(reloaded.get(query()).id, saved.record.id);
  assert.equal(time.tasks.size, 0);
  reloaded.destroy();
  const newSession = createManualJudgments({storage:memoryStorage(), ...time});
  assert.equal(newSession.get(query()), null, "새 탭 세션에는 이전 저장소 기록이 없다");
  newSession.destroy();
});

test("session and deadline decisions replace each other without weakening deadline expiry", () => {
  const {store, time} = fixture();
  store.save(input({expiresAt:2000}));
  assert.equal(time.tasks.size, 1);
  store.save(input({validity:"session", expiresAt:null}));
  assert.equal(time.tasks.size, 0, "같은 대상의 명시 기한을 세션 판단으로 대체하면 기존 타이머를 취소한다");
  store.save(input({roadId:"other-road", expiresAt:2000}));
  assert.equal(time.tasks.size, 1);
  time.advance(1000);
  assert.equal(store.get(query()).validity, "session");
  assert.equal(store.get(query({roadId:"other-road"})), null);
  store.save(input({expiresAt:3000}));
  assert.equal(store.get(query()).validity, "deadline", "기존 save는 명시 기한 동작을 유지한다");
  time.advance(1000);
  assert.equal(store.get(query()), null);
  assert.equal(store.list()[0].reviewReason, "expired");
  store.destroy();
});

test("session decisions retain revocation, evidence invalidation and failure-before-apply behavior", () => {
  const {store, storage, time} = fixture();
  const saved = store.save(input({validity:"session", expiresAt:null}));
  const setItem = storage.setItem;
  storage.setItem = () => { throw new Error("quota exceeded"); };
  assert.equal(store.save(input({validity:"session", expiresAt:null, decision:"passable"})).ok, false);
  assert.equal(store.revoke(query()).ok, false);
  assert.equal(store.get(query()).id, saved.record.id);
  storage.setItem = setItem;
  assert.equal(store.get(query({evidenceVersion:"changed"})), null);
  assert.equal(store.list()[0].reviewReason, "evidence_changed");
  store.destroy();
  const reloaded = createManualJudgments({storage, ...time});
  assert.equal(reloaded.get(query()), null, "근거를 되돌려도 이전 세션 판단을 살리지 않는다");
  assert.equal(reloaded.save(input({validity:"session", expiresAt:null})).ok, true);
  assert.equal(reloaded.revoke(query()).ok, true);
  assert.equal(reloaded.get(query()), null);
  reloaded.destroy();
});

test("v1 records restore only as validated deadlines and become v2 on the next write", () => {
  const {store, storage, time} = fixture();
  const saved = store.save(input()).record;
  const {validity:ignored, ...legacy} = saved;
  assert.equal(ignored, "deadline");
  store.destroy();
  storage.setItem(MANUAL_JUDGMENTS_STORAGE_KEY, JSON.stringify({schemaVersion:1, records:[legacy]}));
  const reloaded = createManualJudgments({storage, ...time});
  assert.equal(reloaded.status, "ready");
  assert.deepEqual(reloaded.get(query()), saved);
  assert.equal(reloaded.save(input({roadId:"session-road", validity:"session", expiresAt:null})).ok, true);
  const upgraded = JSON.parse(storage.getItem(MANUAL_JUDGMENTS_STORAGE_KEY));
  assert.equal(upgraded.schemaVersion, 2);
  assert.equal(upgraded.records[0].validity, "deadline");
  assert.equal(upgraded.records[0].expiresAt, legacy.expiresAt);
  reloaded.destroy();
  for (const expiresAt of [null, undefined, "5000"]) {
    storage.setItem(MANUAL_JUDGMENTS_STORAGE_KEY,
      JSON.stringify({schemaVersion:1, records:[{...legacy, expiresAt}]}));
    const corrupt = createManualJudgments({storage, ...time});
    assert.equal(corrupt.status, "corrupt", "잘못된 v1 기한을 세션 판단으로 바꾸지 않는다");
    assert.equal(corrupt.get(query()), null);
    corrupt.destroy();
  }
});

test("invalid fields and nonfuture or coerced expiry values never replace an applied judgment", () => {
  const {store} = fixture();
  const initial = store.save(input()).record;
  assert.equal(store.save({}).ok, false);
  const cases = [null, {decision:"unknown"}, {decision:true}, {reason:null}, {scope:""}, {photoUrl:null},
    {vehicleKey:2}, {roadId:false}, {evidenceVersion:{}}, {expiresAt:1000}, {expiresAt:999},
    {expiresAt:"5000"}, {expiresAt:Infinity}, {expiresAt:NaN}, {expiresAt:null},
    {validity:"unknown"}, {validity:null}, {validity:"session", expiresAt:5000},
    {validity:"session", expiresAt:undefined}];
  for (const invalid of cases) {
    assert.equal(store.save(invalid === null ? null : input(invalid)).ok, false, JSON.stringify(invalid));
    assert.equal(store.get(query()).id, initial.id);
  }
  assert.equal(store.list().length, 1);
  store.destroy();
});

test("optional reasons normalize before persistence while restored records still require a reason",()=>{
  const {store,storage}=fixture();
  for(const reason of [undefined,""," \n "]){
    const result=store.save(input({reason}));
    assert.equal(result.ok,true);assert.equal(result.record.reason,"관제자 확인");
  }
  const reloaded=createManualJudgments({storage,now:()=>1000,schedule:()=>1,cancel:()=>{}});
  assert.equal(reloaded.status,"ready");
  assert.equal(reloaded.get(query()).reason,"관제자 확인");
  reloaded.destroy();store.destroy();
});

test("failed saves and revocations preserve the previous applied decision", () => {
  const {store, storage} = fixture();
  const initial = store.save(input()).record;
  storage.setItem = () => { throw new Error("quota exceeded"); };
  assert.equal(store.save(input({decision:"passable"})).ok, false);
  assert.equal(store.status, "write_error");
  assert.ok(store.error);
  assert.equal(store.get(query()).id, initial.id);
  assert.equal(store.revoke(query()).ok, false);
  assert.equal(store.get(query()).id, initial.id);
  assert.equal(store.list().length, 1);
  store.destroy();
});

test("expiry and changed evidence stop applying even if writing their status fails", () => {
  for (const cause of ["expiry", "evidence"]) {
    const {store, storage, time} = fixture();
    store.save(input({expiresAt:2000}));
    storage.setItem = () => { throw new Error("blocked storage"); };
    if (cause === "expiry") time.advance(1000);
    else store.get(query({evidenceVersion:"changed"}));
    assert.equal(store.get(query()), null);
    assert.equal(store.list()[0].status, "needs_review");
    assert.equal(store.status, "write_error");
    store.destroy();
  }
});

test("failed invalidation discards only this module's restore history before another store loads", () => {
  for (const mode of ["quota", "write_blocked"]) {
    const {store, storage, time} = fixture();
    store.save(input({decision:"passable"}));
    store.save(input({roadId:"other-road", decision:"passable"}));
    storage.setItem("unrelated-session-data", "keep");
    const previous = storage.getItem(MANUAL_JUDGMENTS_STORAGE_KEY), setItem = storage.setItem;
    storage.setItem = (key, value) => {
      if (mode === "write_blocked" || value.length > previous.length)
        throw new DOMException("storage full", "QuotaExceededError");
      setItem(key, value);
    };
    assert.equal(store.get(query({evidenceVersion:"changed"})), null);
    assert.equal(store.get(query()), null);
    assert.equal(store.list().find(record => record.roadId === "test-road").status, "needs_review");
    assert.equal(store.get(query({roadId:"other-road"})).decision, "passable",
      "현재 화면의 다른 판단과 무효화 이력은 메모리에 남는다");
    assert.equal(store.status, "write_error");
    assert.match(store.error, /모든 임시 판단.*복원 기록.*삭제/);
    assert.equal(storage.getItem(MANUAL_JUDGMENTS_STORAGE_KEY), null);
    assert.equal(storage.getItem("unrelated-session-data"), "keep");
    store.destroy();
    storage.setItem = setItem;
    const reloaded = createManualJudgments({storage, ...time});
    assert.equal(reloaded.get(query()), null);
    assert.equal(reloaded.get(query({roadId:"other-road"})), null);
    assert.deepEqual(reloaded.list(), []);
    assert.equal(reloaded.save(input({decision:"passable"})).ok, true,
      "사용자가 다시 확인하고 저장한 판단은 정상 적용한다");
    reloaded.destroy();
  }
});

test("failed removal replaces a stale active record with an empty restore history when writing fits", () => {
  const {store, storage, time} = fixture();
  store.save(input({decision:"passable"}));
  const limit = storage.getItem(MANUAL_JUDGMENTS_STORAGE_KEY).length, setItem = storage.setItem;
  storage.removeItem = () => { throw new DOMException("cannot remove", "SecurityError"); };
  storage.setItem = (key, value) => {
    if (value.length > limit) throw new DOMException("storage full", "QuotaExceededError");
    setItem(key, value);
  };
  assert.equal(store.get(query({evidenceVersion:"changed"})), null);
  assert.match(store.error, /복원 기록을 삭제/);
  store.destroy();
  const reloaded = createManualJudgments({storage, ...time});
  assert.equal(reloaded.status, "ready");
  assert.equal(reloaded.get(query()), null);
  reloaded.destroy();
});

test("blocked writes and deletion never report durable invalidation and retain the in-memory block", () => {
  const {store, storage} = fixture();
  store.save(input({decision:"passable"}));
  const before = storage.getItem(MANUAL_JUDGMENTS_STORAGE_KEY), setItem = storage.setItem;
  storage.removeItem = storage.setItem = () => { throw new DOMException("blocked storage", "SecurityError"); };
  assert.equal(store.get(query({evidenceVersion:"changed"})), null);
  assert.equal(store.get(query()), null);
  assert.equal(store.list()[0].status, "needs_review");
  assert.equal(storage.getItem(MANUAL_JUDGMENTS_STORAGE_KEY), before);
  assert.equal(store.status, "write_error");
  assert.match(store.error, /삭제가 모두 실패.*새로고침하지 말고.*탭을 닫아/);
  storage.setItem = setItem;
  assert.equal(store.save(input({roadId:"other-road"})).ok, true,
    "저장 권한이 복구된 뒤 새로 저장하면 메모리의 무효화 이력도 함께 반영한다");
  assert.equal(JSON.parse(storage.getItem(MANUAL_JUDGMENTS_STORAGE_KEY)).records[0].status, "needs_review");
  store.destroy();
});

test("malformed, old-schema, wrongly typed or ambiguous stored records are never applied", () => {
  const {store, storage, time} = fixture();
  store.save(input());
  const valid = JSON.parse(storage.getItem(MANUAL_JUDGMENTS_STORAGE_KEY));
  store.destroy();
  const bad = record => JSON.stringify({...valid, records:[{...valid.records[0], ...record}]});
  for (const raw of ["not JSON", "null", "[]", JSON.stringify({...valid, schemaVersion:0}),
    JSON.stringify({...valid, records:{}}), bad({expiresAt:"5000"}), bad({status:"made_up"}),
    bad({actor:"authenticated-admin"}), bad({reason:" "}), bad({reviewReason:"expired"}),
    bad({validity:undefined}), bad({validity:"unknown"}), bad({validity:"session"}),
    bad({validity:"session", expiresAt:null, status:"needs_review", reviewReason:"expired"}),
    bad({status:"revoked", revokedAt:null}), bad({unexpected:true}),
    JSON.stringify({...valid, records:[valid.records[0], {...valid.records[0], id:"other-id"}]})]) {
    storage.setItem(MANUAL_JUDGMENTS_STORAGE_KEY, raw);
    const reloaded = createManualJudgments({storage, ...time});
    assert.equal(reloaded.status, "corrupt", raw);
    assert.ok(reloaded.error);
    assert.equal(reloaded.get(query()), null);
    assert.deepEqual(reloaded.list(), []);
    reloaded.destroy();
  }
});

test("unreadable storage reports an error and returned records cannot mutate the store", () => {
  const time = clock();
  const unavailable = createManualJudgments({storage:{getItem() { throw new Error("blocked"); }}, ...time});
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.save(input()).ok, false);
  unavailable.destroy();
  const {store} = fixture();
  const result = store.save(input());
  result.record.decision = "passable";
  store.get(query()).decision = "passable";
  store.list()[0].decision = "passable";
  assert.equal(store.get(query()).decision, "impassable");
  store.destroy();
});

test("destroy cancels expiry callbacks and rejects later mutations", () => {
  const {store, time} = fixture();
  store.save(input());
  let count = 0;
  store.subscribe(() => count++);
  assert.equal(time.tasks.size, 1);
  store.destroy();
  assert.equal(time.tasks.size, 0);
  time.advance(10000);
  assert.equal(count, 0);
  assert.equal(store.save(input()).ok, false);
  assert.equal(store.revoke(query()).ok, false);
  assert.equal(store.get(query()), null);
});
