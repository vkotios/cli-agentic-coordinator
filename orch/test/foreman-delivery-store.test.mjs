// Foreman L1: plan delivery storage foundations. Schema v8 (plan delivery states, the
// deliveries table), the integration-pending/integrated item states, live plan dispatch,
// and the delivery settings patch. No behaviour change for existing items.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { TEST_ROOT } from './helpers.mjs';
import { Store, SCHEMA_VERSION } from '../src/foreman/store.mjs';
import { TRANSITIONS, STATES, LIVE_PLAN_STATES, isLivePlanState, DELIVERY_EVENT_KINDS } from '../src/foreman/schema.mjs';
import { addProject, submitPlan, approvePlan } from '../src/foreman/api.mjs';
import { enqueueLegacyFixture, fixtureTask } from './foreman-fixtures.mjs';
import { DEFAULT_SETTINGS, readSettings, saveSettings, validateDeliverySettings, deliveryFor, isDeliveryRemote } from '../src/foreman/settings.mjs';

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

const good = (over = {}) => ({
  project: 'alpha',
  title: 'Add a parser test',
  goal_ref: 'g1',
  handoff: 'TASK: add a test\nFILES YOU MAY EDIT: test/parser.test.mjs',
  allowlist: ['test/parser.test.mjs'],
  acceptance: [{ kind: 'command', argv: ['node', '--test', 'test/parser.test.mjs'] }],
  ...over,
});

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

const code = (name) => (/** @type {any} */ e) => e.code === name;

test('delivery storage: upgrade from v7 preserves plans and items and adds the delivery schema', () => {
  const { root, store } = fresh('delivery-upgrade');
  store.close();
  const raw = new DatabaseSync(path.join(root, 'foreman', 'foreman.db'));
  raw.exec(`
    DROP TABLE deliveries;
    DROP TABLE plans;
    CREATE TABLE plans(
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL REFERENCES projects(id),
      goal TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('proposed','approved','superseded')),
      actor TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE INDEX plans_project_goal ON plans(project, goal, state);
    PRAGMA user_version = 7;
  `);
  const at = '2026-11-01T00:00:00.000Z';
  const planRows = [
    ['alpha-plan-0001', 'alpha', 'g1', 'a'.repeat(64), 'proposed', 'test', at],
    ['alpha-plan-0002', 'alpha', 'g1', 'b'.repeat(64), 'approved', 'test', at],
    ['alpha-plan-0003', 'alpha', 'g1', 'c'.repeat(64), 'superseded', 'test', at],
  ];
  for (const row of planRows) raw.prepare('INSERT INTO plans(id, project, goal, sha256, state, actor, at) VALUES (?,?,?,?,?,?,?)').run(...row);
  const oldStates = ['ready', 'blocked', 'running', 'verifying', 'reviewing', 'awaiting-validation', 'needs-review', 'parked', 'done', 'archived'];
  const spec = JSON.stringify({ allowlist: ['a.mjs'], acceptance: [{ kind: 'command', argv: ['node', '--version'] }], context_budget: 1000, handoff: 'h' });
  oldStates.forEach((state, i) => {
    raw.prepare(`INSERT INTO items(id, project, seq, title, domain, goal_ref, priority, latency, size, capability, review, spec_json, state, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(`alpha-${String(i + 1).padStart(4, '0')}`, 'alpha', i + 1, `item ${i + 1}`, 'code', null, 'P2', 'whenever', 'S', null, 'full', spec, state, at, at);
  });
  raw.close();
  const dump = (/** @type {any} */ s) => ({
    version: s.db.prepare('PRAGMA user_version').get().user_version,
    plans: s.q('SELECT * FROM plans ORDER BY id').all(),
    items: s.q('SELECT * FROM items ORDER BY id').all(),
    plansSql: s.q("SELECT sql FROM sqlite_master WHERE name = 'plans'").get().sql,
    indexSql: s.q("SELECT sql FROM sqlite_master WHERE name = 'plans_project_goal'").get()?.sql ?? null,
    deliveriesSql: s.q("SELECT sql FROM sqlite_master WHERE name = 'deliveries'").get()?.sql ?? null,
  });
  const upgraded = Store.open(root);
  try {
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    // Every plan row keeps id, project, goal, sha256, state, actor and at.
    assert.deepEqual(upgraded.q('SELECT id, project, goal, sha256, state, actor, at FROM plans ORDER BY id').all().map((r) => ({ ...r })),
      planRows.map((r) => ({ id: r[0], project: r[1], goal: r[2], sha256: r[3], state: r[4], actor: r[5], at: r[6] })));
    // Every item row is intact.
    assert.deepEqual(upgraded.q('SELECT state FROM items ORDER BY id').all().map((r) => r.state), oldStates);
    // The new columns are present and NULL on old rows.
    const cols = upgraded.q('PRAGMA table_info(plans)').all().map((c) => c.name);
    for (const col of ['branch', 'base', 'base_sha', 'pr_number', 'head_sha', 'updated_at']) assert.ok(cols.includes(col), col);
    for (const row of upgraded.q('SELECT * FROM plans ORDER BY id').all()) {
      for (const col of ['branch', 'base', 'base_sha', 'pr_number', 'head_sha', 'updated_at']) assert.equal(row[col], null, col);
    }
    // The new CHECK accepts the five new plan states.
    for (const state of ['integrating', 'plan-review', 'pr-open', 'merged', 'failed']) {
      upgraded.q('UPDATE plans SET state = ? WHERE id = ?').run(state, 'alpha-plan-0003');
      assert.equal(upgraded.q('SELECT state FROM plans WHERE id = ?').get('alpha-plan-0003').state, state);
    }
    upgraded.q("UPDATE plans SET state = 'superseded' WHERE id = 'alpha-plan-0003'").run();
    // The index is recreated and the deliveries table is present.
    assert.ok(upgraded.q("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'plans_project_goal'").get());
    assert.ok(upgraded.q("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deliveries'").get());
    // Reopening changes nothing; a v7 stamp on an already-migrated plans table rebuilds nothing.
    const before = dump(upgraded);
    upgraded.close();
    const again = Store.open(root);
    assert.deepEqual(dump(again), before);
    again.close();
    const stamp = new DatabaseSync(path.join(root, 'foreman', 'foreman.db'));
    stamp.exec('PRAGMA user_version = 7');
    stamp.close();
    const rerun = Store.open(root);
    assert.deepEqual(dump(rerun), before);
    rerun.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('delivery storage: a v7 plans table with populated delivery columns keeps them through the rebuild', () => {
  const { root, store } = fresh('delivery-upgrade-columns');
  store.close();
  const raw = new DatabaseSync(path.join(root, 'foreman', 'foreman.db'));
  raw.exec(`
    DROP TABLE deliveries;
    DROP TABLE plans;
    CREATE TABLE plans(
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL REFERENCES projects(id),
      goal TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('proposed','approved','superseded')),
      actor TEXT NOT NULL,
      at TEXT NOT NULL,
      branch TEXT,
      base TEXT,
      base_sha TEXT,
      pr_number INTEGER,
      head_sha TEXT,
      updated_at TEXT
    );
    PRAGMA user_version = 7;
  `);
  raw.prepare('INSERT INTO plans(id, project, goal, sha256, state, actor, at, branch, base, base_sha, pr_number, head_sha, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('alpha-plan-0001', 'alpha', 'g1', 'a'.repeat(64), 'approved', 'test', '2026-11-01T00:00:00.000Z',
      'orch/alpha/g1', 'main', 'b'.repeat(40), 57, 'c'.repeat(40), '2026-11-02T00:00:00.000Z');
  raw.close();
  const upgraded = Store.open(root);
  try {
    const row = upgraded.q('SELECT * FROM plans WHERE id = ?').get('alpha-plan-0001');
    assert.equal(row.branch, 'orch/alpha/g1');
    assert.equal(row.base, 'main');
    assert.equal(row.base_sha, 'b'.repeat(40));
    assert.equal(row.pr_number, 57);
    assert.equal(row.head_sha, 'c'.repeat(40));
    assert.equal(row.updated_at, '2026-11-02T00:00:00.000Z');
    // The rebuild put the widened CHECK in place, so the new states are accepted.
    upgraded.q("UPDATE plans SET state = 'pr-open' WHERE id = 'alpha-plan-0001'").run();
    assert.equal(upgraded.q('SELECT state FROM plans WHERE id = ?').get('alpha-plan-0001').state, 'pr-open');
  } finally {
    upgraded.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('delivery storage: a plans CHECK missing any one new state is rebuilt', () => {
  const { root, store } = fresh('delivery-upgrade-partial-check');
  store.close();
  const raw = new DatabaseSync(path.join(root, 'foreman', 'foreman.db'));
  raw.exec(`
    DROP TABLE deliveries;
    DROP TABLE plans;
    CREATE TABLE plans(
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL REFERENCES projects(id),
      goal TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('proposed','approved','superseded','integrating')),
      actor TEXT NOT NULL,
      at TEXT NOT NULL
    );
    PRAGMA user_version = 7;
  `);
  raw.prepare('INSERT INTO plans(id, project, goal, sha256, state, actor, at) VALUES (?,?,?,?,?,?,?)')
    .run('alpha-plan-0001', 'alpha', 'g1', 'a'.repeat(64), 'integrating', 'test', '2026-11-01T00:00:00.000Z');
  raw.close();
  const upgraded = Store.open(root);
  try {
    assert.equal(upgraded.q('SELECT state FROM plans WHERE id = ?').get('alpha-plan-0001').state, 'integrating');
    upgraded.q("UPDATE plans SET state = 'pr-open' WHERE id = 'alpha-plan-0001'").run();
    assert.equal(upgraded.q('SELECT state FROM plans WHERE id = ?').get('alpha-plan-0001').state, 'pr-open');
  } finally {
    upgraded.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('delivery states: a dependent unblocks on integrated, not on integration-pending', () => {
  const { store, done } = fresh('delivery-deps');
  try {
    store.setGoalStatus('alpha', store.ensureGoal('alpha', 'g1', 'test').id, 'approved', 'test');
    const dep = enqueueLegacyFixture(store, good(), 'test');
    const dependent = enqueueLegacyFixture(store, good({ title: 'impl', depends_on: [dep.id] }), 'test');
    assert.equal(dependent.state, 'blocked');
    store.transition(dep.id, 'running', { actor: 'test' });
    store.transition(dep.id, 'verifying', { actor: 'test' });
    store.transition(dep.id, 'integration-pending', { actor: 'test' });
    assert.equal(store.getItem(dep.id).state, 'integration-pending');
    assert.equal(store.events({ item: dep.id }).at(-1).kind, 'item-integration-pending', 'transition emits item-<to> with no new code');
    assert.equal(store.getItem(dependent.id).state, 'blocked', 'integration-pending still blocks');
    assert.equal(store.pickNext(), null);
    // Integrating promotes the blocked dependent and writes the item-ready event.
    const eventsBefore = store.events({ item: dependent.id }).length;
    store.transition(dep.id, 'integrated', { actor: 'test' });
    assert.equal(store.events({ item: dep.id }).at(-1).kind, 'item-integrated');
    assert.equal(store.getItem(dependent.id).state, 'ready');
    const events = store.events({ item: dependent.id });
    assert.equal(events.length, eventsBefore + 1);
    assert.equal(events.at(-1).kind, 'item-ready');
    assert.equal(store.pickNext().id, dependent.id);
    // A dependent of an already integrated item is ready at insert time.
    const late = enqueueLegacyFixture(store, good({ title: 'late', depends_on: [dep.id] }), 'test');
    assert.equal(late.state, 'ready');
    // done still unblocks exactly as before.
    const other = enqueueLegacyFixture(store, good({ title: 'other' }), 'test');
    const otherDep = enqueueLegacyFixture(store, good({ title: 'other-impl', depends_on: [other.id] }), 'test');
    assert.equal(otherDep.state, 'blocked');
    store.transition(other.id, 'running', { actor: 'test' });
    store.transition(other.id, 'verifying', { actor: 'test' });
    store.transition(other.id, 'done', { actor: 'test' });
    assert.equal(store.getItem(otherDep.id).state, 'ready');
  } finally { done(); }
});

test('delivery transitions: the table gains exactly the two new states and the old rows stay literal', () => {
  assert.deepEqual(Object.keys(TRANSITIONS).sort(), [...STATES].sort());
  assert.deepEqual(TRANSITIONS.ready, ['running', 'blocked', 'parked', 'archived']);
  assert.deepEqual(TRANSITIONS.blocked, ['ready', 'parked', 'archived']);
  assert.deepEqual(TRANSITIONS.running, ['verifying', 'parked', 'ready']);
  assert.deepEqual(TRANSITIONS.verifying, ['needs-review', 'reviewing', 'done', 'parked', 'ready', 'awaiting-validation', 'integration-pending']);
  assert.deepEqual(TRANSITIONS.reviewing, ['needs-review', 'ready', 'parked', 'awaiting-validation', 'integration-pending']);
  assert.deepEqual(TRANSITIONS['awaiting-validation'], ['needs-review', 'ready', 'parked']);
  assert.deepEqual(TRANSITIONS['needs-review'], ['done', 'parked', 'ready', 'archived', 'reviewing']);
  assert.deepEqual(TRANSITIONS.parked, ['ready', 'archived', 'reviewing', 'needs-review']);
  assert.deepEqual(TRANSITIONS.done, ['archived']);
  assert.deepEqual(TRANSITIONS.archived, []);
  assert.deepEqual(TRANSITIONS['integration-pending'], ['integrated', 'ready', 'parked', 'awaiting-validation']);
  assert.deepEqual(TRANSITIONS.integrated, ['done', 'ready', 'parked', 'archived']);
  for (const [from, targets] of Object.entries(TRANSITIONS)) {
    if (['verifying', 'reviewing', 'integration-pending', 'integrated'].includes(from)) continue;
    for (const target of targets) assert.ok(!['integration-pending', 'integrated'].includes(target), `${from} -> ${target}`);
  }
  // The store refuses needs-review -> integration-pending.
  const { store, done } = fresh('delivery-transition-refusal');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    store.transition(item.id, 'running', { actor: 'test' });
    store.transition(item.id, 'verifying', { actor: 'test' });
    store.transition(item.id, 'needs-review', { actor: 'test' });
    assert.throws(() => store.transition(item.id, 'integration-pending', { actor: 'test' }), /cannot go from needs-review to integration-pending/);
    assert.equal(store.getItem(item.id).state, 'needs-review');
  } finally { done(); }
});

test('delivery plans: pickNext dispatches items of live plans only', () => {
  const { store, done } = fresh('delivery-live-plans');
  try {
    const res = submitPlan(store, plan(), 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    assert.equal(store.pickNext(), null, 'a proposed plan gates its items');
    approvePlan(store, res.plan.id, res.sha256, 'test');
    for (const state of ['approved', 'integrating', 'plan-review', 'pr-open']) {
      store.q('UPDATE plans SET state = ? WHERE id = ?').run(state, res.plan.id);
      assert.equal(store.pickNext()?.id, res.mapping.a, state);
    }
    for (const state of ['merged', 'failed', 'proposed', 'superseded']) {
      store.q('UPDATE plans SET state = ? WHERE id = ?').run(state, res.plan.id);
      assert.equal(store.pickNext(), null, state);
    }
    assert.deepEqual([...LIVE_PLAN_STATES], ['approved', 'integrating', 'plan-review', 'pr-open']);
    for (const state of ['approved', 'integrating', 'plan-review', 'pr-open']) assert.equal(isLivePlanState(state), true, state);
    for (const state of ['proposed', 'superseded', 'merged', 'failed', undefined, null]) assert.equal(isLivePlanState(state), false, String(state));
  } finally { done(); }
});

test('delivery events: the vocabulary is exact and ASCII kebab-case', () => {
  assert.deepEqual([...DELIVERY_EVENT_KINDS], ['item-integration-pending', 'item-integrated', 'integration-ci-failed', 'ci-failed', 'ci-passed',
    'pr-feedback-limit', 'plan-review', 'plan-merged', 'delivery-started', 'delivery-finished', 'plan-branch-created']);
  for (const kind of DELIVERY_EVENT_KINDS) assert.match(kind, /^[a-z0-9]+(-[a-z0-9]+)*$/);
});

test('deliveries: begin, list and finish write rows and events, and every refusal is atomic', () => {
  const { store, done } = fresh('delivery-rows');
  try {
    const res = submitPlan(store, plan(), 'test');
    const sha = 'a'.repeat(40);
    const delivery = store.beginDelivery({ plan: res.plan.id, item: res.mapping.a, kind: 'integrate', beforeSha: sha, targetSha: 'b'.repeat(40), data: { note: 'first' }, actor: 'test' });
    assert.equal(delivery.state, 'preparing');
    assert.equal(delivery.plan_id, res.plan.id);
    assert.equal(delivery.item, res.mapping.a);
    assert.equal(delivery.kind, 'integrate');
    assert.equal(delivery.before_sha, sha);
    assert.equal(delivery.target_sha, 'b'.repeat(40));
    assert.deepEqual(delivery.data, { note: 'first' });
    let started = store.events().filter((e) => e.kind === 'delivery-started');
    assert.equal(started.length, 1);
    assert.equal(started[0].item, res.mapping.a, 'the event carries the item when one is given');
    assert.deepEqual(started[0].data, { delivery: delivery.id, plan: res.plan.id, kind: 'integrate' });
    // A plan-level delivery records no item on its event.
    const planDelivery = store.beginDelivery({ plan: res.plan.id, kind: 'plan-branch', actor: 'test' });
    started = store.events().filter((e) => e.kind === 'delivery-started');
    assert.equal(started.at(-1).item, null);
    // list: ordered by id, filtered by plan and state.
    assert.equal(store.listDeliveries().length, 2);
    assert.deepEqual(store.listDeliveries().map((d) => d.id), [delivery.id, planDelivery.id]);
    assert.equal(store.listDeliveries({ plan: res.plan.id }).length, 2);
    assert.equal(store.listDeliveries({ plan: 'alpha-plan-9999' }).length, 0);
    assert.equal(store.listDeliveries({ state: 'preparing' }).length, 2);
    assert.deepEqual(store.listDeliveries({ plan: res.plan.id, state: 'preparing' }).map((d) => d.kind), ['integrate', 'plan-branch']);
    // finish: only done/failed/abandoned, only from preparing.
    const finished = store.finishDelivery(delivery.id, 'done', { result: 'moved' }, 'test');
    assert.equal(finished.state, 'done');
    assert.deepEqual(finished.data, { result: 'moved' });
    assert.equal(typeof finished.updated_at, 'string');
    const finishedEvents = store.events().filter((e) => e.kind === 'delivery-finished');
    assert.equal(finishedEvents.length, 1);
    assert.deepEqual(finishedEvents[0].data, { delivery: delivery.id, plan: res.plan.id, kind: 'integrate', from: 'preparing', to: 'done' });
    assert.equal(store.listDeliveries({ state: 'done' }).length, 1);
    assert.equal(store.listDeliveries({ state: 'preparing' }).length, 1);
    // A second finish refuses with foreman-delivery-state and changes nothing.
    assert.throws(() => store.finishDelivery(delivery.id, 'failed', null, 'test'), code('foreman-delivery-state'));
    assert.equal(store.getDelivery(delivery.id).state, 'done');
    assert.deepEqual(store.getDelivery(delivery.id).data, { result: 'moved' });
    assert.equal(store.events().filter((e) => e.kind === 'delivery-finished').length, 1);
    // finish with null data keeps the recorded data_json.
    store.finishDelivery(planDelivery.id, 'abandoned', null, 'test');
    assert.equal(store.getDelivery(planDelivery.id).state, 'abandoned');
    // Refusals carry the stated codes.
    assert.throws(() => store.beginDelivery({ plan: res.plan.id, kind: 'bogus', actor: 'test' }), code('foreman-bad-delivery'));
    assert.throws(() => store.beginDelivery({ plan: 'alpha-plan-9999', kind: 'push', actor: 'test' }), code('foreman-no-plan'));
    assert.throws(() => store.beginDelivery({ plan: res.plan.id, item: 'alpha-9999', kind: 'push', actor: 'test' }), code('foreman-no-item'));
    assert.throws(() => store.beginDelivery({ plan: res.plan.id, kind: 'push', beforeSha: 'x'.repeat(40), actor: 'test' }), code('foreman-bad-delivery'));
    assert.throws(() => store.beginDelivery({ plan: res.plan.id, kind: 'push', targetSha: 'a'.repeat(39), actor: 'test' }), code('foreman-bad-delivery'));
    assert.throws(() => store.finishDelivery(delivery.id, 'preparing', null, 'test'), code('foreman-bad-delivery'));
    assert.throws(() => store.finishDelivery(9999, 'done', null, 'test'), code('foreman-no-delivery'));
    // Every failed call left no row and no event.
    assert.equal(store.q('SELECT COUNT(*) AS n FROM deliveries').get().n, 2);
    assert.equal(store.events().filter((e) => e.kind === 'delivery-started').length, 2);
    assert.equal(store.events().filter((e) => e.kind === 'delivery-finished').length, 2);
  } finally { done(); }
});

test('deliveries: the actor is validated first and an item must belong to the plan', () => {
  const { store, done } = fresh('delivery-actor-item');
  try {
    const res = submitPlan(store, plan(), 'test');
    const other = submitPlan(store, { ...plan(), goal: { id: 'g2', text: 'Second' } }, 'test');
    const solo = enqueueLegacyFixture(store, good(), 'test');
    const delivery = store.beginDelivery({ plan: res.plan.id, kind: 'push', actor: 'test' });
    // A blank or non-string actor is refused before anything is written.
    for (const actor of /** @type {any[]} */ (['', '   ', null, undefined, 7])) {
      assert.throws(() => store.beginDelivery({ plan: res.plan.id, kind: 'push', actor }), code('foreman-actor'));
      assert.throws(() => store.finishDelivery(delivery.id, 'done', null, actor), code('foreman-actor'));
    }
    assert.equal(store.q('SELECT COUNT(*) AS n FROM deliveries').get().n, 1);
    assert.equal(store.events().filter((e) => e.kind === 'delivery-started').length, 1);
    assert.equal(store.events().filter((e) => e.kind === 'delivery-finished').length, 0);
    // Even inside an outer transaction that catches the error, nothing is committed.
    store.tx(() => {
      try { store.beginDelivery({ plan: res.plan.id, kind: 'push', actor: '' }); } catch { /* refused */ }
      try { store.finishDelivery(delivery.id, 'done', null, ''); } catch { /* refused */ }
    });
    assert.equal(store.q('SELECT COUNT(*) AS n FROM deliveries').get().n, 1);
    assert.equal(store.getDelivery(delivery.id).state, 'preparing');
    assert.equal(store.events().filter((e) => e.kind === 'delivery-started').length, 1);
    assert.equal(store.events().filter((e) => e.kind === 'delivery-finished').length, 0);
    // An item that is not null/undefined must exist and belong to the plan.
    assert.throws(() => store.beginDelivery({ plan: res.plan.id, item: '', kind: 'push', actor: 'test' }), code('foreman-no-item'));
    assert.throws(() => store.beginDelivery({ plan: res.plan.id, item: 'alpha-9999', kind: 'push', actor: 'test' }), code('foreman-no-item'));
    assert.throws(() => store.beginDelivery({ plan: res.plan.id, item: other.mapping.a, kind: 'push', actor: 'test' }), code('foreman-bad-delivery'));
    assert.throws(() => store.beginDelivery({ plan: res.plan.id, item: solo.id, kind: 'push', actor: 'test' }), code('foreman-bad-delivery'));
    assert.equal(store.q('SELECT COUNT(*) AS n FROM deliveries').get().n, 1);
    assert.equal(store.events().filter((e) => e.kind === 'delivery-started').length, 1);
  } finally { done(); }
});

test('deliveries: a null finish keeps the recorded data and new data replaces it', () => {
  const { store, done } = fresh('delivery-data');
  try {
    const res = submitPlan(store, plan(), 'test');
    // Begun with data, finished with null: the recorded data is preserved.
    const kept = store.beginDelivery({ plan: res.plan.id, kind: 'push', data: { note: 'keep' }, actor: 'test' });
    store.finishDelivery(kept.id, 'done', null, 'test');
    assert.equal(store.getDelivery(kept.id).state, 'done');
    assert.deepEqual(store.getDelivery(kept.id).data, { note: 'keep' });
    // Begun with data, finished with new data: the new data replaces it.
    const replaced = store.beginDelivery({ plan: res.plan.id, kind: 'push', data: { note: 'old' }, actor: 'test' });
    const finished = store.finishDelivery(replaced.id, 'failed', { error: 'boom' }, 'test');
    assert.deepEqual(finished.data, { error: 'boom' });
    assert.deepEqual(store.getDelivery(replaced.id).data, { error: 'boom' });
  } finally { done(); }
});

test('delivery transitions: every new move works through store.transition and refusals name the from state', () => {
  const { store, done } = fresh('delivery-transition-moves');
  try {
    store.setGoalStatus('alpha', store.ensureGoal('alpha', 'g1', 'test').id, 'approved', 'test');
    const item = enqueueLegacyFixture(store, good(), 'test');
    const setRaw = (state) => store.q('UPDATE items SET state = ? WHERE id = ?').run(state, item.id);
    // reviewing -> integration-pending.
    setRaw('reviewing');
    assert.equal(store.transition(item.id, 'integration-pending', { actor: 'test' }).state, 'integration-pending');
    // integration-pending -> integrated, ready, parked, awaiting-validation.
    setRaw('integration-pending');
    assert.equal(store.transition(item.id, 'integrated', { actor: 'test' }).state, 'integrated');
    setRaw('integration-pending');
    assert.equal(store.transition(item.id, 'ready', { actor: 'test' }).state, 'ready');
    setRaw('integration-pending');
    assert.equal(store.transition(item.id, 'parked', { actor: 'test', parkTag: 'operator' }).state, 'parked');
    setRaw('integration-pending');
    assert.equal(store.transition(item.id, 'awaiting-validation', { actor: 'test' }).state, 'awaiting-validation');
    // integrated -> done, ready, parked, archived.
    setRaw('integrated');
    assert.equal(store.transition(item.id, 'done', { actor: 'test' }).state, 'done');
    setRaw('integrated');
    assert.equal(store.transition(item.id, 'ready', { actor: 'test' }).state, 'ready');
    setRaw('integrated');
    assert.equal(store.transition(item.id, 'parked', { actor: 'test', parkTag: 'operator' }).state, 'parked');
    setRaw('integrated');
    assert.equal(store.transition(item.id, 'archived', { actor: 'test' }).state, 'archived');
    // Refusals name the from state.
    setRaw('ready');
    assert.throws(() => store.transition(item.id, 'integrated', { actor: 'test' }), /cannot go from ready to integrated/);
    assert.throws(() => store.transition(item.id, 'integration-pending', { actor: 'test' }), /cannot go from ready to integration-pending/);
    setRaw('running');
    assert.throws(() => store.transition(item.id, 'integration-pending', { actor: 'test' }), /cannot go from running to integration-pending/);
    setRaw('integration-pending');
    assert.throws(() => store.transition(item.id, 'done', { actor: 'test' }), /cannot go from integration-pending to done/);
    assert.throws(() => store.transition(item.id, 'archived', { actor: 'test' }), /cannot go from integration-pending to archived/);
    setRaw('integrated');
    assert.throws(() => store.transition(item.id, 'needs-review', { actor: 'test' }), /cannot go from integrated to needs-review/);
  } finally { done(); }
});

test('delivery settings: patches validate, merge and never wipe unmentioned keys', () => {
  const { store, done } = fresh('delivery-settings');
  try {
    // Defaults: delivery is off, so deliveryFor is null for every project.
    let settings = readSettings(store);
    assert.deepEqual(settings.delivery, DEFAULT_SETTINGS.delivery);
    assert.equal(deliveryFor(settings, 'alpha'), null);
    // A partial patch merges without wiping the keys it does not mention.
    saveSettings(store, { delivery: { remote: 'upstream' } }, 'test');
    settings = readSettings(store);
    assert.equal(settings.delivery.remote, 'upstream');
    assert.equal(settings.delivery.enabled, false);
    assert.deepEqual(settings.delivery.reviewAgents, ['coderabbitai[bot]', 'cubic-dev-ai[bot]']);
    assert.deepEqual(settings.delivery.projects, {});
    // readSettings never shares an array with the defaults.
    settings.delivery.reviewAgents.push('mutated[bot]');
    assert.deepEqual(DEFAULT_SETTINGS.delivery.reviewAgents, ['coderabbitai[bot]', 'cubic-dev-ai[bot]']);
    // Enabling a project turns delivery on for it; the per-project merge wins.
    saveSettings(store, { delivery: { enabled: true, projects: { alpha: { merge: 'auto' } } } }, 'test');
    settings = readSettings(store);
    assert.equal(settings.delivery.remote, 'upstream', 'the earlier patch key survives');
    const alpha = deliveryFor(settings, 'alpha');
    assert.equal(alpha.merge, 'auto');
    assert.equal(alpha.remote, 'upstream');
    assert.equal(alpha.draft, false);
    assert.equal(alpha.prFeedbackRounds, 3);
    assert.equal(alpha.seniorReviewFiles, 20);
    assert.deepEqual(alpha.reviewAgents, ['coderabbitai[bot]', 'cubic-dev-ai[bot]']);
    // The result is a copy: mutating it does not change the settings object it came from.
    alpha.reviewAgents.push('extra[bot]');
    assert.deepEqual(settings.delivery.reviewAgents, ['coderabbitai[bot]', 'cubic-dev-ai[bot]']);
    // Unlisted projects, disabled delivery and the prototype id are all inactive.
    assert.equal(deliveryFor(settings, 'beta'), null);
    assert.equal(deliveryFor(settings, 'constructor'), null);
    saveSettings(store, { delivery: { enabled: false } }, 'test');
    assert.equal(deliveryFor(readSettings(store), 'alpha'), null, 'listed but not enabled');
    // projects replace, so a project can be removed.
    saveSettings(store, { delivery: { enabled: true, projects: {} } }, 'test');
    assert.equal(deliveryFor(readSettings(store), 'alpha'), null);
    // reviewAgents replace, so an agent can be removed.
    saveSettings(store, { delivery: { reviewAgents: ['one[bot]'] } }, 'test');
    assert.deepEqual(readSettings(store).delivery.reviewAgents, ['one[bot]']);
    // A stored non-object delivery is tolerated by readSettings.
    store.setSetting('foreman', { delivery: 'nope' }, 'test');
    assert.deepEqual(readSettings(store).delivery, DEFAULT_SETTINGS.delivery);
  } finally { done(); }
});

test('delivery settings: every invalid patch is refused with a delivery. message', () => {
  const cases = [
    [{ surprise: true }, /delivery\.surprise/],
    [{ remote: 'bad remote' }, /delivery\.remote/],
    [{ remote: '-x' }, /delivery\.remote/],
    [{ remote: '.' }, /delivery\.remote/],
    [{ remote: '..' }, /delivery\.remote/],
    [{ remote: '.x' }, /delivery\.remote/],
    [{ enabled: 'yes' }, /delivery\.enabled/],
    [{ draft: 1 }, /delivery\.draft/],
    [{ reviewAgents: Array.from({ length: 21 }, (_, i) => `agent-${i}`) }, /delivery\.reviewAgents/],
    [{ reviewAgents: ['bad login!'] }, /delivery\.reviewAgents/],
    [{ reviewAgents: ['same[bot]', 'same[bot]'] }, /delivery\.reviewAgents/],
    [{ reviewAgents: ['Bot[bot]', 'bot[bot]'] }, /delivery\.reviewAgents/],
    [{ reviewAgents: new Array(2) }, /delivery\.reviewAgents/],
    [{ reviewAgents: [, 'a'] }, /delivery\.reviewAgents/],
    [{ prFeedbackRounds: 0 }, /delivery\.prFeedbackRounds/],
    [{ prFeedbackRounds: 11 }, /delivery\.prFeedbackRounds/],
    [{ seniorReviewFiles: 0 }, /delivery\.seniorReviewFiles/],
    [{ seniorReviewFiles: 501 }, /delivery\.seniorReviewFiles/],
    [{ merge: 'yes' }, /delivery\.merge/],
    [{ projects: null }, /delivery\.projects must be an object/],
    [{ projects: ['alpha'] }, /delivery\.projects must be an object/],
    [{ projects: 'alpha' }, /delivery\.projects must be an object/],
    [{ projects: { Bad_ID: {} } }, /delivery\.projects/],
    [{ projects: { alpha: { surprise: true } } }, /delivery\.projects\.alpha/],
    [{ projects: { alpha: null } }, /delivery\.projects\.alpha must be an object/],
    [{ projects: { alpha: 'auto' } }, /delivery\.projects\.alpha must be an object/],
    [{ projects: { alpha: { merge: 'yes' } } }, /delivery\.projects\.alpha\.merge/],
  ];
  for (const [patch, pattern] of cases) {
    assert.throws(() => validateDeliverySettings(patch), pattern, JSON.stringify(patch));
  }
  // A delivery patch that is not an object is refused.
  for (const bad of [null, ['a'], 'remote']) {
    assert.throws(() => validateDeliverySettings(bad), /delivery must be an object/);
  }
  // An own `__proto__` key (as JSON.parse produces) is an unknown setting, not a prototype.
  assert.throws(() => validateDeliverySettings(JSON.parse('{"__proto__":1}')), /__proto__/);
  // A valid patch passes and only the keys present are checked.
  const valid = { remote: 'origin', projects: { alpha: { merge: 'auto' } } };
  assert.equal(validateDeliverySettings(valid), valid);
  for (const remote of ['origin', 'up.stream', 'a'.repeat(64)]) {
    assert.equal(validateDeliverySettings({ remote }).remote, remote);
  }
  assert.throws(() => validateDeliverySettings({ remote: 'a'.repeat(65) }), /delivery\.remote/);
  // saveSettings refuses an invalid delivery patch and stores nothing.
  const { store, done } = fresh('delivery-settings-refused');
  try {
    const before = store.getSetting('foreman', {});
    assert.throws(() => saveSettings(store, { delivery: { merge: 'yes' } }, 'test'), /delivery\.merge/);
    assert.deepEqual(store.getSetting('foreman', {}), before);
  } finally { done(); }
});

test('deliveries: beginDelivery lower-cases the shas before inserting them', () => {
  const { store, done } = fresh('delivery-sha-case');
  try {
    const res = submitPlan(store, plan(), 'test');
    const upper = 'A'.repeat(20) + 'B'.repeat(20);
    const delivery = store.beginDelivery({ plan: res.plan.id, kind: 'push', beforeSha: upper, targetSha: upper, actor: 'test' });
    assert.equal(delivery.before_sha, 'a'.repeat(20) + 'b'.repeat(20));
    assert.equal(delivery.target_sha, 'a'.repeat(20) + 'b'.repeat(20));
    const row = store.getDelivery(delivery.id);
    assert.equal(row.before_sha, 'a'.repeat(20) + 'b'.repeat(20));
    assert.equal(row.target_sha, 'a'.repeat(20) + 'b'.repeat(20));
    // Mixed case is lower-cased too, and a lower-case sha is stored as it is.
    const mixed = store.beginDelivery({ plan: res.plan.id, kind: 'push', beforeSha: 'aAbB'.repeat(10), targetSha: 'c'.repeat(40), actor: 'test' });
    assert.equal(mixed.before_sha, 'aabb'.repeat(10));
    assert.equal(mixed.target_sha, 'c'.repeat(40));
    // Non-hex input is still refused before anything is written.
    assert.throws(() => store.beginDelivery({ plan: res.plan.id, kind: 'push', beforeSha: 'Z'.repeat(40), actor: 'test' }), code('foreman-bad-delivery'));
    assert.equal(store.q('SELECT COUNT(*) AS n FROM deliveries').get().n, 2);
  } finally { done(); }
});

test('delivery settings: isDeliveryRemote accepts exactly what the remote setting accepts', () => {
  const accepted = ['origin', 'up.stream', 'a'.repeat(64), 'A9._-', '0'];
  const refused = ['', '.', '..', '.x', '-x', 'a'.repeat(65), 'bad remote', 'a/b', 'a b', null, undefined, 7, {}, ['origin'], 'origin\n'];
  for (const remote of accepted) {
    assert.equal(isDeliveryRemote(remote), true, JSON.stringify(remote));
    assert.equal(validateDeliverySettings({ remote }).remote, remote, 'the setting validator agrees');
  }
  for (const remote of refused) {
    assert.equal(isDeliveryRemote(/** @type {any} */ (remote)), false, JSON.stringify(remote));
    assert.throws(() => validateDeliverySettings({ remote: /** @type {any} */ (remote) }), /delivery\.remote/, 'the setting validator refuses it too');
  }
});
