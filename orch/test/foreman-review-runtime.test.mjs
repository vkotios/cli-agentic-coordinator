import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeCase } from './helpers.mjs';
import { loadConfig } from '../src/config.mjs';
import { cmdClaim, cmdRelease } from '../src/claims.mjs';
import { cmdRun } from '../src/commands.mjs';
import { cmdReview } from '../src/review.mjs';
import { makeCall } from '../src/foreman/engine.mjs';
import { execFileSync } from 'node:child_process';
import { Store } from '../src/foreman/store.mjs';
import { addProject, enqueue } from '../src/foreman/api.mjs';
import { Dispatcher } from '../src/foreman/dispatcher.mjs';
import { reconcileReviews } from '../src/foreman/review-dispatch.mjs';
import { readClaim } from '../src/claims.mjs';

for (const scenario of ['clean', 'first-finding', 'second-breach', 'second-failed']) test(`queued dual review survives restart: ${scenario}`, async (t) => {
  const c = makeCase('review-queue-runtime');
  t.after(() => c.cleanup());
  const git = (...args) => execFileSync('git', args, { cwd: c.work, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'baseline\n');
  git('add', 'file.txt'); git('commit', '-qm', 'baseline');
  const baseline = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(c.work, 'file.txt'), 'changed\n');
  git('add', 'file.txt'); git('commit', '-qm', 'snapshot');
  const snapshot = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}');
  let store = Store.open(c.stateRoot);
  addProject(store, { id: 'alpha', repo: c.work }, 'foreman');
  const item = enqueue(store, { project: 'alpha', title: 'Review fixture', goal_ref: 'g1', handoff: 'Review file', allowlist: ['file.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }], review: 'full' }, 'foreman');
  const claim = /** @type {any} */ (await cmdClaim(loadConfig(c.stateRoot), { _: [item.id], by: 'foreman', json: true }, { log() {} }));
  const run = store.startRun(item.id, { cli: 'fake', model: 'worker' }, 'foreman');
  store.updateRun(run.id, { run_id: 'worker-1', worktree: c.work, state: 'finished' });
  store.event('launched', { item: item.id, run: 'worker-1', actor: 'foreman', data: { attempt: run.attempt } });
  store.event('acceptance', { item: item.id, run: 'worker-1', actor: 'foreman', data: { results: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] } });
  store.transition(item.id, 'verifying', { actor: 'foreman' });
  const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'worker-1', snapshot, tree, baseline, claimToken: claim.token, autoReview: true }, 'foreman');
  const review = { ...structuredClone((await import('../src/foreman/review-settings.mjs')).DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [{ pattern: 'file', reason: 'sensitive', lenses: ['security'] }] }, tiers: { T1: { implementers: [{ cli: 'fake', model: 'worker' }], reviewers: [] }, T2: { implementers: [], reviewers: [] }, T3: { implementers: [], reviewers: [{ cli: 'fake', model: 'model-a' }, { cli: 'fake', model: 'model-b' }] } } };
  store.setSetting('foreman', { review }, 'foreman');
  let launches = 0;
  const calls = [];
  const call = async (argv, options) => {
    if (argv[0] === 'review' && !argv.includes('--finish')) { launches++; assert.equal(options.expectedClaimToken, claim.token); const prompt = fs.readFileSync(argv[argv.indexOf('--prompt') + 1], 'utf8'); assert.match(prompt, /check: 1/); assert.match(prompt, /security/); const model = argv[argv.indexOf('--model') + 1]; calls.push(model); return { out: { review_id: `rv-${launches}`, run_id: `reviewer-${launches}`, status: 'running' } }; }
    if (argv[0] === 'review') { const n = Number(argv[2].split('-')[1]); return { out: { id: `rv-${n}`, status: 'finished', implementer_run: 'worker-1', ref: snapshot, commit: snapshot, run_id: `reviewer-${n}`, reviewer_cli: 'fake', reviewer_model: calls[n - 1], containment: n === 2 && scenario === 'second-breach' ? 'containment-breach' : 'clean', outcome: 'reviewed' } }; }
    if (argv[0] === 'result') { const n = Number(argv[1].split('-')[1]); const findings = n === 1 && scenario !== 'clean' ? [{ id: 'F1', kind: 'defect', severity: 'high', in_scope: true, path: 'file.txt', line: 1, claim: 'Output is wrong', evidence: 'file.txt:1', expected: 'Correct output', spec_ref: null, category: 'off-spec done', failure_scenario: 'Incorrect output' }] : []; return { ok: true, out: { id: `reviewer-${n}`, status: 'completed', model_requested: calls[n - 1], final_message: n === 2 && scenario === 'second-failed' ? 'invalid' : '```orch-review\n' + JSON.stringify({ nonce: row.nonce, verdict: findings.length ? 'changes-required' : 'pass', findings, rubrics: [], coverage: ['reviewed'], limitations: [] }) + '\n```' } }; }
    throw new Error('unexpected call');
  };
  const options = { stateRoot: c.stateRoot, call, reviewQualified: () => true, reviewRouteFacts: () => ({ risk: 'standard', implementerModels: [{ model: 'worker', family: 'worker' }], routes: [
    { cli: 'fake', model: 'model-a', family: 'a', available: true, taskFit: true, quota: 'eligible' },
    { cli: 'fake', model: 'model-b', family: 'b', available: true, taskFit: true, quota: 'eligible' }] }) };
  await new Dispatcher({ ...options, reviewRouteFacts: () => null, store }).tick();
  assert.equal(launches, 0);
  await new Dispatcher({ ...options, reviewQualified: () => false, store }).tick();
  assert.equal(launches, 0);
  await new Dispatcher({ ...options, store }).tick();
  assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'running');
  const dispatcher = new Dispatcher({ ...options, store });
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'queued');
  assert.equal(store.getItem(item.id).state, 'reviewing');
  assert.equal(launches, 1);
  if (scenario !== 'clean') assert.equal(JSON.parse(store.kvGet(`review-first:${row.id}`)).result.findings.blocking[0].id, 'F1');
  assert.notEqual(readClaim(loadConfig(c.stateRoot), item.id).state, 'absent');
  store.close(); store = Store.open(c.stateRoot);
  await new Dispatcher({ ...options, store }).tick();
  assert.equal(store.getItem(item.id).state, 'reviewing');
  assert.equal(launches, 2);
  assert.notEqual(calls[0], calls[1]);
  assert.notEqual(readClaim(loadConfig(c.stateRoot), item.id).state, 'absent');
  store.close(); store = Store.open(c.stateRoot);
  await new Dispatcher({ ...options, store }).tick();
  const expected = scenario === 'clean' ? 'needs-review' : scenario === 'first-finding' ? 'awaiting-validation' : 'parked';
  assert.equal(store.getItem(item.id).state, expected);
  if (scenario === 'first-finding') assert.equal(JSON.parse(store.q('SELECT findings_json FROM reviews WHERE id = ?').get(row.id).findings_json).blocking[0].id, 'F1');
  if (scenario === 'second-breach') assert.equal(store.getItem(item.id).park_tag, 'review-breach');
  if (scenario === 'second-failed') assert.equal(store.getItem(item.id).park_tag, 'review-failed');
  assert.equal(launches, 2);
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).state === 'absent', scenario !== 'first-finding');
  await new Dispatcher({ ...options, store }).tick();
  assert.equal(store.getItem(item.id).state, expected);
  store.close();
});

test('replaced claim blocks bound reviewer launch and finish even for the same holder', async (t) => {
  const c = makeCase('review-claim-binding');
  t.after(() => c.cleanup());
  const cfg = loadConfig(c.stateRoot);
  const io = /** @type {any} */ ({ log() {} });
  const args = { _: ['WP-binding'], by: 'foreman', json: true };
  const old = /** @type {any} */ (await cmdClaim(cfg, args, io));
  await cmdRelease(cfg, args, io);
  const replacement = /** @type {any} */ (await cmdClaim(cfg, args, io));
  assert.notEqual(old.token, replacement.token);
  const err = e => e.code === 'claim-changed' && !e.message.includes(old.token) && !e.message.includes(replacement.token);
  await assert.rejects(cmdRun({ 'state-root': c.stateRoot }, io, {
    role: 'review', recordExtra: { wp: 'WP-binding', by: 'foreman' }, expectedClaimToken: old.token,
  }), err);

  const runId = ['20261130', '120001', 'abcdef'].join('-');
  const runDir = path.join(c.stateRoot, 'runs', runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ id: runId, wp: 'WP-binding', dir: c.work }));
  await assert.rejects(cmdReview({ 'state-root': c.stateRoot, run: runId, reviewer: 'codex', model: 'review-model',
    prompt: c.handoffPath, ref: 'HEAD', by: 'foreman' }, io, { expectedClaimToken: old.token }), err);

  const id = 'rv-20261130-120000-abcdef';
  const file = path.join(c.stateRoot, 'reviews', `${id}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const record = { id, wp: 'WP-binding', finished_at: '2026-11-30T12:00:00Z', containment: 'clean', outcome: 'reviewed' };
  fs.writeFileSync(file, JSON.stringify(record));
  await assert.rejects(cmdReview({ 'state-root': c.stateRoot, finish: id, by: 'foreman', json: true }, io, { expectedClaimToken: old.token }), err);
  const throughEngine = await makeCall(c.stateRoot)(['review', '--finish', id, '--by', 'foreman'], { expectedClaimToken: old.token });
  assert.equal(throughEngine.code, 'claim-changed');
  assert.ok(!JSON.stringify(throughEngine).includes(old.token));
  assert.ok(!JSON.stringify(throughEngine).includes(replacement.token));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), record);
  const manual = await cmdReview({ 'state-root': c.stateRoot, finish: id, by: 'foreman', json: true }, io);
  assert.equal(manual.outcome, 'reviewed');
  const bound = await cmdReview({ 'state-root': c.stateRoot, finish: id, by: 'foreman', json: true }, io, { expectedClaimToken: replacement.token });
  assert.equal(bound.outcome, 'reviewed');
});
