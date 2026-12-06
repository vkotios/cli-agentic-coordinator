// Foreman L3e-5: the end-to-end canary for plan-item integration over the REAL seam path.
// Every test builds one realistic stack: a temp state root and git repository under
// TEST_ROOT, a real store, a project with NO setup command (the checks are `node -e`
// commands), settings with integratePlanItems on and delivery enabled for the project,
// and a Dispatcher constructed WITHOUT an injected integrationSeam whose `call` is the
// real makeCall(stateRoot) -- so the claim, the worktree create/remove and the release
// are the real orch code running against the temp repository. Items reach
// integration-pending through a real finished passing review (the land tests' helpers,
// copied, not imported). Everything is driven through dispatcher.tick(). After every
// test the cleanup invariants are asserted: no claim held for any work package of the
// plan, no `seam-scratch:*` kv record, `git worktree list` shows only the main checkout,
// and no `orch/*seam*` branch is left.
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
import { makeCall } from '../src/foreman/engine.mjs';
import { loadConfig } from '../src/config.mjs';
import { cmdClaim, cmdRelease, readClaim } from '../src/claims.mjs';

// ---- fixtures ------------------------------------------------------------------------

function baseSetup(t, name, files = { 'a.txt': 'one\n' }) {
  const base = path.join(TEST_ROOT, `fm-canary-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(base, { recursive: true });
  const store = Store.open(base);
  t.after(() => {
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const repo = path.join(base, 'repo');
  const A = makeRepo(repo, files);
  g(repo, 'config', 'core.autocrlf', 'false'); // content checks compare bytes; never inherit a converting checkout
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

/** A submitted, goal-approved, plan-approved plan with its branch created at A; registers planId, ids and ref on fx. */
function makePlan(fx, items, goalId) {
  const res = submitPlan(fx.store, { project: 'alpha', goal: { id: goalId, text: `Ship ${goalId}` }, items }, 'test');
  fx.store.setGoalStatus('alpha', goalId, 'approved', 'test');
  approvePlan(fx.store, res.plan.id, res.sha256, 'test');
  const ref = planBranchRef(res.plan.id);
  fx.store.setPlanBranch(res.plan.id, { branch: planBranchName(res.plan.id), base: 'main', baseSha: fx.A, headSha: fx.A }, 'test');
  g(fx.repo, 'update-ref', ref, fx.A);
  fx.planId = res.plan.id;
  fx.ids = res.mapping;
  fx.ref = ref;
  return { planId: res.plan.id, ids: res.mapping, ref };
}

const treeOf = (repo, sha) => g(repo, 'rev-parse', `${sha}^{tree}`).trim();
const commitTree = (repo, tree, parent, msg) => g(repo, 'commit-tree', tree, '-p', parent, '-m', msg).trim();

/** A side commit on a branch off `base`, ending back on main with a clean worktree. */
function side(repo, branch, base, files) {
  g(repo, 'checkout', '-q', '-b', branch, base);
  for (const [rel, content] of Object.entries(files)) {
    const f = path.join(repo, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content);
  }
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

/** Make a blocked plan item dispatchable directly (the dispatcher owns the real promotion). */
function ready(store, itemId) {
  store.q("UPDATE items SET state = 'ready' WHERE id = ?").run(itemId);
}

/** A pending plan item with a real reviewed snapshot off A. */
function pendingItem(fx, localId, branch, files) {
  const itemId = fx.ids[localId];
  const S = side(fx.repo, branch, fx.A, files);
  reviewPass(fx.store, itemId, { runLabel: `run-${localId}`, snapshot: S, tree: treeOf(fx.repo, S), baseline: fx.A });
  pending(fx.store, itemId);
  return { itemId, S };
}

/** Foreman settings for the canary: no worker launches, plus the given overrides. */
function setSettings(store, over = {}) {
  store.setSetting('foreman', { maxConcurrent: 0, ...over }, 'test');
}

const deliveryOn = { enabled: true, projects: { alpha: {} } };

/** A dispatcher with the REAL seam path: no injected seam, `call` is the real makeCall. Every
 * worktree path a real `worktree create` call returns is captured on fx.seamWorktrees so the
 * cleanup invariants can assert the directory is gone from disk. */
function realDispatcher(fx, wrapCall = null) {
  const real = makeCall(fx.base);
  fx.seamWorktrees = [];
  const capture = async (argv, opts) => {
    const r = await real(argv, opts);
    if (Array.isArray(argv) && argv[0] === 'worktree' && argv[1] === 'create' && r && r.ok === true && typeof r.out?.path === 'string') {
      fx.seamWorktrees.push(r.out.path);
    }
    return r;
  };
  const call = wrapCall ? (argv, opts) => wrapCall(capture, argv, opts) : capture;
  return new Dispatcher({ store: fx.store, stateRoot: fx.base, call, reviewQualified: () => true, reviewRouteFacts: () => null });
}

const eventsOf = (store, kind) => store.events().filter((e) => e.kind === kind);
const worktreeCount = (repo) => g(repo, 'worktree', 'list').trim().split(/\r?\n/).length;

/** A check script that records every branch ref of the checkout it runs in -- the seam
 * worktree shares the repository, so the plan branch ref it sees is the real one -- into
 * `log`, one `<sha> <refname>` line per ref. */
const recordRefs = (log) => `require('fs').appendFileSync(${JSON.stringify(log)}, require('child_process').execSync('git for-each-ref refs/heads --format="%(objectname) %(refname)"'));`;

/** The plan branch tips a check recorded, in order: the sha of every recorded line that
 * names the plan ref. Empty when the check never ran or recorded nothing. */
function recordedTips(log, ref) {
  let text;
  try { text = fs.readFileSync(log, 'utf8'); } catch { return []; }
  return text.split(/\r?\n/).filter((line) => line.endsWith(` ${ref}`)).map((line) => line.split(' ')[0]);
}

/** No seam resource remains: no scratch record, no worktree beyond the main checkout, no
 * seam branch, and every worktree directory the real seam created during the test is gone
 * from disk (the paths are captured from the real `worktree create` calls). */
function assertNoSeamResources(fx) {
  const scratches = fx.store.q("SELECT key FROM kv WHERE key LIKE 'seam-scratch:%'").all();
  assert.deepEqual(scratches, [], 'no seam-scratch kv record is left');
  const worktrees = g(fx.repo, 'worktree', 'list').trim().split(/\r?\n/);
  assert.equal(worktrees.length, 1, `only the main checkout remains in git worktree list: ${worktrees.join(' | ')}`);
  assert.equal(g(fx.repo, 'branch', '--list', 'orch/*seam*').trim(), '', 'no orch/*seam* branch is left');
  for (const wt of fx.seamWorktrees ?? []) {
    assert.equal(fs.existsSync(wt), false, `the seam worktree directory is gone from disk: ${wt}`);
  }
}

/** The cleanup invariants every test asserts at the end (and between ticks where useful). */
function assertClean(fx, planId) {
  const cfg = loadConfig(fx.base);
  const wps = fx.store.q('SELECT id, wp FROM items WHERE plan_id = ?').all(planId).map((r) => r.wp || r.id);
  for (const wp of wps) {
    const claim = readClaim(cfg, wp);
    assert.equal(claim.state, 'absent', `no claim is held for ${wp} (found ${claim.state})`);
  }
  assertNoSeamResources(fx);
}

// ---- canary 1: the happy path ----------------------------------------------------------

test('canary 1: two overlapping items integrate on consecutive ticks; the second seam runs the first item check on the assembled tree', { timeout: 150000 }, async (t) => {
  const fx = baseSetup(t, 'happy');
  // The first item's check appends a marker line that records whether the second item's
  // file is visible in the checkout it runs in: 'a:0' on its own assembled tree, 'a:1'
  // when the predecessor check runs inside the second item's seam on the assembled tree.
  const markerLog = path.join(fx.base, 'marker.log');
  const marker = () => { try { return fs.readFileSync(markerLog, 'utf8'); } catch { return ''; } };
  // Each check also records the branch refs visible from its own checkout, so the test can
  // prove the plan ref had not moved yet while the check was running.
  const refLogA = path.join(fx.base, 'ref-a.log');
  const refLogB = path.join(fx.base, 'ref-b.log');
  const aCheck = `require('fs').appendFileSync(${JSON.stringify(markerLog)}, 'a:' + (require('fs').existsSync('shared/b.txt') ? '1' : '0') + String.fromCharCode(10)); ${recordRefs(refLogA)}`;
  const bCheck = `require('fs').appendFileSync(${JSON.stringify(markerLog)}, 'b' + String.fromCharCode(10)); ${recordRefs(refLogB)}`;
  const { planId, ids, ref } = makePlan(fx, [
    { id: 'a', ...baseItem({ allowlist: ['shared/'], acceptance: [{ kind: 'command', argv: ['node', '-e', aCheck] }] }) },
    { id: 'b', ...baseItem({ title: 'Second thing', allowlist: ['shared/'], acceptance: [{ kind: 'command', argv: ['node', '-e', bCheck] }], depends_on: ['a'] }) },
  ], 'g1');
  pendingItem(fx, 'a', 'snap-a', { 'shared/a.txt': 'from a\n' });
  ready(fx.store, ids.b);
  pendingItem(fx, 'b', 'snap-b', { 'shared/b.txt': 'from b\n' });
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  const d = realDispatcher(fx);

  await d.tick();
  assert.equal(fx.store.getItem(ids.a).state, 'integrated', 'the first item integrated on tick 1');
  assert.equal(fx.store.getItem(ids.b).state, 'integration-pending', 'the second item waits (one seam per tick)');
  const first = g(fx.repo, 'rev-parse', ref).trim();
  assert.equal(fx.store.getPlan(planId).head_sha, first, 'the plan head is recorded after tick 1');
  assert.equal(marker(), 'a:0\n', 'the first item check ran once, without the second item file visible');
  assert.deepEqual(recordedTips(refLogA, ref), [fx.A], "the first item's own check saw the plan ref still at the pre-integration tip");
  assertClean(fx, planId);

  await d.tick();
  assert.equal(fx.store.getItem(ids.b).state, 'integrated', 'the second item integrated on tick 2');
  const head = g(fx.repo, 'rev-parse', ref).trim();
  assert.equal(fx.store.getPlan(planId).head_sha, head, 'the plan head equals the second commit');
  assert.notEqual(head, first, 'the ref moved for the second item');
  assert.equal(g(fx.repo, 'rev-parse', `${head}^`).trim(), first, 'the second commit sits on the first');
  assert.equal(g(fx.repo, 'show', `${head}:shared/a.txt`), 'from a\n', 'the assembled tree carries the first item change');
  assert.equal(g(fx.repo, 'show', `${head}:shared/b.txt`), 'from b\n', 'the assembled tree carries the second item change');
  assert.equal(marker(), 'a:0\nb\na:1\n', 'the second seam ran its own check and then the first item check against the assembled tree');
  assert.deepEqual(recordedTips(refLogB, ref), [first], "the second item's own check saw the plan ref still at the first commit");
  assert.deepEqual(recordedTips(refLogA, ref), [fx.A, first], 'the predecessor check inside the second seam saw the ref at the first commit, not at the commit it was about to create');
  assertClean(fx, planId);
});

// ---- canary 2: a textual conflict parks base-stale --------------------------------------

test('canary 2: two items editing the same line differently - the second parks base-stale on tick 2 and the ref is unchanged by it', { timeout: 150000 }, async (t) => {
  // same.txt exists in the baseline, so both snapshots MODIFY it differently: a real
  // textual conflict, not two unrelated file additions that could never collide.
  const fx = baseSetup(t, 'conflict', { 'a.txt': 'one\n', 'same.txt': 'base\n' });
  const { planId, ids, ref } = makePlan(fx, [
    { id: 'a', ...baseItem({ allowlist: ['same.txt'] }) },
    { id: 'b', ...baseItem({ title: 'Second thing', allowlist: ['same.txt'], depends_on: ['a'] }) },
  ], 'g1');
  pendingItem(fx, 'a', 'snap-a', { 'same.txt': 'from a\n' });
  ready(fx.store, ids.b);
  pendingItem(fx, 'b', 'snap-b', { 'same.txt': 'from b\n' });
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  const d = realDispatcher(fx);

  await d.tick();
  assert.equal(fx.store.getItem(ids.a).state, 'integrated', 'the first item integrated');
  const first = g(fx.repo, 'rev-parse', ref).trim();
  assertClean(fx, planId);

  await d.tick();
  const parked = fx.store.getItem(ids.b);
  assert.equal(parked.state, 'parked', 'the second item parked');
  assert.equal(parked.park_tag, 'base-stale', 'the park tag is base-stale');
  assert.equal(parked.park_reason, 'conflict', 'the park reason names the textual conflict');
  assert.equal(g(fx.repo, 'rev-parse', ref).trim(), first, 'the ref is unchanged by the parked item');
  const rowsForB = fx.store.listDeliveries({ plan: planId }).filter((row) => row.item === ids.b);
  assert.deepEqual(rowsForB, [], 'no delivery row of any state exists for the second item');
  assert.equal(fx.store.getItem(ids.a).state, 'integrated', 'the first item stays integrated');
  assertClean(fx, planId);
});

// ---- canary 3: seam failures park check-failed -------------------------------------------

test('canary 3a: an acceptance command that fails on the assembled commit parks check-failed with the command in the reason', { timeout: 150000 }, async (t) => {
  const fx = baseSetup(t, 'check-failed');
  // The failing check first records the branch refs visible from its own checkout, so the
  // test can prove the plan ref had not moved yet while the failing check was running.
  const refLog = path.join(fx.base, 'ref-a.log');
  const failCheck = `${recordRefs(refLog)} process.exit(1);`;
  const { planId, ids, ref } = makePlan(fx, [
    { id: 'a', ...baseItem({ allowlist: ['a.mjs'], acceptance: [{ kind: 'command', argv: ['node', '-e', failCheck] }] }) },
  ], 'g1');
  pendingItem(fx, 'a', 'snap-a', { 'a.txt': 'changed\n' });
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  const d = realDispatcher(fx);

  await d.tick();
  const parked = fx.store.getItem(ids.a);
  assert.equal(parked.state, 'parked', 'the item parked');
  assert.equal(parked.park_tag, 'check-failed', 'the park tag is check-failed');
  assert.match(parked.park_reason, /process\.exit\(1\)/, 'the reason names the command');
  assert.match(parked.park_reason, /exited 1/, 'the reason names the exit');
  assert.deepEqual(recordedTips(refLog, ref), [fx.A], 'the failing check saw the plan ref still at the pre-integration tip');
  assert.equal(g(fx.repo, 'rev-parse', ref).trim(), fx.A, 'the ref is unchanged');
  assert.deepEqual(fx.store.listDeliveries({ plan: planId }), [], 'no delivery row exists');
  assertClean(fx, planId);
});

test('canary 3b: two independently passing items whose combination fails the earlier item check - the second parks and the ref stays at the first commit', { timeout: 150000 }, async (t) => {
  const fx = baseSetup(t, 'combination');
  // The first item's check passes alone but refuses the second item's change, so the
  // combination can only be caught by the predecessor check inside the second seam.
  const aCheck = [
    "const fs = require('fs');",
    `if (fs.readFileSync('shared/x.txt', 'utf8') !== 'good' + String.fromCharCode(10)) process.exit(1);`,
    `if (fs.existsSync('shared/y.txt') && fs.readFileSync('shared/y.txt', 'utf8') === 'poison' + String.fromCharCode(10)) process.exit(1);`,
  ].join(' ');
  const { planId, ids, ref } = makePlan(fx, [
    { id: 'a', ...baseItem({ allowlist: ['shared/'], acceptance: [{ kind: 'command', argv: ['node', '-e', aCheck] }] }) },
    { id: 'b', ...baseItem({ title: 'Second thing', allowlist: ['shared/'], acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }], depends_on: ['a'] }) },
  ], 'g1');
  pendingItem(fx, 'a', 'snap-a', { 'shared/x.txt': 'good\n' });
  ready(fx.store, ids.b);
  pendingItem(fx, 'b', 'snap-b', { 'shared/y.txt': 'poison\n' });
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  const d = realDispatcher(fx);

  await d.tick();
  assert.equal(fx.store.getItem(ids.a).state, 'integrated', 'the first item integrated (its check passes alone)');
  const first = g(fx.repo, 'rev-parse', ref).trim();
  assertClean(fx, planId);

  await d.tick();
  const parked = fx.store.getItem(ids.b);
  assert.equal(parked.state, 'parked', 'the second item parked');
  assert.equal(parked.park_tag, 'check-failed', 'the park tag is check-failed');
  assert.match(parked.park_reason, /exited 1/, 'the reason names the failing predecessor check');
  assert.equal(g(fx.repo, 'rev-parse', ref).trim(), first, 'the ref stays at the first item commit');
  assert.equal(fx.store.getItem(ids.a).state, 'integrated', 'the first item stays integrated');
  assertClean(fx, planId);
});

test('canary 3c: an acceptance command that exceeds its explicit per-check timeout parks check-failed and the ref never moves', { timeout: 150000 }, async (t) => {
  const fx = baseSetup(t, 'timeout');
  const { planId, ids, ref } = makePlan(fx, [
    { id: 'a', ...baseItem({ allowlist: ['a.mjs'], acceptance: [{ kind: 'command', argv: ['node', '-e', 'setInterval(()=>{},1000)'], timeout_s: 2 }] }) },
  ], 'g1');
  pendingItem(fx, 'a', 'snap-a', { 'a.txt': 'changed\n' });
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  const d = realDispatcher(fx);

  await d.tick();
  const parked = fx.store.getItem(ids.a);
  assert.equal(parked.state, 'parked', 'the item parked');
  assert.equal(parked.park_tag, 'check-failed', 'the park tag is check-failed');
  assert.match(parked.park_reason, /timed out/, 'the reason names the timeout');
  assert.equal(g(fx.repo, 'rev-parse', ref).trim(), fx.A, 'the ref is unchanged');
  assert.deepEqual(fx.store.listDeliveries({ plan: planId }), [], 'no delivery row exists');
  assertClean(fx, planId);
});

// ---- canary 4: crash reconciliation -------------------------------------------------------

test('canary 4a: a crash after the ref moved and before the store recorded is reconciled from the actual ref and never re-applied', { timeout: 150000 }, async (t) => {
  const fx = baseSetup(t, 'crash-moved');
  const { planId, ids, ref } = makePlan(fx, [
    { id: 'a', ...baseItem({ allowlist: ['a.mjs'] }) },
  ], 'g1');
  const { itemId, S } = pendingItem(fx, 'a', 'snap-a', { 'a.txt': 'changed\n' });
  // The crash state: a `preparing` integrate row and the ref already moved by real git.
  const row = fx.store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: fx.A, targetSha: S, data: { ref, receipt: 'r-crash', mode: 'fast-forward' }, actor: 'test' });
  g(fx.repo, 'update-ref', ref, S);
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  const d = realDispatcher(fx);

  await d.tick();
  assert.equal(fx.store.getItem(itemId).state, 'integrated', 'the item was reconciled to integrated');
  assert.equal(fx.store.getDelivery(row.id).state, 'done', 'the row was reconciled to done');
  assert.equal(g(fx.repo, 'rev-parse', ref).trim(), S, 'the ref is at the crashed target');
  assert.equal(fx.store.getPlan(planId).head_sha, S, 'the plan head was recorded');
  assertClean(fx, planId);

  await d.tick();
  assert.equal(g(fx.repo, 'rev-parse', ref).trim(), S, 'the ref never moved again');
  assert.equal(fx.store.getItem(itemId).state, 'integrated', 'the item stays integrated');
  assert.equal(fx.store.listDeliveries({ plan: planId, state: 'done' }).filter((r) => r.kind === 'integrate').length, 1, 'the integration was never re-applied');
  assertClean(fx, planId);
});

test('canary 4b: a preparing row whose ref never moved is abandoned and the item is retried', { timeout: 150000 }, async (t) => {
  const fx = baseSetup(t, 'crash-still');
  const { planId, ids, ref } = makePlan(fx, [
    { id: 'a', ...baseItem({ allowlist: ['a.mjs'] }) },
  ], 'g1');
  const { itemId, S } = pendingItem(fx, 'a', 'snap-a', { 'a.txt': 'changed\n' });
  // The reverse crash state: a `preparing` row and the ref still at A.
  const row = fx.store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: fx.A, targetSha: S, data: { ref, receipt: 'r-crash', mode: 'fast-forward' }, actor: 'test' });
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  const d = realDispatcher(fx);

  await d.tick();
  assert.equal(fx.store.getDelivery(row.id).state, 'abandoned', 'the row was abandoned');
  assert.equal(fx.store.getItem(itemId).state, 'integrated', 'the item was retried (the same tick reconciles and then integrates)');
  const head = g(fx.repo, 'rev-parse', ref).trim();
  assert.notEqual(head, fx.A, 'the ref moved for the retry');
  assert.equal(fx.store.getPlan(planId).head_sha, head, 'the plan head equals the ref');
  assertClean(fx, planId);
});

// ---- canary 5: the plan ref moved behind the Foreman's back -------------------------------

test('canary 5: a plan ref changed behind the Foreman back stops delivery with plan-head-mismatch and parks nothing', { timeout: 150000 }, async (t) => {
  const fx = baseSetup(t, 'read-back');
  const { planId, ids, ref } = makePlan(fx, [
    { id: 'a', ...baseItem({ allowlist: ['a.mjs'] }) },
  ], 'g1');
  pendingItem(fx, 'a', 'snap-a', { 'a.txt': 'changed\n' });
  // Point the plan ref somewhere else behind the Foreman's back.
  const diverted = commitTree(fx.repo, treeOf(fx.repo, fx.A), fx.A, 'diverted by someone else');
  g(fx.repo, 'update-ref', ref, diverted);
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  const d = realDispatcher(fx);

  await d.tick();
  const item = fx.store.getItem(ids.a);
  assert.equal(item.state, 'integration-pending', 'the item was not integrated');
  assert.equal(item.park_tag ?? null, null, 'nothing parked the item');
  const ticks = eventsOf(fx.store, 'integration-tick');
  assert.equal(ticks.length, 1, 'exactly one integration tick event');
  assert.equal(ticks[0].data.reason, 'plan-head-mismatch', 'the tick stopped with plan-head-mismatch');
  assert.equal(ticks[0].data.integrated, 0);
  assert.equal(ticks[0].data.parked, 0);
  assert.equal(g(fx.repo, 'rev-parse', ref).trim(), diverted, 'the diverted ref was left where it was');
  assertClean(fx, planId);
});

// ---- canary 6: a transient seam failure (the claim is held by another actor) ---------------

test('canary 6: a claim held by another actor makes the seam unavailable - no park, no integration; after the release the next tick integrates', { timeout: 150000 }, async (t) => {
  const fx = baseSetup(t, 'transient');
  const { planId, ids, ref } = makePlan(fx, [
    { id: 'a', ...baseItem({ allowlist: ['a.mjs'] }) },
  ], 'g1');
  const { itemId } = pendingItem(fx, 'a', 'snap-a', { 'a.txt': 'changed\n' });
  const cfg = loadConfig(fx.base);
  const wp = ids.a; // plan items carry no wp of their own, so the work package is the item id
  // Another actor holds the work package. (The handoff suggested `cmdClaim` as
  // 'someone-else', but orch's claimant list has no such name; 'owner' is another actor.)
  const foreign = await cmdClaim(cfg, { _: [wp], by: 'owner' }, { log() {} });
  const foreignToken = foreign && typeof (/** @type {any} */ (foreign).token) === 'string' ? /** @type {any} */ (foreign).token : null;
  assert.ok(foreignToken, 'the foreign claim holds a token');
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  const d = realDispatcher(fx);

  await d.tick();
  const item = fx.store.getItem(itemId);
  assert.equal(item.state, 'integration-pending', 'the item stays integration-pending');
  assert.equal(item.park_tag ?? null, null, 'no park');
  const ticks = eventsOf(fx.store, 'integration-tick');
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].data.reason, 'seam-unavailable', 'the tick recorded a transient seam failure');
  assert.equal(ticks[0].data.parked, 0);
  assert.equal(ticks[0].data.integrated, 0);
  const held = readClaim(cfg, wp);
  assert.equal(held.state, 'ok', 'the foreign claim is still held');
  assert.equal(held.value.by, 'owner', 'the foreign claim was not touched');
  assert.equal(held.value.token, foreignToken, 'the foreign claim token is unchanged');
  assertNoSeamResources(fx);

  await cmdRelease(cfg, { _: [wp], by: 'owner' }, { log() {} });
  await d.tick();
  assert.equal(fx.store.getItem(itemId).state, 'integrated', 'the next tick integrated the item');
  assert.notEqual(g(fx.repo, 'rev-parse', ref).trim(), fx.A, 'the ref moved');
  assertClean(fx, planId);
});

test('canary 6b: a paused Foreman and integratePlanItems false leave pending items untouched while recovery still runs', { timeout: 150000 }, async (t) => {
  const fx = baseSetup(t, 'switches');
  const { planId, ids } = makePlan(fx, [
    { id: 'a', ...baseItem({ allowlist: ['a.mjs'] }) },
  ], 'g1');
  const { itemId } = pendingItem(fx, 'a', 'snap-a', { 'a.txt': 'changed\n' });
  // A leftover scratch record with a token but no worktree and no claim: recovery has
  // nothing to remove or release, so it reports the record recovered and deletes it.
  fx.store.kvSet(`seam-scratch:${itemId}`, JSON.stringify({ state: 'present', wp: itemId, plan: planId, commit: fx.A, started: new Date().toISOString(), slice: 'seam-a1-aaaaaaaa', claimToken: 'cafebabe', item: itemId, actor: 'foreman' }));
  const d = realDispatcher(fx);

  setSettings(fx.store, { paused: true, integratePlanItems: true, delivery: deliveryOn });
  await d.tick();
  assert.equal(fx.store.getItem(itemId).state, 'integration-pending', 'paused: the item is untouched');
  assert.equal(eventsOf(fx.store, 'integration-tick').length, 0, 'paused: no integration ran');
  assert.equal(fx.store.kvGet(`seam-scratch:${itemId}`), null, 'paused: the scratch record was still recovered');
  assert.equal(eventsOf(fx.store, 'seam-recovery').length, 1, 'paused: recovery still ran');

  setSettings(fx.store, { integratePlanItems: false, delivery: deliveryOn });
  await d.tick();
  assert.equal(fx.store.getItem(itemId).state, 'integration-pending', 'switch off: the item is untouched');
  assert.equal(eventsOf(fx.store, 'integration-tick').length, 0, 'switch off: no integration ran');
  assertClean(fx, planId);
});

// ---- canary 7: recovery of a real leftover worktree, claim and scratch record --------------

test('canary 7: a stale seam scratch record with a real leftover worktree and claim is recovered even with the switch off', { timeout: 150000 }, async (t) => {
  const fx = baseSetup(t, 'recovery');
  const { planId, ids } = makePlan(fx, [
    { id: 'a', ...baseItem({ allowlist: ['a.mjs'] }) },
  ], 'g1');
  const { itemId } = pendingItem(fx, 'a', 'snap-a', { 'a.txt': 'changed\n' });
  const cfg = loadConfig(fx.base);
  const wp = ids.a;
  const call = makeCall(fx.base);
  // The leftovers, created with the real orch code under actor 'foreman'.
  const claim = await cmdClaim(cfg, { _: [wp], by: 'foreman' }, { log() {} });
  const claimToken = claim && typeof (/** @type {any} */ (claim).token) === 'string' ? /** @type {any} */ (claim).token : null;
  assert.ok(claimToken, 'the leftover claim holds a token');
  const slice = `seam-a1-${crypto.randomBytes(4).toString('hex')}`;
  const wt = await call(['worktree', 'create', '--repo', fx.repo, '--wp', wp, '--slice', slice, '--by', 'foreman', '--base', fx.A]);
  assert.equal(wt.ok, true, wt.error || 'the leftover worktree was created');
  const worktreeId = wt.out.id;
  const worktreePath = wt.out.path;
  assert.ok(fs.existsSync(worktreePath), 'the leftover worktree exists on disk');
  // The kv record, written exactly the way seam.mjs writes its `present` state.
  fx.store.kvSet(`seam-scratch:${itemId}`, JSON.stringify({ state: 'present', wp, plan: planId, commit: fx.A, started: new Date().toISOString(), slice, claimToken, item: itemId, worktreeId, path: worktreePath, actor: 'foreman' }));
  assert.equal(worktreeCount(fx.repo), 2, 'the leftover worktree is registered in the repo');
  setSettings(fx.store, { integratePlanItems: false, delivery: deliveryOn });
  const d = realDispatcher(fx);

  await d.tick();
  const recovery = eventsOf(fx.store, 'seam-recovery');
  assert.equal(recovery.length, 1, 'exactly one recovery event');
  assert.deepEqual(recovery[0].data.recovered, [`seam-scratch:${itemId}`], 'the record was recovered');
  assert.equal(fx.store.kvGet(`seam-scratch:${itemId}`), null, 'the record was deleted');
  assert.equal(readClaim(cfg, wp).state, 'absent', 'the claim was released');
  assert.equal(fs.existsSync(worktreePath), false, 'the worktree directory is gone');
  assert.equal(worktreeCount(fx.repo), 1, 'only the main checkout remains');
  assert.equal(g(fx.repo, 'branch', '--list', 'orch/*seam*').trim(), '', 'no seam branch is left');
  assert.equal(fx.store.getItem(itemId).state, 'integration-pending', 'the item was not integrated (the switch is off)');
  assertClean(fx, planId);
});

// ---- canary 8: a plan abandoned while the seam runs ----------------------------------------

test('canary 8: a plan abandoned while the seam runs - the ref never moves, no row is written, and the cleanup invariants hold', { timeout: 150000 }, async (t) => {
  const fx = baseSetup(t, 'abandon');
  const { planId, ids, ref } = makePlan(fx, [
    { id: 'a', ...baseItem({ allowlist: ['a.mjs'] }) },
  ], 'g1');
  const { itemId } = pendingItem(fx, 'a', 'snap-a', { 'a.txt': 'changed\n' });
  setSettings(fx.store, { integratePlanItems: true, delivery: deliveryOn });
  // Deterministic abandon point: right after the real seam created its worktree, while
  // the seam is still running its checks and before any delivery row could be written.
  const d = realDispatcher(fx, async (real, argv, opts) => {
    const r = await real(argv, opts);
    if (argv[0] === 'worktree' && argv[1] === 'create' && r && r.ok === true) {
      fx.store.abandonPlan(planId, 'op', 'superseded while the seam ran', { force: true });
    }
    return r;
  });

  await d.tick();
  assert.equal(fx.store.getPlan(planId).state, 'failed', 'the plan was abandoned');
  assert.equal(g(fx.repo, 'rev-parse', ref).trim(), fx.A, 'the ref never moved for the abandoned plan');
  assert.deepEqual(fx.store.listDeliveries({ plan: planId }), [], 'no delivery row was written');
  assert.equal(fx.store.getItem(itemId).state, 'integration-pending', 'the item stays integration-pending (abandoning a plan does not touch its items)');
  const ticks = eventsOf(fx.store, 'integration-tick');
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].data.reason, 'plan-not-live', 'the tick stopped with plan-not-live');
  assertClean(fx, planId);
});
