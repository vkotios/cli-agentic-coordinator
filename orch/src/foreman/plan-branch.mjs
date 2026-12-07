// L2: a delivery-enabled plan gets its own git branch, `orch/plan/<plan id>`, created once
// from a fetched, fast-forwarded start point through hardened git (git.mjs), and every item
// of the plan launches from the plan branch tip. A plan whose base cannot be brought up to
// date parks its items with the `base-stale` tag (dispatcher.mjs).
//
// The fetch is a real fetch (fetch-base.mjs): it fetches the owner setting `delivery.url`
// through a Foreman-owned private git dir, never reading the repository config, and lands
// the fetched objects in the real repository. It is injected as `fetchBase` so tests can
// substitute it; with none configured a delivery-enabled plan cannot get a branch. All git
// access goes through the hardened inspection in git.mjs; the owner's branches (the default
// branch, `origin/*`, every other ref) are never touched: only the one new plan branch ref
// is ever created.
import { resolveCommit, isAncestor, createRef, checkRepo, refAbsent } from './git.mjs';
import { isDeliveryRemote } from './settings.mjs';
import { isLivePlanState } from './schema.mjs';

/** A plan id as insertPlanBatch generates them fits this pattern (project id + "-plan-" + 4 digits). */
const PLAN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA40 = /^[0-9a-f]{40}$/;

/** The plan branch name and full ref of a plan. */
export function planBranchName(planId) {
  return `orch/plan/${planId}`;
}
export function planBranchRef(planId) {
  return `refs/heads/${planBranchName(planId)}`;
}

/**
 * The full ref of a branch given as a short name (`main`) or as any full ref
 * (`refs/heads/release`, `refs/remotes/origin/main`): both spellings name one ref, so the
 * lookup below resolves either. The project validator accepts both spellings.
 * @param {string} branch
 * @returns {string}
 */
function fullRef(branch) {
  return typeof branch === 'string' && branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
}

/**
 * Redact credentials from a fetch failure reason: a URL `scheme://user:pass@` becomes
 * `scheme://[redacted]@`, newlines and NULs become spaces, and the result is capped at
 * 300 characters.
 * @param {unknown} value
 * @returns {string}
 */
function redactReason(value) {
  return String(value)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1[redacted]@')
    .replace(/[\r\n\0]+/g, ' ')
    .slice(0, 300);
}

/**
 * The contract of the injected fetch: after a fetch of the owner-configured `url`, the
 * remote's `branch` points to `sha` and its objects are already present in `repo`.
 * @typedef {(input: {repo: string, remote: string, url: string, branch: string}) => Promise<{ok: boolean, sha?: string, reason?: string, transient?: boolean}>} FetchBase
 */

/**
 * The git functions `ensurePlanBranch` uses, injectable for tests; by default the
 * hardened helpers of git.mjs. `checkRepo` is optional: a partial `git` object without
 * it keeps working through the hardened default.
 * @typedef {{resolveCommit: (repo: string, ref: string) => string|null, isAncestor: (repo: string, ancestor: string, descendant: string) => boolean, createRef: (repo: string, ref: string, sha: string) => {ok: boolean, error?: string}, checkRepo?: (repo: string) => {ok: boolean, error?: string}, refAbsent?: (repo: string, ref: string) => boolean}} PlanBranchGit
 */

/**
 * Compare two commits through the injected git without ever throwing: a git failure of
 * the comparison (a missing object after a history rewrite, a timeout) comes back as a
 * failure result.
 * @param {PlanBranchGit} git
 * @param {string} repo
 * @param {string} ancestor
 * @param {string} descendant
 * @returns {{ok: true, value: boolean} | {ok: false, reason: string}}
 */
function compareCommits(git, repo, ancestor, descendant) {
  try {
    return { ok: true, value: git.isAncestor(repo, ancestor, descendant) };
  } catch (error) {
    return { ok: false, reason: `git could not compare commits: ${String(error && error.message ? error.message : error)}` };
  }
}

/**
 * The reason a ref or commit did not resolve: when the repository cannot even be opened
 * for inspection (a missing or unreadable `.git`), that is the reason; otherwise the
 * caller's fallback (an unknown ref or a missing commit). A partial injected `git`
 * without `checkRepo` keeps working through the hardened default.
 * @param {PlanBranchGit} git
 * @param {string} repo
 * @param {string} fallback
 * @returns {string}
 */
function nullReason(git, repo, fallback) {
  /** @type {{ok: boolean, error?: string}} */
  const check = (git.checkRepo ?? checkRepo)(repo);
  if (!check.ok) return `git could not open the repository: ${check.error}`;
  return fallback;
}

/**
 * Make sure the plan has its branch, creating it once from the fetched start point when it
 * does not. Never throws for an expected failure; a git failure of a commit comparison is
 * returned as a failure, not thrown. Steps, in order:
 *   0. the plan id must fit the one plan branch pattern;
 *   1. the plan must exist and be in a live plan state;
 *   2. an existing branch is used as it is (its tip must still contain the recorded base);
 *   3. a `preparing` plan-branch delivery row is reconciled against the actual refs first
 *      (an inconclusive git read leaves the row `preparing`, so a retry can adopt the ref);
 *   4. the start point is the fetched remote tip, but only when the local default branch is
 *      contained in it (the local default branch ref itself is never moved);
 *   5. the ref is created through hardened git, read back, and only then recorded (a failed
 *      read-back or a transient recording failure leaves the row `preparing`).
 * @param {{store: any, planId: string, project: {repo: string, default_branch: string}, delivery: any, fetchBase: FetchBase|null, actor: string, git?: PlanBranchGit}} param0
 * @returns {Promise<{ok: boolean, sha?: string, created?: boolean, reason?: string, notLive?: boolean, transient?: boolean}>}
 */
export async function ensurePlanBranch({ store, planId, project, delivery, fetchBase, actor, git = { resolveCommit, isAncestor, createRef, checkRepo, refAbsent } }) {
  const repo = project.repo;
  // 0. The plan id must fit the plan branch pattern before anything is read or fetched.
  if (!PLAN_ID.test(planId)) return { ok: false, reason: `plan id ${JSON.stringify(planId)} does not fit the plan branch pattern` };

  // 1. The plan must exist and be live.
  const plan = store.getPlan(planId);
  if (!plan) return { ok: false, notLive: true, reason: `no such plan: ${planId}` };
  if (!isLivePlanState(plan.state)) return { ok: false, notLive: true, reason: `plan ${planId} is ${plan.state}; only a live plan gets a branch` };

  // 2. An existing branch is used as it is; the fetch is not called.
  if (plan.branch) {
    const tip = git.resolveCommit(repo, `refs/heads/${plan.branch}`);
    if (!tip) return { ok: false, reason: nullReason(git, repo, 'plan branch is missing') };
    if (plan.base_sha && (!SHA40.test(plan.base_sha) || !SHA40.test(tip))) {
      return { ok: false, reason: 'plan branch no longer contains its base' };
    }
    if (plan.base_sha) {
      const contains = compareCommits(git, repo, plan.base_sha, tip);
      if (contains.ok === false) return { ok: false, reason: contains.reason };
      if (!contains.value) return { ok: false, reason: 'plan branch no longer contains its base' };
    }
    // A crash between recording the branch on the plan and finishing its delivery row
    // leaves a `preparing` plan-branch row that nothing else finishes (this step returns
    // early, so the reconcile of step 3 never runs): finish it here when it matches.
    for (const row of store.listDeliveries({ plan: planId, state: 'preparing' })) {
      if (row.kind !== 'plan-branch') continue;
      const target = typeof row.target_sha === 'string' ? row.target_sha.toLowerCase() : null;
      if (target !== null && target === plan.base_sha && row.data?.ref === planBranchRef(planId)) {
        store.finishDelivery(row.id, 'done', null, actor);
      }
    }
    return { ok: true, sha: tip, created: false };
  }

  // 3. Reconcile a `preparing` plan-branch delivery against the actual refs, never redo it blindly.
  for (const row of store.listDeliveries({ plan: planId, state: 'preparing' })) {
    if (row.kind !== 'plan-branch') continue;
    const ref = row.data?.ref;
    const target = typeof row.target_sha === 'string' ? row.target_sha.toLowerCase() : null;
    const current = typeof ref === 'string' && ref ? git.resolveCommit(repo, ref) : null;
    if (current && target && SHA40.test(target) && current === target) {
      // (a) the ref landed exactly where the row said: record it and finish the row.
      try {
        store.setPlanBranch(planId, {
          branch: ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref,
          base: typeof row.data?.base === 'string' && row.data.base ? row.data.base : project.default_branch,
          baseSha: target,
          headSha: current,
        }, actor);
        store.finishDelivery(row.id, 'done', null, actor);
        return { ok: true, sha: current, created: false };
      } catch (error) {
        const message = String(error && error.message ? error.message : error);
        const planNow = store.getPlan(planId);
        if (!planNow || !isLivePlanState(planNow.state)) {
          // The plan is confirmed no longer live: the ref stays in place, the row is abandoned.
          store.finishDelivery(row.id, 'abandoned', { reason: 'plan left its live states', ref, error: message }, actor);
          return { ok: false, notLive: true, reason: `plan ${planId} left its live states before its branch could be recorded; the ref ${ref} was created and is left in place` };
        }
        // A transient recording failure with the plan still live: leave the row `preparing`
        // so a retry can adopt the ref that already exists (a fresh createRef would refuse it).
        return { ok: false, reason: `could not record the reconciled plan branch: ${message}` };
      }
    }
    if (!current) {
      // (b) A null read is proof that the ref was never created only when git positively
      // says the ref is absent: `checkRepo` only opens the inspection and runs no git
      // command, and resolveCommit also returns null for a rev-parse timeout or failure,
      // so the ref may exist. Abandon the row only on a positive absence; otherwise the
      // row stays `preparing` for a retry to adopt the ref instead of being abandoned.
      /** @type {{ok: boolean, error?: string}} */
      const check = (git.checkRepo ?? checkRepo)(repo);
      if (!check.ok) {
        return { ok: false, reason: `git could not open the repository: ${check.error}` };
      }
      if ((git.refAbsent ?? refAbsent)(repo, ref)) {
        store.finishDelivery(row.id, 'abandoned', { reason: 'ref was not created' }, actor);
        continue;
      }
      return { ok: false, reason: 'the plan ref could not be read; retry later' };
    }
    // (c) the ref exists at another commit: fail and leave the ref untouched.
    store.finishDelivery(row.id, 'failed', { ref, expected: target, actual: current }, actor);
    return { ok: false, reason: 'plan branch ref exists at an unexpected commit' };
  }

  // 4. The start point: the fetched remote tip, only when the local default branch is contained in it.
  if (!isDeliveryRemote(delivery?.remote)) return { ok: false, reason: `invalid delivery remote: ${JSON.stringify(delivery?.remote ?? null)}` };
  if (typeof delivery?.url !== 'string' || !delivery.url) return { ok: false, reason: 'delivery.url is not configured' };
  if (typeof fetchBase !== 'function') return { ok: false, reason: 'no fetch configured' };
  let fetched;
  try {
    fetched = await fetchBase({ repo, remote: delivery.remote, url: delivery.url, branch: project.default_branch });
  } catch (error) {
    return { ok: false, transient: true, reason: redactReason(`fetch failed: ${String(error && error.message ? error.message : error)}`) };
  }
  if (!fetched || fetched.ok !== true) return { ok: false, ...(fetched?.transient === true ? { transient: true } : {}), reason: String(fetched?.reason ?? 'fetch failed') };
  const sha = typeof fetched.sha === 'string' ? fetched.sha.toLowerCase() : '';
  if (!SHA40.test(sha)) return { ok: false, reason: `fetch returned an invalid sha: ${JSON.stringify(fetched.sha ?? null)}` };
  if (git.resolveCommit(repo, sha) !== sha) return { ok: false, reason: nullReason(git, repo, `the fetched commit ${sha} is not present in the repository`) };
  const local = git.resolveCommit(repo, fullRef(project.default_branch));
  if (!local) return { ok: false, reason: nullReason(git, repo, `the local base branch ${project.default_branch} does not resolve to a commit`) };
  let start = null;
  if (local === sha) start = sha;
  else if (SHA40.test(local)) {
    const contained = compareCommits(git, repo, local, sha);
    if (contained.ok === false) return { ok: false, reason: contained.reason };
    if (contained.value) start = sha;
  }
  if (!start) return { ok: false, reason: 'base is stale: the local default branch has commits the remote does not (or the two diverged)' };

  // 5. Create the ref: the delivery row is written before any ref exists, the ref is
  // created and read back, and only a matching read-back is recorded on the plan.
  const ref = planBranchRef(planId);
  const row = store.beginDelivery({ plan: planId, kind: 'plan-branch', beforeSha: null, targetSha: start, data: { ref, base: project.default_branch, remote: delivery.remote }, actor });
  /** @type {{ok: boolean, error?: string}} */
  const created = git.createRef(repo, ref, start);
  if (!created.ok) {
    store.finishDelivery(row.id, 'failed', { error: created.error }, actor);
    return { ok: false, reason: created.error };
  }
  const tip = git.resolveCommit(repo, ref);
  if (tip === null) {
    // The read-back is inconclusive (a git failure, not a mismatch): the ref may exist at
    // `start`, so the row stays `preparing` and a retry can adopt it instead of a fresh
    // createRef refusing the existing ref.
    return { ok: false, reason: nullReason(git, repo, 'the plan branch could not be read back after creation') };
  }
  if (tip !== start) {
    store.finishDelivery(row.id, 'failed', { error: `read-back mismatch: expected ${start}, got ${tip}` }, actor);
    return { ok: false, reason: 'plan branch read-back mismatch' };
  }
  // The plan can leave its live states while the fetch of step 4 was awaited (a replacement
  // plan, a goal change or an abandon submitted from another process); recording then throws.
  try {
    store.setPlanBranch(planId, { branch: planBranchName(planId), base: project.default_branch, baseSha: start, headSha: start }, actor);
  } catch (error) {
    const message = String(error && error.message ? error.message : error);
    const planNow = store.getPlan(planId);
    if (!planNow || !isLivePlanState(planNow.state)) {
      store.finishDelivery(row.id, 'abandoned', { reason: 'plan left its live states', ref, error: message }, actor);
      return { ok: false, notLive: true, reason: `plan ${planId} left its live states before its branch could be recorded; the ref ${ref} was created and is left in place` };
    }
    // A transient recording failure with the plan still live: leave the row `preparing` so a
    // retry can adopt the ref that createRef already made.
    return { ok: false, reason: `could not record the plan branch: ${message}` };
  }
  store.finishDelivery(row.id, 'done', null, actor);
  return { ok: true, sha: start, created: true };
}
