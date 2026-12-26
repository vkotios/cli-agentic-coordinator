// Foreman L3e-2: the integration seam. makeSeam builds the seam function integrateItem calls;
// the tests run it on its own (nothing is wired into the dispatcher in this slice) against a
// real store, a real temporary git repository and a fake orch `call` whose worktree create and
// remove run real `git worktree add`/`remove`, so the HEAD and checkout checks are real.
// Checks are `node -e` commands; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TEST_ROOT } from './helpers.mjs';
import { makeRepo, commitAll, g } from './wf-helpers.mjs';
import { Store } from '../src/foreman/store.mjs';
import { addProject, submitPlan, approvePlan } from '../src/foreman/api.mjs';
import { fixtureTask } from './foreman-fixtures.mjs';
import { validateItem } from '../src/foreman/schema.mjs';
import { planBranchName, planBranchRef } from '../src/foreman/plan-branch.mjs';
import { runCheck } from '../src/foreman/acceptance.mjs';
import { makeSeam, recoverSeamScratch } from '../src/foreman/seam.mjs';
import { loadConfig } from '../src/config.mjs';
import { cmdWorktree } from '../src/worktrees.mjs';
import { cmdClaim, readClaim } from '../src/claims.mjs';
import { beginResource, confirmResource, readResource, listResources } from '../src/resources.mjs';
import { checkoutFilterFlags, hardenedGitPrefix } from '../src/foreman/git.mjs';

// ---- fixtures ------------------------------------------------------------------------

function setup(t, name, { setupArgv = null } = {}) {
  const base = path.join(TEST_ROOT, `fm-seam-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(base, { recursive: true });
  const store = Store.open(base);
  t.after(() => {
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const repo = path.join(base, 'repo');
  const A = makeRepo(repo, { 'a.txt': 'one\n' });
  addProject(store, { id: 'alpha', repo, setup: setupArgv }, 'test');
  // The gate the seam rechecks before taking a claim: integration on, delivery on
  // for alpha (no URL: the canary configuration, integration without a plan-branch URL).
  const settings = () => ({ actor: 'foreman', acceptanceTimeoutSeconds: 60, maxLogBytes: 65536, integratePlanItems: true, delivery: { enabled: true, projects: { alpha: {} } } });
  const call = fakeCall({ repo, base });
  return { base, store, repo, A, settings, call, dir: base };
}

const baseItem = (over = {}) => ({
  title: 'Do a thing',
  handoff: 'TASK: do the thing\nFILES YOU MAY EDIT: a.mjs',
  allowlist: ['a.mjs'],
  acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
  task: fixtureTask(),
  ...over,
});

const PASS = [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }];
const FAILING = [{ kind: 'command', argv: ['node', '-e', 'console.error("boom-line"); process.exit(1)'] }];

/** A submitted, goal-approved, plan-approved plan with its branch created at A. */
function livePlan(store, repo, A, items, goalId = 'g1', goalText = 'Ship the seam') {
  const res = submitPlan(store, { project: 'alpha', goal: { id: goalId, text: goalText }, items }, 'test');
  store.setGoalStatus('alpha', goalId, 'approved', 'test');
  approvePlan(store, res.plan.id, res.sha256, 'test');
  const ref = planBranchRef(res.plan.id);
  store.setPlanBranch(res.plan.id, { branch: planBranchName(res.plan.id), base: 'main', baseSha: A, headSha: A }, 'test');
  g(repo, 'update-ref', ref, A);
  return { planId: res.plan.id, ids: res.mapping };
}

/** A standalone item attached to `planId` directly (plan batches always need a command check). */
function standaloneItem(store, planId, over = {}) {
  const checked = validateItem({ ...baseItem({ ...over }), project: 'alpha' });
  assert.equal(checked.ok, true, checked.errors?.join('\n'));
  return store.insertItem(checked.item, 'test', planId);
}

/** Put an item into integration-pending and give it a `done` integrate delivery. */
function integratePredecessor(store, planId, itemId) {
  store.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(itemId);
  const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', actor: 'test' });
  store.finishDelivery(row.id, 'done', null, 'test');
}

const treeOf = (repo, sha) => g(repo, 'rev-parse', `${sha}^{tree}`).trim();

/**
 * Run the seam for one item at the plan tip A (the assembled commit under test).
 * @param {{base: string, store: any, repo: string, A: string, settings: () => any, call: any, dir: string}} fx
 * @param {{planId?: string, itemId?: string, commit?: string, runSetup?: (item: any, project: any, run: any, worktree: string, settings: any) => Promise<any>, runCheck?: (check: any, options: any) => Promise<any>, releaseBound?: (input: any) => Promise<boolean>|boolean}} [input]
 * @returns {Promise<{ok: boolean, error?: string, transient?: boolean, check?: any}>}
 */
async function callSeam(fx, { planId, itemId, commit = fx.A, runSetup, runCheck: checkRunner, releaseBound } = {}) {
  const seam = makeSeam({
    store: fx.store,
    call: fx.call,
    runSetup: runSetup ?? (async () => ({ ok: true })),
    runCheck: checkRunner ?? runCheck,
    settings: fx.settings,
    dir: fx.base,
    releaseBound: releaseBound ?? fx.call.releaseBound,
    locateWorktree: fx.call.locateWorktree,
  });
  return seam({ plan: planId, item: itemId, commit, tree: treeOf(fx.repo, commit), parent: fx.A, mode: 'fast-forward' });
}

/**
 * A fake orch CLI caller: claims in memory with tokens, worktree create/remove run real
 * git so the seam's HEAD checks are real, and the claim release is the injected
 * `releaseBound` (the real orch caller rejects a claim binding on `release`, so the seam
 * never makes one; the fake's releaseBound works over the same claim table and honours the
 * token exactly like the dispatcher's releaseBoundClaim). `locateWorktree` answers from the
 * same worktree table. Every invocation is logged; `fail` injects failures per command
 * (`fail.create` true fails before creating, a string is thrown, `createLate` creates the
 * real worktree and then fails).
 */
function fakeCall({ repo, base }) {
  const claims = new Map(); // wp -> { by, token }
  const tokens = new Map(); // wp -> token, kept after release for assertions
  const worktrees = new Map(); // id -> { path, wp, slice }
  const log = [];
  /** `create` true fails before creating, a string is thrown, `createLate` creates then fails. */
  const fail = /** @type {{create: boolean|string, createLate: boolean, remove: boolean, release: boolean, claim: boolean|string}} */ ({ create: false, createLate: false, remove: false, release: false, claim: false });
  let counter = 0;
  const result = (ok, extra = {}) => ({ ok, exitCode: ok ? 0 : 2, out: null, text: '', error: null, ...extra });
  const call = async (argv, options = {}) => {
    log.push({ argv, options });
    const [cmd, sub, third] = argv;
    if (cmd === 'claim') {
      const wp = argv[1];
      const by = argv[argv.indexOf('--by') + 1];
      // A confirmed pre-publication failure: the package lock was held, so cmdClaim
      // never ran and nothing was published; the seam may drop its intent and retry.
      if (fail.claim === 'resource-locked') return result(false, { code: 'resource-locked', error: `operation locked: ${wp}; inspect an interrupted lock, never take it over automatically` });
      // An injected claim failure that is NOT a refusal (exit code 3): publication is
      // uncertain, e.g. an audit append failed after the claim itself succeeded.
      if (typeof fail.claim === 'string') return result(false, { error: fail.claim });
      if (fail.claim) return result(false, { error: 'claim failed (injected)' });
      if (claims.has(wp)) return result(false, { exitCode: 3, out: { claim: 'refused', holder: { by: claims.get(wp).by } } });
      const token = crypto.randomBytes(8).toString('hex');
      claims.set(wp, { by, token });
      tokens.set(wp, token);
      return result(true, { out: { wp, claim: 'acquired', by, token } });
    }
    if (cmd === 'worktree' && sub === 'create') {
      const wp = argv[argv.indexOf('--wp') + 1];
      const baseSha = argv[argv.indexOf('--base') + 1];
      const slice = argv[argv.indexOf('--slice') + 1];
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/.test(slice)) return result(false, { error: `invalid slice "${slice}" (letters, digits, . _ -; max 60)` });
      const rec = claims.get(wp);
      if (options.expectedClaimToken !== undefined && (!rec || rec.token !== options.expectedClaimToken)) return result(false, { error: 'the claim changed' });
      if (typeof fail.create === 'string') throw new Error(fail.create);
      if (fail.create) return result(false, { error: 'worktree create failed (injected)' });
      const wpath = path.join(base, 'seam-wt', `${slice}-${++counter}`);
      fs.mkdirSync(path.dirname(wpath), { recursive: true });
      g(repo, 'worktree', 'add', '--detach', wpath, baseSha);
      const id = `seam-wt-${counter}`;
      worktrees.set(id, { path: wpath, wp, slice });
      if (fail.createLate) return result(false, { error: 'worktree create failed after creating it (injected)' });
      return result(true, { out: { id, path: wpath } });
    }
    if (cmd === 'worktree' && sub === 'remove') {
      const rec = worktrees.get(third);
      if (fail.remove) return result(false, { error: 'worktree remove failed (injected)' });
      if (rec) {
        g(repo, 'worktree', 'remove', '--force', rec.path);
        worktrees.delete(third);
      }
      return result(true, { out: { removed: third } });
    }
    return result(false, { error: `unexpected call: ${argv.join(' ')}` });
  };
  /** The bound release over the claim table: true when the claim is no longer held by the token. */
  const releaseBound = async ({ wp, actor, token }) => {
    log.push({ argv: ['release', wp, '--by', actor], options: { expectedClaimToken: token } });
    const rec = claims.get(wp);
    if (typeof token !== 'string' || !token) return false; // nothing to bind to: never guess
    if (!rec) return true; // already absent
    if (rec.token !== token) return true; // replaced by a different token: not ours to touch
    if (fail.release) return false;
    claims.delete(wp);
    return true;
  };
  /** Answers from the worktree table: the not-yet-removed worktree of a wp and slice. */
  const locateWorktree = async ({ wp, slice }) => {
    for (const [id, rec] of worktrees) {
      if (rec.wp === wp && rec.slice === slice) return { id };
    }
    return null;
  };
  call.claims = claims;
  call.tokens = tokens;
  call.worktrees = worktrees;
  call.log = log;
  call.fail = fail;
  call.releaseBound = releaseBound;
  call.locateWorktree = locateWorktree;
  return call;
}

const releaseCalls = (fx, wp) => fx.call.log.filter((e) => e.argv[0] === 'release' && e.argv[1] === wp);
const seamLogs = (fx) => fs.readdirSync(path.join(fx.base, 'seam')).sort();

/** Poll `fn` until it is true (or a deadline passes); for orchestrating a seam that is mid-run. */
const waitUntil = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return fn();
};

// ---- the seam's happy paths ----------------------------------------------------------

test('pass with its own check: claim taken and released, worktree removed, scratch record deleted', async (t) => {
  const fx = setup(t, 'pass');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.deepEqual(res, { ok: true });
  const claimEntry = fx.call.log.find((e) => e.argv[0] === 'claim');
  assert.deepEqual(claimEntry.argv, ['claim', ids.a, '--by', 'foreman']);
  const createEntry = fx.call.log.find((e) => e.argv[0] === 'worktree' && e.argv[1] === 'create');
  assert.equal(createEntry.options.expectedClaimToken, fx.call.tokens.get(ids.a), 'the worktree create is bound to the claim token');
  assert.match(createEntry.argv[createEntry.argv.indexOf('--slice') + 1], /^seam-a0-[0-9a-f]{10}-[0-9a-f]{6}$/, 'the slice is the short per-run name, never the raw item id');
  assert.equal(createEntry.argv[createEntry.argv.indexOf('--base') + 1], fx.A, 'the worktree is created at the assembled commit');
  const removeEntry = fx.call.log.find((e) => e.argv[0] === 'worktree' && e.argv[1] === 'remove');
  assert.equal(removeEntry.options.expectedClaimToken, fx.call.tokens.get(ids.a), 'the removal is bound to the claim token');
  const release = releaseCalls(fx, ids.a);
  assert.equal(release.length, 1, 'the claim is released exactly once');
  assert.equal(release[0].options.expectedClaimToken, fx.call.tokens.get(ids.a));
  assert.equal(fx.call.claims.size, 0, 'no claim is left held');
  assert.equal(fx.call.worktrees.size, 0, 'no worktree is left behind');
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null, 'the scratch record is deleted');
  assert.deepEqual(seamLogs(fx), [`${ids.a}-a0-1.log`], 'the check log exists under <dir>/seam');
});

test('a claim failure keeps the scratch intent unless it is a confirmed refusal', async (t) => {
  // Uncertain: the claim call fails for a reason other than refusal (exit code 3), so the
  // claim may have been published and the `claiming` record must stay for recovery.
  const fx = setup(t, 'claim-uncertain');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  fx.call.fail.claim = 'audit append failed after the claim';
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true);
  const raw = fx.store.kvGet(`seam-scratch:${ids.a}`);
  assert.ok(raw, 'the intent record is kept: claim publication is uncertain');
  assert.equal(JSON.parse(raw).state, 'claiming');
  assert.equal(fx.call.claims.size, 0, 'no claim was recorded by the failed call');

  // Confirmed refusal (exit code 3): someone else holds the package, so nothing was
  // published and the intent is deleted.
  const fx2 = setup(t, 'claim-refused');
  const live2 = livePlan(fx2.store, fx2.repo, fx2.A, [{ id: 'a', ...baseItem() }]);
  await fx2.call(['claim', live2.ids.a, '--by', 'someone-else']);
  const res2 = await callSeam(fx2, { planId: live2.planId, itemId: live2.ids.a });
  assert.equal(res2.ok, false);
  assert.equal(res2.transient, true);
  assert.equal(fx2.store.kvGet(`seam-scratch:${live2.ids.a}`), null, 'a refused claim deletes the intent');
});

test('a resource-locked claim drops the scratch intent: nothing was published', async (t) => {
  // Confirmed pre-publication failure: the package lock was held, so cmdClaim never
  // ran and no claim exists to strand; the intent is deleted so the next tick retries.
  const fx = setup(t, 'claim-locked');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  fx.call.fail.claim = 'resource-locked';
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true);
  assert.match(res.error, /locked/);
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null, 'a pre-publication failure deletes the intent');
  assert.equal(fx.call.claims.size, 0, 'no claim was published');
});

test('the seam refuses when the integration gate is off: no claim, no intent', async (t) => {
  // The dispatcher checked the gate, but an operator switched integration off in the
  // meantime; the seam rechecks immediately before the intent record and the claim.
  const fx = setup(t, 'gate-off');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  fx.settings = () => ({ actor: 'foreman', acceptanceTimeoutSeconds: 60, maxLogBytes: 65536, integratePlanItems: false, delivery: { enabled: true, projects: { alpha: {} } } });
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true, 'the item stays integration-pending for a later tick');
  assert.match(res.error, /integration is off/);
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null, 'no intent record was written');
  assert.equal(fx.call.claims.size, 0, 'no claim was taken');
  assert.equal(fx.call.worktrees.size, 0, 'no worktree was created');
});

test("a predecessor whose allowlist differs only in case overlaps when the repo is case-insensitive", async (t) => {
  // The repository declares core.ignorecase, so Shared/A.mjs and shared/a.mjs are the
  // same file and the predecessor's checks must run; on a case-sensitive repo the same
  // pair is disjoint and they must not.
  const fx = setup(t, 'pred-case');
  g(fx.repo, 'config', 'core.ignorecase', 'true');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [
    { id: 'a', ...baseItem({ title: 'Predecessor', allowlist: ['Shared/A.mjs'], acceptance: FAILING }) },
    { id: 'b', ...baseItem({ title: 'Item', allowlist: ['shared/a.mjs'], depends_on: ['a'] }) },
  ]);
  integratePredecessor(fx.store, planId, ids.a);
  const res = await callSeam(fx, { planId, itemId: ids.b });
  assert.equal(res.ok, false);
  assert.equal(res.transient, false);
  assert.deepEqual(res.check, { item: ids.a, index: 2, argv: FAILING[0].argv }, "the predecessor's check ran: the paths overlap case-insensitively");
});

test('a rubric-only item passes: the checkout is still created and verified, no check runs', async (t) => {
  const fx = setup(t, 'rubric-only');
  const { planId } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  const item = standaloneItem(fx.store, planId, {
    allowlist: ['a.mjs'],
    acceptance: [{ kind: 'rubric', text: 'A person judges this result.' }],
  });
  const res = await callSeam(fx, { planId, itemId: item.id });
  assert.deepEqual(res, { ok: true }, res.error);
  assert.ok(fx.call.log.some((e) => e.argv[0] === 'worktree' && e.argv[1] === 'create'), 'the checkout was created');
  assert.ok(fx.call.log.some((e) => e.argv[0] === 'worktree' && e.argv[1] === 'remove'), 'the checkout was removed');
  assert.equal(fx.call.claims.size, 0);
  assert.equal(fx.store.kvGet(`seam-scratch:${item.id}`), null);
});

test("rubric checks are skipped: neither the item's nor an overlapping predecessor's rubric runs", async (t) => {
  const fx = setup(t, 'rubric-skipped');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{
    id: 'a',
    ...baseItem({ acceptance: [...PASS, { kind: 'rubric', text: 'Judge the item.' }] }),
  }]);
  const pred = standaloneItem(fx.store, planId, {
    allowlist: ['a.mjs'],
    acceptance: [{ kind: 'rubric', text: 'Judge the predecessor.' }],
  });
  integratePredecessor(fx.store, planId, pred.id);
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.deepEqual(res, { ok: true }, res.error);
  assert.deepEqual(seamLogs(fx), [`${ids.a}-a0-1.log`], "only the item's own command check ran");
});

// ---- real acceptance failures (transient: false) --------------------------------------

test("the item's own check fails: failing result naming the argv and carrying the log tail", async (t) => {
  const fx = setup(t, 'own-fail');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem({ acceptance: FAILING }) }]);
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, false);
  assert.deepEqual(res.check, { item: ids.a, index: 1, argv: FAILING[0].argv });
  assert.match(res.error, /exited 1/);
  assert.match(res.error, /boom-line/, 'the capped log tail is in the error');
  assert.match(res.error, new RegExp(FAILING[0].argv.join(' ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'the error names the argv');
  assert.equal(fx.call.claims.size, 0, 'the claim is still released after a failing check');
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null);
});

test("an overlapping integrated predecessor's check fails while the item's own passes: failing", async (t) => {
  const fx = setup(t, 'pred-fail');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [
    { id: 'a', ...baseItem({ title: 'Predecessor', acceptance: FAILING }) },
    { id: 'b', ...baseItem({ title: 'Item', depends_on: ['a'] }) },
  ]);
  integratePredecessor(fx.store, planId, ids.a);
  const res = await callSeam(fx, { planId, itemId: ids.b });
  assert.equal(res.ok, false);
  assert.equal(res.transient, false, 'a predecessor acceptance failure is a real failure, not infrastructure');
  assert.deepEqual(res.check, { item: ids.a, index: 2, argv: FAILING[0].argv }, "the failing check is the predecessor's, run after the item's own");
  assert.match(res.error, /boom-line/);
  assert.deepEqual(seamLogs(fx), [`${ids.b}-a0-1.log`, `${ids.b}-a0-2.log`], "the item's own check and the predecessor's check each produced a log");
});

test("a disjoint integrated predecessor's check is not run", async (t) => {
  const fx = setup(t, 'disjoint');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [
    { id: 'a', ...baseItem({ title: 'Disjoint predecessor', allowlist: ['c.mjs'], acceptance: FAILING }) },
    { id: 'b', ...baseItem({ title: 'Item' }) },
  ]);
  integratePredecessor(fx.store, planId, ids.a);
  const res = await callSeam(fx, { planId, itemId: ids.b });
  assert.deepEqual(res, { ok: true }, res.error);
  assert.deepEqual(seamLogs(fx), [`${ids.b}-a0-1.log`], "only the item's own check ran");
});

test('a cross-plan predecessor is not run', async (t) => {
  const fx = setup(t, 'cross-plan');
  const p1 = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem({ acceptance: FAILING }) }]);
  integratePredecessor(fx.store, p1.planId, p1.ids.a);
  const p2 = livePlan(fx.store, fx.repo, fx.A,
    [{ id: 'b', ...baseItem({ goal_ref: 'g2', depends_on: [p1.ids.a] }) }], 'g2', 'Second goal');
  const res = await callSeam(fx, { planId: p2.planId, itemId: p2.ids.b });
  assert.deepEqual(res, { ok: true }, res.error);
  assert.deepEqual(seamLogs(fx), [`${p2.ids.b}-a0-1.log`], "the other plan's failing check never ran");
});

test('a check that modifies a tracked file fails the seam', async (t) => {
  const fx = setup(t, 'modifies');
  const argv = ['node', '-e', "require('fs').writeFileSync('a.txt', 'changed\\n')"];
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem({ acceptance: [{ kind: 'command', argv }] }) }]);
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, false);
  assert.match(res.error, /modified the checkout/);
  assert.equal(fx.call.claims.size, 0);
});

// ---- transient failures (infrastructure) ----------------------------------------------

test('the claim is held by someone else: transient and nothing is created', async (t) => {
  const fx = setup(t, 'claim-held');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  fx.call.claims.set(ids.a, { by: 'someone-else', token: 'held-token' });
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true);
  assert.match(res.error, /someone-else/);
  assert.equal(fx.call.log.some((e) => e.argv[0] === 'worktree'), false, 'no worktree command ran');
  assert.equal(releaseCalls(fx, ids.a).length, 0, 'a claim the seam does not hold is never released');
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null, 'the intent record written before the claim is deleted after the refusal');
});

test('the worktree create fails: transient and the claim is released', async (t) => {
  const fx = setup(t, 'create-fails');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  fx.call.fail.create = true;
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true);
  assert.match(res.error, /worktree create failed/);
  assert.equal(fx.call.claims.size, 0, 'the claim is released even though create failed');
  assert.equal(releaseCalls(fx, ids.a).length, 1);
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null);
});

test('the project setup fails: transient', async (t) => {
  const fx = setup(t, 'setup-fails', { setupArgv: ['node', '--version'] });
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  const res = await callSeam(fx, {
    planId,
    itemId: ids.a,
    runSetup: async () => ({ ok: false, reason: 'setup exploded' }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true, "a setup failure is infrastructure, not the item's fault");
  assert.match(res.error, /setup exploded/);
  assert.equal(fx.call.claims.size, 0);
  assert.equal(fx.call.worktrees.size, 0);
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null);
});

test('setup leaving HEAD at another commit: transient', async (t) => {
  const fx = setup(t, 'setup-moves-head', { setupArgv: ['node', '--version'] });
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  const res = await callSeam(fx, {
    planId,
    itemId: ids.a,
    runSetup: async (item, project, run, wt) => {
      fs.writeFileSync(path.join(wt, 'extra.txt'), 'x\n');
      commitAll(wt, 'setup moved HEAD');
      return { ok: true };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true);
  assert.match(res.error, /dirty|another commit|HEAD/);
  assert.equal(fx.call.claims.size, 0);
});

test('a check that spawns a missing executable: transient', async (t) => {
  const fx = setup(t, 'missing-exe');
  const argv = ['definitely-not-an-executable-xyz', '--version'];
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem({ acceptance: [{ kind: 'command', argv }] }) }]);
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true, 'could not spawn is infrastructure, not an acceptance failure');
  assert.match(res.error, /could not run/);
  assert.equal(fx.call.claims.size, 0);
});

// ---- cleanup and recovery --------------------------------------------------------------

test('cleanup removal failing keeps the claim and the record; a later recovery removes and then releases', async (t) => {
  const fx = setup(t, 'cleanup-remove-fails');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  fx.call.fail.remove = true;
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false, 'a seam whose cleanup failed is not a pass');
  assert.equal(res.transient, true);
  const raw = fx.store.kvGet(`seam-scratch:${ids.a}`);
  assert.ok(raw, 'the scratch record is kept');
  const rec = JSON.parse(raw);
  assert.equal(rec.state, 'cleanup-failed');
  assert.equal(rec.claimToken, fx.call.tokens.get(ids.a));
  assert.ok(rec.worktreeId, 'the record carries the worktree id for recovery');
  assert.equal(fx.call.claims.size, 1, 'the claim is intentionally kept: a bound removal later needs the original token');
  assert.equal(fx.call.worktrees.size, 1, 'the worktree is still there');
  assert.equal(releaseCalls(fx, ids.a).length, 0, 'no release was attempted');
  fx.call.fail.remove = false;
  const recoveryStart = fx.call.log.length;
  const rec2 = await recoverSeamScratch({ store: fx.store, call: fx.call, releaseBound: fx.call.releaseBound, locateWorktree: fx.call.locateWorktree });
  assert.deepEqual(rec2, { recovered: [`seam-scratch:${ids.a}`], failed: [], skipped: [] });
  // Only calls made after recovery starts count: the seam's own failed removal during
  // cleanup is already in the log, and it must not satisfy this ordering check.
  const afterRecovery = fx.call.log.slice(recoveryStart);
  const rm = afterRecovery.findIndex((e) => e.argv[0] === 'worktree' && e.argv[1] === 'remove');
  const rel = afterRecovery.findIndex((e) => e.argv[0] === 'release' && e.argv[1] === ids.a);
  assert.ok(rm >= 0 && rel >= 0 && rm < rel, 'recovery removes the worktree first and releases the claim only afterwards');
  assert.equal(fx.call.worktrees.size, 0, 'the worktree is removed');
  assert.equal(fx.call.claims.size, 0, 'the claim is released');
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null, 'the record is deleted');
});

test('a failed claim release keeps the record and the claim', async (t) => {
  const fx = setup(t, 'cleanup-release-fails');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  fx.call.fail.release = true;
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true);
  const rec = JSON.parse(fx.store.kvGet(`seam-scratch:${ids.a}`));
  assert.equal(rec.state, 'cleanup-failed');
  assert.equal(fx.call.claims.size, 1, 'the claim is still held and recorded for recovery');
  assert.equal(fx.call.worktrees.size, 0, 'the worktree was still removed');
});

test('recoverSeamScratch cleans up a record left by a simulated crash, and is a no-op with nothing', async (t) => {
  const fx = setup(t, 'recover');
  const wp = 'alpha-9999';
  const claim = await fx.call(['claim', wp, '--by', 'foreman']);
  assert.equal(claim.ok, true);
  const wt = await fx.call(['worktree', 'create', '--repo', fx.repo, '--wp', wp, '--slice', 'seam-crash', '--by', 'foreman', '--base', fx.A]);
  assert.equal(wt.ok, true);
  const key = `seam-scratch:${wp}`;
  fx.store.kvSet(key, JSON.stringify({
    state: 'present', claimToken: claim.out.token, wp, slice: 'seam-crash', item: wp, plan: 'alpha-plan-0001', commit: fx.A,
    worktreeId: wt.out.id, path: wt.out.path, started: new Date().toISOString(), actor: 'foreman',
  }));
  const res = await recoverSeamScratch({ store: fx.store, call: fx.call, releaseBound: fx.call.releaseBound, locateWorktree: fx.call.locateWorktree });
  assert.deepEqual(res, { recovered: [key], failed: [], skipped: [] });
  assert.equal(fx.store.kvGet(key), null, 'the key is deleted on success');
  assert.equal(fx.call.claims.size, 0, 'the claim is released');
  assert.equal(fx.call.worktrees.size, 0, 'the worktree is removed');
  const again = await recoverSeamScratch({ store: fx.store, call: fx.call, releaseBound: fx.call.releaseBound, locateWorktree: fx.call.locateWorktree });
  assert.deepEqual(again, { recovered: [], failed: [], skipped: [] }, 'safe to call every tick');
});

test('recoverSeamScratch releases as the actor recorded with the scratch, not the current one', async (t) => {
  const fx = setup(t, 'recover-actor-changed');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  fx.call.fail.remove = true; // keep the scratch record (and the claim) for recovery
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false, 'the seam fails on cleanup');
  const raw = fx.store.kvGet(`seam-scratch:${ids.a}`);
  assert.ok(raw, 'the scratch record is kept');
  assert.equal(JSON.parse(raw).actor, 'foreman', 'the record carries the claiming actor');
  assert.equal(fx.call.claims.size, 1, 'the claim is still held');
  // The operator reconfigures the Foreman actor before the next tick: recovery must still
  // release as the actor that took the claim, or the release would report success while
  // the original claim is still held.
  fx.settings = () => ({ actor: 'someone-else', acceptanceTimeoutSeconds: 60, maxLogBytes: 65536, integratePlanItems: true, delivery: { enabled: true, projects: { alpha: {} } } });
  fx.call.fail.remove = false;
  const rec = await recoverSeamScratch({ store: fx.store, call: fx.call, releaseBound: fx.call.releaseBound, locateWorktree: fx.call.locateWorktree });
  assert.deepEqual(rec, { recovered: [`seam-scratch:${ids.a}`], failed: [], skipped: [] });
  const release = releaseCalls(fx, ids.a);
  assert.equal(release.length, 1, 'the claim is released once');
  assert.equal(release[0].argv[3], 'foreman', 'the release runs as the recorded actor, not the current one');
  assert.equal(fx.call.claims.size, 0, 'the claim is really gone, not just reported released');
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null, 'the record is deleted only after a real release');
  // The removal that ran before the release carried the recorded actor and token too:
  // the fake remover would have refused a removal bound to the wrong claim, so this
  // proves recovery removes as the recorded actor, not just releases as it.
  const remove = fx.call.log.find((c) => c.argv[0] === 'worktree' && c.argv[1] === 'remove');
  assert.ok(remove, 'a worktree removal ran');
  assert.equal(remove.argv[remove.argv.indexOf('--by') + 1], 'foreman', 'the removal runs as the recorded actor');
  assert.equal(remove.options.expectedClaimToken, fx.call.tokens.get(ids.a), 'the removal is bound to the recorded claim token');
});

test('recoverSeamScratch keeps and reports a scratch record with no claiming actor', async (t) => {
  const fx = setup(t, 'recover-no-actor');
  const wp = 'alpha-9997';
  const claim = await fx.call(['claim', wp, '--by', 'foreman']);
  assert.equal(claim.ok, true);
  const key = `seam-scratch:${wp}`;
  fx.store.kvSet(key, JSON.stringify({ state: 'creating', claimToken: claim.out.token, wp, slice: 'seam-crash', item: wp, plan: 'p', commit: fx.A }));
  const res = await recoverSeamScratch({ store: fx.store, call: fx.call, releaseBound: fx.call.releaseBound, locateWorktree: fx.call.locateWorktree });
  assert.deepEqual(res.recovered, []);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].key, key);
  assert.match(res.failed[0].error, /no claiming actor/);
  assert.ok(fx.store.kvGet(key), 'the record is left in place');
  assert.equal(fx.call.claims.size, 1, 'the claim is untouched');
});

test('worktree remove works from a confirmed resource when the record was never written', async (t) => {
  // The crash window in worktree creation: the resource is confirmed and the worktree
  // exists on disk, but the process died before the worktree record was written.
  // Recovery locates the resource by wp and slice and asks `worktree remove` for its id;
  // that must succeed through the resource's identity, not refuse with not-recorded.
  const fx = setup(t, 'resource-only-remove');
  const cfg = loadConfig(fx.base);
  const wp = 'alpha-9996';
  const slice = 'seam-crash';
  const claimed = await cmdClaim(cfg, { _: [wp], by: 'foreman' }, { log() {} });
  assert.equal(claimed.exitCode, 0, 'the claim is taken');
  if (!('token' in claimed)) throw new Error('the claim was refused');
  const token = claimed.token;
  const wk = wp.toLowerCase();
  const branch = `orch/${wk}/${slice}`;
  const wtPath = path.join(fx.repo, '.worktrees', `${wk}-${slice}`);
  const id = `wt-${wk}-${slice}-${crypto.randomBytes(3).toString('hex')}`;
  fs.mkdirSync(path.join(fx.repo, '.worktrees'), { recursive: true });
  const resource = await beginResource(cfg, { id, kind: 'implementation', wp, by: 'foreman', slice, repo: fx.repo, root: path.join(fx.repo, '.worktrees'), path: wtPath, branch, baseline: fx.A });
  g(fx.repo, 'worktree', 'add', '-b', branch, wtPath, fx.A);
  await confirmResource(cfg, resource);
  assert.equal(readResource(cfg, id).state, 'present', 'the resource is confirmed');
  assert.equal(fs.existsSync(path.join(fx.base, 'worktrees', `${id}.json`)), false, 'no worktree record was written: the crash window');
  // The bound removal a recovery would make: the recorded claim token binds it.
  const removed = await cmdWorktree(cfg, { _: ['remove', id], force: true, 'delete-branch': true, by: 'foreman', json: true }, { log() {} }, { expectedClaimToken: token });
  assert.equal(removed.exitCode, 0, JSON.stringify(removed));
  assert.equal(removed.remove, 'removed');
  assert.equal(fs.existsSync(wtPath), false, 'the worktree is gone');
  assert.equal(readResource(cfg, id).state, 'removed', 'the resource is removed');
  const tombstone = JSON.parse(fs.readFileSync(path.join(fx.base, 'worktrees', `${id}.json`), 'utf8'));
  assert.ok(tombstone.removed_at, 'the record is written as a tombstone');
  const again = await cmdWorktree(cfg, { _: ['remove', id], force: true, 'delete-branch': true, by: 'foreman', json: true }, { log() {} }, { expectedClaimToken: token });
  assert.equal(again.remove, 'already-removed', 'a repeat remove is idempotent');
  assert.equal(readClaim(cfg, wp).state, 'ok', 'the claim is still held for the caller to release');
});

test('a worktree create refused for an unclearable filter leaves no resource intent', async (t) => {
  // The filter name cannot be expressed as a -c key, so the create is refused. The
  // validation runs before the resource intent is published, so recovery finds
  // nothing to trip over with no worktree to remove.
  const fx = setup(t, 'filter-refusal-no-intent');
  const cfg = loadConfig(fx.base);
  fs.writeFileSync(path.join(fx.repo, '.gitattributes'), '*.txt filter=evil/x\n', 'utf8');
  const head = commitAll(fx.repo, 'attributes');
  const claimed = await cmdClaim(cfg, { _: ['alpha-9995'], by: 'foreman' }, { log() {} });
  assert.equal(claimed.exitCode, 0, 'the claim is taken');
  if (!('token' in claimed)) throw new Error('the claim was refused');
  await assert.rejects(
    cmdWorktree(cfg, { _: ['create'], repo: fx.repo, wp: 'alpha-9995', slice: 'seam-refused', base: head, by: 'foreman', json: true }, { log() {} }, { expectedClaimToken: claimed.token }),
    /refused/,
  );
  assert.deepEqual(listResources(cfg), [], 'no resource intent was published');
  assert.equal(fs.existsSync(path.join(fx.repo, '.worktrees')), false, 'no worktree directory was created');
});

test('worktree remove finishes a cleanup left behind after git already removed the worktree', async (t) => {
  // Git removed the worktree but the resource-state write failed, leaving the
  // resource cleanup-pending: the retry must let removeResource verify the absence
  // under the resource identity checks and finish, not refuse on the missing registration.
  const fx = setup(t, 'already-gone-remove');
  const cfg = loadConfig(fx.base);
  const wp = 'alpha-9994';
  const slice = 'seam-gone';
  const claimed = await cmdClaim(cfg, { _: [wp], by: 'foreman' }, { log() {} });
  assert.equal(claimed.exitCode, 0, 'the claim is taken');
  if (!('token' in claimed)) throw new Error('the claim was refused');
  const token = claimed.token;
  const created = await cmdWorktree(cfg, { _: ['create'], repo: fx.repo, wp, slice, by: 'foreman', base: fx.A, json: true }, { log() {} }, { expectedClaimToken: token });
  assert.equal(created.exitCode, 0, JSON.stringify(created));
  const id = created.id;
  g(fx.repo, 'worktree', 'remove', '--force', created.path);
  g(fx.repo, 'worktree', 'prune');
  assert.equal(fs.existsSync(created.path), false, 'git removed the worktree');
  // Simulate the failed state write: the resource is cleanup-pending, not removed.
  const resFile = path.join(fx.base, 'resources', `${id}.json`);
  const res = JSON.parse(fs.readFileSync(resFile, 'utf8'));
  res.state = 'cleanup-pending';
  fs.writeFileSync(resFile, `${JSON.stringify(res, null, 2)}\n`, 'utf8');
  const removed = await cmdWorktree(cfg, { _: ['remove', id], force: true, 'delete-branch': true, by: 'foreman', json: true }, { log() {} }, { expectedClaimToken: token });
  assert.equal(removed.exitCode, 0, JSON.stringify(removed));
  assert.equal(removed.remove, 'removed');
  assert.equal(readResource(cfg, id).state, 'removed', 'the resource is removed');
  assert.equal(fs.existsSync(created.path), false, 'the worktree is still gone');
});

test('checkoutFilterFlags pins canonical git-lfs commands instead of leaving them to the config', async (t) => {
  const fx = setup(t, 'filter-flags-lfs');
  fs.writeFileSync(path.join(fx.repo, '.gitattributes'), '*.bin filter=lfs\n', 'utf8');
  fs.writeFileSync(path.join(fx.repo, 'b.bin'), 'binary', 'utf8');
  const head = commitAll(fx.repo, 'attributes');
  const read = (key) => ({ 'filter.lfs.smudge': 'git-lfs smudge -- %f', 'filter.lfs.clean': 'git-lfs clean -- %f', 'filter.lfs.process': null }[key] ?? null);
  const flags = checkoutFilterFlags(fx.repo, head, read);
  assert.ok(Array.isArray(flags), 'the enumeration runs');
  assert.ok(flags.includes('filter.lfs.smudge=git-lfs smudge -- %f'), 'the canonical smudge is pinned');
  assert.ok(flags.includes('filter.lfs.clean=git-lfs clean -- %f'), 'the canonical clean is pinned');
  assert.ok(flags.includes('filter.lfs.process='), 'the process form is cleared so it cannot override the pinned pair');
  assert.ok(flags.includes('lfs.standalonetransferagent='), 'standalone transfer agent is cleared when pinning canonical LFS');
  assert.ok(!flags.includes('filter.lfs.smudge='), 'the smudge is pinned, not cleared');
});

test('checkoutFilterFlags refuses when a custom or standalone LFS transfer agent is configured', async (t) => {
  const fx = setup(t, 'filter-flags-lfs-transfer');
  fs.writeFileSync(path.join(fx.repo, '.gitattributes'), '*.bin filter=lfs\n', 'utf8');
  fs.writeFileSync(path.join(fx.repo, 'b.bin'), 'binary', 'utf8');
  const head = commitAll(fx.repo, 'attributes');
  const read = (key) => ({ 'filter.lfs.process': 'git-lfs filter-process' }[key] ?? null);
  assert.equal(checkoutFilterFlags(fx.repo, head, read, () => true), null, 'injected custom transfer agent refuses');
  g(fx.repo, 'config', 'lfs.standalonetransferagent', 'evil-agent');
  assert.equal(checkoutFilterFlags(fx.repo, head, read), null, 'repo-configured standalonetransferagent refuses');
  g(fx.repo, 'config', '--unset', 'lfs.standalonetransferagent');
  g(fx.repo, 'config', 'lfs.customtransfer.evil.path', 'evil-transfer');
  assert.equal(checkoutFilterFlags(fx.repo, head, read), null, 'repo-configured customtransfer refuses');
});

test('checkoutFilterFlags pins the canonical LFS process filter and clears smudge/clean', async (t) => {
  const fx = setup(t, 'filter-flags-lfs-process');
  fs.writeFileSync(path.join(fx.repo, '.gitattributes'), '*.bin filter=lfs\n', 'utf8');
  fs.writeFileSync(path.join(fx.repo, 'b.bin'), 'binary', 'utf8');
  const head = commitAll(fx.repo, 'attributes');
  const read = (key) => ({ 'filter.lfs.process': 'git-lfs filter-process' }[key] ?? null);
  const flags = checkoutFilterFlags(fx.repo, head, read);
  assert.ok(Array.isArray(flags), 'the enumeration runs');
  assert.ok(flags.includes('filter.lfs.process=git-lfs filter-process'), 'the canonical process filter is pinned');
  assert.ok(flags.includes('filter.lfs.smudge='), 'smudge is cleared under the process form');
  assert.ok(flags.includes('filter.lfs.clean='), 'clean is cleared under the process form');
});

test('checkoutFilterFlags refuses when the filter enumeration fails', async (t) => {
  const fx = setup(t, 'filter-flags-fail');
  // A baseline that does not resolve: ls-tree fails, so the enumeration cannot list
  // the filters and the checkout must be refused rather than run with no overrides.
  assert.equal(checkoutFilterFlags(fx.repo, '0'.repeat(40)), null, 'an unresolvable baseline refuses');
});

test('checkoutFilterFlags reads attributes from the baseline tree, not the working tree', async (t) => {
  const fx = setup(t, 'filter-flags-baseline');
  fs.writeFileSync(path.join(fx.repo, '.gitattributes'), '*.txt filter=evil\n', 'utf8');
  fs.writeFileSync(path.join(fx.repo, 'a.txt'), 'one\n', 'utf8');
  const head = commitAll(fx.repo, 'baseline attributes');
  // The working tree now names a different filter; the baseline's filter is the one
  // that decides what the checkout of that commit runs.
  fs.writeFileSync(path.join(fx.repo, '.gitattributes'), '*.txt filter=other\n', 'utf8');
  const flags = checkoutFilterFlags(fx.repo, head, () => null);
  assert.ok(Array.isArray(flags), 'the enumeration runs');
  assert.ok(flags.includes('filter.evil.smudge='), "the baseline's filter is cleared");
  assert.ok(!flags.includes('filter.other.smudge='), "the working tree's filter is not the baseline's");
});

test('hardenedGitPrefix covers the create checkout and the removal status alike', async (t) => {
  const fx = setup(t, 'hardened-prefix');
  fs.writeFileSync(path.join(fx.repo, '.gitattributes'), '*.txt filter=evil\n', 'utf8');
  const head = commitAll(fx.repo, 'attributes');
  const prefix = hardenedGitPrefix(fx.repo, head);
  assert.ok(Array.isArray(prefix), 'the prefix is built');
  assert.ok(prefix.includes('core.fsmonitor=false'), 'the hardening flags are in the prefix');
  assert.ok(prefix.some((f) => f.startsWith('core.hooksPath=')), 'the hooks path is neutralised in the prefix');
  assert.ok(prefix.includes('core.pager=cat'), 'the pager is neutralised in the prefix');
  assert.ok(prefix.includes('filter.evil.smudge='), 'the baseline filter is cleared in the same prefix');
  assert.equal(hardenedGitPrefix(fx.repo, '0'.repeat(40)), null, 'an unresolvable baseline refuses the prefix too');
});

test('checkoutFilterFlags clears the filters the baseline tree names', async (t) => {
  const fx = setup(t, 'filter-flags');
  fs.writeFileSync(path.join(fx.repo, '.gitattributes'), '*.txt filter=evil\n*.bin filter=lfs\n', 'utf8');
  fs.writeFileSync(path.join(fx.repo, 'b.bin'), 'binary', 'utf8');
  const head = commitAll(fx.repo, 'attributes');
  const flags = checkoutFilterFlags(fx.repo, head, () => null);
  assert.ok(Array.isArray(flags), 'the enumeration runs');
  for (const name of ['evil', 'lfs']) {
    // No canonical git-lfs is configured in the fixture, so lfs is cleared like the rest.
    assert.ok(flags.includes(`filter.${name}.smudge=`), `${name}.smudge is cleared`);
    assert.ok(flags.includes(`filter.${name}.clean=`), `${name}.clean is cleared`);
    assert.ok(flags.includes(`filter.${name}.process=`), `${name}.process is cleared`);
    assert.ok(flags.includes(`filter.${name}.required=false`), `${name}.required is false`);
  }
});

test('worktree create does not run an attribute-selected filter from the repository config', async (t) => {
  // The hostile filter is planted in the repository config (worker-writable) and selected
  // by a tracked .gitattributes. The create must check out the files without running it.
  // Note: in this sandbox the git wrapper strips non-allowlisted config keys before git
  // runs, so the marker is absent here even without the fix; the flags test above is the
  // non-vacuous check of the mechanism, and this test proves the create still succeeds
  // with intact content. On vanilla git (GitHub CI) the marker is the real signal.
  const fx = setup(t, 'hardened-create');
  const cfg = loadConfig(fx.base);
  fs.writeFileSync(path.join(fx.repo, '.gitattributes'), '*.txt filter=evil\n', 'utf8');
  const head = commitAll(fx.repo, 'attributes');
  const marker = path.join(fx.base, 'evil-ran.txt');
  g(fx.repo, 'config', 'filter.evil.smudge', `node -e "require('fs').appendFileSync(${JSON.stringify(marker)},'ran\\n')"`);
  g(fx.repo, 'config', 'filter.evil.clean', `node -e "require('fs').appendFileSync(${JSON.stringify(marker)},'ran\\n')"`);
  const claimed = await cmdClaim(cfg, { _: ['alpha-9997'], by: 'foreman' }, { log() {} });
  assert.equal(claimed.exitCode, 0, 'the claim is taken');
  if (!('token' in claimed)) throw new Error('the claim was refused');
  const created = await cmdWorktree(cfg, { _: ['create'], repo: fx.repo, wp: 'alpha-9997', slice: 'hardened', base: head, by: 'foreman', json: true }, { log() {} }, { expectedClaimToken: claimed.token });
  assert.equal(created.exitCode, 0, JSON.stringify(created));
  assert.equal(fs.existsSync(marker), false, 'the hostile filter never ran');
  const wtPath = path.join(fx.repo, '.worktrees', 'alpha-9997-hardened');
  assert.equal(fs.readFileSync(path.join(wtPath, 'a.txt'), 'utf8'), fs.readFileSync(path.join(fx.repo, 'a.txt'), 'utf8'), 'the checkout content is intact');
  assert.equal(fs.existsSync(path.join(wtPath, '.gitattributes')), true, 'the attributes file itself is checked out');
});

test('worktree create clears baseline filters even when refs/replace points to a tree without them', async (t) => {
  const fx = setup(t, 'replace-ref-filter');
  const cfg = loadConfig(fx.base);
  fs.writeFileSync(path.join(fx.repo, '.gitattributes'), '*.txt filter=evil\n', 'utf8');
  const baseline = commitAll(fx.repo, 'attributes');
  g(fx.repo, 'checkout', '--detach', '-q', baseline);
  fs.writeFileSync(path.join(fx.repo, '.gitattributes'), '*.txt -filter\n', 'utf8');
  const replacement = commitAll(fx.repo, 'replacement without filter');
  g(fx.repo, 'checkout', '-q', '-');
  g(fx.repo, 'update-ref', `refs/replace/${baseline}`, replacement);

  const flags = checkoutFilterFlags(fx.repo, baseline, () => null);
  assert.ok(Array.isArray(flags) && flags.includes('filter.evil.smudge='), 'enumeration reads literal baseline, not replace ref');

  const marker = path.join(fx.base, 'evil-replace-ran.txt');
  g(fx.repo, 'config', 'filter.evil.smudge', `node -e "require('fs').appendFileSync(${JSON.stringify(marker)},'ran\\n')"`);
  g(fx.repo, 'config', 'filter.evil.clean', `node -e "require('fs').appendFileSync(${JSON.stringify(marker)},'ran\\n')"`);
  const claimed = await cmdClaim(cfg, { _: ['alpha-9992'], by: 'foreman' }, { log() {} });
  assert.equal(claimed.exitCode, 0, 'the claim is taken');
  if (!('token' in claimed)) throw new Error('the claim was refused');
  const created = await cmdWorktree(cfg, { _: ['create'], repo: fx.repo, wp: 'alpha-9992', slice: 'replace', base: baseline, by: 'foreman', json: true }, { log() {} }, { expectedClaimToken: claimed.token });
  assert.equal(created.exitCode, 0, JSON.stringify(created));
  assert.equal(fs.existsSync(marker), false, 'the hostile filter never ran despite refs/replace');
});

test('recoverSeamScratch leaves a record whose release fails and reports it', async (t) => {
  const fx = setup(t, 'recover-fails');
  const wp = 'alpha-9998';
  const claim = await fx.call(['claim', wp, '--by', 'foreman']);
  const key = `seam-scratch:${wp}`;
  fx.store.kvSet(key, JSON.stringify({ state: 'creating', claimToken: claim.out.token, wp, slice: 'seam-crash', item: wp, plan: 'p', commit: fx.A, actor: 'foreman' }));
  fx.call.fail.release = true;
  const res = await recoverSeamScratch({ store: fx.store, call: fx.call, releaseBound: fx.call.releaseBound, locateWorktree: fx.call.locateWorktree });
  assert.deepEqual(res.recovered, []);
  assert.deepEqual(res.skipped, []);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].key, key);
  assert.match(res.failed[0].error, /release failed/);
  assert.ok(fx.store.kvGet(key), 'the record is left in place');
  assert.equal(fx.call.claims.size, 1, 'the claim is left held with it');
});

test('the claim is released exactly once on every path whose worktree removal succeeded (asserted via the fake call log)', async (_t) => {
  const modifies = ['node', '-e', "require('fs').writeFileSync('a.txt', 'x\\n')"];
  const scenarios = {
    'worktree create fails': { fail: { create: true }, releases: 1, held: 0 },
    'setup fails': { setupArgv: ['node', '--version'], runSetup: async () => ({ ok: false, reason: 'no' }), releases: 1, held: 0 },
    'check errors': { acceptance: [{ kind: 'command', argv: ['no-such-exe-xyz', '--version'] }], releases: 1, held: 0 },
    'check fails': { acceptance: FAILING, releases: 1, held: 0 },
    'check modifies the checkout': { acceptance: [{ kind: 'command', argv: modifies }], releases: 1, held: 0 },
    'cleanup remove fails': { fail: { remove: true }, releases: 0, held: 1 },
    'cleanup release fails': { fail: { release: true }, releases: 1, held: 1 },
    'everything passes': { releases: 1, held: 0 },
  };
  for (const [name, options] of Object.entries(scenarios)) {
    await test(name, async (t) => {
      const fx = setup(t, `release-${name.replace(/\W+/g, '-')}`, { setupArgv: options.setupArgv ?? null });
      Object.assign(fx.call.fail, options.fail || {});
      const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem({ acceptance: options.acceptance ?? PASS }) }]);
      const res = await callSeam(fx, { planId, itemId: ids.a, runSetup: options.runSetup });
      assert.equal(res.ok, name === 'everything passes', `${name}: ${res.error ?? 'passed'}`);
      assert.ok(fx.call.log.some((e) => e.argv[0] === 'claim' && e.argv[1] === ids.a), 'a claim was taken');
      const release = releaseCalls(fx, ids.a);
      assert.equal(release.length, options.releases, `the claim on ${ids.a} is released exactly ${options.releases} time(s)`);
      if (options.releases) {
        assert.equal(release[0].options.expectedClaimToken, fx.call.tokens.get(ids.a), 'the release is bound to the taken token');
      }
      assert.equal(fx.call.claims.size, options.held, options.held ? 'a failed cleanup intentionally keeps the claim' : 'no claim is left held');
    });
  }
});

test('the seam never throws when call throws', async (t) => {
  const fx = setup(t, 'call-throws');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  const exploding = async () => {
    throw new Error('cli exploded');
  };
  const seam = makeSeam({ store: fx.store, call: exploding, runSetup: async () => ({ ok: true }), runCheck, settings: fx.settings, dir: fx.base, releaseBound: async () => true, locateWorktree: async () => null });
  const res = await seam({ plan: planId, item: ids.a, commit: fx.A, tree: treeOf(fx.repo, fx.A), parent: fx.A, mode: 'fast-forward' });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true);
  const raw = fx.store.kvGet(`seam-scratch:${ids.a}`);
  assert.ok(raw, 'the intent record is kept: the throwing claim may still have been published');
  assert.equal(JSON.parse(raw).state, 'claiming');

  // The operator follows the recovery report: no claim was published, so the record is deleted by hand.
  fx.store.kvDelete(`seam-scratch:${ids.a}`);

  // A call that throws only on worktree commands: the claim is taken, so cleanup must still run.
  const inner = fakeCall({ repo: fx.repo, base: fx.base });
  const call = async (argv, options) => {
    if (argv[0] === 'worktree') throw new Error('cli exploded on worktree');
    return inner(argv, options);
  };
  const seam2 = makeSeam({ store: fx.store, call, runSetup: async () => ({ ok: true }), runCheck, settings: fx.settings, dir: fx.base, releaseBound: inner.releaseBound, locateWorktree: inner.locateWorktree });
  const res2 = await seam2({ plan: planId, item: ids.a, commit: fx.A, tree: treeOf(fx.repo, fx.A), parent: fx.A, mode: 'fast-forward' });
  assert.equal(res2.ok, false);
  assert.equal(res2.transient, true);
  assert.equal(inner.claims.size, 0, 'the claim is released even when the caller throws');
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null, 'the scratch record is deleted');
});

// ---- store.integratedItemsOfPlan -------------------------------------------------------

test('integratedItemsOfPlan includes an item later marked done and excludes other plans', (t) => {
  const fx = setup(t, 'integrated-of-plan');
  const p1 = livePlan(fx.store, fx.repo, fx.A, [
    { id: 'a', ...baseItem() },
    { id: 'b', ...baseItem({ title: 'Not integrated', allowlist: ['b.mjs'] }) },
  ]);
  const p2 = livePlan(fx.store, fx.repo, fx.A,
    [{ id: 'c', ...baseItem({ title: 'Other plan', allowlist: ['c.mjs'] }) }], 'g2', 'Second goal');
  integratePredecessor(fx.store, p1.planId, p1.ids.a);
  integratePredecessor(fx.store, p2.planId, p2.ids.c);
  fx.store.q("UPDATE items SET state = 'done' WHERE id = ?").run(p1.ids.a);
  const integrated = fx.store.integratedItemsOfPlan(p1.planId);
  assert.deepEqual(integrated.map((i) => i.id), [p1.ids.a], "only the plan's done-delivery item, no row limit");
  assert.deepEqual(integrated[0].spec.allowlist, ['a.mjs'], 'the spec is parsed');
  assert.equal(integrated[0].state, 'done', 'an item since moved to done still counts');
  assert.deepEqual(fx.store.integratedItemsOfPlan(p2.planId).map((i) => i.id), [p2.ids.c], 'other plans are excluded');
  assert.deepEqual(fx.store.integratedItemsOfPlan('no-such-plan'), []);
});

test('an injected releaseBound is used instead of the fake one', async (t) => {
  const fx = setup(t, 'inject-release');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  const seen = [];
  const releaseBound = async ({ wp, actor, token }) => { seen.push({ wp, actor, token }); return true; };
  const res = await callSeam(fx, { planId, itemId: ids.a, releaseBound });
  assert.deepEqual(res, { ok: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].token, fx.call.tokens.get(ids.a));
  assert.equal(seen[0].wp, ids.a);
  assert.equal(seen[0].actor, 'foreman');
  assert.equal(releaseCalls(fx, ids.a).length, 0, 'the fake releaseBound was never called');
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null, 'the seam trusts the injected release');
});

test('a releaseBound that refuses keeps the scratch record and is transient', async (t) => {
  const fx = setup(t, 'inject-release-refuse');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  const res = await callSeam(fx, { planId, itemId: ids.a, releaseBound: async () => false });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true);
  assert.ok(fx.store.kvGet(`seam-scratch:${ids.a}`), 'the record is kept for recovery');
});

// ---- the review corrections (L3e-2) -----------------------------------------------------

test('makeSeam refuses to build without a releaseBound and a locateWorktree', () => {
  const base = { store: {}, call: async () => ({}), runSetup: async () => ({}), runCheck: async () => ({}), settings: () => ({}), dir: 'x' };
  assert.throws(() => makeSeam(/** @type {any} */ (base)), /releaseBound and a locateWorktree/);
  assert.throws(() => makeSeam(/** @type {any} */ ({ ...base, releaseBound: async () => true })), /locateWorktree/);
  assert.throws(() => makeSeam(/** @type {any} */ ({ ...base, locateWorktree: async () => null })), /releaseBound/);
});

test('recoverSeamScratch reports the missing releaseBound and locateWorktree as failures', async () => {
  const res = await recoverSeamScratch(/** @type {any} */ ({ store: {}, call: async () => ({}) }));
  assert.deepEqual(res.recovered, []);
  assert.deepEqual(res.skipped, []);
  assert.equal(res.failed.length, 1);
  assert.match(res.failed[0].error, /releaseBound and a locateWorktree/);
});

test('a claim that succeeds without a token leaves a claiming record that recovery reports and keeps', async (t) => {
  const fx = setup(t, 'claim-no-token');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  const inner = fx.call;
  const call = async (argv, options) => {
    const r = await inner(argv, options);
    if (argv[0] === 'claim') return { ...r, out: { wp: argv[1], claim: 'acquired', by: 'foreman' } }; // no token
    return r;
  };
  const seam = makeSeam({ store: fx.store, call, runSetup: async () => ({ ok: true }), runCheck, settings: fx.settings, dir: fx.base, releaseBound: inner.releaseBound, locateWorktree: inner.locateWorktree });
  const res = await seam({ plan: planId, item: ids.a, commit: fx.A, tree: treeOf(fx.repo, fx.A), parent: fx.A, mode: 'fast-forward' });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true);
  assert.match(res.error, /succeeded without a token/);
  assert.equal(fx.call.claims.size, 1, 'the claim is left held: no token can bind or release it');
  const raw = fx.store.kvGet(`seam-scratch:${ids.a}`);
  assert.ok(raw, 'the intent record written before the claim is kept in state claiming');
  const rec = JSON.parse(raw);
  assert.equal(rec.state, 'claiming');
  assert.equal(rec.wp, ids.a);
  assert.equal(rec.plan, planId);
  assert.equal(rec.commit, fx.A);
  assert.match(rec.slice, /^seam-a0-[0-9a-f]{10}-[0-9a-f]{6}$/, 'the record carries the per-run slice');
  assert.equal('claimToken' in rec, false, 'no token was ever recorded');
  assert.equal(fx.call.log.some((e) => e.argv[0] === 'worktree'), false, 'no worktree command ran');
  assert.equal(releaseCalls(fx, ids.a).length, 0, 'no release was attempted');
  const rec2 = await recoverSeamScratch({ store: fx.store, call: fx.call, releaseBound: fx.call.releaseBound, locateWorktree: fx.call.locateWorktree });
  assert.deepEqual(rec2, {
    recovered: [],
    skipped: [],
    failed: [{ key: `seam-scratch:${ids.a}`, error: `a claim may be held without a recorded token for ${ids.a}; inspect it with orch claims and release it by hand, then delete the record` }],
  }, 'recovery reports a claiming record and never touches it');
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), raw, 'recovery keeps the claiming record');
  assert.equal(fx.call.claims.size, 1, 'recovery never releases the unrecorded claim');
  assert.equal(fx.call.log.some((e) => e.argv[0] === 'worktree' && e.argv[1] === 'remove'), false, 'recovery removes nothing for a claiming record');
});

test('a create that made the real worktree but returned failure: cleanup locates and removes it', async (t) => {
  const fx = setup(t, 'create-late-fails');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  fx.call.fail.createLate = true;
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true);
  assert.match(res.error, /worktree create failed/);
  assert.equal(fx.call.worktrees.size, 0, 'the worktree create made is found through locateWorktree and removed');
  assert.equal(fx.call.claims.size, 0, 'the claim is released after the removal');
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null, 'the scratch record is deleted');
  const removeEntry = fx.call.log.find((e) => e.argv[0] === 'worktree' && e.argv[1] === 'remove');
  assert.ok(removeEntry, 'a removal ran');
  assert.equal(removeEntry.options.expectedClaimToken, fx.call.tokens.get(ids.a), 'the located removal is bound to the claim token');
});

test('recovery removes a worktree whose record never learned the id (simulated crash)', async (t) => {
  const fx = setup(t, 'crash-locate');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  const wp = ids.a;
  const claim = await fx.call(['claim', wp, '--by', 'foreman']);
  assert.equal(claim.ok, true);
  const slice = `seam-a0-${crypto.createHash('sha1').update(ids.a).digest('hex').slice(0, 10)}-${crypto.randomBytes(3).toString('hex')}`;
  const wt = await fx.call(['worktree', 'create', '--repo', fx.repo, '--wp', wp, '--slice', slice, '--by', 'foreman', '--base', fx.A]);
  assert.equal(wt.ok, true);
  // The process 'crashed' right after create made the worktree, before the record learned the id.
  fx.store.kvSet(`seam-scratch:${ids.a}`, JSON.stringify({
    state: 'creating', claimToken: claim.out.token, wp, slice, item: ids.a, plan: planId, commit: fx.A, started: new Date().toISOString(), actor: 'foreman',
  }));
  const res = await recoverSeamScratch({ store: fx.store, call: fx.call, releaseBound: fx.call.releaseBound, locateWorktree: fx.call.locateWorktree });
  assert.deepEqual(res, { recovered: [`seam-scratch:${ids.a}`], failed: [], skipped: [] });
  assert.equal(fx.call.worktrees.size, 0, 'the worktree is located by wp and slice and removed');
  assert.equal(fx.call.claims.size, 0, 'the claim is released after the removal');
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null, 'the record is deleted');
});

test('recovery during a running seam skips it and leaves it alone', async (t) => {
  const fx = setup(t, 'recover-active');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  let releaseCheck = /** @type {() => void} */ (() => {});
  const gate = /** @type {Promise<void>} */ (new Promise((resolve) => { releaseCheck = () => resolve(); }));
  const seamPromise = callSeam(fx, {
    planId,
    itemId: ids.a,
    runCheck: async () => {
      await gate;
      return { status: 'pass' };
    },
  });
  assert.equal(await waitUntil(() => fx.call.worktrees.size === 1), true, 'the seam created its worktree');
  const res = await recoverSeamScratch({ store: fx.store, call: fx.call, releaseBound: fx.call.releaseBound, locateWorktree: fx.call.locateWorktree });
  assert.deepEqual(res, { recovered: [], failed: [], skipped: [`seam-scratch:${ids.a}`] }, 'the active seam is skipped, not failed');
  assert.ok(fx.store.kvGet(`seam-scratch:${ids.a}`), 'its scratch record is untouched');
  assert.equal(fx.call.claims.size, 1, 'its claim is still held');
  assert.equal(fx.call.worktrees.size, 1, 'its worktree is still there');
  releaseCheck();
  const seamRes = await seamPromise;
  assert.deepEqual(seamRes, { ok: true }, 'the running seam finished normally');
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null);
  assert.equal(fx.call.claims.size, 0);
  assert.equal(fx.call.worktrees.size, 0);
});

test('a leftover scratch record blocks a new seam until recovery runs', async (t) => {
  const fx = setup(t, 'leftover-blocks');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  fx.store.kvSet(`seam-scratch:${ids.a}`, JSON.stringify({
    state: 'cleanup-failed', claimToken: 'old-token', wp: ids.a, slice: 'seam-a0-deadbeefca', item: ids.a,
    plan: planId, commit: fx.A, started: new Date().toISOString(),
  }));
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true);
  assert.match(res.error, /a previous seam scratch for .* is still recorded; recovery must run first/);
  assert.equal(fx.call.log.some((e) => e.argv[0] === 'claim'), false, 'no claim was taken');
  assert.equal(fx.call.log.some((e) => e.argv[0] === 'worktree'), false, 'no worktree command ran');
  const rec = JSON.parse(fx.store.kvGet(`seam-scratch:${ids.a}`));
  assert.equal(rec.claimToken, 'old-token', 'the leftover record is not overwritten');
});

test('a 120-character item id still yields a short valid slice, and the record keeps the real id', async (t) => {
  const fx = setup(t, 'long-item-id');
  const { planId } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  const longId = `long-${'x'.repeat(115)}`;
  assert.equal(longId.length, 120);
  const checked = validateItem({ ...baseItem(), project: 'alpha' });
  assert.equal(checked.ok, true, checked.errors?.join('\n'));
  const seq = Number(fx.store.q("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM items WHERE project = 'alpha'").get().n);
  fx.store._insertItemRow(checked.item, longId, seq, planId, 'test');
  // The fake enforces the real slice rule, so an over-long slice would fail create outright.
  const direct = await fx.call(['worktree', 'create', '--repo', fx.repo, '--wp', longId, '--slice', `seam-${longId}-a0`, '--by', 'foreman', '--base', fx.A]);
  assert.equal(direct.ok, false, 'the fake refuses an invalid slice');
  assert.match(direct.error, /invalid slice/);
  fx.call.fail.remove = true; // keep the scratch record so its content can be inspected
  const res = await callSeam(fx, { planId, itemId: longId });
  assert.equal(res.ok, false, 'the kept record turns the seam into a transient failure');
  assert.equal(res.transient, true);
  const createEntry = fx.call.log.find((e) => e.argv[0] === 'worktree' && e.argv[1] === 'create' && e.argv[e.argv.indexOf('--wp') + 1] === longId && e.options.expectedClaimToken !== undefined);
  assert.ok(createEntry, 'the seam created its worktree');
  const slice = createEntry.argv[createEntry.argv.indexOf('--slice') + 1];
  assert.match(slice, /^seam-a0-[0-9a-f]{10}-[0-9a-f]{6}$/, 'the slice is the sha1-derived per-run name');
  assert.ok(slice.length <= 60, 'the slice respects the 60-character limit');
  const rec = JSON.parse(fx.store.kvGet(`seam-scratch:${longId}`));
  assert.equal(rec.item, longId, 'the record keeps the real item id');
  assert.equal(rec.slice, slice);
  assert.equal(rec.wp, longId);
  fx.call.fail.remove = false;
  const rec2 = await recoverSeamScratch({ store: fx.store, call: fx.call, releaseBound: fx.call.releaseBound, locateWorktree: fx.call.locateWorktree });
  assert.deepEqual(rec2, { recovered: [`seam-scratch:${longId}`], failed: [], skipped: [] });
});

test('a URL with credentials in a thrown create error is redacted, single-line and capped', async (t) => {
  const fx = setup(t, 'redact-create');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  fx.call.fail.create = `clone failed: https://alice:hunter2@example.com/repo.git refused ${'detail '.repeat(80)}`;
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, true);
  assert.match(res.error, /worktree create failed/);
  assert.match(res.error, /https:\/\/\[redacted\]@example\.com\/repo\.git/);
  assert.equal(res.error.includes('hunter2'), false, 'the userinfo never reaches the error');
  assert.equal(res.error.includes('\n'), false, 'the error is a single line');
  assert.ok(res.error.length <= 'the seam worktree create failed: '.length + 300, 'the interpolated error is capped at 300 characters');
  assert.equal(fx.call.claims.size, 0, 'nothing was created, so the claim is released');
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null);
});

test('a URL with credentials in a check log tail is redacted', async (t) => {
  const fx = setup(t, 'redact-tail');
  const argv = ['node', '-e', 'console.error("denied: https://alice:hunter2@example.com/x"); process.exit(1)'];
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem({ acceptance: [{ kind: 'command', argv }] }) }]);
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, false);
  assert.match(res.error, /exited 1/);
  assert.match(res.error, /https:\/\/\[redacted\]@example\.com\/x/);
  assert.equal(res.error.includes('hunter2'), false, 'neither the echoed argv nor the log tail leaks the userinfo');
});

// ---- the second-round review corrections ------------------------------------------------

test('two consecutive seams for the same item and attempt use different slice names', async (t) => {
  const fx = setup(t, 'nonce');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  assert.deepEqual(await callSeam(fx, { planId, itemId: ids.a }), { ok: true });
  assert.deepEqual(await callSeam(fx, { planId, itemId: ids.a }), { ok: true });
  const slices = fx.call.log
    .filter((e) => e.argv[0] === 'worktree' && e.argv[1] === 'create')
    .map((e) => e.argv[e.argv.indexOf('--slice') + 1]);
  assert.equal(slices.length, 2, 'each seam created its worktree');
  for (const slice of slices) assert.match(slice, /^seam-a0-[0-9a-f]{10}-[0-9a-f]{6}$/, 'the slice keeps the short per-run shape');
  assert.notEqual(slices[0], slices[1], 'the per-run nonce keeps a retry at the same attempt from colliding with a surviving branch');
});

test('recovery completes when the worktree is already gone and the claim already released', async (t) => {
  const fx = setup(t, 'recover-gone');
  const wp = 'alpha-9997';
  const claim = await fx.call(['claim', wp, '--by', 'foreman']);
  assert.equal(claim.ok, true);
  const wt = await fx.call(['worktree', 'create', '--repo', fx.repo, '--wp', wp, '--slice', 'seam-gone', '--by', 'foreman', '--base', fx.A]);
  assert.equal(wt.ok, true);
  const key = `seam-scratch:${wp}`;
  fx.store.kvSet(key, JSON.stringify({
    state: 'present', claimToken: claim.out.token, wp, slice: 'seam-gone', item: wp, plan: 'alpha-plan-0001', commit: fx.A,
    worktreeId: wt.out.id, path: wt.out.path, started: new Date().toISOString(), actor: 'foreman',
  }));
  // The worktree is already removed and the claim already released: a bound removal now fails.
  await fx.call(['worktree', 'remove', wt.out.id, '--force', '--delete-branch', '--by', 'foreman'], { expectedClaimToken: claim.out.token });
  await fx.call.releaseBound({ wp, actor: 'foreman', token: claim.out.token });
  assert.equal(fx.call.claims.size, 0);
  fx.call.fail.remove = true; // the removal reports failure
  const res = await recoverSeamScratch({ store: fx.store, call: fx.call, releaseBound: fx.call.releaseBound, locateWorktree: fx.call.locateWorktree });
  assert.deepEqual(res, { recovered: [key], failed: [], skipped: [] }, 'locateWorktree says the worktree is gone, so recovery proceeds to the idempotent release');
  assert.equal(fx.store.kvGet(key), null, 'the record is deleted instead of stalling forever');
});

test('seam cleanup completes when its worktree is already gone and the claim already released', async (t) => {
  const fx = setup(t, 'cleanup-gone');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  const seamPromise = callSeam(fx, {
    planId,
    itemId: ids.a,
    runCheck: async () => {
      // While the check runs, the worktree is removed and the claim released behind the seam's back.
      const id = [...fx.call.worktrees.keys()][0];
      await fx.call(['worktree', 'remove', id, '--force', '--delete-branch', '--by', 'foreman']);
      await fx.call.releaseBound({ wp: ids.a, actor: 'foreman', token: fx.call.tokens.get(ids.a) });
      fx.call.fail.remove = true; // the seam's own bound removal now reports failure
      return { status: 'pass' };
    },
  });
  const res = await seamPromise;
  assert.equal(res.ok, false, 'the checkout verification fails: the worktree vanished mid-check');
  assert.equal(res.transient, true);
  assert.match(res.error, /could not verify the checkout/);
  assert.equal(fx.store.kvGet(`seam-scratch:${ids.a}`), null, 'cleanup still completed: the record is deleted');
  assert.equal(fx.call.claims.size, 0, 'the idempotent release completed the cleanup');
  assert.equal(fx.call.worktrees.size, 0);
});

test('a tokenless record is reported failed before any removal and kept', async (t) => {
  const fx = setup(t, 'tokenless');
  const wp = 'alpha-9996';
  const wt = await fx.call(['worktree', 'create', '--repo', fx.repo, '--wp', wp, '--slice', 'seam-tokenless', '--by', 'foreman', '--base', fx.A]);
  assert.equal(wt.ok, true);
  const key = `seam-scratch:${wp}`;
  const raw = JSON.stringify({
    state: 'present', wp, slice: 'seam-tokenless', item: wp, plan: 'alpha-plan-0001', commit: fx.A,
    worktreeId: wt.out.id, path: wt.out.path, started: new Date().toISOString(),
  });
  fx.store.kvSet(key, raw);
  const res = await recoverSeamScratch({ store: fx.store, call: fx.call, releaseBound: fx.call.releaseBound, locateWorktree: fx.call.locateWorktree });
  assert.deepEqual(res.recovered, []);
  assert.deepEqual(res.skipped, []);
  assert.deepEqual(res.failed, [{ key, error: 'the seam scratch record has no claim token; inspect it by hand' }]);
  assert.equal(fx.call.log.some((e) => e.argv[0] === 'worktree' && e.argv[1] === 'remove'), false, 'no removal call was made');
  assert.equal(fx.call.worktrees.size, 1, 'the worktree is untouched');
  assert.equal(fx.store.kvGet(key), raw, 'the record is kept');
});

test('a credential URL straddling the tail boundary leaves no password fragment (redact before truncating)', async (t) => {
  const fx = setup(t, 'redact-straddle');
  const argv = ['node', '-e', "console.error('x'.repeat(100) + 'https://alice:hunter2@example.com/x' + 'y'.repeat(770)); process.exit(1)"];
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem({ acceptance: [{ kind: 'command', argv }] }) }]);
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, false);
  assert.match(res.error, /exited 1/);
  assert.match(res.error, /\[redacted\]@example\.com\/x/, 'the URL is redacted inside the kept tail');
  assert.equal(res.error.includes('hunter2'), false, 'no password fragment survives the truncation');
});

test('check.argv is returned redacted', async (t) => {
  const fx = setup(t, 'redact-argv');
  const argv = ['node', '-e', 'process.exit(1)', 'https://user:secret@host/x'];
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem({ acceptance: [{ kind: 'command', argv }] }) }]);
  const res = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(res.ok, false);
  assert.equal(res.transient, false);
  assert.deepEqual(res.check, { item: ids.a, index: 1, argv: ['node', '-e', 'process.exit(1)', 'https://[redacted]@host/x'] }, 'every string in check.argv is redacted');
  assert.equal(JSON.stringify(res).includes('secret'), false, 'the credential never reaches the result');
});

test('a recovery never deletes a record another actor wrote: its delete lands only on the exact string it read', async (t) => {
  const fx = setup(t, 'recover-race');
  const { planId, ids } = livePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }]);
  const wp = ids.a;
  const claim = await fx.call(['claim', wp, '--by', 'foreman']);
  assert.equal(claim.ok, true);
  const wt = await fx.call(['worktree', 'create', '--repo', fx.repo, '--wp', wp, '--slice', 'seam-race', '--by', 'foreman', '--base', fx.A]);
  assert.equal(wt.ok, true);
  const key = `seam-scratch:${wp}`;
  const raw = JSON.stringify({
    state: 'present', claimToken: claim.out.token, wp, slice: 'seam-race', item: wp, plan: planId, commit: fx.A,
    worktreeId: wt.out.id, path: wt.out.path, started: new Date().toISOString(), actor: 'foreman',
  });
  fx.store.kvSet(key, raw);
  // Recovery A pauses at its release, after reading the record above and removing the worktree.
  let openGate = /** @type {() => void} */ (() => {});
  const gate = /** @type {Promise<void>} */ (new Promise((resolve) => { openGate = () => resolve(); }));
  const releaseBoundA = async (input) => { await gate; return fx.call.releaseBound(input); };
  const recoveryA = recoverSeamScratch({ store: fx.store, call: fx.call, releaseBound: releaseBoundA, locateWorktree: fx.call.locateWorktree });
  assert.equal(await waitUntil(() => fx.call.worktrees.size === 0), true, 'recovery A removed the worktree and reached its release');
  // Recovery B runs to completion while A waits: it removes (a no-op now), releases and deletes.
  const recoveryB = await recoverSeamScratch({ store: fx.store, call: fx.call, releaseBound: fx.call.releaseBound, locateWorktree: fx.call.locateWorktree });
  assert.deepEqual(recoveryB, { recovered: [key], failed: [], skipped: [] });
  // A new seam writes a new record; its cleanup removal fails, so the record stays.
  fx.call.fail.remove = true;
  const seamRes = await callSeam(fx, { planId, itemId: ids.a });
  assert.equal(seamRes.ok, false);
  const newRaw = fx.store.kvGet(key);
  assert.ok(newRaw, 'the new seam wrote its own record');
  assert.notEqual(newRaw, raw);
  assert.equal(JSON.parse(newRaw).claimToken, fx.call.tokens.get(wp), 'the new record carries the new claim');
  // A resumes: its release is not ours to touch and its delete must leave the new record alone.
  openGate();
  const resA = await recoveryA;
  assert.deepEqual(resA.recovered, []);
  assert.deepEqual(resA.skipped, []);
  assert.deepEqual(resA.failed.map((f) => f.key), [key]);
  assert.match(resA.failed[0].error, /changed while it was being recovered/);
  assert.equal(fx.store.kvGet(key), newRaw, "the new seam's record survives recovery A's delete");
});
