// Foreman L3c: a passed review of a plan item routes to integration-pending (behind the
// integratePlanItems setting), integratePlanItems drives the pending items through
// integrateItem, and an integrated item can no longer be reopened.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TEST_ROOT } from './helpers.mjs';
import { makeRepo, commitAll, g } from './wf-helpers.mjs';
import { Store } from '../src/foreman/store.mjs';
import { addProject, submitPlan, approvePlan } from '../src/foreman/api.mjs';
import { planBranchName, planBranchRef } from '../src/foreman/plan-branch.mjs';
import { integrateItem, integratePlanItems, reconcileIntegrations } from '../src/foreman/integrate.mjs';
import { assembleSnapshot, resolveCommit, isAncestor, readCommitFacts, advanceRef } from '../src/foreman/git.mjs';
import { deriveAttention } from '../src/foreman/attention.mjs';

const realGit = { assembleSnapshot, resolveCommit, isAncestor, readCommitFacts, advanceRef };
const okSeam = async () => ({ ok: true });
const nopeSeam = async () => ({ ok: false, error: 'nope' });

function setup(t, name) {
  const base = path.join(TEST_ROOT, `fm-land-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(base, { recursive: true });
  const store = Store.open(base);
  t.after(() => { store.close(); fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const repo = path.join(base, 'repo');
  const A = makeRepo(repo, { 'a.txt': 'one\n' });
  addProject(store, { id: 'alpha', repo }, 'test');
  const res = submitPlan(store, plan(), 'test');
  store.setGoalStatus('alpha', 'g1', 'approved', 'test');
  approvePlan(store, res.plan.id, res.sha256, 'test');
  const ref = planBranchRef(res.plan.id);
  store.setPlanBranch(res.plan.id, { branch: planBranchName(res.plan.id), base: 'main', baseSha: A, headSha: A }, 'test');
  g(repo, 'update-ref', ref, A);
  return { base, repo, store, planId: res.plan.id, itemId: res.mapping.a, itemId2: res.mapping.b, ref, A };
}

const baseItem = (over = {}) => ({
  title: 'Do a thing',
  handoff: 'TASK: do the thing\nFILES YOU MAY EDIT: a.mjs',
  allowlist: ['a.mjs'],
  acceptance: [{ kind: 'command', argv: ['node', '--test', 'a.test.mjs'] }],
  task: { version: 1, type: 'helper', class: 'C2', size: 'XS', risk: 'standard', tools: [], modalities: ['text'], contextTokens: 1024, capability: 'coding' },
  ...over,
});

const plan = (over = {}) => ({
  project: 'alpha',
  goal: { id: 'g1', text: 'Ship the intake' },
  items: [
    { id: 'a', ...baseItem() },
    { id: 'b', ...baseItem({ title: 'Do another thing', allowlist: ['b.mjs'], depends_on: ['a'] }) },
  ],
  ...over,
});

/** Drive one review pass on an item: run, verifying, queued review, finished with `outcome`. */
function reviewPass(store, itemId, { runLabel = 'run-1', snapshot = 'a'.repeat(40), tree = 'b'.repeat(40), baseline = 'c'.repeat(40), outcome = 'pass' } = {}) {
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

/** A plan with three independent integration-pending items (the limit tests need more than two). */
function setupThree(t, name) {
  const base = path.join(TEST_ROOT, `fm-land-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(base, { recursive: true });
  const store = Store.open(base);
  t.after(() => { store.close(); fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const repo = path.join(base, 'repo');
  const A = makeRepo(repo, { 'a.txt': 'one\n' });
  addProject(store, { id: 'alpha', repo }, 'test');
  const res = submitPlan(store, plan({ items: [
    { id: 'a', ...baseItem() },
    { id: 'b', ...baseItem({ title: 'Second thing', allowlist: ['b.mjs'] }) },
    { id: 'c', ...baseItem({ title: 'Third thing', allowlist: ['c.mjs'] }) },
  ] }), 'test');
  store.setGoalStatus('alpha', 'g1', 'approved', 'test');
  approvePlan(store, res.plan.id, res.sha256, 'test');
  const ref = planBranchRef(res.plan.id);
  store.setPlanBranch(res.plan.id, { branch: planBranchName(res.plan.id), base: 'main', baseSha: A, headSha: A }, 'test');
  g(repo, 'update-ref', ref, A);
  const ids = [res.mapping.a, res.mapping.b, res.mapping.c];
  ids.forEach((id, i) => {
    const S = side(repo, `snap-${i}`, A, { [`item-${i}.txt`]: `from ${i}\n` });
    reviewPass(store, id, { runLabel: `run-${i}`, snapshot: S, tree: treeOf(repo, S), baseline: A });
    pending(store, id);
  });
  return { base, repo, store, planId: res.plan.id, ids, ref, A };
}

const treeOf = (repo, sha) => g(repo, 'rev-parse', `${sha}^{tree}`).trim();
const snapshotOf = (repo, sha, baseline) => ({ sha, tree: treeOf(repo, sha), baseline });

/** A side commit on a branch off `base`, ending back on main with a clean worktree. */
function side(repo, branch, base, files, msg = 'side') {
  g(repo, 'checkout', '-q', '-b', branch, base);
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(repo, rel), content);
  const sha = commitAll(repo, msg);
  g(repo, 'checkout', '-q', 'main');
  return sha;
}

const commitTree = (repo, tree, parent, msg) => g(repo, 'commit-tree', tree, '-p', parent, '-m', msg).trim();

// ---- 1. routing -----------------------------------------------------------------------

test('routing: a passed review of a plan item goes to integration-pending when the setting is on', (t) => {
  const { store, itemId } = setup(t, 'route-on');
  const review = reviewPass(store, itemId);
  const res = store.applyReviewDecision(itemId, review, { state: 'reviewing' }, { outcome: 'pass', containment: 'clear', unresolved: false }, { autoReview: true, integratePlanItems: true }, 'test');
  assert.equal(res.state, 'integration-pending');
  assert.equal(store.events({ item: itemId }).at(-1).kind, 'item-integration-pending');
});

test('routing: a passed review goes to needs-review when the setting is absent or false', (t) => {
  const first = setup(t, 'route-absent');
  const review = reviewPass(first.store, first.itemId);
  const absent = first.store.applyReviewDecision(first.itemId, review, { state: 'reviewing' }, { outcome: 'pass', containment: 'clear', unresolved: false }, { autoReview: true }, 'test');
  assert.equal(absent.state, 'needs-review');
  const second = setup(t, 'route-false');
  const review2 = reviewPass(second.store, second.itemId);
  const off = second.store.applyReviewDecision(second.itemId, review2, { state: 'reviewing' }, { outcome: 'pass', containment: 'clear', unresolved: false }, { autoReview: true, integratePlanItems: false }, 'test');
  assert.equal(off.state, 'needs-review');
});

test('routing: an item with no plan goes to needs-review even when the setting is on', (t) => {
  const { store, repo, A } = setup(t, 'route-noplan');
  const res2 = submitPlan(store, plan({ items: [{ id: 'solo', ...baseItem() }] }), 'test');
  store.setGoalStatus('alpha', 'g1', 'approved', 'test');
  approvePlan(store, res2.plan.id, res2.sha256, 'test');
  const soloId = res2.mapping.solo;
  // The no-plan routing guard keys on plan_id being NULL, so detach the item from its plan.
  store.q('UPDATE items SET plan_id = NULL WHERE id = ?').run(soloId);
  assert.equal(store.getItem(soloId).plan_id, null, 'the item is standalone: plan_id is NULL');
  const review = reviewPass(store, soloId);
  const res = store.applyReviewDecision(soloId, review, { state: 'reviewing' }, { outcome: 'pass', containment: 'clear', unresolved: false }, { autoReview: true, integratePlanItems: true }, 'test');
  assert.equal(res.state, 'needs-review');
  assert.equal(store.getPlan(res2.plan.id).branch, null, 'the plan has no branch, so nothing routes');
  void repo; void A;
});

// ---- 2. integrationInputs -------------------------------------------------------------

test('integrationInputs: the receipt and snapshot of the passing review, null otherwise', (t) => {
  const { repo, store, itemId, itemId2, A } = setup(t, 'inputs');
  assert.equal(store.integrationInputs(itemId), null, 'not integration-pending');
  const S = side(repo, 'snap', A, { 'item.txt': 'one\n' });
  const review = reviewPass(store, itemId, { snapshot: S, tree: treeOf(repo, S), baseline: A });
  assert.equal(store.integrationInputs(itemId), null, 'a passing review but not pending');
  pending(store, itemId);
  const inputs = store.integrationInputs(itemId);
  assert.ok(inputs, 'the receipt exists');
  assert.equal(inputs.receiptId, String(review.id));
  assert.deepEqual(inputs.snapshot, { sha: S, tree: treeOf(repo, S), baseline: A });
  ready(store, itemId2);
  reviewPass(store, itemId2, { runLabel: 'run-b', outcome: 'send-back' });
  pending(store, itemId2);
  assert.equal(store.integrationInputs(itemId2), null, 'pending without a passing review');
});

// ---- 3. integratePlanItems: happy path -------------------------------------------------

test('integratePlanItems: two pending items with disjoint snapshots integrate in seq order', async (t) => {
  const { repo, store, planId, itemId, itemId2, ref, A } = setup(t, 'two');
  const Sa = side(repo, 'snap-a', A, { 'a-item.txt': 'from a\n' });
  const Sb = side(repo, 'snap-b', A, { 'b-item.txt': 'from b\n' });
  reviewPass(store, itemId, { runLabel: 'run-a', snapshot: Sa, tree: treeOf(repo, Sa), baseline: A });
  ready(store, itemId2);
  reviewPass(store, itemId2, { runLabel: 'run-b', snapshot: Sb, tree: treeOf(repo, Sb), baseline: A });
  pending(store, itemId);
  pending(store, itemId2);
  const seen = [];
  const seam = async (input) => {
    seen.push({ item: input.item, head: store.getPlan(planId).head_sha, ref: g(repo, 'rev-parse', ref).trim() });
    return { ok: true };
  };
  const res = await integratePlanItems({ store, repo, plan: planId, seam, actor: 'test' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.parked, []);
  assert.deepEqual(res.integrated.map((i) => i.item), [itemId, itemId2], 'seq order');
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[0], { item: itemId, head: A, ref: A }, 'before a: head_sha equals the ref at A');
  assert.deepEqual(seen[1], { item: itemId2, head: res.integrated[0].commit, ref: res.integrated[0].commit }, 'after a: head_sha equals the ref at a\'s commit');
  const head = store.getPlan(planId).head_sha;
  assert.equal(head, res.integrated[1].commit);
  assert.equal(head, g(repo, 'rev-parse', ref).trim(), 'head_sha equals the ref after each step');
  assert.equal(g(repo, 'rev-parse', `${res.integrated[1].commit}^`).trim(), res.integrated[0].commit, 'b sits on a');
  assert.equal(store.getItem(itemId).state, 'integrated');
  assert.equal(store.getItem(itemId2).state, 'integrated');
  const done = store.listDeliveries({ plan: planId, state: 'done' }).filter((d) => d.kind === 'integrate');
  assert.equal(done.length, 2, 'two done integrate deliveries');
  assert.deepEqual(done.map((d) => d.item), [itemId, itemId2]);
  assert.equal(g(repo, 'show', `${head}:a-item.txt`), 'from a\n');
  assert.equal(g(repo, 'show', `${head}:b-item.txt`), 'from b\n');
});

// ---- 4. integratePlanItems: conflict ----------------------------------------------------

test('integratePlanItems: a conflicting second item is parked base-stale and the ref stays at the first', async (t) => {
  const { repo, store, planId, itemId, itemId2, ref, A } = setup(t, 'conflict');
  const Sa = side(repo, 'snap-a', A, { 'same.txt': 'from a\n' });
  const Sb = side(repo, 'snap-b', A, { 'same.txt': 'from b\n' });
  reviewPass(store, itemId, { runLabel: 'run-a', snapshot: Sa, tree: treeOf(repo, Sa), baseline: A });
  ready(store, itemId2);
  reviewPass(store, itemId2, { runLabel: 'run-b', snapshot: Sb, tree: treeOf(repo, Sb), baseline: A });
  pending(store, itemId);
  pending(store, itemId2);
  const res = await integratePlanItems({ store, repo, plan: planId, seam: okSeam, actor: 'test' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.integrated.map((i) => i.item), [itemId], 'a integrated first');
  assert.deepEqual(res.parked, [{ item: itemId2, reason: 'conflict' }]);
  const parked = store.getItem(itemId2);
  assert.equal(parked.state, 'parked');
  assert.equal(parked.park_tag, 'base-stale');
  assert.equal(store.getItem(itemId).state, 'integrated');
  assert.equal(g(repo, 'rev-parse', ref).trim(), res.integrated[0].commit, 'the ref equals a\'s commit only');
  assert.equal(store.getPlan(planId).head_sha, res.integrated[0].commit);
});

// ---- 5. integratePlanItems: seam refusal and infrastructure stop -------------------------

test('integratePlanItems: a seam refusal parks check-failed with no ref move; a head mismatch stops the run', async (t) => {
  {
    const { repo, store, planId, itemId, ref, A } = setup(t, 'seam');
    const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
    reviewPass(store, itemId, { snapshot: S, tree: treeOf(repo, S), baseline: A });
    pending(store, itemId);
    const res = await integratePlanItems({ store, repo, plan: planId, seam: nopeSeam, actor: 'test' });
    assert.equal(res.ok, true);
    assert.deepEqual(res.integrated, []);
    assert.deepEqual(res.parked, [{ item: itemId, reason: 'seam-failed' }]);
    const parked = store.getItem(itemId);
    assert.equal(parked.state, 'parked');
    assert.equal(parked.park_tag, 'check-failed');
    assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref is unchanged');
    assert.equal(store.getPlan(planId).head_sha, A);
    assert.deepEqual(store.listDeliveries({ plan: planId }), [], 'no delivery row exists');
  }
  {
    const { repo, store, planId, itemId, ref, A } = setup(t, 'mismatch');
    const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
    reviewPass(store, itemId, { snapshot: S, tree: treeOf(repo, S), baseline: A });
    pending(store, itemId);
    const lying = { ...realGit, resolveCommit: () => 'f'.repeat(40) };
    const res = await integratePlanItems({ store, repo, plan: planId, seam: okSeam, actor: 'test', git: lying });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'plan-head-mismatch');
    assert.equal(res.item, itemId);
    assert.equal(store.getItem(itemId).state, 'integration-pending', 'the item stays integration-pending');
    assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the real ref is unchanged');
    assert.equal(store.getPlan(planId).head_sha, A);
  }
});

test('integratePlanItems: a transient seam and a throwing seam each stop the batch as seam-unavailable without parking', async (t) => {
  const block = async (name, seam, receipt) => {
    const { repo, store, planId, itemId, itemId2, ref, A } = setup(t, name);
    const Sa = side(repo, 'snap-a', A, { 'a-item.txt': 'from a\n' });
    const Sb = side(repo, 'snap-b', A, { 'b-item.txt': 'from b\n' });
    reviewPass(store, itemId, { runLabel: 'run-a', snapshot: Sa, tree: treeOf(repo, Sa), baseline: A });
    ready(store, itemId2);
    reviewPass(store, itemId2, { runLabel: 'run-b', snapshot: Sb, tree: treeOf(repo, Sb), baseline: A });
    pending(store, itemId);
    pending(store, itemId2);
    let calls = 0;
    const counting = async (input) => { calls += 1; return seam(input); };
    const res = await integratePlanItems({ store, repo, plan: planId, seam: counting, actor: 'test' });
    assert.equal(res.ok, false, receipt);
    assert.equal(res.reason, 'seam-unavailable', receipt);
    assert.equal(res.item, itemId, receipt);
    assert.deepEqual(res.integrated, [], receipt);
    assert.deepEqual(res.parked, [], 'a seam-unavailable stop never parks');
    assert.equal(calls, 1, 'the batch stops at the first item');
    assert.equal(store.getItem(itemId).state, 'integration-pending', 'the item stays integration-pending for a retry');
    assert.equal(store.getItem(itemId2).state, 'integration-pending', 'the second item was not touched');
    assert.deepEqual(store.listDeliveries({ plan: planId }), [], 'no delivery row was written');
    assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref is unchanged');
    assert.equal(store.getPlan(planId).head_sha, A);
  };
  await block('seam-transient', async () => ({ ok: false, transient: true, error: 'seam runner down' }), 'transient');
  await block('seam-throw', async () => { throw new Error('boom'); }, 'throw');
});

test('integratePlanItems: limit 1 with three pending items runs exactly one seam and reports more:true', async (t) => {
  const { repo, store, planId, ids, ref, A } = setupThree(t, 'limit-one');
  let calls = 0;
  const seam = async () => { calls += 1; return { ok: true }; };
  const res = await integratePlanItems({ store, repo, plan: planId, seam, actor: 'test', limit: 1 });
  assert.equal(res.ok, true);
  assert.equal(calls, 1, 'exactly one seam ran');
  assert.equal(res.integrated.length, 1);
  assert.equal(res.integrated[0].item, ids[0]);
  assert.deepEqual(res.parked, []);
  assert.equal(res.more, true, 'two pending items remain');
  assert.equal(store.getItem(ids[0]).state, 'integrated');
  assert.equal(store.getItem(ids[1]).state, 'integration-pending', 'the second item was not attempted');
  assert.equal(store.getItem(ids[2]).state, 'integration-pending', 'the third item was not attempted');
  assert.equal(g(repo, 'rev-parse', ref).trim(), res.integrated[0].commit);
  assert.equal(store.getPlan(planId).head_sha, res.integrated[0].commit);
  void A;
});

test('integratePlanItems: a limit larger than the pending count reports more:false; invalid limits are refused', async (t) => {
  const { repo, store, planId, ids, ref, A } = setupThree(t, 'limit-big');
  let calls = 0;
  const seam = async () => { calls += 1; return { ok: true }; };
  const res = await integratePlanItems({ store, repo, plan: planId, seam, actor: 'test', limit: 5 });
  assert.equal(res.ok, true);
  assert.equal(calls, 3, 'every pending item ran its seam');
  assert.deepEqual(res.integrated.map((i) => i.item), ids, 'all three integrated in seq order');
  assert.deepEqual(res.parked, []);
  assert.equal(res.more, false, 'nothing remains');
  assert.equal(store.getPlan(planId).head_sha, res.integrated[2].commit);
  assert.equal(g(repo, 'rev-parse', ref).trim(), res.integrated[2].commit);
  void A;
  const second = setup(t, 'limit-bad');
  for (const bad of [0, -1, 2.5, NaN, '2']) {
    let ran = 0;
    const never = async () => { ran += 1; return { ok: true }; };
    const refused = await integratePlanItems({ store: second.store, repo: second.repo, plan: second.planId, seam: never, actor: 'test', limit: /** @type {any} */ (bad) });
    assert.equal(refused.ok, false, `limit ${String(bad)}`);
    assert.equal(refused.reason, 'invalid-input', `limit ${String(bad)}`);
    assert.equal(ran, 0, `no seam ran for limit ${String(bad)}`);
    assert.deepEqual(second.store.listDeliveries({ plan: second.planId }), [], `nothing was written for limit ${String(bad)}`);
  }
});

// ---- 6. integratePlanItems: leftover preparing row reconciled first ----------------------

test('integratePlanItems: a leftover preparing row whose ref already moved is completed before other items', async (t) => {
  const { repo, store, planId, itemId, itemId2, ref, A } = setup(t, 'reconcile-first');
  // Crash state: the ref moved to C, but the store still records A / integration-pending / preparing.
  const C = commitTree(repo, treeOf(repo, A), A, 'crashed integrate');
  pending(store, itemId);
  const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref, receipt: 'r-crash', mode: 'fast-forward' }, actor: 'test' });
  g(repo, 'update-ref', ref, C);
  // A second item is pending normally and must integrate after the reconcile.
  const Sb = side(repo, 'snap-b', A, { 'b-item.txt': 'from b\n' });
  ready(store, itemId2);
  reviewPass(store, itemId2, { runLabel: 'run-b', snapshot: Sb, tree: treeOf(repo, Sb), baseline: A });
  pending(store, itemId2);
  const res = await integratePlanItems({ store, repo, plan: planId, seam: okSeam, actor: 'test' });
  assert.equal(res.ok, true, 'the leftover row was completed first (a has no review, so only reconcile could finish it)');
  assert.equal(store.getItem(itemId).state, 'integrated');
  assert.equal(store.getDelivery(row.id).state, 'done');
  assert.deepEqual(res.integrated.map((i) => i.item), [itemId2], 'only the still-pending item integrates');
  assert.equal(store.getItem(itemId2).state, 'integrated');
  assert.equal(store.getPlan(planId).head_sha, res.integrated[0].commit);
  assert.equal(g(repo, 'rev-parse', ref).trim(), res.integrated[0].commit, 'head_sha equals the ref');
});

// ---- 7. attention: an integrated item raises no entry ------------------------------------

test('attention: an integrated item raises no entry for a pending check, a deferred review or pr-feedback-limit; ready does', async (t) => {
  const { base, store, itemId, itemId2 } = setup(t, 'attention');
  const rig = (id, runLabel) => {
    const run = store.startRun(id, {}, 'test');
    store.updateRun(run.id, { run_id: runLabel });
    store.transition(id, 'verifying', { actor: 'test', data: { run: runLabel } });
    const rev = store.queueReview(id, {
      attempt: run.attempt, runId: run.id, run: runLabel,
      snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40),
      claimToken: `tok-${runLabel}`, autoReview: true,
    }, 'test');
    store.prepareReview(id, rev);
    store.deferReview(id, rev, 'quota-refused', Date.now() + 60000);
    store.kvSet(`review-defer-reason:${rev.id}`, 'daily-cap');
    const checkId = store.addCheck({ item: id, run: runLabel, tier: 2, status: 'pending', reason: 'slow' });
    store.kvSet(`pr-feedback-limit:${id}`, '1');
    return { rev, checkId };
  };
  const a = rig(itemId, 'run-a');
  ready(store, itemId2);
  const b = rig(itemId2, 'run-b');
  pending(store, itemId);
  store.integrating = true; // the one internal path (completeIntegration) that may enter integrated
  try { store.transition(itemId, 'integrated', { actor: 'test' }); } finally { store.integrating = false; }
  pending(store, itemId2);
  store.transition(itemId2, 'ready', { actor: 'test' });
  assert.equal(store.listChecks({ status: 'pending' }).length, 2, 'both checks are pending in the source');
  const entries = await deriveAttention(store, { stateRoot: base });
  assert.equal(entries.some((e) => e.item === itemId), false, 'no entry for the integrated item');
  assert.deepEqual(
    entries.filter((e) => e.item === itemId2).map((e) => `${e.id}:${e.reason}`).sort(),
    [`check:${b.checkId}:pending-check`, `review:${b.rev.id}:review-deferred:daily-cap`, `${itemId2}:pr-feedback-limit`].sort(),
    'the ready item raises all three',
  );
  void a;
});

// ---- 8. L3c guards: the two store transitions are authorised ------------------------------

test('guard: a reviewing plan item reaches integration-pending only after a finished passing review', (t) => {
  const { store, itemId } = setup(t, 'guard-pending');
  const run = store.startRun(itemId, {}, 'test');
  store.updateRun(run.id, { run_id: 'run-1' });
  store.transition(itemId, 'verifying', { actor: 'test', data: { run: 'run-1' } });
  const review = store.queueReview(itemId, {
    attempt: run.attempt, runId: run.id, run: 'run-1',
    snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40),
    claimToken: 'claim-secret', autoReview: true,
  }, 'test');
  assert.equal(store.getItem(itemId).state, 'reviewing');
  // The queued review is not finished, so a plain transition to integration-pending is refused.
  assert.throws(() => store.transition(itemId, 'integration-pending', { actor: 'test' }), (e) => /** @type {any} */ (e).code === 'foreman-bad-transition');
  assert.equal(store.getItem(itemId).state, 'reviewing');
  // Once the latest review is finished with outcome pass, the same call is accepted.
  store.q("UPDATE reviews SET state = 'finished', outcome = 'pass' WHERE id = ?").run(review.id);
  assert.equal(store.transition(itemId, 'integration-pending', { actor: 'test' }).state, 'integration-pending');
});

test('guard: an integration-pending item cannot be integrated by store.transition, and integratePlanItems still integrates it', async (t) => {
  const { repo, store, planId, itemId, ref, A } = setup(t, 'guard-integrated');
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  reviewPass(store, itemId, { snapshot: S, tree: treeOf(repo, S), baseline: A });
  pending(store, itemId);
  const headBefore = store.getPlan(planId).head_sha;
  assert.throws(() => store.transition(itemId, 'integrated', { actor: 'test' }), (e) => /** @type {any} */ (e).code === 'foreman-bad-transition');
  assert.equal(store.getItem(itemId).state, 'integration-pending');
  assert.equal(store.getPlan(planId).head_sha, headBefore, 'the plan head_sha is unchanged');
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the plan ref is unchanged');
  const res = await integratePlanItems({ store, repo, plan: planId, seam: okSeam, actor: 'test' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.integrated.map((i) => i.item), [itemId]);
  assert.equal(store.getItem(itemId).state, 'integrated');
  assert.equal(store.getPlan(planId).head_sha, res.integrated[0].commit);
  assert.equal(g(repo, 'rev-parse', ref).trim(), res.integrated[0].commit);
});

// ---- 9. L3c attempt binding: the guard and integrationInputs use the item's current attempt ----

test('guard: a passing review from an older attempt neither routes to integration-pending nor feeds integrationInputs', (t) => {
  const { store, itemId } = setup(t, 'guard-attempt');
  reviewPass(store, itemId); // finished passing review at attempt 1
  store.q("UPDATE items SET attempt = 2, state = 'verifying' WHERE id = ?").run(itemId);
  assert.throws(() => store.transition(itemId, 'integration-pending', { actor: 'test' }), (e) => /** @type {any} */ (e).code === 'foreman-bad-transition');
  assert.equal(store.getItem(itemId).state, 'verifying', 'the state is unchanged');
  pending(store, itemId);
  assert.equal(store.integrationInputs(itemId), null, 'an older attempt pass is not an integration input');
});

// ---- 10. review fixes F1-F4 (L3c correction) ---------------------------------------------

test('F1: reconcileIntegrations leaves a preparing row retry-pending when the plan ref does not resolve', (t) => {
  const { repo, store, planId, itemId, ref, A } = setup(t, 'f1-null-ref');
  pending(store, itemId);
  const C = commitTree(repo, treeOf(repo, A), A, 'target');
  const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref, receipt: 'r-f1', mode: 'fast-forward' }, actor: 'test' });
  const blind = { ...realGit, resolveCommit: () => null };
  const res = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test', git: blind }));
  assert.equal(res.ok, true);
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].delivery, row.id);
  assert.equal(res.results[0].outcome, 'retry-pending', 'a null resolve is unknown, not a definitive failure');
  assert.match(res.results[0].error, /did not resolve to a commit/);
  assert.equal(store.getDelivery(row.id).state, 'preparing', 'the row is not finished');
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref is untouched');
  assert.equal(store.getItem(itemId).state, 'integration-pending');
});

test('F2: an ok:false read-back facts result on the right commit is not definitive; the row stays preparing', async (t) => {
  const { repo, store, planId, itemId, ref, A } = setup(t, 'f2-facts-timeout');
  pending(store, itemId);
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  let commit = null;
  let moved = false;
  const flaky = {
    ...realGit,
    advanceRef: (r, refName, newSha, oldSha) => { const r2 = advanceRef(r, refName, newSha, oldSha); if (r2.ok) moved = true; return r2; },
    readCommitFacts: (r, sha) => (moved && sha === commit ? { ok: false, error: 'timeout' } : readCommitFacts(r, sha)),
  };
  const seam = async (input) => { commit = input.commit; return { ok: true }; };
  const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r-f2', seam, actor: 'test', git: flaky });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'read-back-mismatch');
  assert.equal(res.ref_moved, true);
  assert.equal(g(repo, 'rev-parse', ref).trim(), commit, 'the ref is at the new commit');
  assert.equal(store.getDelivery(res.delivery).state, 'preparing', 'not failed: an ok:false facts result is not definitive');
  assert.equal(store.getItem(itemId).state, 'integration-pending');
  assert.equal(store.getPlan(planId).head_sha, A);
});

test('F3: an integration-pending item with a preparing integrate row cannot leave integration-pending until the row is finished', (t) => {
  const { repo, store, planId, itemId, ref, A } = setup(t, 'f3-in-flight');
  pending(store, itemId);
  const C = commitTree(repo, treeOf(repo, A), A, 'target');
  const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref, receipt: 'r-f3', mode: 'fast-forward' }, actor: 'test' });
  for (const to of ['parked', 'ready', 'awaiting-validation']) {
    assert.throws(
      () => store.transition(itemId, to, { actor: 'test', ...(to === 'parked' ? { parkTag: 'needs-input' } : {}) }),
      (e) => /** @type {any} */ (e).code === 'foreman-integration-in-flight',
      `integration-pending -> ${to} is refused while the row is preparing`,
    );
    assert.equal(store.getItem(itemId).state, 'integration-pending', `the state is unchanged after refusing ${to}`);
  }
  assert.equal(store.events({ item: itemId }).some((e) => ['item-parked', 'item-ready', 'item-awaiting-validation'].includes(e.kind)), false, 'no transition event was written');
  store.finishDelivery(row.id, 'failed', { error: 'resolved by reconcile' }, 'test');
  assert.equal(store.transition(itemId, 'parked', { actor: 'test', parkTag: 'needs-input', reason: 'the row is finished' }).state, 'parked');
});

test('F4: integratePlanItems(undefined) is invalid-input without throwing; a throwing integrationInputs is record-failed with the earlier results', async (t) => {
  const { repo, store, planId, itemId, itemId2, A } = setup(t, 'f4-input');
  const bad = await integratePlanItems(/** @type {any} */ (undefined));
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'invalid-input');
  const Sa = side(repo, 'snap-a', A, { 'a-item.txt': 'from a\n' });
  reviewPass(store, itemId, { runLabel: 'run-a', snapshot: Sa, tree: treeOf(repo, Sa), baseline: A });
  pending(store, itemId);
  const Sb = side(repo, 'snap-b', A, { 'b-item.txt': 'from b\n' });
  ready(store, itemId2);
  reviewPass(store, itemId2, { runLabel: 'run-b', snapshot: Sb, tree: treeOf(repo, Sb), baseline: A });
  pending(store, itemId2);
  const wrapped = Object.create(store);
  wrapped.integrationInputs = (id) => {
    if (id === itemId2) throw new Error('integrationInputs exploded');
    return store.integrationInputs(id);
  };
  const res = await integratePlanItems({ store: wrapped, repo, plan: planId, seam: okSeam, actor: 'test' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'record-failed');
  assert.equal(res.item, itemId2);
  assert.match(res.error, /integrationInputs exploded/);
  assert.deepEqual(res.integrated.map((i) => i.item), [itemId], 'the first item integrated before the failure');
  assert.deepEqual(res.parked, []);
  assert.equal(store.getItem(itemId).state, 'integrated');
  assert.equal(store.getItem(itemId2).state, 'integration-pending');
});

// ---- 11. PR68 bot-review fixes, part 1 (L3 integrate path) ------------------------------

test('seam race: an item parked during the seam is refused after the seam with no row and no ref move', async (t) => {
  const { repo, store, planId, itemId, ref, A } = setup(t, 'seam-race');
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  reviewPass(store, itemId, { snapshot: S, tree: treeOf(repo, S), baseline: A });
  store.transition(itemId, 'integration-pending', { actor: 'test' });
  const seam = async () => {
    store.transition(itemId, 'parked', { actor: 'op', parkTag: 'needs-input', reason: 'parked during the seam' });
    return { ok: true };
  };
  const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r-race', seam, actor: 'test' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'item-not-pending', 'the item state is rechecked after the async seam');
  assert.deepEqual(store.listDeliveries({ plan: planId }), [], 'no preparing row was written');
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref is unchanged');
  assert.equal(store.getPlan(planId).head_sha, A, 'head_sha is unchanged');
  assert.equal(store.getItem(itemId).state, 'parked', 'the operator park is left as it is');
});

test('seam race: an item whose attempt is raised during the seam is refused after the seam with no row and no ref move', async (t) => {
  const { repo, store, planId, itemId, ref, A } = setup(t, 'seam-attempt');
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  reviewPass(store, itemId, { snapshot: S, tree: treeOf(repo, S), baseline: A });
  store.transition(itemId, 'integration-pending', { actor: 'test' });
  const seam = async () => {
    store.q('UPDATE items SET attempt = attempt + 1 WHERE id = ?').run(itemId);
    return { ok: true };
  };
  const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r-attempt', seam, actor: 'test' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'item-not-pending', 'the item attempt is rechecked after the async seam');
  assert.match(res.error, /attempt changed/);
  assert.deepEqual(store.listDeliveries({ plan: planId }), [], 'no preparing row was written');
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref is unchanged');
  assert.equal(store.getPlan(planId).head_sha, A, 'head_sha is unchanged');
  assert.equal(store.getItem(itemId).state, 'integration-pending', 'the item state is unchanged');
});

test('integratePlanItems: a seam that refuses while the operator requeues the item leaves it ready and unparked', async (t) => {
  const { repo, store, planId, itemId, ref, A } = setup(t, 'seam-requeue');
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  reviewPass(store, itemId, { snapshot: S, tree: treeOf(repo, S), baseline: A });
  store.transition(itemId, 'integration-pending', { actor: 'test' });
  const seam = async () => {
    store.transition(itemId, 'ready', { actor: 'op', reason: 'requeued during the seam' });
    return { ok: false, error: 'nope' };
  };
  const res = await integratePlanItems({ store, repo, plan: planId, seam, actor: 'test' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.integrated, []);
  assert.deepEqual(res.parked, [], 'the operator requeue stands: the item is not parked');
  assert.equal(store.getItem(itemId).state, 'ready', 'the item is left ready');
  assert.equal(store.getItem(itemId).park_tag ?? null, null, 'no park tag was written');
  assert.deepEqual(store.listDeliveries({ plan: planId }), [], 'no delivery row was written');
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref is unchanged');
});

test('integratePlanItems: a seam that refuses while the attempt is raised leaves the item integration-pending and unparked', async (t) => {
  const { repo, store, planId, itemId, ref, A } = setup(t, 'seam-attempt-raise');
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  reviewPass(store, itemId, { snapshot: S, tree: treeOf(repo, S), baseline: A });
  store.transition(itemId, 'integration-pending', { actor: 'test' });
  const before = store.getItem(itemId).attempt;
  const seam = async () => {
    store.q('UPDATE items SET attempt = attempt + 1 WHERE id = ?').run(itemId);
    return { ok: false, error: 'nope' };
  };
  const res = await integratePlanItems({ store, repo, plan: planId, seam, actor: 'test' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.integrated, []);
  assert.deepEqual(res.parked, [], 'the raised attempt stands: the item is not parked');
  const item = store.getItem(itemId);
  assert.equal(item.state, 'integration-pending', 'the item stays integration-pending');
  assert.equal(item.attempt, before + 1, 'the raised attempt is left as it is');
  assert.equal(item.park_tag ?? null, null, 'no park tag was written');
  assert.deepEqual(store.listDeliveries({ plan: planId }), [], 'no delivery row was written');
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref is unchanged');
});

test('integrateItem: a plan abandoned during the seam is plan-not-live with no row and no ref move', async (t) => {
  const { repo, store, planId, itemId, ref, A } = setup(t, 'abandon-seam');
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  reviewPass(store, itemId, { snapshot: S, tree: treeOf(repo, S), baseline: A });
  store.transition(itemId, 'integration-pending', { actor: 'test' });
  const seam = async () => {
    store.abandonPlan(planId, 'op', 'superseded during the seam');
    return { ok: true };
  };
  const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r-ab', seam, actor: 'test' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'plan-not-live');
  assert.match(res.error, new RegExp(planId), 'the error names the plan');
  assert.match(res.error, /failed/, 'the error names the plan state');
  assert.deepEqual(store.listDeliveries({ plan: planId }), [], 'no delivery row was written');
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref is unchanged');
  assert.equal(store.getPlan(planId).head_sha, A, 'head_sha is unchanged');
  assert.equal(store.getItem(itemId).state, 'integration-pending', 'the item stays integration-pending');
});

test('integratePlanItems: a plan abandoned during the seam stops the batch as plan-not-live without parking', async (t) => {
  const { repo, store, planId, itemId, itemId2, ref, A } = setup(t, 'abandon-batch');
  const Sa = side(repo, 'snap-a', A, { 'a-item.txt': 'from a\n' });
  const Sb = side(repo, 'snap-b', A, { 'b-item.txt': 'from b\n' });
  reviewPass(store, itemId, { runLabel: 'run-a', snapshot: Sa, tree: treeOf(repo, Sa), baseline: A });
  ready(store, itemId2);
  reviewPass(store, itemId2, { runLabel: 'run-b', snapshot: Sb, tree: treeOf(repo, Sb), baseline: A });
  pending(store, itemId);
  pending(store, itemId2);
  let calls = 0;
  const seam = async () => {
    calls += 1;
    store.abandonPlan(planId, 'op', 'superseded during the seam');
    return { ok: true };
  };
  const res = await integratePlanItems({ store, repo, plan: planId, seam, actor: 'test' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'plan-not-live');
  assert.equal(res.item, itemId);
  assert.deepEqual(res.integrated, []);
  assert.deepEqual(res.parked, [], 'a plan-not-live stop never parks');
  assert.equal(calls, 1, 'the batch stops at the first item');
  assert.deepEqual(store.listDeliveries({ plan: planId }), [], 'no delivery row was written');
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref is unchanged');
  assert.equal(store.getItem(itemId).state, 'integration-pending', 'the item stays integration-pending');
  assert.equal(store.getItem(itemId2).state, 'integration-pending', 'the second item was not touched');
});

test('beginDelivery: an integrate row is refused for an item that left integration-pending', (t) => {
  const { repo, store, planId, itemId, ref, A } = setup(t, 'begin-guard');
  reviewPass(store, itemId);
  store.transition(itemId, 'integration-pending', { actor: 'test' });
  const C = commitTree(repo, treeOf(repo, A), A, 'target');
  const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref }, actor: 'test' });
  assert.equal(store.getDelivery(row.id).state, 'preparing', 'allowed while the item is still integration-pending');
  store.finishDelivery(row.id, 'failed', { error: 'resolved' }, 'test');
  store.transition(itemId, 'parked', { actor: 'op', parkTag: 'needs-input', reason: 'left pending' });
  assert.throws(
    () => store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref }, actor: 'test' }),
    (e) => /** @type {any} */ (e).code === 'foreman-bad-transition',
    'an item that is no longer integration-pending gets no new integrate row',
  );
  assert.equal(store.q('SELECT COUNT(*) AS n FROM deliveries').get().n, 1, 'no second row was written');
  assert.equal(store.events().filter((e) => e.kind === 'delivery-started').length, 1, 'no second delivery-started event');
});

test('integratePlanItems: a reconcile that leaves a row retry-pending stops the batch with the delivery id', async (t) => {
  const { repo, store, planId, itemId, itemId2, ref, A } = setup(t, 'retry-stop');
  pending(store, itemId);
  const C = commitTree(repo, treeOf(repo, A), A, 'target');
  const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref, receipt: 'r-retry', mode: 'fast-forward' }, actor: 'test' });
  const Sb = side(repo, 'snap-b', A, { 'b-item.txt': 'from b\n' });
  ready(store, itemId2);
  reviewPass(store, itemId2, { runLabel: 'run-b', snapshot: Sb, tree: treeOf(repo, Sb), baseline: A });
  pending(store, itemId2);
  const blind = { ...realGit, resolveCommit: () => null };
  const res = await integratePlanItems({ store, repo, plan: planId, seam: okSeam, actor: 'test', git: blind });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'delivery-retry-pending');
  assert.equal(res.delivery, row.id, 'the retryable failure carries the delivery id');
  assert.match(res.error, /did not resolve to a commit/);
  assert.deepEqual(res.integrated, [], 'no item was integrated on top of the unresolved row');
  assert.equal(store.getItem(itemId2).state, 'integration-pending', 'the other pending item was not touched');
  assert.equal(store.getDelivery(row.id).state, 'preparing', 'the row is still preparing');
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref is unchanged');
});

test('integrationInputs: an accepted restore bound to the passing review replaces the tuple; an unmatched restore refuses', (t) => {
  const { repo, store, itemId, A } = setup(t, 'inputs-restore');
  const S = side(repo, 'snap', A, { 'item.txt': 'one\n' });
  const R = side(repo, 'restore', A, { 'item.txt': 'restored\n' });
  const review = reviewPass(store, itemId, { snapshot: S, tree: treeOf(repo, S), baseline: A });
  pending(store, itemId);
  const restored = { reviewId: review.id, runId: 1, run: 'run-1', claimToken: 'claim-secret', snapshot: R, tree: treeOf(repo, R), baseline: A, path: '/x', resourceId: 'r1' };
  store.kvSet(`accepted-restore:${itemId}`, JSON.stringify(restored));
  const inputs = store.integrationInputs(itemId);
  assert.ok(inputs, 'the receipt exists');
  assert.equal(inputs.receiptId, String(review.id), 'the receipt is still the passing review');
  assert.deepEqual(inputs.snapshot, { sha: R, tree: treeOf(repo, R), baseline: A }, 'the accepted restored tuple is used, not the pre-restore review row');
  store.kvSet(`accepted-restore:${itemId}`, JSON.stringify({ ...restored, reviewId: 999999 }));
  assert.equal(store.integrationInputs(itemId), null, 'a restore bound to another review refuses the input');
  store.kvSet(`accepted-restore:${itemId}`, JSON.stringify({ ...restored, tree: 7 }));
  assert.equal(store.integrationInputs(itemId), null, 'a malformed restore refuses the input');
  store.kvSet(`accepted-restore:${itemId}`, 'not json');
  assert.equal(store.integrationInputs(itemId), null, 'an unreadable restore record refuses the input');
  store.kvDelete(`accepted-restore:${itemId}`);
  assert.deepEqual(store.integrationInputs(itemId).snapshot, { sha: S, tree: treeOf(repo, S), baseline: A }, 'no restore record: the reviewed tuple is used');
});

test('integrationInputs: a stale restore bound to an earlier passing review is retired; a record naming an unknown review still refuses', (t) => {
  const { repo, store, itemId, A } = setup(t, 'inputs-stale-restore');
  const S = side(repo, 'snap', A, { 'item.txt': 'one\n' });
  const R = side(repo, 'restore', A, { 'item.txt': 'restored\n' });
  const first = reviewPass(store, itemId, { snapshot: S, tree: treeOf(repo, S), baseline: A });
  const record = { reviewId: first.id, runId: 1, run: 'run-1', claimToken: 'claim-secret', snapshot: R, tree: treeOf(repo, R), baseline: A, path: '/x', resourceId: 'r1' };
  store.kvSet(`accepted-restore:${itemId}`, JSON.stringify(record));
  // A later round passes with no restore of its own: the stale record must not block it.
  ready(store, itemId);
  const S2 = side(repo, 'snap-2', A, { 'item.txt': 'two\n' });
  const second = reviewPass(store, itemId, { runLabel: 'run-2', snapshot: S2, tree: treeOf(repo, S2), baseline: A });
  pending(store, itemId);
  const inputs = store.integrationInputs(itemId);
  assert.ok(inputs, 'the stale record does not block the input');
  assert.equal(inputs.receiptId, String(second.id), 'the receipt is the current passing review');
  assert.deepEqual(inputs.snapshot, { sha: S2, tree: treeOf(repo, S2), baseline: A }, 'the retired record leaves the passing review own tuple in use');
  // A record that names no review of this item still refuses the input.
  store.kvSet(`accepted-restore:${itemId}`, JSON.stringify({ ...record, reviewId: 999999 }));
  assert.equal(store.integrationInputs(itemId), null, 'an unknown review id refuses the input');
  // A malformed record naming an earlier review still refuses: only a well-formed record is retired.
  store.kvSet(`accepted-restore:${itemId}`, JSON.stringify({ reviewId: first.id }));
  assert.equal(store.integrationInputs(itemId), null, 'an earlier-review record without a tuple refuses the input');
});

test('abandonPlan: refused with foreman-delivery-in-flight while a preparing delivery exists; reconcile still works, then abandon succeeds', (t) => {
  const { repo, store, planId, itemId, ref, A } = setup(t, 'abandon-inflight');
  pending(store, itemId);
  const C = commitTree(repo, treeOf(repo, A), A, 'target');
  const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref, receipt: 'r-ab', mode: 'fast-forward' }, actor: 'test' });
  const eventsBefore = store.events().length;
  assert.throws(() => store.abandonPlan(planId, 'test', 'not wanted'), (e) => /** @type {any} */ (e).code === 'foreman-delivery-in-flight');
  assert.equal(store.getPlan(planId).state, 'approved', 'the plan is still live');
  assert.equal(store.events().length, eventsBefore, 'no plan-abandoned event was written');
  assert.equal(store.getDelivery(row.id).state, 'preparing', 'the row is untouched');
  // Reconciliation keeps working on the live plan and resolves the row (the ref never moved).
  const rec = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
  assert.equal(rec.ok, true);
  assert.deepEqual(rec.results.map((r) => r.outcome), ['abandoned']);
  assert.equal(store.getDelivery(row.id).state, 'abandoned');
  const abandoned = store.abandonPlan(planId, 'test', 'not wanted');
  assert.equal(abandoned.state, 'failed');
  assert.equal(store.events().filter((e) => e.kind === 'plan-abandoned').length, 1);
});

test('integrateItem: a seam that returns no verdict at all is seam-unavailable, not a parkable failure', async (t) => {
  for (const [name, value] of [['undefined', undefined], ['null', null], ['string', 'ok']]) {
    const { repo, store, planId, itemId, ref, A } = setup(t, `no-verdict-${name}`);
    const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
    reviewPass(store, itemId, { snapshot: S, tree: treeOf(repo, S), baseline: A });
    store.transition(itemId, 'integration-pending', { actor: 'test' });
    const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r-nv', seam: async () => value, actor: 'test' });
    assert.equal(res.ok, false, name);
    assert.equal(res.reason, 'seam-unavailable', name);
    assert.deepEqual(store.listDeliveries({ plan: planId }), [], 'no delivery row was written');
    assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref is unchanged');
  }
});

test('integrateItem: a plan abandoned after the delivery row but before the ref moves leaves the ref alone and abandons the row', async (t) => {
  const { repo, store, planId, itemId, ref, A } = setup(t, 'abandon-after-row');
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  reviewPass(store, itemId, { snapshot: S, tree: treeOf(repo, S), baseline: A });
  store.transition(itemId, 'integration-pending', { actor: 'test' });
  const wrapped = new Proxy(store, { get(target, prop, _receiver) {
    if (prop === 'beginDelivery') return (/** @type {any} */ input) => { const row = target.beginDelivery(input); target.abandonPlan(planId, 'op', 'abandoned right after the row', { force: true }); return row; };
    const value = Reflect.get(target, prop, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const res = await integrateItem({ store: wrapped, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r-aar', seam: async () => ({ ok: true }), actor: 'test' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'plan-not-live', res.error);
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref was not moved');
  const rows = store.listDeliveries({ plan: planId });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'abandoned', 'the row is abandoned, not preparing');
});

test('integratePlanItems: an item that parks consumes the limit, so the next item waits for a later call', async (t) => {
  const { repo, store, planId, itemId, itemId2, A } = setup(t, 'limit-parks');
  const Sa = side(repo, 'snap-a', A, { 'a-item.txt': 'from a\n' });
  const Sb = side(repo, 'snap-b', A, { 'b-item.txt': 'from b\n' });
  reviewPass(store, itemId, { runLabel: 'run-a', snapshot: Sa, tree: treeOf(repo, Sa), baseline: A });
  ready(store, itemId2);
  reviewPass(store, itemId2, { runLabel: 'run-b', snapshot: Sb, tree: treeOf(repo, Sb), baseline: A });
  pending(store, itemId);
  pending(store, itemId2);
  let calls = 0;
  const seam = async () => { calls += 1; return { ok: false, error: 'check failed' }; };
  const res = await integratePlanItems({ store, repo, plan: planId, seam, actor: 'test', limit: 1 });
  assert.equal(res.ok, true);
  assert.equal(calls, 1, 'exactly one seam ran');
  assert.equal(res.parked.length, 1, 'the failing item was parked');
  assert.equal(res.more, true, 'the second item is still waiting');
  assert.equal(store.getItem(itemId2).state, 'integration-pending');
});

test('reconcileIntegrations: a plan that left its live states abandons its preparing integrate row so the item is not stranded', (t) => {
  const { repo, store, planId, itemId, ref, A } = setup(t, 'reconcile-nonlive');
  pending(store, itemId);
  const C = commitTree(repo, treeOf(repo, A), A, 'target');
  const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref, receipt: 'r-nl', mode: 'fast-forward' }, actor: 'test' });
  // The plan leaves its live states behind the Foreman's back (a replacement plan or a forced abandon in another process).
  store.q("UPDATE plans SET state = 'failed' WHERE id = ?").run(planId);
  assert.throws(() => store.transition(itemId, 'parked', { actor: 'test', parkTag: 'operator', reason: 'x' }), (e) => /** @type {any} */ (e).code === 'foreman-integration-in-flight');
  const rec = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
  assert.equal(rec.ok, false);
  assert.equal(rec.reason, 'plan-not-ready');
  assert.equal(store.getDelivery(row.id).state, 'abandoned', 'the row is abandoned with its evidence');
  assert.equal(store.getDelivery(row.id).data.reason, 'plan-not-live');
  store.transition(itemId, 'parked', { actor: 'test', parkTag: 'operator', reason: 'now possible' });
  assert.equal(store.getItem(itemId).state, 'parked');
});
