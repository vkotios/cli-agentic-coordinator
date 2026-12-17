// Foreman stage B: the dispatcher end to end with orch's fake worker in temporary repositories.
// The pilot repositories are never touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeCase, keeperLines, waitFor, TEST_ROOT } from './helpers.mjs';
import { makeRepo, craftFinishedRun } from './wf-helpers.mjs';
import { Store } from '../src/foreman/store.mjs';
import { Dispatcher } from '../src/foreman/dispatcher.mjs';
import { launchReview } from '../src/foreman/review-dispatch.mjs';
import { makeCall } from '../src/foreman/engine.mjs';
import { acceptItem, addProject, approvePlan, requeueItem, validateReviewFindings, showOperatorReview, startOperatorReview, validateOperatorReview, overrideOperatorReviewChanges, listSupersededAttempts, cleanupSupersededAttempt } from '../src/foreman/api.mjs';
import { validatePlan, planSha256 } from '../src/foreman/schema.mjs';
import { enqueueLegacyFixture } from './foreman-fixtures.mjs';
import { parseReviewReport } from '../src/foreman/review-report.mjs';
import { saveSettings } from '../src/foreman/settings.mjs';
import { readLedger } from '../src/ledger.mjs';
import { cmdForeman } from '../src/foreman/commands.mjs';
import { gitSafe } from '../src/foreman/git.mjs';
import { readClaim } from '../src/claims.mjs';
import { loadConfig } from '../src/config.mjs';
import { DEFAULT_REVIEW_SETTINGS } from '../src/foreman/review-settings.mjs';

const NODE_OK = ['node', '-e', "process.exit(require('fs').existsSync('out.txt') ? 0 : 1)"];

test('lane-busy correction retains its intent; manual requeue archives its retry history', async (t) => {
  const { store, make } = setup(t, 'fm-correction-busy');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const run = store.startRun(it.id, it.spec.route, 'foreman');
  const intent = { status: 'consumed', claimToken: 'original-token', reviewId: 1 };
  store.kvSet(`correction:${it.id}`, JSON.stringify(intent));
  store.kvSet(`correction-run:${run.id}`, JSON.stringify({ tier: 'T1', source: { snapshot: 'bound' } }));
  store.kvSet(`review-attempts:${it.id}:T1`, '[{"evidence":"retained"}]');
  let releases = 0;
  const d = make({ call: async argv => { if (argv[0] === 'release') releases++; return { ok: true }; } });
  await d.returnLaneBusy(it, run, d.settings);
  assert.equal(store.getItem(it.id).state, 'parked');
  assert.deepEqual(JSON.parse(store.kvGet(`correction:${it.id}`)), intent);
  assert.equal(releases, 0);
  requeueItem(store, it.id, 'test');
  assert.equal(store.getItem(it.id).state, 'ready');
  assert.equal(store.kvGet(`correction:${it.id}`), null);
  assert.equal(store.kvGet(`review-attempts:${it.id}:T1`), null);
  assert.equal(store.kvGet(`review-attempts-archive:${it.id}:${run.attempt}:T1`), '[{"evidence":"retained"}]');
});

test('validated parsed defect launches a fresh bound escalation', { timeout: 150000 }, async (t) => {
  const { store, call, make } = setup(t, 'fm-fresh-escalation');
  const it = enqueueLegacyFixture(store, item({ review: 'full' }), 'test');
  const first = make.review();
  assert.equal((await drive(first, store, it.id, ['reviewing', 'parked'])).state, 'reviewing');
  const row = store.q('SELECT * FROM reviews WHERE item = ?').get(it.id);
  store.prepareReview(it.id, row); store.attachReview(it.id, row, 'rv-escalate');
  const finding = id => ({ id, kind: 'defect', severity: 'high', in_scope: true, path: 'out.txt', line: 1,
    claim: `Fault ${id}`, evidence: 'out.txt:1', expected: 'Correct output', spec_ref: null,
    category: 'off-spec done', failure_scenario: 'Incorrect output' });
  const parsed = parseReviewReport('```orch-review\n' + JSON.stringify({ nonce: row.nonce, verdict: 'changes-required',
    findings: [finding('F1'), finding('F2')], rubrics: [], coverage: ['reviewed'], limitations: [] }) + '\n```',
  { nonce: row.nonce, changedPaths: ['out.txt'], allowlist: ['out.txt'], handoff: it.spec.handoff, rubricCount: 0, ignoreCase: false });
  assert.equal(parsed.verdict, 'changes-required');
  store.finishReview(it.id, row, 'rv-escalate', { outcome: 'validate-findings', containment: 'clear', unresolved: false, verdict: parsed.verdict,
    findings: { blocking: parsed.blocking, needsValidation: parsed.needsValidation } }, {}, { autoReview: true }, 'foreman');
  const identity = { ...row, review_id: 'rv-escalate' };
  const answers = [{ id: 'blocking:F1', status: 'confirmed', note: 'reproduced' }, { id: 'blocking:F2', status: 'refuted', note: 'not present' }];
  const route = { cli: 'fake', model: 'escalated-model' };
  assert.equal(validateReviewFindings(store, it.id, identity, answers, 'foreman', () => ({ identity, confirmedIds: ['blocking:F1'], tier: 'T1', route })).item.state, 'ready');
  const intent = JSON.parse(store.kvGet(`correction:${it.id}`));
  assert.equal(intent.mode, 'fresh');
  assert.match(intent.contract, /Fault F1/); assert.doesNotMatch(intent.contract, /Fault F2|already in this worktree/);
  assert.throws(() => store.startRun(it.id, { cli: 'fake', model: 'default' }, 'foreman', intent), /stale/);
  let ran = false;
  const d = make({ occupancy: async () => ({ serial: false, free: 1 }), call: async (argv, options) => {
    if (argv[0] === 'run') {
      ran = true;
      assert.equal(argv[argv.indexOf('--model') + 1], route.model);
      assert.equal(options.expectedClaimToken, row.claim_token);
      assert.equal(fs.existsSync(path.join(argv[argv.indexOf('--dir') + 1], 'out.txt')), false);
      assert.equal(fs.readFileSync(argv[argv.indexOf('--handoff') + 1], 'utf8'), intent.contract);
      return { ok: true, out: { id: 'fresh-worker', admission: 'acquired' } };
    }
    return call(argv, options);
  } });
  await d.launchNext(d.settings);
  assert.equal(ran, true, store.getItem(it.id).park_reason);
  assert.equal(JSON.parse(store.kvGet(`correction:${it.id}`)).status, 'consumed');
});

for (const scenario of ['initial', 'repair', 'cloud']) test(`advice intent launches the carried snapshot on its trusted route${scenario === 'repair' ? ' and repairs its report' : scenario === 'cloud' ? ' and completes a cloud round' : ''}`, { timeout: 150000 }, async (t) => {
  const repair = scenario === 'repair';
  const { c, store, call, make } = setup(t, 'fm-bound-advice');
  const it = enqueueLegacyFixture(store, item({ review: 'full' }), 'test');
  const first = make.review();
  const reviewed = await drive(first, store, it.id, ['reviewing', 'parked']);
  assert.equal(reviewed.state, 'reviewing', reviewed.park_reason);
  const row = store.q('SELECT * FROM reviews WHERE item = ?').get(it.id);
  store.prepareReview(it.id, row); store.attachReview(it.id, row, 'rv-advice');
  const route = { cli: repair ? 'codex' : 'fake', model: 'local-advice' };
  const result = { outcome: 'park-unresolved', containment: 'clear', unresolved: true, verdict: 'advised', findings: { advice: [{ id: 'I1', kind: 'improvement', claim: 'Simplify' }] }, adviceEvidence: { acceptance: [], changedPaths: ['out.txt'] } };
  const finished = store.finishReview(it.id, row, 'rv-advice', result, { reviewerCli: 'fake', requestedModel: 'advisor', actualModel: 'advisor', identitySource: 'runtime-reported' }, { autoReview: true, adviceRoute: { tier: 'T0', route } }, 'foreman');
  assert.equal(finished.item.state, 'ready');
  const intent = JSON.parse(store.kvGet(`correction:${it.id}`));
  let ran = false, repairRun = null, originalRun = null;
  const session = '00000000-0000-7000-8000-000000000003';
  const d = make({ occupancy: async () => ({ serial: false, free: 1 }), call: async (argv, options) => {
    if (argv[0] === 'resume') {
      assert.equal(argv[1], originalRun);
      assert.equal(options.expectedClaimToken, row.claim_token);
      const evidence = path.join(c.base, `rollout-${session}.jsonl`);
      if (!fs.existsSync(evidence)) fs.writeFileSync(evidence, '{}\n');
      const wt = store.currentRun(it.id).worktree;
      const observed = { provider: 'codex', id: session, cwd: wt, evidence };
      repairRun = craftFinishedRun(c.stateRoot, { dir: wt, baseline: row.baseline, allow: ['out.txt'], wp: it.id, extra: {
        cli: 'codex', role: 'implement', continued_from: originalRun, model_actual: route.model, model_mismatch: false,
        session_verified: true, model_verified: true, session_observed: observed, session_identity: observed, session_key: `codex\n${session}`,
      } });
      return { ok: true, out: { id: repairRun, admission: 'acquired' } };
    }
    if (argv[0] === 'run') {
      ran = true;
      assert.equal(options.expectedClaimToken, row.claim_token);
      assert.equal(argv[argv.indexOf('--model') + 1], route.model);
      assert.equal(fs.readFileSync(path.join(argv[argv.indexOf('--dir') + 1], 'out.txt'), 'utf8').replace(/\r\n/g, '\n'), fs.readFileSync(path.join(store.getRun(row.run_row_id).worktree, 'out.txt'), 'utf8').replace(/\r\n/g, '\n'));
      assert.match(fs.readFileSync(argv[argv.indexOf('--handoff') + 1], 'utf8'), /I1: APPLIED/);
      const wt = argv[argv.indexOf('--dir') + 1];
      if (scenario !== 'cloud') fs.rmSync(path.join(wt, 'out.txt'));
      const evidence = path.join(c.base, `rollout-${session}.jsonl`);
      if (repair) fs.writeFileSync(evidence, '{}\n');
      const observed = { provider: 'codex', id: session, cwd: wt, evidence };
      const id = craftFinishedRun(c.stateRoot, { dir: wt, baseline: row.baseline, allow: ['out.txt'], wp: it.id, slice: argv[argv.indexOf('--slice') + 1], extra: repair ? {
        cli: 'codex', model_requested: route.model, model_actual: route.model, model_mismatch: false, continuation_policy: { flags: [] },
        session_verified: true, model_verified: true, session_observed: observed, session_identity: observed, session_key: `codex\n${session}`,
        launch_binding: { argv: ['exec'], exe: 'x', cwd: wt, role: 'implement', muse_sandbox: null, claude_tools: null, claude_permission_mode: null, codex_sandbox: 'workspace-write', scope: null, agent: null, flags: [], effort: null, max_turns: null, max_price: null, allow_non_ascii: false },
      } : {} });
      originalRun = id;
      return { ok: true, out: { id, admission: 'acquired' } };
    }
    if (argv[0] === 'scope') return { ok: true, exitCode: 0, out: { result: 'clean' } };
    if (argv[0] === 'result') return { ok: true, out: { id: argv[1], status: 'completed', model_requested: route.model, model_actual: route.model, final_message: repair && argv[1] !== repairRun ? 'malformed' : 'I1: APPLIED simplified output' } };
    return call(argv, options);
  } });
  await d.launchNext(d.settings);
  assert.equal(ran, true, store.getItem(it.id).park_reason);
  assert.equal(JSON.parse(store.kvGet(`correction:${it.id}`)).status, 'consumed');
  assert.deepEqual(intent.improvementIds, ['I1']);
  assert.equal(store.getItem(it.id).state, 'running', store.getItem(it.id).park_reason);
  const run = store.currentRun(it.id);
  if (scenario === 'cloud') {
    const binding = JSON.parse(store.kvGet(`correction-run:${run.id}`));
    store.kvSet(`correction-run:${run.id}`, JSON.stringify({ ...binding, stage: 'cloud' }));
  }
  store.transition(it.id, 'verifying', { actor: 'foreman' });
  if (repair || scenario === 'cloud') d.reviewQualified = () => true;
  await d.verify(store.getItem(it.id), run, d.settings);
  if (repair) { assert.equal(store.getItem(it.id).state, 'verifying', store.getItem(it.id).park_reason); await d.verify(store.getItem(it.id), run, d.settings); }
  if (repair) assert.equal(store.getItem(it.id).attempt, run.attempt, 'format repair is not a new quality attempt');
  if (scenario === 'cloud') {
    assert.equal(store.getItem(it.id).state, 'needs-review', store.getItem(it.id).park_reason);
    assert.equal(JSON.parse(store.kvGet(`advice-episode:${row.id}`)).history.at(-1).kind, 'cloud-implementation');
    assert.equal(store.q('SELECT COUNT(*) AS n FROM reviews WHERE item = ?').get(it.id).n, 1);
    return;
  }
  assert.equal(store.getItem(it.id).state, 'reviewing', store.getItem(it.id).park_reason);
  const assessment = store.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(it.id);
  const evidence = JSON.parse(store.kvGet(`advice-assessment:${assessment.id}`));
  assert.equal(evidence.post.acceptance[0].status, 'fail');
  assert.equal(evidence.responses.responses.I1.status, 'APPLIED');
  assert.equal(store.events({ item: it.id }).filter(e => e.kind === 'item-needs-review').length, 0);
  d.reviewQualified = () => true;
  d.reviewRouteFacts = () => ({ risk: 'standard', implementerModels: [{ model: 'localai/qwen3-coder-30b', family: 'original' }, { model: route.model, family: 'worker' }], routes: [{ cli: 'fake', model: 'advisor', family: 'advisor', available: true, taskFit: true, quota: 'eligible' }] });
  const settings = d.settings;
  settings.review.tiers.T1.reviewers = [{ cli: 'fake', model: 'advisor' }];
  await launchReview(d, settings);
  assert.equal(store.getItem(it.id).state, 'parked');
  assert.match(store.getItem(it.id).park_reason, /independent advice assessment route unavailable|advice assessment implementer identity unavailable/);
});

test('bound correction carries the reviewed tree and launches its exact contract', { timeout: 150000 }, async (t) => {
  const { store, call, make } = setup(t, 'fm-bound-correction');
  const it = enqueueLegacyFixture(store, item({ review: 'full' }), 'test');
  const first = make.review();
  const reviewed = await drive(first, store, it.id, ['reviewing', 'parked']);
  assert.equal(reviewed.state, 'reviewing', reviewed.park_reason);
  const row = store.q('SELECT * FROM reviews WHERE item = ?').get(it.id);
  store.prepareReview(it.id, row); store.attachReview(it.id, row, 'rv-correction');
  const finding = { id: 'F1', kind: 'defect', severity: 'High', in_scope: true, path: 'out.txt', line: 1,
    claim: 'Output is wrong', expected: 'Correct output', evidence: 'Observed output' };
  const required = { ...finding, blocking: true };
  const route = store.getRun(row.run_row_id).route;
  const result = { outcome: 'send-back', containment: 'clear', unresolved: false, verdict: 'changes-required', findings: { blocking: [finding], needsValidation: [] } };
  store.finishReview(it.id, row, 'rv-correction', result, {}, { autoReview: true, maxFailedAttempts: 3,
    correction: { tier: 'local', route, findings: [required], attempt: { outcome: 'defect', findings: [{ key: 'F1', substantiveEdit: true }] } } }, 'foreman');
  const intent = JSON.parse(store.kvGet(`correction:${it.id}`));
  const refused = await call(['worktree', 'create', '--repo', store.getProject('alpha').repo, '--wp', it.id,
    '--slice', 'stale', '--by', 'foreman', '--base', row.baseline], { expectedClaimToken: 'wrong-token' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'claim-changed');
  store.q('UPDATE reviews SET nonce = ? WHERE id = ?').run('changed', row.id);
  assert.throws(() => store.startRun(it.id, route, 'foreman', intent), /stale/);
  store.q('UPDATE reviews SET nonce = ? WHERE id = ?').run(row.nonce, row.id);
  let ran = false;
  const boundCall = async (argv, options) => {
    if (argv[0] === 'run') {
      ran = true;
      assert.equal(options.expectedClaimToken, row.claim_token);
      assert.equal(argv[argv.indexOf('--model') + 1], route.model);
      const wt = argv[argv.indexOf('--dir') + 1];
      assert.equal(fs.readFileSync(path.join(wt, 'out.txt'), 'utf8'), fs.readFileSync(path.join(store.getRun(row.run_row_id).worktree, 'out.txt'), 'utf8'));
      assert.equal(fs.readFileSync(argv[argv.indexOf('--handoff') + 1], 'utf8'), intent.contract);
      return { ok: true, out: { id: 'correction-worker', admission: 'acquired' } };
    }
    if (argv[0] === 'worktree') assert.equal(options.expectedClaimToken, row.claim_token);
    return call(argv, options);
  };
  const d = make({ call: boundCall, occupancy: async () => ({ serial: false, free: 1 }) });
  await d.launchNext(d.settings);
  assert.equal(ran, true, store.getItem(it.id).park_reason);
  assert.equal(JSON.parse(store.kvGet(`correction:${it.id}`)).status, 'consumed');
  assert.throws(() => store.startRun(it.id, route, 'foreman', intent), /stale/);
});

function item(over = {}) {
  return {
    project: 'alpha',
    title: 'write out.txt',
    goal_ref: 'g1',
    handoff: 'TASK: create out.txt\nFILES YOU MAY EDIT: out.txt',
    allowlist: ['out.txt'],
    acceptance: [{ kind: 'command', argv: NODE_OK }],
    size: 'XS',
    route: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--write-file', 'out.txt'] },
    ...over,
  };
}

/** A case with its own repo, store, and the fake worker wired into this process's environment. */
function setup(t, name, /** @type {{settings?: any}} */ { settings } = {}) {
  const c = makeCase(name);
  const saved = {};
  for (const key of ['ORCH_STATE_ROOT', 'ORCH_LANE_ID', 'ORCH_ALLOW_FAKE', 'ORCH_FAKE_WORKER']) {
    saved[key] = process.env[key];
    process.env[key] = c.env[key];
  }
  const repo = path.join(c.base, 'repo');
  makeRepo(repo, { 'README.md': 'r\n' });
  const store = Store.open(c.stateRoot);
  addProject(store, { id: 'alpha', repo }, 'test');
  store.ensureGoal('alpha', 'g1', 'test');
  store.setGoalStatus('alpha', 'g1', 'approved', 'test');
  if (settings) saveSettings(store, settings, 'test');
  const call = makeCall(c.stateRoot);
  const make = (extra = {}) => new Dispatcher({ store, stateRoot: c.stateRoot, call, ...extra });
  make.review = (qualified = true) => {
    const review = { ...structuredClone(DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [] },
      tiers: { T1: { implementers: [], reviewers: [] }, T2: { implementers: [], reviewers: [] }, T3: { implementers: [], reviewers: [] } } };
    store.setSetting('foreman', { review }, 'test');
    // Cases attach a deterministic review receipt themselves after checking the queue.
    return make({ reviewQualified: () => qualified });
  };
  t.after(() => {
    store.close();
    c.cleanup();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  return { c, repo, store, call, make };
}

async function drive(dispatcher, store, id, states, timeoutMs = 90000) {
  return waitFor(async () => {
    await dispatcher.tick();
    const current = store.getItem(id);
    return states.includes(current.state) ? current : null;
  }, { timeoutMs, intervalMs: 300, what: `${id} to reach ${states.join('/')}` });
}

test('initial tier persists for a canonically matching implementer route', { timeout: 150000 }, async (t) => {
  const { store, make } = setup(t, 'fm-initial-tier');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const d = make.review();
  const settings = store.getSetting('foreman').value;
  settings.review.tiers.T2.implementers = [{ cli: 'fake', model: 'QWEN3-CODER-30B' }];
  store.setSetting('foreman', settings, 'test');
  await drive(d, store, it.id, ['running', 'verifying', 'reviewing', 'needs-review', 'parked']);
  const run = store.currentRun(it.id);
  assert.equal(JSON.parse(store.kvGet(`correction-run:${run.id}`)).tier, 'T2');
});

test('manual start requires qualification and queues exactly one claim-bound snapshot under a race', { timeout: 150000 }, async t => {
  const { c, store, make } = setup(t, 'fm-manual-start');
  const it = enqueueLegacyFixture(store, item({ review: 'full' }), 'test');
  await drive(make(), store, it.id, ['needs-review', 'parked']);
  assert.equal(store.getItem(it.id).state, 'needs-review');
  const review = { ...structuredClone(DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [] } };
  store.setSetting('foreman', { review }, 'test');
  const version = showOperatorReview(store, it.id).start_version;
  assert.equal((await startOperatorReview(store, it.id, version, 'operator', c.stateRoot)).status, 'qualification-required');
  const results = await Promise.all([startOperatorReview(store, it.id, version, 'operator-a', c.stateRoot, () => true), startOperatorReview(store, it.id, version, 'operator-b', c.stateRoot, () => true)]);
  assert.equal(results.filter(r => r.status === 'queued').length, 1);
  assert.equal(store.q('SELECT COUNT(*) AS n FROM reviews WHERE item = ?').get(it.id).n, 1);
  assert.equal(store.getItem(it.id).state, 'reviewing');
  assert.equal(readClaim(make().cfg, it.id).state, 'ok');
});

test('superseded cleanup requires current preview and retains a replacement claim', { timeout: 180000 }, async t => {
  const { c, store, make } = setup(t, 'fm-old-worktree');
  const it = enqueueLegacyFixture(store, item(), 'test'), d = make();
  await drive(d, store, it.id, ['needs-review', 'parked']);
  assert.equal(store.getItem(it.id).state, 'needs-review', store.getItem(it.id).park_reason);
  requeueItem(store, it.id, 'operator'); await d.tick();
  const view = listSupersededAttempts(store, it.id, c.stateRoot);
  assert.equal(view.attempts.length, 1);
  const target = view.attempts[0];
  await assert.rejects(cleanupSupersededAttempt(store, it.id, { ...target, currentRunId: view.currentRunId }, 'operator', c.stateRoot), /explicit confirmation/);
  assert.equal((await cleanupSupersededAttempt(store, it.id, { ...target, currentRunId: view.currentRunId + 1, confirm: true }, 'operator', c.stateRoot)).status, 'stale');
  const retained = await cleanupSupersededAttempt(store, it.id, { ...target, currentRunId: view.currentRunId, confirm: true }, 'operator', c.stateRoot);
  assert.equal(retained.status, 'retained');
  assert.equal(fs.existsSync(target.path), true);
  await drive(d, store, it.id, ['needs-review', 'parked']);
  assert.equal(store.getItem(it.id).state, 'needs-review', store.getItem(it.id).park_reason);
  // The real liveness guard may be inconclusive under the test runner; supply a
  // deterministic completed fake-run observation rather than weakening it.
  const oldRun = store.getRun(target.runId);
  const recordFile = path.join(c.stateRoot, 'runs', oldRun.run_id, 'run.json');
  const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  record.helper_audit = { state: 'observed' }; record.escaped_helpers = [];
  fs.writeFileSync(recordFile, JSON.stringify(record));
  const removed = await cleanupSupersededAttempt(store, it.id, { ...target, currentRunId: view.currentRunId, confirm: true }, 'operator', c.stateRoot);
  assert.equal(removed.status, 'removed', JSON.stringify(removed.result));
  assert.equal(fs.existsSync(target.path), false);
});

test('override changes binds findings, claim and charged attempt to the reviewed snapshot', { timeout: 150000 }, async t => {
  const { c, store, call, make } = setup(t, 'fm-override-changes');
  const it = enqueueLegacyFixture(store, item({ review: 'full' }), 'test');
  const d = make.review(); await drive(d, store, it.id, ['reviewing', 'parked']);
  const row = store.q('SELECT * FROM reviews WHERE item = ?').get(it.id);
  store.prepareReview(it.id, row); store.attachReview(it.id, row, 'rv-override');
  store.finishReview(it.id, row, 'rv-override', { outcome: 'pass', containment: 'clear', unresolved: false, verdict: 'pass', findings: [] }, {}, { autoReview: true }, 'foreman');
  await call(['release', it.id, '--by', 'foreman']);
  const findings = [{ id: 'F1', kind: 'defect', severity: 'high', in_scope: true, path: 'out.txt', line: 1, claim: 'Wrong', expected: 'Correct', evidence: 'Observed' }];
  assert.equal((await overrideOperatorReviewChanges(store, it.id, { round: row.round, snapshot: 'wrong' }, 'Fix it', findings, 'operator', c.stateRoot)).status, 'stale');
  const done = await overrideOperatorReviewChanges(store, it.id, { round: row.round, snapshot: row.snapshot }, 'Fix it', findings, 'operator', c.stateRoot);
  assert.equal(done.status, 'overridden'); assert.equal(done.state, 'ready');
  assert.equal(store.getItem(it.id).failed_reviews, 1);
  const intent = JSON.parse(store.kvGet(`correction:${it.id}`));
  assert.match(intent.contract, /F1.*Wrong/);
  assert.equal(JSON.parse(store.kvGet(`review-attempts:${it.id}:T0`)).length, 1);
  assert.equal(store.startRun(it.id, intent.route, 'foreman', intent).attempt, row.attempt + 1);
});

test('validated advice binds one cloud intent to the current assessment and trusted route', async t => {
  const { store, call, make } = setup(t, 'fm-advice-cloud');
  const it = enqueueLegacyFixture(store, item({ review: 'full' }), 'test');
  make.review();
  const config = store.getSetting('foreman').value;
  config.review.tiers.T1.implementers = [{ cli: 'fake', model: 'cloud' }];
  store.setSetting('foreman', config, 'test');
  const claim = await call(['claim', it.id, '--by', 'foreman']);
  const run = store.startRun(it.id, it.spec.route, 'foreman');
  store.kvSet(`correction-run:${run.id}`, JSON.stringify({ kind: 'advice', tier: 'T0' }));
  store.updateRun(run.id, { run_id: 'worker' }); store.transition(it.id, 'verifying', { actor: 'foreman' });
  const snapshot = 'a'.repeat(40), tree = 'b'.repeat(40), baseline = 'c'.repeat(40);
  const row = store.queueReview(it.id, { attempt: run.attempt, runId: run.id, run: 'worker', snapshot, tree, baseline, claimToken: claim.out.token, autoReview: true }, 'foreman');
  const improvement = { id: 'I1', kind: 'improvement', category: 'clarity', path: 'out.txt', claim: 'clarify' };
  store.kvSet('advice-episode:100', JSON.stringify({ history: [], improvements: [improvement] }));
  store.kvSet(`advice-assessment:${row.id}`, JSON.stringify({ episodeId: 100, runId: run.id, post: { snapshot, tree, baseline, acceptance: [] }, responses: {} }));
  store.prepareReview(it.id, row); store.attachReview(it.id, row, 'rv-cloud');
  const decision = { retained: [], rejected: [], actionable: [{ id: 'I1', verdict: 'escalate', reason: 'clear', evidence: 'reply' }] };
  store.finishReview(it.id, row, 'rv-cloud', { outcome: 'validate-advice', containment: 'clear', unresolved: false, verdict: 'advice-assessment-pending', assessment: decision }, { requestedModel: 'assessor' }, { autoReview: true }, 'foreman');
  const view = showOperatorReview(store, it.id).validation;
  assert.equal(view.findings[0].ref, 'advice:I1');
  const answers = [{ id: 'advice:I1', status: 'confirmed', note: 'Useful' }];
  const resolver = () => ({ runId: run.id, snapshot, tier: 'T1', confirmedIds: ['advice:I1'], route: { cli: 'fake', model: 'cloud' } });
  assert.equal(validateOperatorReview(store, it.id, { round: row.round + 1, snapshot }, answers, 'operator', resolver).status, 'stale');
  assert.equal(validateOperatorReview(store, it.id, { round: row.round, snapshot }, answers, 'operator', resolver).state, 'ready');
  const intent = JSON.parse(store.kvGet(`correction:${it.id}`));
  assert.equal(intent.stage, 'cloud'); assert.equal(intent.episodeId, 100); assert.equal(intent.tier, 'T1');
  assert.equal(store.startRun(it.id, intent.route, 'foreman', intent).attempt, 2);
});

test('qualified acceptance survives a crash before review queue without rerunning the command', { timeout: 150000 }, async (t) => {
  const { c, store, make } = setup(t, 'fm-acceptance-restart');
  const counter = path.join(c.base, 'acceptance-count');
  const script = `const fs=require('fs'); const p=${JSON.stringify(counter)}; fs.writeFileSync(p,String(Number(fs.existsSync(p)?fs.readFileSync(p,'utf8'):0)+1))`;
  const it = enqueueLegacyFixture(store, item({ review: 'full', acceptance: [{ kind: 'command', argv: ['node', '-e', script] }] }), 'test');
  const d = make.review();
  d.recordEvidence = async () => { throw new Error('simulated crash'); };
  await waitFor(async () => { await d.tick(); return store.events({ item: it.id }).some(e => e.kind === 'dispatcher-error'); }, { timeoutMs: 90000, intervalMs: 300, what: 'simulated crash' });
  assert.equal(fs.readFileSync(counter, 'utf8'), '1');
  assert.equal(store.getItem(it.id).state, 'verifying');
  const resumed = make.review();
  await resumed.tick();
  assert.equal(store.getItem(it.id).state, 'reviewing');
  assert.equal(fs.readFileSync(counter, 'utf8'), '1');
  assert.equal(store.events({ item: it.id }).filter(e => e.kind === 'acceptance').length, 1);
});

for (const same of [true, false]) test(`qualified acceptance baseline ${same ? 'matches' : 'attributes'} failure`, { timeout: 150000 }, async (t) => {
  const { store, make } = setup(t, 'fm-acceptance-baseline');
  const script = same ? "console.error('failure: identical'); process.exit(1)" : "if(require('fs').existsSync('out.txt')) { console.error('failure: changed'); process.exit(1) }";
  const it = enqueueLegacyFixture(store, item({ review: 'full', acceptance: [{ kind: 'command', argv: ['node', '-e', script] }] }), 'test');
  const d = make.review();
  await drive(d, store, it.id, ['parked', 'running', 'verifying']);
  await waitFor(async () => { await d.tick(); return store.getItem(it.id).state === 'parked' || store.currentRun(it.id)?.attempt > 1; }, { timeoutMs: 90000, intervalMs: 300, what: 'baseline attribution' });
  if (same) {
    assert.equal(store.getItem(it.id).park_tag, 'check-failed');
    assert.match(store.getItem(it.id).park_reason, /identically at baseline/);
    assert.equal(store.kvGet(`review-attempts:${it.id}:T0`), null);
  } else {
    const history = JSON.parse(store.kvGet(`review-attempts:${it.id}:T0`));
    assert.equal(history.length, 1);
    assert.equal(history[0].outcome, 'check-failed');
    assert.equal(history[0].replay.status, 'pass');
    assert.equal(store.currentRun(it.id).attempt, 2);
  }
});

test('repeated acceptance failure requires current command validation and refutation sends it back', { timeout: 150000 }, async (t) => {
  const { store, make } = setup(t, 'fm-acceptance-validation');
  const script = "if(require('fs').existsSync('out.txt')) { console.error('failure: changed'); process.exit(1) }";
  const it = enqueueLegacyFixture(store, item({ review: 'full', acceptance: [{ kind: 'command', argv: ['node', '-e', script] }] }), 'test');
  const d = make.review();
  const done = await drive(d, store, it.id, ['awaiting-validation', 'parked']);
  assert.equal(done.state, 'awaiting-validation', done.park_reason);
  const view = showOperatorReview(store, it.id).validation;
  assert.equal(view.reason, 'repeated-check');
  const version = { attempt: view.attempt, snapshot: view.snapshot };
  const answers = [{ id: view.findings[0].ref, status: 'refuted', note: 'Continue the ordinary correction' }];
  assert.equal(validateOperatorReview(store, it.id, { ...version, attempt: version.attempt - 1 }, answers, 'operator').status, 'stale');
  assert.equal(validateOperatorReview(store, it.id, version, answers, 'operator').state, 'ready');
  assert.equal(JSON.parse(store.kvGet(`correction:${it.id}`)).kind, 'acceptance');
});

test('baseline replay timeout parks without charging the attempt', { timeout: 150000 }, async (t) => {
  const { store, make } = setup(t, 'fm-baseline-timeout');
  const script = "if(require('fs').existsSync('out.txt')) { console.error('failure'); process.exit(1) } else setTimeout(()=>{}, 10000)";
  const it = enqueueLegacyFixture(store, item({ review: 'full', acceptance: [{ kind: 'command', argv: ['node', '-e', script], timeout_s: 1 }] }), 'test');
  const done = await drive(make.review(), store, it.id, ['parked']);
  assert.equal(done.park_tag, 'timeout');
  assert.match(done.park_reason, /baseline acceptance replay inconclusive/);
  assert.equal(store.kvGet(`review-attempts:${it.id}:T0`), null);
});

test('mixed attempt limit validates earlier review findings against the current acceptance run', { timeout: 150000 }, async (t) => {
  const { store, make } = setup(t, 'fm-mixed-acceptance');
  const script = "if(require('fs').existsSync('out.txt')) { console.error('failure: changed'); process.exit(1) }";
  const it = enqueueLegacyFixture(store, item({ review: 'full', acceptance: [{ kind: 'command', argv: ['node', '-e', script] }] }), 'test');
  const d = make.review();
  await d.tick();
  const sha = 'a'.repeat(40), tree = 'b'.repeat(40), base = 'c'.repeat(40);
  const finding = { id: 'F1', kind: 'defect', severity: 'High', in_scope: true, path: 'out.txt', line: 1, claim: 'Wrong output', evidence: 'Observed', expected: 'Correct' };
  store.q("INSERT INTO runs(id,item,attempt,wp,slice,run_id,state,started_at) VALUES (0,?,0,?,'old','old-run','finished','2026-01-01')").run(it.id, it.id);
  store.q("INSERT INTO reviews(item,round,attempt,run_id,run_row_id,phase,state,snapshot,snapshot_tree,claim_token,baseline,nonce,findings_json,started_at) VALUES (?,1,0,'old-run',0,'local','finished',?,?, 'old-claim',?,'old-nonce',?,'2026-01-01')").run(it.id, sha, tree, base, JSON.stringify({ blocking: [finding], needsValidation: [] }));
  const reviewId = store.q('SELECT id FROM reviews WHERE item = ?').get(it.id).id;
  store.kvSet(`review-attempts:${it.id}:T0`, JSON.stringify([
    { outcome: 'defect', qualityFailure: true, runRowId: 0, reviewId, snapshot: sha, tree, baseline: base, findings: [{ key: 'F1', substantiveEdit: true }], findingsEvidence: [finding] },
    { outcome: 'no-change', qualityFailure: true, runRowId: -1 },
  ]));
  const done = await drive(d, store, it.id, ['awaiting-validation', 'parked']);
  assert.equal(done.state, 'awaiting-validation', done.park_reason);
  const view = showOperatorReview(store, it.id).validation;
  assert.equal(view.reason, 'attempt-limit');
  assert.equal(view.findings[0].ref, `review:${reviewId}:blocking:F1`);
  const settings = store.getSetting('foreman').value;
  settings.review.tiers.T1.implementers = [{ cli: 'fake', model: 'higher' }];
  store.setSetting('foreman', settings, 'test');
  const result = validateOperatorReview(store, it.id, { attempt: view.attempt, snapshot: view.snapshot }, [{ id: view.findings[0].ref, status: 'confirmed', note: 'Finding confirmed' }], 'operator', ({ run }) => ({ runId: run.id, attempt: run.attempt, snapshot: view.snapshot, tier: 'T1', confirmedIds: [view.findings[0].ref], route: { cli: 'fake', model: 'higher' } }));
  assert.equal(result.state, 'ready');
  const intent = JSON.parse(store.kvGet(`correction:${it.id}`));
  assert.equal(intent.kind, 'acceptance');
  assert.equal(intent.mode, 'fresh');
  assert.equal(intent.tier, 'T1');
  assert.match(intent.contract, /Wrong output/);
});

test('all-attributable acceptance failures escalate through a trusted configured route at the limit', { timeout: 180000 }, async (t) => {
  const { store, make } = setup(t, 'fm-acceptance-escalate');
  const script = "const fs=require('fs'); if(fs.existsSync('out.txt')) { console.error('failure: '+fs.readFileSync('out.txt','utf8')); process.exit(1) }";
  const it = enqueueLegacyFixture(store, item({ review: 'full', acceptance: [{ kind: 'command', argv: ['node', '-e', script] }] }), 'test');
  const d = make.review();
  const route = { cli: 'fake', model: 'higher', flags: ['--write-file', 'out.txt'] };
  const settings = store.getSetting('foreman').value;
  settings.review.tiers.T1.implementers = [{ cli: route.cli, model: route.model }];
  store.setSetting('foreman', settings, 'test');
  d.resolveCorrection = ({ kind }) => kind === 'acceptance' ? { tier: 'T1', route } : null;
  await waitFor(async () => { await d.tick(); const current = store.currentRun(it.id); return current?.attempt >= 4 || store.getItem(it.id).state === 'parked'; }, { timeoutMs: 150000, intervalMs: 300, what: 'acceptance escalation' });
  const current = store.currentRun(it.id);
  assert.equal(current.attempt, 4, store.getItem(it.id).park_reason);
  assert.equal(JSON.parse(store.kvGet(`correction-run:${current.id}`)).tier, 'T1');
  const history = JSON.parse(store.kvGet(`review-attempts:${it.id}:T0`));
  assert.equal(history.length, 3);
  assert.equal(history[2].decision, 'escalate');
});

test('dispatcher queues one bound review and repeated verification cannot rerun checks or replace evidence', { timeout: 150000 }, async (t) => {
  const { c, store, make } = setup(t, 'fm-auto-review');
  const it = enqueueLegacyFixture(store, item({ review: 'full' }), 'test');
  const d = make.review();
  const done = await drive(d, store, it.id, ['reviewing', 'parked']);
  assert.equal(done.state, 'reviewing', done.park_reason);
  const run = store.currentRun(it.id);
  const review = store.q('SELECT * FROM reviews WHERE item = ?').get(it.id);
  const claim = readClaim(d.cfg, it.id);
  assert.equal(claim.state, 'ok');
  assert.equal(review.claim_token, claim.value.token);
  assert.equal(review.run_id, run.run_id);
  assert.equal(review.run_row_id, run.id);
  assert.equal(review.attempt, run.attempt);
  assert.equal(review.state, 'queued');
  assert.match(gitSafe(run.worktree, ['cat-file', '-p', review.snapshot]).stdout, new RegExp(`tree ${review.snapshot_tree}`));
  assert.equal(readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows[0].disposition, 'accepted');
  const before = store.events({ item: it.id });
  await Promise.all([d.verify(done, run, d.settings), make.review().verify(done, run, d.settings)]);
  await make.review().tick();
  assert.deepEqual(store.q('SELECT * FROM reviews WHERE item = ?').all(it.id), [review]);
  assert.equal(store.events({ item: it.id }).filter((e) => e.kind === 'acceptance').length, before.filter((e) => e.kind === 'acceptance').length);
  assert.equal(execFileSync('git', ['-C', run.worktree, 'rev-parse', `refs/orch/review/${it.id}/a${run.attempt}`], { encoding: 'utf8' }).trim(), review.snapshot);
  const rubric = enqueueLegacyFixture(store, item({ review: 'light', acceptance: [{ kind: 'command', argv: NODE_OK }, { kind: 'rubric', text: 'output is useful' }] }), 'test');
  const rubricDone = await drive(d, store, rubric.id, ['reviewing', 'parked']);
  assert.equal(rubricDone.state, 'reviewing', rubricDone.park_reason);
  assert.equal(store.q('SELECT COUNT(*) AS n FROM reviews WHERE item = ?').get(rubric.id).n, 1);
});

test('dispatcher keeps manual paths and fails closed for missing or replaced claims', { timeout: 240000 }, async (t) => {
  const { store, call, make } = setup(t, 'fm-review-policy');
  for (const [review, policy] of /** @type {Array<[string, boolean | undefined]>} */ ([['full', undefined], ['full', false], ['light', true]])) {
    const it = enqueueLegacyFixture(store, item({ review }), 'test');
    const d = policy === undefined ? make() : make.review(policy);
    const done = await drive(d, store, it.id, ['needs-review', 'parked']);
    assert.equal(done.state, 'needs-review', done.park_reason);
    assert.ok(store.events({ item: it.id }).find((e) => e.kind === 'item-needs-review').data.snapshot_sha);
    assert.equal(store.q('SELECT COUNT(*) AS n FROM reviews WHERE item = ?').get(it.id).n, 0);
    assert.equal(readClaim(d.cfg, it.id).state, 'absent');
  }
  for (const replace of [false, true]) {
    const it = enqueueLegacyFixture(store, item({ review: 'full', route: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--write-file', 'out.txt', '--hold', '2'] } }), 'test');
    const d = make.review();
    await d.tick();
    assert.equal((await call(['release', it.id, '--by', 'foreman'])).ok, true);
    if (replace) assert.equal((await call(['claim', it.id, '--by', 'foreman'])).ok, true);
    const done = await drive(d, store, it.id, ['reviewing', 'parked']);
    assert.equal(done.state, 'parked');
    assert.equal(done.park_tag, 'needs-input');
    assert.match(done.park_reason, /claim/);
    assert.equal(store.q('SELECT COUNT(*) AS n FROM reviews WHERE item = ?').get(it.id).n, 0);
    assert.equal(readClaim(d.cfg, it.id).state, replace ? 'ok' : 'absent');
  }
});

test('verification ignores stale evidence and queue failure callbacks', { timeout: 180000 }, async (t) => {
  const { store, make } = setup(t, 'fm-stale-verification');
  for (const point of ['evidence', 'queue']) {
    const it = enqueueLegacyFixture(store, item({ review: 'full' }), 'test');
    const d = make.review();
    /** @type {any} */
    let newRun;
    const replaceAttempt = () => {
      store.transition(it.id, 'parked', { actor: 'test', parkTag: 'needs-input', reason: 'replace attempt' });
      requeueItem(store, it.id, 'test');
      newRun = store.startRun(it.id, it.spec.route, 'test');
      store.updateRun(newRun.id, { run_id: `new-${point}`, state: 'finished' });
      store.transition(it.id, 'verifying', { actor: 'test' });
    };
    if (point === 'evidence') {
      d.recordEvidence = async () => { replaceAttempt(); };
    } else {
      const original = store.queueReview;
      store.queueReview = () => { replaceAttempt(); throw new Error('queue failed'); };
      t.after(() => { store.queueReview = original; });
    }
    await drive(d, store, it.id, ['verifying', 'parked', 'reviewing']);
    assert.ok(newRun, point);
    assert.equal(store.getItem(it.id).state, 'verifying', point);
    assert.equal(store.currentRun(it.id).id, newRun.id);
    assert.equal(readClaim(d.cfg, it.id).state, 'ok', point);
    if (point === 'queue') delete store.queueReview;
    store.transition(it.id, 'parked', { actor: 'test', parkTag: 'needs-input', reason: 'test complete' });
  }
});

test('queue failure parks current attempt and releases its claim', { timeout: 150000 }, async (t) => {
  const { store, make } = setup(t, 'fm-review-queue-failure');
  const it = enqueueLegacyFixture(store, item({ review: 'full' }), 'test');
  const d = make.review();
  store.queueReview = () => { throw new Error('queue failed'); };
  const done = await drive(d, store, it.id, ['parked', 'reviewing']);
  assert.equal(done.state, 'parked');
  assert.match(done.park_reason, /could not queue review: queue failed/);
  assert.equal(readClaim(d.cfg, it.id).state, 'absent');
});

test('dispatcher: a ready item runs to needs-review with its worktree kept and its claim released', { timeout: 150000 }, async (t) => {
  const { c, store, call, make } = setup(t, 'fm-ok');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const d = make();
  const done = await drive(d, store, it.id, ['needs-review', 'parked']);
  assert.equal(done.state, 'needs-review', done.park_reason);
  const run = store.currentRun(it.id);
  assert.equal(run.state, 'finished');
  assert.equal(done.attempt, 1);
  assert.ok(fs.existsSync(path.join(run.worktree, 'out.txt')), 'the worker wrote its file in the worktree');
  assert.ok(fs.existsSync(run.worktree), 'the worktree is retained for review');
  const rows = readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].disposition, 'accepted');
  assert.equal(rows[0].by, 'foreman');
  assert.equal(rows[0].usage.tokens_in, null);
  await make().tick();
  assert.equal(readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows.length, 1);
  const snapshot = store.events({ item: it.id }).find((e) => e.kind === 'item-needs-review').data;
  assert.ok(snapshot.snapshot_sha);
  const changed = gitSafe(run.worktree, ['cat-file', '-p', snapshot.snapshot_sha]);
  assert.match(changed.stdout, new RegExp(`tree ${snapshot.snapshot_tree}`));
  assert.equal(gitSafe(run.worktree, ['show', `${snapshot.snapshot_sha}:out.txt`]).stdout, fs.readFileSync(path.join(run.worktree, 'out.txt'), 'utf8'));
  const args = { _: ['accept', it.id], 'state-root': c.stateRoot };
  store.event('item-needs-review', { item: it.id, run: 'old-run', actor: 'test', data: { run: 'old-run', snapshot_tree: 'stale' } });
  store.q('UPDATE runs SET run_id = ? WHERE id = ?').run('another-run', run.id);
  await assert.rejects(cmdForeman(args, console), { code: 'foreman-snapshot-mismatch' });
  store.q('UPDATE runs SET run_id = ? WHERE id = ?').run(run.run_id, run.id);
  fs.appendFileSync(path.join(run.worktree, 'out.txt'), 'changed');
  await assert.rejects(cmdForeman(args, console), { code: 'foreman-snapshot-mismatch' });
  fs.writeFileSync(path.join(run.worktree, 'out.txt'), fs.readFileSync(path.join(run.worktree, 'out.txt'), 'utf8').slice(0, -7));
  store.event('audit-note', { item: it.id, actor: 'test' });
  await cmdForeman(args, console);
  const claims = await call(['claims']);
  assert.equal(claims.ok, true, claims.text);
  const list = Array.isArray(claims.out) ? claims.out : claims.out?.claims;
  assert.ok(Array.isArray(list), `claims output shape: ${claims.text}`);
  assert.equal(list.length, 0, 'the claim was released');
  const kinds = store.events({ item: it.id }).map((e) => e.kind);
  for (const k of ['item-enqueued', 'item-running', 'launched', 'item-verifying', 'acceptance', 'scope', 'item-needs-review']) assert.ok(kinds.includes(k), `${k} in ${kinds}`);
  assert.equal(store.events({ item: it.id }).find((e) => e.kind === 'launched').actor, 'foreman');
});

test('acceptance refuses a replacement attempt between validation and completion', (t) => {
  const { c, store } = setup(t, 'fm-accept-race');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const dependent = enqueueLegacyFixture(store, item({ depends_on: [it.id] }), 'test');
  const first = store.startRun(it.id, {}, 'test');
  store.updateRun(first.id, { run_id: 'first' });
  store.q("UPDATE items SET state = 'needs-review', run_id = 'first' WHERE id = ?").run(it.id);
  store.event('item-needs-review', { item: it.id, run: 'first', actor: 'test' });
  const transition = store.transition.bind(store);
  store.transition = (id, to, opts) => {
    store.transition = transition;
    requeueItem(store, id, 'test');
    const second = store.startRun(id, {}, 'test');
    store.updateRun(second.id, { run_id: 'second' });
    store.q("UPDATE items SET state = 'needs-review', run_id = 'second' WHERE id = ?").run(id);
    store.event('item-needs-review', { item: id, run: 'second', actor: 'test' });
    return transition(id, to, opts);
  };
  assert.throws(() => acceptItem(store, it.id, 'test', 'accept', c.stateRoot), { code: 'foreman-not-needs-review' });
  assert.equal(store.getItem(it.id).state, 'needs-review');
  assert.equal(store.getItem(it.id).attempt, 2);
  assert.equal(store.getItem(dependent.id).state, 'blocked');
  assert.equal(store.events({ item: it.id }).some((e) => e.kind === 'item-done'), false);
  store.transition = (id, to, opts) => {
    store.transition = transition;
    store.event('audit-note', { item: id, actor: 'test' });
    return transition(id, to, opts);
  };
  assert.equal(acceptItem(store, it.id, 'test', 'legacy acceptance', c.stateRoot).state, 'done');
});

test('dispatcher: acceptance cannot publish an out-of-scope file', { timeout: 120000 }, async (t) => {
  const { store, make } = setup(t, 'fm-acceptance-scope');
  const it = enqueueLegacyFixture(store, item({ acceptance: [{ kind: 'command', argv: ['node', '-e', "require('fs').writeFileSync('outside.txt', 'fixture')"] }] }), 'test');
  const done = await drive(make(), store, it.id, ['parked', 'needs-review']);
  assert.equal(done.state, 'parked');
  assert.equal(done.park_tag, 'scope-violation');
  const run = store.currentRun(it.id);
  assert.notEqual(gitSafe(run.worktree, ['show-ref', '--verify', `refs/orch/review/${it.id}/a${run.attempt}`]).status, 0);
});

test('dispatcher: derived terminal status retains its disposition until persisted, across restart', async (t) => {
  const { c, store, make } = setup(t, 'fm-ledger-race');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const run = store.startRun(it.id, it.spec.route, 'test');
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: null, allow: [], extra: { status: 'running', started_at: '2026-01-01T00:00:00Z', scope: null } });
  const file = path.join(c.stateRoot, 'runs', id, 'run.json');
  store.updateRun(run.id, { run_id: id, state: 'running' });
  store.kvSet(`park:${it.id}`, JSON.stringify({ tag: 'scope-violation', reason: 'scope' }));
  store.event('cancel-requested', { item: it.id, run: id, actor: 'test', data: { tag: 'scope-violation', reason: 'scope' } });
  await make({ call: async () => ({ ok: true }) }).finishRun(store.getItem(it.id), store.getRun(run.id), 'cancelled', make().settings);
  assert.equal(store.getItem(it.id).state, 'parked');
  assert.ok(store.kvGet(`park-run:${id}`));
  assert.equal(store.events({ item: it.id }).some((e) => e.kind === 'ledger-uncertain'), false);
  const rec = JSON.parse(fs.readFileSync(file, 'utf8')); rec.status = 'cancelled'; fs.writeFileSync(file, JSON.stringify(rec));
  await make().reconcile(make().settings);
  await make().reconcile(make().settings);
  const rows = readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].disposition, 'rejected');
  assert.equal(store.kvGet(`park-run:${id}`), null);
});

test('dispatcher: delayed old evidence cannot consume a requeued run park intent', async (t) => {
  const { c, store, make } = setup(t, 'fm-park-runs');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const first = store.startRun(it.id, it.spec.route, 'test');
  const id1 = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: null, allow: [], extra: { status: 'running', scope: null } });
  store.updateRun(first.id, { run_id: id1, state: 'running' });
  store.kvSet(`park:${it.id}`, JSON.stringify({ tag: 'scope-violation', reason: 'old' }));
  store.event('cancel-requested', { item: it.id, run: id1, actor: 'test', data: { tag: 'scope-violation', reason: 'old' } });
  const d = make({ call: async () => ({ ok: true, out: { runs: [{ status: 'running' }] } }) });
  await d.finishRun(store.getItem(it.id), store.getRun(first.id), 'cancelled', d.settings);
  requeueItem(store, it.id, 'test');
  const second = store.startRun(it.id, it.spec.route, 'test');
  const id2 = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: null, allow: [], extra: { scope: null } });
  store.updateRun(second.id, { run_id: id2, state: 'running' });
  store.kvSet(`park-run:${id2}`, JSON.stringify({ tag: 'timeout', reason: 'new' }));
  const file = path.join(c.stateRoot, 'runs', id1, 'run.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8')); rec.status = 'cancelled'; fs.writeFileSync(file, JSON.stringify(rec));
  await d.reconcile(d.settings);
  assert.equal(readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows.find((r) => r.run_id === id1).disposition, 'rejected');
  assert.equal(JSON.parse(store.kvGet(`park-run:${id2}`)).tag, 'timeout');
  await d.finishRun(store.getItem(it.id), store.getRun(second.id), 'cancelled', d.settings);
  assert.equal(store.getItem(it.id).park_tag, 'timeout');
  assert.equal(readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows.find((r) => r.run_id === id2).disposition, 'inconclusive-timeout');
});

test('dispatcher: missing run record does not pin a delayed failed launch as blocked', async (t) => {
  const { c, store, make } = setup(t, 'fm-missing-launch');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const run = store.startRun(it.id, it.spec.route, 'test');
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: null, allow: [], extra: { status: 'interrupted', started_at: null, worker_pid: null, scope: null } });
  const file = path.join(c.stateRoot, 'runs', id, 'run.json');
  const record = fs.readFileSync(file, 'utf8');
  fs.unlinkSync(file);
  store.updateRun(run.id, { run_id: id, state: 'running' });
  const d = make({ call: async () => ({ ok: true }) });
  await d.finishRun(store.getItem(it.id), store.getRun(run.id), 'interrupted', d.settings);
  assert.equal(store.kvGet(`disposition:${id}`), null);
  fs.writeFileSync(file, record);
  await d.reconcile(d.settings);
  assert.equal(readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows[0].disposition, 'failed-launch');
});

test('dispatcher: unattended interrupted launch is failed and lane-busy and missing IDs are excluded', async (t) => {
  const { c, store, make } = setup(t, 'fm-ledger-launch');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const run = store.startRun(it.id, it.spec.route, 'test');
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: null, allow: [], extra: { status: 'interrupted', scope: null } });
  store.updateRun(run.id, { run_id: id, state: 'abandoned' });
  store.transition(it.id, 'parked', { actor: 'test', parkTag: 'needs-input', reason: 'launch' });
  const busy = enqueueLegacyFixture(store, item(), 'test');
  const busyRun = store.startRun(busy.id, busy.spec.route, 'test');
  const busyId = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: null, allow: [], extra: { scope: null } });
  store.updateRun(busyRun.id, { run_id: busyId, state: 'abandoned', result: { admission: 'lane-busy' } });
  store.transition(busy.id, 'ready', { actor: 'test', reason: 'busy' });
  const noId = enqueueLegacyFixture(store, item(), 'test');
  store.startRun(noId.id, noId.spec.route, 'test');
  await make({ call: async () => ({ ok: true }) }).reconcile(make().settings);
  const rows = readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows;
  assert.deepEqual(rows.map((r) => [r.run_id, r.disposition]), [[id, 'failed-launch']]);
});

test('dispatcher: recovers a split-write lane-busy admission across restart', async (t) => {
  const { c, store, call, make } = setup(t, 'fm-busy-recovery');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const claim = await call(['claim', it.id, '--by', 'foreman']);
  const run = store.startRun(it.id, it.spec.route, 'test');
  store.kvSet(`run-claim:${run.id}`, claim.out.token);
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: null, allow: [], extra: { status: 'blocked', reason: 'lane-busy', scope: null } });
  store.updateRun(run.id, { run_id: id, worktree: c.work });
  const calls = [];
  const d = make({ call: async (argv) => { calls.push(argv); return { ok: true }; }, occupancy: async () => ({ serial: true, free: 0 }) });
  await d.reconcile(d.settings);
  assert.equal(store.getItem(it.id).state, 'ready');
  assert.equal(store.currentRun(it.id).state, 'abandoned');
  assert.deepEqual(store.currentRun(it.id).result, { admission: 'lane-busy' });
  assert.equal(store.currentRun(it.id).worktree, c.work);
  assert.equal(fs.existsSync(c.work), true);
  assert.equal(readClaim(loadConfig(c.stateRoot), it.id).state, 'absent');
  assert.deepEqual(readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows, []);
  await make({ call: async () => ({ ok: true }), occupancy: async () => ({ serial: true, free: 0 }) }).tick();
  assert.equal(store.getItem(it.id).state, 'ready');
  assert.deepEqual(readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows, []);
});

test('dispatcher: saves lane-busy admission with its ID and recovers a launch handling error', async (t) => {
  const { c, store, call: realCall, make } = setup(t, 'fm-busy-error');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: null, allow: [], extra: { status: 'blocked', reason: 'lane-busy', scope: null } });
  const transition = store.transition.bind(store);
  let injected = false;
  store.transition = (itemId, state, options) => {
    if (state === 'ready' && !injected) {
      injected = true;
      const saved = store.currentRun(itemId);
      assert.equal(saved.run_id, id);
      assert.deepEqual(saved.result, { admission: 'lane-busy' });
      throw new Error('simulated handling error');
    }
    return transition(itemId, state, options);
  };
  const calls = [];
  const d = make({ occupancy: async () => ({ serial: false }), call: async (argv, opts) => {
    calls.push(argv);
    if (argv[0] === 'claim') return realCall(argv, opts);
    if (argv[0] === 'worktree') return { ok: true, out: { path: c.work } };
    if (argv[0] === 'run') return { ok: false, out: { id, admission: 'lane-busy' } };
    return { ok: true };
  } });
  await d.launchNext(d.settings);
  assert.equal(injected, true);
  assert.equal(store.getItem(it.id).state, 'ready');
  assert.equal(store.currentRun(it.id).state, 'abandoned');
  assert.equal(readClaim(loadConfig(c.stateRoot), it.id).state, 'absent');
  assert.deepEqual(readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows, []);
});

test('dispatcher: an incomplete ledger marker is recorded as uncertain without blocking', async (t) => {
  const { c, store, make } = setup(t, 'fm-ledger-pending');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: null, allow: [], extra: { scope: null } });
  const markerDir = path.join(c.stateRoot, 'ledger.jsonl.d');
  fs.mkdirSync(markerDir, { recursive: true });
  fs.writeFileSync(path.join(markerDir, `${id}.recorded`), JSON.stringify({ run_id: id, state: 'pending' }));
  const dispatcher = make();
  await dispatcher.recordEvidence(it, { run_id: id, attempt: 1 }, 'accepted', dispatcher.settings);
  assert.equal(readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows.length, 0);
  assert.equal(store.events({ item: it.id }).find((e) => e.kind === 'ledger-uncertain').data.marker.state, 'pending');
  store.transition(it.id, 'parked', { actor: 'test', parkTag: 'needs-input', reason: 'test' });
  await dispatcher.recordEvidence(it, { run_id: id, attempt: 1 }, 'accepted', dispatcher.settings);
  assert.equal(store.events({ item: it.id }).filter((e) => e.kind === 'ledger-uncertain').length, 1);
});

test('dispatcher: a writer exception retries through its published marker', async (t) => {
  const { c, store, make } = setup(t, 'fm-ledger-retry');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: null, allow: [], extra: { scope: null } });
  const ledger = path.join(c.stateRoot, 'ledger.jsonl');
  fs.mkdirSync(ledger);
  const d = make();
  await d.recordEvidence(it, { run_id: id, attempt: 1 }, 'rejected', d.settings);
  assert.equal(store.events({ item: it.id }).some((e) => e.kind.startsWith('ledger-')), false);
  await d.recordEvidence(it, { run_id: id, attempt: 1 }, 'blocked', d.settings);
  assert.equal(store.events({ item: it.id }).some((e) => e.kind.startsWith('ledger-')), false, 'an unreadable ledger cannot confirm a missing row');
  fs.rmdirSync(ledger);
  await d.recordEvidence(it, { run_id: id, attempt: 1 }, 'blocked', d.settings);
  assert.equal(store.events({ item: it.id }).find((e) => e.kind === 'ledger-uncertain').data.marker.state, 'failed');
  assert.equal(store.kvGet(`disposition:${id}`), 'rejected');
});

test('dispatcher: a run parked by an operator is recorded after it finishes', async (t) => {
  const { c, store, make } = setup(t, 'fm-ledger-parked');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const run = store.startRun(it.id, it.spec.route, 'test');
  const id = craftFinishedRun(c.stateRoot, { dir: c.work, baseline: null, allow: [], extra: { scope: null } });
  store.updateRun(run.id, { run_id: id, state: 'running' });
  store.transition(it.id, 'parked', { actor: 'test', parkTag: 'operator', reason: 'parked' });
  const dispatcher = make();
  await dispatcher.reconcile(dispatcher.settings);
  assert.equal(readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows[0].disposition, 'blocked');
});

test('dispatcher: an acceptance timeout is recorded as inconclusive', { timeout: 120000 }, async (t) => {
  const { c, store, make } = setup(t, 'fm-ledger-timeout');
  const it = enqueueLegacyFixture(store, item({ acceptance: [{ kind: 'command', argv: ['node', '-e', 'setTimeout(() => {}, 10000)'], timeout_s: 1 }] }), 'test');
  const done = await drive(make(), store, it.id, ['parked', 'needs-review']);
  assert.equal(done.park_tag, 'timeout');
  assert.equal(readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows[0].disposition, 'inconclusive-timeout');
});

test('dispatcher: failures park the item with the right tag and a reason', { timeout: 300000 }, async (t) => {
  const { c, store, make } = setup(t, 'fm-park');
  const failedWorker = enqueueLegacyFixture(store, item({ title: 'worker fails', route: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--exit', '1'] } }), 'test');
  const badCheck = enqueueLegacyFixture(store, item({ title: 'check fails', route: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--write-file', 'out.txt'] }, acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(7)'] }] }), 'test');
  const outside = enqueueLegacyFixture(store, item({ title: 'writes outside the allowlist', route: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--write-file', 'intruder.txt'] }, acceptance: [{ kind: 'command', argv: ['node', '--version'] }] }), 'test');
  const noRoute = enqueueLegacyFixture(store, item({ title: 'no route', route: undefined }), 'test');
  const d = make();
  const a = await drive(d, store, failedWorker.id, ['parked', 'needs-review']);
  assert.equal(a.state, 'parked');
  assert.equal(a.park_tag, 'capability-wall');
  assert.match(a.park_reason, /ended failed/);
  const b = await drive(d, store, badCheck.id, ['parked', 'needs-review']);
  assert.equal(b.park_tag, 'check-failed');
  assert.equal(readLedger(path.join(c.stateRoot, 'ledger.jsonl')).rows.find((r) => r.run_id === store.currentRun(b.id).run_id).disposition, 'rejected');
  assert.match(b.park_reason, /acceptance check 1 .* exited 7/);
  const c2 = await drive(d, store, outside.id, ['parked', 'needs-review']);
  assert.equal(c2.park_tag, 'scope-violation');
  assert.match(c2.park_reason, /intruder\.txt/);
  const e = await drive(d, store, noRoute.id, ['parked', 'needs-review']);
  assert.equal(e.park_tag, 'needs-input');
  assert.match(e.park_reason, /no route/);
});

test('dispatcher: a default route covers an item with none, and an item without an approved goal never starts', { timeout: 150000 }, async (t) => {
  const { store, make } = setup(t, 'fm-default', { settings: { defaultRoute: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--write-file', 'out.txt'] } } });
  const ungoaled = enqueueLegacyFixture(store, item({ title: 'proposed goal only', goal_ref: 'g-unapproved', route: undefined }), 'test');
  const ok = enqueueLegacyFixture(store, item({ title: 'uses the default route', route: undefined }), 'test');
  const d = make();
  const finished = await drive(d, store, ok.id, ['needs-review', 'parked']);
  assert.equal(finished.state, 'needs-review', finished.park_reason);
  assert.equal(store.getItem(ungoaled.id).state, 'ready', 'a proposed goal is not enough to run');
});

test('dispatcher: pause stops launches but still watches a running item; resume starts again', { timeout: 150000 }, async (t) => {
  const { store, make } = setup(t, 'fm-pause');
  const first = enqueueLegacyFixture(store, item({ title: 'first', route: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--write-file', 'out.txt', '--hold', '4'] } }), 'test');
  const second = enqueueLegacyFixture(store, item({ title: 'second' }), 'test');
  const d = make();
  await d.tick();
  assert.equal(store.getItem(first.id).state, 'running');
  saveSettings(store, { paused: true }, 'test');
  await drive(d, store, first.id, ['needs-review', 'parked']);
  assert.equal(store.getItem(first.id).state, 'needs-review', 'a running item is still watched while paused');
  await d.tick();
  assert.equal(store.getItem(second.id).state, 'ready', 'nothing new starts while paused');
  saveSettings(store, { paused: false }, 'test');
  const done = await drive(d, store, second.id, ['needs-review', 'parked']);
  assert.equal(done.state, 'needs-review');
});

test('dispatcher: a new Foreman picks up a running item from the store and orch records after a restart', { timeout: 150000 }, async (t) => {
  const { store, make } = setup(t, 'fm-restart');
  const it = enqueueLegacyFixture(store, item({ route: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--write-file', 'out.txt', '--hold', '3'] } }), 'test');
  await make().tick();
  assert.equal(store.getItem(it.id).state, 'running');
  const restarted = make(); // a different instance: nothing is carried over in memory
  const done = await drive(restarted, store, it.id, ['needs-review', 'parked']);
  assert.equal(done.state, 'needs-review', done.park_reason);
});

test('dispatcher: an interrupted launch is parked for inspection, never retried', { timeout: 60000 }, async (t) => {
  const { store, make } = setup(t, 'fm-interrupted');
  const it = enqueueLegacyFixture(store, item(), 'test');
  store.startRun(it.id, { cli: 'fake', model: 'm' }, 'foreman'); // the process died right here
  await make().tick();
  const after = store.getItem(it.id);
  assert.equal(after.state, 'parked');
  assert.equal(after.park_tag, 'needs-input');
  assert.match(after.park_reason, /launch interrupted/);
  assert.equal(store.currentRun(it.id).state, 'abandoned');
});

test('dispatcher: a serial lane with no free permit leaves the item ready; concurrency is capped', { timeout: 90000 }, async (t) => {
  const { c, store, make } = setup(t, 'fm-lane');
  const release = path.join(c.base, 'release-slot');
  const it = enqueueLegacyFixture(store, item(), 'test');
  let free = 0;
  const d = make({ occupancy: async () => ({ serial: true, total: 1, free, used: 1 - free, permits: [] }) });
  await d.tick();
  assert.equal(store.getItem(it.id).state, 'ready', 'no permit: the item waits, it is not an error');
  assert.equal(store.currentRun(it.id), null);
  free = 1;
  const done = await drive(d, store, it.id, ['needs-review', 'parked']);
  assert.equal(done.state, 'needs-review', done.park_reason);

  const a = enqueueLegacyFixture(store, item({ title: 'a', route: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--write-file', 'out.txt', '--wait-for-file', release] } }), 'test');
  const b = enqueueLegacyFixture(store, item({ title: 'b' }), 'test');
  try {
    await d.tick();
    const id = store.currentRun(a.id).run_id;
    await waitFor(() => keeperLines(c.stateRoot, id).some(x => x.event === 'worker-identity'),
      { timeoutMs: 30000, what: 'first lane worker identity' });
    await d.tick();
    assert.equal(store.getItem(a.id).state, 'running');
    assert.equal(store.getItem(b.id).state, 'ready', 'maxConcurrent 1: the second waits');
  } finally {
    fs.writeFileSync(release, '');
  }
  await drive(d, store, b.id, ['needs-review', 'parked']);
});

test('dispatcher: a scope violation parks the item before any acceptance command runs', { timeout: 120000 }, async (t) => {
  const { c, store, make } = setup(t, 'fm-scope-first');
  const marker = path.join(c.base, 'acceptance-ran.txt');
  const it = enqueueLegacyFixture(store, item({
    title: 'writes outside the allowlist',
    route: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--write-file', 'intruder.txt'] },
    acceptance: [{ kind: 'command', argv: ['node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] }],
  }), 'test');
  const parked = await drive(make(), store, it.id, ['parked', 'needs-review']);
  assert.equal(parked.park_tag, 'scope-violation');
  assert.equal(fs.existsSync(marker), false, 'no acceptance command ran for a worker that left its allowlist');
  assert.equal(store.events({ item: it.id }).some((e) => e.kind === 'acceptance'), false);
});

test('acceptance: the process gets a reduced environment and never resolves programs inside the worktree', { timeout: 60000 }, async (t) => {
  const { runCheck, safeEnv, resolveExecutable } = await import('../src/foreman/acceptance.mjs');
  const root = path.join(TEST_ROOT, `fm-env-${process.pid}-${Date.now()}`);
  fs.mkdirSync(root, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const secrets = { IGM_CONTROL_KEY: 'control-secret', IGM_INFERENCE_KEY: 'inference-secret', OPENAI_API_KEY: 'sk-test', ORCH_FAKE_WORKER: 'x' };
  Object.assign(process.env, secrets);
  t.after(() => { for (const k of Object.keys(secrets)) delete process.env[k]; });
  assert.deepEqual(Object.keys(safeEnv()).filter((k) => k in secrets), []);

  const logFile = path.join(root, 'env.log');
  const r = await runCheck({ kind: 'command', argv: ['node', '-e', 'console.log(JSON.stringify(Object.keys(process.env)))'] }, { root, logFile, defaultTimeoutS: 30, maxLogBytes: 100000 });
  assert.equal(r.status, 'pass', JSON.stringify(r));
  const seen = JSON.parse(fs.readFileSync(logFile, 'utf8').trim());
  for (const k of Object.keys(secrets)) assert.equal(seen.includes(k), false, `${k} must not reach acceptance code`);

  // A planted program with a bare-name match in the worktree is never used.
  const planted = process.platform === 'win32' ? 'node.cmd' : 'node';
  const body = process.platform === 'win32' ? ['@echo planted>planted.txt', ''].join(String.fromCharCode(13, 10)) : ['#!/bin/sh', 'echo planted > planted.txt', ''].join(String.fromCharCode(10));
  fs.writeFileSync(path.join(root, planted), body, { mode: 0o755 });
  const resolved = resolveExecutable('node', root);
  assert.ok(resolved && !resolved.startsWith(root), `resolved to ${resolved}`);
  const second = await runCheck({ kind: 'command', argv: ['node', '--version'] }, { root, logFile: path.join(root, 'v.log'), defaultTimeoutS: 30, maxLogBytes: 1000 });
  assert.equal(second.status, 'pass');
  assert.equal(fs.existsSync(path.join(root, 'planted.txt')), false, 'the planted program was not run');
  assert.equal(resolveExecutable('definitely-not-a-program-xyz', root), null);
  assert.equal(resolveExecutable('../outside', root), null, 'a path leaving the worktree is refused');
});

test('dispatcher: adapter flags are refused for real adapters', { timeout: 60000 }, async (t) => {
  const { store, make } = setup(t, 'fm-flags');
  const it = enqueueLegacyFixture(store, item({ route: { cli: 'codex', model: 'gpt-x', flags: ['--dangerously-bypass-approvals-and-sandbox'] } }), 'test');
  await make().tick();
  const parked = store.getItem(it.id);
  assert.equal(parked.state, 'parked');
  assert.match(parked.park_reason, /only accepted for the test adapter/);
});

test('dispatcher: a git-ignored file the worker planted parks the item before any command runs', { timeout: 120000 }, async (t) => {
  const c = makeCase('fm-ignored');
  const saved = {};
  for (const key of ['ORCH_STATE_ROOT', 'ORCH_LANE_ID', 'ORCH_ALLOW_FAKE', 'ORCH_FAKE_WORKER']) { saved[key] = process.env[key]; process.env[key] = c.env[key]; }
  const repo = path.join(c.base, 'repo');
  makeRepo(repo, { 'README.md': 'r\n', '.gitignore': '*.log\n.pytest_cache/\n*.tsbuildinfo\n' });
  const store = Store.open(c.stateRoot);
  t.after(() => { store.close(); c.cleanup(); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  addProject(store, { id: 'alpha', repo }, 'test');
  store.ensureGoal('alpha', 'g1', 'test');
  store.setGoalStatus('alpha', 'g1', 'approved', 'test');
  const marker = path.join(c.base, 'ran.txt');
  const check = { kind: 'command', argv: ['node', '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] };
  const planted = enqueueLegacyFixture(store, item({ title: 'plants an ignored file', allowlist: ['out.txt'], route: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--write-file', 'hidden.log'] }, acceptance: [check] }), 'test');
  const d = new Dispatcher({ store, stateRoot: c.stateRoot, call: makeCall(c.stateRoot) });
  const parked = await drive(d, store, planted.id, ['parked', 'needs-review']);
  assert.equal(parked.park_tag, 'scope-violation');
  assert.match(parked.park_reason, /git-ignored files outside the allowlist.*hidden\.log/);
  assert.equal(fs.existsSync(marker), false, 'no command ran');
  // The same file is fine when the item says so.
  const allowed = enqueueLegacyFixture(store, item({ title: 'ignored file is allowed', allowlist: ['hidden.log'], route: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--write-file', 'hidden.log'] }, acceptance: [check] }), 'test');
  const ok = await drive(d, store, allowed.id, ['parked', 'needs-review']);
  assert.equal(ok.state, 'needs-review', ok.park_reason);

  const filename = 'tsconfig.tsbuildinfo';
  const absent = { kind: 'command', argv: ['node', '-e', `process.exit(Number(require('fs').existsSync(${JSON.stringify(filename)})))`] };
  const cache = enqueueLegacyFixture(store, item({
    title: 'worker cache is purged before acceptance',
    route: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--write-file', filename] },
    acceptance: [absent],
  }), 'test');
  const verified = await drive(d, store, cache.id, ['parked', 'needs-review']);
  assert.equal(verified.state, 'needs-review', verified.park_reason);
  const purged = store.events({ item: cache.id }).find((e) => e.kind === 'purged');
  assert.equal(purged.data.count, 1);
  assert.ok(purged.data.bytes > 0);
  assert.deepEqual(purged.data.paths, [filename]);
});

test('acceptance: ignored-file listing honours the allowlist and the tolerated cache directories', async (t) => {
  const { ignoredOutsideAllowlist, underAllowlist } = await import('../src/foreman/acceptance.mjs');
  assert.equal(underAllowlist('src/a.js', ['src/']), true);
  assert.equal(underAllowlist('src/a.js', ['src']), true);
  assert.equal(underAllowlist('srcx/a.js', ['src']), false);
  assert.equal(underAllowlist('a/b.log', ['a/b.log']), true);
  const dir = path.join(TEST_ROOT, `fm-ign-${process.pid}-${Date.now()}`);
  makeRepo(dir, { '.gitignore': '*.log\n.pytest_cache/\nbuild/\n', 'a.txt': '1\n' });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.pytest_cache'));
  fs.writeFileSync(path.join(dir, '.pytest_cache', 'x'), '1');
  fs.mkdirSync(path.join(dir, 'build'));
  fs.writeFileSync(path.join(dir, 'build', 'out.js'), '1');
  fs.writeFileSync(path.join(dir, 'z.log'), '1');
  const none = ignoredOutsideAllowlist(dir, [], ['.pytest_cache/']);
  assert.deepEqual(none.offending.sort(), ['build/out.js', 'z.log']);
  assert.deepEqual(ignoredOutsideAllowlist(dir, ['build/', 'z.log'], ['.pytest_cache/']).offending, []);
  // A tolerated name deeper in the tree is not tolerated: it could hide code.
  fs.mkdirSync(path.join(dir, 'sub', '.pytest_cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sub', '.pytest_cache', 'evil.js'), '1');
  assert.deepEqual(ignoredOutsideAllowlist(dir, ['build/', 'z.log'], ['.pytest_cache/']).offending, ['sub/.pytest_cache/evil.js']);
});

test('override changes carries the restored snapshot after an advice revert', { timeout: 300000 }, async t => {
  const { c, store, call, make } = setup(t, 'fm-override-restore');
  const repo = store.getProject('alpha').repo;
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
  const baseline = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'out.txt'), 'implementation\n'); git('add', 'out.txt'); git('commit', '-qm', 'before advice');
  const beforeTree = git('rev-parse', 'HEAD^{tree}'), before = git('commit-tree', beforeTree, '-p', baseline, '-m', 'before snapshot');
  fs.writeFileSync(path.join(repo, 'out.txt'), 'implementation clearer\n'); git('add', 'out.txt'); git('commit', '-qm', 'after advice');
  const tree = git('rev-parse', 'HEAD^{tree}'), snapshot = git('commit-tree', tree, '-p', baseline, '-m', 'after snapshot');
  const it = enqueueLegacyFixture(store, item({ review: 'full' }), 'test');
  const claim = await call(['claim', it.id, '--by', 'foreman']);
  const run = store.startRun(it.id, it.spec.route, 'foreman');
  const worker = craftFinishedRun(c.stateRoot, { dir: repo, baseline, allow: ['out.txt'], wp: it.id, extra: { model_actual: 'localai/qwen3-coder-30b' } });
  store.updateRun(run.id, { run_id: worker, worktree: repo, state: 'finished' });
  store.event('launched', { item: it.id, run: worker, actor: 'foreman', data: { attempt: run.attempt } });
  store.event('acceptance', { item: it.id, run: worker, actor: 'foreman', data: { results: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] } });
  store.transition(it.id, 'verifying', { actor: 'foreman' });
  const row = store.queueReview(it.id, { attempt: run.attempt, runId: run.id, run: worker, snapshot, tree, baseline, claimToken: claim.out.token, autoReview: true }, 'foreman');
  const advice = { id: 'I1', kind: 'improvement', category: 'clarity', path: 'out.txt', claim: 'clarify' };
  const pre = { snapshot: before, tree: beforeTree, baseline, acceptance: [{ index: 1, status: 'pass' }] };
  store.kvSet('advice-episode:100', JSON.stringify({ snapshot: before, tree: beforeTree, baseline, advisor: { model: 'advisor', identitySource: 'runtime-reported' },
    improvements: [advice], evidence: { acceptance: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] }, history: [] }));
  store.kvSet(`advice-assessment:${row.id}`, JSON.stringify({ episodeId: 100, runId: run.id, workerRun: worker,
    implementer: 'localai/qwen3-coder-30b', actualImplementer: 'localai/qwen3-coder-30b',
    responses: { responses: { I1: { status: 'APPLIED', detail: 'clearer' } } }, pre,
    post: { snapshot, tree, baseline, acceptance: [{ index: 1, status: 'pass' }] } }));
  const review = { ...structuredClone(DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [] } };
  review.tiers.T1.reviewers = [{ cli: 'fake', model: 'assessor' }];
  store.setSetting('foreman', { review }, 'foreman');
  let launches = 0;
  const d = make({ reviewQualified: () => true,
    reviewRouteFacts: () => ({ risk: 'standard', implementerModels: [{ model: 'localai/qwen3-coder-30b', family: 'original' }],
      routes: [{ cli: 'fake', model: 'assessor', family: 'assessor', available: true, taskFit: true, quota: 'eligible' }] }),
    call: async (argv, opts) => {
      if (argv[0] === 'review' && !argv.includes('--finish')) { launches++; return { out: { review_id: 'rv-1', run_id: 'assessor-run', status: 'running' } }; }
      if (argv[0] === 'review') return { out: { id: 'rv-1', status: 'finished', implementer_run: worker, ref: snapshot, commit: snapshot, run_id: 'assessor-run', reviewer_cli: 'fake', reviewer_model: 'assessor', reviewer_model_actual: 'assessor', containment: 'clean', outcome: 'reviewed' } };
      if (argv[0] === 'result') return { ok: true, out: { id: 'assessor-run', status: 'completed', model_requested: 'assessor', final_message: '```orch-review\n' + JSON.stringify({ nonce: row.nonce, findings: [], rubrics: [], coverage: ['checked'], limitations: [] }) + '\n```\n```orch-assessment\n' + JSON.stringify({ nonce: row.nonce, assessments: [{ id: 'I1', verdict: 'revert', reason: 'assessed', evidence: 'diff' }] }) + '\n```' } };
      return call(argv, opts);
    } });
  await d.tick();
  assert.equal(launches, 1, store.getItem(it.id).park_reason);
  await d.tick();
  assert.equal(store.getItem(it.id).state, 'needs-review', store.getItem(it.id).park_reason);
  const restored = JSON.parse(store.kvGet(`accepted-restore:${it.id}`));
  assert.equal(fs.readFileSync(path.join(restored.path, 'out.txt'), 'utf8').replace(/\r\n/g, '\n'), 'implementation\n');
  const shown = showOperatorReview(store, it.id);
  assert.deepEqual(shown.override_version, { round: row.round, snapshot: restored.snapshot });
  assert.equal(shown.rounds.at(-1).snapshot, row.snapshot);
  const findings = [{ id: 'F1', kind: 'defect', severity: 'high', in_scope: true, path: 'out.txt', line: 1, claim: 'Wrong', expected: 'Correct', evidence: 'Observed' }];
  assert.equal((await overrideOperatorReviewChanges(store, it.id, { round: row.round, snapshot: row.snapshot }, 'Fix it', findings, 'operator', c.stateRoot)).status, 'stale');
  const done = await overrideOperatorReviewChanges(store, it.id, shown.override_version, 'Fix it', findings, 'operator', c.stateRoot);
  assert.equal(done.status, 'overridden');
  assert.equal(done.state, 'ready');
  const history = JSON.parse(store.kvGet(`review-attempts:${it.id}:T0`));
  assert.equal(history.at(-1).snapshot, restored.snapshot);
  assert.equal(history.at(-1).tree, restored.tree);
  const intent = JSON.parse(store.kvGet(`correction:${it.id}`));
  assert.deepEqual(intent.source, { kind: 'snapshot', baseline: restored.baseline, snapshot: restored.snapshot, tree: restored.tree });
  assert.notEqual(intent.source.snapshot, row.snapshot);
  assert.notEqual(intent.source.tree, row.snapshot_tree);
  let carried = null;
  const launcher = make({ occupancy: async () => ({ serial: false, free: 1 }), call: async (argv, opts) => {
    if (argv[0] === 'run') {
      carried = fs.readFileSync(path.join(argv[argv.indexOf('--dir') + 1], 'out.txt'), 'utf8').replace(/\r\n/g, '\n');
      return { ok: true, out: { id: 'correction-worker', admission: 'acquired' } };
    }
    return call(argv, opts);
  } });
  await launcher.launchNext(launcher.settings);
  assert.equal(store.getItem(it.id).state, 'running', store.getItem(it.id).park_reason);
  assert.equal(carried, 'implementation\n', 'the correction carries the restored tree, not the reverted advice edit');
});

test('override changes reports needs-validation as exit code 2', { timeout: 150000 }, async t => {
  const { c, store, call, make } = setup(t, 'fm-override-exit');
  const it = enqueueLegacyFixture(store, item({ review: 'full' }), 'test');
  const d = make.review(); await drive(d, store, it.id, ['reviewing', 'parked']);
  const row = store.q('SELECT * FROM reviews WHERE item = ?').get(it.id);
  store.prepareReview(it.id, row); store.attachReview(it.id, row, 'rv-exit');
  store.finishReview(it.id, row, 'rv-exit', { outcome: 'pass', containment: 'clear', unresolved: false, verdict: 'pass', findings: [] }, {}, { autoReview: true }, 'foreman');
  await call(['release', it.id, '--by', 'foreman']);
  store.kvSet(`correction-run:${store.currentRun(it.id).id}`, JSON.stringify({ tier: 'T1' }));
  const findings = [{ id: 'I1', kind: 'improvement', severity: 'medium', in_scope: true, category: 'clarity', path: 'out.txt', line: 1, claim: 'Confusing', evidence: 'Observed', better_way: 'Name the helper clearly' }];
  const result = await cmdForeman({ _: ['review', 'override-changes', it.id], request: JSON.stringify({ version: { round: row.round, snapshot: row.snapshot }, reason: 'Operator reviewed', findings }), 'state-root': c.stateRoot }, /** @type {any} */ ({ log() {} }));
  assert.equal(result.status, 'needs-validation');
  assert.equal(result.exitCode, 2);
});

test('a replaced claim survives non-verification termination', { timeout: 150000 }, async t => {
  const { c, store, call, make } = setup(t, 'fm-replaced-claim');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const d = make();
  await d.launchNext(d.settings);
  const run = store.currentRun(it.id);
  assert.equal(store.getItem(it.id).state, 'running', store.getItem(it.id).park_reason);
  await call(['release', it.id, '--by', 'foreman']);
  const reclaimed = await call(['claim', it.id, '--by', 'foreman']);
  assert.ok(reclaimed.out.token, 'the replacement claim was acquired');
  await d.finishRun(it, run, 'failed', d.settings);
  assert.equal(store.getItem(it.id).state, 'parked');
  const claim = readClaim(loadConfig(c.stateRoot), it.id);
  assert.equal(claim.state, 'ok', 'the replacement claim is not released');
  assert.equal(claim.value.token, reclaimed.out.token);
});

test('manual requeue releases the stale retained claim before the next launch', { timeout: 150000 }, async t => {
  const { c, store, call, make } = setup(t, 'fm-requeue-claim');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const claim = await call(['claim', it.id, '--by', 'foreman']);
  const run = store.startRun(it.id, it.spec.route, 'foreman');
  store.updateRun(run.id, { run_id: 'worker-run' });
  store.kvSet(`correction:${it.id}`, JSON.stringify({ status: 'consumed', claimToken: claim.out.token, reviewId: 1 }));
  store.kvSet(`correction-run:${run.id}`, JSON.stringify({ tier: 'T1', source: { snapshot: 'bound' } }));
  const d = make();
  await d.returnLaneBusy(it, run, d.settings);
  assert.equal(store.getItem(it.id).state, 'parked');
  assert.equal(readClaim(loadConfig(c.stateRoot), it.id).state, 'ok', 'the correction retains its claim');
  requeueItem(store, it.id, 'operator');
  assert.equal(store.getItem(it.id).state, 'ready');
  const launcher = make({ occupancy: async () => ({ serial: false, free: 1 }) });
  await launcher.launchNext(launcher.settings);
  assert.equal(store.getItem(it.id).state, 'running', store.getItem(it.id).park_reason);
  assert.equal(store.getItem(it.id).attempt, run.attempt + 1);
});

test('a declined advice correction with failing acceptance skips the advice-assessment queue', { timeout: 150000 }, async (t) => {
  const { c, store, call, make } = setup(t, 'fm-advice-declined-failed');
  const it = enqueueLegacyFixture(store, item({ review: 'full' }), 'test');
  const first = make.review();
  const reviewed = await drive(first, store, it.id, ['reviewing', 'parked']);
  assert.equal(reviewed.state, 'reviewing', reviewed.park_reason);
  const row = store.q('SELECT * FROM reviews WHERE item = ?').get(it.id);
  store.prepareReview(it.id, row); store.attachReview(it.id, row, 'rv-advice');
  const route = { cli: 'fake', model: 'local-advice' };
  const result = { outcome: 'park-unresolved', containment: 'clear', unresolved: true, verdict: 'advised', findings: { advice: [{ id: 'I1', kind: 'improvement', claim: 'Simplify' }] }, adviceEvidence: { acceptance: [], changedPaths: ['out.txt'] } };
  const finished = store.finishReview(it.id, row, 'rv-advice', result, { reviewerCli: 'fake', requestedModel: 'advisor', actualModel: 'advisor', identitySource: 'runtime-reported' }, { autoReview: true, adviceRoute: { tier: 'T0', route } }, 'foreman');
  assert.equal(finished.item.state, 'ready');
  let ran = false;
  const d = make({ occupancy: async () => ({ serial: false, free: 1 }), call: async (argv, options) => {
    if (argv[0] === 'run') {
      ran = true;
      assert.equal(options.expectedClaimToken, row.claim_token);
      const wt = argv[argv.indexOf('--dir') + 1];
      assert.equal(fs.readFileSync(path.join(wt, 'out.txt'), 'utf8').replace(/\r\n/g, '\n'), fs.readFileSync(path.join(store.getRun(row.run_row_id).worktree, 'out.txt'), 'utf8').replace(/\r\n/g, '\n'));
      assert.match(fs.readFileSync(argv[argv.indexOf('--handoff') + 1], 'utf8'), /I1: APPLIED/);
      // The worker declines the advice but its run breaks acceptance: no regression
      // signal exists, so the run must fall through to baseline attribution.
      fs.rmSync(path.join(wt, 'out.txt'));
      const id = craftFinishedRun(c.stateRoot, { dir: wt, baseline: row.baseline, allow: ['out.txt'], wp: it.id, slice: argv[argv.indexOf('--slice') + 1], extra: {} });
      return { ok: true, out: { id, admission: 'acquired' } };
    }
    if (argv[0] === 'scope') return { ok: true, exitCode: 0, out: { result: 'clean' } };
    if (argv[0] === 'result') return { ok: true, out: { id: argv[1], status: 'completed', model_requested: route.model, model_actual: route.model, final_message: 'I1: DECLINED not an improvement' } };
    return call(argv, options);
  } });
  await d.launchNext(d.settings);
  assert.equal(ran, true, store.getItem(it.id).park_reason);
  store.transition(it.id, 'verifying', { actor: 'foreman' });
  await d.verify(store.getItem(it.id), store.currentRun(it.id), d.settings);
  assert.equal(store.q('SELECT COUNT(*) AS n FROM reviews WHERE item = ?').get(it.id).n, 1, 'no assessment review round was queued');
  assert.equal(store.q("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'advice-assessment:%'").get().n, 0, 'no advice assessment was recorded');
  const current = store.getItem(it.id);
  assert.ok(['parked', 'ready'].includes(current.state), `item went through baseline attribution: ${current.state} ${current.park_reason}`);
  assert.notEqual(current.waiting_for, 'advice');
  assert.equal(current.state === 'parked' ? current.park_tag : current.state, current.state === 'parked' ? 'check-failed' : current.state);
});

test('manual requeue and worktree-less termination preserve newer same-actor replacement claims', { timeout: 150000 }, async t => {
  const { c, store, call, make } = setup(t, 'fm-requeue-replacement-claim');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const cfg = loadConfig(c.stateRoot);
  const first = await call(['claim', it.id, '--by', 'foreman']);
  const run = store.startRun(it.id, it.spec.route, 'foreman');
  store.kvSet(`run-claim:${run.id}`, first.out.token);
  store.transition(it.id, 'parked', { actor: 'foreman', parkTag: 'needs-input', reason: 'paused' });
  requeueItem(store, it.id, 'operator');
  await call(['release', it.id, '--by', 'foreman']);
  const replacement = await call(['claim', it.id, '--by', 'foreman']);
  assert.notEqual(replacement.out.token, first.out.token);
  const d = make();
  await d.releaseRunClaim(it, run, d.settings);
  assert.equal(readClaim(cfg, it.id).value.token, replacement.out.token, 'releaseRunClaim preserves replacement claim');
  await d.launchNext(d.settings);
  assert.equal(readClaim(cfg, it.id).value.token, replacement.out.token, 'manual requeue does not release replacement claim');
});

test('review claim change before finalization abandons the review row and preserves replacement claim', { timeout: 150000 }, async t => {
  const { c, store, call, make } = setup(t, 'fm-review-claim-changed');
  const it = enqueueLegacyFixture(store, item({ review: 'full' }), 'test');
  const cfg = loadConfig(c.stateRoot);
  const d = make.review();
  assert.equal((await drive(d, store, it.id, ['reviewing', 'parked'])).state, 'reviewing');
  const row = store.q('SELECT * FROM reviews WHERE item = ?').get(it.id);
  store.prepareReview(it.id, row); store.attachReview(it.id, row, 'rv-changed');
  await call(['release', it.id, '--by', 'foreman']);
  const replacement = await call(['claim', it.id, '--by', 'foreman']);
  assert.notEqual(replacement.out.token, row.claim_token);
  const realCall = makeCall(c.stateRoot);
  const finisher = make({ reviewQualified: () => true, call: (argv, opts) => realCall(argv, opts) });
  await finisher.tick();
  assert.equal(store.getItem(it.id).state, 'parked');
  assert.equal(store.getItem(it.id).park_tag, 'needs-input');
  assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'abandoned');
  assert.equal(readClaim(cfg, it.id).value.token, replacement.out.token);
});

test('unknown-token releaseRunClaim never releases a live same-actor claim on disk', async t => {
  const { c, store, call, make } = setup(t, 'fm-unknown-run-claim');
  const it = enqueueLegacyFixture(store, item(), 'test');
  const cfg = loadConfig(c.stateRoot);
  const run = store.startRun(it.id, it.spec.route, 'foreman');
  const replacement = await call(['claim', it.id, '--by', 'foreman']);
  const calls = [];
  const realCall = makeCall(c.stateRoot);
  const d = make({ call: async (argv, opts) => { calls.push(argv); return realCall(argv, opts); } });
  await d.releaseRunClaim(it, run, d.settings);
  assert.equal(calls.filter(argv => argv[0] === 'release').length, 0);
  assert.equal(readClaim(cfg, it.id).state, 'ok');
  assert.equal(readClaim(cfg, it.id).value.token, replacement.out.token);
});

test('setup failure releases its own bound claim and preserves a same-actor replacement claim', async t => {
  for (const mode of ['own', 'replacement']) {
    const { c, store, call, make } = setup(t, `fm-setup-fail-${mode}`);
    const it = enqueueLegacyFixture(store, item(), 'test');
    store.q('UPDATE projects SET setup_json = ? WHERE id = ?').run(JSON.stringify({ argv: ['node', '-e', 'process.exit(1)'], timeout_s: 10 }), it.project);
    const cfg = loadConfig(c.stateRoot);
    let replacementToken = null;
    const d = make({ occupancy: async () => ({ serial: false, free: 1 }) });
    d.runSetup = async () => {
      if (mode === 'replacement') {
        await call(['release', it.id, '--by', 'foreman']);
        replacementToken = (await call(['claim', it.id, '--by', 'foreman'])).out.token;
      }
      return { ok: false, reason: 'setup failed', log: null };
    };
    await d.launchNext(d.settings);
    assert.equal(store.getItem(it.id).state, 'parked');
    assert.equal(store.getItem(it.id).park_tag, 'setup-failed');
    if (mode === 'own') {
      assert.equal(readClaim(cfg, it.id).state, 'absent');
    } else {
      assert.equal(readClaim(cfg, it.id).state, 'ok');
      assert.equal(readClaim(cfg, it.id).value.token, replacementToken);
    }
  }
});

test('requeueItem prefers active review claim B over earlier worker claim A on the same attempt', { timeout: 150000 }, async t => {
  const { c, store, call, make } = setup(t, 'fm-requeue-review-claim');
  const it = enqueueLegacyFixture(store, item({ review: 'full' }), 'test');
  const cfg = loadConfig(c.stateRoot);
  const run = store.startRun(it.id, it.spec.route, 'foreman');
  const workerClaim = await call(['claim', it.id, '--by', 'foreman']);
  store.kvSet(`run-claim:${run.id}`, workerClaim.out.token);
  await call(['release', it.id, '--by', 'foreman']);
  store.updateRun(run.id, { run_id: 'w1', worktree: c.work, state: 'finished' });
  store.transition(it.id, 'verifying', { actor: 'foreman' });
  const reviewClaim = await call(['claim', it.id, '--by', 'foreman']);
  assert.notEqual(reviewClaim.out.token, workerClaim.out.token);
  store.queueReview(it.id, { attempt: run.attempt, runId: run.id, run: 'w1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: reviewClaim.out.token, autoReview: true }, 'foreman');
  store.transition(it.id, 'parked', { actor: 'foreman', parkTag: 'needs-input', reason: 'paused during review' });
  requeueItem(store, it.id, 'operator');
  const saved = JSON.parse(store.kvGet(`manual-requeue-claim:${it.id}`));
  assert.equal(saved.token, reviewClaim.out.token);
  const d = make({ occupancy: async () => ({ serial: false, free: 1 }) });
  await d.launchNext(d.settings);
  assert.equal(store.getItem(it.id).state, 'running');
  assert.equal(store.getItem(it.id).attempt, run.attempt + 1);
  assert.equal(readClaim(cfg, it.id).state, 'ok');
  assert.notEqual(readClaim(cfg, it.id).value.token, reviewClaim.out.token);

  // A stale review claim from an earlier attempt never overrides the active attempt's worker claim.
  store.currentRun(it.id);
  const secondClaim = readClaim(cfg, it.id).value.token;
  store.transition(it.id, 'parked', { actor: 'foreman', parkTag: 'needs-input', reason: 'paused on attempt 2' });
  requeueItem(store, it.id, 'operator');
  assert.equal(JSON.parse(store.kvGet(`manual-requeue-claim:${it.id}`)).token, secondClaim);
});

// ---- L2: plan branches for delivery-enabled plans --------------------------------------

const DELIVERY_ON = { delivery: { enabled: true, remote: 'origin', url: 'https://example.invalid/repo.git', projects: { alpha: {} } } };

/** A plan item body: routed to the fake worker, no structured task (so no routing policy is needed). */
function planItem(over = {}) {
  return {
    title: 'write out.txt',
    handoff: 'TASK: create out.txt\nFILES YOU MAY EDIT: out.txt',
    allowlist: ['out.txt'],
    acceptance: [{ kind: 'command', argv: NODE_OK }],
    size: 'XS',
    review: 'full',
    route: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--write-file', 'out.txt'] },
    ...over,
  };
}

/** Insert a plan batch directly, re-approve the goal (the insert re-hashes its text) and approve the plan. */
function addPlan(store, items) {
  const checked = validatePlan({ project: 'alpha', goal: { id: 'g1', text: 'Ship the intake' }, items }, {});
  assert.ok(checked.ok, checked.errors.join('\n'));
  const res = store.insertPlanBatch(checked.plan, planSha256(checked.plan), 'test');
  store.setGoalStatus('alpha', 'g1', 'approved', 'test');
  approvePlan(store, res.plan.id, res.sha256, 'test');
  return res;
}

/** Wrap the engine call and record the `--base` of every `worktree create`. */
function baseRecorder(call) {
  const bases = [];
  const wrapped = async (argv, options) => {
    if (argv[0] === 'worktree' && argv[1] === 'create') bases.push(argv[argv.indexOf('--base') + 1]);
    return call(argv, options);
  };
  return { bases, wrapped };
}

const gitOut = (repo, ...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

test('dispatcher L2: a plan item of a delivery-enabled project launches from the plan branch tip', { timeout: 150000 }, async (t) => {
  const { repo, store, call, make } = setup(t, 'fm-l2-plan-base', { settings: DELIVERY_ON });
  const res = addPlan(store, [{ id: 'a', ...planItem() }]);
  const head = gitOut(repo, 'rev-parse', 'HEAD');
  const fetchCalls = [];
  const fetchBase = async ({ repo: r, remote, url, branch }) => { fetchCalls.push({ repo: r, remote, url, branch }); return { ok: true, sha: head }; };
  const { bases, wrapped } = baseRecorder(call);
  const d = make({ call: wrapped, fetchBase });
  await d.launchNext(d.settings);
  const it = store.getItem(res.mapping.a);
  assert.equal(it.state, 'running', it.park_reason);
  assert.deepEqual(bases, [head], 'the worktree is created at the plan branch tip');
  assert.deepEqual(fetchCalls, [{ repo, remote: 'origin', url: 'https://example.invalid/repo.git', branch: 'main' }]);
  const plan = store.getPlan(res.plan.id);
  assert.equal(plan.branch, `orch/plan/${res.plan.id}`);
  assert.equal(plan.base, 'main');
  assert.equal(plan.base_sha, head);
  assert.equal(plan.head_sha, head);
  assert.equal(typeof plan.updated_at, 'string');
  assert.equal(gitOut(repo, 'rev-parse', `refs/heads/orch/plan/${res.plan.id}`), head, 'the plan branch ref exists in the repo');
  assert.equal(gitOut(repo, 'rev-parse', 'refs/heads/main'), head, 'the owner branch is untouched');
  const deliveries = store.listDeliveries({ plan: res.plan.id });
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].kind, 'plan-branch');
  assert.equal(deliveries[0].state, 'done');
  assert.equal(deliveries[0].target_sha, head);
  assert.ok(store.events().some((e) => e.kind === 'plan-branch-created' && e.data?.plan === res.plan.id), 'the plan-branch-created event is written');
});

test('dispatcher L2: a second plan item launches from the advanced plan branch tip without another fetch', { timeout: 150000 }, async (t) => {
  const { repo, store, call, make } = setup(t, 'fm-l2-plan-advance', { settings: { maxConcurrent: 5, ...DELIVERY_ON } });
  const res = addPlan(store, [
    { id: 'a', ...planItem() },
    { id: 'b', ...planItem({ title: 'write out2.txt', allowlist: ['out2.txt'], route: { cli: 'fake', model: 'localai/qwen3-coder-30b', flags: ['--write-file', 'out2.txt'] } }) },
  ]);
  const head = gitOut(repo, 'rev-parse', 'HEAD');
  let fetches = 0;
  const fetchBase = async () => { fetches++; return { ok: true, sha: head }; };
  const { bases, wrapped } = baseRecorder(call);
  const d = make({ call: wrapped, fetchBase });
  await d.launchNext(d.settings);
  assert.deepEqual(bases, [head]);
  assert.equal(store.getItem(res.mapping.a).state, 'running');
  // Advance the plan branch with a real commit in the throwaway repo.
  const tree = gitOut(repo, 'rev-parse', 'HEAD^{tree}');
  const next = gitOut(repo, 'commit-tree', tree, '-p', head, '-m', 'advance the plan');
  execFileSync('git', ['-C', repo, 'update-ref', `refs/heads/orch/plan/${res.plan.id}`, next]);
  await d.launchNext(d.settings);
  assert.equal(store.getItem(res.mapping.b).state, 'running', store.getItem(res.mapping.b).park_reason);
  assert.deepEqual(bases, [head, next], 'the second item starts from the new plan tip');
  assert.equal(fetches, 1, 'an existing plan branch is used as it is, without another fetch');
  assert.equal(store.getPlan(res.plan.id).head_sha, head, 'the plan row still records the created tip');
});

test('dispatcher L2: a plan item of a project without delivery launches from the default branch as before', { timeout: 150000 }, async (t) => {
  const { store, call, make } = setup(t, 'fm-l2-no-delivery');
  const res = addPlan(store, [{ id: 'a', ...planItem() }]);
  let fetches = 0;
  const { bases, wrapped } = baseRecorder(call);
  const d = make({ call: wrapped, fetchBase: async () => { fetches++; return { ok: true, sha: 'f'.repeat(40) }; } });
  await d.launchNext(d.settings);
  assert.equal(store.getItem(res.mapping.a).state, 'running', store.getItem(res.mapping.a).park_reason);
  assert.deepEqual(bases, ['main'], 'no plan branch: the default branch is the base as today');
  assert.equal(fetches, 0, 'no fetch is configured or needed');
  assert.equal(store.getPlan(res.plan.id).branch, null);
  assert.equal(store.listDeliveries({ plan: res.plan.id }).length, 0);
});

test('dispatcher L2: without a fetch the plan base is stale and the item parks base-stale with no claim or worktree', { timeout: 150000 }, async (t) => {
  const { store, call, make } = setup(t, 'fm-l2-base-stale', { settings: DELIVERY_ON });
  const res = addPlan(store, [{ id: 'a', ...planItem() }]);
  const { bases, wrapped } = baseRecorder(call);
  const d = make({ call: wrapped }); // no fetchBase configured
  await d.launchNext(d.settings);
  const it = store.getItem(res.mapping.a);
  assert.equal(it.state, 'parked');
  assert.equal(it.park_tag, 'base-stale');
  assert.match(it.park_reason, /no fetch configured/);
  assert.deepEqual(bases, [], 'no worktree was created');
  const run = store.currentRun(it.id);
  assert.equal(run.state, 'abandoned');
  assert.equal(run.result.plan_base, 'stale');
  assert.equal(typeof run.result.reason, 'string');
  assert.equal(typeof run.ended_at, 'string');
  assert.equal(readClaim(d.cfg, it.id).state, 'absent', 'no claim for the item is left held');
  assert.equal(store.getPlan(res.plan.id).branch, null);
  assert.equal(store.listDeliveries({ plan: res.plan.id }).length, 0);
});

test('dispatcher L2: a non-plan item of a delivery-enabled project is unchanged', { timeout: 150000 }, async (t) => {
  const { store, call, make } = setup(t, 'fm-l2-solo-delivery', { settings: DELIVERY_ON });
  const it = enqueueLegacyFixture(store, item(), 'test');
  let fetches = 0;
  const { bases, wrapped } = baseRecorder(call);
  const d = make({ call: wrapped, fetchBase: async () => { fetches++; return { ok: true, sha: 'f'.repeat(40) }; } });
  await d.launchNext(d.settings);
  assert.equal(store.getItem(it.id).state, 'running', store.getItem(it.id).park_reason);
  assert.deepEqual(bases, ['main']);
  assert.equal(fetches, 0);
  assert.equal(store.listDeliveries().length, 0);
});

/** Drive a plan item through its first run into a send-back correction intent; returns the pieces. */
async function driveToCorrection(t, name, mode) {
  const { store, call, make } = setup(t, name, { settings: DELIVERY_ON });
  const res = addPlan(store, [{ id: 'a', ...planItem() }]);
  const repo = store.getProject('alpha').repo;
  const head = gitOut(repo, 'rev-parse', 'HEAD');
  const fetchBase = async () => ({ ok: true, sha: head });
  const { bases, wrapped } = baseRecorder(call);
  // Review settings, merged into the stored settings so the delivery patch survives.
  const s = store.getSetting('foreman').value;
  s.review = { ...structuredClone(DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [] },
    tiers: { T1: { implementers: [], reviewers: [] }, T2: { implementers: [], reviewers: [] }, T3: { implementers: [], reviewers: [] } } };
  store.setSetting('foreman', s, 'test');
  const d = make({ call: wrapped, fetchBase, reviewQualified: () => true });
  const it = store.getItem(res.mapping.a);
  await drive(d, store, it.id, ['reviewing', 'parked']);
  assert.equal(store.getItem(it.id).state, 'reviewing', store.getItem(it.id).park_reason);
  assert.deepEqual(bases, [head], 'the first launch used the plan tip');
  const row = store.q('SELECT * FROM reviews WHERE item = ?').get(it.id);
  store.prepareReview(it.id, row); store.attachReview(it.id, row, 'rv-l2');
  const finding = { id: 'F1', kind: 'defect', severity: 'High', in_scope: true, path: 'out.txt', line: 1,
    claim: 'Output is wrong', expected: 'Correct output', evidence: 'Observed output' };
  const route = store.getRun(row.run_row_id).route;
  store.finishReview(it.id, row, 'rv-l2', { outcome: 'send-back', containment: 'clear', unresolved: false, verdict: 'changes-required',
    findings: { blocking: [finding], needsValidation: [] } }, {}, { autoReview: true, maxFailedAttempts: 3,
    correction: { tier: 'local', route, findings: [{ ...finding, blocking: true }], attempt: { outcome: 'defect', findings: [{ key: 'F1', substantiveEdit: true }] } } }, 'foreman');
  const intent = JSON.parse(store.kvGet(`correction:${it.id}`));
  assert.equal(intent.source.baseline, head, 'the recorded baseline is the plan tip the first run used');
  if (mode) store.kvSet(`correction:${it.id}`, JSON.stringify({ ...intent, mode }));
  return { store, d, it, head, bases, intent, res };
}

test('dispatcher L2: a carry correction of a plan item launches from its recorded baseline', { timeout: 150000 }, async (t) => {
  const { store, d, it, head, bases } = await driveToCorrection(t, 'fm-l2-correction-carry', null);
  await d.launchNext(d.settings);
  assert.deepEqual(bases, [head, head], 'the correction worktree starts from the recorded baseline (the plan tip)');
  assert.equal(JSON.parse(store.kvGet(`correction:${it.id}`)).status, 'consumed');
  const runRow = store.currentRun(it.id);
  assert.equal(runRow.state, 'running', 'the correction run is running');
  assert.ok(runRow.run_id, 'the correction started a worker (worker run id recorded)');
});

test('dispatcher L2: a fresh correction of a plan item also launches from its recorded baseline', { timeout: 150000 }, async (t) => {
  const { store, d, it, head, bases } = await driveToCorrection(t, 'fm-l2-correction-fresh', 'fresh');
  await d.launchNext(d.settings);
  assert.deepEqual(bases, [head, head], 'fresh mode of a plan item of a delivery-enabled project uses the recorded baseline, not the default branch');
  assert.equal(JSON.parse(store.kvGet(`correction:${it.id}`)).status, 'consumed');
  const runRow = store.currentRun(it.id);
  assert.equal(runRow.state, 'running', 'the correction run is running');
  assert.ok(runRow.run_id, 'the correction started a worker (worker run id recorded)');
});

test('dispatcher L2: a plan that left its live states before start abandons the run and returns the item to ready', { timeout: 150000 }, async (t) => {
  const { store, call, make } = setup(t, 'fm-l2-not-live', { settings: DELIVERY_ON });
  const res = addPlan(store, [{ id: 'a', ...planItem() }]);
  // The plan leaves its live states between pickNext and start (a replacement plan or a
  // goal change submitted from another process). pickNext would not pick it any more, so
  // start() is called directly with a run row, the way the returnLaneBusy test calls it.
  store.q("UPDATE plans SET state = 'superseded' WHERE id = ?").run(res.plan.id);
  const { bases, wrapped } = baseRecorder(call);
  const d = make({ call: wrapped, fetchBase: async () => ({ ok: true, sha: 'f'.repeat(40) }) });
  const it = store.getItem(res.mapping.a);
  const route = it.spec.route;
  const run = store.startRun(it.id, route, 'foreman');
  await d.start(store.getItem(it.id), store.getProject('alpha'), run, route, d.settings, null);
  const after = store.getItem(res.mapping.a);
  assert.equal(after.state, 'ready', 'the item is back to ready, not parked');
  assert.equal(after.park_tag, null);
  const runRow = store.currentRun(it.id);
  assert.equal(runRow.state, 'abandoned');
  assert.equal(runRow.result.plan_base, 'not-live');
  assert.match(runRow.result.reason, /superseded/);
  assert.equal(typeof runRow.ended_at, 'string');
  assert.deepEqual(bases, [], 'no worktree was created');
  assert.equal(readClaim(d.cfg, it.id).state, 'absent', 'no claim is held');
  assert.equal(store.getPlan(res.plan.id).branch, null);
  assert.equal(store.listDeliveries({ plan: res.plan.id }).length, 0);
});

// ---- L2b: mid-flight plan and item changes, and the base failures the re-review found untested ----

test('dispatcher L2: a plan that leaves its live states during the fetch abandons the delivery and returns the item to ready', { timeout: 150000 }, async (t) => {
  const { repo, store, call, make } = setup(t, 'fm-l2b-not-live-in-fetch', { settings: DELIVERY_ON });
  const res = addPlan(store, [{ id: 'a', ...planItem() }]);
  const head = gitOut(repo, 'rev-parse', 'HEAD');
  const { bases, wrapped } = baseRecorder(call);
  const it = store.getItem(res.mapping.a);
  const route = it.spec.route;
  const run = store.startRun(it.id, route, 'foreman');
  const d = make({ call: wrapped, fetchBase: async () => {
    store.q("UPDATE plans SET state = 'superseded' WHERE id = ?").run(res.plan.id);
    return { ok: true, sha: head };
  } });
  await d.start(store.getItem(it.id), store.getProject('alpha'), run, route, d.settings, null);
  const after = store.getItem(res.mapping.a);
  assert.equal(after.state, 'ready', 'the item is back to ready, not parked');
  assert.equal(after.park_tag, null);
  const runRow = store.currentRun(it.id);
  assert.equal(runRow.state, 'abandoned');
  assert.equal(runRow.result.plan_base, 'not-live');
  assert.match(runRow.result.reason, /left its live states/);
  assert.equal(typeof runRow.ended_at, 'string');
  assert.deepEqual(bases, [], 'no worktree was created');
  assert.equal(readClaim(d.cfg, it.id).state, 'absent', 'no claim is held');
  const deliveries = store.listDeliveries({ plan: res.plan.id });
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].state, 'abandoned');
  assert.equal(gitOut(repo, 'rev-parse', `refs/heads/orch/plan/${res.plan.id}`), head, 'the ref was created and left in place');
  assert.equal(store.getPlan(res.plan.id).branch, null, 'the plan has no recorded branch');
});

test('dispatcher L2: an operator park during the fetch leaves the item parked and only abandons the run', { timeout: 150000 }, async (t) => {
  const { store, call, make } = setup(t, 'fm-l2b-park-in-fetch', { settings: DELIVERY_ON });
  const res = addPlan(store, [{ id: 'a', ...planItem() }]);
  const { bases, wrapped } = baseRecorder(call);
  const it = store.getItem(res.mapping.a);
  const route = it.spec.route;
  const run = store.startRun(it.id, route, 'foreman');
  const d = make({ call: wrapped, fetchBase: async () => {
    store.transition(it.id, 'parked', { actor: 'test', parkTag: 'operator', reason: 'by hand' });
    return { ok: false, reason: 'boom' };
  } });
  await d.start(store.getItem(it.id), store.getProject('alpha'), run, route, d.settings, null);
  const after = store.getItem(it.id);
  assert.equal(after.state, 'parked');
  assert.equal(after.park_tag, 'operator');
  assert.equal(after.park_reason, 'by hand');
  const runRow = store.currentRun(it.id);
  assert.equal(runRow.state, 'abandoned');
  assert.equal(runRow.result.plan_base, 'item-no-longer-running');
  assert.deepEqual(bases, [], 'no worktree was created');
  assert.equal(readClaim(d.cfg, it.id).state, 'absent', 'no claim is held');
});

test('dispatcher L2: a stale transient fetch result neither counts toward the retry bound nor moves the item', { timeout: 150000 }, async (t) => {
  const { store, call, make } = setup(t, 'fm-l2b-stale-transient', { settings: DELIVERY_ON });
  const res = addPlan(store, [{ id: 'a', ...planItem() }]);
  const it = store.getItem(res.mapping.a);
  const route = it.spec.route;
  const run = store.startRun(it.id, route, 'foreman');
  const d = make({ call, fetchBase: async () => {
    store.transition(it.id, 'parked', { actor: 'test', parkTag: 'operator', reason: 'by hand' });
    return { ok: false, transient: true, reason: 'network down' };
  } });
  await d.start(store.getItem(it.id), store.getProject('alpha'), run, route, d.settings, null);
  const after = store.getItem(it.id);
  assert.equal(after.state, 'parked');
  assert.equal(after.park_tag, 'operator');
  assert.equal(store.kvGet(`fetch-transient:${it.id}`), null, 'a stale result does not count');
  assert.equal(store.currentRun(it.id).result.plan_base, 'item-no-longer-running');
});

test('dispatcher L2: an operator park during a successful fetch abandons the run without claiming or launching', { timeout: 150000 }, async (t) => {
  const { repo, store, call, make } = setup(t, 'fm-l2b-park-in-fetch-ok', { settings: DELIVERY_ON });
  const res = addPlan(store, [{ id: 'a', ...planItem() }]);
  const head = gitOut(repo, 'rev-parse', 'HEAD');
  const { bases, wrapped } = baseRecorder(call);
  const it = store.getItem(res.mapping.a);
  const route = it.spec.route;
  const run = store.startRun(it.id, route, 'foreman');
  const calls = [];
  const recording = async (argv, options) => { calls.push(argv[0]); return wrapped(argv, options); };
  const d = make({ call: recording, fetchBase: async () => {
    store.transition(it.id, 'parked', { actor: 'test', parkTag: 'operator', reason: 'by hand' });
    return { ok: true, sha: head };
  } });
  await d.start(store.getItem(it.id), store.getProject('alpha'), run, route, d.settings, null);
  const after = store.getItem(res.mapping.a);
  assert.equal(after.state, 'parked', 'the operator park is left unchanged');
  assert.equal(after.park_tag, 'operator');
  assert.equal(after.park_reason, 'by hand');
  const runRow = store.currentRun(it.id);
  assert.equal(runRow.state, 'abandoned');
  assert.equal(runRow.result.plan_base, 'item-no-longer-running');
  assert.equal(typeof runRow.ended_at, 'string');
  assert.deepEqual(bases, [], 'no worktree was created');
  assert.equal(readClaim(d.cfg, it.id).state, 'absent', 'no claim is held');
  assert.equal(calls.includes('claim'), false, 'the claim command was never issued');
  assert.equal(calls.includes('run'), false, 'no worker was launched');
  assert.equal(store.getPlan(res.plan.id).branch, `orch/plan/${res.plan.id}`, 'the plan branch was still ensured');
  assert.equal(gitOut(repo, 'rev-parse', `refs/heads/orch/plan/${res.plan.id}`), head, 'the plan ref exists');
});

test('dispatcher L2: an operator park during project setup leaves the item parked and only abandons the run', { timeout: 150000 }, async (t) => {
  const { c, store, make } = setup(t, 'fm-l2b-park-in-setup');
  const it = enqueueLegacyFixture(store, item(), 'test');
  // The project's setup command parks the running item from a child process and then fails,
  // the way an operator would park it by hand while the setup runs.
  const script = [
    "const { pathToFileURL } = require('url');",
    "import(pathToFileURL(process.argv[1]).href).then((m) => {",
    "  const s = m.Store.open(process.argv[2]);",
    "  s.transition(process.argv[3], 'parked', { actor: 'test', parkTag: 'operator', reason: 'by hand' });",
    "  s.close();",
    "  process.exit(3);",
    "}).catch(() => process.exit(4));",
  ].join('\n');
  store.q("UPDATE projects SET setup_json = ? WHERE id = 'alpha'").run(JSON.stringify({
    argv: ['node', '-e', script, path.join(path.dirname(TEST_ROOT), 'src', 'foreman', 'store.mjs'), c.stateRoot, it.id],
    timeout_s: 60,
  }));
  const d = make({});
  await d.launchNext(d.settings);
  const after = store.getItem(it.id);
  assert.equal(after.state, 'parked');
  assert.equal(after.park_tag, 'operator');
  assert.equal(after.park_reason, 'by hand');
  const runRow = store.currentRun(it.id);
  assert.equal(runRow.state, 'abandoned');
  assert.equal(runRow.result.setup, 'failed');
  assert.equal(readClaim(d.cfg, it.id).state, 'absent', 'the claim was released');
});

test('dispatcher L2: a correction of a plan item never ensures the plan branch', { timeout: 150000 }, async (t) => {
  const { store, call, make } = setup(t, 'fm-l2b-correction-no-ensure');
  const res = addPlan(store, [{ id: 'a', ...planItem() }]);
  const repo = store.getProject('alpha').repo;
  const head = gitOut(repo, 'rev-parse', 'HEAD');
  let fetchCalls = 0;
  const fetchBase = async () => { fetchCalls++; return { ok: true, sha: head }; };
  const { bases, wrapped } = baseRecorder(call);
  // Review settings only: delivery stays off for the first run, so the plan never gets a branch.
  const s = store.getSetting('foreman', {}).value;
  s.review = { ...structuredClone(DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [] },
    tiers: { T1: { implementers: [], reviewers: [] }, T2: { implementers: [], reviewers: [] }, T3: { implementers: [], reviewers: [] } } };
  store.setSetting('foreman', s, 'test');
  const d = make({ call: wrapped, fetchBase, reviewQualified: () => true });
  const it = store.getItem(res.mapping.a);
  await drive(d, store, it.id, ['reviewing', 'parked']);
  assert.equal(store.getItem(it.id).state, 'reviewing', store.getItem(it.id).park_reason);
  assert.deepEqual(bases, ['main'], 'the first launch used the default branch (delivery was off)');
  assert.equal(fetchCalls, 0, 'no fetch while delivery is off');
  const row = store.q('SELECT * FROM reviews WHERE item = ?').get(it.id);
  store.prepareReview(it.id, row); store.attachReview(it.id, row, 'rv-l2b');
  const finding = { id: 'F1', kind: 'defect', severity: 'High', in_scope: true, path: 'out.txt', line: 1,
    claim: 'Output is wrong', expected: 'Correct output', evidence: 'Observed output' };
  const route = store.getRun(row.run_row_id).route;
  store.finishReview(it.id, row, 'rv-l2b', { outcome: 'send-back', containment: 'clear', unresolved: false, verdict: 'changes-required',
    findings: { blocking: [finding], needsValidation: [] } }, {}, { autoReview: true, maxFailedAttempts: 3,
    correction: { tier: 'local', route, findings: [{ ...finding, blocking: true }], attempt: { outcome: 'defect', findings: [{ key: 'F1', substantiveEdit: true }] } } }, 'foreman');
  const intent = JSON.parse(store.kvGet(`correction:${it.id}`));
  assert.equal(intent.source.baseline, head, 'the recorded baseline is the commit the first run used');
  assert.equal(store.getPlan(res.plan.id).branch, null, 'the plan has NO recorded branch');
  // Delivery is enabled only now: the correction must still not ensure the branch.
  saveSettings(store, DELIVERY_ON, 'test');
  await d.launchNext(d.settings);
  assert.equal(fetchCalls, 0, 'the correction never calls fetchBase');
  assert.deepEqual(bases, ['main', head], 'the correction launches from its recorded baseline');
  assert.equal(store.getPlan(res.plan.id).branch, null, 'still no recorded branch');
  assert.equal(store.listDeliveries({ plan: res.plan.id }).length, 0, 'no deliveries row exists');
  assert.equal(JSON.parse(store.kvGet(`correction:${it.id}`)).status, 'consumed');
  const runRow = store.currentRun(it.id);
  assert.equal(runRow.state, 'running', 'the correction run is running');
  assert.ok(runRow.run_id, 'the correction started a worker (worker run id recorded)');
});

test('dispatcher L2: transient fetch failures retry ready and permanent failures park base-stale', { timeout: 150000 }, async (t) => {
  /** @type {Array<[string, (o: {repo: string, head: string}) => any, RegExp, boolean]>} */
  const cases = [
    ['fetch-throws', () => async () => { throw new Error('boom'); }, /fetch failed: boom/, true],
    ['fetch-transient', () => async () => ({ ok: false, transient: true, reason: 'busy' }), /busy/, true],
    ['fetch-refuses', () => async () => ({ ok: false, reason: 'missing branch' }), /missing branch/, false],
    ['diverged', ({ repo, head }) => {
      fs.writeFileSync(path.join(repo, 'c.txt'), 'three\n');
      gitOut(repo, 'add', '-A');
      gitOut(repo, 'commit', '-m', 'local advance'); // the local default branch moves past the fetched tip
      return async () => ({ ok: true, sha: head });
    }, /base is stale/, false],
  ];
  for (const [name, makeFetch, pattern, transient] of cases) {
    const { repo, store, call, make } = setup(t, `fm-l2b-stale-${name}`, { settings: DELIVERY_ON });
    const res = addPlan(store, [{ id: 'a', ...planItem() }]);
    const head = gitOut(repo, 'rev-parse', 'HEAD');
    const fetchBase = makeFetch({ repo, head });
    const { bases, wrapped } = baseRecorder(call);
    const d = make({ call: wrapped, fetchBase });
    await d.launchNext(d.settings);
    const it = store.getItem(res.mapping.a);
    assert.equal(it.state, transient ? 'ready' : 'parked', name);
    if (transient) assert.equal(it.park_tag, null, name);
    else assert.equal(it.park_tag, 'base-stale', name);
    if (!transient) assert.match(it.park_reason, pattern, name);
    const run = store.currentRun(it.id);
    if (transient) assert.match(run.result.reason, pattern, name);
    assert.equal(run.state, 'abandoned', name);
    assert.equal(run.result.plan_base, transient ? 'fetch-unavailable' : 'stale', name);
    assert.deepEqual(bases, [], `${name}: no worktree was created`);
    assert.equal(readClaim(d.cfg, it.id).state, 'absent', `${name}: no claim is held`);
  }
});

test('dispatcher L2: five consecutive transient fetch failures park the item base-stale', { timeout: 150000 }, async (t) => {
  const { store, call, make } = setup(t, 'fm-l2b-fetch-bound', { settings: DELIVERY_ON });
  const res = addPlan(store, [{ id: 'a', ...planItem() }]);
  const { bases, wrapped } = baseRecorder(call);
  const it = store.getItem(res.mapping.a);
  const route = it.spec.route;
  const d = make({ call: wrapped, fetchBase: async () => ({ ok: false, transient: true, reason: 'busy' }) });
  for (let i = 1; i <= 4; i++) {
    const run = store.startRun(it.id, route, 'foreman');
    await d.start(store.getItem(it.id), store.getProject('alpha'), run, route, d.settings, null);
    const after = store.getItem(it.id);
    assert.equal(after.state, 'ready', `try ${i}: the item stays ready`);
    assert.equal(after.park_tag, null, `try ${i}: nothing is parked`);
    assert.equal(store.kvGet(`fetch-transient:${it.id}`), String(i), `try ${i}: the counter counts consecutive transients`);
  }
  const run = store.startRun(it.id, route, 'foreman');
  await d.start(store.getItem(it.id), store.getProject('alpha'), run, route, d.settings, null);
  const after = store.getItem(it.id);
  assert.equal(after.state, 'parked', 'the fifth consecutive transient failure parks the item');
  assert.equal(after.park_tag, 'base-stale');
  assert.match(after.park_reason, /fetch unavailable after 5 tries: busy/);
  assert.equal(store.kvGet(`fetch-transient:${it.id}`), null, 'the counter is deleted with the park');
  const runRow = store.currentRun(it.id);
  assert.equal(runRow.state, 'abandoned');
  assert.equal(runRow.result.plan_base, 'stale');
  assert.deepEqual(bases, [], 'no worktree was created');
  assert.equal(readClaim(d.cfg, it.id).state, 'absent', 'no claim is held');
});

test('dispatcher L2: a successful fetch resets the transient-failure counter', { timeout: 150000 }, async (t) => {
  const { repo, store, call, make } = setup(t, 'fm-l2b-fetch-reset', { settings: DELIVERY_ON });
  const res = addPlan(store, [{ id: 'a', ...planItem() }]);
  const head = gitOut(repo, 'rev-parse', 'HEAD');
  const { bases, wrapped } = baseRecorder(call);
  const it = store.getItem(res.mapping.a);
  const route = it.spec.route;
  let fetches = 0;
  const d = make({ call: wrapped, fetchBase: async () => {
    fetches++;
    return fetches <= 2 ? { ok: false, transient: true, reason: 'busy' } : { ok: true, sha: head };
  } });
  for (let i = 1; i <= 2; i++) {
    const run = store.startRun(it.id, route, 'foreman');
    await d.start(store.getItem(it.id), store.getProject('alpha'), run, route, d.settings, null);
    assert.equal(store.getItem(it.id).state, 'ready', `try ${i}`);
    assert.equal(store.kvGet(`fetch-transient:${it.id}`), String(i), `try ${i}`);
  }
  const run = store.startRun(it.id, route, 'foreman');
  await d.start(store.getItem(it.id), store.getProject('alpha'), run, route, d.settings, null);
  assert.equal(store.kvGet(`fetch-transient:${it.id}`), null, 'a successful fetch deletes the counter');
  assert.deepEqual(bases, [head], 'the launch proceeded from the plan branch tip');
  assert.equal(gitOut(repo, 'rev-parse', `refs/heads/orch/plan/${res.plan.id}`), head, 'the plan branch was created');
});
