"use strict";

// 승인 정책은 JSON 정본에서 읽는다. PR 코드나 산출물을 실행하지 않고 API 값만 검사한다.
const configured = require("../.github/dev-review-policy.json");
const CONTEXT = configured.status_context;
const POLICY = Object.freeze({
  base: configured.base_branch,
  primary: configured.primary_reviewer,
  alternate: configured.author_fallback_reviewer,
  signalWorkflow: "Dev review signal",
  maxHeadAttempts: 3,
});
if (![CONTEXT, POLICY.base, POLICY.primary, POLICY.alternate].every((value) =>
  typeof value === "string" && value.trim()) || POLICY.primary === POLICY.alternate) {
  throw new Error("dev 승인 정책에 서로 다른 지정 리뷰어와 브랜치·검사명이 필요합니다.");
}

const login = (value) => String(value || "").toLowerCase();
const active = (pr) => pr.state === "open" && pr.base?.ref === POLICY.base;
const reviewerFor = (author) => login(author) === POLICY.primary
  ? POLICY.alternate : POLICY.primary;

function evaluateReview(pr, reviews) {
  if (!Array.isArray(reviews)) throw new Error("리뷰 API 응답이 배열이 아닙니다.");
  const reviewer = reviewerFor(pr.user?.login);
  if (!pr.user?.login || !pr.head?.sha) {
    throw new Error("PR 작성자 또는 현재 커밋을 확인하지 못했습니다.");
  }
  if (pr.draft) return { state: "failure", reviewer, reason: "초안 PR은 검토 준비 뒤 승인합니다." };
  const decisive = reviews.filter((review) => login(review.user?.login) === reviewer
    && !["COMMENTED", "PENDING"].includes(review.state))
    .sort((a, b) => Number(b.id) - Number(a.id));
  const latest = decisive[0];
  if (!latest) return { state: "failure", reviewer, reason: `@${reviewer}의 승인이 필요합니다.` };
  if (latest.state !== "APPROVED") {
    return { state: "failure", reviewer, reason: `@${reviewer}의 최신 승인이 없거나 취소됐습니다.` };
  }
  if (latest.commit_id !== pr.head.sha) {
    return { state: "failure", reviewer, reason: `새 커밋에 @${reviewer}의 재승인이 필요합니다.` };
  }
  return { state: "success", reviewer, reason: `@${reviewer}가 현재 커밋을 승인했습니다.` };
}

async function status(github, repo, sha, state, description, targetUrl) {
  if (!sha) return;
  await github.rest.repos.createCommitStatus({
    ...repo, sha, state, context: CONTEXT, description,
    ...(targetUrl ? { target_url: targetUrl } : {}),
  });
}

async function failKnownHead(github, repo, sha, targetUrl, core) {
  try {
    await status(github, repo, sha, "failure", "승인 상태를 확인하지 못했습니다. 검사를 다시 실행하세요.", targetUrl);
  } catch {
    core.warning("승인 검사 실패 상태도 게시하지 못했습니다. GitHub API 연결을 확인하세요.");
  }
}

async function checkPull({ github, repo, listed, requestReview, targetUrl, core }) {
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
      const reviews = await github.paginate(github.rest.pulls.listReviews, {
        ...repo, pull_number: pr.number, per_page: 100,
      });
      const result = evaluateReview(pr, reviews);
      // 자동 요청은 opened 한 번만. 재실행·지연 실행 때도 기존 요청/리뷰를 보존한다.
      if (requestReview && !pr.draft
        && !pr.requested_reviewers?.some((user) => login(user.login) === result.reviewer)
        && !reviews.some((review) => login(review.user?.login) === result.reviewer)) {
        try {
          await github.rest.pulls.requestReviewers({
            ...repo, pull_number: pr.number, reviewers: [result.reviewer],
          });
        } catch {
          core.warning(`PR #${pr.number}: 자동 리뷰 요청 실패. @${result.reviewer}에게 직접 요청하세요.`);
        }
        requestReview = false;
      }
      const { data: current } = await github.rest.pulls.get({ ...repo, pull_number: pr.number });
      if (!active(current)) return { number: pr.number, state: "skipped" };
      if (current.head?.sha !== knownHead || current.draft !== pr.draft) continue;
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
        if (!listedCurrent || listedCurrent.draft !== pr.draft) continue;
        if (peers.length > 1) {
          await status(github, repo, knownHead, "failure", "같은 커밋의 dev PR이 여러 개입니다. 검토할 PR을 하나로 정리하세요.", targetUrl);
          core.info(`PR #${pr.number}: 현재 head를 공유하는 dev PR이 있어 승인을 차단했습니다.`);
          return { number: pr.number, state: "failure", reviewer: result.reviewer, reason: "duplicate-head" };
        }
      }
      await status(github, repo, knownHead, result.state, result.reason, targetUrl);
      core.info(`PR #${pr.number}: ${result.reason}`);
      return { number: pr.number, ...result };
    }
    throw new Error("검사 중 PR이 계속 바뀌어 승인 상태를 확정하지 못했습니다.");
  } catch (error) {
    await failKnownHead(github, repo, knownHead, targetUrl, core);
    throw error;
  }
}

function acceptsEvent(context) {
  if (context.eventName === "pull_request_target") return true;
  if (context.eventName === "workflow_dispatch") return context.ref === `refs/heads/${POLICY.base}`;
  if (context.eventName !== "workflow_run") return false;
  const run = context.payload.workflow_run;
  return run?.event === "pull_request_review" && run.name === POLICY.signalWorkflow
    && run.status === "completed";
}

async function run({ github, context, core }) {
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
    const hinted = context.payload.pull_request?.head?.sha
      || context.payload.workflow_run?.head_sha;
    await failKnownHead(github, repo, hinted, targetUrl, core);
    throw error;
  }
  const results = [];
  const failures = [];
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
        github, repo, listed: pr, targetUrl, core,
        requestReview: context.eventName === "pull_request_target"
          && context.payload.action === "opened"
          && context.payload.pull_request?.number === pr.number,
      }));
    } catch {
      failures.push(pr.number);
      core.warning(`PR #${pr.number}: 승인 API 확인 실패. 성공으로 처리하지 않았습니다.`);
    }
  }
  if (failures.length) throw new Error(`승인 상태 조회 실패: PR ${failures.join(", ")}`);
  core.info(`열린 dev PR ${results.length}개의 승인 상태를 확인했습니다.`);
  return results;
}

module.exports = { CONTEXT, POLICY, reviewerFor, evaluateReview, acceptsEvent, checkPull, run };
