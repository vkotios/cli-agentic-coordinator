// Foreman L3e-4: the plan-integration driver wired into the dispatcher behind two switches
// (integratePlanItems AND delivery enabled for the project), both off by default. The tests
// run tick() against a real store and a real temporary git repository with an injected
// `integrationSeam`, so no real worktrees or claims are created; the releaseBound and
// locateWorktree adapters are tested against the real claim/worktree/resource records.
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
import { planBranchName, planBranchRef } from '../src/foreman/plan-branch.mjs';
import { Dispatcher } from '../src/foreman/dispatcher.mjs';
import { reconcileReviews } from '../src/foreman/review-dispatch.mjs';
import { loadConfig } from '../src/config.mjs';
import { cmdClaim, readClaim } from '../src/claims.mjs';

// ---- fixtures ------------------------------------------------------------------------

function baseSetup(t, name) {
  const base = path.join(TEST_ROOT, `fm-tick-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(base, { recursive: true });
  const store = Store.open(base);
  t.after(() => {
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const repo = path.join(base, 'repo');
  const A = makeRepo(repo, { 'a.txt': 'one\n' });
  addProject(store, { id: 'alpha', repo }, 'test');
  return { base, store, repo, A };
}

const baseItem = (over = {}) => ({
  title: 'Do a thing',
  handoff: 'TASK: do the thing\nFILES YOU MAY EDIT: a.mjs',
  allowlist: ['a.mjs'],
  acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
  task: fixtureTask(),
  ...over,
});

/** A submitted, goal-approved, plan-approved plan with its branch created at A. */
function makePlan(store, repo, A, items, goalId) {
  const res = submitPlan(store, { project: 'alpha', goal: { id: goalId, text: `Ship ${goalId}` }, items }, 'test');
  store.setGoalStatus('alpha', goalId, 'approved', 'test');
  approvePlan(store, res.plan.id, res.sha256, 'test');
  store.setPlanBranch(res.plan.id, { branch: planBranchName(res.plan.id), base: 'main', baseSha: A, headSha: A }, 'test');
  g(repo, 'update-ref', planBranchRef(res.plan.id), A);
  return { planId: res.plan.id, ids: res.mapping };
}

const treeOf = (repo, sha) => g(repo, 'rev-parse', `${sha}^{tree}`).trim();

/** A side commit on a branch off `base`, ending back on main with a clean worktree. */
function side(repo, branch, base, files) {
  g(repo, 'checkout', '-q', '-b', branch, base);
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(repo, rel), content);
  const sha = commitAll(repo, 'side');
  g(repo, 'checkout', '-q', 'main');
  return sha;
}

/** Drive one review pass on an item: run, verifying, queued review, finished with `outcome`. */
/**
 * @param {any} store
 * @param {string} itemId
 * @param {{runLabel?: string, snapshot?: string, tree?: string, baseline?: string, outcome?: string}} [options]
 */
function reviewPass(store, itemId, { runLabel = 'run-1', snapshot, tree, baseline, outcome = 'pass' } = {}) {
  const run = store.startRun(itemId, {}, 'test');
  store.updateRun(run.id, { run_id: runLabel });
  store.transition(itemId, 'verifying', { actor: 'test', data: { run: runLabel } });
  const review = store.queueReview(itemId, {
    attempt: run.attempt, runId: run.id, run: runLabel,
    snapshot, tree, baseline,
    claimToken: 'claim-secret', autoReview: true,
  }, 'test');
  store.q("UPDATE reviews SET state = 'finished', outcome = ? WHERE id = ?").run(outcome, review.id);
  return review;
}

/** Put an item into integration-pending directly (the review pipeline owns the transition). */
function pending(store, itemId) {
  store.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(itemId);
}

/** A pending plan item with a real reviewed snapshot off A. */
function pendingItem(fx, planId, localId, branch) {
  const S = side(fx.repo, branch, fx.A, { [`${localId}.txt`]: `from ${localId}\n` });
  reviewPass(fx.store, planId === undefined ? localId : fx.idsOf(planId)[localId], { runLabel: `run-${localId}`, snapshot: S, tree: treeOf(fx.repo, S), baseline: fx.A });
  const itemId = fx.idsOf(planId)[localId];
  pending(fx.store, itemId);
  return { itemId, S };
}

/** Foreman settings for the driver tests: no worker launches, plus the given overrides. */
function setSettings(store, over = {}) {
  store.setSetting('foreman', { maxConcurrent: 0, ...over }, 'test');
}

const deliveryOn = { enabled: true, remote: 'origin', url: 'https://example.invalid/x.git', projects: { alpha: {} } };

/** A dispatcher whose seam is the injected spy; `call` only answers the recovery's remove. */
function dispatcherFor(fx, seam, call, opts = {}) {
  const calls = [];
  const fakeCall = call ?? (async (argv) => {
    calls.push(argv);
    if (argv[0] === 'worktree' && argv[1] === 'remove') return { ok: true, exitCode: 0, out: { removed: argv[2] }, text: '' };
    return { ok: false, exitCode: 2, error: `unexpected call: ${argv.join(' ')}`, text: '' };
  });
  const seamSpy = seam
    ? (async (input) => { calls.push(['seam']); return seam(input); })
    : (async () => { calls.push(['seam']); return { ok: true }; });
  const d = new Dispatcher({ store: fx.store, stateRoot: fx.base, call: fakeCall, integrationSeam: seamSpy, reviewQualified: () => true, reviewRouteFacts: () => null, now: opts.now });
  return { d, calls, seamSpy };
}

const eventsOf = (store, kind) => store.events().filter((e) => e.kind === kind);

// ---- the driver ----------------------------------------------------------------------

test('switch off: no seam call, but scratch recovery and reconcile still run', async (t) => {
  const fx = baseSetup(t, 'off');
  const { planId, ids } = makePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }], 'g1');
  const { itemId, S } = pendingItem({ ...fx, idsOf: () => ids }, planId, 'a', 'snap-a');
  // A leftover seam scratch record and a `preparing` integrate row.
  fx.store.kvSet(`seam-scratch:${itemId}`, JSON.stringify({ state: 'present', wp: itemId, plan: planId, commit: fx.A, slice: 'seam-x', claimToken: 'tok', worktreeId: 'wt-1', item: itemId, actor: 'foreman' }));
  const row = fx.store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: fx.A, targetSha: S, data: { ref: planBranchRef(planId) }, actor: 'test' });
  setSettings(fx.store, {}); // integratePlanItems defaults to false
  const { d, calls } = dispatcherFor(fx);
  await d.tick();
  assert.equal(calls.filter((c) => c[0] === 'seam').length, 0, 'no seam ran');
  assert.equal(fx.store.kvGet(`seam-scratch:${itemId}`), null, 'the scratch record was recovered');
  assert.equal(eventsOf(fx.store, 'seam-recovery').length, 1);
  assert.equal(fx.store.getDelivery(row.id).state, 'abandoned', 'the preparing row was reconciled');
  assert.equal(eventsOf(fx.store, 'integration-reconcile').length, 1);
  assert.equal(eventsOf(fx.store, 'integration-tick').length, 0, 'no integration ran');
  assert.equal(fx.store.getItem(itemId).state, 'integration-pending', 'the item is untouched');
});

test('paused: no seam call, but scratch recovery and reconcile still run', async (t) => {
  const fx = baseSetup(t, 'paused');
  const { planId, ids } = makePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }], 'g1');
  const { itemId, S } = pendingItem({ ...fx, idsOf: () => ids }, planId, 'a', 'snap-a');
  fx.store.kvSet(`seam-scratch:${itemId}`, JSON.stringify({ state: 'present', wp: itemId, plan: planId, commit: fx.A, slice: 'seam-x', claimToken: 'tok', worktreeId: 'wt-1', item: itemId, actor: 'foreman' }));
  const row = fx.store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: fx.A, targetSha: S, data: { ref: planBranchRef(planId) }, actor: 'test' });
  setSettings(fx.store, { paused: true, integratePlanItems: true, delivery: deliveryOn });
  const { d, calls } = dispatcherFor(fx);
  await d.tick();
  assert.equal(calls.filter((c) => c[0] === 'seam').length, 0, 'no seam ran while paused');
  assert.equal(fx.store.kvGet(`seam-scratch:${itemId}`), null);
  assert.equal(eventsOf(fx.store, 'seam-recovery').length, 1);
  assert.equal(fx.store.getDelivery(row.id).state, 'abandoned');
  assert.equal(eventsOf(fx.store, 'integration-reconcile').length, 1);
  assert.equal(eventsOf(fx.store, 'integration-tick').length, 0);
});

test('enabled but the project is not in delivery.projects: nothing runs', async (t) => {
  const fx = baseSetup(t, 'excluded');
  const { planId, ids } = makePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }], 'g1');
  pendingItem({ ...fx, idsOf: () => ids }, planId, 'a', 'snap-a');
  setSettings(fx.store, { integratePlanItems: true, delivery: { ...deliveryOn, projects: {} } });
  const { d, calls } = dispatcherFor(fx);
  await d.tick();
  assert.equal(calls.filter((c) => c[0] === 'seam').length, 0);
  assert.equal(eventsOf(fx.store, 'integration-tick').length, 0);
  assert.equal(fx.store.getItem(ids.a).state, 'integration-pending');
});

test('enabled: exactly one seam per tick across two plans, the second waits for the next tick', async (t) => {
  const fx = baseSetup(t, 'budget');
  const p1 = makePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }], 'g1');
  const p2 = makePlan(fx.store, fx.repo, fx.A, [{ id: 'b', ...baseItem({ allowlist: ['b.mjs'] }) }], 'g2');
  const fx1 = { ...fx, idsOf: (id) => (id === p1.planId ? p1.ids : p2.ids) };
  const i1 = pendingItem(fx1, p1.planId, 'a', 'snap-a');
  const i2 = pendingItem(fx1, p2.planId, 'b', 'snap-b');
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  const { d, calls } = dispatcherFor(fx);
  await d.tick();
  assert.equal(calls.filter((c) => c[0] === 'seam').length, 1, 'one seam budget per tick');
  assert.equal(fx.store.getItem(i1.itemId).state, 'integrated', 'the oldest plan integrated');
  assert.equal(fx.store.getItem(i2.itemId).state, 'integration-pending', 'the second plan waits');
  const ticks = eventsOf(fx.store, 'integration-tick');
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].data.plan, p1.planId);
  assert.equal(ticks[0].data.integrated, 1);
  assert.equal(ticks[0].data.reason, null);
  await d.tick();
  assert.equal(calls.filter((c) => c[0] === 'seam').length, 2);
  assert.equal(fx.store.getItem(i2.itemId).state, 'integrated');
  assert.equal(eventsOf(fx.store, 'integration-tick').length, 2);
});

test('a seam-unavailable result neither parks nor throws and the item stays pending', async (t) => {
  const fx = baseSetup(t, 'unavailable');
  const { planId, ids } = makePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }], 'g1');
  const { itemId } = pendingItem({ ...fx, idsOf: () => ids }, planId, 'a', 'snap-a');
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  const { d, calls } = dispatcherFor(fx, async () => ({ ok: false, transient: true, error: 'seam down' }));
  await d.tick();
  assert.equal(calls.filter((c) => c[0] === 'seam').length, 1);
  const item = fx.store.getItem(itemId);
  assert.equal(item.state, 'integration-pending', 'not parked');
  assert.equal(item.park_tag, null);
  const ticks = eventsOf(fx.store, 'integration-tick');
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].data.reason, 'seam-unavailable');
  assert.equal(ticks[0].data.parked, 0);
});

test('the settings are re-read before each plan: a switch-off mid-tick admits no further plan', async (t) => {
  const fx = baseSetup(t, 'recheck');
  const p1 = makePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }], 'g1');
  const p2 = makePlan(fx.store, fx.repo, fx.A, [{ id: 'b', ...baseItem({ allowlist: ['b.mjs'] }) }], 'g2');
  const fx1 = { ...fx, idsOf: (id) => (id === p1.planId ? p1.ids : p2.ids) };
  pendingItem(fx1, p1.planId, 'a', 'snap-a');
  const i2 = pendingItem(fx1, p2.planId, 'b', 'snap-b');
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  const { d, calls } = dispatcherFor(fx, async () => {
    // The operator switches integration off while the first seam runs; the second
    // plan must not be admitted on the stale pre-loop snapshot.
    setSettings(fx.store, { integratePlanItems: false, delivery: deliveryOn });
    return { ok: true };
  });
  await d.tick();
  assert.equal(calls.filter((c) => c[0] === 'seam').length, 1, 'only the first plan ran a seam');
  assert.equal(fx.store.getItem(i2.itemId).state, 'integration-pending', 'the second plan was not admitted after the switch-off');
});

test('deferred plans rotate least recently attempted first, instead of fixed order', async (t) => {
  const fx = baseSetup(t, 'rotate');
  const p1 = makePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }], 'g1');
  const p2 = makePlan(fx.store, fx.repo, fx.A, [{ id: 'b', ...baseItem({ allowlist: ['b.mjs'] }) }], 'g2');
  const fx1 = { ...fx, idsOf: (id) => (id === p1.planId ? p1.ids : p2.ids) };
  pendingItem(fx1, p1.planId, 'a', 'snap-a');
  pendingItem(fx1, p2.planId, 'b', 'snap-b');
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  let now = 1000;
  const order = [];
  const { d } = dispatcherFor(fx, async (input) => {
    order.push(input.plan);
    return { ok: false, transient: true, error: 'seam down' };
  }, undefined, { now: () => (now += 1000) });
  // Tick 1 runs the fresh p1, tick 2 the fresh p2; both are then deferred. Tick 3
  // must try p1 again (least recently attempted) and tick 4 must try p2, so a tick
  // with only stuck plans still rotates through them instead of retrying the first.
  await d.tick();
  await d.tick();
  await d.tick();
  await d.tick();
  assert.deepEqual(order, [p1.planId, p2.planId, p1.planId, p2.planId], 'the deferred plans alternate');
  assert.equal(fx.store.getItem(p1.ids.a).state, 'integration-pending', 'no plan was parked by the rotation');
  assert.equal(fx.store.getItem(p2.ids.b).state, 'integration-pending');
});

test('a pause issued during the seam stops new work from launching after the tick', async (t) => {
  const fx = baseSetup(t, 'pause-mid-tick');
  const { planId, ids } = makePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }], 'g1');
  const { itemId } = pendingItem({ ...fx, idsOf: () => ids }, planId, 'a', 'snap-a');
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  const { d } = dispatcherFor(fx, async () => {
    // The operator pauses while the seam runs; the launch gate must read the fresh
    // settings, not the snapshot from the start of the tick.
    setSettings(fx.store, { paused: true, integratePlanItems: true, delivery: deliveryOn });
    return { ok: true };
  });
  const launches = [];
  const origLaunchNext = d.launchNext.bind(d);
  d.launchNext = (/** @type {any} */ s) => { launches.push(s); return origLaunchNext(s); };
  await d.tick();
  assert.equal(launches.length, 0, 'no launch was attempted after the pause');
  assert.equal(fx.store.getItem(itemId).state, 'integrated', 'the seam itself still ran');
});

test('an exception from the store is recorded as integrate-error and tick() still resolves', async (t) => {
  const fx = baseSetup(t, 'error');
  const { planId, ids } = makePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem() }], 'g1');
  pendingItem({ ...fx, idsOf: () => ids }, planId, 'a', 'snap-a');
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  const { d } = dispatcherFor(fx);
  const realGetProject = fx.store.getProject.bind(fx.store);
  fx.store.getProject = () => { throw new Error('store exploded'); };
  void realGetProject;
  const result = await d.tick();
  assert.ok(result.counts, 'tick resolved');
  const errors = eventsOf(fx.store, 'integrate-error');
  assert.equal(errors.length, 1);
  assert.match(String(errors[0].data.error), /store exploded/);
});

// ---- the releaseBound and locateWorktree adapters ------------------------------------

test('releaseBound: no claim -> true, foreign token/actor -> true and nothing released, own token -> released', async (t) => {
  const fx = baseSetup(t, 'release-bound');
  const { d } = dispatcherFor(fx);
  const cfg = loadConfig(fx.base);
  assert.equal(await d.releaseBound({ wp: 'wp-none', actor: 'foreman', token: 't' }), true, 'no claim');
  const claim = await cmdClaim(cfg, { _: ['wp-one'], by: 'foreman' }, { log() {} });
  assert.ok('token' in claim);
  const token = claim.token;
  assert.equal(await d.releaseBound({ wp: 'wp-one', actor: 'foreman', token: 'other-token' }), true, 'foreign token');
  assert.equal(readClaim(cfg, 'wp-one').state, 'ok', 'nothing was released');
  assert.equal(readClaim(cfg, 'wp-one').value.token, token);
  const ownerClaim = await cmdClaim(cfg, { _: ['wp-two'], by: 'owner' }, { log() {} });
  assert.ok('token' in ownerClaim);
  assert.equal(await d.releaseBound({ wp: 'wp-two', actor: 'foreman', token: ownerClaim.token }), true, 'another actor\'s claim is not ours');
  assert.equal(readClaim(cfg, 'wp-two').state, 'ok', 'the owner claim is untouched');
  assert.equal(await d.releaseBound({ wp: 'wp-one', actor: 'foreman', token }), true, 'own token');
  assert.equal(readClaim(cfg, 'wp-one').state, 'absent', 'the claim was released');
});

test('locateWorktree finds a record by wp+slice case-insensitively, falls back to a resource, else null', async (t) => {
  const fx = baseSetup(t, 'locate');
  const { d } = dispatcherFor(fx);
  const wtDir = path.join(fx.base, 'worktrees');
  const resDir = path.join(fx.base, 'resources');
  fs.mkdirSync(wtDir, { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });
  fs.writeFileSync(path.join(wtDir, 'wt-1.json'), JSON.stringify({ id: 'wt-1', wp: 'WP-One', slice: 'Seam-A', path: 'x' }));
  fs.writeFileSync(path.join(wtDir, 'wt-2.json'), JSON.stringify({ id: 'wt-2', wp: 'wp-one', slice: 'seam-b', path: 'y', removed_at: 'now' }));
  assert.deepEqual(await d.locateWorktree({ wp: 'wp-one', slice: 'seam-a' }), { id: 'wt-1' }, 'case-insensitive match');
  assert.equal(await d.locateWorktree({ wp: 'wp-one', slice: 'seam-b' }), null, 'a removed record does not match');
  fs.writeFileSync(path.join(resDir, 'res-1.json'), JSON.stringify({ id: 'res-1', kind: 'implementation', wp: 'WP-Two', slice: 'SL', state: 'present' }));
  fs.writeFileSync(path.join(resDir, 'res-2.json'), JSON.stringify({ id: 'res-2', kind: 'implementation', wp: 'wp-two', slice: 'gone', state: 'removed' }));
  assert.deepEqual(await d.locateWorktree({ wp: 'wp-two', slice: 'sl' }), { id: 'res-1' }, 'the resource fallback');
  assert.equal(await d.locateWorktree({ wp: 'wp-two', slice: 'gone' }), null, 'a removed resource does not match');
  assert.equal(await d.locateWorktree({ wp: 'nobody', slice: 'x' }), null);
  // An unreadable state directory throws (the seam treats a throw as "cannot decide").
  fs.rmSync(wtDir, { recursive: true, force: true });
  fs.writeFileSync(wtDir, 'not a directory');
  await assert.rejects(() => d.locateWorktree({ wp: 'wp-one', slice: 'seam-a' }));
});

// ---- routing: a passing review of a plan item -----------------------------------------

/** A plan item whose worker run finished and whose review is attached and finishable. */
function reviewedPlanItem(t, name, foremanSettings) {
  const fx = baseSetup(t, name);
  const { planId, ids } = makePlan(fx.store, fx.repo, fx.A, [{ id: 'a', ...baseItem({ allowlist: ['file.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }] }) }], 'g1');
  const itemId = ids.a;
  // A real baseline and snapshot in the repo.
  fs.writeFileSync(path.join(fx.repo, 'file.txt'), 'baseline\n');
  g(fx.repo, 'add', 'file.txt'); const baseline = commitAll(fx.repo, 'baseline');
  fs.writeFileSync(path.join(fx.repo, 'file.txt'), 'changed\n');
  const snapshot = commitAll(fx.repo, 'snapshot');
  const tree = treeOf(fx.repo, snapshot);
  const run = fx.store.startRun(itemId, { cli: 'fake', model: 'worker' }, 'foreman', null, 'T1');
  fx.store.updateRun(run.id, { run_id: 'worker-1', worktree: fx.repo, state: 'finished' });
  fx.store.event('launched', { item: itemId, run: 'worker-1', actor: 'foreman', data: { attempt: run.attempt } });
  fx.store.event('acceptance', { item: itemId, run: 'worker-1', actor: 'foreman', data: { results: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] } });
  fx.store.transition(itemId, 'verifying', { actor: 'foreman' });
  const row = fx.store.queueReview(itemId, { attempt: run.attempt, runId: run.id, run: 'worker-1', snapshot, tree, baseline, claimToken: 'tok', autoReview: true }, 'foreman');
  fx.store.prepareReview(itemId, row);
  fx.store.attachReview(itemId, row, 'rv-1');
  fx.store.kvSet(`review-route:${row.id}`, JSON.stringify({ cli: 'fake', model: 'model-a' }));
  setSettings(fx.store, foremanSettings);
  const call = async (argv) => {
    if (argv[0] === 'review') return { out: { id: 'rv-1', status: 'finished', implementer_run: 'worker-1', commit: snapshot, ref: snapshot, run_id: 'reviewer-1', reviewer_cli: 'fake', reviewer_model: 'model-a', containment: 'clean', outcome: 'reviewed' } };
    if (argv[0] === 'result') return { ok: true, out: { id: 'reviewer-1', status: 'completed', model_requested: 'model-a', final_message: '```orch-review\n' + JSON.stringify({ nonce: row.nonce, verdict: 'pass', findings: [], rubrics: [], coverage: ['reviewed'], limitations: [] }) + '\n```' } };
    throw new Error(`unexpected call ${argv.join(' ')}`);
  };
  const d = new Dispatcher({ store: fx.store, stateRoot: fx.base, call, reviewQualified: () => true, reviewRouteFacts: () => null });
  return { fx, itemId, row, d };
}

test('routing: a passing review of a plan item goes integration-pending only when both switches hold', async (t) => {
  const on = await reviewedPlanItem(t, 'route-on', { integratePlanItems: true, delivery: deliveryOn });
  await reconcileReviews(on.d, on.d.settings);
  assert.equal(on.fx.store.getItem(on.itemId).state, 'integration-pending');

  const excluded = await reviewedPlanItem(t, 'route-excluded', { integratePlanItems: true, delivery: { ...deliveryOn, projects: {} } });
  await reconcileReviews(excluded.d, excluded.d.settings);
  assert.equal(excluded.fx.store.getItem(excluded.itemId).state, 'needs-review', 'an excluded project stays needs-review');

  const off = await reviewedPlanItem(t, 'route-off', { integratePlanItems: false, delivery: deliveryOn });
  await reconcileReviews(off.d, off.d.settings);
  assert.equal(off.fx.store.getItem(off.itemId).state, 'needs-review', 'the switch off stays needs-review');
});
