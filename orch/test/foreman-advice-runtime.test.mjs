import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeCase } from './helpers.mjs';
import { craftFinishedRun } from './wf-helpers.mjs';
import { Store } from '../src/foreman/store.mjs';
import { addProject, acceptItem, skipOperatorAdvice, validateOperatorReview } from '../src/foreman/api.mjs';
import { enqueueLegacyFixture } from './foreman-fixtures.mjs';
import { loadConfig } from '../src/config.mjs';
import { cmdClaim } from '../src/claims.mjs';
import { Dispatcher } from '../src/foreman/dispatcher.mjs';
import { DEFAULT_REVIEW_SETTINGS } from '../src/foreman/review-settings.mjs';

for (const verdict of ['kept', 'revert', 'fallback']) test(`independent advice assessment ${verdict} reaches its terminal outcome`, async t => {
  const c = makeCase('advice-runtime'), store = Store.open(c.stateRoot);
  t.after(() => { store.close(); c.cleanup(); });
  const git = (...args) => execFileSync('git', args, { cwd: c.work, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'original\n'); git('add', '.'); git('commit', '-qm', 'baseline');
  const baseline = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'implementation\n'); git('add', '.'); git('commit', '-qm', 'before advice');
  const beforeTree = git('rev-parse', 'HEAD^{tree}'), before = git('commit-tree', beforeTree, '-p', baseline, '-m', 'before snapshot');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'implementation clearer\n'); git('add', '.'); git('commit', '-qm', 'after advice');
  const tree = git('rev-parse', 'HEAD^{tree}'), snapshot = git('commit-tree', tree, '-p', baseline, '-m', 'after snapshot');
  addProject(store, { id: 'alpha', repo: c.work }, 'test');
  const item = enqueueLegacyFixture(store, { project: 'alpha', title: 'advice', goal_ref: 'g', handoff: 'change file', allowlist: ['file.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }], review: 'full' }, 'test');
  const cfg = loadConfig(c.stateRoot), claim = await cmdClaim(cfg, { _: [item.id], by: 'foreman', json: true }, { log() {} }); assert.ok('token' in claim);
  const run = store.startRun(item.id, { cli: 'fake', model: 'worker' }, 'foreman');
  const worker = craftFinishedRun(c.stateRoot, { dir: c.work, baseline, allow: ['file.txt'], wp: item.id, extra: { model_actual: 'worker' } });
  store.updateRun(run.id, { run_id: worker, worktree: c.work, state: 'finished' });
  store.event('launched', { item: item.id, run: worker, actor: 'foreman', data: { attempt: run.attempt } });
  store.event('acceptance', { item: item.id, run: worker, actor: 'foreman', data: { results: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] } });
  store.transition(item.id, 'verifying', { actor: 'foreman' });
  const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: worker, snapshot, tree, baseline, claimToken: claim.token, autoReview: true }, 'foreman');
  const advice = { id: 'I1', kind: 'improvement', category: 'clarity', path: 'file.txt', claim: 'clarify' };
  const pre = { snapshot: before, tree: beforeTree, baseline, acceptance: [{ index: 1, status: 'pass' }] };
  store.kvSet('advice-episode:100', JSON.stringify({ snapshot: before, tree: beforeTree, baseline, advisor: { model: 'advisor', identitySource: 'runtime-reported' }, improvements: [advice], evidence: { acceptance: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] }, ...(verdict === 'fallback' ? { lastPost: pre, history: [{ snapshot, tree, decision: { retained: [{ id: 'I2', verdict: 'kept' }] } }] } : { history: [] }) }));
  store.kvSet(`advice-assessment:${row.id}`, JSON.stringify({ episodeId: 100, ...(verdict === 'fallback' ? { stage: 'followup', partialRevertFailed: true } : {}), runId: run.id, workerRun: worker, implementer: 'worker', actualImplementer: 'worker', responses: { responses: { I1: { status: 'APPLIED', detail: 'clearer' } } }, pre, post: { snapshot, tree, baseline, acceptance: [{ index: 1, status: 'pass' }] } }));
  const review = { ...structuredClone(DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [] } };
  review.tiers.T1.reviewers = [{ cli: 'fake', model: 'assessor' }]; store.setSetting('foreman', { review }, 'foreman');
  let launches = 0;
  const call = async (argv, opts) => {
    if (argv[0] === 'review' && !argv.includes('--finish')) { launches++; const prompt = fs.readFileSync(argv[argv.indexOf('--prompt') + 1], 'utf8'); assert.match(prompt, /implementation clearer/); assert.match(prompt, /I1/); return { out: { review_id: 'rv-1', run_id: 'assessor-run', status: 'running' } }; }
    if (argv[0] === 'review') return { out: { id: 'rv-1', status: 'finished', implementer_run: worker, ref: snapshot, commit: snapshot, run_id: 'assessor-run', reviewer_cli: 'fake', reviewer_model: 'assessor', reviewer_model_actual: 'assessor', containment: 'clean', outcome: 'reviewed' } };
    if (argv[0] === 'result') return { ok: true, out: { id: 'assessor-run', status: 'completed', model_requested: 'assessor', final_message: '```orch-review\n' + JSON.stringify({ nonce: row.nonce, findings: [], rubrics: [], coverage: ['checked'], limitations: [] }) + '\n```\n```orch-assessment\n' + JSON.stringify({ nonce: row.nonce, assessments: [{ id: 'I1', verdict: verdict === 'fallback' ? 'kept' : verdict, reason: 'assessed', evidence: 'diff' }] }) + '\n```' } };
    if (argv[0] === 'worktree') return (await import('../src/foreman/engine.mjs')).makeCall(c.stateRoot)(argv, opts);
    throw new Error(`unexpected ${argv[0]}`);
  };
  const d = new Dispatcher({ store, stateRoot: c.stateRoot, call, reviewQualified: () => true,
    reviewRouteFacts: () => ({ risk: 'standard', implementerModels: [{ model: 'worker', family: 'worker' }], routes: [{ cli: 'fake', model: 'assessor', family: 'assessor', available: true, taskFit: true, quota: 'eligible' }] }) });
  await d.tick(); assert.equal(launches, 1);
  await d.tick(); assert.equal(store.getItem(item.id).state, 'needs-review');
  const history = JSON.parse(store.kvGet('advice-episode:100')).history.at(-1).decision;
  assert.equal((verdict === 'kept' ? history.retained : history.rejected)[0].id, 'I1');
  if (verdict !== 'kept') {
    const restored = JSON.parse(store.kvGet(`accepted-restore:${item.id}`));
    assert.equal(fs.readFileSync(path.join(restored.path, 'file.txt'), 'utf8').replace(/\r\n/g, '\n'), 'implementation\n');
    assert.equal(acceptItem(store, item.id, 'operator', 'accept', c.stateRoot).state, 'done');
  }
});

test('a follow-up assessment with no actionable items stays parked instead of entering validate-advice', async t => {
  const c = makeCase('advice-runtime-noactionable'), store = Store.open(c.stateRoot);
  t.after(() => { store.close(); c.cleanup(); });
  const git = (...args) => execFileSync('git', args, { cwd: c.work, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'original\n'); git('add', '.'); git('commit', '-qm', 'baseline');
  const baseline = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'implementation\n'); git('add', '.'); git('commit', '-qm', 'before advice');
  const beforeTree = git('rev-parse', 'HEAD^{tree}'), before = git('commit-tree', beforeTree, '-p', baseline, '-m', 'before snapshot');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'implementation clearer\n'); git('add', '.'); git('commit', '-qm', 'after advice');
  const tree = git('rev-parse', 'HEAD^{tree}'), snapshot = git('commit-tree', tree, '-p', baseline, '-m', 'after snapshot');
  addProject(store, { id: 'alpha', repo: c.work }, 'test');
  const item = enqueueLegacyFixture(store, { project: 'alpha', title: 'advice', goal_ref: 'g', handoff: 'change file', allowlist: ['file.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }], review: 'full' }, 'test');
  const cfg = loadConfig(c.stateRoot), claim = await cmdClaim(cfg, { _: [item.id], by: 'foreman', json: true }, { log() {} }); assert.ok('token' in claim);
  const run = store.startRun(item.id, { cli: 'fake', model: 'worker' }, 'foreman');
  const worker = craftFinishedRun(c.stateRoot, { dir: c.work, baseline, allow: ['file.txt'], wp: item.id, extra: { model_actual: 'worker' } });
  store.updateRun(run.id, { run_id: worker, worktree: c.work, state: 'finished' });
  store.event('launched', { item: item.id, run: worker, actor: 'foreman', data: { attempt: run.attempt } });
  store.event('acceptance', { item: item.id, run: worker, actor: 'foreman', data: { results: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] } });
  store.transition(item.id, 'verifying', { actor: 'foreman' });
  const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: worker, snapshot, tree, baseline, claimToken: claim.token, autoReview: true }, 'foreman');
  const improvements = [
    { id: 'I1', kind: 'improvement', category: 'clarity', path: 'file.txt', claim: 'clarify' },
    { id: 'I2', kind: 'improvement', category: 'clarity', path: 'file.txt', claim: 'rename' },
  ];
  const pre = { snapshot: before, tree: beforeTree, baseline, acceptance: [{ index: 1, status: 'pass' }] };
  // A follow-up episode: one earlier round already exists, so a kept + revert split
  // with an empty actionable list must not enter the validate-advice operator path.
  store.kvSet('advice-episode:100', JSON.stringify({ snapshot: before, tree: beforeTree, baseline, advisor: { model: 'advisor', identitySource: 'runtime-reported' }, improvements, evidence: { acceptance: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] }, history: [{ snapshot, tree, reviewId: 'previous-round', decision: { retained: [] } }] }));
  store.kvSet(`advice-assessment:${row.id}`, JSON.stringify({ episodeId: 100, runId: run.id, workerRun: worker, implementer: 'worker', actualImplementer: 'worker', responses: { responses: { I1: { status: 'APPLIED', detail: 'clearer' }, I2: { status: 'APPLIED', detail: 'renamed' } } }, pre, post: { snapshot, tree, baseline, acceptance: [{ index: 1, status: 'pass' }] } }));
  const review = { ...structuredClone(DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [] } };
  review.tiers.T1.reviewers = [{ cli: 'fake', model: 'assessor' }]; store.setSetting('foreman', { review }, 'foreman');
  let launches = 0;
  const call = async (argv, opts) => {
    if (argv[0] === 'review' && !argv.includes('--finish')) { launches++; return { out: { review_id: 'rv-1', run_id: 'assessor-run', status: 'running' } }; }
    if (argv[0] === 'review') return { out: { id: 'rv-1', status: 'finished', implementer_run: worker, ref: snapshot, commit: snapshot, run_id: 'assessor-run', reviewer_cli: 'fake', reviewer_model: 'assessor', reviewer_model_actual: 'assessor', containment: 'clean', outcome: 'reviewed' } };
    if (argv[0] === 'result') return { ok: true, out: { id: 'assessor-run', status: 'completed', model_requested: 'assessor', final_message: '```orch-review\n' + JSON.stringify({ nonce: row.nonce, findings: [], rubrics: [], coverage: ['checked'], limitations: [] }) + '\n```\n```orch-assessment\n' + JSON.stringify({ nonce: row.nonce, assessments: [{ id: 'I1', verdict: 'kept', reason: 'assessed', evidence: 'diff' }, { id: 'I2', verdict: 'revert', reason: 'undo it', evidence: 'diff' }] }) + '\n```' } };
    if (argv[0] === 'worktree') return (await import('../src/foreman/engine.mjs')).makeCall(c.stateRoot)(argv, opts);
    throw new Error(`unexpected ${argv[0]}`);
  };
  const d = new Dispatcher({ store, stateRoot: c.stateRoot, call, reviewQualified: () => true,
    reviewRouteFacts: () => ({ risk: 'standard', implementerModels: [{ model: 'worker', family: 'worker' }], routes: [{ cli: 'fake', model: 'assessor', family: 'assessor', available: true, taskFit: true, quota: 'eligible' }] }) });
  await d.tick(); assert.equal(launches, 1);
  await d.tick();
  const saved = store.q('SELECT outcome, verdict FROM reviews WHERE id = ?').get(row.id);
  assert.equal(saved.outcome, 'park-unresolved');
  assert.notEqual(saved.outcome, 'validate-advice');
  assert.equal(saved.verdict, 'advice-assessment-pending');
  assert.equal(store.getItem(item.id).state, 'parked');
  assert.equal(store.getItem(item.id).park_tag, 'review-unresolved');
  const episode = JSON.parse(store.kvGet('advice-episode:100'));
  assert.equal(episode.history.length, 2);
  assert.equal(skipOperatorAdvice(store, item.id, { round: row.round, snapshot: row.snapshot }, 'operator').status, 'stale');
});

test('non-pass review with revert assessment never turns into pass and blocking+revert preserves assessment', async t => {
  for (const mode of ['failed-rubric', 'blocking-defect']) {
    const c = makeCase(`advice-${mode}`), store = Store.open(c.stateRoot);
    t.after(() => { store.close(); c.cleanup(); });
    const git = (...args) => execFileSync('git', args, { cwd: c.work, encoding: 'utf8', windowsHide: true }).trim();
    git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
    fs.writeFileSync(path.join(c.work, 'file.txt'), 'original\n'); git('add', '.'); git('commit', '-qm', 'baseline');
    const baseline = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(c.work, 'file.txt'), 'implementation\n'); git('add', '.'); git('commit', '-qm', 'before advice');
    const beforeTree = git('rev-parse', 'HEAD^{tree}'), before = git('commit-tree', beforeTree, '-p', baseline, '-m', 'before snapshot');
    fs.writeFileSync(path.join(c.work, 'file.txt'), 'implementation clearer\n'); git('add', '.'); git('commit', '-qm', 'after advice');
    const tree = git('rev-parse', 'HEAD^{tree}'), snapshot = git('commit-tree', tree, '-p', baseline, '-m', 'after snapshot');
    addProject(store, { id: 'alpha', repo: c.work }, 'test');
    const acceptance = mode === 'failed-rubric'
      ? [{ kind: 'command', argv: ['node', '-v'] }, { kind: 'rubric', text: 'must work' }]
      : [{ kind: 'command', argv: ['node', '-v'] }];
    const item = enqueueLegacyFixture(store, { project: 'alpha', title: 'advice', goal_ref: 'g', handoff: 'change file', allowlist: ['file.txt'], acceptance, review: 'full' }, 'test');
    const cfg = loadConfig(c.stateRoot), claim = await cmdClaim(cfg, { _: [item.id], by: 'foreman', json: true }, { log() {} });
    assert.ok('token' in claim);
    const run = store.startRun(item.id, { cli: 'fake', model: 'worker' }, 'foreman');
    const worker = craftFinishedRun(c.stateRoot, { dir: c.work, baseline, allow: ['file.txt'], wp: item.id, extra: { model_actual: 'worker' } });
    store.updateRun(run.id, { run_id: worker, worktree: c.work, state: 'finished' });
    store.event('launched', { item: item.id, run: worker, actor: 'foreman', data: { attempt: run.attempt } });
    store.event('acceptance', { item: item.id, run: worker, actor: 'foreman', data: { results: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] } });
    store.transition(item.id, 'verifying', { actor: 'foreman' });
    const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: worker, snapshot, tree, baseline, claimToken: claim.token, autoReview: true }, 'foreman');
    const advice = { id: 'I1', kind: 'improvement', category: 'clarity', path: 'file.txt', claim: 'clarify' };
    const pre = { snapshot: before, tree: beforeTree, baseline, acceptance: [{ index: 1, status: 'pass' }] };
    store.kvSet('advice-episode:100', JSON.stringify({ snapshot: before, tree: beforeTree, baseline, advisor: { model: 'advisor', identitySource: 'runtime-reported' }, improvements: [advice], evidence: { acceptance: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] }, history: [] }));
    store.kvSet(`advice-assessment:${row.id}`, JSON.stringify({ episodeId: 100, runId: run.id, workerRun: worker, implementer: 'worker', actualImplementer: 'worker', responses: { responses: { I1: { status: 'APPLIED', detail: 'clearer' } } }, pre, post: { snapshot, tree, baseline, acceptance: [{ index: 1, status: 'pass' }] } }));
    const review = { ...structuredClone(DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [] } };
    review.tiers.T1.reviewers = [{ cli: 'fake', model: 'assessor' }]; store.setSetting('foreman', { review }, 'foreman');
    const reviewBlock = mode === 'failed-rubric'
      ? { nonce: row.nonce, verdict: 'changes-required', findings: [], rubrics: [{ index: 0, met: 'unmet', reason: 'not satisfied' }], coverage: ['checked'], limitations: [] }
      : { nonce: row.nonce, verdict: 'changes-required', findings: [{ id: 'F1', kind: 'defect', severity: 'high', in_scope: true, path: 'file.txt', line: 1, claim: 'Broken', evidence: 'file.txt:1', expected: 'Fixed', spec_ref: null, category: 'off-spec done', failure_scenario: 'fails' }], rubrics: [], coverage: ['checked'], limitations: [] };
    const call = async (argv, opts) => {
      if (argv[0] === 'review' && !argv.includes('--finish')) return { out: { review_id: 'rv-1', run_id: 'assessor-run', status: 'running' } };
      if (argv[0] === 'review') return { out: { id: 'rv-1', status: 'finished', implementer_run: worker, ref: snapshot, commit: snapshot, run_id: 'assessor-run', reviewer_cli: 'fake', reviewer_model: 'assessor', reviewer_model_actual: 'assessor', containment: 'clean', outcome: 'reviewed' } };
      if (argv[0] === 'result') return { ok: true, out: { id: 'assessor-run', status: 'completed', model_requested: 'assessor', final_message: '```orch-review\n' + JSON.stringify(reviewBlock) + '\n```\n```orch-assessment\n' + JSON.stringify({ nonce: row.nonce, assessments: [{ id: 'I1', verdict: 'revert', reason: 'undo', evidence: 'diff' }] }) + '\n```' } };
      if (argv[0] === 'worktree') return (await import('../src/foreman/engine.mjs')).makeCall(c.stateRoot)(argv, opts);
      throw new Error(`unexpected ${argv[0]}`);
    };
    const d = new Dispatcher({ store, stateRoot: c.stateRoot, call, reviewQualified: () => true,
      reviewRouteFacts: () => ({ risk: 'standard', implementerModels: [{ model: 'worker', family: 'worker' }], routes: [{ cli: 'fake', model: 'assessor', family: 'assessor', available: true, taskFit: true, quota: 'eligible' }] }) });
    await d.tick();
    await d.tick();
    assert.notEqual(store.getItem(item.id).state, 'needs-review');
    assert.equal(store.getItem(item.id).state, 'parked');
    const saved = store.q('SELECT outcome, verdict FROM reviews WHERE id = ?').get(row.id);
    assert.equal(saved.outcome, 'park-unresolved');
    const ep = JSON.parse(store.kvGet('advice-episode:100'));
    assert.equal(ep.history.length, 1);
    assert.equal(ep.history[0].decision.rejected[0].verdict, 'revert');
    assert.equal(store.kvGet(`accepted-restore:${item.id}`), null);
  }
});

test('all-refuted advice validation parks when assessment includes an unperformed revert', async t => {
  const c = makeCase('advice-refute-revert'), store = Store.open(c.stateRoot);
  t.after(() => { store.close(); c.cleanup(); });
  const git = (...args) => execFileSync('git', args, { cwd: c.work, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'original\n'); git('add', '.'); git('commit', '-qm', 'baseline');
  const baseline = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'impl\n'); git('add', '.'); git('commit', '-qm', 'impl');
  const tree = git('rev-parse', 'HEAD^{tree}'), snapshot = git('commit-tree', tree, '-p', baseline, '-m', 'snap');
  addProject(store, { id: 'alpha', repo: c.work }, 'test');
  const item = enqueueLegacyFixture(store, { project: 'alpha', title: 'advice', goal_ref: 'g', handoff: 'change', allowlist: ['file.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }], review: 'full' }, 'test');
  const cfg = loadConfig(c.stateRoot), claim = await cmdClaim(cfg, { _: [item.id], by: 'foreman', json: true }, { log() {} });
  assert.ok('token' in claim);
  const run = store.startRun(item.id, { cli: 'fake', model: 'worker' }, 'foreman');
  store.updateRun(run.id, { run_id: 'w1', worktree: c.work, state: 'finished' });
  store.transition(item.id, 'verifying', { actor: 'foreman' });
  const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'w1', snapshot, tree, baseline, claimToken: claim.token, autoReview: true }, 'foreman');
  store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-1');
  const decision = { actionable: [{ id: 'I2', verdict: 'escalate', reason: 'needs cloud' }], retained: [], rejected: [{ id: 'I1', verdict: 'revert', reason: 'bad' }] };
  store.kvSet('advice-episode:200', JSON.stringify({ snapshot, tree, baseline, advisor: { model: 'advisor', identitySource: 'runtime-reported' }, improvements: [{ id: 'I1', kind: 'improvement', path: 'file.txt' }, { id: 'I2', kind: 'improvement', path: 'file.txt' }], history: [] }));
  store.kvSet(`advice-assessment:${row.id}`, JSON.stringify({ episodeId: 200, runId: run.id, workerRun: 'w1', post: { snapshot, tree, baseline, acceptance: [] } }));
  store.finishReview(item.id, row, 'rv-1', { outcome: 'validate-advice', containment: 'clear', unresolved: false, verdict: 'advice-assessment-pending', assessment: decision }, { reviewerCli: 'fake', requestedModel: 'assessor', actualModel: 'assessor', identitySource: 'runtime-reported' }, { autoReview: true }, 'foreman');
  const res = validateOperatorReview(store, item.id, { round: row.round, snapshot }, [{ id: 'advice:I2', status: 'refuted', note: 'skip' }], 'operator');
  assert.equal(res.state, 'parked');
  assert.equal(store.getItem(item.id).park_tag, 'needs-input');
});

test('confirmed cloud escalation parks when the assessment includes an unperformed revert', async t => {
  const c = makeCase('advice-confirm-revert'), store = Store.open(c.stateRoot);
  t.after(() => { store.close(); c.cleanup(); });
  const git = (...args) => execFileSync('git', args, { cwd: c.work, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'original\n'); git('add', '.'); git('commit', '-qm', 'baseline');
  const baseline = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'impl\n'); git('add', '.'); git('commit', '-qm', 'impl');
  const tree = git('rev-parse', 'HEAD^{tree}'), snapshot = git('commit-tree', tree, '-p', baseline, '-m', 'snap');
  addProject(store, { id: 'alpha', repo: c.work }, 'test');
  const item = enqueueLegacyFixture(store, { project: 'alpha', title: 'advice', goal_ref: 'g', handoff: 'change', allowlist: ['file.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }], review: 'full' }, 'test');
  const cfg = loadConfig(c.stateRoot), claim = await cmdClaim(cfg, { _: [item.id], by: 'foreman', json: true }, { log() {} });
  assert.ok('token' in claim);
  const run = store.startRun(item.id, { cli: 'fake', model: 'worker' }, 'foreman');
  store.updateRun(run.id, { run_id: 'w1', worktree: c.work, state: 'finished' });
  store.transition(item.id, 'verifying', { actor: 'foreman' });
  const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'w1', snapshot, tree, baseline, claimToken: claim.token, autoReview: true }, 'foreman');
  store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-1');
  const decision = { actionable: [{ id: 'I2', verdict: 'escalate', reason: 'needs cloud' }], retained: [], rejected: [{ id: 'I1', verdict: 'revert', reason: 'bad' }] };
  store.kvSet('advice-episode:200', JSON.stringify({ snapshot, tree, baseline, advisor: { model: 'advisor', identitySource: 'runtime-reported' }, improvements: [{ id: 'I1', kind: 'improvement', path: 'file.txt' }, { id: 'I2', kind: 'improvement', path: 'file.txt' }], history: [] }));
  store.kvSet(`advice-assessment:${row.id}`, JSON.stringify({ episodeId: 200, runId: run.id, workerRun: 'w1', post: { snapshot, tree, baseline, acceptance: [] } }));
  store.finishReview(item.id, row, 'rv-1', { outcome: 'validate-advice', containment: 'clear', unresolved: false, verdict: 'advice-assessment-pending', assessment: decision }, { reviewerCli: 'fake', requestedModel: 'assessor', actualModel: 'assessor', identitySource: 'runtime-reported' }, { autoReview: true }, 'foreman');
  const review = { ...structuredClone(DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [] } };
  review.tiers.T1.implementers = [{ cli: 'fake', model: 'cloud-worker' }];
  store.setSetting('foreman', { review }, 'foreman');
  const resolver = ({ kind }) => kind === 'advice' ? { runId: run.id, snapshot, tier: 'T1', route: { cli: 'fake', model: 'cloud-worker' }, confirmedIds: ['advice:I2'] } : null;
  const res = validateOperatorReview(store, item.id, { round: row.round, snapshot }, [{ id: 'advice:I2', status: 'confirmed', note: 'apply in cloud' }], 'operator', resolver);
  assert.equal(res.state, 'parked');
  assert.equal(store.getItem(item.id).park_tag, 'needs-input');
  assert.match(store.getItem(item.id).park_reason, /unperformed revert/);
  assert.equal(store.kvGet(`correction:${item.id}`), null);
});

test('confirmed cloud escalation binds when the assessment has no unperformed revert', async t => {
  const c = makeCase('advice-confirm-clean'), store = Store.open(c.stateRoot);
  t.after(() => { store.close(); c.cleanup(); });
  const git = (...args) => execFileSync('git', args, { cwd: c.work, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'original\n'); git('add', '.'); git('commit', '-qm', 'baseline');
  const baseline = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'impl\n'); git('add', '.'); git('commit', '-qm', 'impl');
  const tree = git('rev-parse', 'HEAD^{tree}'), snapshot = git('commit-tree', tree, '-p', baseline, '-m', 'snap');
  addProject(store, { id: 'alpha', repo: c.work }, 'test');
  const item = enqueueLegacyFixture(store, { project: 'alpha', title: 'advice', goal_ref: 'g', handoff: 'change', allowlist: ['file.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }], review: 'full' }, 'test');
  const cfg = loadConfig(c.stateRoot), claim = await cmdClaim(cfg, { _: [item.id], by: 'foreman', json: true }, { log() {} });
  assert.ok('token' in claim);
  const run = store.startRun(item.id, { cli: 'fake', model: 'worker' }, 'foreman');
  store.updateRun(run.id, { run_id: 'w1', worktree: c.work, state: 'finished' });
  store.transition(item.id, 'verifying', { actor: 'foreman' });
  const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'w1', snapshot, tree, baseline, claimToken: claim.token, autoReview: true }, 'foreman');
  store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-1');
  const decision = { actionable: [{ id: 'I2', verdict: 'escalate', reason: 'needs cloud' }], retained: [], rejected: [] };
  store.kvSet('advice-episode:200', JSON.stringify({ snapshot, tree, baseline, advisor: { model: 'advisor', identitySource: 'runtime-reported' }, improvements: [{ id: 'I1', kind: 'improvement', path: 'file.txt' }, { id: 'I2', kind: 'improvement', path: 'file.txt' }], history: [] }));
  store.kvSet(`advice-assessment:${row.id}`, JSON.stringify({ episodeId: 200, runId: run.id, workerRun: 'w1', post: { snapshot, tree, baseline, acceptance: [] } }));
  store.finishReview(item.id, row, 'rv-1', { outcome: 'validate-advice', containment: 'clear', unresolved: false, verdict: 'advice-assessment-pending', assessment: decision }, { reviewerCli: 'fake', requestedModel: 'assessor', actualModel: 'assessor', identitySource: 'runtime-reported' }, { autoReview: true }, 'foreman');
  const review = { ...structuredClone(DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [] } };
  review.tiers.T1.implementers = [{ cli: 'fake', model: 'cloud-worker' }];
  store.setSetting('foreman', { review }, 'foreman');
  const resolver = ({ kind }) => kind === 'advice' ? { runId: run.id, snapshot, tier: 'T1', route: { cli: 'fake', model: 'cloud-worker' }, confirmedIds: ['advice:I2'] } : null;
  const res = validateOperatorReview(store, item.id, { round: row.round, snapshot }, [{ id: 'advice:I2', status: 'confirmed', note: 'apply in cloud' }], 'operator', resolver);
  assert.equal(res.state, 'ready');
  const intent = JSON.parse(store.kvGet(`correction:${item.id}`));
  assert.equal(intent.kind, 'advice');
  assert.equal(intent.stage, 'cloud');
  assert.equal(intent.tier, 'T1');
  assert.deepEqual(intent.improvementIds, ['I2']);
  assert.equal(intent.source.snapshot, snapshot);
});

test('follow-up revert refuses to resurrect earlier revert or drop earlier kept advice', async t => {
  const c = makeCase('advice-followup-safe-restore'), store = Store.open(c.stateRoot);
  t.after(() => { store.close(); c.cleanup(); });
  const git = (...args) => execFileSync('git', args, { cwd: c.work, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'original\n'); git('add', '.'); git('commit', '-qm', 'baseline');
  const baseline = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'before\n'); git('add', '.'); git('commit', '-qm', 'before');
  const beforeTree = git('rev-parse', 'HEAD^{tree}'), before = git('commit-tree', beforeTree, '-p', baseline, '-m', 'before');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'after\n'); git('add', '.'); git('commit', '-qm', 'after');
  const tree = git('rev-parse', 'HEAD^{tree}'), snapshot = git('commit-tree', tree, '-p', baseline, '-m', 'after');
  addProject(store, { id: 'alpha', repo: c.work }, 'test');
  const item = enqueueLegacyFixture(store, { project: 'alpha', title: 'advice', goal_ref: 'g', handoff: 'change', allowlist: ['file.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }], review: 'full' }, 'test');
  const cfg = loadConfig(c.stateRoot), claim = await cmdClaim(cfg, { _: [item.id], by: 'foreman', json: true }, { log() {} });
  assert.ok('token' in claim);
  const run = store.startRun(item.id, { cli: 'fake', model: 'worker' }, 'foreman');
  const worker = craftFinishedRun(c.stateRoot, { dir: c.work, baseline, allow: ['file.txt'], wp: item.id, extra: { model_actual: 'worker' } });
  store.updateRun(run.id, { run_id: worker, worktree: c.work, state: 'finished' });
  store.event('launched', { item: item.id, run: worker, actor: 'foreman', data: { attempt: run.attempt } });
  store.event('acceptance', { item: item.id, run: worker, actor: 'foreman', data: { results: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] } });
  store.transition(item.id, 'verifying', { actor: 'foreman' });
  const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: worker, snapshot, tree, baseline, claimToken: claim.token, autoReview: true }, 'foreman');
  const pre = { snapshot: before, tree: beforeTree, baseline, acceptance: [{ index: 1, status: 'pass' }] };
  store.kvSet('advice-episode:300', JSON.stringify({ snapshot: before, tree: beforeTree, baseline, advisor: { model: 'advisor', identitySource: 'runtime-reported' },
    improvements: [{ id: 'I3', kind: 'improvement', category: 'clarity', path: 'file.txt', claim: 'revise' }],
    evidence: { acceptance: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] },
    lastPost: pre,
    history: [{ snapshot, tree, decision: { retained: [{ id: 'I1', verdict: 'kept' }], rejected: [{ id: 'I2', verdict: 'revert' }], actionable: [] } }] }));
  store.kvSet(`advice-assessment:${row.id}`, JSON.stringify({ episodeId: 300, stage: 'followup', runId: run.id, workerRun: worker, implementer: 'worker', actualImplementer: 'worker', responses: { responses: { I3: { status: 'APPLIED', detail: 'done' } } }, pre, post: { snapshot, tree, baseline, acceptance: [{ index: 1, status: 'pass' }] } }));
  const review = { ...structuredClone(DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [] } };
  review.tiers.T1.reviewers = [{ cli: 'fake', model: 'assessor' }]; store.setSetting('foreman', { review }, 'foreman');
  const call = async (argv) => {
    if (argv[0] === 'review' && !argv.includes('--finish')) return { out: { review_id: 'rv-1', run_id: 'assessor-run', status: 'running' } };
    if (argv[0] === 'review') return { out: { id: 'rv-1', status: 'finished', implementer_run: worker, ref: snapshot, commit: snapshot, run_id: 'assessor-run', reviewer_cli: 'fake', reviewer_model: 'assessor', reviewer_model_actual: 'assessor', containment: 'clean', outcome: 'reviewed' } };
    if (argv[0] === 'result') return { ok: true, out: { id: 'assessor-run', status: 'completed', model_requested: 'assessor', final_message: '```orch-review\n' + JSON.stringify({ nonce: row.nonce, findings: [], rubrics: [], coverage: ['checked'], limitations: [] }) + '\n```\n```orch-assessment\n' + JSON.stringify({ nonce: row.nonce, assessments: [{ id: 'I3', verdict: 'revert', reason: 'bad', evidence: 'diff' }] }) + '\n```' } };
    throw new Error(`unexpected ${argv[0]}`);
  };
  const d = new Dispatcher({ store, stateRoot: c.stateRoot, call, reviewQualified: () => true,
    reviewRouteFacts: () => ({ risk: 'standard', implementerModels: [{ model: 'worker', family: 'worker' }], routes: [{ cli: 'fake', model: 'assessor', family: 'assessor', available: true, taskFit: true, quota: 'eligible' }] }) });
  await d.tick();
  await d.tick();
  assert.equal(store.getItem(item.id).state, 'parked');
  assert.equal(store.q('SELECT verdict FROM reviews WHERE id = ?').get(row.id).verdict, 'advice-restore-needs-manual-resolution');
  assert.equal(store.kvGet(`accepted-restore:${item.id}`), null);
});

test('two non-pass peer reviews preserve assessments, provenance, and disagreement in advice episode history', async t => {
  const c = makeCase('advice-peer-nonpass'), store = Store.open(c.stateRoot);
  t.after(() => { store.close(); c.cleanup(); });
  const git = (...args) => execFileSync('git', args, { cwd: c.work, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'original\n'); git('add', '.'); git('commit', '-qm', 'baseline');
  const baseline = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'before\n'); git('add', '.'); git('commit', '-qm', 'before advice');
  const beforeTree = git('rev-parse', 'HEAD^{tree}'), before = git('commit-tree', beforeTree, '-p', baseline, '-m', 'before');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'after\n'); git('add', '.'); git('commit', '-qm', 'after advice');
  const tree = git('rev-parse', 'HEAD^{tree}'), snapshot = git('commit-tree', tree, '-p', baseline, '-m', 'after');
  addProject(store, { id: 'alpha', repo: c.work }, 'test');
  const item = enqueueLegacyFixture(store, { project: 'alpha', title: 'advice', goal_ref: 'g', handoff: 'change', allowlist: ['file.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }], review: 'full' }, 'test');
  const cfg = loadConfig(c.stateRoot), claim = await cmdClaim(cfg, { _: [item.id], by: 'foreman', json: true }, { log() {} });
  assert.ok('token' in claim);
  const run = store.startRun(item.id, { cli: 'fake', model: 'worker' }, 'foreman', null, 'T1');
  const worker = craftFinishedRun(c.stateRoot, { dir: c.work, baseline, allow: ['file.txt'], wp: item.id, extra: { model_actual: 'worker' } });
  store.updateRun(run.id, { run_id: worker, worktree: c.work, state: 'finished' });
  store.event('launched', { item: item.id, run: worker, actor: 'foreman', data: { attempt: run.attempt } });
  store.event('acceptance', { item: item.id, run: worker, actor: 'foreman', data: { results: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] } });
  store.transition(item.id, 'verifying', { actor: 'foreman' });
  const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: worker, snapshot, tree, baseline, claimToken: claim.token, autoReview: true }, 'foreman');
  const advice = { id: 'I1', kind: 'improvement', category: 'clarity', path: 'file.txt', claim: 'clarify' };
  const pre = { snapshot: before, tree: beforeTree, baseline, acceptance: [{ index: 1, status: 'pass' }] };
  store.kvSet('advice-episode:400', JSON.stringify({ snapshot: before, tree: beforeTree, baseline, advisor: { model: 'advisor', identitySource: 'runtime-reported' }, improvements: [advice], evidence: { acceptance: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] }, history: [] }));
  store.kvSet(`advice-assessment:${row.id}`, JSON.stringify({ episodeId: 400, runId: run.id, workerRun: worker, implementer: 'worker', actualImplementer: 'worker', responses: { responses: { I1: { status: 'APPLIED', detail: 'done' } } }, pre, post: { snapshot, tree, baseline, acceptance: [{ index: 1, status: 'pass' }] } }));
  const review = { ...structuredClone(DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [{ pattern: 'file', reason: 'sensitive', lenses: ['security'] }] },
    tiers: { T1: { implementers: [{ cli: 'fake', model: 'worker' }], reviewers: [] }, T2: { implementers: [], reviewers: [] }, T3: { implementers: [], reviewers: [{ cli: 'fake', model: 'assessor-a' }, { cli: 'fake', model: 'assessor-b' }] } } };
  store.setSetting('foreman', { review }, 'foreman');
  let launches = 0;
  const models = [];
  const call = async (argv, opts) => {
    if (argv[0] === 'review' && !argv.includes('--finish')) {
      launches++;
      models.push(argv[argv.indexOf('--model') + 1]);
      return { out: { review_id: `rv-${launches}`, run_id: `assessor-run-${launches}`, status: 'running' } };
    }
    if (argv[0] === 'review') {
      const n = Number(argv[2].split('-')[1]);
      return { out: { id: `rv-${n}`, status: 'finished', implementer_run: worker, ref: snapshot, commit: snapshot, run_id: `assessor-run-${n}`, reviewer_cli: 'fake', reviewer_model: models[n - 1], reviewer_model_actual: models[n - 1], containment: 'clean', outcome: 'reviewed' } };
    }
    if (argv[0] === 'result') {
      const n = Number(argv[1].split('-')[2]);
      const finding = { id: 'F1', kind: 'defect', severity: 'high', in_scope: true, path: 'file.txt', line: 1, claim: `Defect ${n}`, evidence: 'file.txt:1', expected: 'Fixed', spec_ref: null, category: 'off-spec done', failure_scenario: 'fails' };
      const verdict = n === 1 ? 'revert' : 'kept';
      return { ok: true, out: { id: `assessor-run-${n}`, status: 'completed', model_requested: models[n - 1], final_message: '```orch-review\n' + JSON.stringify({ nonce: row.nonce, verdict: 'changes-required', findings: [finding], rubrics: [], coverage: ['checked'], limitations: [] }) + '\n```\n```orch-assessment\n' + JSON.stringify({ nonce: row.nonce, assessments: [{ id: 'I1', verdict, reason: `peer-${n}`, evidence: 'diff' }] }) + '\n```' } };
    }
    if (argv[0] === 'worktree') return (await import('../src/foreman/engine.mjs')).makeCall(c.stateRoot)(argv, opts);
    throw new Error(`unexpected ${argv[0]}`);
  };
  const d = new Dispatcher({ store, stateRoot: c.stateRoot, call, reviewQualified: () => true,
    reviewRouteFacts: () => ({ risk: 'standard', implementerModels: [{ model: 'worker', family: 'worker' }], routes: [
      { cli: 'fake', model: 'assessor-a', family: 'a', available: true, taskFit: true, quota: 'eligible' },
      { cli: 'fake', model: 'assessor-b', family: 'b', available: true, taskFit: true, quota: 'eligible' }] }) });
  await d.tick();
  await d.tick();
  await d.tick();
  await d.tick();
  assert.equal(launches, 2);
  assert.equal(store.getItem(item.id).state, 'parked');
  const saved = store.q('SELECT outcome, verdict FROM reviews WHERE id = ?').get(row.id);
  assert.equal(saved.outcome, 'park-unresolved');
  assert.equal(saved.verdict, 'multiple-review-findings');
  const ep = JSON.parse(store.kvGet('advice-episode:400'));
  assert.equal(ep.history.length, 1);
  assert.equal(ep.history[0].decision.rejected[0].verdict, 'revert');
  assert.equal(ep.history[0].decision.retained[0].verdict, 'kept');
  assert.equal(ep.history[0].disagreement, true);
  assert.equal(ep.history[0].peerAssessments.length, 2);
  assert.deepEqual(ep.history[0].peerAssessments.map(p => p.assessor.actualModel), ['assessor-a', 'assessor-b']);
  assert.equal(ep.history[0].decision.disagreements[0].id, 'I1');
});
