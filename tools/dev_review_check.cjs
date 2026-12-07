"use strict";

const { execFileSync } = require("node:child_process");
const path = require("node:path");
class PolicyError extends Error {}

// 승인 정책은 JSON 정본에서 읽는다. PR 코드나 산출물을 실행하지 않고 API 값만 검사한다.
const configured = require("../.github/dev-review-policy.json");
const CONTEXT = configured.status_context;
const POLICY = Object.freeze({
  base: configured.base_branch,
  primary: configured.primary_reviewer,
  primaryAuthorReviewer: configured.primary_author_reviewer,
  maxHeadAttempts: 3,
  // 기존 키 이름을 유지한다. 경로 검증 예외일 뿐 지정 승인을 면제하지 않는다.
  exemptFiles: configured.approval_exempt_files,
  documentFiles: configured.routine_document_files,
  documentPrefixes: configured.routine_document_prefixes,
  contractPrefixes: configured.shared_contract_prefixes,
});
if (![CONTEXT, POLICY.base, POLICY.primary, POLICY.primaryAuthorReviewer].every((value) =>
  typeof value === "string" && value.trim())) {
  throw new Error("dev 승인 정책에 지정 리뷰어와 브랜치·검사명이 필요합니다.");
}
if (![POLICY.exemptFiles, POLICY.documentFiles, POLICY.documentPrefixes, POLICY.contractPrefixes]
  .every((items) => Array.isArray(items) && items.every((item) => typeof item === "string" && item))) {
  throw new Error("경로 검증 예외와 공용 문서·계약 경로 목록이 필요합니다.");
}

const login = (value) => String(value || "").toLowerCase();
const active = (pr) => pr.state === "open" && pr.base?.ref === POLICY.base;

function readOwnership(paths, codeowners) {
  // 기본 dev에서 checkout한 기존 Python 파서만 실행한다. 경로는 stdin의 데이터다.
  const output = execFileSync(process.platform === "win32" ? "python" : "python3", [
    path.join(__dirname, "owned_paths.py"), "--resolve-json",
  ], { input: JSON.stringify({ paths, ...(codeowners === undefined ? {} : { codeowners }) }),
    encoding: "utf8", shell: false, windowsHide: true,
    env: { ...process.env, PYTHONUTF8: "1" } });
  return JSON.parse(output);
}

function declarationFields(body) {
  const fields = { "영향 담당자": [], "영향 근거": [], "공용 문서 변경": [] };
  let fence = null;
  for (const line of String(body || "").replace(/<!--[\s\S]*?(?:-->|$)/g, "").split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      continue;
    }
    if (fence || /^(?: {4}| {0,3}\t)/.test(line)) continue;
    const match = line.match(/^ {0,3}(영향 담당자|영향 근거|공용 문서 변경):\s*(.*?)\s*$/);
    if (match) fields[match[1]].push(match[2]);
  }
  return fields;
}

function parseDocumentChange(body) {
  const values = declarationFields(body)["공용 문서 변경"];
  // 예전 PR은 문서의 경로 검증 예외를 자동 추정하지 않는다. 명시한 정리에만 적용한다.
  if (!values.length) return "정책·설계";
  if (values.length !== 1 || !["없음", "정리", "정책·설계"].includes(values[0])) {
    throw new PolicyError("공용 문서 변경은 없음, 정리, 정책·설계 중 하나를 한 번 적어야 합니다.");
  }
  return values[0];
}

function parseImpact(body, knownOwners, author) {
  const fields = declarationFields(body);
  if ([fields["영향 담당자"], fields["영향 근거"]]
    .some((values) => values.length !== 1 || !values[0])) {
    throw new PolicyError("본문에 영향 담당자와 영향 근거를 각각 한 번 명시해야 합니다.");
  }
  if (/^(?:\.{3}|…|TODO|미작성|-)$/i.test(fields["영향 근거"][0])) {
    throw new PolicyError("영향 근거에 실제 확인한 범위를 적어야 합니다.");
  }
  const raw = fields["영향 담당자"][0];
  if (raw === "없음") return [];
  const handles = raw.split(",").map((item) => login(item.trim()));
  const known = new Set(knownOwners.map(login));
  if (handles.some((handle) => !/^@[a-z0-9-]+$/.test(handle) || !known.has(handle)
      || handle === `@${login(author)}`) || new Set(handles).size !== handles.length) {
    throw new PolicyError("영향 담당자는 CODEOWNERS의 외부 담당자 핸들을 중복 없이 적어야 합니다.");
  }
  return handles.map((handle) => handle.slice(1));
}

function changedPaths(pr, files) {
  // 변경 파일 0개(main→dev 흡수처럼 병합 커밋만 있는 이력 동기화 PR)는 빈 목록으로 돌려준다.
  // 경로가 없어도 작성자별 지정 승인은 그대로 받는다(DECISIONS §469).
  if (!Array.isArray(files) || !Number.isInteger(pr.changed_files)
      || pr.changed_files < 0 || pr.changed_files > 3000 || files.length !== pr.changed_files) {
    throw new PolicyError("PR의 변경 파일 전체를 확인하지 못했습니다(최대 3000개). PR 범위를 나누세요.");
  }
  const paths = new Set();
  for (const file of files) {
    if (typeof file.filename !== "string" || !file.filename
      || (file.status === "renamed" && !file.previous_filename)) {
      throw new PolicyError("변경 파일 또는 이름 변경 전 경로를 확인하지 못했습니다.");
    }
    paths.add(file.filename);
    if (file.previous_filename) paths.add(file.previous_filename);
  }
  if (new Set(files.map((file) => file.filename)).size !== files.length) {
    throw new PolicyError("변경 파일 목록이 중복되어 전체 범위를 확정하지 못했습니다.");
  }
  return [...paths];
}

function reviewersForImpact(pr, paths, ownership) {
  if (!ownership || !Array.isArray(ownership.known_owners) || !ownership.owners
    || !ownership.matched_patterns) {
    throw new PolicyError("CODEOWNERS 조회 결과를 확인하지 못했습니다.");
  }
  // 영향 선언과 소유권은 검증하되 필수 승인자 수를 늘리는 데 쓰지 않는다(#425).
  parseImpact(pr.body, ownership.known_owners, pr.user?.login);
  const known = new Set(ownership.known_owners.map(login));
  const author = `@${login(pr.user?.login)}`;
  const teamAuthor = known.has(author);
  const documentMode = parseDocumentChange(pr.body);
  for (const filename of paths) {
    const owners = ownership.owners[filename];
    if (!Array.isArray(owners) || !owners.length) throw new PolicyError(`소유자를 확인하지 못한 경로: ${filename}`);
    for (const owner of owners) {
      const handle = login(owner);
      if (!/^@[a-z0-9-]+$/.test(handle) || !known.has(handle)) {
        throw new PolicyError("개인 담당자로 해석하지 못한 CODEOWNERS 항목이 있습니다.");
      }
    }
    const sharedContract = POLICY.contractPrefixes.some((prefix) => filename.startsWith(prefix));
    const routineDocument = filename.endsWith(".md") && (POLICY.documentFiles.includes(filename)
      || POLICY.documentPrefixes.some((prefix) => filename.startsWith(prefix)));
    if (routineDocument && documentMode === "없음") {
      throw new PolicyError(`공용 문서 변경을 없음으로 선언했지만 문서가 변경됐습니다: ${filename}`);
    }
    if (teamAuthor && !sharedContract && (POLICY.exemptFiles.includes(filename)
      || (routineDocument && documentMode === "정리"))) continue;
    const pattern = ownership.matched_patterns[filename];
    const external = owners.map(login).filter((owner) => owner !== author);
    // 기본 * 항목은 연락 담당일 뿐, 모든 미분류 파일을 자기 영역으로 만들지 않는다.
    if (pattern === "*" && !external.length) {
      throw new PolicyError(`명시적인 담당 범위가 없는 경로입니다. CODEOWNERS에서 담당을 정하세요: ${filename}`);
    }
    if (typeof pattern !== "string" || !pattern || (sharedContract && !external.length)) {
      throw new PolicyError(`승인 범위를 확정할 수 없는 경로입니다: ${filename}`);
    }
  }
  // 독립 작업·공통 계약 여부와 관계없이 작성자 외 지정자 한 명이 승인한다(#425).
  return [author === `@${login(POLICY.primary)}` ? POLICY.primaryAuthorReviewer : POLICY.primary];
}

function evaluateReview(pr, reviews, reviewers) {
  if (!Array.isArray(reviews)) throw new Error("리뷰 API 응답이 배열이 아닙니다.");
  if (!Array.isArray(reviewers)) throw new Error("필수 리뷰어를 먼저 확인해야 합니다.");
  if (!reviewers.length) throw new PolicyError("dev PR에는 작성자 외 지정 승인자가 필요합니다.");
  if (!pr.user?.login || !pr.head?.sha) {
    throw new Error("PR 작성자 또는 현재 커밋을 확인하지 못했습니다.");
  }
  if (pr.draft) return { state: "failure", reviewers, reason: "초안 PR은 검토 준비 뒤 승인합니다." };
  if (reviewers.some((reviewer) => login(reviewer) === login(pr.user.login))) {
    throw new PolicyError("작성자는 자기 PR의 승인자가 될 수 없습니다.");
  }
  const effective = new Map();
  const changeRequesters = new Set();
  for (const review of [...reviews].sort((a, b) => Number(a.id) - Number(b.id))) {
    const reviewer = login(review.user?.login);
    if (!reviewer || reviewer === login(pr.user.login) || ["COMMENTED", "PENDING"].includes(review.state)) continue;
    effective.set(reviewer, review);
    if (review.state === "CHANGES_REQUESTED") changeRequesters.add(reviewer);
  }
  // 지정자 한 명의 승인은 다른 사람이 요청한 수정을 없애지 않는다. 이전 SHA의 재승인도
  // 새 커밋 검토를 대신하지 않는다. GitHub의 해제는 원래 리뷰의 상태를
  // DISMISSED로 바꾼다. 별도 리뷰의 해제로 남은 수정 요청을 지우지 않는다.
  const requestedChanges = [...changeRequesters].filter((reviewer) => {
    const latest = effective.get(reviewer);
    return latest?.state !== "APPROVED" || latest.commit_id !== pr.head.sha;
  }).sort();
  if (requestedChanges.length) {
    return { state: "failure", reviewers, requestedChanges,
      reason: `${requestedChanges.map((name) => `@${name}`).join(", ")}의 수정 요청이 남아 있습니다. 재검토 또는 명시적 해제가 필요합니다.` };
  }
  const missing = reviewers.filter((reviewer) => {
    const latest = effective.get(reviewer);
    return latest?.state !== "APPROVED" || latest.commit_id !== pr.head.sha;
  });
  if (missing.length) {
    return { state: "failure", reviewers, missing, reason: `${missing.map((name) => `@${name}`).join(", ")}의 현재 커밋 승인이 필요합니다.` };
  }
  return { state: "success", reviewers, missing: [], reason: "필수 리뷰어가 현재 커밋을 승인했습니다." };
}

async function inspectPull({ github, repo, pr, resolveOwnership = readOwnership }) {
  let reviewers;
  let synchronization = false;
  {
    if (!pr.base?.sha) throw new Error("PR 기준 브랜치의 커밋을 확인하지 못했습니다.");
    const files = await github.paginate(github.rest.pulls.listFiles, {
      ...repo, pull_number: pr.number, per_page: 100,
    });
    const paths = changedPaths(pr, files);
    synchronization = paths.length === 0;
    // 실행 코드는 신뢰 dev이며 소유권 데이터도 PR base의 정확한 커밋에서 읽는다.
    const { data } = await github.rest.repos.getContent({
      ...repo, path: ".github/CODEOWNERS", ref: pr.base.sha,
    });
    if (data?.type !== "file" || data.encoding !== "base64" || typeof data.content !== "string"
      || !data.content.trim() || data.size > 3 * 1024 * 1024) {
      throw new Error("기준 커밋의 CODEOWNERS를 읽지 못했습니다.");
    }
    const source = Buffer.from(data.content, "base64").toString("utf8");
    reviewers = reviewersForImpact(pr, paths, await resolveOwnership(paths, source));
  }
  const reviews = await github.paginate(github.rest.pulls.listReviews, {
    ...repo, pull_number: pr.number, per_page: 100,
  });
  const result = evaluateReview(pr, reviews, reviewers);
  // 변경 파일이 없어도 지정 승인 기준은 같다. 왜 승인이 필요한지 상태 설명에 남긴다.
  if (synchronization) result.reason = `변경 파일 없음(이력 동기화). ${result.reason}`;
  return { ...result, reviews };
}

function sameScope(before, after, includeFileCount = true) {
  return before.head?.sha === after.head?.sha && before.base?.sha === after.base?.sha
    && before.base?.ref === after.base?.ref && before.draft === after.draft
    && before.body === after.body && before.user?.login === after.user?.login
    && (!includeFileCount || before.changed_files === after.changed_files);
}

async function status(github, repo, sha, state, description, targetUrl) {
  if (!sha) return;
  await github.rest.repos.createCommitStatus({
    ...repo, sha, state, context: CONTEXT, description: [...description].slice(0, 140).join(""),
    ...(targetUrl ? { target_url: targetUrl } : {}),
  });
}

async function failKnownHead(github, repo, sha, targetUrl, core,
  reason = "승인 상태를 확인하지 못했습니다. 검사를 다시 실행하세요.") {
  try {
    await status(github, repo, sha, "failure", reason, targetUrl);
  } catch {
    core.warning("승인 검사 실패 상태도 게시하지 못했습니다. GitHub API 연결을 확인하세요.");
  }
}

async function requestInitialReview(github, repo, pr, reviews, reviewers) {
  const candidates = reviewers.filter((reviewer) =>
    !pr.requested_reviewers.some((user) => login(user.login) === login(reviewer))
    && !reviews.some((review) => login(review.user?.login) === login(reviewer)));
  if (!candidates.length) return;
  // workflow_run에는 원래 PR 동작(opened/edited 등)이 없다. 해제된 요청도 존중한다.
  const timeline = await github.paginate(github.rest.issues.listEventsForTimeline, {
    ...repo, issue_number: pr.number, per_page: 100,
  });
  const toRequest = candidates.filter((reviewer) => !timeline.some((event) =>
    ["review_requested", "review_request_removed"].includes(event.event)
    && login(event.requested_reviewer?.login) === login(reviewer)));
  if (toRequest.length) {
    await github.rest.pulls.requestReviewers({ ...repo, pull_number: pr.number, reviewers: toRequest });
  }
}

async function checkPull({ github, repo, listed, requestReview, targetUrl, core, resolveOwnership }) {
  let knownHead = listed.head?.sha;
  try {
    // 읽기 실패가 예전 성공을 그대로 남기지 않도록 알려진 head부터 대기로 바꾼다.
    await status(github, repo, knownHead, "pending", "지정 리뷰어의 현재 커밋 승인을 확인합니다.", targetUrl);
    for (let attempt = 0; attempt < POLICY.maxHeadAttempts; attempt += 1) {
      const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: listed.number });
      if (!active(pr)) return { number: listed.number, state: "skipped" };
      if (!pr.head?.sha) throw new Error("현재 PR 커밋이 없습니다.");
      if (pr.head.sha !== knownHead) {
        knownHead = pr.head.sha;
        await status(github, repo, knownHead, "pending", "새 커밋의 승인을 확인합니다.", targetUrl);
      }
      const { reviews, ...result } = await inspectPull({ github, repo, pr, resolveOwnership });
      if (requestReview && !pr.draft) {
        try {
          await requestInitialReview(github, repo, pr, reviews, result.reviewers);
        } catch {
          core.warning(`PR #${pr.number}: 자동 리뷰 요청을 확인하지 못했습니다. ${result.reviewers.join(", ")}의 요청 이력을 확인하세요.`);
        }
        requestReview = false;
      }
      const { data: current } = await github.rest.pulls.get({ ...repo, pull_number: pr.number });
      if (!active(current)) return { number: pr.number, state: "skipped" };
      if (!sameScope(pr, current)) continue;
      if (result.state === "success") {
        // 처음 목록을 읽은 뒤 다른 PR이 같은 head로 바뀔 수 있다. SHA에 붙는
        // 성공을 게시하기 직전 현재 열린 dev PR의 소유 관계를 다시 확인한다.
        const currentPulls = await github.paginate(github.rest.pulls.list, {
          ...repo, state: "open", base: POLICY.base, per_page: 100,
        });
        if (!Array.isArray(currentPulls)) throw new Error("PR 목록 API 응답이 배열이 아닙니다.");
        const peers = currentPulls.filter((candidate) => active(candidate)
          && candidate.head?.sha === knownHead);
        const listedCurrent = peers.find((candidate) => candidate.number === pr.number);
        if (!listedCurrent || !sameScope(pr, listedCurrent, false)) continue;
        if (peers.length > 1) {
          await status(github, repo, knownHead, "failure", "같은 커밋의 dev PR이 여러 개입니다. 검토할 PR을 하나로 정리하세요.", targetUrl);
          core.info(`PR #${pr.number}: 현재 head를 공유하는 dev PR이 있어 승인을 차단했습니다.`);
          return { number: pr.number, state: "failure", reviewers: result.reviewers, reason: "duplicate-head" };
        }
      }
      await status(github, repo, knownHead, result.state, result.reason, targetUrl);
      core.info(`PR #${pr.number}: ${result.reason}`);
      return { number: pr.number, ...result };
    }
    throw new Error("검사 중 PR이 계속 바뀌어 승인 상태를 확정하지 못했습니다.");
  } catch (error) {
    await failKnownHead(github, repo, knownHead, targetUrl, core,
      error instanceof PolicyError ? error.message : undefined);
    throw error;
  }
}

function acceptsEvent(context) {
  if (context.eventName === "workflow_dispatch") {
    return context.ref === `refs/heads/${POLICY.base}` && context.payload.inputs?.operation === "review";
  }
  if (context.eventName !== "workflow_run") return false;
  const run = context.payload.workflow_run;
  if (login(run?.repository?.full_name) !== login(`${context.repo.owner}/${context.repo.repo}`)) return false;
  const checks = run.name === "검사" && run.path === ".github/workflows/contract.yml";
  if (context.payload.action === "requested") return checks && run.event === "pull_request";
  if (context.payload.action !== "completed" || run.event !== "pull_request_review" || run.status !== "completed") return false;
  // 기존 PR의 merge ref는 통합 전 신호 워크플로를 실행할 수 있다.
  return checks
    || (run.name === "Dev review signal" && run.path === ".github/workflows/dev-review-signal.yml");
}

async function initialRequestPull(github, context, core) {
  if (context.eventName !== "workflow_run" || context.payload.action !== "requested") return;
  const run = context.payload.workflow_run;
  const associated = run.pull_requests;
  if (!Array.isArray(associated)) return;
  if (associated.length) {
    if (associated.length === 1 && associated[0]?.base?.ref === POLICY.base) return associated[0].number;
    return;
  }
  // fork의 연결 번호가 비면 닫힌 PR과 다른 base도 조회해 같은 브랜치가 재사용됐는지 확인한다.
  const source = run.head_repository;
  const owner = source?.owner?.login;
  if (!owner || !source.full_name || login(source.full_name) === login(run.repository.full_name)
      || !run.head_branch || !/^[0-9a-f]{40}$/i.test(run.head_sha)) return;
  try {
    const { data: matches } = await github.rest.pulls.list({
      ...context.repo, state: "all", head: `${owner}:${run.head_branch}`, per_page: 2,
    });
    if (matches.length !== 1) return;
    const [pr] = matches;
    if (active(pr) && login(pr.base.repo?.full_name) === login(run.repository.full_name)
        && login(pr.head?.repo?.full_name) === login(source.full_name)
        && pr.head.ref === run.head_branch && pr.head.sha === run.head_sha) return pr.number;
  } catch {
    core.warning("fork의 연결 PR을 조회하지 못해 최초 리뷰 요청을 건너뜁니다.");
  }
}

async function run({ github, context, core, resolveOwnership }) {
  if (!acceptsEvent(context)) {
    core.info("이 이벤트에서는 dev 승인 검사를 실행하지 않습니다.");
    return [];
  }
  const repo = context.repo;
  const targetUrl = `${context.serverUrl || "https://github.com"}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
  let pulls;
  try {
    // 신호 payload/산출물은 신뢰하지 않는다. pull_requests가 비어 있어도 API로 찾는다.
    // 모든 열린 dev PR을 읽어 concurrency의 대기 이벤트 교체에도 누락되지 않게 한다.
    pulls = await github.paginate(github.rest.pulls.list, {
      ...repo, state: "open", base: POLICY.base, per_page: 100,
    });
    if (!Array.isArray(pulls)) throw new Error("PR 목록 API 응답이 배열이 아닙니다.");
  } catch (error) {
    // 목록 조회 실패 시 이벤트에 알려진 커밋은 실패로 표시한다. 성공은 절대 게시하지 않는다.
    const hinted = context.payload.workflow_run?.head_sha;
    await failKnownHead(github, repo, hinted, targetUrl, core);
    throw error;
  }
  const results = [];
  const failures = [];
  const requestNumber = await initialRequestPull(github, context, core);
  // Commit status는 PR 번호가 아닌 SHA에 붙는다. 같은 SHA의 다른 PR이 승인을
  // 대신 충족하지 못하도록 겹친 head는 검토 범위를 분리할 때까지 차단한다.
  const headCounts = new Map();
  for (const pr of pulls.filter(active)) {
    if (pr.head?.sha) headCounts.set(pr.head.sha, (headCounts.get(pr.head.sha) || 0) + 1);
  }
  for (const pr of pulls) {
    if (!active(pr)) continue;
    try {
      if (headCounts.get(pr.head?.sha) > 1) {
        await status(github, repo, pr.head.sha, "failure", "같은 커밋의 dev PR이 여러 개입니다. 검토할 PR을 하나로 정리하세요.", targetUrl);
        results.push({ number: pr.number, state: "failure", reason: "duplicate-head" });
        continue;
      }
      results.push(await checkPull({
        github, repo, listed: pr, targetUrl, core, resolveOwnership,
        requestReview: requestNumber === pr.number,
      }));
    } catch (error) {
      failures.push(pr.number);
      core.warning(`PR #${pr.number}: ${error instanceof PolicyError
        ? error.message : "승인 API 확인 실패. 성공으로 처리하지 않았습니다."}`);
    }
  }
  if (failures.length) throw new Error(`승인 상태 확인 실패: PR ${failures.join(", ")}`);
  core.info(`열린 dev PR ${results.length}개의 승인 상태를 확인했습니다.`);
  return results;
}

module.exports = {
  CONTEXT, POLICY, readOwnership, parseImpact, parseDocumentChange, changedPaths, reviewersForImpact,
  evaluateReview, inspectPull, sameScope, acceptsEvent, checkPull, run,
};

