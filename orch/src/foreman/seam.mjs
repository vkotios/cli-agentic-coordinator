// The Foreman's integration seam (LANDING L3e-2): the real check that an assembled plan-tip
// commit integrates, run by integrateItem before any ref moves. After the review pass the
// item holds no claim (review dispatch released it for integration-pending), so the seam
// takes its own claim, creates its own bound worktree at the assembled commit, runs the
// project setup and the acceptance commands -- the item's own first, then every overlapping
// already-integrated predecessor's, so independently reviewed items whose combination breaks
// are caught here -- and cleans up after itself in a crash-recoverable way (a `seam-scratch:`
// kv record plus recoverSeamScratch). Nothing here is wired into the dispatcher yet; a later
// slice wires it in. The seam never throws for an expected failure: every outcome is a
// `{ok: true}` or `{ok: false, error, transient, ...}` result.

import path from 'node:path';

import { gitSafe } from './git.mjs';
import { tailOf } from './acceptance.mjs';
import { pathsOverlap } from './schema.mjs';

const HEX40 = /^[0-9a-f]{40}$/;

/** What integrateItem passes the seam: the assembled commit and where it came from. @typedef {{plan?: string, item?: string, commit?: string, tree?: string, parent?: string, mode?: string}} SeamInput */

/** One line of an unknown failure, for results that carry an `error`. */
const oneLine = (error) => String(error instanceof Error ? error.message : error ?? 'unknown failure').split(/\r?\n/)[0] || 'unknown failure';

/**
 * The argv checks of an acceptance list, as the dispatcher runs them: `command` and
 * `validator` checks both carry an argv and are executed; rubric checks are skipped (a
 * deterministic seam never grades them, and a rubric can never fail here).
 * @param {any} spec
 */
const commandChecks = (spec) => (Array.isArray(spec?.acceptance) ? spec.acceptance : [])
  .filter((check) => check && typeof check === 'object' && check.kind !== 'rubric' && Array.isArray(check.argv));

/** HEAD of a checkout, or the tree of HEAD with `tree`, or null when git could not tell. */
const gitQuery = (dir, arg) => {
  const r = gitSafe(dir, ['rev-parse', arg]);
  return r.status === 0 ? r.stdout.trim() : null;
};

/**
 * Does the checkout still sit at `commit` (and, when given, carry `tree`)?
 * @param {string} dir
 * @param {string} commit
 * @param {string} [tree]
 */
const headMatches = (dir, commit, tree) =>
  gitQuery(dir, 'HEAD') === commit && (tree === undefined || gitQuery(dir, 'HEAD^{tree}') === tree);

/**
 * Does `git status --porcelain` show changes? With `includeUntracked` false only tracked-file
 * changes count (a check may leave untracked output behind). Null when git could not tell.
 * @param {string} dir
 * @param {boolean} includeUntracked
 */
const statusChanges = (dir, includeUntracked) => {
  const args = ['status', '--porcelain', '--ignore-submodules=all'];
  if (!includeUntracked) args.push('--untracked-files=no');
  const r = gitSafe(dir, args);
  return r.status !== 0 ? null : r.stdout.split(/\r?\n/).some((line) => line.trim().length > 0);
};

/**
 * The bound claim release the dispatcher uses (`releaseBoundClaim`: it releases only a claim
 * that still carries the recorded token, under the work-package lock). The real orch caller
 * does not accept a claim binding on `release`, so L3e-4 injects this; without it the seam
 * falls back to an unbound `release` through `call`.
 * @typedef {(input: {wp: string, actor: string, token: string|null}) => Promise<boolean>|boolean} ReleaseBound
 */

/**
 * Build the seam function integrateItem calls. The injected pieces are the dispatcher's own:
 * `call` is `this.call` (the orch CLI caller), `runSetup` the dispatcher's setup runner,
 * `runCheck` acceptance.mjs's command runner, `settings` a function returning the Foreman
 * settings (actor, acceptanceTimeoutSeconds, maxLogBytes), `dir` the Foreman state dir whose
 * `seam/` subdirectory holds the check logs.
 * @param {{store: any, call: (argv: string[], options?: any) => Promise<any>, runSetup: (item: any, project: any, run: any, worktree: string, settings: any) => Promise<any>, runCheck: (check: any, options: any) => Promise<any>, settings: () => any, dir: string, now?: () => number, releaseBound?: ReleaseBound}} o
 */
export function makeSeam({ store, call, runSetup, runCheck, settings, dir, now = () => Date.now(), releaseBound = null }) {
  if (!store || typeof store !== 'object' || typeof call !== 'function' || typeof runSetup !== 'function' ||
      typeof runCheck !== 'function' || typeof settings !== 'function' || typeof dir !== 'string' || !dir) {
    throw new Error('makeSeam needs a store, a call, a runSetup, a runCheck, a settings function and a state dir');
  }
  /** @type {{store: any, call: any, runSetup: any, runCheck: any, settings: any, dir: string, now: () => number, releaseBound?: ReleaseBound|null, plan?: string, item?: string, commit?: string, tree?: string, parent?: string, mode?: string}} */
  const ctx = { store, call, runSetup, runCheck, settings, dir, now, releaseBound };
  return async function seam(/** @type {SeamInput | undefined} */ { plan, item, commit, tree, parent, mode } = {}) {
    try {
      return await runSeam({ ...ctx, plan, item, commit, tree, parent, mode });
    } catch (error) {
      // The seam never throws: anything unexpected is infrastructure trouble until proven otherwise.
      return { ok: false, error: `seam failed unexpectedly: ${oneLine(error)}`, transient: true };
    }
  };
}

/**
 * The seam body. Never throws for an expected failure; the wrapping `seam` also catches the
 * unexpected ones. Cleanup (worktree removal, claim release, scratch record) runs on every
 * path: the claim is never left held, and the scratch record is deleted only when the
 * worktree was removed AND the claim released.
 * @param {{store: any, call: any, runSetup: any, runCheck: any, settings: () => any, dir: string, now: () => number, releaseBound?: ReleaseBound|null, plan?: string, item?: string, commit?: string, tree?: string, parent?: string, mode?: string}} ctx
 * @returns {Promise<{ok: true} | {ok: false, error: string, transient: boolean, check?: any}>}
 */
async function runSeam(ctx) {
  const { store, call, runSetup, runCheck, settings, dir, now, releaseBound, plan, item, commit, tree } = ctx;
  if (typeof plan !== 'string' || !plan || typeof item !== 'string' || !item ||
      typeof commit !== 'string' || !HEX40.test(commit) || typeof tree !== 'string' || !HEX40.test(tree)) {
    return { ok: false, error: 'refused: the seam needs plan and item ids and 40-hex commit and tree ids', transient: false };
  }
  const s = settings();
  const actor = s?.actor;
  if (typeof actor !== 'string' || !actor.trim()) {
    return { ok: false, error: 'refused: the Foreman settings carry no actor', transient: false };
  }
  // 1. Records. A missing item, plan or project is infrastructure (the caller may have raced
  // an operator action), not a verdict about the commit.
  let itemRow, planRow, project;
  try {
    itemRow = store.getItem(item);
    planRow = store.getPlan(plan);
    project = itemRow ? store.getProject(itemRow.project) : null;
  } catch (error) {
    return { ok: false, error: `the seam could not read its records: ${oneLine(error)}`, transient: true };
  }
  if (!itemRow || !planRow || !project) {
    return { ok: false, error: `the seam could not load item ${item}, plan ${plan} or its project`, transient: true };
  }
  if (itemRow.plan_id !== plan) {
    return { ok: false, error: `item ${item} does not belong to plan ${plan}`, transient: false };
  }
  // 2. The checks to run: this item's command checks first, then every overlapping
  // already-integrated predecessor's. Disjoint and cross-plan predecessors are not run.
  let predecessors;
  try {
    predecessors = store.integratedItemsOfPlan(plan);
  } catch (error) {
    return { ok: false, error: `the seam could not list the plan's integrated items: ${oneLine(error)}`, transient: true };
  }
  const allowlist = itemRow.spec?.allowlist ?? [];
  const overlapping = predecessors.filter((p) => p.id !== itemRow.id &&
    (p.spec?.allowlist ?? []).some((a) => allowlist.some((b) => pathsOverlap(a, b))));
  const checks = [
    ...commandChecks(itemRow.spec).map((check) => ({ ...check, from: itemRow.id })),
    ...overlapping.flatMap((p) => commandChecks(p.spec).map((check) => ({ ...check, from: p.id }))),
  ];
  // 3. Claim. Exit code 3 means someone else holds the package: nothing was created.
  const wp = itemRow.wp || itemRow.id;
  const attempt = itemRow.attempt;
  let claim;
  try {
    claim = await call(['claim', wp, '--by', actor]);
  } catch (error) {
    return { ok: false, error: `the seam claim failed: ${oneLine(error)}`, transient: true };
  }
  if (!claim || !claim.ok) {
    if (claim && claim.exitCode === 3) {
      return { ok: false, error: `the seam claim was refused: held by ${claim.out?.holder?.by ?? 'unknown'}`, transient: true };
    }
    return { ok: false, error: `the seam claim failed: ${(claim && (claim.error || claim.text)) || 'unknown failure'}`, transient: true };
  }
  const token = typeof claim.out?.token === 'string' && claim.out.token ? claim.out.token : null;
  const bound = token ? { expectedClaimToken: token } : {};
  // 4. Persist ownership before anything is created, so recoverSeamScratch can find the
  // claim and the worktree after a crash. `wp` is recorded because the recovery cannot
  // re-derive it from the item row reliably enough to release the right claim.
  const kvKey = `seam-scratch:${itemRow.id}`;
  const scratch = { state: 'creating', claimToken: token, wp, plan, commit, started: new Date(now()).toISOString() };
  let kvWritten = false;
  let worktreeId = null;
  let worktreePath = null;
  let outcome = null;
  /** Release the claim bound to the token; `not-claimed` counts as released. */
  const releaseClaim = async () => {
    try {
      if (typeof releaseBound === 'function') return (await releaseBound({ wp, actor, token })) === true;
      const r = await call(['release', wp, '--by', actor], bound);
      return !!r && (r.ok === true || r.out?.release === 'not-claimed');
    } catch {
      return false;
    }
  };
  /** Remove the seam worktree through the bound call. */
  const removeWorktree = async () => {
    if (!worktreeId) return true;
    try {
      const r = await call(['worktree', 'remove', worktreeId, '--force', '--delete-branch', '--by', actor], bound);
      return !!r && r.ok === true;
    } catch {
      return false;
    }
  };
  // The body assigns `outcome`; the cleanup below runs after it and may override it, so the
  // body returns through `await body()` instead of returning from inside the try.
  let cleanupError = null;
  const body = async () => {
    try {
      try {
        store.kvSet(kvKey, JSON.stringify(scratch));
        kvWritten = true;
      } catch (error) {
        return { ok: false, error: `the seam could not record its scratch state: ${oneLine(error)}`, transient: true };
      }
      // 5. A bound worktree at the assembled commit. Failure is infrastructure; cleanup still runs.
      let wt;
      try {
        wt = await call(['worktree', 'create', '--repo', project.repo, '--wp', wp, '--slice', `seam-${itemRow.id}-a${attempt}`, '--by', actor, '--base', commit], bound);
      } catch (error) {
        wt = { ok: false, error: oneLine(error) };
      }
      if (!wt || !wt.ok || !wt.out?.path || !wt.out?.id) {
        return { ok: false, error: `the seam worktree create failed: ${(wt && (wt.error || wt.text)) || 'unknown failure'}`, transient: true };
      }
      worktreeId = wt.out.id;
      worktreePath = wt.out.path;
      try {
        store.kvSet(kvKey, JSON.stringify({ ...scratch, state: 'present', worktreeId, path: worktreePath }));
      } catch (error) {
        return { ok: false, error: `the seam could not update its scratch state: ${oneLine(error)}`, transient: true };
      }
      // 6. The checkout must really be the assembled commit with the assembled tree.
      if (!headMatches(worktreePath, commit, tree)) {
        return { ok: false, error: `the seam worktree for item ${itemRow.id} is not at ${commit} with tree ${tree}`, transient: true };
      }
      // 7. The project's setup, under a distinct synthetic run id so baseline files never
      // collide with a worker run's. A setup failure is infrastructure, not the item's fault.
      if (project.setup) {
        let setup;
        try {
          setup = await runSetup(itemRow, project, { id: `seam-${itemRow.id}-a${attempt}` }, worktreePath, s);
        } catch (error) {
          setup = { ok: false, reason: oneLine(error) };
        }
        if (!setup || setup.ok !== true) {
          return { ok: false, error: `the seam setup failed: ${(setup && setup.reason) || 'unknown failure'}`, transient: true };
        }
        const head = gitQuery(worktreePath, 'HEAD');
        const dirty = statusChanges(worktreePath, true);
        if (head !== commit || dirty !== false) {
          const why = head !== commit ? `HEAD moved to ${head ?? 'an unreadable commit'}` : 'the checkout is no longer clean';
          return { ok: false, error: `the seam setup left item ${itemRow.id}'s checkout dirty: ${why}`, transient: true };
        }
      }
      // 8. The checks, in order, stopping at the first non-pass. A fail or timeout is a real
      // acceptance failure (transient:false); an error (could not spawn) is infrastructure.
      // After each check the checkout must still be at the assembled commit with no
      // tracked-file change: a check that moved either is a real failure.
      for (let i = 0; i < checks.length; i++) {
        const check = checks[i];
        const argv = Array.isArray(check.argv) ? check.argv : [];
        const logFile = path.join(dir, 'seam', `${itemRow.id}-a${attempt}-${i + 1}.log`);
        let result;
        try {
          result = await runCheck(check, { root: worktreePath, logFile, defaultTimeoutS: s.acceptanceTimeoutSeconds, maxLogBytes: s.maxLogBytes });
        } catch (error) {
          result = { status: 'error', argv, error: oneLine(error) };
        }
        const checkId = { item: check.from, index: i + 1, argv };
        if (result.status !== 'pass') {
          const shown = (Array.isArray(result.argv) ? result.argv : argv).join(' ');
          if (result.status === 'error') {
            return { ok: false, transient: true, check: checkId, error: `seam check ${i + 1} (${shown}) could not run (${result.error || 'unknown failure'})` };
          }
          const why = result.status === 'timeout' ? 'timed out' : `exited ${result.exit_code}`;
          const tail = result.log ? tailOf(result.log) : '';
          return { ok: false, transient: false, check: checkId, error: `seam check ${i + 1} (${shown}) ${why}${tail ? '\n' + tail : ''}` };
        }
        const head = gitQuery(worktreePath, 'HEAD');
        const dirty = statusChanges(worktreePath, false);
        if (head === null || dirty === null) {
          return { ok: false, transient: true, check: checkId, error: `the seam could not verify the checkout of item ${itemRow.id} after check ${i + 1}` };
        }
        if (head !== commit || dirty) {
          return { ok: false, transient: false, check: checkId, error: `seam check ${i + 1} (${argv.join(' ')}) modified the checkout` };
        }
      }
      return { ok: true };
    } finally {
      // 9. Cleanup on every path: remove the worktree, release the claim, then drop the
      // scratch record only when both succeeded. A failed cleanup keeps the record (state
      // `cleanup-failed`) for recoverSeamScratch and turns the whole seam into a transient
      // failure: a seam whose cleanup failed is not a pass.
      const removed = await removeWorktree();
      const released = await releaseClaim();
      if (removed && released) {
        if (kvWritten) {
          try {
            store.kvDelete(kvKey);
          } catch (error) {
            cleanupError = `the seam scratch record could not be deleted: ${oneLine(error)}`;
          }
        }
      } else {
        cleanupError = `the seam cleanup failed (worktree ${removed ? 'removed' : 'removal failed'}, claim ${released ? 'released' : 'release failed'})`;
        try {
          store.kvSet(kvKey, JSON.stringify({
            ...scratch, state: 'cleanup-failed', worktreeId, path: worktreePath, failedAt: new Date(now()).toISOString(),
          }));
        } catch (error) {
          cleanupError += `; the scratch record could not be updated: ${oneLine(error)}`;
        }
      }
    }
  };
  outcome = await body();
  if (cleanupError) {
    const prior = outcome && !outcome.ok && typeof outcome.error === 'string' ? `; the seam had already failed: ${outcome.error.split(/\r?\n/)[0]}` : '';
    outcome = { ok: false, error: `${cleanupError}${prior}`, transient: true };
  }
  return /** @type {{ok: true} | {ok: false, error: string, transient: boolean, check?: any}} */ (outcome);
}

/**
 * Recover leftover seam scratch records after a crash or a failed cleanup (L3e-2): for every
 * `seam-scratch:` kv record, remove the recorded worktree (by id, or by path when only the
 * path is known) and release its bound claim exactly like the seam's own cleanup, then delete
 * the key. A record whose recovery fails is left in place and reported. Safe to call every
 * tick and when nothing exists. Never throws for an expected failure.
 * @param {{store: any, call: (argv: string[], options?: any) => Promise<any>, settings: () => any, releaseBound?: ReleaseBound|null}} o
 * @returns {Promise<{recovered: string[], failed: {key: string | null, error: string}[]}>}
 */
export async function recoverSeamScratch({ store, call, settings, releaseBound = null }) {
  const recovered = [];
  const failed = [];
  if (!store || typeof store !== 'object' || typeof call !== 'function' || typeof settings !== 'function') {
    return { recovered, failed: [{ key: null, error: 'recoverSeamScratch needs a store, a call and a settings function' }] };
  }
  let rows;
  try {
    rows = store.q("SELECT key, value FROM kv WHERE key LIKE 'seam-scratch:%' ORDER BY key").all();
  } catch (error) {
    return { recovered, failed: [{ key: null, error: oneLine(error) }] };
  }
  let actor = null;
  try {
    actor = settings()?.actor;
  } catch {
    actor = null;
  }
  if (typeof actor !== 'string' || !actor.trim()) {
    return { recovered, failed: rows.map((row) => ({ key: String(row.key), error: 'the Foreman settings carry no actor' })) };
  }
  for (const row of rows) {
    const key = String(row.key);
    let rec = null;
    try {
      rec = JSON.parse(row.value);
    } catch {
      rec = null;
    }
    if (!rec || typeof rec !== 'object') {
      failed.push({ key, error: 'the seam scratch record is unreadable' });
      continue;
    }
    const token = typeof rec.claimToken === 'string' && rec.claimToken ? rec.claimToken : null;
    const bound = token ? { expectedClaimToken: token } : {};
    const wp = typeof rec.wp === 'string' && rec.wp ? rec.wp : key.slice('seam-scratch:'.length);
    const target = rec.worktreeId ?? rec.path ?? null;
    const problems = [];
    if (target) {
      let removed = null;
      try {
        removed = await call(['worktree', 'remove', target, '--force', '--delete-branch', '--by', actor], bound);
      } catch (error) {
        removed = { ok: false, error: oneLine(error) };
      }
      if (!removed || removed.ok !== true) problems.push(`worktree remove failed: ${(removed && (removed.error || removed.text)) || 'unknown failure'}`);
    }
    let released = null;
    try {
      released = typeof releaseBound === 'function'
        ? { ok: (await releaseBound({ wp, actor, token })) === true, error: 'the bound release was refused' }
        : await call(['release', wp, '--by', actor], bound);
    } catch (error) {
      released = { ok: false, error: oneLine(error) };
    }
    if (!released || !(released.ok === true || released.out?.release === 'not-claimed')) {
      problems.push(`claim release failed: ${(released && (released.error || released.text)) || 'unknown failure'}`);
    }
    if (problems.length) {
      failed.push({ key, error: problems.join('; ') });
      continue;
    }
    try {
      store.kvDelete(key);
    } catch (error) {
      failed.push({ key, error: `the seam scratch record could not be deleted: ${oneLine(error)}` });
      continue;
    }
    recovered.push(key);
  }
  return { recovered, failed };
}
