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
import { addProject } from '../src/foreman/api.mjs';
import { enqueueLegacyFixture } from './foreman-fixtures.mjs';
import { Dispatcher } from '../src/foreman/dispatcher.mjs';
import { launchReview, reconcileReviews } from '../src/foreman/review-dispatch.mjs';
import { readClaim } from '../src/claims.mjs';
import { craftFinishedRun } from './wf-helpers.mjs';
import { DEFAULT_REVIEW_SETTINGS } from '../src/foreman/review-settings.mjs';
import { parkItem, requeueItem } from '../src/foreman/api.mjs';

/** Shared single-reviewer setup: a claimed item whose worker run finished and whose
 * review is queued, with one T1 reviewer and no risk paths. */
async function setupReviewedItem(t, name, { handoff, acceptance, baselineContent, snapshotContent, reviewer = { cli: 'fake', model: 'model-a' } }) {
  const c = makeCase(name);
  const git = (...args) => execFileSync('git', args, { cwd: c.work, encoding: 'utf8', windowsHide: true }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(c.work, 'file.txt'), baselineContent);
  git('add', 'file.txt'); git('commit', '-qm', 'baseline');
  const baseline = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(c.work, 'file.txt'), snapshotContent);
  git('add', 'file.txt'); git('commit', '-qm', 'snapshot');
  const snapshot = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}');
  const store = Store.open(c.stateRoot);
  t.after(() => { store.close(); c.cleanup(); });
  addProject(store, { id: 'alpha', repo: c.work }, 'foreman');
  const item = enqueueLegacyFixture(store, { project: 'alpha', title: 'Review fixture', goal_ref: 'g1', handoff, allowlist: ['file.txt'], acceptance, review: 'full' }, 'foreman');
  const claim = /** @type {any} */ (await cmdClaim(loadConfig(c.stateRoot), { _: [item.id], by: 'foreman', json: true }, { log() {} }));
  const run = store.startRun(item.id, { cli: 'fake', model: 'worker' }, 'foreman', null, 'T1');
  store.updateRun(run.id, { run_id: 'worker-1', worktree: c.work, state: 'finished' });
  store.event('launched', { item: item.id, run: 'worker-1', actor: 'foreman', data: { attempt: run.attempt } });
  store.event('acceptance', { item: item.id, run: 'worker-1', actor: 'foreman', data: { results: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] } });
  store.transition(item.id, 'verifying', { actor: 'foreman' });
  const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'worker-1', snapshot, tree, baseline, claimToken: claim.token, autoReview: true }, 'foreman');
  const review = { ...structuredClone(DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [] },
    tiers: { T1: { implementers: [{ cli: 'fake', model: 'worker' }], reviewers: [] }, T2: { implementers: [], reviewers: [reviewer] }, T3: { implementers: [], reviewers: [] } } };
  store.setSetting('foreman', { review }, 'foreman');
  const options = (call) => ({ stateRoot: c.stateRoot, call, reviewQualified: () => true, store,
    reviewRouteFacts: () => ({ risk: 'standard', implementerModels: [{ model: 'worker', family: 'worker' }], routes: [
      { cli: 'codex', model: 'model-a', family: 'a', available: true, taskFit: true, quota: 'eligible' },
      { cli: 'fake', model: 'model-a', family: 'a', available: true, taskFit: true, quota: 'eligible' }] }) });
  return { c, store, item, run, row, claim, baseline, snapshot, tree, options };
}

test('D8 tamper signals append to a parked review with failed rubrics instead of erasing them', async (t) => {
  const { store, item, row, snapshot, options } = await setupReviewedItem(t, 'review-d8-rubric', {
    handoff: 'Review the change to file.txt',
    acceptance: [{ kind: 'command', argv: ['node', '-v'] }, { kind: 'rubric', text: 'acceptance assertions stay intact' }],
    baselineContent: 'assert.equal(x, 1);\n',
    snapshotContent: 'x = 1;\n',
  });
  const call = async (argv) => {
    if (argv[0] === 'review' && !argv.includes('--finish')) return { out: { review_id: 'rv-1', run_id: 'reviewer-1', status: 'running' } };
    if (argv[0] === 'review') return { out: { id: 'rv-1', status: 'finished', implementer_run: 'worker-1', ref: snapshot, commit: snapshot, run_id: 'reviewer-1', reviewer_cli: 'fake', reviewer_model: 'model-a', containment: 'clean', outcome: 'reviewed' } };
    if (argv[0] === 'result') return { ok: true, out: { id: 'reviewer-1', status: 'completed', model_requested: 'model-a', final_message: '```orch-review\n' + JSON.stringify({ nonce: row.nonce, findings: [], rubrics: [{ index: 0, met: 'unmet', reason: 'the acceptance assertion was removed' }], coverage: ['reviewed'], limitations: [] }) + '\n```' } };
    throw new Error(`unexpected call ${argv[0]}`);
  };
  const dispatcher = new Dispatcher(options(call));
  await dispatcher.tick();
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.equal(store.getItem(item.id).state, 'parked');
  assert.equal(store.getItem(item.id).park_tag, 'review-unresolved');
  const saved = store.q('SELECT state, outcome, findings_json FROM reviews WHERE id = ?').get(row.id);
  assert.equal(saved.state, 'finished');
  assert.equal(saved.outcome, 'park-unresolved');
  const findings = JSON.parse(saved.findings_json);
  assert.equal(findings.failedRubrics.length, 1, 'failed rubrics survive the tamper signal');
  assert.equal(findings.blocking[0].id, 'D8-1');
});

test('a throwing finishReview parks the item instead of stalling reconcileReviews', async (t) => {
  const { c, store, item, row, snapshot, options } = await setupReviewedItem(t, 'review-finish-throw', {
    handoff: 'Review file',
    acceptance: [{ kind: 'command', argv: ['node', '-v'] }],
    baselineContent: 'baseline\n',
    snapshotContent: 'changed\n',
  });
  const call = async (argv) => {
    if (argv[0] === 'review' && !argv.includes('--finish')) return { out: { review_id: 'rv-1', run_id: 'reviewer-1', status: 'running' } };
    if (argv[0] === 'review') return { out: { id: 'rv-1', status: 'finished', implementer_run: 'worker-1', ref: snapshot, commit: snapshot, run_id: 'reviewer-1', reviewer_cli: 'fake', reviewer_model: 'model-a', containment: 'clean', outcome: 'reviewed' } };
    if (argv[0] === 'result') return { ok: true, out: { id: 'reviewer-1', status: 'completed', model_requested: 'model-a', final_message: '```orch-review\n' + JSON.stringify({ nonce: row.nonce, findings: [], rubrics: [], coverage: ['reviewed'], limitations: [] }) + '\n```' } };
    throw new Error(`unexpected call ${argv[0]}`);
  };
  const dispatcher = new Dispatcher(options(call));
  await dispatcher.tick();
  const realFinish = store.finishReview.bind(store);
  let finishCalls = 0;
  store.finishReview = (...args) => { finishCalls++; if (finishCalls === 1) throw new Error('simulated finish failure'); return realFinish(...args); };
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.ok(finishCalls >= 2, 'the safe fallback finish ran after the failure');
  assert.equal(store.getItem(item.id).state, 'parked');
  assert.equal(store.getItem(item.id).park_tag, 'review-unresolved');
  assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'finished');
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).state, 'absent');
});

test('an uncertain format repair launch parks the review without finishing it or releasing the claim', async (t) => {
  const { c, store, item, row, baseline, snapshot, options } = await setupReviewedItem(t, 'review-repair-uncertain', {
    handoff: 'Review file',
    acceptance: [{ kind: 'command', argv: ['node', '-v'] }],
    baselineContent: 'baseline\n',
    snapshotContent: 'changed\n',
    reviewer: { cli: 'codex', model: 'model-a' },
  });
  const session = '00000000-0000-7000-8000-000000000003';
  const evidence = path.join(c.work, `rollout-${session}.jsonl`);
  fs.writeFileSync(evidence, '{}\n');
  const observed = { provider: 'codex', id: session, cwd: c.work, evidence };
  const original = craftFinishedRun(c.stateRoot, { dir: c.work, baseline, allow: ['file.txt'], wp: item.id, slice: 's1', extra: {
    cli: 'codex', model_requested: 'model-a', model_actual: 'model-a', model_mismatch: false, role: 'review', review_id: 'rv-1',
    continuation_policy: { flags: [] }, session_verified: true, model_verified: true, session_observed: observed, session_identity: observed, session_key: `codex\n${session}`,
    launch_binding: { argv: ['exec'], exe: 'x', cwd: c.work, role: 'review', muse_sandbox: null, claude_tools: null, claude_permission_mode: null, codex_sandbox: 'read-only', scope: null, agent: null, flags: [], effort: null, max_turns: null, max_price: null, allow_non_ascii: false },
  } });
  let finishingCalls = 0;
  const call = async (argv) => {
    if (argv[0] === 'resume') throw new Error('repair launch exploded');
    if (argv[0] === 'review' && !argv.includes('--finish')) return { out: { review_id: 'rv-1', run_id: original, status: 'running' } };
    if (argv[0] === 'review') { finishingCalls++; return { out: { id: 'rv-1', status: 'finished', implementer_run: 'worker-1', ref: snapshot, commit: snapshot, run_id: original, reviewer_cli: 'codex', reviewer_model: 'model-a', containment: 'clean', outcome: 'reviewed' } }; }
    if (argv[0] === 'result') return { ok: true, out: { id: original, status: 'completed', model_requested: 'model-a', final_message: 'invalid' } };
    throw new Error(`unexpected call ${argv[0]}`);
  };
  const dispatcher = new Dispatcher(options(call));
  await dispatcher.tick();
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.equal(finishingCalls, 1, 'only the inspect-only finish ran; the review stays open');
  assert.equal(store.getItem(item.id).state, 'parked');
  assert.equal(store.getItem(item.id).park_tag, 'needs-input');
  assert.match(store.getItem(item.id).park_reason, /format repair launch is uncertain/);
  assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'running');
  assert.notEqual(readClaim(loadConfig(c.stateRoot), item.id).state, 'absent');
  // Requeuing out of the interrupted review must abandon the leftover row so the
  // next queueReview never deadlocks on foreman-review-in-flight.
  requeueItem(store, item.id, 'foreman', 'manual requeue');
  assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'abandoned');
  assert.equal(store.getItem(item.id).state, 'ready');
});

test('original pass + continuation changes-required stores changes-required via effective_run_id', async (t) => {
  const { store, item, row, snapshot, options } = await setupReviewedItem(t, 'review-effective-cr', {
    handoff: 'Review file',
    acceptance: [{ kind: 'command', argv: ['node', '-v'] }],
    baselineContent: 'baseline\n',
    snapshotContent: 'changed\n',
  });
  const original = 'reviewer-pass';
  const continued = 'reviewer-cr';
  const call = async (argv) => {
    if (argv[0] === 'review' && !argv.includes('--finish')) {
      return { out: { review_id: 'rv-1', run_id: original, status: 'running' } };
    }
    if (argv[0] === 'review') {
      return {
        out: {
          id: 'rv-1', status: 'finished', implementer_run: 'worker-1', ref: snapshot, commit: snapshot,
          run_id: original, latest_run_id: continued, effective_run_id: continued,
          reviewer_cli: 'fake', reviewer_model: 'model-a', containment: 'clean', outcome: 'reviewed',
        },
      };
    }
    if (argv[0] === 'result') {
      assert.equal(argv[1], continued, 'Foreman must judge the effective continuation, not the original pass');
      return {
        ok: true,
        out: {
          id: continued, status: 'completed', model_requested: 'model-a', session_verified: true,
          final_message: '```orch-review\n' + JSON.stringify({
            nonce: row.nonce,
            verdict: 'changes-required',
            findings: [{
              id: 'F1', kind: 'defect', severity: 'high', in_scope: true, path: 'file.txt', line: 1,
              claim: 'Output is wrong', evidence: 'file.txt:1', expected: 'Correct output',
              spec_ref: null, category: 'off-spec done', failure_scenario: 'Incorrect output',
            }],
            rubrics: [], coverage: ['reviewed'], limitations: [],
          }) + '\n```',
        },
      };
    }
    throw new Error(`unexpected call ${argv[0]}`);
  };
  const dispatcher = new Dispatcher(options(call));
  await dispatcher.tick();
  await reconcileReviews(dispatcher, dispatcher.settings);
  const saved = store.q('SELECT state, outcome, findings_json FROM reviews WHERE id = ?').get(row.id);
  assert.equal(saved.state, 'finished');
  assert.equal(saved.outcome, 'validate-findings');
  const findings = JSON.parse(saved.findings_json);
  assert.equal(findings.blocking[0].id, 'F1');
  assert.equal(store.getItem(item.id).state, 'awaiting-validation');
});

for (const scenario of ['clean', 'first-finding', 'second-breach', 'mismatched-breach', 'second-failed', 'advice', 'unknown-advice', 'repair', 'malformed repair', 'no eligible route']) test(`queued review runtime: ${scenario}`, async (t) => {
  const repairCase = scenario.endsWith('repair');
  let repairs = 0;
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
  const item = enqueueLegacyFixture(store, { project: 'alpha', title: 'Review fixture', goal_ref: 'g1', handoff: 'Review file', allowlist: ['file.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }], review: 'full' }, 'foreman');
  const claim = /** @type {any} */ (await cmdClaim(loadConfig(c.stateRoot), { _: [item.id], by: 'foreman', json: true }, { log() {} }));
  const run = store.startRun(item.id, { cli: 'fake', model: 'worker' }, 'foreman', null, 'T1');
  store.updateRun(run.id, { run_id: 'worker-1', worktree: c.work, state: 'finished' });
  store.event('launched', { item: item.id, run: 'worker-1', actor: 'foreman', data: { attempt: run.attempt } });
  store.event('acceptance', { item: item.id, run: 'worker-1', actor: 'foreman', data: { results: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] } });
  store.transition(item.id, 'verifying', { actor: 'foreman' });
  const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'worker-1', snapshot, tree, baseline, claimToken: claim.token, autoReview: true }, 'foreman');
  const review = { ...structuredClone((await import('../src/foreman/review-settings.mjs')).DEFAULT_REVIEW_SETTINGS), enabled: true, projects: ['alpha'], riskPaths: { alpha: [{ pattern: 'file', reason: 'sensitive', lenses: ['security'] }] }, tiers: { T1: { implementers: [{ cli: 'fake', model: 'worker' }], reviewers: [] }, T2: { implementers: [], reviewers: [] }, T3: { implementers: [], reviewers: [{ cli: 'fake', model: 'model-a' }, { cli: 'fake', model: 'model-b' }] } } };
  if (repairCase || ['advice', 'unknown-advice'].includes(scenario)) { review.riskPaths.alpha = []; review.tiers.T2.reviewers = review.tiers.T3.reviewers; review.tiers.T3.reviewers = []; }
  if (repairCase) review.tiers.T2.reviewers = [{ cli: 'codex', model: 'model-a' }];
  if (scenario === 'no eligible route') review.tiers.T3.reviewers = [];
  store.setSetting('foreman', { review }, 'foreman');
  const session = '00000000-0000-7000-8000-000000000003';
  const evidence = path.join(c.work, `rollout-${session}.jsonl`);
  if (repairCase) fs.writeFileSync(evidence, '{}\n');
  const observed = { provider: 'codex', id: session, cwd: c.work, evidence };
  const original = repairCase ? craftFinishedRun(c.stateRoot, { dir: c.work, baseline, allow: ['file.txt'], wp: item.id, slice: 's1', extra: {
    cli: 'codex', model_requested: 'model-a', model_actual: 'model-a', model_mismatch: false, role: 'review', review_id: 'rv-1',
    continuation_policy: { flags: [] }, session_verified: true, model_verified: true, session_observed: observed, session_identity: observed, session_key: `codex\n${session}`,
    launch_binding: { argv: ['exec'], exe: 'x', cwd: c.work, role: 'review', muse_sandbox: null, claude_tools: null, claude_permission_mode: null, codex_sandbox: 'read-only', scope: null, agent: null, flags: [], effort: null, max_turns: null, max_price: null, allow_non_ascii: false },
  } }) : null;
  const resumed = repairCase ? craftFinishedRun(c.stateRoot, { dir: c.work, baseline, allow: ['file.txt'], wp: item.id, slice: 's1', extra: {
    cli: 'codex', role: 'review', continued_from: original, model_actual: 'model-a', model_mismatch: false,
    session_verified: true, model_verified: true, session_observed: observed, session_identity: observed, session_key: `codex\n${session}`,
  } }) : null;
  let launches = 0;
  const calls = [];
  const call = async (argv, options) => {
    if (repairCase && argv[0] === 'resume') { repairs++; assert.equal(argv[1], original); assert.equal(options.expectedClaimToken, claim.token); return { ok: true, out: { admission: 'acquired', id: resumed } }; }
    if (repairCase && argv[0] === 'review' && !argv.includes('--finish')) { launches++; calls.push('model-a'); return { out: { review_id: 'rv-1', run_id: original, status: 'running' } }; }
    if (repairCase && argv[0] === 'review') return { out: { id: 'rv-1', status: 'finished', implementer_run: 'worker-1', ref: snapshot, commit: snapshot, run_id: original, latest_run_id: repairs ? resumed : null, effective_run_id: repairs ? resumed : original, reviewer_cli: 'codex', reviewer_model: 'model-a', containment: 'clean', outcome: 'reviewed' } };
    if (repairCase && argv[0] === 'result') return { ok: true, out: { id: argv[1], status: 'completed', model_requested: 'model-a', session_verified: true, model_verified: true, final_message: argv[1] === original || scenario === 'malformed repair' ? 'invalid' : '```orch-review\n' + JSON.stringify({ nonce: row.nonce, findings: [], rubrics: [], coverage: ['reviewed'], limitations: [] }) + '\n```' } };
    if (argv[0] === 'review' && !argv.includes('--finish')) { launches++; assert.equal(options.expectedClaimToken, claim.token); const prompt = fs.readFileSync(argv[argv.indexOf('--prompt') + 1], 'utf8'); assert.match(prompt, /check: 1/); if (!['advice', 'unknown-advice'].includes(scenario)) assert.match(prompt, /security/); const model = argv[argv.indexOf('--model') + 1]; calls.push(model); return { out: { review_id: `rv-${launches}`, run_id: `reviewer-${launches}`, status: 'running' } }; }
    if (argv[0] === 'review') { const n = Number(argv[2].split('-')[1]); return { out: { id: `rv-${n}`, status: 'finished', implementer_run: 'worker-1', ref: snapshot, commit: snapshot, run_id: `reviewer-${n}`, reviewer_cli: 'fake', reviewer_model_actual: scenario === 'advice' ? calls[n - 1] : null, reviewer_model: n === 2 && scenario === 'mismatched-breach' ? 'different-model' : calls[n - 1], containment: n === 2 && ['second-breach', 'mismatched-breach'].includes(scenario) ? 'containment-breach' : 'clean', outcome: 'reviewed' } }; }
    if (argv[0] === 'result') { const n = Number(argv[1].split('-')[1]); const findings = ['advice', 'unknown-advice'].includes(scenario) ? [{ id: 'I1', kind: 'improvement', severity: 'medium', in_scope: true, path: 'file.txt', line: 1, claim: 'Simplify', evidence: 'file.txt:1', expected: 'Simpler code', spec_ref: null, category: 'simplify', better_way: 'Remove repetition', benefit: 'Clarity', reuse: null }] : n === 1 && scenario !== 'clean' ? [{ id: 'F1', kind: 'defect', severity: 'high', in_scope: true, path: 'file.txt', line: 1, claim: 'Output is wrong', evidence: 'file.txt:1', expected: 'Correct output', spec_ref: null, category: 'off-spec done', failure_scenario: 'Incorrect output' }] : []; return { ok: true, out: { id: `reviewer-${n}`, status: 'completed', model_requested: calls[n - 1], final_message: n === 2 && scenario === 'second-failed' ? 'invalid' : '```orch-review\n' + JSON.stringify({ nonce: row.nonce, verdict: ['advice', 'unknown-advice'].includes(scenario) ? 'advised' : findings.length ? 'changes-required' : 'pass', findings, rubrics: [], coverage: ['reviewed'], limitations: [] }) + '\n```' } }; }
    throw new Error('unexpected call');
  };
  const options = { stateRoot: c.stateRoot, call, reviewQualified: () => true, reviewRouteFacts: () => ({ risk: 'standard', implementerModels: [{ model: 'worker', family: 'worker' }], routes: [
    { cli: 'codex', model: 'model-a', family: 'a', available: true, taskFit: true, quota: 'eligible' },
    { cli: 'fake', model: 'model-a', family: 'a', available: true, taskFit: true, quota: 'eligible' },
    { cli: 'fake', model: 'model-b', family: 'b', available: true, taskFit: true, quota: 'eligible' }] }) };
  await new Dispatcher({ ...options, reviewRouteFacts: () => null, store }).tick();
  assert.equal(launches, 0);
  await new Dispatcher({ ...options, reviewQualified: () => false, store }).tick();
  assert.equal(launches, 0);
  await new Dispatcher({ ...options, store }).tick();
  if (scenario === 'no eligible route') {
    assert.equal(launches, 0);
    assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'abandoned');
    assert.equal(store.getItem(item.id).park_tag, 'needs-input');
    assert.equal(store.getItem(item.id).park_reason, 'no eligible reviewer route');
    store.close(); return;
  }
  assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'running');
  const dispatcher = new Dispatcher({ ...options, store });
  await reconcileReviews(dispatcher, dispatcher.settings);
  if (scenario === 'unknown-advice') {
    assert.equal(store.getItem(item.id).state, 'needs-review');
    const saved = store.q('SELECT followups_json FROM reviews WHERE id = ?').get(row.id);
    assert.equal(JSON.parse(saved.followups_json)[0].id, 'I1');
    assert.equal(store.kvGet(`advice-episode:${row.id}`), null);
    store.close(); return;
  }
  if (repairCase) {
    assert.equal(store.getItem(item.id).state, 'reviewing');
    store.close(); store = Store.open(c.stateRoot);
    await new Dispatcher({ ...options, store }).tick();
    assert.equal(repairs, 1);
    assert.equal(store.getItem(item.id).state, scenario === 'malformed repair' ? 'parked' : 'needs-review');
    const savedRepair = store.q('SELECT value FROM kv WHERE key LIKE ?').get('format-repair:reviewer:%');
    assert.equal(JSON.parse(savedRepair.value).state, scenario === 'malformed repair' ? 'unchanged' : 'completed');
    assert.equal(store.getItem(item.id).attempt, run.attempt, 'format repair is not a new quality attempt');
    assert.equal(launches, 1);
    store.close(); return;
  }
  if (scenario === 'advice') {
    const episode = JSON.parse(store.kvGet(`advice-episode:${row.id}`));
    assert.equal(episode.snapshot, snapshot);
    assert.equal(episode.tree, tree);
    assert.equal(episode.advisor.model, calls[0]);
    assert.deepEqual(episode.improvements.map(i => i.id), ['I1']);
    assert.equal(episode.evidence.acceptance[0].status, 'pass');
    assert.equal(store.getItem(item.id).park_tag, 'review-unresolved');
    assert.equal(fs.readFileSync(path.join(c.work, 'file.txt'), 'utf8'), 'changed\n');
    store.close();
    return;
  }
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
  if (scenario === 'first-finding') { const saved = store.q('SELECT findings_json, reviewer_model FROM reviews WHERE id = ?').get(row.id); assert.equal(JSON.parse(saved.findings_json).blocking[0].id, 'F1'); assert.equal(saved.reviewer_model, calls[0]); assert.equal(JSON.parse(store.kvGet(`review-peer-results:${row.id}`)).length, 2); }
  if (['second-breach', 'mismatched-breach'].includes(scenario)) assert.equal(store.getItem(item.id).park_tag, 'review-breach');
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

/** A claimed item parked out of reviewing while its reviewer is running. */
async function setupParkedReview(t, name) {
  const { c, store, item, row, snapshot, options } = await setupReviewedItem(t, name, {
    handoff: 'Review file',
    acceptance: [{ kind: 'command', argv: ['node', '-v'] }],
    baselineContent: 'baseline\n',
    snapshotContent: 'changed\n',
  });
  store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-1');
  store.kvSet(`review-run:${row.id}`, 'reviewer-1');
  parkItem(store, item.id, 'operator parked it', 'foreman', 'needs-input');
  assert.equal(store.getItem(item.id).state, 'parked');
  assert.deepEqual(JSON.parse(store.kvGet(`review-cancel:${row.id}`)), { reviewId: 'rv-1', claimToken: row.claim_token });
  return { c, store, item, row, snapshot, options };
}

test('operator park cancels the live reviewer, closes its context and releases only its claim', async (t) => {
  const { c, store, item, row, snapshot, options } = await setupParkedReview(t, 'review-park-cancel');
  const calls = [];
  const call = async (argv, opts) => {
    calls.push(argv.join(' ') + (opts?.inspectOnly ? ' [inspect]' : ''));
    if (argv[0] === 'review' && opts?.inspectOnly) return { ok: false, exitCode: 2, out: null, text: '', error: 'the reviewer run reviewer-1 has not finished', code: 'review-still-running' };
    if (argv[0] === 'cancel') return { ok: true, exitCode: 0, out: { id: 'reviewer-1', cancel_state: 'cancelled' }, text: '', error: null, code: null };
    if (argv[0] === 'review') return { ok: true, exitCode: 0, out: { id: 'rv-1', status: 'finished', implementer_run: 'worker-1', ref: snapshot, commit: snapshot, run_id: 'reviewer-1', reviewer_cli: 'fake', reviewer_model: 'model-a', containment: 'clean', outcome: 'not-reviewed' }, text: '', error: null, code: null };
    throw new Error(`unexpected call ${argv[0]}`);
  };
  const dispatcher = new Dispatcher(options(call));
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.deepEqual(calls, ['review --finish rv-1 --by foreman --json [inspect]', 'cancel reviewer-1', 'review --finish rv-1 --by foreman --json']);
  assert.equal(store.kvGet(`review-cancel:${row.id}`), null);
  assert.equal(store.kvGet(`review-run:${row.id}`), null);
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).state, 'absent');
  assert.equal(store.getItem(item.id).state, 'parked');
  assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'abandoned');
});

/** A claimed item requeued out of reviewing while its reviewer is running. */
async function setupRequeuedReview(t, name) {
  const { c, store, item, row, snapshot, options } = await setupReviewedItem(t, name, {
    handoff: 'Review file',
    acceptance: [{ kind: 'command', argv: ['node', '-v'] }],
    baselineContent: 'baseline\n',
    snapshotContent: 'changed\n',
  });
  store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-1');
  store.kvSet(`review-run:${row.id}`, 'reviewer-1');
  requeueItem(store, item.id, 'foreman', 'manual requeue');
  assert.equal(store.getItem(item.id).state, 'ready');
  assert.deepEqual(JSON.parse(store.kvGet(`review-cancel:${row.id}`)), { reviewId: 'rv-1', claimToken: row.claim_token });
  return { c, store, item, row, snapshot, options };
}

test('operator requeue cancels the live reviewer, closes its context and releases only its claim', async (t) => {
  const { c, store, item, row, snapshot, options } = await setupRequeuedReview(t, 'review-requeue-cancel');
  const calls = [];
  const call = async (argv, opts) => {
    calls.push(argv.join(' ') + (opts?.inspectOnly ? ' [inspect]' : ''));
    if (argv[0] === 'review' && opts?.inspectOnly) return { ok: false, exitCode: 2, out: null, text: '', error: 'the reviewer run reviewer-1 has not finished', code: 'review-still-running' };
    if (argv[0] === 'cancel') return { ok: true, exitCode: 0, out: { id: 'reviewer-1', cancel_state: 'cancelled' }, text: '', error: null, code: null };
    if (argv[0] === 'review') return { ok: true, exitCode: 0, out: { id: 'rv-1', status: 'finished', implementer_run: 'worker-1', ref: snapshot, commit: snapshot, run_id: 'reviewer-1', reviewer_cli: 'fake', reviewer_model: 'model-a', containment: 'clean', outcome: 'not-reviewed' }, text: '', error: null, code: null };
    throw new Error(`unexpected call ${argv[0]}`);
  };
  const dispatcher = new Dispatcher(options(call));
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.deepEqual(calls, ['review --finish rv-1 --by foreman --json [inspect]', 'cancel reviewer-1', 'review --finish rv-1 --by foreman --json']);
  assert.equal(store.kvGet(`review-cancel:${row.id}`), null);
  assert.equal(store.kvGet(`review-run:${row.id}`), null);
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).state, 'absent');
  assert.equal(store.getItem(item.id).state, 'ready');
  assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'abandoned');
});

for (const action of ['park', 'requeue']) {
  test(`operator ${action} during launch cancels the reviewer once its IDs arrive`, async (t) => {
    const { c, store, item, row, snapshot, options } = await setupReviewedItem(t, `review-launch-${action}`, {
      handoff: 'Review file',
      acceptance: [{ kind: 'command', argv: ['node', '-v'] }],
      baselineContent: 'baseline\n',
      snapshotContent: 'changed\n',
    });
    const cfg = loadConfig(c.stateRoot);
    const otherClaim = 'WP-unrelated';
    await cmdClaim(cfg, { _: [otherClaim], by: 'foreman', json: true }, /** @type {any} */ ({ log() {} }));
    const calls = [];
    const call = async (argv, opts) => {
      if (argv[0] === 'review' && !argv.includes('--finish')) {
        assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'preparing');
        if (action === 'park') parkItem(store, item.id, 'operator parked it', 'foreman', 'needs-input');
        else requeueItem(store, item.id, 'foreman', 'manual requeue');
        assert.equal(store.kvGet(`review-cancel:${row.id}`), null);
        return { out: { review_id: 'rv-1', run_id: 'reviewer-1', status: action === 'park' ? 'running' : 'still-running' } };
      }
      calls.push(argv.join(' ') + (opts?.inspectOnly ? ' [inspect]' : ''));
      if (argv[0] === 'cancel') return { ok: true, out: { id: 'reviewer-1', cancel_state: 'cancelled' } };
      assert.equal(argv[0], 'review');
      assert.equal(opts.expectedClaimToken, row.claim_token);
      if (opts.inspectOnly) return { ok: false, code: 'review-still-running', out: null };
      return { ok: true, out: { id: 'rv-1', status: 'finished', implementer_run: 'worker-1', ref: snapshot, commit: snapshot, run_id: 'reviewer-1', reviewer_cli: 'fake', reviewer_model: 'model-a', containment: 'clean', outcome: 'not-reviewed' } };
    };
    const dispatcher = new Dispatcher(options(call));
    await launchReview(dispatcher, dispatcher.settings);
    assert.deepEqual(JSON.parse(store.kvGet(`review-cancel:${row.id}`)), { reviewId: 'rv-1', claimToken: row.claim_token });
    assert.equal(store.kvGet(`review-run:${row.id}`), 'reviewer-1');
    assert.equal(readClaim(cfg, item.id).state, 'ok');
    await reconcileReviews(dispatcher, dispatcher.settings);
    assert.deepEqual(calls, ['review --finish rv-1 --by foreman --json [inspect]', 'cancel reviewer-1', 'review --finish rv-1 --by foreman --json']);
    assert.equal(store.kvGet(`review-cancel:${row.id}`), null);
    assert.equal(store.kvGet(`review-run:${row.id}`), null);
    assert.equal(readClaim(cfg, item.id).state, 'absent');
    assert.equal(readClaim(cfg, otherClaim).state, 'ok');
    assert.equal(store.getItem(item.id).state, action === 'park' ? 'parked' : 'ready');
    assert.deepEqual({ ...store.q('SELECT state, outcome, verdict FROM reviews WHERE id = ?').get(row.id) },
      { state: 'abandoned', outcome: null, verdict: null });
  });
}

test('a late reviewer launch is cancelled when the item has moved on', async (t) => {
  const { store, item, row, options } = await setupReviewedItem(t, 'review-launch-item-moved-on', {
    handoff: 'Review file',
    acceptance: [{ kind: 'command', argv: ['node', '-v'] }],
    baselineContent: 'baseline\n',
    snapshotContent: 'changed\n',
  });
  const calls = [];
  /** @type {{ item?: ReturnType<typeof store.getItem> }} */
  const moved = {};
  let abandonedReview;
  const review = () => store.q('SELECT * FROM reviews WHERE id = ?').get(row.id);
  const dispatcher = new Dispatcher(options(async (argv) => {
    if (argv[0] === 'review' && !argv.includes('--finish')) {
      parkItem(store, item.id, 'operator parked it', 'foreman', 'needs-input');
      store.transition(item.id, 'archived', { actor: 'foreman' });
      moved.item = store.getItem(item.id);
      abandonedReview = review();
      return { out: { review_id: 'rv-1', run_id: 'reviewer-1', status: 'running' } };
    }
    calls.push(argv);
    return { ok: true };
  }));
  await launchReview(dispatcher, dispatcher.settings);
  assert.deepEqual(calls, [['cancel', 'reviewer-1']]);
  const movedItem = moved.item;
  assert.ok(movedItem);
  assert.equal(movedItem.state, 'archived');
  assert.deepEqual(store.getItem(item.id), movedItem);
  assert.deepEqual(review(), abandonedReview);
  assert.equal(store.kvGet(`review-cancel:${row.id}`), null);
  assert.equal(store.kvGet(`review-run:${row.id}`), null);
  const event = store.events({ item: item.id }).find(e => e.kind === 'review-launch-superseded-cancelled');
  assert.equal(event.run, row.run_id);
  assert.deepEqual(event.data, { review: 'rv-1', reviewRun: 'reviewer-1' });
});

test('a late reviewer launch that cannot be cancelled records the failed cancel', async (t) => {
  const { store, item, row, options } = await setupReviewedItem(t, 'review-launch-item-moved-on-cancel-failed', {
    handoff: 'Review file',
    acceptance: [{ kind: 'command', argv: ['node', '-v'] }],
    baselineContent: 'baseline\n',
    snapshotContent: 'changed\n',
  });
  const calls = [];
  const dispatcher = new Dispatcher(options(async (argv) => {
    if (argv[0] === 'review' && !argv.includes('--finish')) {
      parkItem(store, item.id, 'operator parked it', 'foreman', 'needs-input');
      store.transition(item.id, 'archived', { actor: 'foreman' });
      return { out: { review_id: 'rv-1', run_id: 'reviewer-1', status: 'running' } };
    }
    calls.push(argv);
    return { ok: false, code: 'cancel-failed' };
  }));
  await launchReview(dispatcher, dispatcher.settings);
  assert.deepEqual(calls, [['cancel', 'reviewer-1']]);
  const events = store.events({ item: item.id });
  assert.equal(events.filter(e => e.kind === 'review-launch-superseded-cancelled').length, 0);
  const [event] = events.filter(e => e.kind === 'review-launch-superseded-cancel-failed');
  assert.equal(event.item, item.id);
  assert.equal(event.run, row.run_id);
  assert.equal(event.actor, 'foreman');
  assert.deepEqual(event.data, { review: 'rv-1', reviewRun: 'reviewer-1' });
});

test('a requeued item waits for reviewer cancellation while another ready item starts', async (t) => {
  const { c, store, item, row, snapshot, options } = await setupReviewedItem(t, 'review-requeue-waits', {
    handoff: 'Review file',
    acceptance: [{ kind: 'command', argv: ['node', '-v'] }],
    baselineContent: 'baseline\n',
    snapshotContent: 'changed\n',
  });
  const other = enqueueLegacyFixture(store, { project: 'alpha', title: 'Other ready item', goal_ref: 'g1', priority: 'P3',
    handoff: 'Update file.txt', allowlist: ['file.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }] }, 'foreman');
  store.setGoalStatus('alpha', 'g1', 'approved', 'foreman');
  const cfg = loadConfig(c.stateRoot), marker = `review-cancel:${row.id}`;
  const calls = [], launches = [];
  let allowCancel = false;
  const call = async (argv, opts) => {
    if (argv[0] === 'status') return { out: { runs: [{ status: 'running' }] } };
    if (argv[0] === 'review' && !argv.includes('--finish')) {
      requeueItem(store, item.id, 'foreman', 'manual requeue');
      return { out: { review_id: 'rv-1', run_id: 'reviewer-1', status: 'running' } };
    }
    if (argv[0] === 'cancel') {
      calls.push(argv.join(' '));
      return { ok: allowCancel, out: { cancel_state: allowCancel ? 'cancelled' : 'unconfirmed-survivors' } };
    }
    assert.equal(argv[0], 'review');
    assert.equal(opts.expectedClaimToken, row.claim_token);
    assert.equal(readClaim(cfg, item.id).value.token, row.claim_token);
    if (opts.inspectOnly) return { ok: false, code: 'review-still-running', out: null };
    calls.push('finish rv-1');
    return { ok: true, out: { id: 'rv-1', status: 'finished', implementer_run: 'worker-1', ref: snapshot, commit: snapshot, run_id: 'reviewer-1', reviewer_cli: 'fake', reviewer_model: 'model-a', containment: 'clean', outcome: 'not-reviewed' } };
  };
  const dispatcher = new Dispatcher({ ...options(call), occupancy: async () => ({ serial: false }) });
  store.setSetting('foreman', { ...dispatcher.settings, maxConcurrent: 2, defaultRoute: { cli: 'codex', model: 'worker' } }, 'foreman');
  dispatcher.start = async (candidate, _project, run) => {
    launches.push({ item: candidate.id, claim: readClaim(cfg, candidate.id).state, marker: store.kvGet(marker) });
    store.updateRun(run.id, { state: 'running', run_id: `worker-${run.id}` });
  };
  await launchReview(dispatcher, dispatcher.settings);
  const pending = store.kvGet(marker);
  assert.notEqual(pending, null);

  for (let tick = 0; tick < 2; tick++) {
    await dispatcher.tick();
    assert.equal(store.getItem(item.id).state, 'ready');
    assert.equal(store.getItem(item.id).attempt, row.attempt);
    assert.equal(store.kvGet(marker), pending);
    assert.equal(readClaim(cfg, item.id).value.token, row.claim_token);
    assert.equal(store.getItem(other.id).state, 'running');
    assert.deepEqual(launches, [{ item: other.id, claim: 'absent', marker: pending }]);
  }

  allowCancel = true;
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.deepEqual(calls, ['cancel reviewer-1', 'cancel reviewer-1', 'cancel reviewer-1', 'finish rv-1']);
  assert.equal(store.kvGet(marker), null);
  assert.equal(store.kvGet(`review-run:${row.id}`), null);
  assert.equal(readClaim(cfg, item.id).state, 'absent');
  assert.equal(store.getItem(item.id).state, 'ready');

  await dispatcher.tick();
  assert.deepEqual(launches[1], { item: item.id, claim: 'absent', marker: null });
  assert.equal(store.getItem(item.id).state, 'running');
  assert.equal(store.getItem(item.id).attempt, row.attempt + 1);
});

test('a late reviewer launch leaves a newer review and its claim alone', async (t) => {
  const { c, store, item, row, snapshot, tree, baseline, options } = await setupReviewedItem(t, 'review-launch-superseded', {
    handoff: 'Review file',
    acceptance: [{ kind: 'command', argv: ['node', '-v'] }],
    baselineContent: 'baseline\n',
    snapshotContent: 'changed\n',
  });
  const calls = [];
  const call = async (argv) => {
    calls.push(argv);
    if (argv[0] === 'cancel') return { ok: true };
    assert.equal(argv[0], 'review');
    assert.equal(argv.includes('--finish'), false);
    requeueItem(store, item.id, 'foreman', 'manual requeue');
    const run = store.startRun(item.id, { cli: 'fake', model: 'worker' }, 'foreman');
    store.updateRun(run.id, { run_id: 'worker-2', worktree: c.work, state: 'finished' });
    store.transition(item.id, 'verifying', { actor: 'foreman' });
    store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'worker-2', snapshot, tree, baseline, claimToken: row.claim_token, autoReview: true }, 'foreman');
    return { out: { review_id: 'rv-1', run_id: 'reviewer-1', status: 'running' } };
  };
  const dispatcher = new Dispatcher(options(call));
  await launchReview(dispatcher, dispatcher.settings);
  const newer = store.q('SELECT id FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(item.id);
  assert.ok(newer.id > row.id);
  assert.equal(store.q('SELECT review_id FROM reviews WHERE id = ?').get(row.id).review_id, null);
  assert.equal(store.kvGet(`review-cancel:${row.id}`), null);
  assert.equal(store.kvGet(`review-run:${row.id}`), null);
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.deepEqual(calls.map(([command]) => command), ['review', 'cancel']);
  assert.deepEqual(calls[1], ['cancel', 'reviewer-1']);
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).state, 'ok');
  assert.equal(store.getItem(item.id).state, 'reviewing');
  assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(newer.id).state, 'queued');
});

test('a park followed by a requeue before the daemon tick still cancels the live reviewer', async (t) => {
  const { c, store, item, row, snapshot, options } = await setupParkedReview(t, 'review-park-then-requeue');
  requeueItem(store, item.id, 'foreman', 'manual requeue');
  assert.equal(store.getItem(item.id).state, 'ready');
  assert.deepEqual(JSON.parse(store.kvGet(`review-cancel:${row.id}`)), { reviewId: 'rv-1', claimToken: row.claim_token });
  const calls = [];
  const call = async (argv, opts) => {
    calls.push(argv.join(' ') + (opts?.inspectOnly ? ' [inspect]' : ''));
    if (argv[0] === 'review' && opts?.inspectOnly) return { ok: false, exitCode: 2, out: null, text: '', error: 'the reviewer run reviewer-1 has not finished', code: 'review-still-running' };
    if (argv[0] === 'cancel') return { ok: true, exitCode: 0, out: { id: 'reviewer-1', cancel_state: 'cancelled' }, text: '', error: null, code: null };
    if (argv[0] === 'review') return { ok: true, exitCode: 0, out: { id: 'rv-1', status: 'finished', implementer_run: 'worker-1', ref: snapshot, commit: snapshot, run_id: 'reviewer-1', reviewer_cli: 'fake', reviewer_model: 'model-a', containment: 'clean', outcome: 'not-reviewed' }, text: '', error: null, code: null };
    throw new Error(`unexpected call ${argv[0]}`);
  };
  const dispatcher = new Dispatcher(options(call));
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.deepEqual(calls, ['review --finish rv-1 --by foreman --json [inspect]', 'cancel reviewer-1', 'review --finish rv-1 --by foreman --json']);
  assert.equal(store.kvGet(`review-cancel:${row.id}`), null);
  assert.equal(store.kvGet(`review-run:${row.id}`), null);
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).state, 'absent');
  assert.equal(store.getItem(item.id).state, 'ready');
  assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'abandoned');
});

test('an unconfirmed reviewer cancel keeps the request and the claim for the next tick', async (t) => {
  const { c, store, item, row, options } = await setupParkedReview(t, 'review-park-cancel-fail');
  const calls = [];
  const call = async (argv, opts) => {
    calls.push(argv.join(' ') + (opts?.inspectOnly ? ' [inspect]' : ''));
    if (argv[0] === 'review' && opts?.inspectOnly) return { ok: false, exitCode: 2, out: null, text: '', error: 'the reviewer run reviewer-1 has not finished', code: 'review-still-running' };
    if (argv[0] === 'cancel') return { ok: false, exitCode: 3, out: { id: 'reviewer-1', cancel_state: 'unconfirmed-survivors' }, text: '', error: null, code: null };
    throw new Error(`unexpected call ${argv[0]}`);
  };
  const dispatcher = new Dispatcher(options(call));
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.deepEqual(calls, ['review --finish rv-1 --by foreman --json [inspect]', 'cancel reviewer-1']);
  assert.notEqual(store.kvGet(`review-cancel:${row.id}`), null);
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).state, 'ok');
  assert.equal(store.getItem(item.id).state, 'parked');
  assert.equal(store.events({ item: item.id }).some(e => e.kind === 'review-cancel-failed'), true);
});

for (const failure of [
  { worktree_removed: false },
  { worktree_remove_error: 'permission denied: ' + 'x'.repeat(300) },
]) {
  test(`a failed worktree removal (${Object.keys(failure)[0]}) keeps the claim until a later finish succeeds`, async (t) => {
    const { c, store, item, row, options } = await setupParkedReview(t, 'review-worktree-removal-retry');
    const cfg = loadConfig(c.stateRoot);
    const marker = `review-cancel:${row.id}`, counter = `review-cancel-fail:${row.id}`;
    const pending = store.kvGet(marker);
    let finishCalls = 0;
    const dispatcher = new Dispatcher(options(async (argv, opts) => {
      assert.equal(argv[0], 'review');
      if (opts?.inspectOnly) return { code: 'review-context-unavailable', out: null };
      if (++finishCalls === 1) return { exitCode: 3, out: { status: 'finished', ...failure } };
      return { out: { status: 'finished', worktree_removed: true } };
    }));

    await reconcileReviews(dispatcher, dispatcher.settings);
    assert.equal(store.kvGet(marker), pending);
    assert.equal(store.kvGet(counter), '1');
    assert.equal(readClaim(cfg, item.id).value.token, row.claim_token);
    const events = store.events({ item: item.id }).filter(e => e.kind === 'review-cancel-failed');
    assert.equal(events.length, 1);
    assert.equal(events[0].data.review, 'rv-1');
    assert.equal(events[0].data.text, (failure.worktree_remove_error ?? 'review worktree could not be removed').slice(0, 300));

    await reconcileReviews(dispatcher, dispatcher.settings);
    assert.equal(finishCalls, 2);
    assert.equal(store.kvGet(marker), null);
    assert.equal(store.kvGet(counter), null);
    assert.equal(readClaim(cfg, item.id).state, 'absent');
  });
}

test('repeated worktree removal failures park the ready item and leave its claim for manual cleanup', async (t) => {
  const { c, store, item, row, options } = await setupParkedReview(t, 'review-worktree-removal-give-up');
  requeueItem(store, item.id, 'foreman');
  const marker = `review-cancel:${row.id}`, counter = `review-cancel-fail:${row.id}`;
  const pending = store.kvGet(marker);
  const dispatcher = new Dispatcher(options(async (argv, opts) => {
    assert.equal(argv[0], 'review');
    if (opts?.inspectOnly) return { code: 'review-context-unavailable', out: null };
    return { exitCode: 3, out: { status: 'finished', worktree_removed: false, worktree_remove_error: 'permission denied' } };
  }));
  for (let failures = 1; failures < 5; failures++) {
    await reconcileReviews(dispatcher, dispatcher.settings);
    assert.equal(store.getItem(item.id).state, 'ready');
    assert.equal(store.kvGet(marker), pending);
    assert.equal(store.kvGet(counter), String(failures));
  }
  await reconcileReviews(dispatcher, dispatcher.settings);
  const parked = store.getItem(item.id);
  assert.equal(parked.state, 'parked');
  assert.equal(parked.park_tag, 'needs-input');
  assert.match(parked.park_reason, /requeueing before the reviewer run is cancelled leaves it running$/);
  assert.equal(store.kvGet(marker), null);
  assert.equal(store.kvGet(counter), null);
  const events = store.events({ item: item.id });
  assert.equal(events.filter(e => e.kind === 'review-cancel-failed').length, 5);
  assert.equal(events.filter(e => e.kind === 'review-cancel-gave-up').length, 1);
  await reconcileReviews(new Dispatcher(options(async () => assert.fail('unexpected call after give-up'))), dispatcher.settings);
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).value.token, row.claim_token);
});

for (const failure of ['cancel failed', 'missing reviewer run', 'finish failed']) {
  test(`an abandoned review gives up on the fifth sweep when ${failure}`, async (t) => {
    const { c, store, item, row, options } = await setupParkedReview(t, `review-give-up-${failure.replaceAll(' ', '-')}`);
    const alreadyParked = failure === 'finish failed';
    if (!alreadyParked) requeueItem(store, item.id, 'foreman');
    const marker = `review-cancel:${row.id}`, counter = `review-cancel-fail:${row.id}`, reviewRun = `review-run:${row.id}`;
    if (failure === 'missing reviewer run') store.kvDelete(reviewRun);
    const runId = store.kvGet(reviewRun), pending = store.kvGet(marker);
    const dispatcher = new Dispatcher(options(async (argv, opts) => {
      if (argv[0] === 'review' && opts?.inspectOnly) return { code: 'review-still-running', out: null };
      if (argv[0] === 'cancel' && runId) return { ok: alreadyParked, out: null };
      if (argv[0] === 'review' && alreadyParked) return { code: 'finish-failed', out: null };
      throw new Error(`unexpected call ${argv[0]}`);
    }));
    for (let failures = 1; failures < 5; failures++) {
      await reconcileReviews(dispatcher, dispatcher.settings);
      assert.equal(store.getItem(item.id).state, alreadyParked ? 'parked' : 'ready');
      assert.equal(store.kvGet(marker), pending);
      assert.equal(store.kvGet(counter), String(failures));
    }
    await reconcileReviews(dispatcher, dispatcher.settings);
    const parked = store.getItem(item.id);
    assert.equal(parked.state, 'parked');
    assert.equal(parked.park_tag, 'needs-input');
    assert.equal(parked.park_reason, alreadyParked ? 'operator parked it' :
      'abandoned reviewer rv-1 could not be cancelled after 5 attempts; cancel its run and release the claim by hand; requeueing before the reviewer run is cancelled leaves it running');
    const [event] = store.events({ item: item.id }).filter(e => e.kind === 'review-cancel-gave-up');
    assert.deepEqual({ item: event.item, run: event.run, actor: event.actor, data: event.data }, {
      item: item.id, run: 'worker-1', actor: 'foreman', data: { review: 'rv-1', reviewRun: runId, failures: 5 },
    });
    for (const key of [marker, counter, reviewRun]) assert.equal(store.kvGet(key), null);

    await reconcileReviews(new Dispatcher(options(async () => assert.fail('unexpected call after give-up'))), dispatcher.settings);
    assert.equal(readClaim(loadConfig(c.stateRoot), item.id).value.token, row.claim_token);
    assert.equal(store.events({ item: item.id }).filter(e => e.kind === 'review-cancel-gave-up').length, 1);
  });
}

test('successful cancellation clears the failure count and keeps a requeued item ready', async (t) => {
  const { c, store, item, row, options } = await setupParkedReview(t, 'review-cancel-recovers');
  requeueItem(store, item.id, 'foreman');
  let cancelCalls = 0;
  const dispatcher = new Dispatcher(options(async (argv, opts) => {
    if (argv[0] === 'review' && opts?.inspectOnly) return { code: 'review-still-running', out: null };
    if (argv[0] === 'cancel') return { ok: ++cancelCalls > 2, out: null };
    if (argv[0] === 'review') return { out: { status: 'finished' } };
    throw new Error(`unexpected call ${argv[0]}`);
  }));
  const counter = `review-cancel-fail:${row.id}`;
  await reconcileReviews(dispatcher, dispatcher.settings);
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.equal(store.kvGet(counter), '2');
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.equal(store.kvGet(counter), null);
  assert.equal(store.kvGet(`review-cancel:${row.id}`), null);
  assert.equal(store.getItem(item.id).state, 'ready');
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).state, 'absent');
});

test('the dispatcher starts another ready item after a reviewer cancel gives up', async (t) => {
  const { store, item, row, options } = await setupParkedReview(t, 'review-give-up-next');
  requeueItem(store, item.id, 'foreman');
  store.kvSet(`review-cancel-fail:${row.id}`, '4');
  const other = enqueueLegacyFixture(store, { project: 'alpha', title: 'Other ready item', goal_ref: 'g1', priority: 'P3',
    handoff: 'Update file.txt', allowlist: ['file.txt'], acceptance: [{ kind: 'command', argv: ['node', '-v'] }] }, 'foreman');
  store.setGoalStatus('alpha', 'g1', 'approved', 'foreman');
  const dispatcher = new Dispatcher({ ...options(async (argv, opts) => {
    if (argv[0] === 'review' && opts?.inspectOnly) return { code: 'review-still-running', out: null };
    if (argv[0] === 'cancel') return { ok: false, out: null };
    throw new Error(`unexpected call ${argv[0]}`);
  }), occupancy: async () => ({ serial: false }) });
  const settings = { ...dispatcher.settings, defaultRoute: { cli: 'codex', model: 'worker' } };
  await reconcileReviews(dispatcher, settings);
  assert.equal(store.kvGet(`review-cancel:${row.id}`), null);
  assert.equal(store.pickNext()?.id, other.id);
  const launches = [];
  dispatcher.start = async (candidate) => { launches.push(candidate.id); };
  await dispatcher.launchNext(settings);
  assert.deepEqual(launches, [other.id]);
  assert.equal(store.getItem(other.id).state, 'running');
  assert.equal(store.pickNext(), null);
  assert.equal(store.getItem(item.id).state, 'parked');
});

test('the abandoned review waits for its cancelled format repair to reach terminal status', async (t) => {
  const { c, store, item, row, options } = await setupParkedReview(t, 'review-cancel-repair');
  store.kvSet(`format-repair:reviewer:${row.run_row_id}:${row.id}:1`,
    JSON.stringify({ state: 'running', repairRun: 'repair-1' }));
  let status = 'running';
  let cancelResult = { ok: false, code: 'cancel-failed', out: null };
  const calls = [];
  const dispatcher = new Dispatcher(options(async (argv, opts) => {
    calls.push(argv.join(' ') + (opts?.inspectOnly ? ' [inspect]' : ''));
    if (argv[0] === 'cancel') return cancelResult;
    if (argv[0] === 'status') return { out: { runs: [{ status: 'running', derived_status: status }] } };
    return { out: { status: 'finished' } };
  }));
  const marker = `review-cancel:${row.id}`, failure = `review-cancel-fail:${row.id}`;
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.deepEqual(calls.splice(0), ['cancel repair-1']);
  assert.equal(store.kvGet(failure), '1');
  assert.equal(store.events({ item: item.id }).some(e => e.kind === 'review-cancel-failed'), true);
  assert.notEqual(store.kvGet(marker), null);

  cancelResult = { ok: true, code: null, out: null };
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.deepEqual(calls.splice(0), ['cancel repair-1', 'status repair-1 --json']);
  assert.equal(store.kvGet(failure), '2');
  assert.notEqual(store.kvGet(marker), null);
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).value.token, row.claim_token);

  cancelResult = { ok: false, code: null, out: { cancel_state: 'already-terminal' } };
  status = 'cancelled';
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.deepEqual(calls, ['cancel repair-1', 'status repair-1 --json',
    'review --finish rv-1 --by foreman --json [inspect]', 'review --finish rv-1 --by foreman --json']);
  assert.equal(store.kvGet(marker), null);
  assert.equal(store.kvGet(failure), null);
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).state, 'absent');
});

for (const { scenario, slug, statusResult } of [
  { scenario: 'no run record and no status view', slug: 'missing-run', statusResult: { out: { runs: [] } } },
  { scenario: 'a status view that stays running', slug: 'still-running', statusResult: { out: { runs: [{ status: 'running' }] } } },
]) {
  test(`a cancelled format repair with ${scenario} counts a failure each tick and gives up after the limit`, async (t) => {
    const { c, store, item, row, options } = await setupParkedReview(t, `review-cancel-repair-give-up-${slug}`);
    requeueItem(store, item.id, 'foreman');
    store.kvSet(`format-repair:reviewer:${row.run_row_id}:${row.id}:1`,
      JSON.stringify({ state: 'running', repairRun: 'repair-1' }));
    const marker = `review-cancel:${row.id}`, counter = `review-cancel-fail:${row.id}`;
    const pending = store.kvGet(marker);
    const dispatcher = new Dispatcher(options(async (argv) => {
      if (argv[0] === 'cancel') return { ok: true, out: null };
      if (argv[0] === 'status') return statusResult;
      throw new Error(`unexpected call ${argv[0]}`);
    }));
    for (let failures = 1; failures < 5; failures++) {
      await reconcileReviews(dispatcher, dispatcher.settings);
      assert.equal(store.getItem(item.id).state, 'ready');
      assert.equal(store.kvGet(marker), pending);
      assert.equal(store.kvGet(counter), String(failures));
    }
    await reconcileReviews(dispatcher, dispatcher.settings);
    const parked = store.getItem(item.id);
    assert.equal(parked.state, 'parked');
    assert.equal(parked.park_tag, 'needs-input');
    assert.match(parked.park_reason, /could not be cleaned up after 5 attempts because its format repair run repair-1 did not finish/);
    assert.equal(store.kvGet(marker), null);
    assert.equal(store.kvGet(counter), null);
    const [event] = store.events({ item: item.id }).filter(e => e.kind === 'review-cancel-gave-up');
    assert.deepEqual({ item: event.item, run: event.run, actor: event.actor, data: event.data }, {
      item: item.id, run: 'worker-1', actor: 'foreman', data: { review: 'rv-1', reviewRun: 'repair-1', failures: 5, blockedBy: 'format-repair' },
    });
    assert.equal(readClaim(loadConfig(c.stateRoot), item.id).value.token, row.claim_token);
  });
}

test('a repair-blocked give-up names the repair run and the requeue warning points at it', async (t) => {
  const { c, store, item, row, options } = await setupParkedReview(t, 'review-cancel-repair-give-up-warning');
  requeueItem(store, item.id, 'foreman');
  store.kvSet(`format-repair:reviewer:${row.run_row_id}:${row.id}:1`,
    JSON.stringify({ state: 'running', repairRun: 'repair-1' }));
  const dispatcher = new Dispatcher(options(async (argv) => {
    if (argv[0] === 'cancel') return { ok: true, out: null };
    if (argv[0] === 'status') return { out: { runs: [{ status: 'running' }] } };
    throw new Error(`unexpected call ${argv[0]}`);
  }));
  for (let failures = 1; failures < 5; failures++) await reconcileReviews(dispatcher, dispatcher.settings);
  await reconcileReviews(dispatcher, dispatcher.settings);
  const parked = store.getItem(item.id);
  assert.equal(parked.state, 'parked');
  assert.equal(parked.park_tag, 'needs-input');
  assert.equal(parked.park_reason,
    'abandoned reviewer rv-1 could not be cleaned up after 5 attempts because its format repair run repair-1 did not finish; cancel that run and release the claim by hand; requeueing before it is cancelled leaves it running');
  const [event] = store.events({ item: item.id }).filter(e => e.kind === 'review-cancel-gave-up');
  assert.deepEqual(event.data, { review: 'rv-1', reviewRun: 'repair-1', failures: 5, blockedBy: 'format-repair' });
  const requeued = requeueItem(store, item.id, 'foreman');
  assert.equal(requeued.state, 'ready');
  assert.equal(requeued.warning, 'The format repair run repair-1 of the previous attempt could not be cancelled and may still be running. Cancel it by hand.');
  const [warning] = store.events({ item: item.id }).filter(e => e.kind === 'requeue-orphan-reviewer-warning');
  assert.deepEqual(warning.data, { review: 'rv-1', reviewRun: 'repair-1', blockedBy: 'format-repair' });
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).value.token, row.claim_token);
});

for (const [name, value] of [['started', '{"state":"started"}'], ['unparseable', '{']]) {
  test(`a ${name} format repair record blocks abandoned review cleanup and counts a failure`, async (t) => {
    const { c, store, item, row, options } = await setupParkedReview(t, `review-cancel-repair-${name}`);
    store.kvSet(`format-repair:reviewer:${row.run_row_id}:${row.id}:1`, value);
    const dispatcher = new Dispatcher(options(async (argv) => assert.fail(`unexpected call ${argv.join(' ')}`)));
    await reconcileReviews(dispatcher, dispatcher.settings);
    assert.equal(store.kvGet(`review-cancel-fail:${row.id}`), '1');
    assert.notEqual(store.kvGet(`review-cancel:${row.id}`), null);
    assert.equal(readClaim(loadConfig(c.stateRoot), item.id).value.token, row.claim_token);
  });
}

for (const duringInspect of [true, false]) {
  test(`a changed claim during abandoned review ${duringInspect ? 'inspection' : 'finish'} keeps the replacement claim`, async (t) => {
    const setup = duringInspect ? setupParkedReview : setupRequeuedReview;
    const { c, store, item, row, options } = await setup(t, `review-cancel-claim-changed-${duringInspect}`);
    const cfg = loadConfig(c.stateRoot);
    const io = { log() {} };
    await cmdRelease(cfg, { _: [item.id], by: 'foreman', json: true }, io);
    const replacement = /** @type {any} */ (await cmdClaim(cfg, { _: [item.id], by: 'foreman', json: true }, io));
    assert.notEqual(replacement.token, row.claim_token);
    const calls = [];
    const dispatcher = new Dispatcher(options(async (argv, opts) => {
      calls.push(argv.join(' ') + (opts?.inspectOnly ? ' [inspect]' : ''));
      if (argv[0] === 'cancel') throw new Error('best-effort cancel failed');
      if (opts?.inspectOnly && !duringInspect) return { out: { status: 'finished' } };
      return { code: 'claim-changed', out: null };
    }));
    dispatcher.releaseBoundClaim = async () => assert.fail('unexpected claim release');
    await reconcileReviews(dispatcher, dispatcher.settings);
    await reconcileReviews(dispatcher, dispatcher.settings);
    assert.deepEqual(calls, ['review --finish rv-1 --by foreman --json [inspect]',
      ...(duringInspect ? [] : ['review --finish rv-1 --by foreman --json']), 'cancel reviewer-1']);
    const parked = store.getItem(item.id);
    assert.equal(parked.state, 'parked');
    assert.equal(parked.park_tag, 'needs-input');
    assert.equal(parked.park_reason, duringInspect ? 'operator parked it' :
      'abandoned reviewer context could not be closed because the claim changed; inspect the replacement claim and the review worktree');
    assert.equal(readClaim(cfg, item.id).value.token, replacement.token);
    assert.equal(store.kvGet(`review-cancel:${row.id}`), null);
    assert.equal(store.kvGet(`review-run:${row.id}`), null);
    const [event] = store.events({ item: item.id }).filter(e => e.kind === 'review-cancel-claim-changed');
    assert.equal(event.run, row.run_id);
    assert.deepEqual(event.data, { review: 'rv-1', reviewRun: 'reviewer-1', cancelled: false });
  });
}

for (const code of ['review-context-unavailable', 'no-such-review']) {
  test(`abandoned review inspection reporting ${code} still cleans up what it can`, async (t) => {
    const { c, store, item, row, options } = await setupRequeuedReview(t, `review-cancel-${code}`);
    const calls = [];
    const dispatcher = new Dispatcher(options(async (argv, opts) => {
      calls.push(argv.join(' ') + (opts?.inspectOnly ? ' [inspect]' : ''));
      if (opts?.inspectOnly) return { code, out: null };
      if (argv[0] === 'cancel') return { ok: false, code: 'cancel-failed' };
      return { out: { status: 'finished' } };
    }));
    const pending = store.kvGet(`review-cancel:${row.id}`);
    await reconcileReviews(dispatcher, dispatcher.settings);
    const finalized = code === 'review-context-unavailable';
    assert.deepEqual(calls, ['review --finish rv-1 --by foreman --json [inspect]',
      finalized ? 'review --finish rv-1 --by foreman --json' : 'cancel reviewer-1']);
    assert.equal(store.kvGet(`review-cancel:${row.id}`), finalized ? null : pending);
    assert.equal(store.kvGet(`review-cancel-fail:${row.id}`), finalized ? null : '1');
    assert.equal(readClaim(loadConfig(c.stateRoot), item.id).state, finalized ? 'absent' : 'ok');
  });
}

test('a no-such-review with a stored reviewer run clears the request once the cancel succeeds', async (t) => {
  const { c, store, item, row, options } = await setupRequeuedReview(t, 'review-cancel-no-such-review-run');
  const calls = [];
  const dispatcher = new Dispatcher(options(async (argv, opts) => {
    calls.push(argv.join(' ') + (opts?.inspectOnly ? ' [inspect]' : ''));
    if (opts?.inspectOnly) return { code: 'no-such-review', out: null };
    if (argv[0] === 'cancel') return { ok: true, out: { id: 'reviewer-1', cancel_state: 'cancelled' } };
    throw new Error(`unexpected call ${argv[0]}`);
  }));
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.deepEqual(calls, ['review --finish rv-1 --by foreman --json [inspect]', 'cancel reviewer-1']);
  assert.equal(store.kvGet(`review-cancel:${row.id}`), null);
  assert.equal(store.kvGet(`review-cancel-fail:${row.id}`), null);
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).state, 'ok');
});

test('a no-such-review without a stored reviewer run clears the request without a cancel', async (t) => {
  const { store, row, options } = await setupRequeuedReview(t, 'review-cancel-no-such-review-no-run');
  store.kvDelete(`review-run:${row.id}`);
  const calls = [];
  const dispatcher = new Dispatcher(options(async (argv, opts) => {
    calls.push(argv.join(' ') + (opts?.inspectOnly ? ' [inspect]' : ''));
    if (opts?.inspectOnly) return { code: 'no-such-review', out: null };
    throw new Error(`unexpected call ${argv[0]}`);
  }));
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.deepEqual(calls, ['review --finish rv-1 --by foreman --json [inspect]']);
  assert.equal(store.kvGet(`review-cancel:${row.id}`), null);
  assert.equal(store.kvGet(`review-cancel-fail:${row.id}`), null);
});

test('a no-such-review cancel that keeps failing parks the ready item after the limit', async (t) => {
  const { c, store, item, row, options } = await setupRequeuedReview(t, 'review-cancel-no-such-review-give-up');
  const marker = `review-cancel:${row.id}`, counter = `review-cancel-fail:${row.id}`, reviewRun = `review-run:${row.id}`;
  const runId = store.kvGet(reviewRun), pending = store.kvGet(marker);
  const dispatcher = new Dispatcher(options(async (argv, opts) => {
    if (opts?.inspectOnly) return { code: 'no-such-review', out: null };
    if (argv[0] === 'cancel') return { ok: false, code: 'cancel-failed' };
    throw new Error(`unexpected call ${argv[0]}`);
  }));
  for (let failures = 1; failures < 5; failures++) {
    await reconcileReviews(dispatcher, dispatcher.settings);
    assert.equal(store.getItem(item.id).state, 'ready');
    assert.equal(store.kvGet(marker), pending);
    assert.equal(store.kvGet(counter), String(failures));
  }
  await reconcileReviews(dispatcher, dispatcher.settings);
  const parked = store.getItem(item.id);
  assert.equal(parked.state, 'parked');
  assert.equal(parked.park_tag, 'needs-input');
  assert.equal(parked.park_reason,
    'abandoned reviewer rv-1 could not be cancelled after 5 attempts; cancel its run and release the claim by hand; requeueing before the reviewer run is cancelled leaves it running');
  const events = store.events({ item: item.id });
  assert.equal(events.filter(e => e.kind === 'review-cancel-failed').length, 5);
  const [event] = events.filter(e => e.kind === 'review-cancel-gave-up');
  assert.deepEqual({ item: event.item, run: event.run, actor: event.actor, data: event.data }, {
    item: item.id, run: 'worker-1', actor: 'foreman', data: { review: 'rv-1', reviewRun: runId, failures: 5 },
  });
  for (const key of [marker, counter, reviewRun]) assert.equal(store.kvGet(key), null);
  await reconcileReviews(new Dispatcher(options(async () => assert.fail('unexpected call after give-up'))), dispatcher.settings);
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).value.token, row.claim_token);
  assert.equal(store.events({ item: item.id }).filter(e => e.kind === 'review-cancel-gave-up').length, 1);
});

test('a reviewer that already ended is closed without a cancel, and an archived item is left alone', async (t) => {
  const { c, store, item, row, snapshot, options } = await setupParkedReview(t, 'review-park-finished');
  const calls = [];
  const call = async (argv, opts) => {
    calls.push(argv.join(' ') + (opts?.inspectOnly ? ' [inspect]' : ''));
    if (argv[0] === 'review' && opts?.inspectOnly) return { ok: true, exitCode: 0, out: { id: 'rv-1', status: 'finished', implementer_run: 'worker-1', ref: snapshot, commit: snapshot, run_id: 'reviewer-1', reviewer_cli: 'fake', reviewer_model: 'model-a', containment: 'clean', outcome: 'reviewed' }, text: '', error: null, code: null };
    if (argv[0] === 'review') return { ok: true, exitCode: 0, out: { id: 'rv-1', status: 'finished', implementer_run: 'worker-1', ref: snapshot, commit: snapshot, run_id: 'reviewer-1', reviewer_cli: 'fake', reviewer_model: 'model-a', containment: 'clean', outcome: 'reviewed' }, text: '', error: null, code: null };
    throw new Error(`unexpected call ${argv[0]}`);
  };
  const dispatcher = new Dispatcher(options(call));
  await reconcileReviews(dispatcher, dispatcher.settings);
  assert.deepEqual(calls, ['review --finish rv-1 --by foreman --json [inspect]', 'review --finish rv-1 --by foreman --json']);
  assert.equal(store.kvGet(`review-cancel:${row.id}`), null);
  assert.equal(readClaim(loadConfig(c.stateRoot), item.id).state, 'absent');

  // Once the operator has archived the item, the sweep drops the request
  // without touching the item or its claim. (A requeue is not "moved on":
  // it shares the park path and still cancels the live reviewer, as the
  // tests above prove.)
  const second = await setupParkedReview(t, 'review-park-archived');
  second.store.transition(second.item.id, 'archived', { actor: 'foreman' });
  assert.equal(second.store.getItem(second.item.id).state, 'archived');
  const movedCalls = [];
  const movedCall = async (argv, _opts) => { movedCalls.push(argv.join(' ')); throw new Error(`unexpected call ${argv[0]}`); };
  const moved = new Dispatcher(second.options(movedCall));
  await reconcileReviews(moved, moved.settings);
  assert.deepEqual(movedCalls, []);
  assert.equal(second.store.kvGet(`review-cancel:${second.row.id}`), null);
  assert.equal(readClaim(loadConfig(second.c.stateRoot), second.item.id).state, 'ok');
});
