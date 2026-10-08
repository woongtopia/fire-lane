"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  CONTEXT, POLICY, reviewerFor, evaluateReview, acceptsEvent, run,
} = require("../tools/dev_review_check.cjs");

const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const pr = (overrides = {}) => ({
  number: 42, state: "open", base: { ref: POLICY.base }, head: { sha: HEAD },
  user: { login: "wlsdnr052475" }, requested_reviewers: [], draft: false, ...overrides,
});
const review = (overrides = {}) => ({
  id: 10, user: { login: POLICY.primary }, state: "APPROVED", commit_id: HEAD, ...overrides,
});
const context = (overrides = {}) => ({
  eventName: "pull_request_target", ref: "refs/heads/dev", runId: 100,
  repo: { owner: "woongtopia", repo: "fire-lane" },
  payload: { action: "opened", pull_request: pr() }, ...overrides,
});

function harness({ pulls = [pr()], reviews = [review()], get, list, errorAt, postError } = {}) {
  const calls = { statuses: [], requests: [], gets: [], lists: [], warnings: [], infos: [] };
  const github = {
    rest: {
      pulls: {
        list: () => {}, listReviews: () => {},
        get: async (args) => {
          calls.gets.push(args);
          if (errorAt === "get") throw new Error("API unavailable");
          return { data: get ? await get(calls.gets.length, args) : pulls.find((p) => p.number === args.pull_number) };
        },
        requestReviewers: async (args) => { calls.requests.push(args); },
      },
      repos: {
        createCommitStatus: async (args) => {
          calls.statuses.push(args);
          if (postError) throw new Error("status unavailable");
        },
      },
    },
    paginate: async (endpoint, args) => {
      calls.lists.push(args);
      if (endpoint === github.rest.pulls.list) {
        if (errorAt === "list") throw new Error("PR list unavailable");
        return list ? list(calls.lists.filter((call) => call.state === "open").length) : pulls;
      }
      if (endpoint === github.rest.pulls.listReviews) {
        if (errorAt === "reviews") throw new Error("reviews unavailable");
        return typeof reviews === "function" ? reviews(args) : reviews;
      }
      throw new Error("Unexpected endpoint");
    },
  };
  const core = {
    warning: (message) => calls.warnings.push(message),
    info: (message) => calls.infos.push(message),
  };
  return { github, core, calls };
}

test("정책 정본의 일반 승인자와 본인 PR 대체 승인자를 따른다", () => {
  const configured = require("../.github/dev-review-policy.json");
  assert.equal(CONTEXT, configured.status_context);
  assert.equal(POLICY.base, configured.base_branch);
  assert.equal(reviewerFor("someone"), configured.primary_reviewer);
  assert.equal(reviewerFor(configured.primary_reviewer.toUpperCase()), configured.author_fallback_reviewer);
  const own = pr({ user: { login: POLICY.primary } });
  assert.equal(evaluateReview(own, [review()]).state, "failure");
  assert.equal(evaluateReview(own, [review({ user: { login: POLICY.alternate } })]).state, "success");
});

test("지정자 외 승인, 이전 커밋 승인, 초안, 누락된 리뷰는 통과하지 않는다", () => {
  assert.equal(evaluateReview(pr(), [review({ user: { login: POLICY.alternate } })]).state, "failure");
  assert.equal(evaluateReview(pr(), [review({ commit_id: NEXT })]).state, "failure");
  assert.equal(evaluateReview(pr({ draft: true }), [review()]).state, "failure");
  assert.equal(evaluateReview(pr(), []).state, "failure");
  assert.throws(() => evaluateReview(pr(), null));
  assert.throws(() => evaluateReview(pr({ user: null }), []));
});

test("단순 댓글은 승인을 유지하고 변경 요청·취소는 막으며 이후 재승인은 허용한다", () => {
  for (const state of ["COMMENTED", "PENDING"]) {
    assert.equal(evaluateReview(pr(), [review(), review({ id: 20, state })]).state, "success");
  }
  for (const state of ["CHANGES_REQUESTED", "DISMISSED", "UNKNOWN"]) {
    const newer = review({ id: 20, state });
    assert.equal(evaluateReview(pr(), [newer, review()]).state, "failure");
    assert.equal(evaluateReview(pr(), [newer, review({ id: 30 })]).state, "success");
  }
});

test("허용 이벤트만 실행하고 수동 실행은 dev ref만 허용한다", () => {
  assert.equal(acceptsEvent(context()), true);
  assert.equal(acceptsEvent(context({ eventName: "pull_request_review" })), false);
  assert.equal(acceptsEvent(context({ eventName: "workflow_dispatch", ref: "refs/heads/feat/change" })), false);
  assert.equal(acceptsEvent(context({ eventName: "workflow_dispatch" })), true);
  const signal = { name: POLICY.signalWorkflow, event: "pull_request_review", status: "completed" };
  assert.equal(acceptsEvent(context({ eventName: "workflow_run", payload: { workflow_run: signal } })), true);
  assert.equal(acceptsEvent(context({ eventName: "workflow_run", payload: { workflow_run: { ...signal, event: "push" } } })), false);
});

test("신뢰 workflow 호출은 현재 head에 pending 뒤 승인 결과를 기록한다", async () => {
  const h = harness();
  const result = await run({ ...h, context: context() });
  assert.equal(result[0].state, "success");
  assert.deepEqual(h.calls.statuses.map((s) => s.state), ["pending", "success"]);
  assert.ok(h.calls.statuses.every((s) => s.context === CONTEXT && s.sha === HEAD));
  assert.equal(h.calls.gets.length, 2);
  assert.equal(h.calls.requests.length, 0); // 이미 리뷰한 사람에게 반복 요청하지 않는다.
});

test("승인 요청은 opened에서 최초 한 번만 하고 초안·기존 요청·재실행을 보존한다", async () => {
  const h = harness({ reviews: [] });
  await run({ ...h, context: context() });
  assert.deepEqual(h.calls.requests[0].reviewers, [POLICY.primary]);
  for (const candidate of [pr({ draft: true }), pr({ requested_reviewers: [{ login: POLICY.primary }] })]) {
    const existing = harness({ pulls: [candidate], reviews: [] });
    await run({ ...existing, context: context() });
    assert.equal(existing.calls.requests.length, 0);
  }
  const repeated = harness({ reviews: [] });
  await run({ ...repeated, context: context({ payload: { action: "synchronize", pull_request: pr() } }) });
  assert.equal(repeated.calls.requests.length, 0);
});

test("review signal의 PR 목록이 없어도 현재 열린 dev PR을 API로 조회한다", async () => {
  const h = harness();
  const ctx = context({ eventName: "workflow_run", payload: { workflow_run: {
    name: POLICY.signalWorkflow, event: "pull_request_review", status: "completed", pull_requests: [],
  } } });
  await run({ ...h, context: ctx });
  assert.equal(h.calls.lists[0].state, "open");
  assert.equal(h.calls.lists[0].base, POLICY.base);
  assert.equal(h.calls.statuses.at(-1).state, "success");
  assert.equal(h.calls.requests.length, 0);
});

test("검사 도중 새 커밋이 생기면 이전 승인으로 새 head를 통과시키지 않는다", async () => {
  const h = harness({ get: (count) => count === 1 ? pr() : pr({ head: { sha: NEXT } }) });
  const result = await run({ ...h, context: context() });
  assert.equal(result[0].state, "failure");
  assert.equal(h.calls.statuses.at(-1).sha, NEXT);
  assert.equal(h.calls.statuses.some((s) => s.state === "success"), false);
});

test("닫힌 PR이나 dev가 아닌 PR은 성공 status를 쓰지 않는다", async () => {
  const h = harness({ pulls: [pr({ state: "closed" }), pr({ number: 43, base: { ref: "main" } })] });
  assert.deepEqual(await run({ ...h, context: context() }), []);
  assert.equal(h.calls.statuses.length, 0);
  const changed = harness({ get: () => pr({ state: "closed" }) });
  const result = await run({ ...changed, context: context() });
  assert.equal(result[0].state, "skipped");
  assert.equal(changed.calls.statuses.some((s) => s.state === "success"), false);
});

test("같은 SHA를 가진 다른 PR의 승인을 빌려 통과할 수 없다", async () => {
  const h = harness({ pulls: [pr(), pr({ number: 43, user: { login: POLICY.primary } })] });
  const result = await run({ ...h, context: context() });
  assert.ok(result.every((r) => r.state === "failure" && r.reason === "duplicate-head"));
  assert.equal(h.calls.statuses.some((s) => s.state === "success"), false);
});

test("목록 조회 뒤 두 PR의 head가 같아지면 다른 PR의 승인으로 성공을 덮어쓰지 않는다", async () => {
  const listed = [pr(), pr({ number: 43, head: { sha: NEXT } })];
  const current = listed.map((candidate) => ({ ...candidate, head: { sha: NEXT } }));
  const h = harness({
    pulls: listed,
    list: (count) => count === 1 ? listed : current,
    get: (_count, args) => current.find((candidate) => candidate.number === args.pull_number),
    reviews: (args) => args.pull_number === 43 ? [review({ commit_id: NEXT })] : [],
  });
  const result = await run({ ...h, context: context() });
  assert.equal(result[0].state, "failure");
  assert.equal(result[1].reason, "duplicate-head");
  assert.equal(h.calls.statuses.findLast((s) => s.sha === NEXT).state, "failure");
  assert.equal(h.calls.statuses.some((s) => s.state === "success"), false);
});

test("성공 전 현재 head 소유 목록을 확인하지 못하면 승인 대신 failure를 기록한다", async () => {
  for (const invalidResponse of [false, true]) {
    const h = harness({ list: (count) => {
      if (count === 1) return [pr()];
      if (invalidResponse) return null;
      throw new Error("PR list refresh unavailable");
    } });
    await assert.rejects(run({ ...h, context: context() }));
    assert.equal(h.calls.statuses.at(-1).state, "failure");
    assert.equal(h.calls.statuses.some((s) => s.state === "success"), false);
  }
});

test("중복 PR이 dev에서 다른 base로 이동한 edited에서도 남은 PR 상태를 갱신한다", async () => {
  const h = harness();
  const moved = pr({ number: 43, base: { ref: "main" } });
  const result = await run({ ...h, context: context({
    ref: "refs/heads/main", payload: { action: "edited", pull_request: moved },
  }) });
  assert.equal(result[0].state, "success");
  assert.ok(h.calls.lists.filter((call) => call.state === "open").every((call) => call.base === "dev"));
  assert.equal(h.calls.requests.length, 0);
});

test("목록·PR·리뷰 API 오류는 알려진 head에 failure를 남기고 실행도 실패한다", async () => {
  for (const errorAt of ["list", "get", "reviews"]) {
    const h = harness({ errorAt });
    await assert.rejects(run({ ...h, context: context() }));
    assert.equal(h.calls.statuses.at(-1).state, "failure");
    assert.equal(h.calls.statuses.at(-1).sha, HEAD);
    assert.equal(h.calls.statuses.some((s) => s.state === "success"), false);
  }
});

test("status 게시도 실패하면 성공으로 숨기지 않고 경고와 실행 실패를 남긴다", async () => {
  const h = harness({ postError: true });
  await assert.rejects(run({ ...h, context: context() }));
  assert.ok(h.calls.warnings.some((s) => s.includes("게시하지 못했습니다")));
});

test("한 PR의 API 오류가 다른 열린 PR의 상태 갱신을 막지 않는다", async () => {
  const h = harness({
    pulls: [pr(), pr({ number: 43, head: { sha: NEXT } })],
    get: (_count, args) => {
      if (args.pull_number === 42) throw new Error("one PR failed");
      return pr({ number: 43, head: { sha: NEXT } });
    },
    reviews: [review({ commit_id: NEXT })],
  });
  await assert.rejects(run({ ...h, context: context() }));
  assert.equal(h.calls.statuses.findLast((s) => s.sha === HEAD).state, "failure");
  assert.equal(h.calls.statuses.findLast((s) => s.sha === NEXT).state, "success");
});

test("workflow는 신뢰된 dev만 checkout하고 signal은 권한·checkout·산출물이 없다", () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, "..", ".github", "workflows", file), "utf8");
  const main = read("dev-review.yml");
  const signal = read("dev-review-signal.yml");
  assert.match(main, /pull_request_target:/);
  const targetTrigger = main.split("  pull_request_target:")[1].split("  workflow_run:")[0];
  assert.doesNotMatch(targetTrigger, /branches(?:-ignore)?:/);
  assert.match(targetTrigger, /types: \[[^\]]*closed[^\]]*edited[^\]]*\]/);
  assert.match(main, /workflow_run:\s*\n\s*workflows: \[Dev review signal\]/);
  assert.match(main, /ref: refs\/heads\/dev\s*\n\s*persist-credentials: false/);
  assert.match(main, /contents: read/);
  assert.match(main, /pull-requests: write/);
  assert.match(main, /statuses: write/);
  assert.match(main, /cancel-in-progress: false/);
  assert.match(main, /await run\(\{ github, context, core \}\)/);
  assert.match(main, /event_name != 'workflow_dispatch' \|\| github.ref == 'refs\/heads\/dev'/);
  assert.equal((main.match(/actions\/checkout@/g) || []).length, 1);
  assert.doesNotMatch(main, /pull_request\.head|download-artifact|upload-artifact|secrets\./);
  assert.match(signal, /pull_request_review:/);
  assert.match(signal, /types: \[submitted, dismissed, edited\]/);
  assert.match(signal, /permissions: \{\}/);
  assert.doesNotMatch(signal, /uses:|write|checkout@|artifact@/);
  for (const action of main.matchAll(/uses: ([^\s]+)@(\S+)/g)) {
    assert.match(action[2], /^[a-f0-9]{40}$/);
  }
});
