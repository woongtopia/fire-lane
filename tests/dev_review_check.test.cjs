"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  CONTEXT, POLICY, readOwnership, parseImpact, parseDocumentChange, changedPaths, reviewersForImpact,
  evaluateReview: evaluate, inspectPull, acceptsEvent, run,
} = require("../tools/dev_review_check.cjs");

const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const BASE = "c".repeat(40);
const REPO = "woongtopia/fire-lane";
const OTHER = "gayeoniii";
const JIHYE = "marscoolcat";
const OWNERS = `* @diyon13
/tools/infra.cjs @diyon13
/tools/moved.py @diyon13
/roi/ @gayeoniii
/nav/ @marscoolcat
/scene3d/ @wlsdnr052475
/src/contracts/ @diyon13 @gayeoniii @marscoolcat @wlsdnr052475
`;
const KNOWN = ["@diyon13", "@gayeoniii", "@marscoolcat", "@wlsdnr052475"];
const IMPACT_NONE = "영향 담당자: 없음\n영향 근거: 인프라 내부 정리이며 공통 계약과 외부 동작은 그대로다.";
const evaluateReview = (candidate, reviews, reviewers = [POLICY.primary]) => evaluate(candidate, reviews, reviewers);
const pr = (overrides = {}) => ({
  number: 42, state: "open", base: { ref: POLICY.base, sha: BASE }, head: { sha: HEAD },
  body: IMPACT_NONE, changed_files: 1,
  user: { login: "wlsdnr052475" }, requested_reviewers: [], draft: false, ...overrides,
});
const ownPr = (overrides = {}) => pr({ user: { login: POLICY.primary }, body: IMPACT_NONE, ...overrides });
const review = (overrides = {}) => ({
  id: 10, user: { login: POLICY.primary }, state: "APPROVED", commit_id: HEAD, ...overrides,
});
const context = (overrides = {}) => ({
  eventName: "workflow_run", ref: "refs/heads/dev", runId: 100,
  repo: { owner: "woongtopia", repo: "fire-lane" },
  payload: { action: "requested", workflow_run: {
    name: "검사", path: ".github/workflows/contract.yml", event: "pull_request",
    repository: { full_name: REPO }, head_sha: HEAD, pull_requests: [pr()],
  } }, ...overrides,
});

const checksRun = (action, event, overrides = {}) => context({
  eventName: "workflow_run", payload: { action, workflow_run: {
    ...context().payload.workflow_run, event, ...overrides,
  } },
});

function harness({ pulls = [pr()], reviews = [review()], timeline = [], byHead = [], get, list, errorAt, postError,
  files = [{ filename: "tools/infra.cjs", status: "modified" }], codeowners = OWNERS } = {}) {
  const calls = { statuses: [], requests: [], gets: [], lists: [], contents: [], warnings: [], infos: [] };
  const github = {
    rest: {
      issues: { listEventsForTimeline: () => {} },
      pulls: {
        list: async (args) => {
          calls.lists.push(args);
          if (errorAt === "byHead") throw new Error("fork lookup unavailable");
          return { data: byHead };
        },
        listReviews: () => {}, listFiles: () => {},
        get: async (args) => {
          calls.gets.push(args);
          if (errorAt === "get") throw new Error("API unavailable");
          return { data: get ? await get(calls.gets.length, args) : pulls.find((p) => p.number === args.pull_number) };
        },
        requestReviewers: async (args) => { calls.requests.push(args); },
      },
      repos: {
        getContent: async (args) => {
          calls.contents.push(args);
          if (errorAt === "codeowners") throw new Error("CODEOWNERS unavailable");
          return { data: { type: "file", encoding: "base64", size: codeowners.length,
            content: Buffer.from(codeowners).toString("base64") } };
        },
        createCommitStatus: async (args) => {
          calls.statuses.push(args);
          if (postError) throw new Error("status unavailable");
        },
      },
    },
    paginate: async (endpoint, args) => {
      calls.lists.push(args);
      if (endpoint === github.rest.issues.listEventsForTimeline) {
        if (errorAt === "timeline") throw new Error("timeline unavailable");
        return timeline;
      }
      if (endpoint === github.rest.pulls.list) {
        if (errorAt === "list") throw new Error("PR list unavailable");
        return list ? list(calls.lists.filter((call) => call.state === "open").length) : pulls;
      }
      if (endpoint === github.rest.pulls.listReviews) {
        if (errorAt === "reviews") throw new Error("reviews unavailable");
        return typeof reviews === "function" ? reviews(args) : reviews;
      }
      if (endpoint === github.rest.pulls.listFiles) {
        if (errorAt === "files") throw new Error("files unavailable");
        return typeof files === "function" ? files(args) : files;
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

test("정책 정본은 재웅 PR의 승인자를 지혜로, 나머지 PR의 승인자를 재웅으로 지정한다", () => {
  const configured = require("../.github/dev-review-policy.json");
  assert.equal(CONTEXT, configured.status_context);
  assert.equal(POLICY.base, configured.base_branch);
  assert.equal(POLICY.primary, configured.primary_reviewer);
  assert.equal(POLICY.primaryAuthorReviewer, configured.primary_author_reviewer);
  assert.equal(POLICY.primary, "diyon13");
  assert.equal(POLICY.primaryAuthorReviewer, JIHYE);
  assert.equal(Object.hasOwn(configured, "author_fallback_reviewer"), false);
  assert.throws(() => evaluate(pr(), [review()]));
  assert.throws(() => evaluate(ownPr(), [], []), /지정 승인자/);
});

test("지정자 외 승인, 이전 커밋 승인, 초안, 누락된 리뷰는 통과하지 않는다", () => {
  assert.equal(evaluateReview(pr(), [review({ user: { login: OTHER } })]).state, "failure");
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

test("재웅의 독립 작업도 지혜 승인이 필요하며 다른 사람의 독립 작업은 재웅 승인 대상이다", async () => {
  const own = ownPr();
  const h = harness({ pulls: [own], reviews: [] });
  const result = await inspectPull({ ...h, repo: context().repo, pr: own });
  assert.equal(result.state, "failure");
  assert.deepEqual(result.reviewers, [JIHYE]);
  assert.equal(evaluateReview(own, [review({ user: { login: JIHYE } })], result.reviewers).state, "success");
  assert.equal(h.calls.statuses.length, 0); // 읽기 전용 검사
  assert.equal(h.calls.requests.length, 0);
  assert.equal(h.calls.contents[0].ref, BASE);
  assert.equal(h.calls.contents[0].path, ".github/CODEOWNERS");
  const ordinary = harness({ reviews: [review({ user: { login: OTHER } })] });
  const denied = await inspectPull({ ...ordinary, repo: context().repo, pr: pr({ body: IMPACT_NONE }) });
  assert.deepEqual(denied.reviewers, [POLICY.primary]);
  assert.equal(denied.state, "failure");
  assert.equal(ordinary.calls.contents.length, 1);
  for (const [author, filename] of [
    ["gayeoniii", "roi/result.py"], ["marscoolcat", "nav/route.js"], ["wlsdnr052475", "scene3d/editor.js"],
  ]) {
    const candidate = pr({ user: { login: author } });
    const ownHarness = harness({ pulls: [candidate], files: [{ filename }], reviews: [] });
    const ownResult = await inspectPull({ ...ownHarness, repo: context().repo, pr: candidate });
    assert.equal(ownResult.state, "failure");
    assert.deepEqual(ownResult.reviewers, [POLICY.primary]);
    assert.equal(evaluateReview(candidate, [review()], ownResult.reviewers).state, "success");
  }
});

test("재웅 PR은 다른 파트 영향이 있어도 지혜의 최신 승인 하나로 판단한다", async () => {
  const candidate = ownPr({ body: "영향 담당자: @marscoolcat\n영향 근거: ROI 수정이 내비 API에도 영향을 준다." });
  const h = harness({ pulls: [candidate], files: [{ filename: "roi/result.py", status: "modified" }],
    reviews: [review({ user: { login: "gayeoniii" } })] });
  const result = await inspectPull({ ...h, repo: context().repo, pr: candidate });
  assert.deepEqual(result.reviewers, [JIHYE]);
  assert.deepEqual(result.missing, [JIHYE]);
  assert.equal(result.state, "failure");
  const approved = review({ user: { login: JIHYE } });
  assert.equal(evaluateReview(candidate, [approved], result.reviewers).state, "success");
  assert.equal(evaluateReview(candidate, [{ ...approved, commit_id: NEXT }], result.reviewers).state, "failure");
  assert.equal(evaluateReview(candidate, [review()], result.reviewers).state, "failure");
});

test("다른 사람의 PR은 다른 파트·계약 영향이 있어도 재웅 승인 하나로 판단한다", async () => {
  // #279처럼 공동 담당 경로(src·data·web·tools·tests·docs)와 영향 선언이 섞인 실제 CODEOWNERS 범위.
  const paths = [
    "src/firelane/seg/vehicle.py", "data/field/parking_presence_pilot_20261013/survey_plan.json",
    "web/index.html", "tools/parking_observation_view.py", "tests/test_parking_presence.py",
    "docs/DECISIONS.md", ".github/workflows/contract.yml",
  ];
  const candidate = pr({ user: { login: "marscoolcat" }, body:
    "영향 담당자: @gayeoniii, @diyon13, @wlsdnr052475\n영향 근거: 차량 비용과 공동 화면을 바꾼다.\n공용 문서 변경: 정책·설계" });
  assert.deepEqual(reviewersForImpact(candidate, paths, readOwnership(paths)), ["diyon13"]);
  const contract = [...paths, "src/contracts/cctv.py"];
  assert.deepEqual(reviewersForImpact(candidate, contract, readOwnership(contract)), ["diyon13"]);
  assert.equal(evaluateReview(candidate, [review()], ["diyon13"]).state, "success");
  assert.equal(evaluateReview(candidate, [review({ user: { login: "gayeoniii" } })], ["diyon13"]).state, "failure");
  // 재웅 판단으로 모아도 다른 사람이 남긴 수정 요청은 계속 막는다.
  const requested = review({ id: 5, user: { login: "gayeoniii" }, state: "CHANGES_REQUESTED" });
  assert.equal(evaluateReview(candidate, [requested, review({ id: 20 })], ["diyon13"]).state, "failure");
  const affected = pr({ user: { login: "marscoolcat" }, changed_files: 3, body: IMPACT_NONE });
  const h = harness({ pulls: [affected], reviews: [],
    files: [{ filename: "nav/route.js" }, { filename: "roi/result.py" }, { filename: "scene3d/editor.js" }] });
  const result = await inspectPull({ ...h, repo: context().repo, pr: affected });
  assert.deepEqual(result.reviewers, ["diyon13"]);
  assert.deepEqual(result.missing, ["diyon13"]);
});

test("재웅 PR의 공유 계약도 지혜 승인 하나이며 영향 없음 선언도 경로 검증을 통과해야 한다", () => {
  const paths = ["src/contracts/new.json"];
  const owners = readOwnership(paths, OWNERS);
  const reviewers = reviewersForImpact(ownPr(), paths, owners);
  assert.deepEqual(reviewers, [JIHYE]);
  assert.equal(evaluateReview(ownPr(), [review({ user: { login: "gayeoniii" } })], reviewers).state, "failure");
  assert.equal(evaluateReview(ownPr(), [review({ user: { login: JIHYE } })], reviewers).state, "success");
  assert.throws(() => reviewersForImpact(ownPr(), paths,
    readOwnership(paths, OWNERS.replace("/src/contracts/ @diyon13 @gayeoniii @marscoolcat @wlsdnr052475", "/src/contracts/ @diyon13"))), /승인 범위/);
});

test("공용 의존성의 경로 검증 예외는 작성자별 지정 승인을 면제하거나 추가하지 않는다", () => {
  const paths = ["pyproject.toml", "uv.lock", "web/js/package.json"];
  const source = OWNERS + "\n/pyproject.toml " + KNOWN.join(" ") + "\n/uv.lock " + KNOWN.join(" ");
  assert.deepEqual(reviewersForImpact(ownPr(), paths, readOwnership(paths, source)), [JIHYE]);
  for (const author of ["gayeoniii", "marscoolcat", "wlsdnr052475"]) {
    const candidate = pr({ user: { login: author } });
    assert.deepEqual(reviewersForImpact(candidate, paths, readOwnership(paths, source)), [POLICY.primary]);
  }
  const coupled = ownPr({ body: "영향 담당자: @gayeoniii\n영향 근거: 라이브러리와 ROI 입출력을 함께 바꾼다." });
  assert.deepEqual(reviewersForImpact(coupled, paths, readOwnership(paths, source)), [JIHYE]);
  const outsider = pr({ user: { login: "external-contributor" } });
  assert.ok(reviewersForImpact(outsider, paths, readOwnership(paths, source)).includes("diyon13"));
});

test("Markdown 문서 정리는 경로 검증 예외만 적용하고 정책·설계와 HTML·계약도 지정 승인을 요구한다", () => {
  const source = OWNERS + "\n/docs/ @diyon13 @wlsdnr052475\n/outputs/ @diyon13 @wlsdnr052475"
    + "\n/AGENTS.md @diyon13 @wlsdnr052475\n/.github/ @diyon13 @wlsdnr052475";
  const candidate = ownPr({ body: `${IMPACT_NONE}\n공용 문서 변경: 정리` });
  const docs = ["docs/PLAN.md", "outputs/README.md", "README.md"];
  assert.deepEqual(reviewersForImpact(candidate, docs, readOwnership(docs, source)), [JIHYE]);
  const policy = { ...candidate, body: `${IMPACT_NONE}\n공용 문서 변경: 정책·설계` };
  assert.deepEqual(reviewersForImpact(policy, ["docs/PLAN.md"], readOwnership(["docs/PLAN.md"], source)),
    [JIHYE]);
  for (const filename of ["docs/active.html", "AGENTS.md", ".github/dev-review-policy.json", "roi/code.py"]) {
    assert.ok(reviewersForImpact(candidate, [filename], readOwnership([filename], source)).length > 0);
  }
  const contract = ["src/contracts/example.md"];
  assert.deepEqual(reviewersForImpact(candidate, contract, readOwnership(contract, source)),
    [JIHYE]);
  assert.deepEqual(reviewersForImpact(candidate, ["docs/new.md"], readOwnership(["docs/new.md"], OWNERS)), [JIHYE]);
  for (const filename of ["docs/new.html", "AGENTS.md", "unclassified/new.py"]) {
    assert.throws(() => reviewersForImpact(candidate, [filename], readOwnership([filename], OWNERS)), /명시적인 담당 범위/);
  }
  // 다른 작성자는 정리 선언이어도 재웅 승인 대상이다.
  const other = pr({ user: { login: "marscoolcat" }, body: `${IMPACT_NONE}\n공용 문서 변경: 정리` });
  assert.deepEqual(reviewersForImpact(other, docs, readOwnership(docs, source)), [POLICY.primary]);
  assert.throws(() => reviewersForImpact({ ...candidate, body: `${IMPACT_NONE}\n공용 문서 변경: 없음` },
    docs, readOwnership(docs, source)), /문서가 변경/);
  assert.equal(parseDocumentChange(IMPACT_NONE), "정책·설계");
  for (const body of ["공용 문서 변경: 임의", "공용 문서 변경: 정리\n공용 문서 변경: 정리"]) {
    assert.throws(() => parseDocumentChange(body));
  }
});

test("지혜 승인이 있어도 기본 * 담당만 있는 재웅의 미분류 경로를 통과시키지 않는다", () => {
  const paths = ["unclassified/new.py"];
  assert.throws(() => reviewersForImpact(ownPr(), paths, readOwnership(paths, OWNERS)), /명시적인 담당 범위/);
  assert.deepEqual(reviewersForImpact(pr(), paths, readOwnership(paths, OWNERS)), ["diyon13"]);
});

test("자기 승인으로 대신하지 않으며 지혜가 승인해도 다른 사람의 수정 요청은 새 커밋 뒤까지 남는다", () => {
  assert.throws(() => evaluate(ownPr(), [review()], ["diyon13"]), /자기 PR/);
  const candidate = ownPr({ head: { sha: NEXT } });
  const jihye = review({ id: 40, user: { login: JIHYE }, commit_id: NEXT });
  const check = reviews => evaluate(candidate, [jihye, ...reviews], [JIHYE]);
  const requested = review({ user: { login: OTHER }, state: "CHANGES_REQUESTED" });
  assert.equal(check([requested]).state, "failure");
  assert.equal(check([requested, review({ id: 20, user: { login: OTHER }, commit_id: HEAD })]).state, "failure");
  assert.equal(check([requested, review({ id: 20, user: { login: OTHER }, state: "COMMENTED" })]).state, "failure");
  assert.equal(check([requested, review({ id: 20, user: { login: OTHER }, commit_id: NEXT })]).state, "success");
  // GitHub는 해제된 원래 수정 요청의 상태를 변경하며 별도 해제 리뷰를 추가하지 않는다.
  assert.equal(check([{ ...requested, state: "DISMISSED" }]).state, "success");
  const dismissedApproval = review({ id: 20, user: { login: OTHER }, state: "DISMISSED", commit_id: HEAD });
  assert.equal(check([requested, dismissedApproval]).state, "failure");
  assert.equal(check([{ ...requested, state: "DISMISSED" },
    { ...requested, id: 30 }]).state, "failure");
});

test("모든 작성자가 실제 영향 선언을 해야 하며 팀원이라는 이유로 빈 본문을 통과시키지 않는다", async () => {
  for (const author of KNOWN.map((name) => name.slice(1))) {
    const candidate = pr({ user: { login: author }, body: "" });
    const h = harness({ pulls: [candidate], reviews: [] });
    await assert.rejects(inspectPull({ ...h, repo: context().repo, pr: candidate }), /영향 담당자와 영향 근거/);
  }
});

test("실제 CODEOWNERS의 인프라·승인 자동화·계약·다른 파트 변경 모두 작성자별 지정 승인을 요구한다", () => {
  const paths = [
    ".dockerignore", ".gitignore", "alembic.ini", "docker-compose.yml", "docs/DECISIONS.md",
    "docs/MASTER.md", "docs/PLAN.md", "migrations/README", "migrations/env.py", "migrations/script.py.mako",
    "migrations/versions/afc9f701b31e_grant_runtime_role_privileges.py",
    "migrations/versions/eb65b28d537d_create_api_request_tables.py", "pyproject.toml",
    "src/firelane/db_config.py", "tests/test_db_tools.py", "tests/test_tools_are_wired.py",
    "tools/db_bootstrap.py", "tools/db_check_privileges.py", "uv.lock",
  ];
  const candidate = ownPr({ body: `${IMPACT_NONE}\n공용 문서 변경: 정책·설계` });
  assert.deepEqual(reviewersForImpact(candidate, paths, readOwnership(paths)), [JIHYE]);
  const contract = [...paths, "src/contracts/cctv.py"];
  assert.deepEqual(reviewersForImpact(candidate, contract, readOwnership(contract)),
    [JIHYE]);
  const other = [...paths, "web/js/ui/route.js"];
  assert.deepEqual(reviewersForImpact(candidate, other, readOwnership(other)), ["marscoolcat"]);
  assert.deepEqual(reviewersForImpact(ownPr(), ["tools/dev_review_check.cjs"],
    readOwnership(["tools/dev_review_check.cjs"])), [JIHYE]);
  for (const [author, filename] of [
    ["gayeoniii", "web/js/road-roi.js"], ["marscoolcat", "web/js/ui/route.js"], ["wlsdnr052475", "scene3d/editor.js"],
  ]) {
    assert.deepEqual(reviewersForImpact(pr({ user: { login: author } }), [filename], readOwnership([filename])),
      [POLICY.primary]);
  }
  const nonInfra = pr({ user: { login: "gayeoniii" } });
  assert.deepEqual(reviewersForImpact(nonInfra, ["src/firelane/db_config.py"],
    readOwnership(["src/firelane/db_config.py"])), ["diyon13"]);
});

test("새 파일·삭제·이름 변경 전후 모두 기준 CODEOWNERS의 담당자를 유지한다", async () => {
  const files = [
    { filename: "tools/moved.py", previous_filename: "roi/old.py", status: "renamed" },
    { filename: "nav/new.js", status: "added" },
    { filename: "scene3d/deleted.js", status: "removed" },
  ];
  const candidate = ownPr({ changed_files: files.length });
  assert.deepEqual(changedPaths(candidate, files), ["tools/moved.py", "roi/old.py", "nav/new.js", "scene3d/deleted.js"]);
  const h = harness({ pulls: [candidate], files, reviews: [] });
  const result = await inspectPull({ ...h, repo: context().repo, pr: candidate });
  assert.deepEqual(result.reviewers, [JIHYE]);
  assert.equal(result.state, "failure");
});

test("본문의 예제 주석·코드블록·인용문은 실제 영향 선언으로 세지 않는다", () => {
  for (const example of [
    `<!-- ${IMPACT_NONE} -->`, `\`\`\`text\n${IMPACT_NONE}\n\`\`\``,
    `~~~\n${IMPACT_NONE}\n~~~`, IMPACT_NONE.split("\n").map((s) => `    ${s}`).join("\n"),
    IMPACT_NONE.split("\n").map((s) => `> ${s}`).join("\n"), `<!-- ${IMPACT_NONE}`,
  ]) assert.throws(() => parseImpact(example, KNOWN, POLICY.primary));
  assert.deepEqual(parseImpact(`<!-- ${IMPACT_NONE} -->\n${IMPACT_NONE}`, KNOWN, POLICY.primary), []);
});

test("잘못된 핸들·자기 지정·중복·혼합 없음·누락·중복 필드는 실패한다", () => {
  for (const value of ["@outsider", "@diyon13", "@gayeoniii, @GAYEONIII", "없음, @gayeoniii", "roi", "@gayeoniii,"]) {
    assert.throws(() => parseImpact(`영향 담당자: ${value}\n영향 근거: 실제 API 영향`, KNOWN, POLICY.primary));
  }
  for (const body of ["", "영향 담당자: 없음", `${IMPACT_NONE}\n영향 담당자: 없음`,
    `${IMPACT_NONE}\n영향 근거: 또 다른 설명`, "영향 담당자: 없음\n영향 근거: ..."]) {
    assert.throws(() => parseImpact(body, KNOWN, POLICY.primary));
  }
  assert.deepEqual(parseImpact("영향 담당자: @GAYEONIII\n영향 근거: API 소비자가 바뀐다.", KNOWN, POLICY.primary), ["gayeoniii"]);
});

test("변경 파일이 없는 이력 동기화 PR도 작성자별 지정 승인을 요구하고 이유에 그 사실을 남긴다", async () => {
  // v0.14 릴리스의 main→dev 흡수 PR #550은 파일 차이 0이라 이 검사가 구조적으로 실패했다(DECISIONS §469).
  const own = ownPr({ changed_files: 0 });
  const pending = harness({ pulls: [own], reviews: [], files: [] });
  const result = await inspectPull({ ...pending, repo: context().repo, pr: own });
  assert.equal(result.state, "failure");
  assert.deepEqual(result.reviewers, [JIHYE]);
  assert.ok(result.reason.startsWith("변경 파일 없음(이력 동기화). "));
  assert.ok(result.reason.includes(`@${JIHYE}의 현재 커밋 승인이 필요합니다.`));
  assert.equal(pending.calls.contents[0].ref, BASE); // 소유권은 여전히 기준 커밋의 CODEOWNERS로 읽는다
  const approved = harness({ pulls: [own], reviews: [review({ user: { login: JIHYE } })], files: [] });
  const ok = await inspectPull({ ...approved, repo: context().repo, pr: own });
  assert.equal(ok.state, "success");
  assert.ok(ok.reason.startsWith("변경 파일 없음(이력 동기화). "));
  const other = pr({ changed_files: 0 });
  const otherHarness = harness({ pulls: [other], reviews: [review()], files: [] });
  const otherResult = await inspectPull({ ...otherHarness, repo: context().repo, pr: other });
  assert.deepEqual(otherResult.reviewers, [POLICY.primary]);
  assert.equal(otherResult.state, "success");
  // 영향 선언 세 줄은 변경 파일이 없어도 그대로 필요하다.
  await assert.rejects(inspectPull({
    ...harness({ files: [] }), repo: context().repo, pr: ownPr({ changed_files: 0, body: "" }),
  }));
  // 파일 수와 목록이 어긋나면 여전히 전체 범위를 확인하지 못한 것으로 본다.
  assert.deepEqual(changedPaths(ownPr({ changed_files: 0 }), []), []);
  assert.throws(() => changedPaths(ownPr({ changed_files: 0 }), [{ filename: "a.py" }]));
  assert.throws(() => changedPaths(ownPr({ changed_files: 1 }), []));
});

test("미소유·알 수 없는 소유권·누락된 파일·중복·3000개 초과는 독립으로 추정하지 않는다", () => {
  assert.throws(() => reviewersForImpact(ownPr(), ["new.py"], { known_owners: KNOWN, owners: { "new.py": [] } }));
  assert.throws(() => reviewersForImpact(ownPr(), ["new.py"], { known_owners: KNOWN, owners: { "new.py": ["@unknown"] } }));
  assert.throws(() => changedPaths(ownPr({ changed_files: 2 }), [{ filename: "a.py" }]));
  assert.throws(() => changedPaths(ownPr({ changed_files: 3001 }), []));
  assert.throws(() => changedPaths(ownPr({ changed_files: 1 }), []));
  assert.throws(() => changedPaths(ownPr(), [{ filename: "x.py", status: "renamed" }]));
  assert.throws(() => changedPaths(ownPr({ changed_files: 2 }), [{ filename: "a.py" }, { filename: "a.py" }]));
});

test("검사 중 본문·base가 바뀌면 최신 영향 범위를 다시 확인한다", async () => {
  for (const change of [
    { body: "영향 담당자: @gayeoniii\n영향 근거: API 연동 영향을 추가 확인했다." },
    { base: { ref: POLICY.base, sha: NEXT } },
  ]) {
    const initial = ownPr();
    const updated = ownPr(change);
    const h = harness({ pulls: [initial], reviews: [],
      get: (count) => count === 1 ? initial : updated,
      list: (count) => count === 1 ? [initial] : [updated],
      codeowners: change.base ? OWNERS.replace("/tools/infra.cjs @diyon13", "/tools/infra.cjs @diyon13 @gayeoniii") : OWNERS,
    });
    const result = await run({ ...h, context: checksRun("requested", "pull_request", { pull_requests: [initial] }) });
    assert.equal(result[0].state, "failure");
    assert.equal(h.calls.statuses.some((s) => s.state === "success"), false);
    assert.ok(h.calls.gets.length >= 4);
    if (change.base) assert.equal(h.calls.contents.at(-1).ref, NEXT);
  }
});

test("본문 검증 실패 이유는 보이고 API 내부 오류 문자열은 출력하지 않는다", async () => {
  const candidate = ownPr({ body: "" });
  const h = harness({ pulls: [candidate] });
  await assert.rejects(run({ ...h, context: context() }));
  assert.ok(h.calls.warnings.some((s) => s.includes("영향 담당자와 영향 근거")));
  assert.match(h.calls.statuses.at(-1).description, /영향 담당자와 영향 근거/);
  const apiError = harness({ get: () => { throw new Error("secret-token-sentinel"); } });
  await assert.rejects(run({ ...apiError, context: context() }));
  assert.equal(JSON.stringify(apiError.calls).includes("secret-token-sentinel"), false);
});

test("변경 파일·기준 CODEOWNERS API 실패도 알려진 head를 실패로 남긴다", async () => {
  for (const errorAt of ["files", "codeowners"]) {
    const h = harness({ pulls: [ownPr()], errorAt });
    await assert.rejects(run({ ...h, context: context() }));
    assert.equal(h.calls.statuses.at(-1).state, "failure");
    assert.equal(h.calls.statuses.some((s) => s.state === "success"), false);
  }
});

test("승인 수동 실행은 dev 브랜치의 review 작업만 허용한다", () => {
  assert.equal(acceptsEvent(context()), true);
  for (const eventName of ["pull_request_target", "pull_request", "pull_request_review", "schedule"]) {
    assert.equal(acceptsEvent(context({ eventName })), false);
  }
  const dispatch = (operation, ref) => context({
    eventName: "workflow_dispatch", ref, payload: { inputs: { operation } },
  });
  assert.equal(acceptsEvent(dispatch("review", "refs/heads/dev")), true);
  assert.equal(acceptsEvent(dispatch("review", "refs/heads/main")), false);
  for (const operation of ["conflict", "pages", "ec2", undefined]) {
    assert.equal(acceptsEvent(dispatch(operation, "refs/heads/dev")), false);
  }
});

test("PR은 검사의 요청 시점, 리뷰는 검사와 이전 신호의 완료 시점에 재평가한다", () => {
  const completed = (overrides = {}) => checksRun("completed", "pull_request_review", { status: "completed", ...overrides });
  assert.equal(acceptsEvent(completed()), true);
  assert.equal(acceptsEvent(completed({ name: "Dev review signal", path: ".github/workflows/dev-review-signal.yml" })), true);
  for (const overrides of [{ name: "Dev review signal" }, { path: ".github/workflows/other.yml" },
    { event: "push" }, { event: "pull_request" }, { status: "in_progress" }]) {
    assert.equal(acceptsEvent(completed(overrides)), false);
  }
  assert.equal(acceptsEvent(checksRun("requested", "pull_request", { status: "queued" })), true);
  for (const [action, event, override] of [
    ["requested", "pull_request_review"], ["in_progress", "pull_request"], ["completed", "pull_request"],
    ["requested", "push"], ["requested", "pull_request", { name: "다른 검사" }],
    ["requested", "pull_request", { repository: { full_name: "fork/fire-lane" } }],
    ["requested", "pull_request", { path: ".github/workflows/other.yml" }],
    ["requested", "pull_request", { name: "Dev review signal", path: ".github/workflows/dev-review-signal.yml" }],
  ]) assert.equal(acceptsEvent(checksRun(action, event, override)), false);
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

test("PR 검사 신호는 최초 리뷰 요청을 보내고 초안·기존 요청은 보존한다", async () => {
  const h = harness({ reviews: [] });
  await run({ ...h, context: context() });
  assert.deepEqual(h.calls.requests[0].reviewers, [POLICY.primary]);
  for (const candidate of [pr({ draft: true }), pr({ requested_reviewers: [{ login: POLICY.primary }] })]) {
    const existing = harness({ pulls: [candidate], reviews: [] });
    await run({ ...existing, context: context() });
    assert.equal(existing.calls.requests.length, 0);
  }
});

test("재웅 PR을 열면 경로 담당자 대신 지혜에게 한 번만 요청하고 최신 지혜 승인으로 통과한다", async () => {
  const candidate = ownPr();
  const h = harness({ pulls: [candidate], reviews: [] });
  const ctx = checksRun("requested", "pull_request", { pull_requests: [candidate] });
  const pending = await run({ ...h, context: ctx });
  assert.deepEqual(h.calls.requests.map(request => request.reviewers), [[JIHYE]]);
  assert.deepEqual(pending[0].missing, [JIHYE]);
  const approved = harness({ pulls: [candidate], reviews: [review({ user: { login: JIHYE } })] });
  const result = await run({ ...approved, context: ctx });
  assert.equal(result[0].state, "success");
  assert.equal(approved.calls.requests.length, 0);
});

test("review signal의 PR 목록이 없어도 현재 열린 dev PR을 API로 조회한다", async () => {
  const h = harness();
  const ctx = checksRun("completed", "pull_request_review", { status: "completed", pull_requests: [] });
  await run({ ...h, context: ctx });
  assert.equal(h.calls.lists[0].state, "open");
  assert.equal(h.calls.lists[0].base, POLICY.base);
  assert.equal(h.calls.statuses.at(-1).state, "success");
  assert.equal(h.calls.requests.length, 0);
});

test("PR 신호는 열린 dev PR 전체를 재평가하고 GitHub가 연결한 PR에만 최초 리뷰를 요청한다", async () => {
  const other = ownPr({ number: 43, head: { sha: NEXT } });
  const target = { number: 42, base: { ref: "dev" } };
  for (const [associated, expected] of [
    [[target], [42]], [[], []], [[{ ...target, number: 99 }], []],
    [[{ ...target, base: { ref: "main" } }], []], [[target, other], []],
  ]) {
    const h = harness({ pulls: [pr(), other], reviews: [] });
    const ctx = checksRun("requested", "pull_request", {
      pull_requests: associated, head_sha: HEAD, conclusion: "success",
    });
    const result = await run({ ...h, context: ctx });
    assert.deepEqual(result.map(r => [r.number, r.state]), [[42, "failure"], [43, "failure"]]);
    assert.deepEqual(h.calls.requests.map(r => r.pull_number), expected);
    assert.deepEqual(h.calls.lists.filter(r => r.issue_number).map(r => r.issue_number), expected);
  }
});

test("번호가 빈 fork 신호는 모든 base·상태에서 원본 브랜치의 유일한 현재 dev PR에만 요청한다", async () => {
  const source = { owner: { login: "contributor" }, full_name: "contributor/fire-lane" };
  const fork = pr({ base: { ref: "dev", sha: BASE, repo: { full_name: REPO } },
    head: { ref: "fix", sha: HEAD, repo: source } });
  const options = { head_repository: source, head_branch: "fix", head_sha: HEAD, pull_requests: [] };
  const other = pr({ number: 43, state: "closed", base: { ref: "main" } });
  const cases = [
    [[fork], {}, [42]], [[fork, other], {}, []], [[], {}, []],
    [[{ ...fork, state: "closed" }], {}, []], [[{ ...fork, base: { ref: "main" } }], {}, []],
    [[{ ...fork, head: { ...fork.head, repo: { full_name: "another/fire-lane" } } }], {}, []],
    [[{ ...fork, head: { ...fork.head, ref: "different" } }], {}, []], [[fork], { head_sha: NEXT }, []],
  ];
  for (const [byHead, overrides, expected] of cases) {
    const h = harness({ pulls: [fork], reviews: [], byHead });
    const result = await run({ ...h, context: checksRun("requested", "pull_request", { ...options, ...overrides }) });
    assert.equal(result[0].state, "failure");
    assert.deepEqual(h.calls.requests.map(r => r.pull_number), expected);
    assert.deepEqual(h.calls.lists.filter(r => r.state === "all"), [
      { ...context().repo, state: "all", head: "contributor:fix", per_page: 2 },
    ]);
  }
  const h = harness({ pulls: [fork], reviews: [], errorAt: "byHead" });
  const result = await run({ ...h, context: checksRun("requested", "pull_request", options) });
  assert.equal(result[0].state, "failure");
  assert.deepEqual(h.calls.requests, []);
  assert.match(h.calls.warnings[0], /연결 PR/);
});

test("PR 신호 재실행은 과거 요청·해제를 존중하고 이력 조회에 실패하면 재요청하지 않는다", async () => {
  const ctx = checksRun("requested", "pull_request", { pull_requests: [{ number: 42, base: { ref: "dev" } }] });
  for (const event of ["review_requested", "review_request_removed"]) {
    const h = harness({ reviews: [], timeline: [{ event, requested_reviewer: { login: POLICY.primary.toUpperCase() } }] });
    await run({ ...h, context: ctx });
    assert.deepEqual(h.calls.requests, []);
  }
  const h = harness({ reviews: [], errorAt: "timeline" });
  await run({ ...h, context: ctx });
  assert.deepEqual(h.calls.requests, []);
  assert.equal(h.calls.statuses.at(-1).state, "failure");
  assert.match(h.calls.warnings[0], /요청 이력/);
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
  const result = await run({ ...h, context: checksRun("requested", "pull_request", { pull_requests: [moved] }) });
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
