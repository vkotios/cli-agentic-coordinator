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
import { TRANSITIONS, STATES, LIVE_PLAN_STATES, isLivePlanState, DELIVERING_PLAN_STATES, isDeliveringPlanState, DELIVERY_EVENT_KINDS, validatePlan, planSha256, pathsOverlap } from '../src/foreman/schema.mjs';
import { addProject, submitPlan, approvePlan, abandonPlan, addPlanFixItem, resolvePlanFeedback } from '../src/foreman/api.mjs';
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

test('delivery storage: a downgraded plans rebuild with foreign keys on preserves the deliveries rows', () => {
  const { root, store } = fresh('delivery-upgrade-fk');
  const sub = submitPlan(store, plan(), 'test');
  store.setGoalStatus('alpha', 'g1', 'approved', 'test');
  approvePlan(store, sub.plan.id, sub.sha256, 'test');
  const row = store.beginDelivery({ plan: sub.plan.id, kind: 'plan-branch', beforeSha: null, targetSha: 'a'.repeat(40), data: { ref: `refs/heads/orch/plan/${sub.plan.id}`, base: 'main', remote: 'origin' }, actor: 'test' });
  assert.equal(store.listDeliveries({ plan: sub.plan.id }).length, 1);
  store.close();
  // Downgrade by hand: plans back to the v7 shape (the rebuild trigger) and user_version 7,
  // but the deliveries table and its rows stay, referencing the plan.
  const raw = new DatabaseSync(path.join(root, 'foreman', 'foreman.db'));
  raw.exec('PRAGMA foreign_keys = OFF;');
  raw.exec(`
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
    PRAGMA user_version = 7;
  `);
  raw.prepare('INSERT INTO plans(id, project, goal, sha256, state, actor, at) VALUES (?,?,?,?,?,?,?)')
    .run(sub.plan.id, 'alpha', 'g1', sub.sha256, 'approved', 'test', '2026-11-01T00:00:00.000Z');
  raw.close();
  // Reopening runs migration 8 with foreign keys on: the deliveries rows are set aside
  // around the plans rebuild and restored, so the open succeeds and nothing is lost.
  const upgraded = Store.open(root);
  try {
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    const rows = upgraded.listDeliveries({ plan: sub.plan.id });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, row.id);
    assert.equal(rows[0].kind, 'plan-branch');
    assert.equal(rows[0].state, 'preparing');
    assert.equal(rows[0].target_sha, 'a'.repeat(40));
    assert.deepEqual(rows[0].data, { ref: `refs/heads/orch/plan/${sub.plan.id}`, base: 'main', remote: 'origin' });
    assert.equal(upgraded.getPlan(sub.plan.id).state, 'approved');
    assert.equal(upgraded.q("SELECT name FROM sqlite_master WHERE name = 'deliveries_migrate'").get(), undefined, 'no leftover set-aside table');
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
    // L3c: transition into integration-pending needs a finished passing review; the state is set raw here (the event is covered in foreman-integrate-land.test.mjs).
    store.q('UPDATE items SET state = ? WHERE id = ?').run('integration-pending', dep.id);
    assert.equal(store.getItem(dep.id).state, 'integration-pending');
    assert.equal(store.getItem(dependent.id).state, 'blocked', 'integration-pending still blocks');
    assert.equal(store.pickNext(), null);
    // Integrating promotes the blocked dependent and writes the item-ready event.
    const eventsBefore = store.events({ item: dependent.id }).length;
    store.integrating = true; // the one internal path (completeIntegration) that may enter integrated
    try { store.transition(dep.id, 'integrated', { actor: 'test' }); } finally { store.integrating = false; }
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
    'pr-feedback-limit', 'plan-review', 'plan-merged', 'delivery-started', 'delivery-finished', 'plan-branch-created', 'plan-abandoned', 'plan-head-advanced']);
  for (const kind of DELIVERY_EVENT_KINDS) assert.match(kind, /^[a-z0-9]+(-[a-z0-9]+)*$/);
});

test('deliveries: begin, list and finish write rows and events, and every refusal is atomic', () => {
  const { store, done } = fresh('delivery-rows');
  try {
    const res = submitPlan(store, plan(), 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    approvePlan(store, res.plan.id, res.sha256, 'test');
    const sha = 'a'.repeat(40);
    // An integrate delivery may only begin for an integration-pending item.
    store.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(res.mapping.a);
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

test('deliveries: an integrate delivery with a wrong attempt is refused inside the transaction and writes no row', () => {
  const { store, done } = fresh('delivery-attempt');
  try {
    const res = submitPlan(store, plan(), 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    approvePlan(store, res.plan.id, res.sha256, 'test');
    store.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(res.mapping.a);
    const attempt = store.getItem(res.mapping.a).attempt;
    // A wrong attempt is refused with foreman-bad-transition before any write.
    assert.throws(() => store.beginDelivery({ plan: res.plan.id, item: res.mapping.a, kind: 'integrate', attempt: attempt + 1, actor: 'test' }), code('foreman-bad-transition'));
    assert.equal(store.q('SELECT COUNT(*) AS n FROM deliveries').get().n, 0, 'no row was written');
    assert.equal(store.events().filter((e) => e.kind === 'delivery-started').length, 0, 'no event was written');
    // The right attempt is accepted.
    const row = store.beginDelivery({ plan: res.plan.id, item: res.mapping.a, kind: 'integrate', attempt, actor: 'test' });
    assert.equal(row.state, 'preparing');
    // A non-integer attempt is refused as malformed input.
    assert.throws(() => store.beginDelivery({ plan: res.plan.id, item: res.mapping.a, kind: 'integrate', attempt: /** @type {any} */ ('x'), actor: 'test' }), code('foreman-bad-delivery'));
    assert.equal(store.q('SELECT COUNT(*) AS n FROM deliveries').get().n, 1);
  } finally { done(); }
});

test('deliveries: an integrate delivery for a ready item that never was integration-pending is refused', () => {
  const { store, done } = fresh('delivery-strict-guard');
  try {
    const res = submitPlan(store, plan(), 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    approvePlan(store, res.plan.id, res.sha256, 'test');
    assert.equal(store.getItem(res.mapping.a).state, 'ready');
    assert.throws(() => store.beginDelivery({ plan: res.plan.id, item: res.mapping.a, kind: 'integrate', actor: 'test' }), code('foreman-bad-transition'));
    assert.equal(store.q('SELECT COUNT(*) AS n FROM deliveries').get().n, 0, 'no row was written');
    assert.equal(store.events().filter((e) => e.kind === 'delivery-started').length, 0, 'no event was written');
  } finally { done(); }
});

test('deliveries: an integrate delivery on a non-live plan is refused with foreman-plan-state and writes no row; other kinds are unaffected', () => {
  const { store, done } = fresh('delivery-plan-state');
  try {
    const res = submitPlan(store, plan(), 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    approvePlan(store, res.plan.id, res.sha256, 'test');
    store.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(res.mapping.a);
    const sha = 'a'.repeat(40);
    const row = store.beginDelivery({ plan: res.plan.id, item: res.mapping.a, kind: 'integrate', beforeSha: sha, targetSha: 'b'.repeat(40), actor: 'test' });
    assert.equal(row.state, 'preparing', 'a live plan takes the row');
    store.finishDelivery(row.id, 'failed', { error: 'resolved' }, 'test');
    abandonPlan(store, res.plan.id, 'test', 'superseded');
    assert.equal(store.getPlan(res.plan.id).state, 'failed', 'the plan is no longer live');
    assert.throws(
      () => store.beginDelivery({ plan: res.plan.id, item: res.mapping.a, kind: 'integrate', beforeSha: sha, targetSha: 'b'.repeat(40), actor: 'test' }),
      (e) => {
        const err = /** @type {any} */ (e);
        return err.code === 'foreman-plan-state' && String(err.message).includes(res.plan.id) && String(err.message).includes('failed');
      },
      'the refusal names the plan and its state',
    );
    assert.equal(store.q('SELECT COUNT(*) AS n FROM deliveries').get().n, 1, 'no row was written');
    assert.equal(store.events().filter((e) => e.kind === 'delivery-started').length, 1, 'no event was written');
    const push = store.beginDelivery({ plan: res.plan.id, kind: 'push', actor: 'test' });
    assert.equal(push.state, 'preparing', 'other delivery kinds are unchanged on a non-live plan');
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
    // reviewing -> integration-pending is refused without a finished passing review (L3c guard).
    setRaw('reviewing');
    assert.throws(() => store.transition(item.id, 'integration-pending', { actor: 'test' }), (e) => /** @type {any} */ (e).code === 'foreman-bad-transition');
    assert.equal(store.getItem(item.id).state, 'reviewing');
    // integration-pending -> integrated is refused outside completeIntegration (L3c guard); ready, parked, awaiting-validation below.
    setRaw('integration-pending');
    assert.throws(() => store.transition(item.id, 'integrated', { actor: 'test' }), (e) => /** @type {any} */ (e).code === 'foreman-bad-transition');
    assert.equal(store.getItem(item.id).state, 'integration-pending');
    setRaw('integration-pending');
    assert.equal(store.transition(item.id, 'ready', { actor: 'test' }).state, 'ready');
    setRaw('integration-pending');
    assert.equal(store.transition(item.id, 'parked', { actor: 'test', parkTag: 'operator' }).state, 'parked');
    setRaw('integration-pending');
    assert.equal(store.transition(item.id, 'awaiting-validation', { actor: 'test' }).state, 'awaiting-validation');
    // integrated -> done, ready, parked, archived.
    setRaw('integrated');
    assert.equal(store.transition(item.id, 'done', { actor: 'test' }).state, 'done');
    // L3c: reopening an integrated item (to ready or parked) is refused until dependents and goal state are handled (L3-1, L3-2).
    setRaw('integrated');
    assert.throws(() => store.transition(item.id, 'ready', { actor: 'test' }), (e) => /** @type {any} */ (e).code === 'foreman-integrated-reopen');
    assert.equal(store.getItem(item.id).state, 'integrated');
    assert.throws(() => store.transition(item.id, 'parked', { actor: 'test', parkTag: 'operator' }), (e) => /** @type {any} */ (e).code === 'foreman-integrated-reopen');
    assert.equal(store.getItem(item.id).state, 'integrated');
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
    [{ reviewAgents: Object.assign(new Array(2), { 1: 'a' }) }, /delivery\.reviewAgents/],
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

test('delivery settings: a malformed persisted reviewAgents is normalised to the default on the next save', () => {
  const { store, done } = fresh('delivery-settings-malformed-agents');
  try {
    store.setSetting('foreman', { delivery: { reviewAgents: 7 } }, 'test');
    assert.equal(readSettings(store).delivery.reviewAgents, 7, 'the malformed value is persisted as-is');
    // The next save must not spread it; it falls back to the default.
    saveSettings(store, { delivery: { remote: 'upstream' } }, 'test');
    const settings = readSettings(store);
    assert.equal(settings.delivery.remote, 'upstream');
    assert.deepEqual(settings.delivery.reviewAgents, ['coderabbitai[bot]', 'cubic-dev-ai[bot]']);
    // A malformed patch value is still refused by validation before the merge.
    assert.throws(() => saveSettings(store, { delivery: { reviewAgents: 7 } }, 'test'), /delivery\.reviewAgents/);
    assert.deepEqual(readSettings(store).delivery.reviewAgents, ['coderabbitai[bot]', 'cubic-dev-ai[bot]']);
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

test('delivery settings: delivery.url accepts exactly the three owner-facing forms', () => {
  const accepted = [
    'https://host.example/path/repo.git',
    'https://host.example',
    'https://user@host.example/path',
    'ssh://host.example/path',
    'ssh://user@host.example:29418/path',
    'git@github.com:org/repo.git',
    `https://example.invalid/${'a'.repeat(276)}`,
  ];
  for (const url of accepted) {
    assert.equal(validateDeliverySettings({ url }).url, url, url);
  }
  // null unsets the URL.
  assert.equal(validateDeliverySettings({ url: null }).url, null);
  const refused = [
    'https://u:p@host.example/x',
    'ssh://u:p@host.example/x',
    'user:pass@host.example:path',
    'http://host.example/x',
    'git://host.example/x',
    'file:///tmp/repo',
    '/tmp/repo',
    'C:\\tmp\\repo',
    'ext::git wrapper',
    'fd::17',
    '-https://host.example/x',
    'HTTPS://host.example/x',
    'Https://host.example/x',
    'SSH://host.example/x',
    'ssh://-host.example/x',
    'https://-host.example/x',
    'https://host.example/x y',
    'https://host.example/x\n',
    'https://',
    'host:path',
    '',
    'a'.repeat(301),
    7,
    {},
    ['https://host.example/x'],
  ];
  for (const url of refused) {
    assert.throws(() => validateDeliverySettings({ url: /** @type {any} */ (url) }), /delivery\.url/, JSON.stringify(url));
  }
  // A password is refused with a message that says so; a wrong transport names the accepted forms.
  assert.throws(() => validateDeliverySettings({ url: 'https://u:p@host.example/x' }), /password/);
  assert.throws(() => validateDeliverySettings({ url: 'file:///tmp/repo' }), /https:\/\/ or ssh:\/\//);
  // The scheme must be lowercase as written (new URL() would normalize HTTPS:// away,
  // but git receives the original string), and a hostname must not start with '-'.
  assert.throws(() => validateDeliverySettings({ url: 'HTTPS://host.example/x' }), /lowercase/);
  assert.throws(() => validateDeliverySettings({ url: 'ssh://-host.example/x' }), /must not start with "-"/);
  // The URL flows through deliveryFor, and a partial patch never wipes it.
  assert.equal(deliveryFor({ delivery: { enabled: true, remote: 'origin', url: 'https://host.example/p', projects: { alpha: {} } } }, 'alpha').url, 'https://host.example/p');
  const { store, done } = fresh('delivery-settings-url');
  try {
    assert.equal(readSettings(store).delivery.url, null, 'the default is null');
    saveSettings(store, { delivery: { url: 'ssh://git@example.invalid:29418/repo.git' } }, 'test');
    assert.equal(readSettings(store).delivery.url, 'ssh://git@example.invalid:29418/repo.git');
    saveSettings(store, { delivery: { remote: 'upstream' } }, 'test');
    assert.equal(readSettings(store).delivery.url, 'ssh://git@example.invalid:29418/repo.git', 'the earlier url survives a partial patch');
    saveSettings(store, { delivery: { url: null } }, 'test');
    assert.equal(readSettings(store).delivery.url, null, 'null unsets it');
    assert.throws(() => saveSettings(store, { delivery: { url: 'https://u:p@host.example/x' } }, 'test'), /password/);
  } finally { done(); }
});

test('pathsOverlap treats canonically equivalent Unicode spellings as the same path', () => {
  // 'café' in NFC (single code point é) vs NFD (e + combining acute): the same file on
  // disk, so a scope check and a seam overlap check must agree about it.
  assert.equal(pathsOverlap('caf\u00e9/x', 'cafe\u0301/x'), true, 'NFC vs NFD overlap');
  assert.equal(pathsOverlap('caf\u00e9', 'cafe\u0301'), true, 'NFC vs NFD, no trailing slash');
  assert.equal(pathsOverlap('caf\u00e9/x', 'caf\u00e9/y'), false, 'different files still differ');
  assert.equal(pathsOverlap('src', 'src/file.js'), true, 'directory prefix still overlaps');
  assert.equal(pathsOverlap('src', 'src-other/file.js'), false, 'a shared prefix is not a directory');
});

test('delivery plans: DELIVERING_PLAN_STATES is exact and isDeliveringPlanState agrees', () => {
  assert.deepEqual([...DELIVERING_PLAN_STATES], ['integrating', 'plan-review', 'pr-open']);
  for (const state of ['integrating', 'plan-review', 'pr-open']) assert.equal(isDeliveringPlanState(state), true, state);
  for (const state of ['approved', 'proposed', 'superseded', 'merged', 'failed', undefined, null]) {
    assert.equal(isDeliveringPlanState(state), false, String(state));
  }
});

test('abandonPlan: every live state becomes failed with one event and its items stop dispatching', () => {
  const { store, done } = fresh('abandon-live');
  try {
    const states = ['approved', 'integrating', 'plan-review', 'pr-open'];
    states.forEach((state, i) => {
      const goal = `g${i + 1}`;
      const sub = submitPlan(store, { ...plan(), goal: { id: goal, text: `Goal ${i + 1}` } }, 'test');
      store.setGoalStatus('alpha', goal, 'approved', 'test');
      approvePlan(store, sub.plan.id, sub.sha256, 'test');
      store.q('UPDATE plans SET state = ? WHERE id = ?').run(state, sub.plan.id);
      // Only the three delivering states are reported, ordered by id.
      assert.deepEqual(store.deliveringPlans('alpha', goal), isDeliveringPlanState(state) ? [{ id: sub.plan.id, state }] : []);
      assert.equal(store.pickNext()?.id, sub.mapping.a, `${state} items still dispatch before the abandon`);
      const branch = `orch/plan/${sub.plan.id}`;
      if (state === 'integrating') {
        store.setPlanBranch(sub.plan.id, { branch, base: 'main', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) }, 'test');
      }
      const reason = state === 'pr-open' ? null : 'not wanted';
      const abandoned = i === 0 ? abandonPlan(store, sub.plan.id, 'test', reason) : store.abandonPlan(sub.plan.id, 'test', reason);
      assert.equal(abandoned.state, 'failed');
      assert.equal(store.getPlan(sub.plan.id).state, 'failed');
      assert.equal(store.pickNext(), null, 'a failed plan gates its items');
      const events = store.events().filter((e) => e.kind === 'plan-abandoned');
      assert.equal(events.length, i + 1, 'exactly one plan-abandoned event per abandon');
      assert.deepEqual(events.at(-1).data, {
        plan: sub.plan.id, project: 'alpha', goal, from: state,
        branch: state === 'integrating' ? branch : null, reason,
      });
      // The items and the goal are exactly as they were.
      const a = store.getItem(sub.mapping.a);
      assert.equal(a.state, 'ready');
      assert.equal(a.priority, 'P2');
      assert.equal(a.paused, false);
      const b = store.getItem(sub.mapping.b);
      assert.equal(b.state, 'blocked');
      assert.deepEqual(b.depends_on, [sub.mapping.a]);
      assert.equal(store.q('SELECT status FROM goals WHERE project = ? AND id = ?').get('alpha', goal).status, 'approved');
    });
  } finally { done(); }
});

test('abandonPlan: refusals carry the stated codes and write nothing', () => {
  const { store, done } = fresh('abandon-refusals');
  try {
    const res = submitPlan(store, plan(), 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    approvePlan(store, res.plan.id, res.sha256, 'test');
    const eventsBefore = store.events().length;
    // The actor is validated first, before anything is written.
    for (const actor of /** @type {any[]} */ (['', '   ', null, undefined, 7])) {
      assert.throws(() => store.abandonPlan(res.plan.id, actor), code('foreman-actor'));
    }
    assert.throws(() => store.abandonPlan('alpha-plan-9999', 'test'), code('foreman-no-plan'));
    // Only a live plan can be abandoned; the message names the state.
    for (const state of ['proposed', 'superseded', 'merged', 'failed']) {
      store.q('UPDATE plans SET state = ? WHERE id = ?').run(state, res.plan.id);
      assert.throws(() => store.abandonPlan(res.plan.id, 'test'), (/** @type {any} */ e) => e.code === 'foreman-plan-state' && e.message.includes(state));
      assert.equal(store.getPlan(res.plan.id).state, state);
    }
    store.q("UPDATE plans SET state = 'approved' WHERE id = ?").run(res.plan.id);
    // The reason must be one line of at most 200 characters.
    assert.throws(() => store.abandonPlan(res.plan.id, 'test', 'two\nlines'), code('foreman-reason'));
    assert.throws(() => store.abandonPlan(res.plan.id, 'test', 'x'.repeat(201)), code('foreman-reason'));
    assert.throws(() => store.abandonPlan(res.plan.id, 'test', /** @type {any} */ (7)), code('foreman-reason'));
    assert.equal(store.getPlan(res.plan.id).state, 'approved');
    assert.equal(store.events().length, eventsBefore, 'no refusal wrote an event');
  } finally { done(); }
});

test('setGoalStatus: a goal text change is refused while a plan of the goal is delivering', () => {
  const { store, done } = fresh('goal-text-delivering');
  try {
    for (const state of ['integrating', 'plan-review', 'pr-open']) {
      const goal = `g-${state}`;
      const sub = submitPlan(store, { ...plan(), goal: { id: goal, text: `Goal ${state}` } }, 'test');
      store.setGoalStatus('alpha', goal, 'approved', 'test');
      approvePlan(store, sub.plan.id, sub.sha256, 'test');
      store.q('UPDATE plans SET state = ? WHERE id = ?').run(state, sub.plan.id);
      const before = store.q('SELECT * FROM goals WHERE project = ? AND id = ?').get('alpha', goal);
      const eventsBefore = store.events().length;
      assert.throws(
        () => store.setGoalStatus('alpha', goal, 'approved', 'test', `Goal ${state}, revised`),
        (/** @type {any} */ e) => e.code === 'foreman-plan-delivering' && e.message.includes(sub.plan.id) && /abandon/.test(e.message),
      );
      const after = store.q('SELECT * FROM goals WHERE project = ? AND id = ?').get('alpha', goal);
      assert.equal(after.text, before.text);
      assert.equal(after.status, before.status);
      assert.equal(after.text_sha256, before.text_sha256);
      assert.equal(store.getPlan(sub.plan.id).state, state);
      assert.equal(store.events().length, eventsBefore, 'the refusal wrote nothing');
      // The same call with unchanged text, or with no text at all, behaves as before.
      assert.equal(store.setGoalStatus('alpha', goal, 'approved', 'test', `Goal ${state}`).status, 'approved');
      assert.equal(store.setGoalStatus('alpha', goal, 'approved', 'test').status, 'approved');
      // After abandonPlan the text change succeeds.
      store.abandonPlan(sub.plan.id, 'test');
      const revised = store.setGoalStatus('alpha', goal, 'approved', 'test', `Goal ${state}, revised`);
      assert.equal(revised.status, 'proposed');
      assert.equal(revised.text, `Goal ${state}, revised`);
    }
    // A plan in approved is still superseded by a text change exactly as before.
    const app = submitPlan(store, { ...plan(), goal: { id: 'g-approved', text: 'Approved goal' } }, 'test');
    store.setGoalStatus('alpha', 'g-approved', 'approved', 'test');
    approvePlan(store, app.plan.id, app.sha256, 'test');
    const revised = store.setGoalStatus('alpha', 'g-approved', 'approved', 'test', 'Approved goal, revised');
    assert.equal(revised.status, 'proposed');
    assert.equal(store.getPlan(app.plan.id).state, 'superseded');
  } finally { done(); }
});

test('submitPlan: a replacement plan is refused while a plan of the goal is delivering', () => {
  const { store, done } = fresh('replacement-delivering');
  try {
    for (const state of ['integrating', 'plan-review', 'pr-open']) {
      const goal = `g-${state}`;
      const first = submitPlan(store, { ...plan(), goal: { id: goal, text: `Goal ${state}` } }, 'test');
      store.setGoalStatus('alpha', goal, 'approved', 'test');
      approvePlan(store, first.plan.id, first.sha256, 'test');
      store.q('UPDATE plans SET state = ? WHERE id = ?').run(state, first.plan.id);
      assert.deepEqual(store.deliveringPlans('alpha', goal), [{ id: first.plan.id, state }]);
      const plansBefore = store.listPlans({}).length;
      const itemsBefore = store.q('SELECT COUNT(*) AS n FROM items').get().n;
      const goalBefore = store.q('SELECT * FROM goals WHERE project = ? AND id = ?').get('alpha', goal);
      const eventsBefore = store.events().length;
      // The refusal fires whether or not the replacement changes the goal text. The
      // replacement is valid (its allowlists do not overlap the delivering plan's open
      // items), so validation passes and the delivery guard refuses it.
      const repPlan = {
        ...plan(),
        goal: { id: goal, text: `Goal ${state}, revised` },
        items: [
          { id: 'a', ...baseItem({ allowlist: [`rep-${state}-a.mjs`] }) },
          { id: 'b', ...baseItem({ title: 'Do another thing', allowlist: [`rep-${state}-b.mjs`], depends_on: ['a'] }) },
        ],
      };
      assert.throws(
        () => submitPlan(store, repPlan, 'test'),
        (/** @type {any} */ e) => e.code === 'foreman-plan-delivering' && e.message.includes(first.plan.id) && /abandon/.test(e.message),
      );
      assert.equal(store.listPlans({}).length, plansBefore, 'no new plan row');
      assert.equal(store.q('SELECT COUNT(*) AS n FROM items').get().n, itemsBefore, 'no new item rows');
      const goalAfter = store.q('SELECT * FROM goals WHERE project = ? AND id = ?').get('alpha', goal);
      assert.equal(goalAfter.text, goalBefore.text);
      assert.equal(goalAfter.text_sha256, goalBefore.text_sha256);
      assert.equal(goalAfter.status, goalBefore.status);
      assert.equal(store.events().length, eventsBefore, 'the refusal wrote nothing');
      // After abandonPlan the replacement is allowed again.
      store.abandonPlan(first.plan.id, 'test');
      const replacement = submitPlan(store, repPlan, 'test');
      assert.equal(replacement.plan.state, 'proposed');
      assert.equal(store.getPlan(first.plan.id).state, 'failed');
    }
    // An approved same-goal plan is still superseded by a replacement as before.
    const app = submitPlan(store, { ...plan(), goal: { id: 'g-approved', text: 'Approved goal' } }, 'test');
    store.setGoalStatus('alpha', 'g-approved', 'approved', 'test');
    approvePlan(store, app.plan.id, app.sha256, 'test');
    const repl = submitPlan(store, { ...plan(), goal: { id: 'g-approved', text: 'Approved goal' } }, 'test');
    assert.equal(repl.plan.state, 'proposed');
    assert.equal(store.getPlan(app.plan.id).state, 'superseded');
    // A delivering plan of another goal does not block.
    const other = submitPlan(store, { ...plan(), goal: { id: 'g-other', text: 'Other goal' } }, 'test');
    store.setGoalStatus('alpha', 'g-other', 'approved', 'test');
    approvePlan(store, other.plan.id, other.sha256, 'test');
    store.q('UPDATE plans SET state = ? WHERE id = ?').run('integrating', other.plan.id);
    const free = submitPlan(store, {
      project: 'alpha',
      goal: { id: 'g-free', text: 'Free goal' },
      items: [
        { id: 'a', ...baseItem({ allowlist: ['free-a.mjs'] }) },
        { id: 'b', ...baseItem({ title: 'Free b', allowlist: ['free-b.mjs'], depends_on: ['a'] }) },
      ],
    }, 'test');
    assert.equal(free.plan.state, 'proposed');
  } finally { done(); }
});

test('setPlanBranch: the first branch recorded under a delivery moves an approved plan to integrating and protects it', () => {
  const { store, done } = fresh('branch-protects');
  try {
    // Under a plan-branch delivery row (the ensurePlanBranch flow always has one), recording
    // the first branch of an approved plan moves it to integrating in the same transaction.
    const first = submitPlan(store, plan(), 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    approvePlan(store, first.plan.id, first.sha256, 'test');
    assert.equal(store.getPlan(first.plan.id).state, 'approved');
    const row = store.beginDelivery({ plan: first.plan.id, kind: 'plan-branch', beforeSha: null, targetSha: 'a'.repeat(40), data: { ref: `refs/heads/orch/plan/${first.plan.id}`, base: 'main', remote: 'origin' }, actor: 'test' });
    const branch = `orch/plan/${first.plan.id}`;
    const recorded = store.setPlanBranch(first.plan.id, { branch, base: 'main', baseSha: 'a'.repeat(40), headSha: 'a'.repeat(40) }, 'test');
    assert.equal(recorded.state, 'integrating');
    assert.equal(store.getPlan(first.plan.id).state, 'integrating');
    assert.deepEqual(store.deliveringPlans('alpha', 'g1'), [{ id: first.plan.id, state: 'integrating' }]);
    // The branched plan now protects its goal: a valid replacement is refused.
    const repPlan = {
      ...plan(),
      goal: { id: 'g1', text: 'Ship the intake, revised' },
      items: [
        { id: 'a', ...baseItem({ allowlist: ['rep-a.mjs'] }) },
        { id: 'b', ...baseItem({ title: 'Do another thing', allowlist: ['rep-b.mjs'], depends_on: ['a'] }) },
      ],
    };
    assert.throws(() => submitPlan(store, repPlan, 'test'), code('foreman-plan-delivering'));
    // After the delivery row is finished and the plan abandoned, the replacement is allowed.
    store.finishDelivery(row.id, 'done', null, 'test');
    store.abandonPlan(first.plan.id, 'test');
    assert.equal(submitPlan(store, repPlan, 'test').plan.state, 'proposed');
    // A bare setPlanBranch without a plan-branch delivery row leaves an approved plan approved.
    const bare = submitPlan(store, { ...plan(), goal: { id: 'g2', text: 'Bare branch goal' } }, 'test');
    store.setGoalStatus('alpha', 'g2', 'approved', 'test');
    approvePlan(store, bare.plan.id, bare.sha256, 'test');
    const bareBranch = `orch/plan/${bare.plan.id}`;
    assert.equal(store.setPlanBranch(bare.plan.id, { branch: bareBranch, base: 'main', baseSha: 'a'.repeat(40), headSha: 'a'.repeat(40) }, 'test').state, 'approved');
    assert.deepEqual(store.deliveringPlans('alpha', 'g2'), []);
    store.abandonPlan(bare.plan.id, 'test');
    // An approved plan without a branch can still be replaced.
    const plain = submitPlan(store, { ...plan(), goal: { id: 'g3', text: 'Plain goal' } }, 'test');
    store.setGoalStatus('alpha', 'g3', 'approved', 'test');
    approvePlan(store, plain.plan.id, plain.sha256, 'test');
    const repl = submitPlan(store, { ...plan(), goal: { id: 'g3', text: 'Plain goal' } }, 'test');
    assert.equal(repl.plan.state, 'proposed');
    assert.equal(store.getPlan(plain.plan.id).state, 'superseded');
  } finally { done(); }
});

test('insertPlanBatch: a direct batch is refused while a plan of the goal is delivering', () => {
  const { store, done } = fresh('insert-delivering');
  try {
    const first = submitPlan(store, plan(), 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    approvePlan(store, first.plan.id, first.sha256, 'test');
    store.q('UPDATE plans SET state = ? WHERE id = ?').run('integrating', first.plan.id);
    const checked = validatePlan(plan(), {});
    assert.equal(checked.ok, true, checked.errors.join('\n'));
    const eventsBefore = store.events().length;
    assert.throws(
      () => store.insertPlanBatch(checked.plan, planSha256(checked.plan), 'test'),
      (/** @type {any} */ e) => e.code === 'foreman-plan-delivering' && e.message.includes(first.plan.id) && /abandon/.test(e.message),
    );
    assert.equal(store.listPlans({}).length, 1, 'the refused batch inserted no plan row');
    assert.equal(store.q('SELECT COUNT(*) AS n FROM items').get().n, 2, 'the refused batch inserted no item rows');
    assert.equal(store.events().length, eventsBefore, 'the refusal wrote nothing');
  } finally { done(); }
});

test('approvePlan: a second plan of a goal cannot be approved while another is delivering', () => {
  const { store, done } = fresh('approve-delivering');
  try {
    // Three proposed plans of one goal: none supersedes another while all are proposed.
    const first = submitPlan(store, plan(), 'test');
    const second = submitPlan(store, { ...plan(), goal: { id: 'g1', text: 'Ship the intake' } }, 'test');
    const third = submitPlan(store, { ...plan(), goal: { id: 'g1', text: 'Ship the intake' } }, 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    approvePlan(store, first.plan.id, first.sha256, 'test');
    store.q('UPDATE plans SET state = ? WHERE id = ?').run('integrating', first.plan.id);
    store.q('UPDATE plans SET state = ? WHERE id = ?').run('pr-open', second.plan.id);
    // The refusal lists every delivering plan of the goal, comma separated.
    assert.throws(
      () => approvePlan(store, third.plan.id, third.sha256, 'test'),
      (/** @type {any} */ e) => e.code === 'foreman-plan-delivering'
        && e.message.includes(first.plan.id) && e.message.includes(second.plan.id)
        && /abandon/.test(e.message),
    );
    assert.equal(store.getPlan(third.plan.id).state, 'proposed');
    // After the delivering plans are abandoned the approval works.
    store.abandonPlan(first.plan.id, 'test');
    assert.throws(() => approvePlan(store, third.plan.id, third.sha256, 'test'), code('foreman-plan-delivering'));
    store.abandonPlan(second.plan.id, 'test');
    const approved = approvePlan(store, third.plan.id, third.sha256, 'test');
    assert.equal(approved.state, 'approved');
  } finally { done(); }
});

test('updateItem: an edit on an item of a delivering plan applies and does not supersede it', () => {
  const { store, done } = fresh('edit-delivering');
  try {
    for (const state of ['integrating', 'plan-review', 'pr-open']) {
      const goal = `g-${state}`;
      // Distinct allowlists per state: every earlier plan of this test stays live.
      const sub = submitPlan(store, {
        project: 'alpha',
        goal: { id: goal, text: `Goal ${state}` },
        items: [
          { id: 'a', ...baseItem({ allowlist: [`edit-${state}-a.mjs`] }) },
          { id: 'b', ...baseItem({ title: 'Edit b', allowlist: [`edit-${state}-b.mjs`], depends_on: ['a'] }) },
        ],
      }, 'test');
      store.setGoalStatus('alpha', goal, 'approved', 'test');
      approvePlan(store, sub.plan.id, sub.sha256, 'test');
      store.q('UPDATE plans SET state = ? WHERE id = ?').run(state, sub.plan.id);
      const edited = store.updateItem(sub.mapping.a, { priority: 'P1' }, 'test');
      assert.equal(edited.priority, 'P1');
      const paused = store.updateItem(sub.mapping.a, { paused: true }, 'test');
      assert.equal(paused.paused, true);
      assert.equal(store.getPlan(sub.plan.id).state, state, 'a delivering plan is not superseded by an item edit');
      assert.equal(store.events().filter((e) => e.kind === 'plan-superseded').length, 0);
    }
  } finally { done(); }
});

test('submitPlan: depends_on refuses items of failed and merged plans', () => {
  const { store, done } = fresh('deps-failed-merged');
  try {
    // Three plans whose first item stays ready while the plan itself is dead.
    const dead = {};
    for (const [name, state, goal] of /** @type {any[]} */ ([['failed', 'failed', 'g1'], ['merged', 'merged', 'g2'], ['superseded', 'superseded', 'g3']])) {
      const sub = submitPlan(store, { ...plan(), goal: { id: goal, text: `Goal ${goal}` } }, 'test');
      store.setGoalStatus('alpha', goal, 'approved', 'test');
      approvePlan(store, sub.plan.id, sub.sha256, 'test');
      store.q('UPDATE plans SET state = ? WHERE id = ?').run(state, sub.plan.id);
      dead[name] = sub.mapping.a;
    }
    // A new plan may not depend on any of them.
    assert.throws(
      () => submitPlan(store, {
        project: 'alpha',
        goal: { id: 'g4', text: 'Fourth' },
        items: [
          { id: 'f', ...baseItem({ allowlist: ['f.mjs'], depends_on: [dead.failed] }) },
          { id: 'm', ...baseItem({ allowlist: ['m.mjs'], depends_on: [dead.merged] }) },
          { id: 's', ...baseItem({ allowlist: ['s.mjs'], depends_on: [dead.superseded] }) },
        ],
      }, 'test'),
      (/** @type {any} */ e) => {
        assert.equal(e.code, 'foreman-bad-plan');
        const all = e.details.join('\n');
        assert.match(all, new RegExp(`items \\(f\\)\\.depends_on: ${dead.failed} belongs to a failed plan and will never run`));
        assert.match(all, new RegExp(`items \\(m\\)\\.depends_on: ${dead.merged} belongs to a merged plan and will never run`));
        assert.match(all, new RegExp(`items \\(s\\)\\.depends_on: ${dead.superseded} belongs to a superseded plan and will not run`));
        return true;
      },
    );
    // A done item of a failed plan is still accepted as a dependency.
    store.transition(dead.failed, 'running', { actor: 'test' });
    store.transition(dead.failed, 'verifying', { actor: 'test' });
    store.transition(dead.failed, 'done', { actor: 'test' });
    const ok = submitPlan(store, {
      project: 'alpha',
      goal: { id: 'g5', text: 'Fifth' },
      items: [{ id: 'd', ...baseItem({ allowlist: ['d.mjs'], depends_on: [dead.failed] }) }],
    }, 'test');
    assert.equal(ok.plan.state, 'proposed');
    assert.equal(store.getItem(ok.mapping.d).state, 'ready', 'a done dependency does not block');
  } finally { done(); }
});

test('abandonPlan: forced abandons every preparing delivery in the same transaction and records it in the event; unforced still refuses and writes nothing', () => {
  const { store, done } = fresh('abandon-forced');
  try {
    const res = submitPlan(store, plan(), 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    approvePlan(store, res.plan.id, res.sha256, 'test');
    const row = store.beginDelivery({ plan: res.plan.id, kind: 'plan-branch', actor: 'test' });
    const row2 = store.beginDelivery({ plan: res.plan.id, kind: 'push', actor: 'test' });
    // Unforced (store and api wrapper) still refuses with foreman-delivery-in-flight and writes nothing.
    const eventsBefore = store.events().length;
    assert.throws(() => store.abandonPlan(res.plan.id, 'test', 'not wanted'), code('foreman-delivery-in-flight'));
    assert.throws(() => abandonPlan(store, res.plan.id, 'test', 'not wanted'), code('foreman-delivery-in-flight'));
    assert.throws(() => store.abandonPlan(res.plan.id, 'test', 'not wanted', {}), code('foreman-delivery-in-flight'), 'an empty options object is not forced');
    assert.equal(store.getPlan(res.plan.id).state, 'approved');
    assert.equal(store.getDelivery(row.id).state, 'preparing');
    assert.equal(store.getDelivery(row2.id).state, 'preparing');
    assert.equal(store.events().length, eventsBefore, 'the refusals wrote nothing');
    // Forced: both preparing rows are finished abandoned, the plan becomes failed, and the
    // plan-abandoned event carries forced and the abandoned delivery ids.
    const abandoned = store.abandonPlan(res.plan.id, 'test', 'not wanted', { force: true });
    assert.equal(abandoned.state, 'failed');
    assert.equal(store.getPlan(res.plan.id).state, 'failed');
    for (const id of [row.id, row2.id]) {
      const d = store.getDelivery(id);
      assert.equal(d.state, 'abandoned', `delivery ${id}`);
      assert.deepEqual(d.data, { reason: 'plan abandoned by the operator with the delivery in flight', forced: true });
    }
    const finished = store.events().filter((e) => e.kind === 'delivery-finished' && e.data.to === 'abandoned');
    assert.deepEqual(finished.map((e) => e.data.delivery).sort((a, b) => a - b), [row.id, row2.id].sort((a, b) => a - b), 'each row went through finishDelivery');
    const events = store.events().filter((e) => e.kind === 'plan-abandoned');
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].data, {
      plan: res.plan.id, project: 'alpha', goal: 'g1', from: 'approved', branch: null, reason: 'not wanted',
      forced: true, deliveries: [row.id, row2.id],
    });
    // Force without a preparing row behaves like a plain abandon: no forced key in the event.
    const res2 = submitPlan(store, { ...plan(), goal: { id: 'g2', text: 'Another goal' } }, 'test');
    store.setGoalStatus('alpha', 'g2', 'approved', 'test');
    approvePlan(store, res2.plan.id, res2.sha256, 'test');
    const plain = abandonPlan(store, res2.plan.id, 'test', null, { force: true });
    assert.equal(plain.state, 'failed');
    const ev = store.events().filter((e) => e.kind === 'plan-abandoned').at(-1);
    assert.deepEqual(ev.data, { plan: res2.plan.id, project: 'alpha', goal: 'g2', from: 'approved', branch: null, reason: null });
  } finally { done(); }
});

test('delivery settings: seniorReviewMode, provider, per-project overrides, and saveSettings prototype guard (L7-4)', () => {
  const { store, done } = fresh('delivery-l4-settings');
  try {
    assert.throws(() => saveSettings(store, JSON.parse('{"constructor":{"polluted":true}}'), 'test'), /unknown Foreman setting/);
    assert.throws(() => saveSettings(store, { delivery: { seniorReviewMode: 'never' } }, 'test'), /delivery\.seniorReviewMode/);
    assert.throws(() => saveSettings(store, { delivery: { provider: '-bad' } }, 'test'), /delivery\.provider/);
    assert.throws(() => saveSettings(store, { delivery: { projects: { alpha: { provider: 'bad provider' } } } }, 'test'), /delivery\.projects\.alpha\.provider/);
    assert.throws(() => saveSettings(store, { delivery: { projects: { alpha: { seniorReviewMode: 'bad' } } } }, 'test'), /delivery\.projects\.alpha\.seniorReviewMode/);
    assert.throws(() => saveSettings(store, { delivery: { projects: { alpha: { url: 'http://insecure.invalid/r.git' } } } }, 'test'), /delivery\.projects\.alpha\.url/);

    saveSettings(store, {
      delivery: {
        enabled: true,
        provider: 'github-gh',
        seniorReviewMode: 'auto',
        url: 'https://example.invalid/default.git',
        projects: {
          alpha: {
            merge: 'auto',
            seniorReviewMode: 'always',
            provider: 'kodus-pr',
            reviewAgents: ['kodus[bot]'],
            url: 'https://example.invalid/alpha.git',
          },
        },
      },
    }, 'test');

    const cfg = deliveryFor(readSettings(store), 'alpha');
    assert.equal(cfg.merge, 'auto');
    assert.equal(cfg.seniorReviewMode, 'always');
    assert.equal(cfg.provider, 'kodus-pr');
    assert.deepEqual(cfg.reviewAgents, ['kodus[bot]']);
    assert.equal(cfg.url, 'https://example.invalid/alpha.git');
  } finally { done(); }
});

test('Store L4-L6 delivery lifecycle: setPlanReview, approvePlanReview, rejectPlanReview, recordPlanPr, markPlanMerged', () => {
  const { store, done } = fresh('store-l4-l6');
  try {
    const res = submitPlan(store, plan(), 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    approvePlan(store, res.plan.id, res.sha256, 'test');
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    const receiptHash = 'c'.repeat(64);
    const dBranch = store.beginDelivery({ plan: res.plan.id, kind: 'plan-branch', targetSha: a, actor: 'test' });
    store.setPlanBranch(res.plan.id, { branch: `orch/plan/${res.plan.id}`, base: 'main', baseSha: a, headSha: a }, 'test');
    store.finishDelivery(dBranch.id, 'done', null, 'test');
    const [item, secondItem] = Object.values(res.mapping);
    store.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(item);
    const dInt = store.beginDelivery({ plan: res.plan.id, item, kind: 'integrate', beforeSha: a, targetSha: b, actor: 'test' });
    store.completeIntegration({ plan: res.plan.id, item, delivery: dInt.id, fromSha: a, toSha: b, actor: 'test' });

    const pendingReceipt = { planId: res.plan.id, headSha: b, receiptHash, seniorReview: { required: true, verdict: 'pending', triggers: ['risk-path'] } };
    // While secondItem is still unsettled, setPlanReview refuses
    assert.throws(
      () => store.setPlanReview(res.plan.id, { headSha: b, receipt: pendingReceipt, actor: 'foreman' }),
      /unsettled items/,
    );
    if (secondItem) {
      store.q("UPDATE items SET state = 'done' WHERE id = ?").run(secondItem);
    }
    store.setPlanReview(res.plan.id, { headSha: b, receipt: pendingReceipt, actor: 'foreman' });
    assert.equal(store.getPlan(res.plan.id).state, 'plan-review');

    store.rejectPlanReview(res.plan.id, { headSha: b, actor: 'owner', reason: 'fix edge case' });
    assert.equal(store.getPlan(res.plan.id).state, 'integrating');

    store.setPlanReview(res.plan.id, { headSha: b, receipt: pendingReceipt, actor: 'foreman' });
    // Before approval, recordPlanPr with expectedFromState='plan-review' MUST refuse missing approval!
    const dUnapproved = store.beginDelivery({ plan: res.plan.id, kind: 'pr', beforeSha: a, targetSha: b, data: { action: 'open' }, actor: 'foreman' });
    assert.throws(
      () => store.recordPlanPr(res.plan.id, { prNumber: 41, headSha: b, delivery: dUnapproved.id, expectedFromState: 'plan-review', actor: 'foreman' }),
      /requires an owner approval/,
    );
    store.finishDelivery(dUnapproved.id, 'abandoned', { reason: 'test' }, 'test');

    assert.throws(() => store.approvePlanReview(res.plan.id, { headSha: b, receiptHash: 'd'.repeat(64), actor: 'owner' }), /mismatch/);
    store.approvePlanReview(res.plan.id, { headSha: b, receiptHash, actor: 'owner', reason: 'ship it' });
    // Pending receipt stays immutable (D3) while signed approval lives in plan-review-approval
    assert.equal(store.getPlanReceipt(res.plan.id).seniorReview.verdict, 'pending');
    assert.equal(store.getPlanReceipt(res.plan.id).receiptHash, receiptHash);
    assert.equal(store.getPlanReviewApproval(res.plan.id).actor, 'owner');

    // recordPlanPr refuses mismatched expectedFromState and succeeds once approved (S2)
    const dBad = store.beginDelivery({ plan: res.plan.id, kind: 'pr', beforeSha: a, targetSha: b, data: { action: 'open' }, actor: 'foreman' });
    assert.throws(
      () => store.recordPlanPr(res.plan.id, { prNumber: 42, headSha: b, delivery: dBad.id, expectedFromState: 'integrating', actor: 'foreman' }),
      /expected integrating/,
    );
    store.finishDelivery(dBad.id, 'abandoned', { reason: 'test' }, 'test');

    const dPr = store.beginDelivery({ plan: res.plan.id, kind: 'pr', beforeSha: a, targetSha: b, data: { action: 'open' }, actor: 'foreman' });
    store.recordPlanPr(res.plan.id, {
      prNumber: 42,
      headSha: b,
      url: 'https://github.com/org/repo/pull/42',
      repo: 'org/repo',
      provider: 'github-gh',
      delivery: dPr.id,
      expectedFromState: 'plan-review',
      approvedReviewHash: receiptHash,
      actor: 'foreman',
    });
    assert.equal(store.getPlan(res.plan.id).state, 'pr-open');
    assert.equal(store.getPlan(res.plan.id).pr_number, 42);
    assert.equal(store.getPlanPr(res.plan.id).approvedReviewHash, receiptHash);
    assert.equal(store.getDelivery(dPr.id).state, 'done');

    // addPlanFixItem rejects invalid/self dependencies, non-live plan deps, and refuses while a merge is preparing (CodeRabbit #39, #40, 4828808240)
    const dMergePrep = store.beginDelivery({ plan: res.plan.id, kind: 'pr', beforeSha: b, targetSha: b, data: { action: 'merge', prNumber: 42 }, actor: 'foreman' });
    assert.throws(
      () => addPlanFixItem(store, res.plan.id, {
        title: 'Blocked during merge',
        handoff: 'Wait for merge',
        allowlist: ['a.mjs'],
        acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
        task: fixtureTask(),
      }, 'foreman'),
      /merge in progress/,
    );
    store.finishDelivery(dMergePrep.id, 'abandoned', { reason: 'test' }, 'test');

    // rejectPlanReview refuses while an update-pr push is preparing on headSha, and clears plan-review-required once settled (4828808231, 4828808106)
    store.kvSet(`plan-delivery-state:${res.plan.id}`, JSON.stringify({ status: 'plan-review-required', headSha: b, at: '2026-12-01T10:00:00.000Z' }));
    const dUpdatePush = store.beginDelivery({ plan: res.plan.id, kind: 'push', beforeSha: a, targetSha: b, data: { action: 'update-pr', prNumber: 42 }, actor: 'foreman' });
    assert.throws(
      () => store.rejectPlanReview(res.plan.id, { headSha: b, actor: 'owner', reason: 'wait for push' }),
      /PR delivery in flight/,
    );
    store.finishDelivery(dUpdatePush.id, 'abandoned', { reason: 'test' }, 'test');
    store.rejectPlanReview(res.plan.id, { headSha: b, actor: 'owner', reason: 'cleared review state' });
    assert.equal(store.getPlanDeliveryState(res.plan.id), null);

    const selfDepId = `alpha-${String(Object.keys(res.mapping).length + 1).padStart(4, '0')}`;
    assert.throws(
      () => addPlanFixItem(store, res.plan.id, {
        title: 'Self dep fix',
        handoff: 'Bad self dep',
        allowlist: ['a.mjs'],
        depends_on: [selfDepId],
        acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
        task: fixtureTask(),
      }, 'foreman'),
      new RegExp(`depends_on: unknown item ${selfDepId}`),
    );

    // Dependency on an unfinished item in a failed (non-live) plan is refused (4828808240)
    const failedPlanRes = submitPlan(store, plan({
      goal: { id: 'g2', text: 'Failed plan' },
      items: [{ id: 'f1', ...baseItem({ title: 'Failed plan task', allowlist: ['b.mjs'] }) }],
    }), 'test');
    const failedDepItem = Object.values(failedPlanRes.mapping)[0];
    store.q("UPDATE plans SET state = 'failed' WHERE id = ?").run(failedPlanRes.plan.id);
    assert.throws(
      () => addPlanFixItem(store, res.plan.id, {
        title: 'Bad failed-plan dep',
        handoff: 'Refused dep',
        allowlist: ['a.mjs'],
        depends_on: [failedDepItem],
        acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
        task: fixtureTask(),
      }, 'foreman'),
      /belongs to another plan/,
    );

    // Unfinished dependency from any other plan (including proposed) is refused; once done it is allowed (round-4 5a1b4398/d06d49d8)
    const proposedPlanRes = submitPlan(store, plan({
      goal: { id: 'g3', text: 'Proposed plan' },
      items: [{ id: 'p1', ...baseItem({ title: 'Proposed plan task', allowlist: ['c.mjs'] }) }],
    }), 'test');
    const proposedDepItem = Object.values(proposedPlanRes.mapping)[0];
    assert.throws(
      () => addPlanFixItem(store, res.plan.id, {
        title: 'Fix waiting on proposed dep',
        handoff: 'Needs p1 first',
        allowlist: ['c.mjs'],
        depends_on: [proposedDepItem],
        acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
        task: fixtureTask(),
      }, 'foreman'),
      /belongs to another plan/,
    );
    store.q("UPDATE items SET state = 'done' WHERE id = ?").run(proposedDepItem);
    const doneDepFix = addPlanFixItem(store, res.plan.id, {
      title: 'Fix after done dep in other plan',
      handoff: 'p1 already done',
      allowlist: ['c.mjs'],
      depends_on: [proposedDepItem],
      acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
      task: fixtureTask(),
    }, 'foreman');
    assert.equal(doneDepFix.item.state, 'ready');
    store.q("UPDATE items SET state = 'done' WHERE id = ?").run(doneDepFix.item.id);

    // addPlanFixItem attaches a fix item to pr-open plan and resolvePlanFeedback clears pendingBlocking (B1)
    store.kvSet(`plan-pr-feedback:${res.plan.id}`, JSON.stringify({ round: 1, seenIds: [], pendingBlocking: true, lastHeadSha: b }));
    resolvePlanFeedback(store, res.plan.id, { headSha: b, note: 'addressed out of band' }, 'owner');
    assert.equal(store.getPlanFeedback(res.plan.id).pendingBlocking, false);

    const fixAdded = addPlanFixItem(store, res.plan.id, {
      title: 'Address edge case',
      handoff: 'Fix edge case',
      allowlist: ['a.mjs'],
      depends_on: [item],
      acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
      task: fixtureTask(),
    }, 'foreman');
    assert.equal(fixAdded.item.plan_id, res.plan.id);
    assert.equal(fixAdded.item.state, 'ready');
    // markPlanMerged MUST refuse while the fix item is unsettled (Cubic #2)
    assert.throws(
      () => store.markPlanMerged(res.plan.id, { headSha: b, prNumber: 42, actor: 'foreman' }),
      /unsettled items/,
    );
    assert.equal(store.listPlanItems(res.plan.id).length, Object.keys(res.mapping).length + 2);

    // Move fix item to done so markPlanMerged can finish
    store.q("UPDATE items SET state = 'done' WHERE id = ?").run(fixAdded.item.id);

    store.markPlanMerged(res.plan.id, { headSha: b, prNumber: 42, actor: 'foreman' });
    assert.equal(store.getPlan(res.plan.id).state, 'merged');
    assert.equal(store.getItem(item).state, 'done');
  } finally { done(); }
});

test('deliveryFor re-validates corrupted persisted settings on read (B14) and supports ownerLogins (B5)', () => {
  const { store, done } = fresh('delivery-for-reval');
  try {
    saveSettings(store, {
      delivery: {
        enabled: true,
        ownerLogins: ['vkotios'],
        projects: { alpha: { ownerLogins: ['vkotios', 'maintainer-two'] } },
      },
    }, 'test');
    assert.deepEqual(deliveryFor(readSettings(store), 'alpha').ownerLogins, ['vkotios', 'maintainer-two']);

    store.setSetting('foreman', {
      delivery: {
        enabled: true,
        remote: '-bad',
        url: 'http://insecure.invalid/repo.git',
        draft: 'yes',
        reviewAgents: ['bad login!', 'valid[bot]', 'valid[bot]'],
        ownerLogins: ['-invalid'],
        prFeedbackRounds: 99,
        seniorReviewFiles: -5,
        seniorReviewMode: 'invalid-mode',
        provider: '../evil',
        merge: 'anything',
        projects: { alpha: { merge: 'magic', seniorReviewMode: 'bogus', provider: 'bad provider' } },
      },
    }, 'test');

    const safe = deliveryFor(readSettings(store), 'alpha');
    assert.equal(safe.remote, 'origin');
    assert.equal(safe.url, null);
    assert.equal(safe.draft, false);
    assert.deepEqual(safe.reviewAgents, ['valid[bot]']);
    assert.deepEqual(safe.ownerLogins, []);
    assert.equal(safe.prFeedbackRounds, 3);
    assert.equal(safe.seniorReviewFiles, 20);
    assert.equal(safe.seniorReviewMode, 'auto');
    assert.equal(safe.provider, 'github-gh');
    assert.equal(safe.merge, 'owner');
  } finally { done(); }
});
