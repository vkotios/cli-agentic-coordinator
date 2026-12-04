// Foreman L2: the plan branch. The hardened git helpers (resolveCommit, isAncestor,
// createRef) against real temporary repositories, ensurePlanBranch (create once from the
// fetched start point, reconcile a preparing delivery, use an existing branch), and
// store.setPlanBranch. Tests create their own throwaway repositories under the test temp
// directory and may run git there; nothing else is touched.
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
import { readSettings, saveSettings, deliveryFor } from '../src/foreman/settings.mjs';
import { resolveCommit, isAncestor, createRef, checkRepo } from '../src/foreman/git.mjs';
import { ensurePlanBranch, planBranchName, planBranchRef } from '../src/foreman/plan-branch.mjs';

const code = (name) => (/** @type {any} */ e) => e.code === name;

// ---- git helper fixtures -------------------------------------------------------------

function gitSetup(t, name) {
  const base = path.join(TEST_ROOT, `fm-pb-git-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(base, { recursive: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = path.join(base, 'repo');
  const A = makeRepo(repo, { 'a.txt': 'one\n' });
  fs.writeFileSync(path.join(repo, 'b.txt'), 'two\n');
  const B = commitAll(repo, 'second');
  const tree = g(repo, 'rev-parse', `${B}^{tree}`).trim();
  g(repo, 'update-ref', 'refs/tags/treetag', tree); // a tag on a tree: not a commit
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: 'blob\n', encoding: 'utf8', windowsHide: true }).trim();
  g(repo, 'update-ref', 'refs/tags/blobtag', blob); // a tag on a blob: not a commit
  return { base, repo, A, B, tree, blob };
}

/** Loose and packed refs, HEAD and the packed-refs file bytes, as plain git sees them. */
function snapshotRefs(repo) {
  const packedPath = path.join(repo, '.git', 'packed-refs');
  return {
    refs: g(repo, 'for-each-ref', '--format=%(refname) %(objectname)'),
    head: g(repo, 'rev-parse', 'HEAD'),
    packed: fs.existsSync(packedPath) ? fs.readFileSync(packedPath) : null,
  };
}

/** After a helper ran: HEAD and packed-refs are byte-identical, no ref was removed, and at most `allowRef` was added. */
function assertRefsUnchanged(repo, before, allowRef = null) {
  const after = snapshotRefs(repo);
  assert.equal(after.head, before.head, 'HEAD unchanged');
  assert.equal(String(after.packed), String(before.packed), 'packed-refs unchanged');
  const beforeLines = before.refs.split('\n').filter(Boolean);
  const afterLines = after.refs.split('\n').filter(Boolean);
  assert.deepEqual(beforeLines.filter((l) => !afterLines.includes(l)), [], 'no ref removed or moved');
  assert.deepEqual(afterLines.filter((l) => !beforeLines.includes(l)), allowRef ? [allowRef] : [], 'only the allowed ref was added');
}

test('git helpers: resolveCommit resolves branch names, full refs and shas, and refuses the rest', (t) => {
  const { repo, A, B } = gitSetup(t, 'resolve');
  const before = snapshotRefs(repo);
  assert.equal(resolveCommit(repo, 'main'), B);
  assert.equal(resolveCommit(repo, 'refs/heads/main'), B);
  assert.equal(resolveCommit(repo, B), B);
  assert.equal(resolveCommit(repo, A), A);
  assert.equal(resolveCommit(repo, 'refs/heads/nope'), null, 'unknown ref');
  assert.equal(resolveCommit(repo, 'nope'), null, 'unknown name');
  assert.equal(resolveCommit(repo, 'refs/tags/treetag'), null, 'a tag on a tree is not a commit');
  assert.equal(resolveCommit(repo, 'refs/tags/blobtag'), null, 'a tag on a blob is not a commit');
  assert.equal(resolveCommit(repo, '-x'), null, 'a ref starting with -');
  assert.equal(resolveCommit(repo, ''), null, 'empty');
  assert.equal(resolveCommit(repo, 'a'.repeat(257)), null, 'longer than 256 characters');
  assert.equal(resolveCommit(repo, 'a'.repeat(256)), null, '256 characters but unknown');
  assertRefsUnchanged(repo, before);
});

test('git helpers: isAncestor answers from merge-base and throws a TypeError for a non-sha', (t) => {
  const { repo, A, B } = gitSetup(t, 'ancestor');
  const before = snapshotRefs(repo);
  assert.equal(isAncestor(repo, A, B), true);
  assert.equal(isAncestor(repo, B, A), false);
  assert.equal(isAncestor(repo, A, A), true);
  for (const bad of /** @type {any[]} */ (['xyz', 'a'.repeat(39), 'a'.repeat(41), '', null, undefined, 7, ['a'.repeat(40)], ` ${A}`])) {
    assert.throws(() => isAncestor(repo, bad, B), TypeError, String(bad));
    assert.throws(() => isAncestor(repo, A, bad), TypeError, String(bad));
  }
  assertRefsUnchanged(repo, before);
});

test('git helpers: createRef creates exactly one plan ref and refuses everything else', (t) => {
  const { repo, A, B, tree } = gitSetup(t, 'createref');
  const ref = 'refs/heads/orch/plan/alpha-plan-0001';
  const before = snapshotRefs(repo);
  assert.deepEqual(createRef(repo, ref, B), { ok: true });
  assert.equal(g(repo, 'rev-parse', ref).trim(), B, 'visible to a plain git rev-parse in the temp repo');
  assertRefsUnchanged(repo, before, `${ref} ${B}`);
  // An existing loose ref is refused and left unchanged.
  const afterCreate = snapshotRefs(repo);
  const refused = createRef(repo, ref, A);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /already exists|refused/i);
  assert.equal(g(repo, 'rev-parse', ref).trim(), B, 'the existing ref is untouched');
  assertRefsUnchanged(repo, afterCreate);
  // An existing PACKED ref is refused too.
  g(repo, 'pack-refs', '--all');
  const afterPack = snapshotRefs(repo);
  const packedRefusal = createRef(repo, ref, A);
  assert.equal(packedRefusal.ok, false);
  assert.equal(g(repo, 'rev-parse', ref).trim(), B, 'the packed ref is untouched');
  assertRefsUnchanged(repo, afterPack);
  // Names outside the one plan-branch shape are refused.
  const badNames = [
    'refs/heads/main',
    'refs/heads/orch/other/x',
    'refs/heads/orch/planx/a',
    'refs/tags/orch/plan/a',
    'orch/plan/a',
    'refs/heads/orch/plan/',
    'refs/heads/orch/plan/a..b',
    'refs/heads/orch/plan/a..',
    'refs/heads/orch/plan/x.lock',
    'refs/heads/orch/plan/x.',
    `refs/heads/orch/plan/${'a'.repeat(65)}`,
    'refs/heads/orch/plan/-a',
  ];
  for (const bad of badNames) assert.equal(createRef(repo, bad, B).ok, false, bad);
  // A sha that is not a commit is refused.
  assert.equal(createRef(repo, 'refs/heads/orch/plan/alpha-plan-0002', tree).ok, false, 'a tree is not a commit');
  assert.equal(createRef(repo, 'refs/heads/orch/plan/alpha-plan-0002', 'c'.repeat(40)).ok, false, 'an absent object');
  assert.equal(createRef(repo, 'refs/heads/orch/plan/alpha-plan-0002', 'xyz').ok, false, 'not hex');
  assert.equal(createRef(repo, 'refs/heads/orch/plan/alpha-plan-0002', 'a'.repeat(39)).ok, false, 'not 40 hex');
  assertRefsUnchanged(repo, afterPack);
});

test('git helpers: a packed-refs that is a directory is skipped, loose refs still resolve and nothing throws', (t) => {
  const { repo, A } = gitSetup(t, 'packed-dir');
  // One ref that will exist only in the packed file, then pack everything.
  g(repo, 'update-ref', 'refs/heads/packed-only', A);
  g(repo, 'pack-refs', '--all');
  // A loose ref created after packing, with HEAD moved onto it: HEAD resolves without packed-refs.
  g(repo, 'update-ref', 'refs/heads/loose', A);
  g(repo, 'symbolic-ref', 'HEAD', 'refs/heads/loose');
  // The repository is this test's own: replace packed-refs by a directory.
  const packedPath = path.join(repo, '.git', 'packed-refs');
  fs.rmSync(packedPath, { force: true });
  fs.mkdirSync(packedPath);
  assert.equal(resolveCommit(repo, 'refs/heads/loose'), A, 'the loose ref still resolves');
  assert.equal(resolveCommit(repo, 'refs/heads/packed-only'), null, 'a ref that existed only in the packed file does not');
  assert.equal(resolveCommit(repo, 'refs/heads/main'), null, 'main was packed too');
});

// ---- ensurePlanBranch fixtures ---------------------------------------------------------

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

function pbSetup(t, name) {
  const base = path.join(TEST_ROOT, `fm-pb-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(base, { recursive: true });
  const store = Store.open(base);
  t.after(() => { store.close(); fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const repo = path.join(base, 'repo');
  const A = makeRepo(repo, { 'a.txt': 'one\n' });
  addProject(store, { id: 'alpha', repo }, 'test');
  saveSettings(store, { delivery: { enabled: true, remote: 'origin', projects: { alpha: {} } } }, 'test');
  return { base, repo, store, A, project: store.getProject('alpha'), delivery: deliveryFor(readSettings(store), 'alpha') };
}

/** A submitted, goal-approved, plan-approved (live) plan. */
function livePlan(store) {
  const res = submitPlan(store, plan(), 'test');
  store.setGoalStatus('alpha', 'g1', 'approved', 'test');
  approvePlan(store, res.plan.id, res.sha256, 'test');
  return res;
}

const fetchReturning = (sha) => async () => ({ ok: true, sha });

test('ensurePlanBranch: happy path creates the branch at the fetched sha and records everything', async (t) => {
  const { repo, store, A, project, delivery } = pbSetup(t, 'happy');
  const res = livePlan(store);
  const ref = planBranchRef(res.plan.id);
  const before = snapshotRefs(repo);
  let fetchCalls = 0;
  const fetchBase = async (input) => {
    fetchCalls++;
    assert.deepEqual(input, { repo, remote: 'origin', branch: 'main' });
    return { ok: true, sha: A };
  };
  const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase, actor: 'test' });
  assert.deepEqual(result, { ok: true, sha: A, created: true });
  assert.equal(fetchCalls, 1);
  const planRow = store.getPlan(res.plan.id);
  assert.equal(planRow.branch, planBranchName(res.plan.id));
  assert.equal(planRow.base, 'main');
  assert.equal(planRow.base_sha, A);
  assert.equal(planRow.head_sha, A);
  assert.ok(planRow.updated_at, 'updated_at is set');
  const rows = store.listDeliveries({ plan: res.plan.id });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'plan-branch');
  assert.equal(rows[0].state, 'done');
  assert.equal(rows[0].target_sha, A);
  assert.equal(rows[0].before_sha, null);
  assert.deepEqual(rows[0].data, { ref, base: 'main', remote: 'origin' });
  const events = store.events().filter((e) => e.kind === 'plan-branch-created');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].data, { plan: res.plan.id, branch: planBranchName(res.plan.id), base: 'main', base_sha: A });
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref exists in the real repository');
  assertRefsUnchanged(repo, before, `${ref} ${A}`);
  // A second call returns the same tip without calling the fetch.
  const again = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase, actor: 'test' });
  assert.deepEqual(again, { ok: true, sha: A, created: false });
  assert.equal(fetchCalls, 1, 'fetchBase is not called when the branch exists');
  assertRefsUnchanged(repo, before, `${ref} ${A}`);
});

test('ensurePlanBranch: an upstream strictly ahead of the local default branch starts the branch there and leaves main alone', async (t) => {
  const { repo, store, A, project, delivery } = pbSetup(t, 'upstream-ahead');
  const res = livePlan(store);
  fs.writeFileSync(path.join(repo, 'c.txt'), 'three\n');
  const B = commitAll(repo, 'upstream');
  g(repo, 'update-ref', 'refs/heads/main', A); // the local default branch stays at A
  const before = snapshotRefs(repo);
  const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase: fetchReturning(B), actor: 'test' });
  assert.deepEqual(result, { ok: true, sha: B, created: true });
  assert.equal(g(repo, 'rev-parse', 'refs/heads/main').trim(), A, 'the local main ref is unchanged');
  assert.equal(g(repo, 'rev-parse', planBranchRef(res.plan.id)).trim(), B, 'the plan branch starts at the upstream sha');
  assert.equal(store.getPlan(res.plan.id).base_sha, B);
  assertRefsUnchanged(repo, before, `${planBranchRef(res.plan.id)} ${B}`);
});

test('ensurePlanBranch: a local-ahead base and a diverged base fail with no ref and no done delivery', async (t) => {
  {
    const { repo, store, A, project, delivery } = pbSetup(t, 'local-ahead');
    const res = livePlan(store);
    fs.writeFileSync(path.join(repo, 'c.txt'), 'three\n');
    const B = commitAll(repo, 'local'); // main = B, the remote tip is A
    const before = snapshotRefs(repo);
    const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase: fetchReturning(A), actor: 'test' });
    assert.equal(result.ok, false);
    assert.match(result.reason, /base is stale/);
    assert.equal(store.getPlan(res.plan.id).branch, null);
    assert.equal(store.listDeliveries({ plan: res.plan.id }).length, 0, 'no delivery row was written');
    assertRefsUnchanged(repo, before);
  }
  {
    const { repo, store, A, project, delivery } = pbSetup(t, 'diverged');
    const res = livePlan(store);
    fs.writeFileSync(path.join(repo, 'c.txt'), 'three\n');
    const B = commitAll(repo, 'local'); // main = B
    const treeA = g(repo, 'rev-parse', `${A}^{tree}`).trim();
    const C = g(repo, 'commit-tree', treeA, '-p', A, '-m', 'diverged').trim(); // a sibling of B
    const before = snapshotRefs(repo);
    const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase: fetchReturning(C), actor: 'test' });
    assert.equal(result.ok, false);
    assert.match(result.reason, /base is stale/);
    assert.equal(store.getPlan(res.plan.id).branch, null);
    assert.equal(store.listDeliveries({ plan: res.plan.id }).length, 0);
    assertRefsUnchanged(repo, before);
  }
});

test('ensurePlanBranch: fetch failures, bad shas and an invalid remote each fail without a ref', async (t) => {
  /** @type {Array<[string, import('../src/foreman/plan-branch.mjs').FetchBase | null, RegExp | null]>} */
  const cases = [
    ['no fetch configured', null, null],
    ['fetch throws', async () => { throw new Error('boom'); }, /fetch failed: boom/],
    ['fetch refuses', async () => ({ ok: false, reason: 'no network' }), /no network/],
    ['bad sha', async () => ({ ok: true, sha: 'zz' }), /invalid sha/],
    ['sha not present locally', async () => ({ ok: true, sha: 'c'.repeat(40) }), /not present/],
  ];
  for (const [name, fetchBase, pattern] of cases) {
    const { repo, store, A, project, delivery } = pbSetup(t, `fetch-${name.replace(/\W+/g, '-')}`);
    const res = livePlan(store);
    const before = snapshotRefs(repo);
    const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase, actor: 'test' });
    assert.equal(result.ok, false, name);
    if (pattern) assert.match(result.reason, pattern, name);
    assert.equal(store.getPlan(res.plan.id).branch, null, name);
    assert.equal(store.listDeliveries({ plan: res.plan.id }).length, 0, name);
    assertRefsUnchanged(repo, before);
  }
  // An upper-case sha from the fetch is lower-cased and accepted when the object is present.
  {
    const { repo, store, A, project, delivery } = pbSetup(t, 'fetch-uppercase');
    const res = livePlan(store);
    const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase: fetchReturning(A.toUpperCase()), actor: 'test' });
    assert.deepEqual(result, { ok: true, sha: A, created: true });
    assert.equal(store.getPlan(res.plan.id).base_sha, A);
  }
  // An invalid remote fails before the fetch is ever called.
  {
    const { repo, store, A, project, delivery } = pbSetup(t, 'bad-remote');
    const res = livePlan(store);
    let called = 0;
    const fetchBase = async () => { called++; return { ok: true, sha: A }; };
    for (const remote of ['-x', '.', '..', 'a'.repeat(65), 'bad remote', '']) {
      const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery: { ...delivery, remote }, fetchBase, actor: 'test' });
      assert.equal(result.ok, false, remote);
      assert.match(result.reason, /invalid delivery remote/, remote);
    }
    assert.equal(called, 0, 'fetchBase is never called for an invalid remote');
    assert.equal(store.getPlan(res.plan.id).branch, null);
    assert.equal(store.listDeliveries({ plan: res.plan.id }).length, 0);
  }
});

test('ensurePlanBranch: an existing branch is used as it is, and follows a real advance of its tip', async (t) => {
  const { repo, store, A, project, delivery } = pbSetup(t, 'existing');
  const res = livePlan(store);
  const ref = planBranchRef(res.plan.id);
  let fetchCalls = 0;
  const fetchBase = async () => { fetchCalls++; return { ok: true, sha: A }; };
  const first = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase, actor: 'test' });
  assert.deepEqual(first, { ok: true, sha: A, created: true });
  // The plan branch is advanced by a real commit in the temp repo.
  const tree = g(repo, 'rev-parse', `${A}^{tree}`).trim();
  const D = g(repo, 'commit-tree', tree, '-p', A, '-m', 'advance').trim();
  g(repo, 'update-ref', ref, D);
  const before = snapshotRefs(repo);
  const second = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase, actor: 'test' });
  assert.deepEqual(second, { ok: true, sha: D, created: false }, 'the next call returns the new tip');
  assert.equal(fetchCalls, 1, 'the fetch is not called again');
  assertRefsUnchanged(repo, before);
  // A missing branch ref fails.
  g(repo, 'update-ref', '-d', ref);
  const missing = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase, actor: 'test' });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /plan branch is missing/);
  // A branch that no longer contains its base fails.
  const E = g(repo, 'commit-tree', tree, '-m', 'orphan').trim();
  g(repo, 'update-ref', ref, E);
  const stale = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase, actor: 'test' });
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /no longer contains its base/);
  assert.equal(g(repo, 'rev-parse', ref).trim(), E, 'the ref is never moved or deleted');
});

test('ensurePlanBranch: a missing, proposed or merged plan fails', async (t) => {
  const { store, A, project, delivery } = pbSetup(t, 'plan-states');
  const missing = await ensurePlanBranch({ store, planId: 'alpha-plan-9999', project, delivery, fetchBase: fetchReturning(A), actor: 'test' });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /no such plan/);
  const proposed = submitPlan(store, plan(), 'test');
  const notLive = await ensurePlanBranch({ store, planId: proposed.plan.id, project, delivery, fetchBase: fetchReturning(A), actor: 'test' });
  assert.equal(notLive.ok, false);
  assert.match(notLive.reason, /proposed/);
  store.setGoalStatus('alpha', 'g1', 'approved', 'test');
  approvePlan(store, proposed.plan.id, proposed.sha256, 'test');
  store.q("UPDATE plans SET state = 'merged' WHERE id = ?").run(proposed.plan.id);
  const merged = await ensurePlanBranch({ store, planId: proposed.plan.id, project, delivery, fetchBase: fetchReturning(A), actor: 'test' });
  assert.equal(merged.ok, false);
  assert.match(merged.reason, /merged/);
  assert.equal(store.listDeliveries({ plan: proposed.plan.id }).length, 0);
});

test('ensurePlanBranch: a preparing delivery is reconciled against the actual refs', async (t) => {
  // (a) the ref landed exactly where the row said: record it, finish done, no fetch.
  {
    const { repo, store, A, project, delivery } = pbSetup(t, 'reconcile-a');
    const res = livePlan(store);
    const ref = planBranchRef(res.plan.id);
    const row = store.beginDelivery({ plan: res.plan.id, kind: 'plan-branch', beforeSha: null, targetSha: A, data: { ref, base: 'main', remote: 'origin' }, actor: 'test' });
    g(repo, 'update-ref', ref, A);
    let called = 0;
    const fetchBase = async () => { called++; return { ok: true, sha: A }; };
    const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase, actor: 'test' });
    assert.deepEqual(result, { ok: true, sha: A, created: false });
    assert.equal(called, 0);
    assert.equal(store.getDelivery(row.id).state, 'done');
    const planRow = store.getPlan(res.plan.id);
    assert.equal(planRow.branch, planBranchName(res.plan.id));
    assert.equal(planRow.base, 'main');
    assert.equal(planRow.base_sha, A);
    assert.equal(planRow.head_sha, A);
    assert.equal(store.events().filter((e) => e.kind === 'plan-branch-created').length, 1);
  }
  // (b) the ref was never created: abandon the row and continue with a fresh start point.
  {
    const { repo, store, A, project, delivery } = pbSetup(t, 'reconcile-b');
    const res = livePlan(store);
    const ref = planBranchRef(res.plan.id);
    const row = store.beginDelivery({ plan: res.plan.id, kind: 'plan-branch', beforeSha: null, targetSha: A, data: { ref, base: 'main', remote: 'origin' }, actor: 'test' });
    const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase: fetchReturning(A), actor: 'test' });
    assert.deepEqual(result, { ok: true, sha: A, created: true });
    const abandoned = store.getDelivery(row.id);
    assert.equal(abandoned.state, 'abandoned');
    assert.deepEqual(abandoned.data, { reason: 'ref was not created' });
    assert.deepEqual(store.listDeliveries({ plan: res.plan.id }).map((r) => r.state), ['abandoned', 'done']);
    assert.equal(g(repo, 'rev-parse', ref).trim(), A);
  }
  // (c) the ref exists at another commit: fail, finish failed naming both ids, leave the ref untouched.
  {
    const { repo, store, A, project, delivery } = pbSetup(t, 'reconcile-c');
    const res = livePlan(store);
    const ref = planBranchRef(res.plan.id);
    const row = store.beginDelivery({ plan: res.plan.id, kind: 'plan-branch', beforeSha: null, targetSha: A, data: { ref, base: 'main', remote: 'origin' }, actor: 'test' });
    fs.writeFileSync(path.join(repo, 'x.txt'), 'x\n');
    const B = commitAll(repo, 'other');
    g(repo, 'update-ref', ref, B);
    const before = snapshotRefs(repo);
    const fetchBase = async () => { throw new Error('must not be called'); };
    const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase, actor: 'test' });
    assert.equal(result.ok, false);
    assert.match(result.reason, /unexpected commit/);
    const failed = store.getDelivery(row.id);
    assert.equal(failed.state, 'failed');
    assert.deepEqual(failed.data, { ref, expected: A, actual: B });
    assert.equal(g(repo, 'rev-parse', ref).trim(), B, 'the ref is untouched');
    assert.equal(store.getPlan(res.plan.id).branch, null);
    assertRefsUnchanged(repo, before);
  }
});

test('ensurePlanBranch: a crash between recording the branch and finishing its delivery row is healed on the next call', async (t) => {
  const { repo, store, A, project, delivery } = pbSetup(t, 'crash-heal');
  const res = livePlan(store);
  const ref = planBranchRef(res.plan.id);
  const first = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase: fetchReturning(A), actor: 'test' });
  assert.deepEqual(first, { ok: true, sha: A, created: true });
  const rows = store.listDeliveries({ plan: res.plan.id });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'done');
  // The crash window: the branch is recorded on the plan, but the row is preparing again.
  store.q("UPDATE deliveries SET state = 'preparing' WHERE id = ?").run(rows[0].id);
  let called = 0;
  const fetchBase = async () => { called++; return { ok: true, sha: A }; };
  const second = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase, actor: 'test' });
  assert.deepEqual(second, { ok: true, sha: A, created: false });
  assert.equal(called, 0, 'fetchBase is not called when the branch exists');
  assert.equal(store.getDelivery(rows[0].id).state, 'done', 'the preparing row is finished');
  // A preparing plan-branch row for a different target is left untouched.
  const other = store.beginDelivery({ plan: res.plan.id, kind: 'plan-branch', beforeSha: null, targetSha: 'b'.repeat(40), data: { ref, base: 'main', remote: 'origin' }, actor: 'test' });
  const third = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase, actor: 'test' });
  assert.deepEqual(third, { ok: true, sha: A, created: false });
  assert.equal(store.getDelivery(other.id).state, 'preparing', 'a row for another target stays preparing');
});

test('ensurePlanBranch: a plan id outside the pattern fails before the plan is read or the fetch is called', async (t) => {
  const { store, A, project, delivery } = pbSetup(t, 'bad-plan-id');
  let called = 0;
  const fetchBase = async () => { called++; return { ok: true, sha: A }; };
  const result = await ensurePlanBranch({ store, planId: 'Bad Id', project, delivery, fetchBase, actor: 'test' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /does not fit the plan branch pattern/);
  assert.doesNotMatch(result.reason, /no such plan/);
  assert.equal(called, 0, 'fetchBase is never called');
  assert.equal(store.listDeliveries({}).length, 0, 'no delivery row was written');
});

test('setPlanBranch: refusals with the stated codes, idempotence, different values and the event', (t) => {
  const { store, A } = pbSetup(t, 'setplanbranch');
  const res = submitPlan(store, plan(), 'test');
  const id = res.plan.id;
  const branch = planBranchName(id);
  const good = { branch, base: 'main', baseSha: A, headSha: A };
  // The actor is checked first and nothing is written.
  for (const actor of /** @type {any[]} */ (['', '   ', null, undefined, 7])) {
    assert.throws(() => store.setPlanBranch(id, good, actor), code('foreman-actor'));
  }
  assert.equal(store.getPlan(id).branch, null);
  assert.equal(store.events().filter((e) => e.kind === 'plan-branch-created').length, 0);
  // Unknown plan.
  assert.throws(() => store.setPlanBranch('alpha-plan-9999', good, 'test'), code('foreman-no-plan'));
  // A non-live plan (proposed here).
  assert.throws(() => store.setPlanBranch(id, good, 'test'), code('foreman-plan-state'));
  store.setGoalStatus('alpha', 'g1', 'approved', 'test');
  approvePlan(store, id, res.sha256, 'test');
  // Wrong branch name.
  assert.throws(() => store.setPlanBranch(id, { ...good, branch: 'orch/other' }, 'test'), code('foreman-bad-delivery'));
  assert.throws(() => store.setPlanBranch(id, { ...good, branch: `orch/plan/other` }, 'test'), code('foreman-bad-delivery'));
  // Bad shas (upper-case, wrong length, non-hex).
  assert.throws(() => store.setPlanBranch(id, { ...good, baseSha: A.toUpperCase() }, 'test'), code('foreman-bad-delivery'));
  assert.throws(() => store.setPlanBranch(id, { ...good, headSha: 'a'.repeat(39) }, 'test'), code('foreman-bad-delivery'));
  assert.throws(() => store.setPlanBranch(id, { ...good, baseSha: 'x'.repeat(40) }, 'test'), code('foreman-bad-delivery'));
  // Empty base.
  assert.throws(() => store.setPlanBranch(id, { ...good, base: '' }, 'test'), code('foreman-bad-delivery'));
  assert.throws(() => store.setPlanBranch(id, { ...good, base: '   ' }, 'test'), code('foreman-bad-delivery'));
  assert.equal(store.getPlan(id).branch, null, 'every refusal wrote nothing');
  assert.equal(store.events().filter((e) => e.kind === 'plan-branch-created').length, 0);
  // Happy path: columns, updated_at and the event in one transaction.
  const planRow = store.setPlanBranch(id, good, 'test');
  assert.equal(planRow.branch, branch);
  assert.equal(planRow.base, 'main');
  assert.equal(planRow.base_sha, A);
  assert.equal(planRow.head_sha, A);
  assert.ok(planRow.updated_at);
  const events = store.events().filter((e) => e.kind === 'plan-branch-created');
  assert.equal(events.length, 1);
  assert.equal(events[0].actor, 'test');
  assert.deepEqual(events[0].data, { plan: id, branch, base: 'main', base_sha: A });
  // Identical values are a no-op that returns the plan.
  const again = store.setPlanBranch(id, good, 'test');
  assert.equal(again.branch, branch);
  assert.equal(again.updated_at, planRow.updated_at, 'no write happened');
  assert.equal(store.events().filter((e) => e.kind === 'plan-branch-created').length, 1, 'no second event');
  // Different values are refused.
  assert.throws(() => store.setPlanBranch(id, { ...good, headSha: 'b'.repeat(40) }, 'test'), code('foreman-plan-state'));
  assert.throws(() => store.setPlanBranch(id, { ...good, base: 'other' }, 'test'), code('foreman-plan-state'));
  assert.throws(() => store.setPlanBranch(id, { ...good, branch: 'orch/plan/other' }, 'test'), code('foreman-bad-delivery'));
  assert.equal(store.getPlan(id).head_sha, A);
  assert.equal(store.getPlan(id).base, 'main');
  // A merged plan is not live any more.
  store.q("UPDATE plans SET state = 'merged' WHERE id = ?").run(id);
  assert.throws(() => store.setPlanBranch(id, good, 'test'), code('foreman-plan-state'));
});

// ---- correction round 2: git-failure seam, read-back, notLive ---------------------------

test('ensurePlanBranch: a git failure of the base containment comparison (step 2) is a failure, not a throw', async (t) => {
  const { store, A, project, delivery } = pbSetup(t, 'r1-step2');
  const res = livePlan(store);
  const first = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase: fetchReturning(A), actor: 'test' });
  assert.deepEqual(first, { ok: true, sha: A, created: true }, 'the branch exists now');
  let fetchCalls = 0;
  const fetchBase = async () => { fetchCalls++; return { ok: true, sha: A }; };
  const throwing = {
    resolveCommit,
    isAncestor: () => { throw new Error('merge-base exploded'); },
    createRef,
  };
  const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase, actor: 'test', git: throwing });
  assert.equal(result.ok, false);
  assert.match(result.reason, /could not compare/);
  assert.equal(fetchCalls, 0, 'fetchBase is not called when the branch exists');
});

test('ensurePlanBranch: a git failure of the local containment comparison (step 4) is a failure with no ref and no delivery', async (t) => {
  const { repo, store, A, project, delivery } = pbSetup(t, 'r1-step4');
  const res = livePlan(store);
  fs.writeFileSync(path.join(repo, 'c.txt'), 'three\n');
  const B = commitAll(repo, 'upstream');
  g(repo, 'update-ref', 'refs/heads/main', A); // the local default branch stays at A
  const throwing = {
    resolveCommit,
    isAncestor: () => { throw new Error('merge-base exploded'); },
    createRef,
  };
  const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase: fetchReturning(B), actor: 'test', git: throwing });
  assert.equal(result.ok, false);
  assert.match(result.reason, /could not compare/);
  assert.equal(resolveCommit(repo, planBranchRef(res.plan.id)), null, 'no ref was created');
  assert.equal(store.listDeliveries({ plan: res.plan.id }).length, 0, 'no delivery row was written, none left done');
  assert.equal(store.getPlan(res.plan.id).branch, null);
});

test('ensurePlanBranch: a read-back mismatch after createRef fails and leaves the plan without a branch', async (t) => {
  const { repo, store, A, project, delivery } = pbSetup(t, 'r1-readback');
  const res = livePlan(store);
  fs.writeFileSync(path.join(repo, 'c.txt'), 'three\n');
  const B = commitAll(repo, 'other'); // a different existing commit
  g(repo, 'update-ref', 'refs/heads/main', A); // the local default branch is at A again
  const ref = planBranchRef(res.plan.id);
  const sneaky = {
    resolveCommit,
    isAncestor,
    createRef: (r, target, sha) => {
      const created = createRef(r, target, sha);
      if (created.ok) execFileSync('git', ['-C', r, 'update-ref', target, B], { windowsHide: true }); // move the new ref elsewhere
      return created;
    },
  };
  const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase: fetchReturning(A), actor: 'test', git: sneaky });
  assert.equal(result.ok, false);
  assert.match(result.reason, /read-back/);
  const rows = store.listDeliveries({ plan: res.plan.id });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'failed', 'the delivery row is failed');
  assert.match(String(rows[0].data?.error), /read-back mismatch/);
  assert.equal(store.getPlan(res.plan.id).branch, null, 'plans.branch stays NULL');
  assert.equal(g(repo, 'rev-parse', ref).trim(), B, 'the moved ref is left where the test put it');
});

test('ensurePlanBranch: only the no-such-plan and not-live failures carry notLive', async (t) => {
  const { store, A, project, delivery } = pbSetup(t, 'notlive-flags');
  const missing = await ensurePlanBranch({ store, planId: 'alpha-plan-9999', project, delivery, fetchBase: fetchReturning(A), actor: 'test' });
  assert.equal(missing.ok, false);
  assert.equal(missing.notLive, true, 'no such plan');
  const proposed = submitPlan(store, plan(), 'test');
  const notLive = await ensurePlanBranch({ store, planId: proposed.plan.id, project, delivery, fetchBase: fetchReturning(A), actor: 'test' });
  assert.equal(notLive.ok, false);
  assert.equal(notLive.notLive, true, 'plan is not live');
  const res = submitPlan(store, plan({ goal: { id: 'g2', text: 'Ship another intake' } }), 'test');
  store.setGoalStatus('alpha', 'g2', 'approved', 'test');
  approvePlan(store, res.plan.id, res.sha256, 'test');
  const noFetch = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase: null, actor: 'test' });
  assert.equal(noFetch.ok, false);
  assert.equal(noFetch.notLive, undefined, 'no fetch configured');
  const badSha = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase: async () => ({ ok: true, sha: 'zz' }), actor: 'test' });
  assert.equal(badSha.ok, false);
  assert.equal(badSha.notLive, undefined, 'bad sha');
});

// ---- L2b: a plan that leaves its live states mid-flight, an unopenable repository ------

test('ensurePlanBranch: a plan that leaves its live states during the fetch keeps the ref and abandons the delivery row', async (t) => {
  const { repo, store, A, project, delivery } = pbSetup(t, 'flip-in-fetch');
  const res = livePlan(store);
  const ref = planBranchRef(res.plan.id);
  const before = snapshotRefs(repo);
  // The plan is superseded while the fetch of step 4 is awaited (a replacement plan
  // submitted from another process); the fetch still returns a valid start point.
  const fetchBase = async () => {
    store.q("UPDATE plans SET state = 'superseded' WHERE id = ?").run(res.plan.id);
    return { ok: true, sha: A };
  };
  const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase, actor: 'test' });
  assert.equal(result.ok, false);
  assert.equal(result.notLive, true);
  assert.match(result.reason, /left its live states/);
  assert.ok(result.reason.includes(ref), 'the reason names the ref that was left in place');
  const rows = store.listDeliveries({ plan: res.plan.id });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'abandoned');
  assert.equal(rows[0].data.reason, 'plan left its live states');
  assert.equal(rows[0].data.ref, ref);
  assert.equal(typeof rows[0].data.error, 'string');
  assert.equal(g(repo, 'rev-parse', ref).trim(), A, 'the ref exists at the start point');
  assertRefsUnchanged(repo, before, `${ref} ${A}`);
  assert.equal(store.getPlan(res.plan.id).branch, null, 'plans.branch is NULL');
});

test('checkRepo: ok for a real repository, an error for a plain directory; ensurePlanBranch names an unopenable repository', async (t) => {
  const { base, repo, store, A, project, delivery } = pbSetup(t, 'checkrepo');
  const plain = path.join(base, 'not-a-repo');
  fs.mkdirSync(plain, { recursive: true });
  assert.deepEqual(checkRepo(repo), { ok: true });
  const bad = checkRepo(plain);
  assert.equal(bad.ok, false);
  assert.equal(typeof bad.error, 'string');
  // A plan that already has a recorded branch: the unopenable repository is the reason.
  {
    const res = livePlan(store);
    store.setPlanBranch(res.plan.id, { branch: planBranchName(res.plan.id), base: 'main', baseSha: A, headSha: A }, 'test');
    const result = await ensurePlanBranch({ store, planId: res.plan.id, project: { ...project, repo: plain }, delivery, fetchBase: fetchReturning(A), actor: 'test' });
    assert.equal(result.ok, false);
    assert.match(result.reason, /could not open the repository/);
  }
  // A new branch: the same reason, and no delivery row is left done.
  {
    const res = livePlan(store);
    const result = await ensurePlanBranch({ store, planId: res.plan.id, project: { ...project, repo: plain }, delivery, fetchBase: fetchReturning(A), actor: 'test' });
    assert.equal(result.ok, false);
    assert.match(result.reason, /could not open the repository/);
    assert.equal(store.listDeliveries({ plan: res.plan.id }).filter((r) => r.state === 'done').length, 0, 'no delivery row is left done');
    assert.equal(store.getPlan(res.plan.id).branch, null);
  }
  // With a real repository the old reasons are unchanged.
  {
    const res = livePlan(store);
    store.setPlanBranch(res.plan.id, { branch: planBranchName(res.plan.id), base: 'main', baseSha: A, headSha: A }, 'test');
    g(repo, 'update-ref', '-d', planBranchRef(res.plan.id));
    const result = await ensurePlanBranch({ store, planId: res.plan.id, project, delivery, fetchBase: fetchReturning(A), actor: 'test' });
    assert.equal(result.ok, false);
    assert.match(result.reason, /plan branch is missing/);
  }
});

test('ensurePlanBranch: a default branch that does not exist locally fails naming the branch, with no ref', async (t) => {
  const { repo, store, A, project, delivery } = pbSetup(t, 'bad-default-branch');
  const res = livePlan(store);
  const before = snapshotRefs(repo);
  const result = await ensurePlanBranch({ store, planId: res.plan.id, project: { ...project, default_branch: 'nope' }, delivery, fetchBase: fetchReturning(A), actor: 'test' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /the local base branch nope does not resolve to a commit/);
  assert.equal(resolveCommit(repo, planBranchRef(res.plan.id)), null, 'no ref was created');
  assert.equal(store.getPlan(res.plan.id).branch, null);
  assert.equal(store.listDeliveries({ plan: res.plan.id }).length, 0, 'no delivery row was written');
  assertRefsUnchanged(repo, before);
});
