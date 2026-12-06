// Foreman L3b: the integration pipeline. advanceRef (the hardened compare-and-swap ref
// advance in git.mjs), completeIntegration (the one atomic store method), integrateItem
// and reconcileIntegrations (integrate.mjs). Tests build real temporary repositories and a
// real store under the test temp directory and may run git there; the worktree under test
// is never touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { TEST_ROOT } from './helpers.mjs';
import { makeRepo, commitAll, g } from './wf-helpers.mjs';
import { Store } from '../src/foreman/store.mjs';
import { addProject, submitPlan, approvePlan } from '../src/foreman/api.mjs';
import { fixtureTask } from './foreman-fixtures.mjs';
import { OrchError } from '../src/errors.mjs';
import { assembleSnapshot, resolveCommit, isAncestor, readCommitFacts, advanceRef } from '../src/foreman/git.mjs';
import { planBranchName, planBranchRef } from '../src/foreman/plan-branch.mjs';
import { integrateItem, reconcileIntegrations } from '../src/foreman/integrate.mjs';

const realGit = { assembleSnapshot, resolveCommit, isAncestor, readCommitFacts, advanceRef };
const code = (name) => (/** @type {any} */ e) => e.code === name;
const ZERO = '0'.repeat(40);
const okSeam = async () => ({ ok: true });

// ---- fixtures ------------------------------------------------------------------------

function gitSetup(t, name) {
  const base = path.join(TEST_ROOT, `fm-l3b-git-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(base, { recursive: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = path.join(base, 'repo');
  const A = makeRepo(repo, { 'a.txt': 'one\n' });
  fs.writeFileSync(path.join(repo, 'b.txt'), 'two\n');
  const B = commitAll(repo, 'second');
  return { base, repo, A, B };
}

function setup(t, name) {
  const base = path.join(TEST_ROOT, `fm-l3b-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(base, { recursive: true });
  const store = Store.open(base);
  t.after(() => { store.close(); fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const repo = path.join(base, 'repo');
  const A = makeRepo(repo, { 'a.txt': 'one\n' });
  addProject(store, { id: 'alpha', repo }, 'test');
  return { base, repo, store, A };
}

const baseItem = (over = {}) => ({
  title: 'Do a thing',
  handoff: 'TASK: do the thing\nFILES YOU MAY EDIT: a.mjs',
  allowlist: ['a.mjs'],
  acceptance: [{ kind: 'command', argv: ['node', '--test', 'a.test.mjs'] }],
  task: fixtureTask(),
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

/** A submitted, goal-approved, plan-approved plan with its branch created at A. */
function livePlan(store, repo, A) {
  const res = submitPlan(store, plan(), 'test');
  store.setGoalStatus('alpha', 'g1', 'approved', 'test');
  approvePlan(store, res.plan.id, res.sha256, 'test');
  const ref = planBranchRef(res.plan.id);
  store.setPlanBranch(res.plan.id, { branch: planBranchName(res.plan.id), base: 'main', baseSha: A, headSha: A }, 'test');
  g(repo, 'update-ref', ref, A);
  return { planId: res.plan.id, itemId: res.mapping.a, itemId2: res.mapping.b, ref };
}

/** Put an item into integration-pending directly (the review pipeline owns the transition). */
function pending(store, itemId) {
  store.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(itemId);
}

/** A side commit on a branch off `base`, ending back on main with a clean worktree. */
function side(repo, branch, base, files, msg = 'side') {
  g(repo, 'checkout', '-q', '-b', branch, base);
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(repo, rel), content);
  const sha = commitAll(repo, msg);
  g(repo, 'checkout', '-q', 'main');
  return sha;
}

const treeOf = (repo, sha) => g(repo, 'rev-parse', `${sha}^{tree}`).trim();
const snapshotOf = (repo, sha, baseline) => ({ sha, tree: treeOf(repo, sha), baseline });
const refsOf = (repo) => g(repo, 'for-each-ref', '--format=%(refname) %(objectname)');
const parentsOf = (repo, sha) => g(repo, 'rev-list', '--parents', '-n', '1', sha).trim().split(' ');
const commitTree = (repo, tree, parent, msg) => g(repo, 'commit-tree', tree, '-p', parent, '-m', msg).trim();

/** The untouched state of a plan mid-integration: ref, head_sha, item state, deliveries. */
function stateOf(store, repo, planId, itemId, ref, expectedRef) {
  return {
    ref: g(repo, 'rev-parse', ref).trim(),
    head: store.getPlan(planId).head_sha,
    item: store.getItem(itemId).state,
    deliveries: store.listDeliveries({ plan: planId }),
    expectedRef,
  };
}

function assertUntouched(store, repo, planId, itemId, ref, tip) {
  const s = stateOf(store, repo, planId, itemId, ref, tip);
  assert.equal(s.ref, tip, 'the ref is unchanged');
  assert.equal(s.head, tip, 'head_sha is unchanged');
  assert.equal(s.item, 'integration-pending', 'the item is still integration-pending');
  assert.deepEqual(s.deliveries, [], 'no delivery row exists');
}

// ---- advanceRef ----------------------------------------------------------------------

test('advanceRef: a linear step moves exactly that ref and no other; upper-case ids are lower-cased', (t) => {
  const { repo, A, B } = gitSetup(t, 'adv-ok');
  const ref = 'refs/heads/orch/plan/alpha-plan-0001';
  g(repo, 'update-ref', ref, B);
  const treeB = treeOf(repo, B);
  const C = commitTree(repo, treeB, B, 'step');
  const before = refsOf(repo);
  const headBefore = g(repo, 'rev-parse', 'HEAD').trim();
  const statusBefore = g(repo, 'status', '--porcelain');
  assert.deepEqual(advanceRef(repo, ref, C, B), { ok: true });
  assert.equal(g(repo, 'rev-parse', ref).trim(), C, 'visible to a plain git rev-parse in the temp repo');
  const beforeLines = before.split('\n').filter(Boolean);
  const afterLines = refsOf(repo).split('\n').filter(Boolean);
  assert.deepEqual(beforeLines.filter((l) => !afterLines.includes(l)), [`${ref} ${B}`], 'only the plan ref moved');
  assert.deepEqual(afterLines.filter((l) => !beforeLines.includes(l)), [`${ref} ${C}`], 'no other ref was added');
  assert.equal(g(repo, 'rev-parse', 'HEAD').trim(), headBefore, 'HEAD untouched');
  assert.equal(g(repo, 'status', '--porcelain'), statusBefore, 'the worktree and index are untouched');
  // Upper-case ids are accepted and lower-cased internally.
  const D = commitTree(repo, treeB, C, 'step2');
  assert.deepEqual(advanceRef(repo, ref, D.toUpperCase(), C.toUpperCase()), { ok: true });
  assert.equal(g(repo, 'rev-parse', ref).trim(), D);
});

test('advanceRef: every refusal is returned, not thrown, and leaves the ref unchanged', (t) => {
  const { repo, A, B } = gitSetup(t, 'adv-refuse');
  const ref = 'refs/heads/orch/plan/alpha-plan-0001';
  g(repo, 'update-ref', ref, B);
  const treeB = treeOf(repo, B);
  const C = commitTree(repo, treeB, B, 'step');
  const D = commitTree(repo, treeB, C, 'step2');
  const E = commitTree(repo, treeB, D, 'step3');
  g(repo, 'update-ref', ref, D); // the ref starts at D
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: 'blob\n', encoding: 'utf8', windowsHide: true }).trim();
  // A merge commit with two parents.
  g(repo, 'checkout', '-q', '-b', 'm1', A);
  fs.writeFileSync(path.join(repo, 'm1.txt'), 'm1\n');
  const M1 = commitAll(repo, 'm1');
  g(repo, 'checkout', '-q', '-b', 'm2', A);
  fs.writeFileSync(path.join(repo, 'm2.txt'), 'm2\n');
  const M2 = commitAll(repo, 'm2');
  g(repo, 'checkout', '-q', 'm1');
  g(repo, 'merge', '--no-ff', '-q', 'm2', '-m', 'merge m2');
  const M = g(repo, 'rev-parse', 'HEAD').trim();
  g(repo, 'checkout', '-q', 'main');
  assert.equal(parentsOf(repo, M).length, 3, 'the fixture really has two parents');
  /** @type {[string, [string, string, string]][]} */
  const refusals = [
    ['old value not the current value', [ref, C, B]],
    ['new commit whose parent is not the old value', [ref, C, D]],
    ['a merge commit (two parents)', [ref, M, D]],
    ['a tree as the new id', [ref, treeB, D]],
    ['a blob as the new id', [ref, blob, D]],
    ['an absent object as the new id', [ref, 'c'.repeat(40), D]],
    ['all-zero new id', [ref, ZERO, D]],
    ['all-zero old id', [ref, E, ZERO]],
    ['non-hex new id', [ref, 'xyz', D]],
    ['39-char new id', [ref, 'a'.repeat(39), D]],
    ['41-char old id', [ref, E, 'b'.repeat(41)]],
    ['a missing ref', ['refs/heads/orch/plan/alpha-plan-9999', E, D]],
    ['a non-plan ref name', ['refs/heads/main', E, D]],
    ['a tag ref', ['refs/tags/orch/plan/a', E, D]],
    ['a short ref', ['orch/plan/a', E, D]],
    ['a ref with ..', ['refs/heads/orch/plan/a..b', E, D]],
    ['a .lock ref', ['refs/heads/orch/plan/x.lock', E, D]],
    ['a ref ending in a dot', ['refs/heads/orch/plan/x.', E, D]],
    ['an empty plan id', ['refs/heads/orch/plan/', E, D]],
  ];
  for (const [name, args] of refusals) {
    /** @type {any} */
    let res = null;
    assert.doesNotThrow(() => { res = advanceRef(repo, args[0], args[1], args[2]); }, name);
    assert.equal(res.ok, false, name);
    assert.equal(typeof res.error, 'string', name);
    assert.ok(res.error.length > 0 && !res.error.includes('\n'), `one-line error (${name})`);
    assert.equal(g(repo, 'rev-parse', ref).trim(), D, `the ref is unchanged (${name})`);
  }
  assert.equal(resolveCommit(repo, 'refs/heads/orch/plan/alpha-plan-9999'), null, 'the missing ref was not created');
  assert.equal(g(repo, 'rev-parse', 'refs/heads/main').trim(), B, 'main was not touched');
});

// ---- completeIntegration -------------------------------------------------------------

test('completeIntegration: the happy path updates plan head, item, delivery and event in one transaction', (t) => {
  const { repo, store, A } = setup(t, 'ci-happy');
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const C = commitTree(repo, treeOf(repo, A), A, 'integrate');
  const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref, receipt: 'r1', mode: 'fast-forward' }, actor: 'test' });
  const res = store.completeIntegration({ plan: planId, item: itemId, delivery: row.id, fromSha: A, toSha: C, actor: 'test' });
  assert.equal(res.plan.head_sha, C);
  assert.equal(res.item.state, 'integrated');
  assert.equal(store.getPlan(planId).head_sha, C);
  assert.equal(store.getItem(itemId).state, 'integrated');
  assert.equal(store.getDelivery(row.id).state, 'done');
  assert.deepEqual(store.getDelivery(row.id).data, { ref, receipt: 'r1', mode: 'fast-forward' }, 'a null finish keeps the recorded data');
  const ev = store.events().filter((e) => e.kind === 'plan-head-advanced');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].actor, 'test');
  assert.deepEqual(ev[0].data, { plan: planId, from: A, to: C, item: itemId, delivery: row.id });
  const itemEv = store.events({ item: itemId }).filter((e) => e.kind === 'item-integrated');
  assert.equal(itemEv.length, 1);
  assert.equal(itemEv[0].data.from, 'integration-pending');
  assert.equal(itemEv[0].data.reason, 'integrated into the plan branch');
  assert.equal(itemEv[0].data.plan, planId);
  assert.equal(itemEv[0].data.delivery, row.id);
  assert.equal(itemEv[0].data.from_sha, A);
  assert.equal(itemEv[0].data.plan_head, C);
});

test('completeIntegration: every refusal throws with its code and changes nothing', (t) => {
  const { repo, store, A } = setup(t, 'ci-refuse');
  const { planId, itemId, itemId2, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const C = commitTree(repo, treeOf(repo, A), A, 'c');
  const D = commitTree(repo, treeOf(repo, A), C, 'd');
  const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref }, actor: 'test' });
  const snapshot = () => ({
    head: store.getPlan(planId).head_sha,
    item: store.getItem(itemId).state,
    delivery: store.getDelivery(row.id).state,
    headEvents: store.events().filter((e) => e.kind === 'plan-head-advanced').length,
  });
  const before = snapshot();
  /** @type {[string, any, string][]} */
  const cases = [
    ['empty actor', { plan: planId, item: itemId, delivery: row.id, fromSha: A, toSha: C, actor: '   ' }, 'foreman-actor'],
    ['no such plan', { plan: 'alpha-plan-9999', item: itemId, delivery: row.id, fromSha: A, toSha: C, actor: 'test' }, 'foreman-no-plan'],
    ['no such item', { plan: planId, item: 'alpha-9999', delivery: row.id, fromSha: A, toSha: C, actor: 'test' }, 'foreman-no-item'],
    ['no such delivery', { plan: planId, item: itemId, delivery: 9999, fromSha: A, toSha: C, actor: 'test' }, 'foreman-no-delivery'],
    ['bad fromSha', { plan: planId, item: itemId, delivery: row.id, fromSha: 'xyz', toSha: C, actor: 'test' }, 'foreman-bad-delivery'],
    ['upper-case toSha', { plan: planId, item: itemId, delivery: row.id, fromSha: A, toSha: C.toUpperCase(), actor: 'test' }, 'foreman-bad-delivery'],
    ['same shas', { plan: planId, item: itemId, delivery: row.id, fromSha: A, toSha: A, actor: 'test' }, 'foreman-bad-delivery'],
    ['head_sha is not fromSha', { plan: planId, item: itemId, delivery: row.id, fromSha: D, toSha: C, actor: 'test' }, 'foreman-plan-state'],
    ['mismatched toSha', { plan: planId, item: itemId, delivery: row.id, fromSha: A, toSha: D, actor: 'test' }, 'foreman-bad-delivery'],
  ];
  for (const [name, input, want] of cases) {
    assert.throws(() => store.completeIntegration(input), code(want), name);
    assert.deepEqual(snapshot(), before, `nothing changed (${name})`);
  }  // An item that is not integration-pending.
  store.q("UPDATE items SET state = 'ready' WHERE id = ?").run(itemId);
  assert.throws(() => store.completeIntegration({ plan: planId, item: itemId, delivery: row.id, fromSha: A, toSha: C, actor: 'test' }), code('foreman-bad-transition'));
  assert.deepEqual(snapshot(), { ...before, item: 'ready' }, 'nothing else changed');
  pending(store, itemId);
  pending(store, itemId2);
  // An item whose delivery row names another item.
  assert.throws(() => store.completeIntegration({ plan: planId, item: itemId2, delivery: row.id, fromSha: A, toSha: C, actor: 'test' }), code('foreman-bad-delivery'), 'the row names another item');
  // A delivery row of another item.
  const row2 = store.beginDelivery({ plan: planId, item: itemId2, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref }, actor: 'test' });
  assert.throws(() => store.completeIntegration({ plan: planId, item: itemId, delivery: row2.id, fromSha: A, toSha: C, actor: 'test' }), code('foreman-bad-delivery'));
  // A delivery of another kind.
  const row3 = store.beginDelivery({ plan: planId, item: itemId, kind: 'push', beforeSha: A, targetSha: C, data: { ref }, actor: 'test' });
  assert.throws(() => store.completeIntegration({ plan: planId, item: itemId, delivery: row3.id, fromSha: A, toSha: C, actor: 'test' }), code('foreman-bad-delivery'));
  // A delivery already done.
  const row4 = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref }, actor: 'test' });
  store.finishDelivery(row4.id, 'done', null, 'test');
  assert.throws(() => store.completeIntegration({ plan: planId, item: itemId, delivery: row4.id, fromSha: A, toSha: C, actor: 'test' }), code('foreman-delivery-state'));
  assert.deepEqual(snapshot(), before, 'the original row and everything else are unchanged');
  // A plan that is not live.
  store.q("UPDATE plans SET state = 'merged' WHERE id = ?").run(planId);
  assert.throws(() => store.completeIntegration({ plan: planId, item: itemId, delivery: row.id, fromSha: A, toSha: C, actor: 'test' }), code('foreman-plan-state'));
  assert.equal(store.getPlan(planId).head_sha, A);
  assert.equal(store.getItem(itemId).state, 'integration-pending');
  assert.equal(store.getDelivery(row.id).state, 'preparing');
  assert.equal(store.events().filter((e) => e.kind === 'plan-head-advanced').length, 0, 'no event was written');
});

// ---- integrateItem: happy paths --------------------------------------------------------

test('integrateItem: fast-forward happy path moves the ref and records everything', async (t) => {
  const { repo, store, A } = setup(t, 'ii-ff');
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const S = side(repo, 'snap', A, { 'item.txt': 'item change\n' });
  const before = refsOf(repo);
  const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r1', seam: okSeam, actor: 'test' });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'fast-forward');
  assert.equal(res.plan_head, res.commit);
  assert.equal(g(repo, 'rev-parse', ref).trim(), res.commit, 'the ref equals the returned commit');
  assert.equal(store.getPlan(planId).head_sha, res.commit);
  assert.equal(store.getItem(itemId).state, 'integrated');
  const rows = store.listDeliveries({ plan: planId });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'integrate');
  assert.equal(rows[0].state, 'done');
  assert.equal(rows[0].before_sha, A);
  assert.equal(rows[0].target_sha, res.commit);
  assert.deepEqual(rows[0].data, { ref, receipt: 'r1', mode: 'fast-forward' });
  assert.deepEqual(parentsOf(repo, res.commit), [res.commit, A], 'exactly one parent: the old tip');
  assert.equal(g(repo, 'log', '-1', '--format=%B', res.commit).trim(), `Integrate item ${itemId} (review r1)`);
  assert.equal(g(repo, 'rev-parse', `${res.commit}^{tree}`).trim(), treeOf(repo, S), 'the commit tree is the snapshot tree');
  const beforeLines = before.split('\n').filter(Boolean);
  const afterLines = refsOf(repo).split('\n').filter(Boolean);
  assert.deepEqual(beforeLines.filter((l) => !afterLines.includes(l)), [`${ref} ${A}`], 'only the plan ref moved');
  assert.deepEqual(afterLines.filter((l) => !beforeLines.includes(l)), [`${ref} ${res.commit}`]);
  const ev = store.events().filter((e) => e.kind === 'plan-head-advanced');
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0].data, { plan: planId, from: A, to: res.commit, item: itemId, delivery: res.delivery });
});

test('integrateItem: merge mode when another item moved the tip', async (t) => {
  const { repo, store, A } = setup(t, 'ii-merge');
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const P = side(repo, 'tipb', A, { 'tip.txt': 'tip change\n' });
  g(repo, 'update-ref', ref, P);
  store.q('UPDATE plans SET head_sha = ? WHERE id = ?').run(P, planId);
  const S = side(repo, 'snap', A, { 'item.txt': 'item change\n' });
  const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r2', seam: okSeam, actor: 'test' });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'merge');
  assert.deepEqual(parentsOf(repo, res.commit), [res.commit, P], 'exactly one parent: the moved tip');
  assert.equal(g(repo, 'rev-parse', ref).trim(), res.commit);
  assert.equal(store.getPlan(planId).head_sha, res.commit);
  assert.equal(store.getItem(itemId).state, 'integrated');
  assert.equal(store.getDelivery(res.delivery).state, 'done');
  assert.equal(g(repo, 'show', `${res.commit}:item.txt`), 'item change\n', 'the item change is in');
  assert.equal(g(repo, 'show', `${res.commit}:tip.txt`), 'tip change\n', 'the tip change is in');
  assert.equal(g(repo, 'show', `${res.commit}:a.txt`), 'one\n', 'shared content is unchanged');
});

// ---- integrateItem: ordering and seam --------------------------------------------------

test('integrateItem: at seam time the ref, head_sha and deliveries are still untouched', async (t) => {
  const { repo, store, A } = setup(t, 'ii-order');
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  /** @type {any} */
  let seen = null;
  const seam = async (input) => {
    seen = { ref: resolveCommit(repo, ref), head: store.getPlan(planId).head_sha, deliveries: store.listDeliveries({ plan: planId }), input };
    return { ok: true };
  };
  const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r3', seam, actor: 'test' });
  assert.equal(res.ok, true);
  assert.equal(seen.ref, A, 'at seam time the ref was still the old tip');
  assert.equal(seen.head, A, 'at seam time head_sha was unchanged');
  assert.deepEqual(seen.deliveries, [], 'at seam time no delivery row existed');
  assert.deepEqual(seen.input, { plan: planId, item: itemId, commit: res.commit, tree: res.tree, parent: A, mode: 'fast-forward' }, 'the seam sees the assembled commit');
});

test('integrateItem: a failing, a transient, a throwing and an absent seam each leave everything as before', async (t) => {
  {
    const { repo, store, A } = setup(t, 'ii-seam-fail');
    const { planId, itemId, ref } = livePlan(store, repo, A);
    pending(store, itemId);
    const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
    const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r4', seam: async () => ({ ok: false, error: 'seam says no', detail: 7 }), actor: 'test' });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'seam-failed');
    assert.equal(res.error, 'seam says no');
    assert.deepEqual(res.seam, { ok: false, error: 'seam says no', detail: 7 }, 'the seam result is carried through');
    assertUntouched(store, repo, planId, itemId, ref, A);
  }
  {
    const { repo, store, A } = setup(t, 'ii-seam-transient');
    const { planId, itemId, ref } = livePlan(store, repo, A);
    pending(store, itemId);
    const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
    const attempt = store.getItem(itemId).attempt;
    const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r4t', seam: async () => ({ ok: false, transient: true, error: 'seam runner down' }), actor: 'test' });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'seam-unavailable');
    assert.equal(res.error, 'seam runner down');
    assert.deepEqual(res.seam, { ok: false, transient: true, error: 'seam runner down' }, 'the seam result is carried through');
    assert.equal(res.attempt, attempt);
    assertUntouched(store, repo, planId, itemId, ref, A);
  }
  {
    const { repo, store, A } = setup(t, 'ii-seam-throw');
    const { planId, itemId, ref } = livePlan(store, repo, A);
    pending(store, itemId);
    const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
    const attempt = store.getItem(itemId).attempt;
    const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r5', seam: async () => { throw new Error('boom'); }, actor: 'test' });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'seam-unavailable');
    assert.match(res.error, /boom/);
    assert.equal(res.attempt, attempt);
    assertUntouched(store, repo, planId, itemId, ref, A);
  }
  {
    const { repo, store, A } = setup(t, 'ii-seam-absent');
    const { planId, itemId, ref } = livePlan(store, repo, A);
    pending(store, itemId);
    const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
    const res = await integrateItem(/** @type {any} */ ({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r6', actor: 'test' }));
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'invalid-input', 'an absent seam is refused before anything runs');
    assertUntouched(store, repo, planId, itemId, ref, A);
  }
});

// ---- integrateItem: refusals -----------------------------------------------------------

test('integrateItem: a conflicting snapshot is refused with files and nothing changes', async (t) => {
  const { repo, store, A } = setup(t, 'ii-conflict');
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const S = side(repo, 'snap', A, { 'same.txt': 'snapshot side\n' });
  const P = side(repo, 'tipb', A, { 'same.txt': 'tip side\n' });
  g(repo, 'update-ref', ref, P);
  store.q('UPDATE plans SET head_sha = ? WHERE id = ?').run(P, planId);
  const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r7', seam: okSeam, actor: 'test' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'conflict');
  assert.equal(res.conflict, true);
  assert.deepEqual(res.files, ['same.txt']);
  assertUntouched(store, repo, planId, itemId, ref, P);
});

test('integrateItem: a real ref that differs from plan.head_sha is plan-head-mismatch and changes nothing', async (t) => {
  const { repo, store, A } = setup(t, 'ii-mismatch');
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  const P = side(repo, 'tipb', A, { 'tip.txt': 'moved\n' });
  g(repo, 'update-ref', ref, P); // the real ref moved, the recorded head did not
  const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r8', seam: okSeam, actor: 'test' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'plan-head-mismatch');
  assert.ok(res.error.includes(A) && res.error.includes(P), 'both ids are in the error');
  assert.equal(g(repo, 'rev-parse', ref).trim(), P, 'the ref is unchanged');
  assert.equal(store.getPlan(planId).head_sha, A, 'head_sha was not "fixed"');
  assert.equal(store.getItem(itemId).state, 'integration-pending');
  assert.deepEqual(store.listDeliveries({ plan: planId }), [], 'no delivery row exists');
});

test('integrateItem: a lost compare-and-swap race is ref-advance-failed and leaves the row preparing for reconcile', async (t) => {
  const { repo, store, A } = setup(t, 'ii-race');
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  const racer = commitTree(repo, treeOf(repo, A), A, 'racer');
  const racing = {
    ...realGit,
    advanceRef: (r, refName, newSha, oldSha) => {
      const first = advanceRef(r, refName, racer, oldSha);
      assert.equal(first.ok, true, 'the racer moves the ref first');
      return advanceRef(r, refName, newSha, oldSha);
    },
  };
  const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r9', seam: okSeam, actor: 'test', git: racing });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'ref-advance-failed');
  assert.equal(typeof res.error, 'string');
  assert.equal(res.ref_moved, 'unknown', 'the ref moved to the racer, so it is not proven unmoved');
  assert.equal(store.getDelivery(res.delivery).state, 'preparing', 'the row stays preparing for reconcile');
  assert.deepEqual(store.getDelivery(res.delivery).data, { ref, receipt: 'r9', mode: 'fast-forward' }, 'no failure was recorded on the row');
  assert.equal(store.getItem(itemId).state, 'integration-pending', 'the item stays integration-pending');
  assert.equal(store.getPlan(planId).head_sha, A, 'head_sha is unchanged');
  assert.equal(g(repo, 'rev-parse', ref).trim(), racer, 'the ref is where the racer put it');
});

test('integrateItem: an unknown:true advance is ref-update-unknown and leaves the row preparing for reconcile', async (t) => {
  const { repo, store, A } = setup(t, 'ii-unknown');
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  const packedPath = path.join(repo, '.git', 'packed-refs');
  g(repo, 'pack-refs', '--all');
  assert.equal(fs.existsSync(packedPath), true, 'the fixture really packed its refs');
  let commit = null;
  const git = {
    ...realGit,
    advanceRef: (r, refName, newSha, oldSha) => advanceRef(r, refName, newSha, oldSha, {
      // A valid packed line (git rejects `#` comment lines), so the file stays usable.
      afterUpdate: () => fs.appendFileSync(packedPath, `${newSha} refs/heads/orch/plan/probe\n`),
    }),
  };
  const seam = async (input) => { commit = input.commit; return { ok: true }; };
  const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r-unk', seam, actor: 'test', git });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'ref-update-unknown');
  assert.equal(typeof res.error, 'string');
  assert.equal(store.getDelivery(res.delivery).state, 'preparing', 'the row is not finished');
  assert.deepEqual(store.getDelivery(res.delivery).data, { ref, receipt: 'r-unk', mode: 'fast-forward' }, 'no failure was recorded on the row');
  assert.equal(store.getItem(itemId).state, 'integration-pending', 'the item stays integration-pending');
  assert.equal(store.getPlan(planId).head_sha, A, 'head_sha is unchanged');
  // Reconcile resolves the row from the real ref: the update really landed.
  assert.equal(g(repo, 'rev-parse', ref).trim(), commit, 'the ref is at the new commit');
  const rec = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
  if (!rec.ok) assert.fail(`reconcile refused: ${rec.reason}`);
  assert.deepEqual(rec.results.map((r) => r.outcome), ['completed']);
  assert.equal(store.getDelivery(res.delivery).state, 'done');
  assert.equal(store.getItem(itemId).state, 'integrated');
  assert.equal(store.getPlan(planId).head_sha, commit);
});

test('integrateItem: a lying read-back is read-back-mismatch, fails the row and does not move the ref back', async (t) => {
  {
    const { repo, store, A } = setup(t, 'ii-readback-ref');
    const { planId, itemId, ref } = livePlan(store, repo, A);
    pending(store, itemId);
    const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
    let commit = null;
    let moved = false;
    const lying = {
      ...realGit,
      advanceRef: (r, refName, newSha, oldSha) => { const r2 = advanceRef(r, refName, newSha, oldSha); if (r2.ok) moved = true; return r2; },
      resolveCommit: (r, refName) => {
        const v = resolveCommit(r, refName);
        return moved && refName === ref ? 'f'.repeat(40) : v;
      },
    };
    const seam = async (input) => { commit = input.commit; return { ok: true }; };
    const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r10', seam, actor: 'test', git: lying });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'read-back-mismatch');
    assert.equal(res.ref_moved, true);
    assert.equal(store.getDelivery(res.delivery).state, 'failed');
    assert.equal(store.getDelivery(res.delivery).data.error.includes('read-back mismatch'), true);
    assert.equal(store.getDelivery(res.delivery).data.expected.ref, commit);
    assert.equal(store.getDelivery(res.delivery).data.actual.ref, 'f'.repeat(40));
    assert.equal(g(repo, 'rev-parse', ref).trim(), commit, 'the ref is NOT moved back');
    assert.equal(store.getPlan(planId).head_sha, A);
    assert.equal(store.getItem(itemId).state, 'integration-pending');
  }
  {
    const { repo, store, A } = setup(t, 'ii-readback-facts');
    const { planId, itemId, ref } = livePlan(store, repo, A);
    pending(store, itemId);
    const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
    let commit = null;
    let tree = null;
    let moved = false;
    const lying = {
      ...realGit,
      advanceRef: (r, refName, newSha, oldSha) => { const r2 = advanceRef(r, refName, newSha, oldSha); if (r2.ok) moved = true; return r2; },
      readCommitFacts: (r, sha) => {
        const facts = readCommitFacts(r, sha);
        if (moved && sha === commit) return { ok: true, tree: 'e'.repeat(40), parents: [A] };
        return facts;
      },
    };
    const seam = async (input) => { commit = input.commit; tree = input.tree; return { ok: true }; };
    const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r11', seam, actor: 'test', git: lying });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'read-back-mismatch');
    assert.equal(store.getDelivery(res.delivery).state, 'failed');
    assert.equal(store.getDelivery(res.delivery).data.expected.tree, tree, 'the expected tree is the assembled one');
    assert.equal(store.getDelivery(res.delivery).data.actual.tree, 'e'.repeat(40), 'the lying facts are recorded as actual');
    assert.equal(g(repo, 'rev-parse', ref).trim(), commit, 'the ref is NOT moved back');
    assert.equal(store.getPlan(planId).head_sha, A);
  }
});

test('integrateItem: a failing final record is record-failed with ref_moved, and reconcileIntegrations completes it', async (t) => {
  const { repo, store, A } = setup(t, 'ii-record');
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  let commit = null;
  const seam = async (input) => { commit = input.commit; return { ok: true }; };
  const wrapped = Object.create(store);
  wrapped.completeIntegration = () => { throw new OrchError('plan head moved by someone else', 'foreman-plan-state'); };
  const res = await integrateItem({ store: wrapped, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r12', seam, actor: 'test' });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'record-failed');
  assert.equal(res.ref_moved, true);
  assert.match(res.error, /plan head moved by someone else/);
  assert.equal(g(repo, 'rev-parse', ref).trim(), commit, 'the ref WAS moved');
  assert.equal(store.getDelivery(res.delivery).state, 'preparing', 'the row is left preparing for reconciliation');
  assert.equal(store.getPlan(planId).head_sha, A);
  assert.equal(store.getItem(itemId).state, 'integration-pending');
  // Reconciliation with the real store completes the integration.
  const rec = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
  if (!rec.ok) assert.fail(`reconcile refused: ${rec.reason}`);
  assert.equal(rec.results.length, 1);
  assert.equal(rec.results[0].delivery, res.delivery);
  assert.equal(rec.results[0].outcome, 'completed');
  assert.equal(store.getDelivery(res.delivery).state, 'done');
  assert.equal(store.getItem(itemId).state, 'integrated');
  assert.equal(store.getPlan(planId).head_sha, commit);
  assert.equal(g(repo, 'rev-parse', ref).trim(), commit);
  const ev = store.events().filter((e) => e.kind === 'plan-head-advanced');
  assert.equal(ev.length, 1);
  assert.deepEqual(ev[0].data, { plan: planId, from: A, to: commit, item: itemId, delivery: res.delivery });
});

// ---- review fixes F2/F3/F4/F8 (correction attempt 2) ---------------------------------

test('F2: a throwing read-back after a real ref advance leaves the row preparing and reconcile completes it', async (t) => {
  const { repo, store, A } = setup(t, 'f2-readback-throw');
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  let commit = null;
  let moved = false;
  const throwing = {
    ...realGit,
    advanceRef: (r, refName, newSha, oldSha) => { const r2 = advanceRef(r, refName, newSha, oldSha); if (r2.ok) moved = true; return r2; },
    readCommitFacts: (r, sha) => {
      if (moved && sha === commit) throw new Error('read-back exploded');
      return readCommitFacts(r, sha);
    },
  };
  const seam = async (input) => { commit = input.commit; return { ok: true }; };
  const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'f2', seam, actor: 'test', git: throwing });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'read-back-mismatch');
  assert.equal(res.ref_moved, true);
  assert.equal(res.actual, null);
  assert.equal(g(repo, 'rev-parse', ref).trim(), commit, 'the ref WAS moved');
  assert.equal(store.getDelivery(res.delivery).state, 'preparing', 'no finishDelivery on a throwing read-back');
  assert.equal(store.getPlan(planId).head_sha, A);
  assert.equal(store.getItem(itemId).state, 'integration-pending');
  const rec = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
  if (!rec.ok) assert.fail(`reconcile refused: ${rec.reason}`);
  assert.deepEqual(rec.results.map((r) => r.outcome), ['completed']);
  assert.equal(store.getDelivery(res.delivery).state, 'done');
  assert.equal(store.getItem(itemId).state, 'integrated');
  assert.equal(store.getPlan(planId).head_sha, commit);
  assert.equal(g(repo, 'rev-parse', ref).trim(), commit);
});

test('F3: an advanceRef that really moved the ref and then threw leaves the row preparing (ref_moved true) and reconcile completes it; a not-ok advance that did not move the ref fails the row', async (t) => {
  {
    const { repo, store, A } = setup(t, 'f3-moved-throw');
    const { planId, itemId, ref } = livePlan(store, repo, A);
    pending(store, itemId);
    const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
    let commit = null;
    const seam = async (input) => { commit = input.commit; return { ok: true }; };
    const throwing = {
      ...realGit,
      advanceRef: (r, refName, newSha, oldSha) => {
        const r2 = advanceRef(r, refName, newSha, oldSha);
        assert.equal(r2.ok, true, 'the injected advance really moved the ref');
        throw new Error('crash after the move');
      },
    };
    const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'f3a', seam, actor: 'test', git: throwing });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'ref-advance-failed');
    assert.equal(res.ref_moved, true, 'the ref resolves to the assembled commit');
    assert.equal(g(repo, 'rev-parse', ref).trim(), commit, 'the ref WAS moved');
    assert.equal(store.getDelivery(res.delivery).state, 'preparing', 'the row stays preparing');
    assert.equal(store.getPlan(planId).head_sha, A);
    assert.equal(store.getItem(itemId).state, 'integration-pending');
    const rec = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
    if (!rec.ok) assert.fail(`reconcile refused: ${rec.reason}`);
    assert.deepEqual(rec.results.map((r) => r.outcome), ['completed']);
    assert.equal(store.getDelivery(res.delivery).state, 'done');
    assert.equal(store.getItem(itemId).state, 'integrated');
    assert.equal(store.getPlan(planId).head_sha, commit);
  }
  {
    const { repo, store, A } = setup(t, 'f3-not-moved');
    const { planId, itemId, ref } = livePlan(store, repo, A);
    pending(store, itemId);
    const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
    const noMove = { ...realGit, advanceRef: () => ({ ok: false, error: 'update-ref refused' }) };
    const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'f3b', seam: okSeam, actor: 'test', git: noMove });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'ref-advance-failed');
    assert.equal(res.ref_moved, undefined, 'no ref_moved claim when the ref is proven unmoved');
    assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref never moved');
    assert.equal(store.getDelivery(res.delivery).state, 'failed', 'proven not moved: the row fails');
    assert.deepEqual(store.getDelivery(res.delivery).data, { error: 'update-ref refused' });
    assert.equal(store.getItem(itemId).state, 'integration-pending');
    assert.equal(store.getPlan(planId).head_sha, A);
  }
});

test('F4: advanceRef refuses a symbolic plan ref and leaves the branch it points to unchanged', (t) => {
  const { repo, store, A } = setup(t, 'f4-symbolic');
  const { ref } = livePlan(store, repo, A);
  g(repo, 'symbolic-ref', ref, 'refs/heads/main');
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the plan ref and main share the tip');
  const C = commitTree(repo, treeOf(repo, A), A, 'step');
  const res = advanceRef(repo, ref, C, A);
  assert.equal(res.ok, false);
  assert.equal(res.error, `refused: ${ref} is a symbolic ref`);
  assert.equal(g(repo, 'rev-parse', 'refs/heads/main').trim(), A, 'main is unchanged');
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the symbolic ref still resolves through main');
  assert.equal(g(repo, 'symbolic-ref', ref).trim(), 'refs/heads/main', 'the ref is still symbolic');
});

test('F8: a completeIntegration that throws while the ref is at target leaves the row preparing (retry-pending); a second reconcile completes it', async (t) => {
  const { repo, store, A } = setup(t, 'f8-retry');
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const C = commitTree(repo, treeOf(repo, A), A, 'integrate');
  const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref, receipt: 'f8', mode: 'fast-forward' }, actor: 'test' });
  g(repo, 'update-ref', ref, C); // the ref landed before the crash
  let once = true;
  const wrapped = Object.create(store);
  wrapped.completeIntegration = (...args) => {
    if (once) { once = false; throw new OrchError('database is busy', 'foreman-record'); }
    return store.completeIntegration(args[0]);
  };
  const first = /** @type {any} */ (reconcileIntegrations({ store: wrapped, repo, plan: planId, actor: 'test' }));
  if (!first.ok) assert.fail(`reconcile refused: ${first.reason}`);
  assert.equal(first.results.length, 1);
  assert.equal(first.results[0].delivery, row.id);
  assert.equal(first.results[0].outcome, 'retry-pending');
  assert.match(first.results[0].error, /database is busy/);
  assert.equal(store.getDelivery(row.id).state, 'preparing', 'the row is NOT failed');
  assert.equal(store.getPlan(planId).head_sha, A);
  assert.equal(store.getItem(itemId).state, 'integration-pending');
  const second = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
  if (!second.ok) assert.fail(`reconcile refused: ${second.reason}`);
  assert.deepEqual(second.results.map((r) => r.outcome), ['completed']);
  assert.equal(store.getDelivery(row.id).state, 'done');
  assert.equal(store.getItem(itemId).state, 'integrated');
  assert.equal(store.getPlan(planId).head_sha, C);
  assert.equal(g(repo, 'rev-parse', ref).trim(), C);
});

// ---- reconcileIntegrations -------------------------------------------------------------

test('reconcileIntegrations: a row whose ref never moved is abandoned; an unexpected ref is failed and untouched; a recorded row is finished', async (t) => {
  {
    const { repo, store, A } = setup(t, 'rec-abandoned');
    const { planId, itemId, ref } = livePlan(store, repo, A);
    pending(store, itemId);
    const C = commitTree(repo, treeOf(repo, A), A, 'c');
    const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref, receipt: 'r', mode: 'fast-forward' }, actor: 'test' });
    const res = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
    if (!res.ok) assert.fail(`reconcile refused: ${res.reason}`);
    assert.deepEqual(res.results.map((r) => r.outcome), ['abandoned']);
    assert.equal(res.results[0].delivery, row.id);
    assert.equal(store.getDelivery(row.id).state, 'abandoned');
    assert.deepEqual(store.getDelivery(row.id).data, { reason: 'ref was not moved' });
    assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref is untouched');
    assert.equal(store.getItem(itemId).state, 'integration-pending');
    assert.equal(store.getPlan(planId).head_sha, A);
  }
  {
    const { repo, store, A } = setup(t, 'rec-unexpected');
    const { planId, itemId, ref } = livePlan(store, repo, A);
    pending(store, itemId);
    const C = commitTree(repo, treeOf(repo, A), A, 'c');
    const X = g(repo, 'commit-tree', treeOf(repo, A), '-m', 'orphan').trim();
    const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref, receipt: 'r', mode: 'merge' }, actor: 'test' });
    g(repo, 'update-ref', ref, X);
    const res = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
    if (!res.ok) assert.fail(`reconcile refused: ${res.reason}`);
    assert.deepEqual(res.results.map((r) => r.outcome), ['failed-unexpected-ref']);
    assert.equal(store.getDelivery(row.id).state, 'failed');
    assert.deepEqual(store.getDelivery(row.id).data, { ref, expected: C, actual: X });
    assert.equal(g(repo, 'rev-parse', ref).trim(), X, 'the ref is untouched');
    assert.equal(store.getItem(itemId).state, 'integration-pending');
  }
  {
    const { repo, store, A } = setup(t, 'rec-other-ref');
    const { planId, itemId, ref } = livePlan(store, repo, A);
    pending(store, itemId);
    const C = commitTree(repo, treeOf(repo, A), A, 'c');
    const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref: 'refs/heads/orch/plan/other', receipt: 'r', mode: 'merge' }, actor: 'test' });
    const res = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
    if (!res.ok) assert.fail(`reconcile refused: ${res.reason}`);
    assert.deepEqual(res.results.map((r) => r.outcome), ['failed-unexpected-ref']);
    assert.equal(store.getDelivery(row.id).state, 'failed');
    assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the real ref is untouched');
  }
  {
    // A crash between completeIntegration and finishDelivery: the row is preparing again.
    const { repo, store, A } = setup(t, 'rec-finished');
    const { planId, itemId, ref } = livePlan(store, repo, A);
    pending(store, itemId);
    const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
    const done = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: 'r13', seam: okSeam, actor: 'test' });
    assert.equal(done.ok, true);
    store.q("UPDATE deliveries SET state = 'preparing' WHERE id = ?").run(done.delivery);
    const res = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
    if (!res.ok) assert.fail(`reconcile refused: ${res.reason}`);
    assert.deepEqual(res.results.map((r) => r.outcome), ['finished']);
    assert.equal(store.getDelivery(done.delivery).state, 'done');
    assert.equal(store.getItem(itemId).state, 'integrated');
    assert.equal(store.getPlan(planId).head_sha, done.commit);
    assert.equal(g(repo, 'rev-parse', ref).trim(), done.commit);
    assert.equal(store.events().filter((e) => e.kind === 'plan-head-advanced').length, 1, 'no second head-advance event');
  }
  {
    // A non-integrate preparing row is left alone.
    const { repo, store, A } = setup(t, 'rec-other-kind');
    const { planId, itemId, ref } = livePlan(store, repo, A);
    pending(store, itemId);
    const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'push', beforeSha: A, targetSha: A, data: { ref }, actor: 'test' });
    const res = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
    if (!res.ok) assert.fail(`reconcile refused: ${res.reason}`);
    assert.deepEqual(res.results, [], 'only integrate rows are reconciled');
    assert.equal(store.getDelivery(row.id).state, 'preparing');
  }
});

// ---- invalid input ---------------------------------------------------------------------

test('integrateItem and reconcileIntegrations refuse invalid input without throwing', async (t) => {
  const { repo, store, A } = setup(t, 'invalid');
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  const snapshot = snapshotOf(repo, S, A);
  const badInputs = [
    null,
    undefined,
    'x',
    [],
    { store, repo, plan: planId, item: itemId, snapshot, receiptId: 'r', actor: 'test' }, // no seam
    { store, repo, plan: 7, item: itemId, snapshot, receiptId: 'r', seam: okSeam, actor: 'test' },
    { store, repo, plan: planId, item: null, snapshot, receiptId: 'r', seam: okSeam, actor: 'test' },
    { store, repo, plan: planId, item: itemId, snapshot, receiptId: 'r', seam: 'nope', actor: 'test' },
    { store, repo, plan: planId, item: itemId, snapshot, receiptId: 'r', seam: okSeam, actor: '' },
    { repo, plan: planId, item: itemId, snapshot, receiptId: 'r', seam: okSeam, actor: 'test' }, // no store
    { store, plan: planId, item: itemId, snapshot, receiptId: 'r', seam: okSeam, actor: 'test' }, // no repo
  ];
  for (const input of badInputs) {
    const res = await integrateItem(/** @type {any} */ (input));
    assert.equal(res.ok, false, JSON.stringify(input));
    assert.equal(res.reason, 'invalid-input', JSON.stringify(input));
  }
  assertUntouched(store, repo, planId, itemId, ref, A);
  // A plan that is not live (or has no branch) is plan-not-ready.
  store.q("UPDATE plans SET state = 'merged' WHERE id = ?").run(planId);
  const notReady = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot, receiptId: 'r', seam: okSeam, actor: 'test' });
  assert.equal(notReady.ok, false);
  assert.equal(notReady.reason, 'plan-not-ready');
  store.q("UPDATE plans SET state = 'approved' WHERE id = ?").run(planId);
  // An item that is not integration-pending.
  store.q("UPDATE items SET state = 'ready' WHERE id = ?").run(itemId);
  const notPending = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot, receiptId: 'r', seam: okSeam, actor: 'test' });
  assert.equal(notPending.ok, false);
  assert.equal(notPending.reason, 'item-not-pending');
  pending(store, itemId);
  assertUntouched(store, repo, planId, itemId, ref, A);
  // reconcileIntegrations invalid input.
  for (const input of [null, 'x', [], { store, repo, plan: planId, actor: '' }, { store, repo, plan: 7, actor: 'test' }, { repo, plan: planId, actor: 'test' }]) {
    const res = reconcileIntegrations(/** @type {any} */ (input));
    assert.equal(res.ok, false, JSON.stringify(input));
    assert.equal(res.reason, 'invalid-input', JSON.stringify(input));
  }
  const missing = reconcileIntegrations({ store, repo, plan: 'alpha-plan-9999', actor: 'test' });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'plan-not-ready');
  assertUntouched(store, repo, planId, itemId, ref, A);
});

// ---- review fixes F1/F2/F3 (correction attempt 3) ------------------------------------

/** integrateItem with an injected git whose advanceRef really moves the ref; `over(ctx, ref)` customizes the read-back. */
async function integrateMoved(t, name, over) {
  const { repo, store, A } = setup(t, name);
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const S = side(repo, 'snap', A, { 'item.txt': 'x\n' });
  const ctx = { commit: null, moved: false };
  const git = {
    ...realGit,
    advanceRef: (r, refName, newSha, oldSha) => { const r2 = advanceRef(r, refName, newSha, oldSha); if (r2.ok) ctx.moved = true; return r2; },
    ...over(ctx, ref),
  };
  const seam = async (input) => { ctx.commit = input.commit; return { ok: true }; };
  const res = await integrateItem({ store, repo, plan: planId, item: itemId, snapshot: snapshotOf(repo, S, A), receiptId: name, seam, actor: 'test', git });
  return { repo, store, A, planId, itemId, ref, commit: ctx.commit, res };
}

test('L3b r3 F1: a transient read-back after a real ref advance leaves the row preparing (ref_moved true) and reconcile completes it', async (t) => {
  const variants = [
    ['r3f1-setup', (ctx) => ({ readCommitFacts: (r, sha) => (ctx.moved && sha === ctx.commit ? { ok: false, setup: true, error: 'inspection unavailable' } : readCommitFacts(r, sha)) })],
    ['r3f1-null', (ctx, ref) => ({ resolveCommit: (r, refName) => (ctx.moved && refName === ref ? null : resolveCommit(r, refName)) })],
  ];
  for (const [name, over] of variants) {
    const { repo, store, A, planId, itemId, ref, commit, res } = await integrateMoved(t, name, over);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'read-back-mismatch');
    assert.equal(res.ref_moved, true);
    assert.equal(res.expected, commit);
    assert.equal(res.actual, null);
    assert.ok(typeof res.error === 'string' && res.error.length > 0 && !res.error.includes('\n'), 'a one-line error');
    assert.equal(g(repo, 'rev-parse', ref).trim(), commit, 'the ref WAS moved');
    assert.equal(store.getDelivery(res.delivery).state, 'preparing', 'no finishDelivery on a transient read-back');
    assert.equal(store.getPlan(planId).head_sha, A);
    assert.equal(store.getItem(itemId).state, 'integration-pending');
    const rec = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
    if (!rec.ok) assert.fail(`reconcile refused: ${rec.reason}`);
    assert.deepEqual(rec.results.map((r) => r.outcome), ['completed']);
    assert.equal(store.getDelivery(res.delivery).state, 'done');
    assert.equal(store.getItem(itemId).state, 'integrated');
    assert.equal(store.getPlan(planId).head_sha, commit);
  }
});

test('L3b r3 F2: a store read that throws once inside reconcileOne is retry-pending and leaves the row preparing; a second reconcile completes it', async (t) => {
  const { repo, store, A } = setup(t, 'r3f2-getplan');
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const C = commitTree(repo, treeOf(repo, A), A, 'integrate');
  const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref, receipt: 'r3f2', mode: 'fast-forward' }, actor: 'test' });
  g(repo, 'update-ref', ref, C); // the ref landed before the crash
  let calls = 0;
  const wrapped = Object.create(store);
  wrapped.getPlan = (...args) => { calls += 1; if (calls > 1) throw new Error('getPlan exploded'); return store.getPlan(...args); };
  const first = /** @type {any} */ (reconcileIntegrations({ store: wrapped, repo, plan: planId, actor: 'test' }));
  if (!first.ok) assert.fail(`reconcile refused: ${first.reason}`);
  assert.equal(first.results[0].delivery, row.id);
  assert.equal(first.results[0].outcome, 'retry-pending');
  assert.match(first.results[0].error, /getPlan exploded/);
  assert.equal(store.getDelivery(row.id).state, 'preparing', 'the row was not touched');
  const second = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
  if (!second.ok) assert.fail(`reconcile refused: ${second.reason}`);
  assert.deepEqual(second.results.map((r) => r.outcome), ['completed']);
  assert.equal(store.getDelivery(row.id).state, 'done');
  assert.equal(store.getItem(itemId).state, 'integrated');
  assert.equal(store.getPlan(planId).head_sha, C);
});

test('L3b r3 F3: a finishDelivery that throws on the abandon branch is retry-pending and leaves the row preparing; a second reconcile abandons it', async (t) => {
  const { repo, store, A } = setup(t, 'r3f3-finish');
  const { planId, itemId, ref } = livePlan(store, repo, A);
  pending(store, itemId);
  const C = commitTree(repo, treeOf(repo, A), A, 'integrate');
  const row = store.beginDelivery({ plan: planId, item: itemId, kind: 'integrate', beforeSha: A, targetSha: C, data: { ref, receipt: 'r3f3', mode: 'fast-forward' }, actor: 'test' });
  // the ref never moved
  let threw = false;
  const wrapped = Object.create(store);
  wrapped.finishDelivery = (...args) => { if (!threw) { threw = true; throw new Error('finishDelivery exploded'); } return store.finishDelivery(args[0], args[1], args[2], args[3]); };
  const first = /** @type {any} */ (reconcileIntegrations({ store: wrapped, repo, plan: planId, actor: 'test' }));
  if (!first.ok) assert.fail(`reconcile refused: ${first.reason}`);
  assert.equal(first.results[0].delivery, row.id);
  assert.equal(first.results[0].outcome, 'retry-pending');
  assert.match(first.results[0].error, /finishDelivery exploded/);
  assert.equal(store.getDelivery(row.id).state, 'preparing', 'the row was not touched');
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref is untouched');
  const second = /** @type {any} */ (reconcileIntegrations({ store, repo, plan: planId, actor: 'test' }));
  if (!second.ok) assert.fail(`reconcile refused: ${second.reason}`);
  assert.deepEqual(second.results.map((r) => r.outcome), ['abandoned']);
  assert.equal(store.getDelivery(row.id).state, 'abandoned');
  assert.deepEqual(store.getDelivery(row.id).data, { reason: 'ref was not moved' });
});
