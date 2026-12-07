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
import crypto from 'node:crypto';

import { gitSafe } from './git.mjs';
import { tailOf } from './acceptance.mjs';
import { pathsOverlap } from './schema.mjs';
import { integrationEnabledFor } from './settings.mjs';

const HEX40 = /^[0-9a-f]{40}$/;
const USERINFO = /([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@]+@/g;

/** What integrateItem passes the seam: the assembled commit and where it came from. @typedef {{plan?: string, item?: string, commit?: string, tree?: string, parent?: string, mode?: string}} SeamInput */

/**
 * The bound claim release the seam needs (L3e-4 wires the real one in): it releases only the
 * claim that still carries the recorded token, and returns true when the claim is now not held
 * by that token (released, or already absent or replaced by a different token); it never
 * touches a claim whose current token differs. The dispatcher's own `releaseBoundClaim(item,
 * settings, token, stillCurrent)` cannot be passed as-is: it takes positional arguments and
 * returns undefined, and the real orch `release` command accepts an unbound release but rejects
 * an `expectedClaimToken` binding, so a release through `call` can never check the token
 * either. L3e-4 must write an adapter around `releaseBoundClaim` that verifies the claim
 * state under the package lock and returns the boolean this signature requires.
 * @typedef {(input: {wp: string, actor: string, token: string|null}) => Promise<boolean>|boolean} ReleaseBound
 */

/**
 * Locates the not-yet-removed worktree of a work package and slice, including one that has
 * only a resource and no worktree record yet (L3e-4 implements it over the resource listing).
 * Returns null when no such worktree exists; a returned object always carries a usable `id`.
 * @typedef {(input: {wp: string, slice: string}) => Promise<{id: string}|null>} LocateWorktree
 */

/**
 * The one place the seam shapes an error string: `scheme://user:pass@` userinfo is redacted to
 * `scheme://[redacted]@`, an external error is reduced to its first line capped at 300
 * characters, and a check log tail is only redacted (`cap` null) so its lines survive -- the
 * caller reads a larger tail, redacts it and only then keeps the last characters, so a
 * credential URL straddling the final boundary cannot survive as a password fragment.
 * @param {any} error
 * @param {number|null} [cap]
 */
const scrub = (error, cap = 300) => {
  const text = String(error instanceof Error ? error.message : error ?? 'unknown failure').replace(USERINFO, '$1[redacted]@');
  if (cap === null) return text;
  const line = text.split(/\r?\n/)[0] || 'unknown failure';
  return line.length > cap ? line.slice(0, cap) : line;
};

/**
 * Item ids whose seam is currently running in this process, with a running count (a concurrent
 * refused attempt for the same item must not unregister the running one). recoverSeamScratch
 * skips these items' records instead of destroying a live seam's state.
 * @type {Map<string, number>}
 */
const activeSeams = new Map();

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
 * Delete a kv record only while its stored value is still the exact string the caller read or
 * wrote last, so two recoveries (or a recovery and a new seam) can never delete each other's
 * record: 'deleted' when this actor's record was removed, 'absent' when no record is left, and
 * 'kept' when the stored value is someone else's (a racing actor replaced it), in which case
 * nothing is deleted. The read, the compare and the delete happen inside one `store.tx(...)`
 * when the store has one, otherwise synchronously with no await in between, which is atomic in
 * this single-threaded process. Throws when the store fails; never deletes a value the caller
 * does not name.
 * @param {any} store
 * @param {string} key
 * @param {string|null} expected
 * @returns {'deleted'|'absent'|'kept'}
 */
const deleteKvIfCurrent = (store, key, expected) => {
  const attempt = () => {
    const raw = store.kvGet(key);
    if (raw == null) return 'absent';
    if (raw !== expected) return 'kept';
    store.kvDelete(key);
    return 'deleted';
  };
  return typeof store.tx === 'function' ? store.tx(attempt) : attempt();
};

/**
 * Build the seam function integrateItem calls. The injected pieces are the dispatcher's own:
 * `call` is `this.call` (the orch CLI caller), `runSetup` the dispatcher's setup runner,
 * `runCheck` acceptance.mjs's command runner, `settings` a function returning the Foreman
 * settings (actor, acceptanceTimeoutSeconds, maxLogBytes), `dir` the Foreman state dir whose
 * `seam/` subdirectory holds the check logs, `releaseBound` the bound claim release and
 * `locateWorktree` the worktree locator (both required: the real orch `release` command
 * rejects an `expectedClaimToken` binding, so a release through `call` can never check the
 * token, and the dispatcher's `releaseBoundClaim` needs an adapter to match this signature).
 * @param {{store: any, call: (argv: string[], options?: any) => Promise<any>, runSetup: (item: any, project: any, run: any, worktree: string, settings: any) => Promise<any>, runCheck: (check: any, options: any) => Promise<any>, settings: () => any, dir: string, now?: () => number, releaseBound: ReleaseBound, locateWorktree: LocateWorktree}} o
 */
export function makeSeam({ store, call, runSetup, runCheck, settings, dir, now = () => Date.now(), releaseBound, locateWorktree }) {
  if (!store || typeof store !== 'object' || typeof call !== 'function' || typeof runSetup !== 'function' ||
      typeof runCheck !== 'function' || typeof settings !== 'function' || typeof dir !== 'string' || !dir ||
      typeof releaseBound !== 'function' || typeof locateWorktree !== 'function') {
    throw new Error('makeSeam needs a store, a call, a runSetup, a runCheck, a settings function, a state dir, a releaseBound and a locateWorktree');
  }
  /** @type {{store: any, call: any, runSetup: any, runCheck: any, settings: any, dir: string, now: () => number, releaseBound: ReleaseBound, locateWorktree: LocateWorktree}} */
  const ctx = { store, call, runSetup, runCheck, settings, dir, now, releaseBound, locateWorktree };
  return async function seam(/** @type {SeamInput | undefined} */ { plan, item, commit, tree, parent, mode } = {}) {
    try {
      return await runSeam({ ...ctx, plan, item, commit, tree, parent, mode });
    } catch (error) {
      // The seam never throws: anything unexpected is infrastructure trouble until proven otherwise.
      return { ok: false, error: `seam failed unexpectedly: ${scrub(error)}`, transient: true };
    }
  };
}

/**
 * The seam entry: it registers the item as active for the whole run, refuses to start on top
 * of a leftover scratch record, and unregisters in the outermost finally.
 * @param {{store: any, call: any, runSetup: any, runCheck: any, settings: () => any, dir: string, now: () => number, releaseBound: ReleaseBound, locateWorktree: LocateWorktree, plan?: string, item?: string, commit?: string, tree?: string, parent?: string, mode?: string}} ctx
 * @returns {Promise<{ok: true} | {ok: false, error: string, transient: boolean, check?: any}>}
 */
async function runSeam(ctx) {
  const { store, item } = ctx;
  if (typeof ctx.plan !== 'string' || !ctx.plan || typeof item !== 'string' || !item ||
      typeof ctx.commit !== 'string' || !HEX40.test(ctx.commit) || typeof ctx.tree !== 'string' || !HEX40.test(ctx.tree)) {
    return { ok: false, error: 'refused: the seam needs plan and item ids and 40-hex commit and tree ids', transient: false };
  }
  const kvKey = `seam-scratch:${item}`;
  // A leftover record from a crashed or failed-cleanup seam blocks a new one: recovery must
  // run first. A seam already running in this process owns its record and claim, so a
  // concurrent attempt for the same item is refused by the intent record write below, which
  // never overwrites the running seam's record.
  const alreadyActive = activeSeams.get(item) ?? 0;
  if (!alreadyActive) {
    let leftover;
    try {
      leftover = store.kvGet(kvKey);
    } catch (error) {
      return { ok: false, error: `the seam could not read its scratch record: ${scrub(error)}`, transient: true };
    }
    if (leftover != null) {
      return { ok: false, error: `a previous seam scratch for ${item} is still recorded; recovery must run first`, transient: true };
    }
  }
  activeSeams.set(item, alreadyActive + 1);
  try {
    return await seamBody({ ...ctx, kvKey });
  } finally {
    const remaining = (activeSeams.get(item) ?? 1) - 1;
    if (remaining > 0) activeSeams.set(item, remaining);
    else activeSeams.delete(item);
  }
}

/**
 * The seam body. Never throws for an expected failure; the wrapping `seam` also catches the
 * unexpected ones. The intent record (state `claiming`) is written before the claim so a
 * crash can never strand a claim without a record: a confirmed refusal deletes it again,
 * any other failed claim leaves it for recovery (publication is uncertain), a success
 * without a token leaves it for recovery to report, and only a token turns
 * it into the `creating` record. Cleanup runs on every path, removal first: the claim is
 * released only after the worktree is gone (a later bound removal needs the original token),
 * so a removal that failed while the worktree is still there intentionally keeps the claim
 * held and the scratch record in place (state `cleanup-failed`) for recoverSeamScratch,
 * while a removal that failed because the worktree is already gone proceeds to the
 * idempotent release. The record is deleted only when the worktree was gone AND the claim
 * released, and only while the stored record is still this seam's own exact last write.
 * @param {{store: any, call: any, runSetup: any, runCheck: any, settings: () => any, dir: string, now: () => number, releaseBound: ReleaseBound, locateWorktree: LocateWorktree, plan?: string, item?: string, commit?: string, tree?: string, parent?: string, mode?: string, kvKey: string}} ctx
 * @returns {Promise<{ok: true} | {ok: false, error: string, transient: boolean, check?: any}>}
 */
async function seamBody(ctx) {
  const { store, call, runSetup, runCheck, settings, dir, now, releaseBound, locateWorktree, plan, item, commit, tree, kvKey } = ctx;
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
    return { ok: false, error: `the seam could not read its records: ${scrub(error)}`, transient: true };
  }
  if (!itemRow || !planRow || !project) {
    return { ok: false, error: `the seam could not load item ${item}, plan ${plan} or its project`, transient: true };
  }
  if (itemRow.plan_id !== plan) {
    return { ok: false, error: `item ${item} does not belong to plan ${plan}`, transient: false };
  }
  // 2. The checks to run: this item's command checks first, then every overlapping
  // already-integrated predecessor's. Disjoint and cross-plan predecessors are not run.
  // The overlap uses the repository's verified case mode: on a case-insensitive
  // filesystem the same file can be named two ways, and the overlap check must treat
  // those as the same path or a predecessor's checks are silently skipped.
  // `core.ignorecase` is the mode git itself uses for path matching; an unset key
  // means the default, which git sets at repository creation (true on Windows and
  // macOS, false on Linux), and is read here as case-sensitive, matching the rest of
  // the Foreman. Unreadable means the repository cannot be inspected at all, which
  // is infrastructure trouble, not a verdict about the commit.
  const caseMode = gitSafe(project.repo, ['config', '--bool', 'core.ignorecase']);
  if (caseMode.status !== 0 && caseMode.status !== 1) {
    return { ok: false, error: `the seam could not determine the repository case mode: ${scrub(caseMode.stderr || (caseMode.error && caseMode.error.message) || 'git config failed')}`, transient: true };
  }
  const ignoreCase = caseMode.status === 0 && caseMode.stdout.trim() === 'true';
  let predecessors;
  try {
    predecessors = store.integratedItemsOfPlan(plan);
  } catch (error) {
    return { ok: false, error: `the seam could not list the plan's integrated items: ${scrub(error)}`, transient: true };
  }
  const allowlist = itemRow.spec?.allowlist ?? [];
  const overlapping = predecessors.filter((p) => p.id !== itemRow.id &&
    (p.spec?.allowlist ?? []).some((a) => allowlist.some((b) => pathsOverlap(a, b, ignoreCase))));
  const checks = [
    ...commandChecks(itemRow.spec).map((check) => ({ ...check, from: itemRow.id })),
    ...overlapping.flatMap((p) => commandChecks(p.spec).map((check) => ({ ...check, from: p.id }))),
  ];
  // 3. The per-run slice name: `seam-a<attempt>-<first 10 hex of sha1(item id)>-<6 random
  // hex>` stays within the 60-character slice limit whatever the item id, and the nonce keeps
  // a retry at the same attempt from colliding with a branch that survived a removed
  // worktree; the record keeps the real id.
  const wp = itemRow.wp || itemRow.id;
  const attempt = itemRow.attempt;
  const slice = `seam-a${attempt}-${crypto.createHash('sha1').update(itemRow.id).digest('hex').slice(0, 10)}-${crypto.randomBytes(3).toString('hex')}`;
  // The exact record string this seam wrote last; every delete below compares against it.
  let lastRaw = null;
  /** Write the scratch record only while it is absent or still this seam's own last write. */
  const putScratch = (next) => {
    try {
      const raw = store.kvGet(kvKey);
      if (raw != null && raw !== lastRaw) return false;
      const value = JSON.stringify(next);
      store.kvSet(kvKey, value);
      lastRaw = value;
      return true;
    } catch {
      return false;
    }
  };
  /** Delete the scratch record only while the stored value is still this seam's own last write. */
  const deleteScratch = () => deleteKvIfCurrent(store, kvKey, lastRaw);
  /** Drop the intent record after a claim that published nothing, and describe what became of it. */
  const dropIntent = () => {
    try {
      return deleteScratch() === 'kept'
        ? `; the seam scratch record for ${item} could not be deleted and was left in place`
        : '';
    } catch (error) {
      return `; the seam scratch record could not be deleted: ${scrub(error)}`;
    }
  };
  // 3b. The integration gate, rechecked immediately before the intent record and
  // the claim: git work happened between the dispatcher's check and this seam, and
  // an operator may have paused or switched integration off, or removed the project
  // from delivery, in the meantime. When the gate is off the seam takes nothing and
  // claims nothing; the transient result leaves the item integration-pending, so a
  // later tick retries it when the gate is back on. This narrows the race but does
  // not close it: the gate can still flip between this check and the claim, and
  // closing that would need the settings write serialised with claim acquisition.
  const gate = settings();
  if (gate.paused || gate.integratePlanItems !== true || !integrationEnabledFor(gate, itemRow.project)) {
    return { ok: false, error: 'refused: integration is off for this project (paused, switched off, or not delivery-enabled)', transient: true };
  }
  // The intent record, written BEFORE the claim so a crash between the claim and the
  // first record cannot strand the claim. A refusal or a failure that published no claim
  // deletes it again; a success without a token (or a crash before the update) leaves it in
  // state `claiming`, which recovery never removes anything for and only reports. The
  // claiming actor is recorded with it: recovery must release the claim as the actor that
  // took it, not as whoever the settings name when recovery runs.
  const intent = { state: 'claiming', wp, plan, commit, started: new Date(now()).toISOString(), slice, actor };
  if (!putScratch(intent)) {
    return { ok: false, error: `the seam could not record its scratch state: the store failed or another seam's record for ${item} is in the way`, transient: true };
  }
  // 4. Claim. Exit code 3 means someone else holds the package: nothing was created.
  let claim;
  try {
    claim = await call(['claim', wp, '--by', actor]);
  } catch (error) {
    // Whether the claim was published is unknown, so the `claiming` record stays for recovery.
    return { ok: false, error: `the seam claim failed: ${scrub(error)}`, transient: true };
  }
  if (!claim || !claim.ok) {
    // Exit code 3 is a refusal: someone else holds the package, so nothing was published
    // and the intent can go. A `resource-locked` result is a confirmed pre-publication
    // failure too: the package lock was held, so cmdClaim never ran and nothing was
    // published, and the intent can go so the next tick retries the claim. Any other
    // non-OK result is uncertain - the claim may have been published (for example, an
    // audit append failed after the claim itself succeeded) - so the `claiming` record
    // stays for recovery to report instead of stranding a claim that no record can name.
    const refused = claim && claim.exitCode === 3;
    const prePublication = claim && claim.code === 'resource-locked';
    const drop = refused || prePublication;
    const why = refused
      ? `the seam claim was refused: held by ${scrub(claim.out?.holder?.by ?? 'unknown')}`
      : prePublication
        ? 'the seam claim could not run: the package was locked by another operation'
        : `the seam claim failed: ${scrub((claim && (claim.error || claim.text)) || 'unknown failure')}`;
    return { ok: false, error: drop ? `${why}${dropIntent()}` : `${why}; the seam scratch record is kept for recovery because claim publication is uncertain`, transient: true };
  }
  const token = typeof claim.out?.token === 'string' && claim.out.token ? claim.out.token : null;
  if (!token) {
    // Nothing can be bound to the claim and no bound release exists, so the seam must not
    // proceed; the claim is left held for an operator because no token can name it safely,
    // and the `claiming` record stays for recovery to report.
    return { ok: false, error: `the seam claim on ${wp} succeeded without a token: nothing can be bound or released, so the claim is left held`, transient: true };
  }
  const bound = { expectedClaimToken: token };
  const scratch = { ...intent, state: 'creating', claimToken: token, item: itemRow.id };
  let worktreeId = null;
  let worktreePath = null;
  let outcome = null;
  /** Release the claim bound to the token; true when the claim is no longer held by it. */
  const releaseClaim = async () => {
    try {
      return (await releaseBound({ wp, actor, token })) === true;
    } catch {
      return false;
    }
  };
  /** Remove a worktree by id through the bound call. */
  const removeById = async (id) => {
    try {
      const r = await call(['worktree', 'remove', id, '--force', '--delete-branch', '--by', actor], bound);
      return !!r && r.ok === true;
    } catch {
      return false;
    }
  };
  /** After a failed removal, decide whether the worktree is really gone: true only when locateWorktree says null. */
  const worktreeGone = async () => {
    try {
      return (await locateWorktree({ wp, slice })) === null;
    } catch {
      return false;
    }
  };
  // The body assigns `outcome`; the cleanup below runs after it and may override it, so the
  // body returns through `await body()` instead of returning from inside the try.
  let cleanupError = null;
  const body = async () => {
    try {
      // 4b. Record the claim's token now that it exists: the intent record from before the
      // claim becomes the `creating` record recoverSeamScratch can act on after a crash at any
      // later point. `wp` and `slice` are recorded because recovery can re-derive neither
      // reliably.
      if (!putScratch(scratch)) {
        return { ok: false, error: `the seam could not update its scratch state: the store failed or another seam's record for ${item} is in the way`, transient: true };
      }
      // 5. A bound worktree at the assembled commit. Failure is infrastructure; cleanup still runs.
      let wt;
      try {
        wt = await call(['worktree', 'create', '--repo', project.repo, '--wp', wp, '--slice', slice, '--by', actor, '--base', commit], bound);
      } catch (error) {
        wt = { ok: false, error: scrub(error) };
      }
      if (!wt || !wt.ok || !wt.out?.path || !wt.out?.id) {
        return { ok: false, error: `the seam worktree create failed: ${scrub((wt && (wt.error || wt.text)) || 'unknown failure')}`, transient: true };
      }
      worktreeId = wt.out.id;
      worktreePath = wt.out.path;
      if (!putScratch({ ...scratch, state: 'present', worktreeId, path: worktreePath })) {
        return { ok: false, error: `the seam could not update its scratch state: the store failed or another seam's record for ${item} is in the way`, transient: true };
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
          setup = { ok: false, reason: scrub(error) };
        }
        if (!setup || setup.ok !== true) {
          return { ok: false, error: `the seam setup failed: ${scrub((setup && setup.reason) || 'unknown failure')}`, transient: true };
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
          result = { status: 'error', argv, error: scrub(error) };
        }
        const checkId = { item: check.from, index: i + 1, argv: argv.map((a) => (typeof a === 'string' ? scrub(a) : a)) };
        if (result.status !== 'pass') {
          const shown = scrub((Array.isArray(result.argv) ? result.argv : argv).join(' '));
          if (result.status === 'error') {
            return { ok: false, transient: true, check: checkId, error: `seam check ${i + 1} (${shown}) could not run (${scrub(result.error || 'unknown failure')})` };
          }
          const why = result.status === 'timeout' ? 'timed out' : `exited ${result.exit_code}`;
          // Redact the larger tail first, then keep the last 800 characters: a credential URL
          // straddling the boundary must not survive truncation as a password fragment.
          const tail = result.log ? scrub(tailOf(result.log, 4000), null).slice(-800) : '';
          return { ok: false, transient: false, check: checkId, error: `seam check ${i + 1} (${shown}) ${why}${tail ? '\n' + tail : ''}` };
        }
        const head = gitQuery(worktreePath, 'HEAD');
        const dirty = statusChanges(worktreePath, false);
        if (head === null || dirty === null) {
          return { ok: false, transient: true, check: checkId, error: `the seam could not verify the checkout of item ${itemRow.id} after check ${i + 1}` };
        }
        if (head !== commit || dirty) {
          return { ok: false, transient: false, check: checkId, error: `seam check ${i + 1} (${scrub(argv.join(' '))}) modified the checkout` };
        }
      }
      return { ok: true };
    } finally {
      // 9. Cleanup on every path, removal first: the claim is released only after the
      // worktree is gone (a later bound removal needs the original token), so a removal that
      // failed while the worktree is still there intentionally keeps the claim held and the
      // scratch record in place (state `cleanup-failed`) for recoverSeamScratch, and the whole
      // seam becomes a transient failure: a seam whose cleanup failed is not a pass. A removal
      // that failed because the worktree is already gone (and the claim with it) proceeds to
      // the idempotent release instead of stalling forever.
      let removed;
      let resolvedId = worktreeId;
      if (worktreeId) {
        removed = await removeById(worktreeId);
      } else {
        // Create may have failed after the real worktree existed, or the process may have
        // crashed before the record learned the id: locateWorktree decides. Null means no
        // worktree was ever created; a throw or an unusable answer means uncertain.
        let located = null;
        let certain = true;
        try {
          located = await locateWorktree({ wp, slice });
        } catch {
          certain = false;
        }
        if (!certain || (located !== null && (typeof located?.id !== 'string' || !located.id))) {
          removed = false;
        } else if (located === null) {
          removed = true;
        } else {
          resolvedId = located.id;
          removed = await removeById(located.id);
        }
      }
      if (!removed) {
        // The removal reported failure: the worktree may already be gone (a crash or an
        // operator removed it and released the claim), in which case the release is
        // idempotent and the record can be deleted; a worktree locate still finds means the
        // removal really failed, a throw means uncertain.
        removed = await worktreeGone();
      }
      if (!removed) {
        cleanupError = 'the seam cleanup failed (the worktree removal failed or its state is uncertain; the claim is intentionally kept so a bound removal can retry)';
        if (!putScratch({ ...scratch, state: 'cleanup-failed', worktreeId: resolvedId, path: worktreePath, failedAt: new Date(now()).toISOString() })) {
          cleanupError += '; the scratch record could not be updated';
        }
      } else {
        const released = await releaseClaim();
        if (!released) {
          cleanupError = 'the seam cleanup failed (the claim release failed; the record is kept for recovery)';
          if (!putScratch({ ...scratch, state: 'cleanup-failed', worktreeId: resolvedId, path: worktreePath, failedAt: new Date(now()).toISOString() })) {
            cleanupError += '; the scratch record could not be updated';
          }
        } else {
          // Delete the record only while the stored value is still this seam's own exact last
          // write; a racing actor's replacement record is not this seam's to delete.
          try {
            deleteScratch();
          } catch (error) {
            cleanupError = `the seam scratch record could not be deleted: ${scrub(error)}`;
          }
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
 * `seam-scratch:` kv record whose item has no seam running in this process, remove the
 * recorded worktree (by id, or through locateWorktree by wp and slice when the record
 * predates the id -- the real `worktree remove` takes an id, never a path) and release its
 * bound claim exactly like the seam's own cleanup: removal first, so a removal that failed
 * while the worktree is still there intentionally keeps the claim held and the record in
 * place, while a removal that failed because the worktree is already gone proceeds to the
 * idempotent release. A `claiming` record (the claim may be held without a recorded token)
 * and a tokenless record are never removed anything for: both are reported and kept for
 * manual inspection. The claim is released as the actor recorded with the scratch record:
 * the Foreman actor may have changed since the seam ran, and releasing as the current
 * actor would report success while the original claim is still held - so a record with no
 * actor is reported and kept instead. A record whose recovery fails is left in place and
 * reported; a record of an active seam is skipped, not touched. The record is deleted only
 * while its stored value is still the exact string this recovery read, so a racing actor's
 * replacement record is never deleted. Safe to call every tick and when nothing exists.
 * Never throws for an expected failure.
 * @param {{store: any, call: (argv: string[], options?: any) => Promise<any>, releaseBound: ReleaseBound, locateWorktree: LocateWorktree}} o
 * @returns {Promise<{recovered: string[], failed: {key: string | null, error: string}[], skipped: string[]}>}
 */
export async function recoverSeamScratch({ store, call, releaseBound, locateWorktree }) {
  const recovered = [];
  const failed = [];
  const skipped = [];
  if (!store || typeof store !== 'object' || typeof call !== 'function' ||
      typeof releaseBound !== 'function' || typeof locateWorktree !== 'function') {
    return { recovered, failed: [{ key: null, error: 'recoverSeamScratch needs a store, a call, a releaseBound and a locateWorktree' }], skipped };
  }
  let rows;
  try {
    rows = store.q("SELECT key, value FROM kv WHERE key LIKE 'seam-scratch:%' ORDER BY key").all();
  } catch (error) {
    return { recovered, failed: [{ key: null, error: scrub(error) }], skipped };
  }
  for (const row of rows) {
    const key = String(row.key);
    const item = key.slice('seam-scratch:'.length);
    if (activeSeams.get(item)) {
      skipped.push(key);
      continue;
    }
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
    const wp = typeof rec.wp === 'string' && rec.wp ? rec.wp : item;
    // A `claiming` record predates the claim token: a claim may be held that no recorded
    // token can name, so recovery never removes anything for it and never deletes it.
    if (rec.state === 'claiming') {
      failed.push({ key, error: `a claim may be held without a recorded token for ${wp}; inspect it with orch claims and release it by hand, then delete the record` });
      continue;
    }
    const token = typeof rec.claimToken === 'string' && rec.claimToken ? rec.claimToken : null;
    // A record without a token must never trigger removal: nothing can bind the removal or
    // the release to a claim, so the record is reported and kept for manual inspection.
    if (!token) {
      failed.push({ key, error: 'the seam scratch record has no claim token; inspect it by hand' });
      continue;
    }
    // The claim is released as the actor that took it, recorded with the scratch: the
    // settings actor may have changed since the seam ran, and a release as the current
    // actor would report success while the original claim is still held. A record with no
    // actor names nobody to release as, so it is reported and kept.
    const actor = typeof rec.actor === 'string' && rec.actor.trim() ? rec.actor : null;
    if (!actor) {
      failed.push({ key, error: 'the seam scratch record names no claiming actor; inspect it by hand' });
      continue;
    }
    const bound = { expectedClaimToken: token };
    const problems = [];
    /** After a failed removal, decide whether the worktree is really gone: true only when locateWorktree says null. */
    const goneAfterFailedRemoval = async () => {
      if (typeof rec.slice !== 'string' || !rec.slice) return false;
      try {
        return (await locateWorktree({ wp, slice: rec.slice })) === null;
      } catch {
        return false;
      }
    };
    // Removal first: a later bound removal needs the original token, so a failed or
    // uncertain removal keeps the claim held and the record in place.
    if (typeof rec.worktreeId === 'string' && rec.worktreeId) {
      let removed;
      try {
        removed = await call(['worktree', 'remove', rec.worktreeId, '--force', '--delete-branch', '--by', actor], bound);
      } catch (error) {
        removed = { ok: false, error: scrub(error) };
      }
      if (!removed || removed.ok !== true) {
        // The worktree may already be gone (and the claim with it): locate decides whether
        // the removal really failed or the record can proceed to the idempotent release.
        const gone = await goneAfterFailedRemoval();
        if (!gone) problems.push(`worktree remove failed: ${scrub((removed && (removed.error || removed.text)) || 'unknown failure')}; the claim is intentionally kept so a bound retry can release it`);
      }
    } else if (typeof rec.slice === 'string' && rec.slice) {
      let located = null;
      let certain = true;
      try {
        located = await locateWorktree({ wp, slice: rec.slice });
      } catch (error) {
        certain = false;
        problems.push(`the worktree could not be located: ${scrub(error)}; the claim is intentionally kept so a bound retry can release it`);
      }
      if (certain) {
        if (located === null) {
          // No worktree was ever created; only the claim is left to release.
        } else if (typeof located?.id === 'string' && located.id) {
          let removed;
          try {
            removed = await call(['worktree', 'remove', located.id, '--force', '--delete-branch', '--by', actor], bound);
          } catch (error) {
            removed = { ok: false, error: scrub(error) };
          }
          if (!removed || removed.ok !== true) {
            const gone = await goneAfterFailedRemoval();
            if (!gone) problems.push(`worktree remove failed: ${scrub((removed && (removed.error || removed.text)) || 'unknown failure')}; the claim is intentionally kept so a bound retry can release it`);
          }
        } else {
          problems.push('locateWorktree could not decide; the claim is intentionally kept so a bound retry can release it');
        }
      }
    } else {
      problems.push('the record names no worktree id and no slice to locate one; the claim is intentionally kept so a bound retry can release it');
    }
    if (problems.length) {
      failed.push({ key, error: problems.join('; ') });
      continue;
    }
    let released = false;
    try {
      released = (await releaseBound({ wp, actor, token })) === true;
    } catch (error) {
      problems.push(`claim release failed: ${scrub(error)}`);
    }
    if (!released && !problems.length) {
      problems.push('claim release failed: the bound release was refused or the claim is held by a different token');
    }
    if (problems.length) {
      failed.push({ key, error: problems.join('; ') });
      continue;
    }
    // Delete the record only while the stored value is still the exact string this recovery
    // read; a racing actor's replacement record is not this recovery's to delete.
    let deleted;
    try {
      deleted = deleteKvIfCurrent(store, key, row.value);
    } catch (error) {
      failed.push({ key, error: `the seam scratch record could not be deleted: ${scrub(error)}` });
      continue;
    }
    if (deleted === 'kept') {
      failed.push({ key, error: 'the seam scratch record changed while it was being recovered; it was left in place' });
      continue;
    }
    recovered.push(key);
  }
  return { recovered, failed, skipped };
}
