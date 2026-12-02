import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveTask, compileSafePattern } from '../src/foreman/task-routing.mjs';
import { validateItem } from '../src/foreman/schema.mjs';
import path from 'node:path';
import { makeCase, waitFor } from './helpers.mjs';
import { makeRepo, craftFinishedRun } from './wf-helpers.mjs';
import { Store } from '../src/foreman/store.mjs';
import { addProject, enqueue } from '../src/foreman/api.mjs';
import { operatorRouteResolver } from '../src/foreman/operator-route.mjs';
import fs from 'node:fs';
import { Dispatcher } from '../src/foreman/dispatcher.mjs';
import { saveSettings } from '../src/foreman/settings.mjs';
import { DEFAULT_REVIEW_SETTINGS } from '../src/foreman/review-settings.mjs';
import { makeCall } from '../src/foreman/engine.mjs';
import { validateRoutingPolicy, selectRouting } from '../src/routing.mjs';
import { getUsage } from '../src/usage.mjs';
import { execFileSync } from 'node:child_process';

const task = { version: 1, type: 'helper', class: 'C2', size: 'S', risk: 'standard', tools: [], modalities: ['text'], contextTokens: 1000, capability: 'code' };

async function cloudFixture(t, c) {
  const routing = path.join(c.base, 'routing.json'), roster = path.join(c.base, 'roster.json'), quota = path.join(c.base, 'quota.json'), usage = path.join(c.base, 'usage.json'), values = path.join(c.base, 'values.json');
  const saved = Object.fromEntries(['ORCH_ROUTING_POLICY', 'ORCH_ROSTER', 'ORCH_QUOTA_POLICY'].map(k => [k, process.env[k]]));
  Object.assign(process.env, { ORCH_ROUTING_POLICY: routing, ORCH_ROSTER: roster, ORCH_QUOTA_POLICY: quota });
  t.after(() => { for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v; });
  const local = { cli: 'opencode', model: 'localai/qwen-3.8-flash-next' }, cloud = { cli: 'codex', model: 'cloud-model' };
  const profile = (id, route, billing, account) => ({ id, ...route, harnessVersion: '1', role: 'worker', account, billing, enabled: true, availability: { status: 'available', checkedAt: new Date().toISOString() }, qualification: { status: 'qualified', evidence: 'fixture' }, capability: 'code', supports: { types: ['helper'], classes: ['C2'], risks: ['standard', 'critical'], tools: [], modalities: ['text'], contextTokens: 1000 }, costRank: 0, latencyRank: 0 });
  fs.writeFileSync(roster, JSON.stringify({ models: [{ ...local, lane: 'local', family: 'qwen', workloads: ['implement'] }, { ...cloud, lane: 'cloud', family: 'cloud', workloads: ['implement'] }] }));
  fs.writeFileSync(routing, JSON.stringify({ version: 1, catalogVersion: 'fixture', availabilityMaxAgeMinutes: 60, preference: 'rotation', profiles: [profile('flash', local, 'local', 'local'), profile('cloud', cloud, 'subscription', 'a')] }));
  fs.writeFileSync(values, JSON.stringify({ remaining: 80 }));
  fs.writeFileSync(usage, JSON.stringify({ version: 1, pools: [{ id: 'a', provider: 'fixture', account: 'personal', workspace: 'default', billing: 'subscription', collector: { kind: 'json', command: process.execPath, args: [path.resolve('test/fixtures/quota-helper.mjs'), values], version: '1', source: 'json', accountFingerprint: 'a'.repeat(64) } }], bindings: [{ id: 'worker', role: 'worker', harness: cloud.cli, model: cloud.model, pool: 'a' }] }));
  fs.writeFileSync(quota, JSON.stringify({ version: 1, usageConfig: 'usage.json', stateRoot: 'shared-quota', pools: [{ id: 'a', windows: [{ id: 'session', unit: 'percent', controller: 5, review: 10, retry: 5, warn: 25 }] }], localRoutes: [{ cli: local.cli, model: local.model, role: 'worker', capability: 'code' }], routes: [{ binding: 'worker', capability: 'code', costs: { session: { XS: 5, S: 10, M: 20 } } }] }));
  await getUsage({ stateRoot: path.join(c.base, 'shared-quota'), configFile: usage, refresh: true });
  return { local, cloud };
}
test('project and critical scope rules only raise requirements', () => {
  assert.deepEqual(effectiveTask(task, ['src/payment/routes.js']), { task: { ...task, risk: 'critical' }, cloud: true });
  assert.deepEqual(effectiveTask(task, ['src/secret.js'], [{ pattern: 'secret', minClass: 'C4', cloud: true }]), { task: { ...task, class: 'C4', risk: 'critical' }, cloud: true });
  assert.equal(effectiveTask(task, ['src/plain.js']).cloud, false);
  assert.equal(task.risk, 'standard');
});

test('public intake persists task and refuses new task-less items', t => {
  const c = makeCase('foreman-task-input');
  const repo = path.join(c.base, 'repo');
  makeRepo(repo, { 'a.txt': 'a\n' });
  const store = Store.open(c.stateRoot);
  t.after(() => { store.close(); c.cleanup(); });
  addProject(store, { id: 'demo', repo }, 'test');
  const item = { project: 'demo', title: 'Test', allowlist: ['a.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }], handoff: 'Do work', task };
  assert.throws(() => enqueue(store, { ...item, task: undefined }, 'test'), /routing task is required/);
  const saved = enqueue(store, item, 'test');
  assert.deepEqual(store.getItem(saved.id).spec.task, task);
  assert.equal(store.getItem(saved.id).capability, 'code');
});
test('task fields cannot conflict with item fields', () => {
  const item = { project: 'demo', title: 'Test', allowlist: ['src/a.js'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }], handoff: 'Do work', task };
  assert.equal(validateItem(item).item.task.class, 'C2');
  assert.equal(validateItem({ ...item, class: 'C3' }).ok, false);
  assert.equal(validateItem({ ...item, size: 'M' }).ok, false);
  assert.equal(validateItem({ ...item, task: { ...task, size: 'XS' } }).item.size, 'XS');
});

test('same-model efforts are distinct profiles and remain one reviewer identity', () => {
  const common = { cli: 'codex', model: 'neon', harnessVersion: '1', role: 'reviewer', account: 'a', billing: 'subscription', enabled: true,
    availability: { status: 'available', checkedAt: new Date().toISOString() }, qualification: { status: 'qualified', evidence: 'fixture' }, capability: 'code',
    supports: { types: ['helper'], classes: ['C2'], risks: ['standard'], tools: [], modalities: ['text'], contextTokens: 1000 }, costRank: 0, latencyRank: 0 };
  const policy = validateRoutingPolicy({ version: 1, catalogVersion: 'fixture', availabilityMaxAgeMinutes: 60, preference: 'rotation', profiles: [
    { ...common, id: 'medium', launch: { agent: null, effort: 'medium', flags: [] } },
    { ...common, id: 'high', launch: { agent: null, effort: 'high', flags: [] } },
  ] });
  const decision = selectRouting({ policy, task, role: 'reviewer', candidates: [{ cli: 'codex', model: 'neon', runs: 0 }], implementerModels: ['neon'] });
  assert.equal(decision.status, 'no-eligible-route');
  assert.ok(decision.profiles.every(p => p.reasons.includes('implementer model cannot review itself')));
});

test('public task dispatch selects and records the configured qualified local route', async t => {
  const c = makeCase('foreman-task-dispatch'), repo = path.join(c.base, 'repo');
  makeRepo(repo, { 'a.txt': 'a\n' });
  const store = Store.open(c.stateRoot), routing = path.join(c.base, 'routing.json'), roster = path.join(c.base, 'roster.json');
  const saved = { ORCH_ROUTING_POLICY: process.env.ORCH_ROUTING_POLICY, ORCH_ROSTER: process.env.ORCH_ROSTER };
  process.env.ORCH_ROUTING_POLICY = routing; process.env.ORCH_ROSTER = roster;
  t.after(() => { store.close(); c.cleanup(); for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v; });
  const model = 'localai/qwen-3.8-flash-next';
  fs.writeFileSync(roster, JSON.stringify({ models: [{ cli: 'opencode', model, lane: 'local', family: 'qwen', workloads: ['implement'] }] }));
  fs.writeFileSync(routing, JSON.stringify({ version: 1, catalogVersion: 'fixture', availabilityMaxAgeMinutes: 60, preference: 'rotation', profiles: [{ id: 'flash', cli: 'opencode', model, harnessVersion: '1', role: 'worker', account: 'local', billing: 'local', enabled: true, availability: { status: 'available', checkedAt: new Date().toISOString() }, qualification: { status: 'qualified', evidence: 'fixture' }, capability: 'code', supports: { types: ['helper'], classes: ['C2'], risks: ['standard'], tools: [], modalities: ['text'], contextTokens: 1000 }, costRank: 0, latencyRank: 0 }] }));
  addProject(store, { id: 'demo', repo }, 'test');
  saveSettings(store, { defaultRoute: { cli: 'opencode', model } }, 'test');
  store.ensureGoal('demo', 'g1', 'test'); store.setGoalStatus('demo', 'g1', 'approved', 'test');
  const item = enqueue(store, { project: 'demo', goal_ref: 'g1', title: 'Test', allowlist: ['a.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }], handoff: 'Do work', task }, 'test');
  const realCall = makeCall(c.stateRoot);
  /** @type {any} */ let launch;
  const d = new Dispatcher({ store, stateRoot: c.stateRoot, call: async (argv, options) => {
    if (argv[0] !== 'run') return realCall(argv, options);
    launch = argv;
    const dir = argv[argv.indexOf('--dir') + 1];
    const baseline = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    const id = craftFinishedRun(c.stateRoot, { dir, baseline, allow: ['a.txt'], wp: item.id, slice: argv[argv.indexOf('--slice') + 1],
      extra: { routing: { profile: 'flash', cli: 'opencode', model, task } } });
    return { ok: true, out: { id, admission: 'acquired' } };
  }, occupancy: async () => ({ serial: false, free: 1 }) });
  await d.launchNext(d.settings);
  assert.ok(launch, JSON.stringify(store.getItem(item.id)));
  assert.equal(launch[launch.indexOf('--profile') + 1], 'flash');
  assert.deepEqual(JSON.parse(fs.readFileSync(launch[launch.indexOf('--task') + 1], 'utf8')), task);
  assert.equal(store.currentRun(item.id).route.model, model);
  assert.deepEqual(store.currentRun(item.id).route.task, task);
  const run = store.currentRun(item.id);
  const findings = [{ id: 'F1', path: 'a.txt' }];
  const correction = { kind: 'defect', item: store.getItem(item.id), run, findings, settings: d.settings };
  assert.deepEqual(await d.resolveCorrection(correction), { tier: 'T0', route: run.route, findings: [{ ...findings[0], blocking: true }] });
  assert.equal(await d.resolveCorrection({ ...correction, run: { ...run, route: { ...run.route, profile: 'different' } } }), null);
});

test('critical public item launches qualified cloud first with its effective task and tier', async t => {
  const c = makeCase('foreman-critical-route'), repo = path.join(c.base, 'repo');
  makeRepo(repo, { 'payments/a.txt': 'a\n' });
  const store = Store.open(c.stateRoot); t.after(() => { store.close(); c.cleanup(); });
  const { local, cloud } = await cloudFixture(t, c);
  addProject(store, { id: 'demo', repo }, 'test');
  store.ensureGoal('demo', 'g1', 'test'); store.setGoalStatus('demo', 'g1', 'approved', 'test');
  const review = structuredClone(DEFAULT_REVIEW_SETTINGS);
  review.tiers.T1.implementers = [cloud];
  store.setSetting('foreman', { defaultRoute: local, review }, 'test');
  const item = enqueue(store, { project: 'demo', goal_ref: 'g1', title: 'Payment', allowlist: ['payments/a.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }], handoff: 'Do work', task }, 'test');
  const realCall = makeCall(c.stateRoot);
  /** @type {any} */ let launch;
  const d = new Dispatcher({ store, stateRoot: c.stateRoot, call: async (argv, options) => {
    if (argv[0] !== 'run') return realCall(argv, options);
    launch = argv; return { ok: true, out: { id: '20261201-120000-fedcba', admission: 'acquired' } };
  }, occupancy: async () => ({ serial: false, free: 1 }) });
  await d.launchNext(d.settings);
  assert.ok(launch, JSON.stringify(store.getItem(item.id)));
  assert.equal(launch[launch.indexOf('--model') + 1], cloud.model);
  assert.equal(launch[launch.indexOf('--profile') + 1], 'cloud');
  assert.equal(JSON.parse(fs.readFileSync(launch[launch.indexOf('--task') + 1], 'utf8')).risk, 'critical');
  const run = store.currentRun(item.id);
  assert.equal(run.route.task.risk, 'critical');
  assert.equal(JSON.parse(store.kvGet(`correction-run:${run.id}`)).tier, 'T1');
});

test('attributable acceptance failure escalates local work to qualified cloud without switching gateway', { timeout: 120000 }, async t => {
  const c = makeCase('foreman-task-escalation'), repo = path.join(c.base, 'repo');
  makeRepo(repo, { 'a.txt': 'baseline\n' });
  const store = Store.open(c.stateRoot); t.after(() => { store.close(); c.cleanup(); });
  const { local, cloud } = await cloudFixture(t, c);
  addProject(store, { id: 'demo', repo }, 'test');
  store.ensureGoal('demo', 'g1', 'test'); store.setGoalStatus('demo', 'g1', 'approved', 'test');
  /** @type {any} */ const review = structuredClone(DEFAULT_REVIEW_SETTINGS);
  review.enabled = true; review.projects = ['demo']; review.riskPaths = { demo: [] }; review.maxFailedAttempts = 1;
  review.tiers.T1.implementers = [cloud];
  store.setSetting('foreman', { defaultRoute: local, review }, 'test');
  const script = "if(require('fs').readFileSync('a.txt','utf8').includes('changed')) {console.error('failure: changed'); process.exit(1)}";
  const item = enqueue(store, { project: 'demo', goal_ref: 'g1', title: 'Test', allowlist: ['a.txt'], acceptance: [{ kind: 'command', argv: ['node', '-e', script] }], handoff: 'Do work', task }, 'test');
  const realCall = makeCall(c.stateRoot), launches = [];
  const d = new Dispatcher({ store, stateRoot: c.stateRoot, reviewQualified: () => true, call: async (argv, options) => {
    if (argv[0] !== 'run') return realCall(argv, options);
    launches.push(argv);
    const dir = argv[argv.indexOf('--dir') + 1], baseline = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    const selectedTask = JSON.parse(fs.readFileSync(argv[argv.indexOf('--task') + 1], 'utf8'));
    if (launches.length === 1) fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
    const id = craftFinishedRun(c.stateRoot, { dir, baseline, allow: ['a.txt'], wp: item.id, slice: argv[argv.indexOf('--slice') + 1], extra: { routing: { task: selectedTask, billing: launches.length === 1 ? 'local' : 'subscription' }, model_requested: argv[argv.indexOf('--model') + 1] } });
    fs.writeFileSync(path.join(c.stateRoot, 'runs', id, 'stdout.log'), 'Completed fixture work.\n');
    return { ok: true, out: { id, admission: 'acquired' } };
  }, occupancy: async () => ({ serial: false, free: 1 }) });
  await waitFor(async () => { await d.tick(); return launches.length >= 2 || store.getItem(item.id).state === 'parked'; }, { timeoutMs: 90000, intervalMs: 200, what: 'cloud escalation' });
  assert.equal(launches.length, 2, JSON.stringify(store.getItem(item.id)));
  assert.equal(launches[0][launches[0].indexOf('--model') + 1], local.model);
  assert.equal(launches[1][launches[1].indexOf('--model') + 1], cloud.model);
  assert.equal(launches[1][launches[1].indexOf('--profile') + 1], 'cloud');
  assert.deepEqual(store.currentRun(item.id).route.task, task);
  assert.equal(JSON.parse(store.kvGet(`review-attempts:${item.id}:T0`))[0].decision, 'escalate');
});

test('foreman review launch binds the effective routing task and the profile launch selectors', { timeout: 150000 }, async t => {
  const c = makeCase('foreman-review-routing'), repo = path.join(c.base, 'repo');
  makeRepo(repo, { 'README.md': 'r\n' });
  const store = Store.open(c.stateRoot), routing = path.join(c.base, 'routing.json'), roster = path.join(c.base, 'roster.json');
  const saved = { ORCH_ROUTING_POLICY: process.env.ORCH_ROUTING_POLICY, ORCH_ROSTER: process.env.ORCH_ROSTER };
  process.env.ORCH_ROUTING_POLICY = routing; process.env.ORCH_ROSTER = roster;
  t.after(() => { store.close(); c.cleanup(); for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : process.env[k] = v; });
  const model = 'localai/qwen-3.8-flash-next', reviewerModel = 'cloud/reviewer-neon';
  const common = { harnessVersion: '1', account: 'local', billing: 'local', enabled: true,
    availability: { status: 'available', checkedAt: new Date().toISOString() }, qualification: { status: 'qualified', evidence: 'fixture' },
    capability: 'code', supports: { types: ['helper'], classes: ['C2'], risks: ['standard'], tools: [], modalities: ['text'], contextTokens: 1000 }, costRank: 0, latencyRank: 0 };
  fs.writeFileSync(roster, JSON.stringify({ models: [
    { cli: 'opencode', model, lane: 'local', family: 'qwen', workloads: ['implement'] },
    { cli: 'codex', model: reviewerModel, lane: 'cloud', family: 'revfam', workloads: ['review'] }] }));
  fs.writeFileSync(routing, JSON.stringify({ version: 1, catalogVersion: 'fixture', availabilityMaxAgeMinutes: 60, preference: 'rotation', profiles: [
    { ...common, id: 'flash', cli: 'opencode', model, role: 'worker', launch: { agent: null, effort: null, flags: [] } },
    { ...common, id: 'rev-high', cli: 'codex', model: reviewerModel, role: 'reviewer', billing: 'subscription', account: 'a', launch: { agent: 'reviewer-agent', effort: 'high', flags: ['--strict', '--blind'] } },
  ] }));
  addProject(store, { id: 'demo', repo }, 'test');
  store.ensureGoal('demo', 'g1', 'test'); store.setGoalStatus('demo', 'g1', 'approved', 'test');
  /** @type {any} */ const review = structuredClone(DEFAULT_REVIEW_SETTINGS);
  review.enabled = true; review.projects = ['demo']; review.riskPaths = { demo: [] };
  review.capability = 'review-only-cap';
  review.tiers.T1.reviewers = [{ cli: 'codex', model: reviewerModel, profile: 'rev-high' }];
  store.setSetting('foreman', { defaultRoute: { cli: 'opencode', model }, review }, 'test');
  const item = enqueue(store, { project: 'demo', goal_ref: 'g1', title: 'Test', allowlist: ['out.txt'],
    acceptance: [{ kind: 'command', argv: ['node', '-v'] }], handoff: 'Do work', task }, 'test');
  const realCall = makeCall(c.stateRoot);
  /** @type {any} */ let reviewArgv = null;
  const d = new Dispatcher({ store, stateRoot: c.stateRoot, reviewQualified: () => true,
    reviewRouteFacts: () => ({ risk: 'standard', implementerModels: [{ model, family: 'qwen' }],
      routes: [{ cli: 'codex', model: reviewerModel, family: 'revfam', available: true, taskFit: true, quota: 'eligible' }] }),
    call: async (argv, options) => {
      if (argv[0] === 'run') {
        const dir = argv[argv.indexOf('--dir') + 1];
        const baseline = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
        fs.writeFileSync(path.join(dir, 'out.txt'), 'implementation\n');
        const id = craftFinishedRun(c.stateRoot, { dir, baseline, allow: ['out.txt'], wp: item.id, slice: argv[argv.indexOf('--slice') + 1],
          extra: { routing: { profile: 'flash', cli: 'opencode', model, task, billing: 'local' } } });
        fs.writeFileSync(path.join(c.stateRoot, 'runs', id, 'stdout.log'), 'Completed fixture work.\n');
        return { ok: true, out: { id, admission: 'acquired' } };
      }
      if (argv[0] === 'review' && argv.includes('--prompt')) {
        reviewArgv = argv;
        return { ok: true, out: { review_id: 'rv-routing', status: 'running', run_id: 'review-run-1' } };
      }
      return realCall(argv, options);
    }, occupancy: async () => ({ serial: false, free: 1 }) });
  await waitFor(async () => {
    await d.tick();
    return reviewArgv || store.getItem(item.id).state === 'parked';
  }, { timeoutMs: 90000, intervalMs: 300, what: 'the routed review launch' });
  assert.ok(reviewArgv, store.getItem(item.id).park_reason || store.getItem(item.id).state);
  assert.equal(reviewArgv[0], 'review');
  assert.equal(reviewArgv[reviewArgv.indexOf('--reviewer') + 1], 'codex');
  assert.equal(reviewArgv[reviewArgv.indexOf('--model') + 1], reviewerModel);
  assert.equal(reviewArgv[reviewArgv.indexOf('--profile') + 1], 'rev-high');
  const taskPath = reviewArgv[reviewArgv.indexOf('--task') + 1];
  assert.ok(taskPath.includes('review-packets') && taskPath.endsWith('-task.json'), taskPath);
  assert.deepEqual(JSON.parse(fs.readFileSync(taskPath, 'utf8')), task);
  assert.equal(reviewArgv[reviewArgv.indexOf('--agent') + 1], 'reviewer-agent');
  assert.equal(reviewArgv[reviewArgv.indexOf('--effort') + 1], 'high');
  assert.equal(reviewArgv[reviewArgv.indexOf('--capability') + 1], task.capability);
  assert.deepEqual(reviewArgv.map((a, i) => a === '--flag' ? reviewArgv[i + 1] : null).filter(Boolean), ['--strict', '--blind']);
  const row = store.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(item.id);
  assert.equal(row.state, 'running');
  assert.equal(row.review_id, 'rv-routing');

  assert.throws(() => compileSafePattern('^(a/)*'.repeat(20) + '$'), /too many unbounded quantifiers/);
});

test('operatorRouteResolver accepts unpinned tier entries and enforces pinned profile changes', async t => {
  const c = makeCase('foreman-operator-route'), repo = path.join(c.base, 'repo');
  makeRepo(repo, { 'a.txt': 'baseline\n' });
  const store = Store.open(c.stateRoot); t.after(() => { store.close(); c.cleanup(); });
  const { local, cloud } = await cloudFixture(t, c);
  addProject(store, { id: 'demo', repo }, 'test');
  store.ensureGoal('demo', 'g1', 'test'); store.setGoalStatus('demo', 'g1', 'approved', 'test');
  const review = structuredClone(DEFAULT_REVIEW_SETTINGS);
  review.tiers.T1.implementers = [cloud];
  store.setSetting('foreman', { defaultRoute: local, review }, 'test');
  const item = enqueue(store, { project: 'demo', goal_ref: 'g1', title: 'Operator route', allowlist: ['a.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }], handoff: 'Do work', task }, 'test');
  const baseline = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const runId = craftFinishedRun(c.stateRoot, { dir: repo, baseline, allow: ['a.txt'], wp: item.id, slice: item.id, extra: { routing: { task, billing: 'local' } } });
  const started = store.updateRun(store.startRun(item.id, local, 'test').id, { run_id: runId });
  const resolve = await operatorRouteResolver(store, item.id, c.stateRoot);
  const resolved = resolve({ kind: 'finding', run: started, row: { id: 'F1' }, answers: [{ id: 'F1', status: 'confirmed' }] });
  assert.equal(resolved?.tier, 'T1');
  assert.equal(resolved?.route.profile, 'cloud');
  const changed = structuredClone(review);
  changed.tiers.T1.implementers = [{ ...cloud, profile: 'other' }];
  store.setSetting('foreman', { defaultRoute: local, review: changed }, 'test');
  assert.equal(resolve({ kind: 'finding', run: started, row: { id: 'F1' }, answers: [{ id: 'F1', status: 'confirmed' }] }), null);
  const pinned = structuredClone(review);
  pinned.tiers.T1.implementers = [{ ...cloud, profile: 'cloud' }];
  store.setSetting('foreman', { defaultRoute: local, review: pinned }, 'test');
  assert.equal(resolve({ kind: 'finding', run: started, row: { id: 'F1' }, answers: [{ id: 'F1', status: 'confirmed' }] })?.route.profile, 'cloud');
});
