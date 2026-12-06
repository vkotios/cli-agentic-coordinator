// Foreman stage P3-S1: whole-plan intake (enqueue --plan / foreman_plan_submit), sha256-bound
// plan approval with supersede, out_of_scope propagation, and goal completion (goal close).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { TEST_ROOT, orch } from './helpers.mjs';
import { validateItem } from '../src/foreman/schema.mjs';
import { Store } from '../src/foreman/store.mjs';
import { addProject, enqueue, submitPlan, approvePlan, closeGoal } from '../src/foreman/api.mjs';
import { fixtureTask } from './foreman-fixtures.mjs';
import { workerHandoffText } from '../src/foreman/dispatcher.mjs';
import { buildReviewPacket } from '../src/foreman/review-packet.mjs';
import { callTool } from '../src/mcp.mjs';

function tempDir(name) {
  const dir = path.join(TEST_ROOT, `fm-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function gitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', dir], { windowsHide: true });
  return dir;
}

function fresh(name) {
  const root = tempDir(name);
  const store = Store.open(root);
  const repo = gitRepo(path.join(root, 'repo'));
  addProject(store, { id: 'alpha', repo }, 'test');
  addProject(store, { id: 'beta', repo }, 'test');
  return { root, store, repo, done: () => { store.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

/** A valid batch item body (the plan supplies the local id and the project). */
const baseItem = (over = {}) => ({
  title: 'Do a thing',
  handoff: 'TASK: do the thing\nFILES YOU MAY EDIT: a.mjs',
  allowlist: ['a.mjs'],
  acceptance: [{ kind: 'command', argv: ['node', '--test', 'a.test.mjs'] }],
  task: fixtureTask(),
  ...over,
});

/** A valid two-item plan: b depends on a, distinct allowlists so nothing overlaps. */
const plan = (over = {}) => ({
  project: 'alpha',
  goal: { id: 'g1', text: 'Ship the intake' },
  items: [
    { id: 'a', ...baseItem() },
    { id: 'b', ...baseItem({ title: 'Do another thing', allowlist: ['b.mjs'], depends_on: ['a'] }) },
  ],
  ...over,
});

const badPlan = (store, raw) => assert.throws(
  () => submitPlan(store, raw, 'test'),
  (/** @type {any} */ e) => e.code === 'foreman-bad-plan' && Array.isArray(e.details),
);

test('intake: invalid plans insert zero rows and report every error together', () => {
  const { store, done } = fresh('bad-plans');
  try {
    // Dependency cycle.
    badPlan(store, plan({ items: [
      { id: 'a', ...baseItem(), depends_on: ['b'] },
      { id: 'b', ...baseItem({ allowlist: ['b.mjs'] }), depends_on: ['a'] },
    ] }));
    // Duplicate local id.
    badPlan(store, plan({ items: [
      { id: 'a', ...baseItem() },
      { id: 'a', ...baseItem({ allowlist: ['b.mjs'] }) },
    ] }));
    // Unknown dependency (neither a local id nor an existing item).
    badPlan(store, plan({ items: [{ id: 'a', ...baseItem(), depends_on: ['ghost'] }] }));
    // No command acceptance check (a validator alone is not enough for a plan item).
    badPlan(store, plan({ items: [{ id: 'a', ...baseItem({ acceptance: [{ kind: 'validator', argv: ['node', 'check.mjs'] }] }) }] }));
    // Overlapping allowlists with no dependency ordering them.
    badPlan(store, plan({ items: [
      { id: 'a', ...baseItem({ allowlist: ['shared.mjs'] }) },
      { id: 'b', ...baseItem({ allowlist: ['shared.mjs'] }) },
    ] }));
    // One plan carrying every defect at once: all errors are reported together.
    const combined = plan({ items: [
      { id: 'a', ...baseItem({ allowlist: ['shared.mjs'] }), depends_on: ['b', 'ghost'] },
      { id: 'a', ...baseItem({ allowlist: ['other.mjs'] }) },
      { id: 'b', ...baseItem({ allowlist: ['shared.mjs'] }), depends_on: ['a'] },
      { id: 'c', ...baseItem({ allowlist: ['shared.mjs'], acceptance: [{ kind: 'validator', argv: ['node', 'check.mjs'] }] }) },
    ] });
    let all = '';
    assert.throws(() => submitPlan(store, combined, 'test'), (/** @type {any} */ e) => {
      assert.equal(e.code, 'foreman-bad-plan');
      all = e.details.join('\n');
      return true;
    });
    for (const needle of ['duplicate local id', 'unknown dependency', 'cycle', 'command check', 'overlapping allowlists']) {
      assert.match(all, new RegExp(needle), needle);
    }
    // Nothing was inserted by any of the refused plans.
    assert.equal(store.listItems({}).length, 0);
    assert.equal(store.listPlans({}).length, 0);
    assert.equal(store.listGoals('alpha').length, 0);
    assert.equal(store.listGoals('beta').length, 0);
  } finally { done(); }
});

test('intake: a new item may not depend on an integrated item; a done target stays fine', () => {
  const { store, done } = fresh('dep-integrated');
  try {
    // A plan whose first item reaches `integrated` on its own branch.
    const first = submitPlan(store, plan(), 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    approvePlan(store, first.plan.id, first.sha256, 'test');
    store.q("UPDATE items SET state = 'integrated' WHERE id = ?").run(first.mapping.a);
    // A new plan may not depend on it: the store counts an integrated prerequisite only
    // within its own plan, so the dependent would stay blocked forever.
    assert.throws(
      () => submitPlan(store, {
        project: 'alpha',
        goal: { id: 'g2', text: 'After the integration' },
        items: [{ id: 'next', ...baseItem({ allowlist: ['next.mjs'], depends_on: [first.mapping.a] }) }],
      }, 'test'),
      (/** @type {any} */ e) => e.code === 'foreman-bad-plan' &&
        e.details.join('\n').includes(`items (next).depends_on: ${first.mapping.a} is integrated on its plan branch and only counts once it is done`),
    );
    // A done target is still accepted.
    store.q("UPDATE items SET state = 'done' WHERE id = ?").run(first.mapping.a);
    const okPlan = submitPlan(store, {
      project: 'alpha',
      goal: { id: 'g2', text: 'After the integration' },
      items: [{ id: 'next', ...baseItem({ allowlist: ['next.mjs'], depends_on: [first.mapping.a] }) }],
    }, 'test');
    assert.equal(okPlan.mapping.next, 'alpha-0003');
    assert.deepEqual(store.getItem('alpha-0003').depends_on, [first.mapping.a]);
  } finally { done(); }
});

test('intake: plan approval gates dispatch; wrong sha refused; edit and replacement supersede', () => {
  const { store, done } = fresh('plan-life');
  try {
    const res = submitPlan(store, plan(), 'test');
    assert.equal(res.plan.id, 'alpha-plan-0001');
    assert.equal(res.plan.state, 'proposed');
    assert.match(res.sha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(res.mapping, { a: 'alpha-0001', b: 'alpha-0002' });
    assert.equal(res.goal.status, 'proposed');
    const a = store.getItem('alpha-0001');
    const b = store.getItem('alpha-0002');
    assert.equal(a.state, 'ready');
    assert.equal(b.state, 'blocked');
    assert.deepEqual(b.depends_on, ['alpha-0001']);
    assert.equal(a.plan_id, 'alpha-plan-0001');

    // A batch item may depend on an item already in the store.
    const pDep = submitPlan(store, {
      project: 'alpha',
      goal: { id: 'g3', text: 'Depends on existing' },
      items: [{ id: 'd', ...baseItem({ allowlist: ['d.mjs'], depends_on: ['alpha-0001'] }) }],
    }, 'test');
    assert.equal(pDep.mapping.d, 'alpha-0003');
    assert.equal(store.getItem('alpha-0003').state, 'blocked');
    assert.deepEqual(store.getItem('alpha-0003').depends_on, ['alpha-0001']);

    // Nothing dispatches while the goal or the plan is unapproved.
    assert.equal(store.pickNext(), null);
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    assert.equal(store.pickNext(), null, 'an unapproved plan still gates its items');

    // Wrong sha is refused and changes nothing.
    assert.throws(
      () => approvePlan(store, 'alpha-plan-0001', '0'.repeat(64), 'test'),
      (/** @type {any} */ e) => e.code === 'foreman-plan-sha-mismatch',
    );
    assert.equal(store.getPlan('alpha-plan-0001').state, 'proposed');

    // The exact sha approves, and only then does the first item dispatch.
    const approved = approvePlan(store, 'alpha-plan-0001', res.sha256, 'test');
    assert.equal(approved.state, 'approved');
    assert.equal(store.pickNext().id, 'alpha-0001');

    // A new batch item whose allowlist overlaps a dispatchable store item must depend on it.
    assert.throws(
      () => submitPlan(store, { project: 'alpha', goal: { id: 'g9', text: 'Overlap' }, items: [{ id: 'x', ...baseItem({ allowlist: ['a.mjs'] }) }] }, 'test'),
      (/** @type {any} */ e) => e.code === 'foreman-bad-plan' && /overlaps open item alpha-0001/.test(e.details.join('\n')),
    );
    assert.equal(store.listPlans({}).length, 2, 'the refused plan inserted nothing');

    // Re-approving a non-proposed plan is refused.
    assert.throws(
      () => approvePlan(store, 'alpha-plan-0001', res.sha256, 'test'),
      (/** @type {any} */ e) => e.code === 'foreman-plan-state',
    );

    // Editing an item of the approved plan supersedes it; unstarted items are gated again.
    store.updateItem('alpha-0002', { priority: 'P1' }, 'test');
    assert.equal(store.getPlan('alpha-plan-0001').state, 'superseded');
    assert.equal(store.pickNext(), null, 'superseded plan gates its unstarted items');

    // A second goal with its own plan can still dispatch.
    const p2 = submitPlan(store, { ...plan(), goal: { id: 'g2', text: 'Second goal' } }, 'test');
    store.setGoalStatus('alpha', 'g2', 'approved', 'test');
    approvePlan(store, p2.plan.id, p2.sha256, 'test');
    assert.equal(store.pickNext().id, p2.mapping.a);

    // Submitting a replacement plan for the same (project, goal) supersedes the approved one.
    const p3 = submitPlan(store, { ...plan(), goal: { id: 'g2', text: 'Second goal' } }, 'test');
    assert.equal(p3.plan.state, 'proposed');
    assert.equal(store.getPlan(p2.plan.id).state, 'superseded');
    assert.equal(store.pickNext(), null, 'the replacement plan gates the unstarted items until re-approved');
    assert.deepEqual(p3.mapping, { a: 'alpha-0006', b: 'alpha-0007' });
  } finally { done(); }
});

test('intake: changing goal text after approval recomputes the hash and resets to proposed', () => {
  const { store, done } = fresh('goal-text');
  try {
    submitPlan(store, plan(), 'test');
    const g0 = store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    assert.equal(g0.status, 'approved');
    assert.match(g0.text_sha256, /^[a-f0-9]{64}$/);
    const h0 = g0.text_sha256;

    // Re-approving with new text: the approval no longer matches the content.
    const g1 = store.setGoalStatus('alpha', 'g1', 'approved', 'test', 'Ship the intake, revised');
    assert.equal(g1.status, 'proposed');
    assert.notEqual(g1.text_sha256, h0);

    // Approve the revised text, then submit a plan whose goal text differs again.
    const g2 = store.setGoalStatus('alpha', 'g1', 'approved', 'test', 'Ship the intake, revised');
    assert.equal(g2.status, 'approved');
    const res = submitPlan(store, { ...plan(), goal: { id: 'g1', text: 'Ship the intake, final' } }, 'test');
    assert.equal(res.goal.status, 'proposed');
    assert.notEqual(res.goal.text_sha256, g2.text_sha256);
    assert.equal(store.pickNext(), null, 'a goal back at proposed gates dispatch again');
  } finally { done(); }
});

test('intake: goal close refuses while items are open and prints a receipt once all are done', () => {
  const { store, done } = fresh('goal-close');
  try {
    const res = submitPlan(store, plan(), 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    approvePlan(store, res.plan.id, res.sha256, 'test');

    // Refusal lists every open item with its state.
    assert.throws(() => closeGoal(store, 'alpha', 'g1', 'test'), (/** @type {any} */ e) => {
      assert.equal(e.code, 'foreman-goal-open');
      assert.ok(e.details.some((/** @type {string} */ d) => d.includes('alpha-0001') && d.includes('ready')));
      assert.ok(e.details.some((/** @type {string} */ d) => d.includes('alpha-0002') && d.includes('blocked')));
      return true;
    });

    // Drive the first item to done; the dependent unblocks automatically.
    store.transition('alpha-0001', 'running', { actor: 'test' });
    store.transition('alpha-0001', 'verifying', { actor: 'test' });
    store.event('item-needs-review', { item: 'alpha-0001', actor: 'test', data: { snapshot_sha: 'a'.repeat(40) } });
    store.transition('alpha-0001', 'done', { actor: 'test' });
    assert.equal(store.getItem('alpha-0002').state, 'ready', 'done dependency unblocks the dependent');

    // Still refused while the second item is open.
    assert.throws(
      () => closeGoal(store, 'alpha', 'g1', 'test'),
      (/** @type {any} */ e) => e.code === 'foreman-goal-open' && e.details.join(' ').includes('alpha-0002'),
    );

    // Archive the second item; now the goal can close with a full receipt.
    store.transition('alpha-0002', 'archived', { actor: 'test' });
    const receipt = closeGoal(store, 'alpha', 'g1', 'test');
    assert.equal(receipt.status, 'met');
    assert.equal(receipt.goal, 'g1');
    assert.equal(receipt.project, 'alpha');
    assert.equal(receipt.items.length, 2);
    const r1 = receipt.items.find((/** @type {any} */ i) => i.id === 'alpha-0001');
    assert.equal(r1.state, 'done');
    assert.equal(r1.snapshot_sha, 'a'.repeat(40));
    assert.equal(r1.acceptance.length, 1);
    assert.equal(r1.acceptance[0].kind, 'command');
    assert.deepEqual(r1.checks, []);
    const r2 = receipt.items.find((/** @type {any} */ i) => i.id === 'alpha-0002');
    assert.equal(r2.state, 'archived');
    assert.equal(r2.snapshot_sha, null);
    assert.equal(store.listGoals('alpha').find((g) => g.id === 'g1').status, 'met');
  } finally { done(); }
});

test('intake: out_of_scope is validated, stored on the item, and reaches handoff and review prompt', () => {
  const { store, done } = fresh('oos');
  try {
    // Bounds: must be an array of at most 20 trimmed non-empty strings of at most 200 chars.
    const rawItem = (over = {}) => ({ project: 'alpha', ...baseItem(over) });
    assert.equal(validateItem(rawItem({ out_of_scope: 'nope' })).ok, false);
    assert.equal(validateItem(rawItem({ out_of_scope: Array(21).fill('x') })).ok, false);
    assert.equal(validateItem(rawItem({ out_of_scope: ['x'.repeat(201)] })).ok, false);
    assert.equal(validateItem(rawItem({ out_of_scope: ['   '] })).ok, false);
    const ok = validateItem(rawItem({ out_of_scope: ['docs only', '  docs only  ', 'perf notes'] }));
    assert.equal(ok.ok, true, ok.errors?.join('\n'));
    assert.deepEqual(ok.item.out_of_scope, ['docs only', 'perf notes'], 'trimmed and deduplicated');

    // Persisted both as a column and inside the spec.
    const res = submitPlan(store, {
      project: 'alpha',
      goal: { id: 'g1', text: 'Ship the intake' },
      items: [{ id: 'a', ...baseItem({ out_of_scope: ['docs only', 'perf notes'] }) }],
    }, 'test');
    const item = store.getItem(res.mapping.a);
    assert.deepEqual(item.out_of_scope, ['docs only', 'perf notes']);
    assert.deepEqual(item.spec.out_of_scope, ['docs only', 'perf notes']);

    // Worker handoff carries the list as follow-up-only.
    const handoff = workerHandoffText(item, null, []);
    assert.match(handoff, /Out of scope for this item/);
    assert.match(handoff, /- docs only/);
    assert.match(handoff, /- perf notes/);
    assert.match(handoff, /follow-up only/);

    // Reviewer packet carries the list and the follow-up rule.
    const packet = buildReviewPacket({
      nonce: 'n1',
      snapshot: 'a'.repeat(40),
      baseline: 'b'.repeat(40),
      handoff: item.spec.handoff,
      allowlist: item.spec.allowlist,
      rubrics: ['r1'],
      acceptance: 'ok',
      successfulCheckIds: [],
      riskLenses: ['tests'],
      outOfScope: item.spec.out_of_scope,
    });
    assert.match(packet, /OUT OF SCOPE/);
    assert.match(packet, /docs only/);
    assert.match(packet, /perf notes/);
    assert.match(packet, /Out-of-scope findings are follow-ups/);
  } finally { done(); }
});

test('cli: enqueue --plan, plan list/approve with sha, and goal close refusal', async () => {
  const root = tempDir('cli-plan');
  const env = { ...process.env, ORCH_STATE_ROOT: path.join(root, 'state') };
  try {
    const repo = gitRepo(path.join(root, 'repo'));
    const added = await orch(['foreman', 'project', 'add', '--id', 'alpha', '--repo', repo, '--json'], env);
    assert.equal(added.code, 0, added.stdout + added.stderr);

    const file = path.join(root, 'plan.json');
    fs.writeFileSync(file, JSON.stringify(plan()));
    const submitted = await orch(['enqueue', '--plan', file, '--json', '--by', 'cli'], env);
    assert.equal(submitted.code, 0, submitted.stdout + submitted.stderr);
    const sub = JSON.parse(submitted.stdout);
    assert.equal(sub.plan.id, 'alpha-plan-0001');
    assert.equal(sub.plan.state, 'proposed');
    assert.deepEqual(sub.mapping, { a: 'alpha-0001', b: 'alpha-0002' });
    assert.match(sub.sha256, /^[a-f0-9]{64}$/);

    // A bad plan file exits 2 with every error and inserts nothing.
    const badFile = path.join(root, 'bad.json');
    fs.writeFileSync(badFile, JSON.stringify(plan({ items: [{ id: 'a', ...baseItem(), depends_on: ['ghost'] }] })));
    const bad = await orch(['enqueue', '--plan', badFile, '--json'], env);
    assert.equal(bad.code, 2);
    assert.match(JSON.parse(bad.stdout).errors.join('\n'), /unknown dependency/);
    const listed = JSON.parse((await orch(['foreman', 'items', '--json'], env)).stdout);
    assert.equal(listed.items.length, 2, 'only the good plan inserted items');

    const plans = JSON.parse((await orch(['foreman', 'plan', 'list', '--project', 'alpha', '--json'], env)).stdout);
    assert.equal(plans.plans.length, 1);
    assert.equal(plans.plans[0].sha256, sub.sha256);

    // Wrong sha is refused; the right sha approves.
    const wrong = await orch(['foreman', 'plan', 'approve', 'alpha-plan-0001', '--sha', '0'.repeat(64), '--json'], env);
    assert.notEqual(wrong.code, 0);
    assert.match(wrong.stderr + wrong.stdout, /sha256 mismatch/);
    const goal = await orch(['foreman', 'goal', 'approve', 'g1', '--project', 'alpha', '--json'], env);
    assert.equal(goal.code, 0, goal.stdout + goal.stderr);
    const ok = await orch(['foreman', 'plan', 'approve', 'alpha-plan-0001', '--sha', sub.sha256, '--json'], env);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.equal(JSON.parse(ok.stdout).state, 'approved');

    // Goal close is refused while items are open, listing them.
    const closed = await orch(['foreman', 'goal', 'close', 'g1', '--project', 'alpha', '--json'], env);
    assert.equal(closed.code, 2);
    const refusal = JSON.parse(closed.stdout);
    assert.equal(refusal.refused, true);
    assert.match(refusal.errors.join('\n'), /alpha-0001/);
    assert.match(refusal.errors.join('\n'), /alpha-0002/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cli: foreman plan abandon returns the abandoned plan; refused with foreman-delivery-in-flight while a delivery is preparing', async () => {
  const root = tempDir('cli-plan-abandon');
  const stateRoot = path.join(root, 'state');
  const env = { ...process.env, ORCH_STATE_ROOT: stateRoot };
  try {
    const repo = gitRepo(path.join(root, 'repo'));
    const added = await orch(['foreman', 'project', 'add', '--id', 'alpha', '--repo', repo, '--json'], env);
    assert.equal(added.code, 0, added.stdout + added.stderr);
    const file = path.join(root, 'plan.json');
    fs.writeFileSync(file, JSON.stringify(plan()));
    const submitted = await orch(['enqueue', '--plan', file, '--json', '--by', 'cli'], env);
    assert.equal(submitted.code, 0, submitted.stdout + submitted.stderr);
    const sub = JSON.parse(submitted.stdout);
    const goal = await orch(['foreman', 'goal', 'approve', 'g1', '--project', 'alpha', '--json'], env);
    assert.equal(goal.code, 0, goal.stdout + goal.stderr);
    const approved = await orch(['foreman', 'plan', 'approve', sub.plan.id, '--sha', sub.sha256, '--json'], env);
    assert.equal(approved.code, 0, approved.stdout + approved.stderr);

    // A preparing delivery refuses the abandonment and reports its error code.
    const seed = Store.open(stateRoot);
    const row = seed.beginDelivery({ plan: sub.plan.id, kind: 'plan-branch', actor: 'test' });
    seed.close();
    const refused = await orch(['foreman', 'plan', 'abandon', sub.plan.id, '--reason', 'not wanted', '--json'], env);
    assert.equal(refused.code, 2, refused.stdout + refused.stderr);
    const refusal = JSON.parse(refused.stdout);
    assert.equal(refusal.refused, true);
    assert.equal(refusal.code, 'foreman-delivery-in-flight');

    // Once the delivery is resolved, the abandonment succeeds and returns the failed plan.
    const seed2 = Store.open(stateRoot);
    seed2.finishDelivery(row.id, 'abandoned', null, 'test');
    seed2.close();
    const ok = await orch(['foreman', 'plan', 'abandon', sub.plan.id, '--reason', 'not wanted', '--json'], env);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    const abandoned = JSON.parse(ok.stdout);
    assert.equal(abandoned.id, sub.plan.id);
    assert.equal(abandoned.state, 'failed');

    // A failed plan is not live: a second abandonment is refused with its code.
    const again = await orch(['foreman', 'plan', 'abandon', sub.plan.id, '--json'], env);
    assert.equal(again.code, 2, again.stdout + again.stderr);
    assert.equal(JSON.parse(again.stdout).code, 'foreman-plan-state');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cli: foreman plan abandon --force abandons a preparing delivery and fails the plan', async () => {
  const root = tempDir('cli-plan-abandon-force');
  const stateRoot = path.join(root, 'state');
  const env = { ...process.env, ORCH_STATE_ROOT: stateRoot };
  try {
    const repo = gitRepo(path.join(root, 'repo'));
    const added = await orch(['foreman', 'project', 'add', '--id', 'alpha', '--repo', repo, '--json'], env);
    assert.equal(added.code, 0, added.stdout + added.stderr);
    const file = path.join(root, 'plan.json');
    fs.writeFileSync(file, JSON.stringify(plan()));
    const submitted = await orch(['enqueue', '--plan', file, '--json', '--by', 'cli'], env);
    assert.equal(submitted.code, 0, submitted.stdout + submitted.stderr);
    const sub = JSON.parse(submitted.stdout);
    const goal = await orch(['foreman', 'goal', 'approve', 'g1', '--project', 'alpha', '--json'], env);
    assert.equal(goal.code, 0, goal.stdout + goal.stderr);
    const approved = await orch(['foreman', 'plan', 'approve', sub.plan.id, '--sha', sub.sha256, '--json'], env);
    assert.equal(approved.code, 0, approved.stdout + approved.stderr);

    const seed = Store.open(stateRoot);
    const row = seed.beginDelivery({ plan: sub.plan.id, kind: 'plan-branch', actor: 'test' });
    seed.close();
    // Without --force the abandonment is refused with foreman-delivery-in-flight.
    const refused = await orch(['foreman', 'plan', 'abandon', sub.plan.id, '--json'], env);
    assert.equal(refused.code, 2, refused.stdout + refused.stderr);
    assert.equal(JSON.parse(refused.stdout).code, 'foreman-delivery-in-flight');
    // With --force it succeeds: the plan is failed and the preparing delivery is abandoned.
    const ok = await orch(['foreman', 'plan', 'abandon', sub.plan.id, '--reason', 'not wanted', '--force', '--json'], env);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    const abandoned = JSON.parse(ok.stdout);
    assert.equal(abandoned.id, sub.plan.id);
    assert.equal(abandoned.state, 'failed');
    const seed2 = Store.open(stateRoot);
    const delivery = seed2.getDelivery(row.id);
    assert.equal(delivery.state, 'abandoned');
    assert.deepEqual(delivery.data, { reason: 'plan abandoned by the operator with the delivery in flight', forced: true });
    const ev = seed2.events().filter((e) => e.kind === 'plan-abandoned').at(-1);
    assert.equal(ev.data.forced, true);
    assert.deepEqual(ev.data.deliveries, [row.id]);
    seed2.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mcp: foreman_plan_submit submits a plan and refuses an invalid one atomically', async () => {
  const root = tempDir('mcp-plan');
  const stateRoot = path.join(root, 'state');
  try {
    const repo = gitRepo(path.join(root, 'repo'));
    const seed = Store.open(stateRoot);
    addProject(seed, { id: 'alpha', repo }, 'test');
    seed.close();

    const ok = await callTool('foreman_plan_submit', { plan: JSON.stringify(plan()), by: 'mcp' }, { stateRoot });
    assert.notEqual(ok.isError, true, JSON.stringify(ok));
    assert.equal(ok.structuredContent.exit_code, 0, JSON.stringify(ok));
    assert.equal(ok.structuredContent.output.plan.id, 'alpha-plan-0001');
    assert.deepEqual(ok.structuredContent.output.mapping, { a: 'alpha-0001', b: 'alpha-0002' });
    assert.match(ok.structuredContent.output.sha256, /^[a-f0-9]{64}$/);

    const bad = await callTool('foreman_plan_submit', {
      plan: JSON.stringify(plan({ items: [{ id: 'a', ...baseItem(), depends_on: ['ghost'] }] })),
      by: 'mcp',
    }, { stateRoot });
    assert.equal(bad.structuredContent.exit_code, 2);
    assert.equal(bad.structuredContent.output.refused, true);
    assert.match(bad.structuredContent.output.errors.join('\n'), /unknown dependency/);

    const store = Store.open(stateRoot);
    assert.equal(store.listItems({}).length, 2, 'the refused plan inserted nothing');
    assert.equal(store.listPlans({}).length, 1);
    store.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('goal text revision supersedes approved plans, met is exclusive to closeGoal, and goalProgress counts beyond 500 items', () => {
  const { store, done } = fresh('cubic-hardening');
  try {
    const sub = submitPlan(store, plan(), 'actor');
    store.setGoalStatus('alpha', 'g1', 'approved', 'actor');
    approvePlan(store, sub.plan.id, sub.sha256, 'actor');
    assert.equal(store.pickNext()?.id, sub.mapping.a);

    // Changing approved goal text resets the goal to proposed and supersedes approved plans.
    const revised = store.setGoalStatus('alpha', 'g1', 'approved', 'actor', 'Revised goal text');
    assert.equal(revised.status, 'proposed');
    assert.equal(store.getPlan(sub.plan.id)?.state, 'superseded');

    // Re-approving the revised goal does not dispatch items tied to the superseded plan.
    store.setGoalStatus('alpha', 'g1', 'approved', 'actor');
    assert.equal(store.pickNext(), null);

    // Direct met transition via setGoalStatus is rejected; only closeGoal may mark met.
    assert.throws(
      () => store.setGoalStatus('alpha', 'g1', 'met', 'actor'),
      (err) => /** @type {any} */ (err)?.code === 'foreman-bad-goal',
    );

    // goalProgress counts all items past the 500-item default listItems pagination limit.
    store.ensureGoal('alpha', 'g-tail', 'actor', 'Tail goal');
    const now = new Date().toISOString();
    const spec = JSON.stringify({ allowlist: ['a.mjs'], acceptance: [{ kind: 'command', argv: ['node', '--version'] }], context_budget: 0, handoff: 'h' });
    store.tx(() => {
      for (let seq = 10; seq < 515; seq += 1) {
        const goalRef = seq >= 513 ? 'g-tail' : 'g1';
        const state = seq === 513 ? 'done' : 'ready';
        store.q(
          `INSERT INTO items(id, project, seq, title, domain, goal_ref, priority, latency, size, capability, review, spec_json, state, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ).run(`alpha-${String(seq).padStart(4, '0')}`, 'alpha', seq, `item ${seq}`, 'general', goalRef, 1, 'normal', 'S', 'code', 'none', spec, state, now, now);
      }
    });
    assert.equal(store.listItems({ project: 'alpha' }).length, 500);
    assert.deepEqual(store.goalProgress().get('alpha/g-tail'), { done: 1, total: 2 });
  } finally {
    done();
  }
});

test('intake hardening: equivalent allowlists, replacement dep refusal, standalone overlap, and proposed plan text invalidation', () => {
  const { store, done } = fresh('cr-hardening');
  try {
    // 1. Equivalent ./allowlist paths are treated as overlapping.
    badPlan(store, plan({ items: [
      { id: 'a', ...baseItem({ allowlist: ['src/file.js'] }) },
      { id: 'b', ...baseItem({ allowlist: ['./src/file.js'] }) },
    ] }));

    // 2. Changing goal text while plan is still proposed supersedes it so it cannot be approved later.
    const prop = submitPlan(store, plan(), 'actor');
    store.setGoalStatus('alpha', 'g1', 'proposed', 'actor', 'Revised goal before approval');
    assert.equal(store.getPlan(prop.plan.id)?.state, 'superseded');
    assert.throws(() => approvePlan(store, prop.plan.id, prop.sha256, 'actor'), /superseded/);

    // 3. Replacement plan cannot depend on an unfinished item from the approved plan it supersedes.
    const cur = submitPlan(store, { ...plan(), goal: { id: 'g1', text: 'Current goal' } }, 'actor');
    store.setGoalStatus('alpha', 'g1', 'approved', 'actor');
    approvePlan(store, cur.plan.id, cur.sha256, 'actor');
    assert.throws(
      () => submitPlan(store, {
        project: 'alpha',
        goal: { id: 'g1', text: 'Current goal' },
        items: [{ id: 'next', ...baseItem({ allowlist: ['c.mjs'], depends_on: [cur.mapping.a] }) }],
      }, 'actor'),
      (/** @type {any} */ e) => e.code === 'foreman-bad-plan' && /superseded plan/.test(e.details.join('\n')),
    );
    assert.equal(store.getPlan(cur.plan.id)?.state, 'approved');

    // 4. Standalone ready items under the same goal remain in overlap checks unless ordered.
    store.ensureGoal('alpha', 'g-solo', 'actor', 'Solo goal');
    store.setGoalStatus('alpha', 'g-solo', 'approved', 'actor');
    const solo = enqueue(store, { project: 'alpha', goal_ref: 'g-solo', title: 'Standalone', ...baseItem({ allowlist: ['solo.mjs'] }) }, 'actor');
    assert.throws(
      () => submitPlan(store, {
        project: 'alpha',
        goal: { id: 'g-solo', text: 'Solo goal' },
        items: [{ id: 'p1', ...baseItem({ goal_ref: 'g-solo', allowlist: ['./solo.mjs'] }) }],
      }, 'actor'),
      (/** @type {any} */ e) => e.code === 'foreman-bad-plan' && new RegExp(`overlaps open item ${solo.id}`).test(e.details.join('\n')),
    );

    // 5. Interior '.' and root '.'/'./' allowlists overlap; conflicting item goal_ref and archived deps are refused.
    badPlan(store, plan({ items: [
      { id: 'a', ...baseItem({ allowlist: ['src/file.js'] }) },
      { id: 'b', ...baseItem({ allowlist: ['src/./file.js'] }) },
    ] }));
    badPlan(store, plan({ items: [
      { id: 'a', ...baseItem({ allowlist: ['.'] }) },
      { id: 'b', ...baseItem({ allowlist: ['src/file.js'] }) },
    ] }));
    badPlan(store, plan({ items: [
      { id: 'a', ...baseItem({ allowlist: ['./'] }) },
      { id: 'b', ...baseItem({ allowlist: ['src/file.js'] }) },
    ] }));
    badPlan(store, plan({ items: [{ id: 'a', ...baseItem({ goal_ref: 'other-goal' }) }] }));
    store.transition(solo.id, 'archived', { actor: 'actor' });
    badPlan(store, plan({ items: [{ id: 'a', ...baseItem({ depends_on: [solo.id] }) }] }));

    // 6. Changing goal text on replacement batch supersedes proposed plans; updateItem invalidates proposed sha.
    const propBatch = submitPlan(store, { project: 'alpha', goal: { id: 'g-prop', text: 'Original' }, items: [{ id: 'a', ...baseItem({ allowlist: ['prop.mjs'] }) }] }, 'actor');
    const nextBatch = submitPlan(store, { project: 'alpha', goal: { id: 'g-prop', text: 'Updated' }, items: [{ id: 'a', ...baseItem({ allowlist: ['prop.mjs'] }) }] }, 'actor');
    assert.equal(store.getPlan(propBatch.plan.id)?.state, 'superseded');
    store.updateItem(nextBatch.mapping.a, { priority: 'P1' }, 'actor');
    assert.equal(store.getPlan(nextBatch.plan.id)?.state, 'superseded');
    assert.throws(() => approvePlan(store, nextBatch.plan.id, nextBatch.sha256, 'actor'), /superseded/);

    // 7. New work cannot attach to an already met goal.
    closeGoal(store, 'alpha', 'g-solo', 'actor');
    assert.throws(
      () => enqueue(store, { project: 'alpha', goal_ref: 'g-solo', title: 'After met', ...baseItem({ allowlist: ['after.mjs'] }) }, 'actor'),
      (/** @type {any} */ e) => e.code === 'foreman-goal-met',
    );
    assert.throws(
      () => submitPlan(store, { project: 'alpha', goal: { id: 'g-solo', text: 'Solo goal' }, items: [{ id: 'a', ...baseItem({ allowlist: ['after2.mjs'] }) }] }, 'actor'),
      (/** @type {any} */ e) => e.code === 'foreman-goal-met',
    );
  } finally {
    done();
  }
});

test('intake: a replacement plan ignores an approved plan\'s items of its own goal but counts items of any other live plan', () => {
  const { store, done } = fresh('live-plan-overlap');
  try {
    // An approved plan for g1 with one open item.
    const first = submitPlan(store, { ...plan(), goal: { id: 'g1', text: 'First' } }, 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    approvePlan(store, first.plan.id, first.sha256, 'test');
    // A replacement plan for the same goal may overlap the approved plan's item: the
    // replacement supersedes that plan, so its items are not dispatchable any more.
    const replacement = submitPlan(store, { ...plan(), goal: { id: 'g1', text: 'First' } }, 'test');
    assert.equal(replacement.plan.state, 'proposed');
    assert.equal(store.getPlan(first.plan.id).state, 'superseded');
    // A same-goal plan that is being delivered (integrating) is not superseded by a
    // replacement: the replacement is refused until the delivering plan is abandoned.
    // The replacement is valid (its allowlists do not overlap the delivering plan's open
    // items), so validation passes and the delivery guard refuses it.
    approvePlan(store, replacement.plan.id, replacement.sha256, 'test');
    store.q('UPDATE plans SET state = ? WHERE id = ?').run('integrating', replacement.plan.id);
    assert.throws(
      () => submitPlan(store, {
        ...plan(),
        goal: { id: 'g1', text: 'First' },
        items: [
          { id: 'a', ...baseItem({ allowlist: ['rep-a.mjs'] }) },
          { id: 'b', ...baseItem({ title: 'Do another thing', allowlist: ['rep-b.mjs'], depends_on: ['a'] }) },
        ],
      }, 'test'),
      (/** @type {any} */ e) => e.code === 'foreman-plan-delivering' && e.message.includes(replacement.plan.id) && /abandon/.test(e.message),
    );
    // An integrating plan's item under another goal is dispatchable: overlap must be ordered.
    const other = submitPlan(store, { project: 'alpha', goal: { id: 'g2', text: 'Second' }, items: [{ id: 'a', ...baseItem({ allowlist: ['z.mjs'] }) }] }, 'test');
    store.setGoalStatus('alpha', 'g2', 'approved', 'test');
    approvePlan(store, other.plan.id, other.sha256, 'test');
    store.q('UPDATE plans SET state = ? WHERE id = ?').run('integrating', other.plan.id);
    assert.throws(
      () => submitPlan(store, { project: 'alpha', goal: { id: 'g3', text: 'Third' }, items: [{ id: 'x', ...baseItem({ allowlist: ['z.mjs'] }) }] }, 'test'),
      (/** @type {any} */ e) => e.code === 'foreman-bad-plan' && /overlaps open item/.test(e.details.join('\n')),
    );
  } finally {
    done();
  }
});

test('intake: a malformed replacement of a delivering goal reports the schema errors, not the delivery refusal', () => {
  const { store, done } = fresh('malformed-vs-delivering');
  try {
    const first = submitPlan(store, plan(), 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    approvePlan(store, first.plan.id, first.sha256, 'test');
    store.q('UPDATE plans SET state = ? WHERE id = ?').run('integrating', first.plan.id);
    // The submission is malformed (unknown dependency), so validation fails before the
    // delivery guard runs: the error is foreman-bad-plan, not foreman-plan-delivering.
    assert.throws(
      () => submitPlan(store, {
        ...plan(),
        goal: { id: 'g1', text: 'Ship the intake' },
        items: [{ id: 'a', ...baseItem({ depends_on: ['nope'] }) }],
      }, 'test'),
      (/** @type {any} */ e) => e.code === 'foreman-bad-plan' && /unknown dependency/.test(e.details.join('\n')),
    );
    assert.equal(store.listPlans({}).length, 1, 'the malformed submission inserted nothing');
  } finally {
    done();
  }
});
