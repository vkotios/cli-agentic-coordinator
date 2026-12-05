// Foreman stage A: work-item schema, SQLite store, one-Foreman lock, and the enqueue paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { TEST_ROOT, orch } from './helpers.mjs';
import { validateItem } from '../src/foreman/schema.mjs';
import { Store, SCHEMA_VERSION, matchPriorFinding } from '../src/foreman/store.mjs';
import { acquireForemanLock, foremanHolder } from '../src/foreman/lock.mjs';
import { addProject, parkItem, requeueItem, showOperatorReview, validateOperatorReview, skipOperatorAdvice, readOperatorReviewDiff, overrideOperatorReviewPass, acceptItem, addProjectLearning, listProjectLearnings, promoteProjectLearning, submitPlan } from '../src/foreman/api.mjs';
import { enqueueLegacyFixture, fixtureTask } from './foreman-fixtures.mjs';
import { callTool } from '../src/mcp.mjs';
import { prepareFormatRepair, markFormatRepairStarted, attachFormatRepairRun, finishFormatRepair } from '../src/foreman/format-repair.mjs';

test('format repair binds identity and persists a single uncertain launch across restart', () => {
  const { root, store } = fresh('format-repair');
  let reopened;
  try {
    const identity = { kind: 'reviewer', runRowId: 4, run: 'review-run', attempt: 2, reviewId: 7, round: 1, snapshot: 'a'.repeat(40), session: 'original-session' };
    assert.equal(prepareFormatRepair(store, identity, ['rubric:1', 'coverage'], 'bad report').status, 'prepared');
    assert.equal(prepareFormatRepair(store, identity, ['rubric:2'], 'bad report').status, 'stale');
    assert.equal(markFormatRepairStarted(store, identity), true);
    store.close(); reopened = Store.open(root);
    assert.equal(prepareFormatRepair(reopened, identity, ['rubric:1', 'coverage'], 'bad report').status, 'started');
    assert.equal(markFormatRepairStarted(reopened, identity), false);
    assert.equal(attachFormatRepairRun(reopened, identity, 'repair'), true);
    assert.equal(finishFormatRepair(reopened, identity, { run: 'repair', originalRun: 'review-run', session: 'replacement', message: 'fixed' }).status, 'stale');
    assert.equal(finishFormatRepair(reopened, identity, { run: 'repair', originalRun: 'review-run', session: identity.session, message: 'bad report' }).status, 'unchanged');
    assert.equal(markFormatRepairStarted(reopened, identity), false);
  } finally { (reopened || store).close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('clean advice assessment is recorded against its current review before needs-review', () => {
  const { root, store } = fresh('advice-assessment-record');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    const run = store.startRun(item.id, { cli: 'fake', model: 'worker' }, 'test');
    store.updateRun(run.id, { run_id: 'worker-run' });
    store.transition(item.id, 'verifying', { actor: 'test' });
    const snapshot = 'a'.repeat(40), tree = 'b'.repeat(40), baseline = 'c'.repeat(40);
    const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'worker-run', snapshot, tree, baseline, claimToken: 'claim', autoReview: true }, 'test');
    store.kvSet('advice-episode:100', JSON.stringify({ history: [], snapshot: 'd'.repeat(40) }));
    store.kvSet(`advice-assessment:${row.id}`, JSON.stringify({ episodeId: 100, runId: run.id, post: { snapshot }, responses: { responses: {} } }));
    store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-assessor');
    const decision = { retained: [{ id: 'I1', verdict: 'kept' }], rejected: [], actionable: [] };
    const result = store.finishReview(item.id, row, 'rv-assessor', { outcome: 'pass', containment: 'clear', unresolved: false, verdict: 'advice-assessed', assessment: decision }, { requestedModel: 'independent', reviewerCli: 'fake', identitySource: 'runtime-reported' }, { autoReview: true }, 'test');
    assert.equal(result.item.state, 'needs-review');
    assert.deepEqual(JSON.parse(store.kvGet('advice-episode:100')).history[0].decision, decision);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('operator learnings deduplicate, prompt promotion and retain review provenance', () => {
  const { root, store } = fresh('learnings');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test'), run = store.startRun(item.id, { cli: 'fake', model: 'worker' }, 'test');
    store.updateRun(run.id, { run_id: 'worker' }); store.transition(item.id, 'verifying', { actor: 'test' });
    const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'worker', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: true }, 'test');
    store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-learning');
    store.finishReview(item.id, row, 'rv-learning', { outcome: 'pass', containment: 'clear', unresolved: false, verdict: 'pass' }, {}, { autoReview: true }, 'test');
    assert.throws(() => addProjectLearning(store, item.id, { trigger: 'worker', lesson: 'self-approved', guard: 'none-yet' }, 'cli'), /authenticated operator/);
    for (let i = 0; i < 12; i++) assert.equal(addProjectLearning(store, item.id, { trigger: `trigger ${i}`, lesson: 'lesson', guard: 'none-yet' }, 'operator', true).status, 'added');
    assert.equal(addProjectLearning(store, item.id, { trigger: 'trigger 0', lesson: 'lesson', guard: 'none-yet' }, 'operator', true).status, 'duplicate');
    const listed = listProjectLearnings(store, 'alpha'); assert.equal(listed.promotion_due, true); assert.equal(listed.learnings[0].source_round, row.round);
    assert.throws(() => promoteProjectLearning(store, 'alpha', listed.learnings[0].id, 'test/guard.test.mjs', 'cli'), /authenticated operator/);
    assert.equal(promoteProjectLearning(store, 'alpha', listed.learnings[0].id, 'test/guard.test.mjs', 'operator', true).status, 'promoted');
    assert.equal(listProjectLearnings(store, 'alpha').promotion_due, false);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('one local advice follow-up is bound to the assessed review and episode', () => {
  const { root, store } = fresh('advice-followup');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test'), route = { cli: 'fake', model: 'worker' };
    const run = store.startRun(item.id, route, 'test');
    store.updateRun(run.id, { run_id: 'worker-run' });
    store.kvSet(`correction-run:${run.id}`, JSON.stringify({ kind: 'advice', tier: 'T0' }));
    store.transition(item.id, 'verifying', { actor: 'test' });
    const snapshot = 'a'.repeat(40), tree = 'b'.repeat(40), baseline = 'c'.repeat(40);
    const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'worker-run', snapshot, tree, baseline, claimToken: 'claim', autoReview: true }, 'test');
    const improvement = { id: 'I1', kind: 'improvement', severity: 'medium', in_scope: true, category: 'clarity', path: 'test/parser.test.mjs', claim: 'clarify', better_way: 'Rename', benefit: 'Clearer', reuse: null };
    store.kvSet('advice-episode:100', JSON.stringify({ history: [], improvements: [improvement] }));
    store.kvSet(`advice-assessment:${row.id}`, JSON.stringify({ episodeId: 100, runId: run.id, post: { snapshot, tree, baseline, acceptance: [] }, responses: {} }));
    store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-assessor');
    const decision = { retained: [], rejected: [], actionable: [{ id: 'I1', verdict: 'revise', reason: 'incomplete', evidence: 'file' }] };
    const result = store.finishReview(item.id, row, 'rv-assessor', { outcome: 'park-unresolved', containment: 'clear', unresolved: true, verdict: 'advice-assessment-pending', assessment: decision }, { requestedModel: 'independent' }, { autoReview: true }, 'test');
    assert.equal(result.item.state, 'ready');
    const intent = JSON.parse(store.kvGet(`correction:${item.id}`));
    assert.equal(intent.stage, 'followup'); assert.equal(intent.episodeId, 100); assert.match(intent.contract, /IMPROVEMENT FOLLOW-UP/);
    const next = store.startRun(item.id, route, 'test', intent);
    assert.equal(JSON.parse(store.kvGet(`correction-run:${next.id}`)).episodeId, 100);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('blocking defects and eligible advice share one correction contract', () => {
  const { root, store } = fresh('combined-advice');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test'), route = { cli: 'fake', model: 'worker' };
    const run = store.startRun(item.id, route, 'test'); store.updateRun(run.id, { run_id: 'worker' });
    store.transition(item.id, 'verifying', { actor: 'test' });
    const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'worker', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: true }, 'test');
    store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-combined');
    const finding = { id: 'F1', kind: 'defect', severity: 'high', in_scope: true, path: 'test/parser.test.mjs', line: 1, claim: 'wrong', expected: 'correct', evidence: 'observed' };
    const advice = { id: 'I1', kind: 'improvement', severity: 'medium', in_scope: true, category: 'clarity', path: 'test/parser.test.mjs', claim: 'clarify', better_way: 'rename', benefit: 'clearer', reuse: null };
    const result = { outcome: 'send-back', containment: 'clear', unresolved: false, verdict: 'changes-required', findings: { blocking: [finding], needsValidation: [] }, advice: [advice], adviceEvidence: { acceptance: [], changedPaths: [finding.path] } };
    const finished = store.finishReview(item.id, row, 'rv-combined', result, { requestedModel: 'reviewer', actualModel: 'reviewer', identitySource: 'runtime-reported' }, { autoReview: true, correction: { tier: 'T0', route, findings: [{ ...finding, blocking: true }] } }, 'test');
    assert.equal(finished.item.state, 'ready');
    const intent = JSON.parse(store.kvGet(`correction:${item.id}`));
    assert.equal(intent.kind, 'advice'); assert.deepEqual(intent.findingIds, ['F1']); assert.deepEqual(intent.improvementIds, ['I1']);
    assert.match(intent.contract, /FINDINGS/); assert.match(intent.contract, /IMPROVEMENTS/);
    assert.deepEqual(JSON.parse(store.kvGet(`advice-episode:${row.id}`)).defectPaths, [finding.path]);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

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

const good = (over = {}) => ({
  project: 'alpha',
  title: 'Add a parser test',
  goal_ref: 'g1',
  handoff: 'TASK: add a test\nFILES YOU MAY EDIT: test/parser.test.mjs',
  allowlist: ['test/parser.test.mjs'],
  acceptance: [{ kind: 'command', argv: ['node', '--test', 'test/parser.test.mjs'] }],
  ...over,
});

test('review failures remain bounded across store reopen', () => {
  const { root, store: initial } = fresh('persisted-review-attempts');
  let store = initial;
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    const route = { cli: 'fake', model: 'worker' };
    const finding = { id: 'F1', kind: 'defect', severity: 'High', in_scope: true, path: 'test/parser.test.mjs', line: 1,
      claim: 'Wrong result', evidence: 'Observed result', expected: 'Correct result' };
    const repo = store.getProject('alpha').repo;
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
    git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'test/parser.test.mjs'), 'baseline');
    git('add', '.'); git('commit', '-qm', 'baseline');
    const baseline = git('rev-parse', 'HEAD');
    let intent = null;
    let identity;
    for (let n = 1; n <= 3; n++) {
      fs.writeFileSync(path.join(repo, 'test/parser.test.mjs'), `attempt ${n}`);
      git('add', '.'); git('commit', '-qm', `attempt ${n}`);
      const snapshot = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}');
      const run = store.startRun(item.id, route, 'test', intent);
      store.updateRun(run.id, { run_id: `worker-${n}` });
      store.transition(item.id, 'verifying', { actor: 'test' });
      const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: `worker-${n}`,
        snapshot, tree, baseline, claimToken: 'claim', autoReview: true }, 'test');
      store.prepareReview(item.id, row); store.attachReview(item.id, row, `rv-${n}`);
      const result = { outcome: 'send-back', containment: 'clear', unresolved: false, findings: { blocking: [finding], needsValidation: [] } };
      store.finishReview(item.id, row, `rv-${n}`, result, {}, { autoReview: true, maxFailedAttempts: 3,
        correction: { tier: 'local', route, findings: [{ ...finding, blocking: true }] } }, 'test');
      assert.equal(store.getItem(item.id).state, n === 3 ? 'awaiting-validation' : 'ready');
      store.close(); store = Store.open(root);
      const history = JSON.parse(store.kvGet(`review-attempts:${item.id}:T0`));
      assert.equal(history.length, n);
      assert.equal(history[n - 1].runRowId, run.id);
      assert.equal(history[n - 1].decision, n === 3 ? 'validate' : 'send-back');
      intent = JSON.parse(store.kvGet(`correction:${item.id}`));
      identity = { ...row, review_id: `rv-${n}` };
    }
    const set = store.reviewValidationSet(item.id);
    assert.equal(set.required.length, 3);
    const refs = set.required.map(e => e.id);
    assert.equal(new Set(refs).size, 3);
    const answers = refs.map((id, i) => ({ id, status: i === 1 ? 'confirmed' : 'refuted', note: `round ${i + 1} checked` }));
    assert.throws(() => store.validateReviewFindings(item.id, identity, answers.slice(1), 'test'), /complete findings/);
    assert.equal(store.q('SELECT COUNT(*) AS n FROM validations').get().n, 0);
    assert.equal(store.validateReviewFindings(item.id, { ...identity, id: set.required[0].row.id }, answers, 'test').status, 'stale');
    const decision = { identity, confirmedIds: [refs[1]], tier: 'T1', route: { cli: 'fake', model: 'higher' } };
    assert.equal(store.validateReviewFindings(item.id, identity, answers, 'test', decision).item.state, 'ready');
    assert.deepEqual(store.q('SELECT round, finding_ref FROM validations ORDER BY round').all().map(r => r.finding_ref), refs);
    const escalation = JSON.parse(store.kvGet(`correction:${item.id}`));
    assert.equal(escalation.findings[0].sourceRef, refs[1]);
    assert.match(escalation.contract, /Round 1:/);
    assert.match(escalation.contract, /Round 3:/);
    const next = store.startRun(item.id, decision.route, 'test', escalation);
    assert.equal(next.attempt, 4);
    assert.equal(JSON.parse(store.kvGet(`correction-run:${next.id}`)).tier, 'T1');
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

for (const scenario of ['unchanged finding file', 'unprovable finding path', 'T3 exhausted']) test(`review attempt boundary: ${scenario}`, () => {
  const { root, store, repo } = fresh('attempt-boundary');
  try {
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
    git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'test/parser.test.mjs'), 'same');
    fs.writeFileSync(path.join(repo, 'other'), 'baseline');
    git('add', '.'); git('commit', '-qm', 'baseline');
    const baseline = git('rev-parse', 'HEAD');
    const item = enqueueLegacyFixture(store, good(), 'test'), route = { cli: 'fake', model: 'worker' };
    const finding = { id: 'F1', kind: 'defect', severity: 'High', in_scope: true, path: scenario === 'unprovable finding path' ? '../outside' : 'test/parser.test.mjs', line: 1, claim: 'Wrong', evidence: 'Observed', expected: 'Correct' };
    let intent = null;
    for (let n = 1; n <= (scenario === 'T3 exhausted' ? 1 : 2); n++) {
      fs.writeFileSync(path.join(repo, 'other'), `attempt ${n}`);
      git('add', '.'); git('commit', '-qm', `attempt ${n}`);
      const run = store.startRun(item.id, route, 'test', intent);
      store.updateRun(run.id, { run_id: `run-${n}` });
      if (scenario === 'T3 exhausted') store.kvSet(`correction-run:${run.id}`, JSON.stringify({ tier: 'T3' }));
      store.transition(item.id, 'verifying', { actor: 'test' });
      const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: `run-${n}`, snapshot: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'), baseline, claimToken: 'claim', autoReview: true }, 'test');
      store.prepareReview(item.id, row); store.attachReview(item.id, row, `rv-${n}`);
      store.finishReview(item.id, row, `rv-${n}`, { outcome: 'send-back', containment: 'clear', unresolved: false, findings: { blocking: [finding], needsValidation: [] } }, {}, { autoReview: true, escalationCorrections: 0, correction: { tier: 'local', route, findings: [{ ...finding, blocking: true }] } }, 'test');
      if (scenario === 'T3 exhausted') {
        assert.equal(store.getItem(item.id).park_tag, 'review-unresolved');
        assert.equal(store.kvGet(`correction:${item.id}`), null);
      } else if (n === 1) {
        intent = JSON.parse(store.kvGet(`correction:${item.id}`));
      } else if (scenario === 'unprovable finding path') {
        assert.equal(store.getItem(item.id).park_tag, 'review-unresolved');
      } else {
        assert.equal(store.getItem(item.id).state, 'awaiting-validation');
        const history = JSON.parse(store.kvGet(`review-attempts:${item.id}:T0`));
        assert.equal(history[1].findings[0].substantiveEdit, false);
        assert.equal(history[1].decision, 'validate');
      }
    }
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('review attempt boundary: renumbered finding repeats, new defect at F1 does not', () => {
  for (const scenario of ['renumbered', 'new-defect']) {
    const { root, store, repo } = fresh(`attempt-renumber-${scenario}`);
    try {
      const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
      git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
      fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'test/parser.test.mjs'), 'same');
      fs.writeFileSync(path.join(repo, 'other'), 'baseline');
      git('add', '.'); git('commit', '-qm', 'baseline');
      const baseline = git('rev-parse', 'HEAD');
      const item = enqueueLegacyFixture(store, good(), 'test'), route = { cli: 'fake', model: 'worker' };
      const first = { id: 'F1', kind: 'defect', severity: 'High', in_scope: true, path: 'test/parser.test.mjs', line: 1, claim: 'Wrong', evidence: 'Observed', expected: 'Correct', category: 'off-spec done' };
      const second = scenario === 'renumbered'
        ? { ...first, id: 'F2' }
        : { ...first, claim: 'A different fault' };
      let intent = null;
      for (let n = 1; n <= 2; n++) {
        fs.writeFileSync(path.join(repo, 'other'), `attempt ${n}`);
        git('add', '.'); git('commit', '-qm', `attempt ${n}`);
        const run = store.startRun(item.id, route, 'test', intent);
        store.updateRun(run.id, { run_id: `run-${n}` });
        store.transition(item.id, 'verifying', { actor: 'test' });
        const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: `run-${n}`, snapshot: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'), baseline, claimToken: 'claim', autoReview: true }, 'test');
        store.prepareReview(item.id, row); store.attachReview(item.id, row, `rv-${n}`);
        store.finishReview(item.id, row, `rv-${n}`, { outcome: 'send-back', containment: 'clear', unresolved: false, findings: { blocking: [n === 1 ? first : second], needsValidation: [] } }, {}, { autoReview: true, escalationCorrections: 0, correction: { tier: 'local', route, findings: [{ ...(n === 1 ? first : second), blocking: true }] } }, 'test');
        if (n === 1) intent = JSON.parse(store.kvGet(`correction:${item.id}`));
        else {
          const history = JSON.parse(store.kvGet(`review-attempts:${item.id}:T0`));
          if (scenario === 'renumbered') {
            assert.equal(history[1].findings[0].key, 'F1');
            assert.equal(history[1].findings[0].substantiveEdit, false);
            assert.equal(history[1].decision, 'validate');
            assert.equal(store.getItem(item.id).state, 'awaiting-validation');
          } else {
            assert.equal(history[1].findings[0].key, 'F1');
            assert.equal(history[1].findings[0].substantiveEdit, true);
            assert.equal(history[1].decision, 'send-back');
            assert.equal(store.getItem(item.id).state, 'ready');
          }
        }
      }
    } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('review attempt history detects a repeated finding after a renumbered correction round', () => {
  const { root, store, repo } = fresh('attempt-renumber-chain');
  try {
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
    git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
    fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
    const file = 'test/parser.test.mjs';
    fs.writeFileSync(path.join(repo, file), 'baseline');
    git('add', '.'); git('commit', '-qm', 'baseline');
    const baseline = git('rev-parse', 'HEAD');
    const item = enqueueLegacyFixture(store, good(), 'test'), route = { cli: 'fake', model: 'worker' };
    const historyKey = `review-attempts:${item.id}:T0`;
    let intent = null;
    for (let n = 1; n <= 3; n++) {
      if (n <= 2) fs.writeFileSync(path.join(repo, file), `edit ${n}`);
      fs.writeFileSync(path.join(repo, 'other'), `attempt ${n}`);
      git('add', '.'); git('commit', '-qm', `attempt ${n}`);
      const finding = { id: `F${n}`, kind: 'defect', path: file, line: 1, severity: 'High', in_scope: true,
        category: 'off-spec done', claim: 'Wrong', evidence: 'Observed', expected: 'Correct' };
      const runId = `run-${n}`, reviewId = `rv-${n}`;
      const run = store.startRun(item.id, route, 'test', intent);
      store.updateRun(run.id, { run_id: runId });
      store.transition(item.id, 'verifying', { actor: 'test' });
      const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: runId,
        snapshot: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'), baseline, claimToken: 'claim', autoReview: true }, 'test');
      store.prepareReview(item.id, row); store.attachReview(item.id, row, reviewId);
      const result = { outcome: 'send-back', containment: 'clear', unresolved: false, findings: { blocking: [finding], needsValidation: [] } };
      store.finishReview(item.id, row, reviewId, result, {}, { autoReview: true, maxFailedAttempts: 4,
        correction: { tier: 'local', route, findings: [{ ...finding, blocking: true }] } }, 'test');
      intent = JSON.parse(store.kvGet(`correction:${item.id}`));
    }

    const history = JSON.parse(store.kvGet(historyKey));
    // The fourth failure would hit the budget, so round three can only validate as a repeated finding.
    assert.deepEqual(history.map(entry => entry.decision), ['send-back', 'send-back', 'validate']);
    assert.deepEqual(history.map(entry => entry.findings[0]), [
      { key: 'F1', substantiveEdit: true }, { key: 'F1', substantiveEdit: true }, { key: 'F1', substantiveEdit: false },
    ]);
    assert.deepEqual(history.map(entry => [entry.findingsEvidence[0].id, entry.findingsEvidence[0].key]),
      [['F1', 'F1'], ['F2', 'F1'], ['F3', 'F1']]);
    assert.equal(store.getItem(item.id).state, 'awaiting-validation');
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

function fresh(name) {
  const root = tempDir(name);
  const store = Store.open(root);
  const repo = gitRepo(path.join(root, 'repo'));
  addProject(store, { id: 'alpha', repo }, 'test');
  addProject(store, { id: 'beta', repo }, 'test');
  return { root, store, repo, done: () => { store.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

test('schema: a valid item gets its defaults', () => {
  const r = validateItem(good());
  assert.equal(r.ok, true, r.errors.join('; '));
  assert.deepEqual([r.item.size, r.item.priority, r.item.latency, r.item.domain, r.item.review, r.item.context_budget], ['S', 'P2', 'whenever', 'code', 'full', 32000]);
});

test('schema: an item with no acceptance check is refused, and every problem is listed at once', () => {
  const r = validateItem({ project: 'Bad Project', title: '', handoff: '', allowlist: [], acceptance: [], size: 'XL', surprise: 1 });
  assert.equal(r.ok, false);
  const text = r.errors.join('\n');
  for (const needle of ['acceptance', 'project', 'title', 'handoff', 'allowlist', 'size', 'surprise: unknown field']) assert.match(text, new RegExp(needle), needle);
  assert.equal(validateItem(good({ acceptance: undefined })).ok, false);
});

test('schema: paths must stay inside the repository and commands must be argv arrays', () => {
  for (const allowlist of [['/etc/passwd'], ['C:\\Windows\\x'], ['../outside.txt'], ['a/../../b']]) {
    assert.equal(validateItem(good({ allowlist })).ok, false, JSON.stringify(allowlist));
  }
  for (const argv of ['npm test', [], [''], ['ok', 3]]) {
    assert.equal(validateItem(good({ acceptance: [{ kind: 'command', argv }] })).ok, false, JSON.stringify(argv));
  }
  assert.equal(validateItem(good({ acceptance: [{ kind: 'rubric', text: 'reads clearly' }] })).ok, true);
  assert.equal(validateItem(good({ acceptance: [{ kind: 'rubric' }] })).ok, false);
});

test('store: migrations are versioned, reopening keeps data, and a newer database is refused', () => {
  const { root, store, done } = fresh('migrate');
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    const item = enqueueLegacyFixture(store, good(), 'test');
    store.close();
    const again = Store.open(root);
    assert.equal(again.getItem(item.id).title, 'Add a parser test');
    again.close();
    const raw = new DatabaseSync(path.join(root, 'foreman', 'foreman.db'));
    raw.exec('PRAGMA user_version = 99');
    raw.close();
    assert.throws(() => Store.open(root), /newer than this orch/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('store: enqueue needs a registered project, numbers items per project and proposes the goal', () => {
  const { store, done } = fresh('enqueue');
  try {
    assert.throws(() => enqueueLegacyFixture(store, good({ project: 'gamma' }), 'test'), /not registered/);
    const a = enqueueLegacyFixture(store, good(), 'test');
    const b = enqueueLegacyFixture(store, good({ title: 'second' }), 'test');
    const c = enqueueLegacyFixture(store, good({ project: 'beta', title: 'other project' }), 'test');
    assert.deepEqual([a.id, b.id, c.id], ['alpha-0001', 'alpha-0002', 'beta-0001']);
    assert.equal(store.listGoals('alpha')[0].status, 'proposed');
    assert.equal(a.spec.handoff.startsWith('TASK:'), true);
    assert.equal(store.events({ item: a.id })[0].actor, 'test');
  } finally {
    done();
  }
});

test('store: only ready items with an approved goal are picked, by priority then project rotation', () => {
  const { store, done } = fresh('pick');
  try {
    const low = enqueueLegacyFixture(store, good({ title: 'low', priority: 'P3' }), 'test');
    const a = enqueueLegacyFixture(store, good({ title: 'a1', priority: 'P1' }), 'test');
    const a2 = enqueueLegacyFixture(store, good({ title: 'a2', priority: 'P1' }), 'test');
    const b = enqueueLegacyFixture(store, good({ project: 'beta', title: 'b1', priority: 'P1', goal_ref: 'g2' }), 'test');
    assert.equal(store.pickNext(), null, 'no goal is approved yet');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    assert.equal(store.pickNext().id, a.id, 'P1 beats P3; g2 is still proposed');
    store.setGoalStatus('beta', 'g2', 'approved', 'test');
    store.kvSet('last_project', 'alpha');
    assert.equal(store.pickNext().id, b.id, 'rotation moves to the next project inside the class');
    store.kvSet('last_project', 'beta');
    assert.equal(store.pickNext().id, a.id);
    store.updateItem(a.id, { paused: true }, 'test');
    assert.equal(store.pickNext().id, a2.id, 'a paused item is skipped');
    store.setProjectPaused('alpha', true, 'test');
    assert.equal(store.pickNext().id, b.id, 'a paused project is skipped');
    assert.equal(low.priority, 'P3');
  } finally {
    done();
  }
});

test('store: dependencies block until done; unknown and cross-project dependencies are refused', () => {
  const { store, done } = fresh('deps');
  try {
    store.setGoalStatus('alpha', store.ensureGoal('alpha', 'g1', 'test').id, 'approved', 'test');
    const first = enqueueLegacyFixture(store, good({ title: 'contract' }), 'test');
    const second = enqueueLegacyFixture(store, good({ title: 'impl', depends_on: [first.id] }), 'test');
    assert.equal(second.state, 'blocked');
    assert.throws(() => enqueueLegacyFixture(store, good({ depends_on: ['alpha-0999'] }), 'test'), /no such item/);
    const other = enqueueLegacyFixture(store, good({ project: 'beta' }), 'test');
    assert.throws(() => enqueueLegacyFixture(store, good({ depends_on: [other.id] }), 'test'), /another project/);
    assert.equal(store.pickNext().id, first.id);
    store.transition(first.id, 'running', { actor: 'test' });
    store.transition(first.id, 'verifying', { actor: 'test' });
    store.transition(first.id, 'done', { actor: 'test' });
    assert.equal(store.getItem(second.id).state, 'ready');
    assert.equal(store.pickNext().id, second.id);
  } finally {
    done();
  }
});

test('store: dependencies count done, same-plan integrated, and archived only after done or integrated', () => {
  const { store, done } = fresh('deps-satisfied');
  try {
    const planItem = (over = {}) => ({
      title: 'Do a thing',
      handoff: 'TASK: do the thing\nFILES YOU MAY EDIT: a.mjs',
      allowlist: ['a.mjs'],
      acceptance: [{ kind: 'command', argv: ['node', '--version'] }],
      task: fixtureTask(),
      ...over,
    });
    const submit = (goal, items) => submitPlan(store, { project: 'alpha', goal: { id: goal, text: `Goal ${goal}` }, items }, 'test');
    // Plan P1 holds the dependencies; plan P2 holds the cross-plan dependents plus two same-plan pairs.
    const p1 = submit('g1', ['d1', 'd2', 'd3', 'd4', 'd5'].map((id) => ({ id, ...planItem({ allowlist: [`${id}.mjs`] }) })));
    const p2 = submit('g2', [
      ...['d1', 'd2', 'd3', 'd4', 'd5'].map((d, i) => ({ id: `c${i + 1}`, ...planItem({ allowlist: [`c${i + 1}.mjs`], depends_on: [p1.mapping[d]] }) })),
      { id: 's', ...planItem({ allowlist: ['s.mjs'] }) },
      { id: 't', ...planItem({ allowlist: ['t.mjs'], depends_on: ['s'] }) },
      { id: 'u', ...planItem({ allowlist: ['u.mjs'] }) },
      { id: 'v', ...planItem({ allowlist: ['v.mjs'], depends_on: ['u'] }) },
    ]);
    const dep = (d) => p1.mapping[d];
    const cross = (i) => p2.mapping[`c${i}`];
    const toDone = (id) => {
      store.transition(id, 'running', { actor: 'test' });
      store.transition(id, 'verifying', { actor: 'test' });
      store.transition(id, 'done', { actor: 'test' });
    };
    const toIntegrated = (id) => {
      store.transition(id, 'running', { actor: 'test' });
      store.transition(id, 'verifying', { actor: 'test' });
      // integration-pending needs a finished passing review; the state is set raw here (the event is covered in foreman-integrate-land.test.mjs).
      store.q('UPDATE items SET state = ? WHERE id = ?').run('integration-pending', id);
      store.integrating = true; // the one internal path (completeIntegration) that may enter integrated
      try { store.transition(id, 'integrated', { actor: 'test' }); } finally { store.integrating = false; }
    };
    for (const i of [1, 2, 3, 4, 5]) assert.equal(store.getItem(cross(i)).state, 'blocked');
    assert.equal(store.getItem(p2.mapping.t).state, 'blocked');
    assert.equal(store.getItem(p2.mapping.v).state, 'blocked');
    // done satisfies a cross-plan dependency.
    toDone(dep('d1'));
    assert.equal(store.getItem(cross(1)).state, 'ready');
    // integrated alone does not satisfy a cross-plan dependency, but done after integrated does.
    toIntegrated(dep('d2'));
    assert.equal(store.getItem(dep('d2')).state, 'integrated');
    assert.equal(store.getItem(cross(2)).state, 'blocked', 'cross-plan integrated does not count');
    store.transition(dep('d2'), 'done', { actor: 'test' });
    assert.equal(store.getItem(cross(2)).state, 'ready');
    // archived after done satisfies a cross-plan dependency.
    toDone(dep('d3'));
    store.transition(dep('d3'), 'archived', { actor: 'test' });
    assert.equal(store.getItem(cross(3)).state, 'ready');
    // archived after only integrated does not satisfy a cross-plan dependency.
    toIntegrated(dep('d4'));
    store.transition(dep('d4'), 'archived', { actor: 'test' });
    assert.equal(store.getItem(cross(4)).state, 'blocked');
    // archived without any done or integrated event never satisfies.
    store.transition(dep('d5'), 'archived', { actor: 'test' });
    assert.equal(store.getItem(cross(5)).state, 'blocked');
    // same-plan integrated satisfies, and archived after same-plan integrated satisfies.
    toIntegrated(p2.mapping.s);
    assert.equal(store.getItem(p2.mapping.t).state, 'ready', 'same-plan integrated counts');
    toIntegrated(p2.mapping.u);
    store.transition(p2.mapping.u, 'archived', { actor: 'test' });
    assert.equal(store.getItem(p2.mapping.v).state, 'ready', 'same-plan archived after integrated counts');
    // A new item whose dependency is archived after done starts ready at insert time.
    const late = enqueueLegacyFixture(store, good({ title: 'late', depends_on: [dep('d3')] }), 'test');
    assert.equal(late.state, 'ready');
    // ... while one on an archived-without-done dependency starts blocked.
    const lateBlocked = enqueueLegacyFixture(store, good({ title: 'late2', depends_on: [dep('d5')] }), 'test');
    assert.equal(lateBlocked.state, 'blocked');
  } finally {
    done();
  }
});

test('store: the transition table is the only authority, parking needs a tag, and every move is audited', () => {
  const { store, done } = fresh('transitions');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    assert.throws(() => store.transition(item.id, 'done', { actor: 'test' }), /cannot go from ready to done/);
    assert.throws(() => store.transition(item.id, 'parked', { actor: 'test', reason: 'x' }), /needs a tag/);
    assert.throws(() => store.transition(item.id, 'running', { actor: undefined }), /actor/);
    store.transition(item.id, 'running', { actor: 'foreman', patch: { run_id: 'r1', wp: 'alpha-0001' } });
    assert.throws(() => store.updateItem(item.id, { priority: 'P0' }, 'test'), /edit it after it stops/);
    store.transition(item.id, 'parked', { actor: 'foreman', parkTag: 'timeout', reason: 'no progress' });
    assert.equal(store.getItem(item.id).park_tag, 'timeout');
    assert.throws(() => parkItem(store, item.id, '', 'test'), /needs a reason/);
    const back = requeueItem(store, item.id, 'me');
    assert.equal(back.state, 'ready');
    assert.equal(back.park_tag, null);
    const kinds = store.events({ item: item.id }).map((e) => `${e.kind}:${e.actor}`);
    assert.deepEqual(kinds, ['item-enqueued:test', 'item-running:foreman', 'item-parked:foreman', 'item-ready:me']);
  } finally {
    done();
  }
});

test('store: a failed transaction leaves no half-written state', () => {
  const { store, done } = fresh('atomic');
  try {
    assert.throws(() => store.tx(() => {
      store.event('x', { actor: 'a' });
      throw new Error('boom');
    }), /boom/);
    assert.equal(store.events().length, 2, 'only the two project-added events remain');
  } finally {
    done();
  }
});

test('review storage: upgrade preserves populated items and runs', () => {
  const { root, store } = fresh('review-upgrade');
  const item = enqueueLegacyFixture(store, good(), 'test');
  const run = store.startRun(item.id, {}, 'test');
  store.close();
  const raw = new DatabaseSync(path.join(root, 'foreman', 'foreman.db'));
  raw.exec(`DROP TABLE learnings; DROP TABLE validations; DROP TABLE reviews;
    ALTER TABLE items DROP COLUMN failed_reviews; ALTER TABLE items DROP COLUMN improvement_rounds;
    ALTER TABLE items DROP COLUMN phase; ALTER TABLE items DROP COLUMN carry;
    ALTER TABLE items DROP COLUMN cloud_runs; ALTER TABLE items DROP COLUMN waiting_for; PRAGMA user_version = 4;`);
  raw.close();
  const upgraded = Store.open(root);
  try {
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    assert.equal(upgraded.getItem(item.id).title, item.title);
    assert.equal(upgraded.currentRun(item.id).id, run.id);
    assert.equal(upgraded.getItem(item.id).phase, 'local');
  } finally { upgraded.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('review storage: queue is atomic, snapshot-bound, durable and separate from workers', () => {
  const { root, store } = fresh('review-queue');
  const item = enqueueLegacyFixture(store, good({ class: 'C4' }), 'test');
  assert.equal(item.spec.class, 'C4');
  assert.equal(validateItem(good({ class: null })).ok, false);
  const run = store.startRun(item.id, {}, 'test');
  store.updateRun(run.id, { run_id: 'run-1' });
  store.transition(item.id, 'verifying', { actor: 'test', data: { run: 'run-1' } });
  const args = { attempt: run.attempt, runId: run.id, run: 'run-1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim-secret', autoReview: true };
  assert.equal(store.getItem(item.id).run_id, null);
  store.q('UPDATE items SET run_id = ? WHERE id = ?').run('other-run', item.id);
  assert.throws(() => store.queueReview(item.id, args, 'test'), /stale/);
  store.q('UPDATE items SET run_id = NULL WHERE id = ?').run(item.id);
  assert.throws(() => store.queueReview(item.id, { ...args, attempt: 2 }, 'test'), /stale/);
  assert.throws(() => store.queueReview(item.id, { ...args, snapshot: '' }, 'test'), /stale/);
  assert.throws(() => store.queueReview(item.id, { ...args, claimToken: undefined }, 'test'), /stale/);
  assert.throws(() => store.queueReview(item.id, { ...args, claimToken: ' ' }, 'test'), /stale/);
  assert.equal(store.getItem(item.id).state, 'verifying');
  assert.throws(() => store.transition(item.id, 'reviewing', { actor: 'test' }), /queueReview/);
  assert.equal(store.q('SELECT COUNT(*) AS n FROM reviews WHERE item = ?').get(item.id).n, 0);
  const queued = store.queueReview(item.id, args, 'test');
  assert.equal(queued.round, 1);
  assert.equal(queued.claim_token, args.claimToken);
  const pass = { outcome: 'pass', containment: 'clear', unresolved: false };
  for (const identity of [{ ...queued, snapshot: 'd'.repeat(40) }, { ...queued, snapshot_tree: 'd'.repeat(40) }, { ...queued, baseline: 'd'.repeat(40) }, { ...queued, claim_token: 'forged' }]) {
    assert.throws(() => store.applyReviewDecision(item.id, identity, { state: 'reviewing' }, pass, { autoReview: true }, 'test'), /stale/);
  }
  const eventsBefore = store.q('SELECT COUNT(*) AS n FROM events WHERE item = ?').get(item.id).n;
  assert.throws(() => store.applyReviewDecision(item.id, queued, { state: 'reviewing' }, pass, { autoReview: true }, 'test'), /not finished/);
  assert.throws(() => store.applyReviewDecision(item.id, queued, { state: 'reviewing' }, { ...pass, outcome: 'validate-advice' }, { autoReview: true }, 'test'), /not finished/);
  assert.equal(store.applyReviewDecision(item.id, queued, { state: 'reviewing' }, { ...pass, outcome: 'deferred' }, { autoReview: true }, 'test').state, 'reviewing');
  assert.equal(store.getItem(item.id).state, 'reviewing');
  assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(queued.id).state, 'queued');
  assert.equal(store.q('SELECT COUNT(*) AS n FROM events WHERE item = ?').get(item.id).n, eventsBefore);
  assert.ok(!JSON.stringify(store.q('SELECT data_json FROM events WHERE item = ?').all(item.id)).includes(args.claimToken));
  assert.throws(() => store.queueReview(item.id, args, 'test'), /in flight/);
  assert.throws(() => store.updateItem(item.id, { priority: 'P1' }, 'test'), /edit it after it stops/);
  assert.equal(store.activeItems().length, 0);
  assert.equal(store.reviewingItems().length, 1);
  store.close();
  const reopened = Store.open(root);
  try {
    assert.equal(reopened.q('SELECT nonce FROM reviews WHERE id = ?').get(queued.id).nonce, queued.nonce);
    reopened.q("UPDATE reviews SET state = 'finished', outcome = 'park-failed' WHERE id = ?").run(queued.id);
    reopened.q('UPDATE items SET run_id = ? WHERE id = ?').run('other-run', item.id);
    assert.throws(() => reopened.applyReviewDecision(item.id, queued, { state: 'reviewing' }, { outcome: 'park-failed', containment: 'clear', unresolved: false }, { autoReview: true }, 'test'), /stale/);
    reopened.q('UPDATE items SET run_id = NULL WHERE id = ?').run(item.id);
    assert.throws(() => reopened.applyReviewDecision(item.id, queued, { state: 'reviewing' }, pass, { autoReview: true }, 'test'), /stale/);
    reopened.applyReviewDecision(item.id, queued, { state: 'reviewing' }, { outcome: 'park-failed', containment: 'clear', unresolved: false }, { autoReview: true }, 'test');
    const parkedBefore = reopened.getItem(item.id);
    const historyBefore = reopened.q('SELECT * FROM reviews WHERE item = ? ORDER BY round').all(item.id);
    assert.throws(() => reopened.applyReviewDecision(item.id, queued, { state: 'parked', action: 'start-review', reviewInFlight: false }, null, { autoReview: true }, 'test'), /stale/);
    assert.throws(() => reopened.transition(item.id, 'reviewing', { actor: 'test' }), /queueReview/);
    assert.deepEqual(reopened.getItem(item.id), parkedBefore);
    assert.deepEqual(reopened.q('SELECT * FROM reviews WHERE item = ? ORDER BY round').all(item.id), historyBefore);
    assert.throws(() => reopened.queueReview(item.id, { ...args, snapshot: 'd'.repeat(40) }, 'test'), /stale/);
    const second = reopened.queueReview(item.id, args, 'test');
    assert.equal(second.round, 2);
    assert.throws(() => reopened.applyReviewDecision(item.id, queued, { state: 'reviewing' }, { outcome: 'pass', containment: 'clear', unresolved: false }, { autoReview: true }, 'test'), /stale/);
    reopened.q("UPDATE reviews SET state = 'finished', outcome = 'validate-advice' WHERE id = ?").run(second.id);
    reopened.applyReviewDecision(item.id, second, { state: 'reviewing' }, { outcome: 'validate-advice', containment: 'clear', unresolved: false }, { autoReview: true }, 'test');
    assert.equal(reopened.getItem(item.id).waiting_for, 'advice');
    reopened.transition(item.id, 'parked', { actor: 'test', parkTag: 'needs-input' });
    assert.equal(reopened.getItem(item.id).waiting_for, null);
    reopened.q("UPDATE items SET failed_reviews=2, improvement_rounds=1, phase='escalated', carry='x' WHERE id=?").run(item.id);
    const reset = requeueItem(reopened, item.id, 'test');
    assert.deepEqual([reset.attempt, reset.failed_reviews, reset.improvement_rounds, reset.phase, reset.carry], [1, 0, 0, 'local', null]);
    assert.equal(reopened.q('SELECT COUNT(*) AS n FROM reviews WHERE item=?').get(item.id).n, 2);
  } finally { reopened.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('review launch and finish are durable, bound and atomic', () => {
  const { root, store, done } = fresh('review-boundaries');
  try {
    const makeReview = () => {
      const item = enqueueLegacyFixture(store, good(), 'test');
      const run = store.startRun(item.id, {}, 'test');
      store.updateRun(run.id, { run_id: `run-${item.id}` });
      store.transition(item.id, 'verifying', { actor: 'test' });
      const review = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: `run-${item.id}`,
        snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: true }, 'test');
      return { item, review };
    };
    const { item, review } = makeReview();
    const other = Store.open(root);
    try {
      assert.equal(store.prepareReview(item.id, review).status, 'preparing');
      assert.equal(other.prepareReview(item.id, review).status, 'stale');
      assert.throws(() => store.deferReview(item.id, review, 'uncertain'), /quota refusal/);
      assert.equal(store.deferReview(item.id, review, 'quota-refused').status, 'deferred');
      assert.equal(other.prepareReview(item.id, review).status, 'preparing');
      assert.equal(store.attachReview(item.id, review, 'rv-1').status, 'running');
      assert.equal(other.attachReview(item.id, review, 'rv-1').status, 'running');
      assert.equal(other.attachReview(item.id, review, 'rv-2').status, 'stale');
      assert.deepEqual(other.recoverReview(item.id, review, 'test'), { status: 'finish', reviewId: 'rv-1' });
      const result = { outcome: 'pass', containment: 'clear', unresolved: false, verdict: 'pass', findings: [] };
      for (const key of ['round', 'attempt', 'snapshot', 'nonce', 'claim_token']) {
        assert.equal(store.finishReview(item.id, { ...review, [key]: 'wrong' }, 'rv-1', result, {}, { autoReview: true }, 'test').status, 'stale');
      }
      assert.equal(store.finishReview(item.id, review, 'wrong', result, {}, { autoReview: true }, 'test').status, 'stale');
      assert.throws(() => store.finishReview(item.id, review, 'rv-1', { ...result, outcome: 'invalid' }, {}, { autoReview: true }, 'test'));
      assert.throws(() => store.finishReview(item.id, review, 'rv-1', result, {}, { autoReview: true }, null), /actor/);
      assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(review.id).state, 'running');
      assert.equal(store.getItem(item.id).state, 'reviewing');
      assert.equal(store.finishReview(item.id, review, 'rv-1', result, { requestedModel: 'requested', identitySource: 'runtime-reported' }, { autoReview: true }, 'test').status, 'finished');
      const saved = store.q('SELECT * FROM reviews WHERE id = ?').get(review.id);
      assert.deepEqual([saved.state, saved.outcome, saved.reviewer_model, saved.reviewer_identity_source, store.getItem(item.id).state],
        ['finished', 'pass', 'requested', 'runtime-reported', 'needs-review']);
    } finally { other.close(); }
    const quota = makeReview();
    store.prepareReview(quota.item.id, quota.review);
    store.attachReview(quota.item.id, quota.review, 'rv-quota');
    const receipt = { id: 'rv-quota', status: 'finished', containment: 'clean', outcome: 'not-launched', admission: 'quota-refused' };
    assert.equal(store.deferFinishedReview(quota.item.id, quota.review, { ...receipt, id: 'other' }, 12345).status, 'stale');
    assert.equal(store.deferFinishedReview(quota.item.id, quota.review, { ...receipt, containment: 'unknown' }, 12345).status, 'stale');
    assert.equal(store.deferFinishedReview(quota.item.id, quota.review, receipt, 12345).status, 'deferred');
    assert.equal(store.kvGet(`review-next:${quota.review.id}`), '12345');
    assert.equal(JSON.parse(store.kvGet(`review-quota-receipt:${quota.review.id}:rv-quota`)).id, 'rv-quota');
    assert.equal(store.q('SELECT review_id FROM reviews WHERE id = ?').get(quota.review.id).review_id, null);
    const identified = makeReview();
    store.prepareReview(identified.item.id, identified.review);
    store.q('UPDATE reviews SET review_id = ? WHERE id = ?').run('rv-recovered', identified.review.id);
    assert.deepEqual(store.recoverReview(identified.item.id, identified.review, 'test'), { status: 'finish', reviewId: 'rv-recovered' });
    assert.equal(store.finishReview(identified.item.id, identified.review, 'rv-recovered',
      { outcome: 'pass', containment: 'clear', unresolved: false }, {}, { autoReview: true }, 'test').status, 'finished');
    assert.equal(store.q('SELECT reviewer_identity_source FROM reviews WHERE id = ?').get(identified.review.id).reviewer_identity_source, 'unknown');
    const lost = makeReview();
    store.prepareReview(lost.item.id, lost.review);
    const reopened = Store.open(root);
    try {
      assert.equal(reopened.recoverReview(lost.item.id, lost.review, 'test').status, 'abandoned');
      assert.equal(reopened.getItem(lost.item.id).park_tag, 'needs-input');
      assert.equal(reopened.prepareReview(lost.item.id, lost.review).status, 'stale');
      assert.equal(reopened.q('SELECT state FROM reviews WHERE id = ?').get(lost.review.id).state, 'abandoned');
    } finally { reopened.close(); }
  } finally { done(); }
});

test('override pass is audited and bound to a safe current finished review', () => {
  const { store, done } = fresh('override-pass');
  try {
    const make = () => {
      const item = enqueueLegacyFixture(store, good(), 'test');
      const run = store.startRun(item.id, {}, 'test');
      store.updateRun(run.id, { run_id: `run-${item.id}` });
      store.transition(item.id, 'verifying', { actor: 'test' });
      const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: `run-${item.id}`, snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'private', autoReview: true }, 'test');
      return { item, row, version: { round: row.round, snapshot: row.snapshot } };
    };
    const a = make();
    assert.equal(overrideOperatorReviewPass(store, a.item.id, a.version, 'reason', 'alice').status, 'stale');
    store.prepareReview(a.item.id, a.row); store.attachReview(a.item.id, a.row, 'rv');
    store.finishReview(a.item.id, a.row, 'rv', { outcome: 'validate-advice', containment: 'clear', unresolved: false }, {}, { autoReview: true }, 'test');
    assert.throws(() => overrideOperatorReviewPass(store, a.item.id, a.version, 'bad\nreason', 'alice'), /one-line/);
    assert.throws(() => overrideOperatorReviewPass(store, a.item.id, a.version, 'x'.repeat(501), 'alice'), /bounded/);
    assert.equal(overrideOperatorReviewPass(store, a.item.id, { ...a.version, round: 2 }, 'reason', 'alice').status, 'stale');
    assert.equal(overrideOperatorReviewPass(store, a.item.id, a.version, '  reviewed manually  ', 'alice').state, 'needs-review');
    assert.equal(overrideOperatorReviewPass(store, a.item.id, a.version, 'reason', 'alice').status, 'stale');
    const event = store.q("SELECT actor, data_json FROM events WHERE item = ? AND kind = 'item-needs-review' ORDER BY seq DESC LIMIT 1").get(a.item.id);
    assert.equal(event.actor, 'alice');
    assert.deepEqual([JSON.parse(event.data_json).reason, JSON.parse(event.data_json).snapshot_sha], ['reviewed manually', a.row.snapshot]);
    const b = make();
    store.prepareReview(b.item.id, b.row); store.attachReview(b.item.id, b.row, 'rv-b');
    store.finishReview(b.item.id, b.row, 'rv-b', { outcome: 'park-breach', containment: 'breached', unresolved: false }, {}, { autoReview: true }, 'test');
    assert.equal(overrideOperatorReviewPass(store, b.item.id, b.version, 'reason', 'alice').status, 'stale');
  } finally { done(); }
});

test('finding validation is complete, atomic and bound to the finished review', () => {
  const { root, store } = fresh('review-validation-binding');
  try {
    const make = () => {
      const item = enqueueLegacyFixture(store, good(), 'test');
      const run = store.startRun(item.id, {}, 'test');
      store.updateRun(run.id, { run_id: `run-${item.id}` });
      store.transition(item.id, 'verifying', { actor: 'test' });
      const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: `run-${item.id}`,
        snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: true }, 'test');
      store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-1');
      store.finishReview(item.id, row, 'rv-1', { outcome: 'validate-findings', containment: 'clear', unresolved: false,
        findings: { blocking: [{ id: 'F1' }], needsValidation: [{ id: 'F2' }] } }, {}, { autoReview: true }, 'test');
      return { item, identity: { ...row, review_id: 'rv-1' } };
    };
    const { item, identity } = make();
    const view = showOperatorReview(store, item.id);
    assert.equal(view.validation.round, 1);
    assert.equal(view.validation.findings.length, 2);
    assert.doesNotMatch(JSON.stringify(view), /claim_token|nonce|"claim"/);
    const version = { round: view.validation.round, snapshot: view.validation.snapshot };
    const answers = [{ id: 'blocking:F1', status: 'refuted', note: 'code differs' },
      { id: 'needs-validation:F2', status: 'refuted', note: 'not reproducible' }];
    assert.equal(validateOperatorReview(store, item.id, { ...version, round: 2 }, answers, 'test').status, 'stale');
    assert.throws(() => validateOperatorReview(store, item.id, version, answers.slice(1), 'test'), /complete findings/);
    assert.equal(store.validateReviewFindings(item.id, { ...identity, snapshot: 'wrong' }, answers, 'test').status, 'stale');
    assert.throws(() => store.validateReviewFindings(item.id, identity, [answers[0], answers[0]], 'test'), /complete findings/);
    assert.equal(store.q('SELECT COUNT(*) AS n FROM validations').get().n, 0);
    assert.equal(validateOperatorReview(store, item.id, version, answers, 'test').state, 'needs-review');
    assert.equal(store.validateReviewFindings(item.id, identity, answers, 'test').status, 'stale');
    assert.equal(store.q('SELECT COUNT(*) AS n FROM validations').get().n, 2);
    const second = make();
    assert.equal(store.validateReviewFindings(second.item.id, second.identity,
      [{ ...answers[0], status: 'confirmed' }, answers[1]], 'test').item.state, 'parked');
    const unbound = make();
    assert.equal(store.validateReviewFindings(unbound.item.id, unbound.identity,
      [{ ...answers[0], status: 'confirmed' }, answers[1]], 'test',
      { identity: unbound.identity, confirmedIds: ['blocking:F2'], tier: 'T1', route: { cli: 'fake', model: 'worker' } }).item.state, 'parked');
    assert.equal(store.kvGet(`correction:${unbound.item.id}`), null);
    const unresolved = make();
    assert.equal(store.validateReviewFindings(unresolved.item.id, unresolved.identity,
      [{ ...answers[0], status: 'confirmed' }, { ...answers[1], status: 'unverifiable' }], 'test',
      { identity: unresolved.identity, confirmedIds: ['blocking:F1'], tier: 'T1', route: { cli: 'fake', model: 'worker' } }).item.state, 'parked');
    assert.equal(store.kvGet(`correction:${unresolved.item.id}`), null);
    const staleDecision = make();
    assert.equal(store.validateReviewFindings(staleDecision.item.id, staleDecision.identity,
      [{ ...answers[0], status: 'confirmed' }, answers[1]], 'test',
      { identity: unbound.identity, confirmedIds: ['blocking:F1'], tier: 'T1', route: { cli: 'fake', model: 'worker' } }).item.state, 'parked');
    assert.equal(store.kvGet(`correction:${staleDecision.item.id}`), null);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('an all-refuted validation keeps the needs-review event bound to the reviewed snapshot', () => {
  const { root, store } = fresh('review-all-refuted-binding');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    const run = store.startRun(item.id, {}, 'test');
    store.updateRun(run.id, { run_id: `run-${item.id}` });
    store.transition(item.id, 'verifying', { actor: 'test' });
    const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: `run-${item.id}`,
      snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: true }, 'test');
    store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-1');
    store.finishReview(item.id, row, 'rv-1', { outcome: 'validate-findings', containment: 'clear', unresolved: false,
      findings: { blocking: [{ id: 'F1' }], needsValidation: [{ id: 'F2' }] } }, {}, { autoReview: true }, 'test');
    const view = showOperatorReview(store, item.id);
    const version = { round: view.validation.round, snapshot: view.validation.snapshot };
    const answers = [{ id: 'blocking:F1', status: 'refuted', note: 'code differs' },
      { id: 'needs-validation:F2', status: 'refuted', note: 'not reproducible' }];
    assert.equal(validateOperatorReview(store, item.id, version, answers, 'test').state, 'needs-review');
    const event = store.q("SELECT run, data_json FROM events WHERE item = ? AND kind = 'item-needs-review' ORDER BY seq DESC LIMIT 1").get(item.id);
    const data = JSON.parse(event.data_json);
    assert.equal(data.run, `run-${item.id}`);
    assert.equal(data.snapshot_sha, 'a'.repeat(40));
    assert.equal(data.snapshot_tree, 'b'.repeat(40));
    assert.equal(data.baseline, 'c'.repeat(40));
    assert.equal(showOperatorReview(store, item.id).start_version.snapshot, 'a'.repeat(40));
    assert.throws(() => acceptItem(store, item.id, 'operator', 'accept', root), /the worktree differs from the reviewed snapshot/);
  } finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('review storage: explicit start requires the current manual snapshot event', () => {
  const { store, done } = fresh('review-manual-start');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    const run = store.startRun(item.id, {}, 'test');
    store.updateRun(run.id, { run_id: 'run-1' });
    store.transition(item.id, 'verifying', { actor: 'test', data: { run: 'run-1' } });
    const args = { attempt: 1, runId: run.id, run: 'run-1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'manual-claim', autoReview: false };
    store.transition(item.id, 'needs-review', { actor: 'test', data: { run: args.run, snapshot_sha: args.snapshot, snapshot_tree: args.tree } });
    assert.equal(store.q("SELECT run FROM events WHERE item = ? AND kind = 'item-needs-review'").get(item.id).run, null);
    assert.throws(() => store.queueReview(item.id, { ...args, tree: 'd'.repeat(40) }, 'test'), /stale/);
    const event = store.q("SELECT seq, data_json FROM events WHERE item = ? AND kind = 'item-needs-review'").get(item.id);
    store.q('UPDATE events SET run = ?, data_json = ? WHERE seq = ?').run('run-1', JSON.stringify({ run: 'other-run', snapshot_sha: args.snapshot, snapshot_tree: args.tree }), event.seq);
    assert.throws(() => store.queueReview(item.id, args, 'test'), /stale/, 'data.run takes precedence over the event column');
    store.q('UPDATE events SET data_json = ? WHERE seq = ?').run(JSON.stringify({ snapshot_sha: args.snapshot, snapshot_tree: args.tree }), event.seq);
    // Legacy events may use the event column when data.run is absent.
    assert.equal(store.queueReview(item.id, args, 'test').snapshot, args.snapshot);
  } finally { done(); }
});

test('review storage: a manual snapshot from an earlier attempt cannot be reused', () => {
  const { store, done } = fresh('review-old-event');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    const first = store.startRun(item.id, {}, 'test');
    store.updateRun(first.id, { run_id: 'run-1' });
    store.transition(item.id, 'verifying', { actor: 'test', data: { run: 'run-1' } });
    const args = { attempt: 1, runId: first.id, run: 'run-1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: false };
    store.transition(item.id, 'needs-review', { actor: 'test', data: { run: args.run, snapshot_sha: args.snapshot, snapshot_tree: args.tree } });
    store.transition(item.id, 'ready', { actor: 'test' });
    const second = store.startRun(item.id, {}, 'test');
    store.updateRun(second.id, { run_id: 'run-1' });
    store.transition(item.id, 'verifying', { actor: 'test' });
    store.transition(item.id, 'needs-review', { actor: 'test' });
    // Simulate an absent current snapshot event; the previous attempt's event is not evidence for this one.
    store.q("DELETE FROM events WHERE item = ? AND kind = 'item-needs-review' AND seq > (SELECT MAX(seq) FROM events WHERE item = ? AND kind = 'item-running')").run(item.id, item.id);
    assert.throws(() => store.queueReview(item.id, { ...args, attempt: second.attempt, runId: second.id }, 'test'), /stale/);
  } finally { done(); }
});

test('review storage: manual start accepts the dispatcher snapshot event', () => {
  const { store, done } = fresh('review-dispatcher-event');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    const run = store.startRun(item.id, {}, 'test');
    store.updateRun(run.id, { run_id: 'run-1' });
    store.transition(item.id, 'verifying', { actor: 'test', data: { run: 'run-1' } });
    const args = { attempt: run.attempt, runId: run.id, run: 'run-1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: false };
    store.transition(item.id, 'needs-review', { actor: 'test', reason: 'checks passed; awaiting review', data: { run: args.run, worktree: null, checks: 1, judgement: 0, snapshot_sha: args.snapshot, snapshot_tree: args.tree } });
    assert.equal(store.q("SELECT run FROM events WHERE item = ? AND kind = 'item-needs-review'").get(item.id).run, null);
    assert.equal(store.getItem(item.id).state, 'needs-review');
    assert.equal(store.queueReview(item.id, args, 'test').snapshot, args.snapshot);
  } finally { done(); }
});

test('review storage: a finished review cannot start another review from needs-review', () => {
  const { store, done } = fresh('review-decision-bypass');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    const run = store.startRun(item.id, {}, 'test');
    store.updateRun(run.id, { run_id: 'run-1' });
    store.transition(item.id, 'verifying', { actor: 'test', patch: { run_id: 'run-1' } });
    const args = { attempt: 1, runId: run.id, run: 'run-1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: true };
    const review = store.queueReview(item.id, args, 'test');
    store.q("UPDATE reviews SET state = 'finished', outcome = 'validate-advice' WHERE id = ?").run(review.id);
    store.applyReviewDecision(item.id, review, { state: 'reviewing' }, { outcome: 'validate-advice', containment: 'clear', unresolved: false }, { autoReview: true }, 'test');
    assert.equal(store.getItem(item.id).waiting_for, 'advice');
    store.applyReviewDecision(item.id, review, { state: 'awaiting-validation', action: 'skip-advice', reviewInFlight: false, waitingFor: 'findings' }, null, { autoReview: true }, 'test');
    assert.equal(store.getItem(item.id).waiting_for, null);
    const before = store.getItem(item.id);
    const history = store.q('SELECT * FROM reviews WHERE item = ? ORDER BY round').all(item.id);
    assert.throws(() => store.applyReviewDecision(item.id, review, { state: 'needs-review', action: 'start-review', reviewInFlight: false }, null, { autoReview: true }, 'test'), /stale/);
    assert.throws(() => store.transition(item.id, 'reviewing', { actor: 'test' }), /queueReview/);
    assert.throws(() => store.transition(item.id, 'parked', { actor: 'test', parkTag: 'needs-input', patch: { state: 'reviewing' } }), /queueReview/);
    assert.deepEqual(store.getItem(item.id), before);
    assert.deepEqual(store.q('SELECT * FROM reviews WHERE item = ? ORDER BY round').all(item.id), history);
  } finally { done(); }
});

test('public advice skip is bound to current advice and refuses stale requests and breaches', () => {
  const { store, done } = fresh('public-skip');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    const run = store.startRun(item.id, {}, 'test');
    store.updateRun(run.id, { run_id: 'run-1' });
    store.transition(item.id, 'verifying', { actor: 'test' });
    const row = store.queueReview(item.id, { attempt: 1, runId: run.id, run: 'run-1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'private', autoReview: true }, 'test');
    store.q("UPDATE reviews SET state = 'finished', outcome = 'validate-advice', containment = 'clear' WHERE id = ?").run(row.id);
    store.applyReviewDecision(item.id, row, { state: 'reviewing' }, { outcome: 'validate-advice', containment: 'clear', unresolved: false }, { autoReview: true }, 'test');
    const version = { round: row.round, snapshot: row.snapshot };
    assert.equal(skipOperatorAdvice(store, item.id, { ...version, round: 2 }, 'alice').status, 'stale');
    assert.equal(readOperatorReviewDiff(store, item.id, { ...version, snapshot: 'bad' }).status, 'stale');
    store.q("UPDATE items SET waiting_for = 'findings' WHERE id = ?").run(item.id);
    assert.equal(skipOperatorAdvice(store, item.id, version, 'alice').status, 'stale');
    store.q("UPDATE items SET waiting_for = 'advice' WHERE id = ?").run(item.id);
    store.q("UPDATE reviews SET containment = 'breached' WHERE id = ?").run(row.id);
    assert.equal(skipOperatorAdvice(store, item.id, version, 'alice').status, 'stale');
    store.q("UPDATE reviews SET containment = 'clear' WHERE id = ?").run(row.id);
    assert.equal(skipOperatorAdvice(store, item.id, version, 'alice').status, 'skipped');
    assert.equal(store.getItem(item.id).state, 'needs-review');
    assert.equal(store.q("SELECT actor FROM events WHERE item = ? AND kind = 'item-needs-review' ORDER BY seq DESC LIMIT 1").get(item.id).actor, 'alice');
    assert.equal(skipOperatorAdvice(store, item.id, version, 'alice').status, 'stale');
  } finally { done(); }
});

test('public snapshot diff reads recorded commits, not later worktree edits', () => {
  const { store, repo, done } = fresh('public-diff');
  try {
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
    git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, 'file.txt'), 'before\n'); git('add', 'file.txt'); git('commit', '-qm', 'before');
    const baseline = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(repo, 'file.txt'), 'recorded\n'); git('add', 'file.txt'); git('commit', '-qm', 'recorded');
    const snapshot = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}');
    fs.writeFileSync(path.join(repo, 'file.txt'), 'unrecorded\n');
    const item = enqueueLegacyFixture(store, good(), 'test'), run = store.startRun(item.id, {}, 'test');
    store.updateRun(run.id, { run_id: 'run-1', worktree: repo });
    store.transition(item.id, 'verifying', { actor: 'test' });
    const row = store.queueReview(item.id, { attempt: 1, runId: run.id, run: 'run-1', snapshot, tree, baseline, claimToken: 'private', autoReview: true }, 'test');
    const result = readOperatorReviewDiff(store, item.id, { round: row.round, snapshot });
    assert.equal(result.status, 'available');
    assert.match(result.diff, /file\.txt\s+\|[^\n]*\n[\s\S]*diff --git[\s\S]*\+recorded/);
    assert.doesNotMatch(result.diff, /unrecorded/);
  } finally { done(); }
});

test('lock: one Foreman per state root, with the holder named, released at once on close', async () => {
  const root = tempDir('lock');
  try {
    const first = await acquireForemanLock(root);
    await assert.rejects(() => acquireForemanLock(root), (/** @type {any} */ e) => e.code === 'foreman-locked' && e.message.includes(`pid ${process.pid}`));
    const holder = await foremanHolder(root);
    assert.equal(holder.pid, process.pid);
    await first.release();
    assert.equal(await foremanHolder(root), null);
    const second = await acquireForemanLock(root);
    await second.release();
    const other = tempDir('lock2');
    const parallel = await acquireForemanLock(other);
    await parallel.release();
    fs.rmSync(other, { recursive: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cli and mcp: register a project, enqueue by file and by tool, and see a refusal with every problem', async () => {
  const root = tempDir('cli');
  const env = { ...process.env, ORCH_STATE_ROOT: path.join(root, 'state') };
  try {
    const repo = gitRepo(path.join(root, 'repo'));
    const project = await orch(['foreman', 'project', 'add', '--id', 'alpha', '--repo', repo, '--json'], env);
    assert.equal(project.code, 0, project.stdout + project.stderr);
    const relative = await orch(['foreman', 'project', 'add', '--id', 'rel', '--repo', 'repo'], env);
    assert.notEqual(relative.code, 0, 'a relative repo path is refused');
    const file = path.join(root, 'item.json');
    fs.writeFileSync(file, JSON.stringify(good({ task: fixtureTask() })));
    const added = await orch(['enqueue', '--file', file, '--json', '--by', 'claude'], env);
    assert.equal(added.code, 0, added.stdout + added.stderr);
    assert.equal(JSON.parse(added.stdout).id, 'alpha-0001');
    const bad = await orch(['enqueue', '--item', JSON.stringify(good({ acceptance: [] })), '--json'], env);
    assert.equal(bad.code, 2);
    assert.match(JSON.parse(bad.stdout).errors.join('\n'), /acceptance/);
    const listed = JSON.parse((await orch(['foreman', 'items', '--json'], env)).stdout);
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0].state, 'ready');

    const fromTool = await callTool('enqueue', { item: JSON.stringify(good({ title: 'via mcp', task: fixtureTask() })), by: 'claude-mcp' }, { stateRoot: path.join(root, 'state') });
    assert.notEqual(fromTool.isError, true, JSON.stringify(fromTool));
    const status = await callTool('foreman_status', {}, { stateRoot: path.join(root, 'state') });
    assert.match(JSON.stringify(status), /ready/);
    const store = Store.open(path.join(root, 'state'));
    assert.equal(store.getItem('alpha-0002').title, 'via mcp');
    assert.equal(store.events({ item: 'alpha-0002' })[0].actor, 'claude-mcp');
    store.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('requeue and park out of reviewing abandon leftover review rows so queueReview cannot deadlock', () => {
  const { store, done } = fresh('requeue-abandons-reviews');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    const run = store.startRun(item.id, {}, 'test');
    store.updateRun(run.id, { run_id: 'run-1' });
    store.transition(item.id, 'verifying', { actor: 'test' });
    const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'run-1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: true }, 'test');
    assert.equal(store.getItem(item.id).state, 'reviewing');
    assert.equal(row.state, 'queued');
    requeueItem(store, item.id, 'test', 'manual requeue');
    assert.equal(store.getItem(item.id).state, 'ready');
    assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'abandoned');
    // The abandoned row no longer blocks a fresh review for the next attempt.
    const run2 = store.startRun(item.id, {}, 'test');
    store.updateRun(run2.id, { run_id: 'run-2' });
    store.transition(item.id, 'verifying', { actor: 'test' });
    const row2 = store.queueReview(item.id, { attempt: run2.attempt, runId: run2.id, run: 'run-2', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim2', autoReview: true }, 'test');
    assert.equal(row2.round, 2);
    assert.equal(store.getItem(item.id).state, 'reviewing');
    parkItem(store, item.id, 'operator parked it', 'test', 'needs-input');
    assert.equal(store.getItem(item.id).state, 'parked');
    assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row2.id).state, 'abandoned');
  } finally { done(); }
});

test('park out of reviewing records a cancel request for a live reviewer and a late finish stays stale', () => {
  const { store, done } = fresh('park-records-review-cancel');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    const run = store.startRun(item.id, {}, 'test');
    store.updateRun(run.id, { run_id: 'run-1' });
    store.transition(item.id, 'verifying', { actor: 'test' });
    const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'run-1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: true }, 'test');
    store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-1');
    assert.equal(store.getItem(item.id).state, 'reviewing');
    parkItem(store, item.id, 'operator parked it', 'test', 'needs-input');
    assert.equal(store.getItem(item.id).state, 'parked');
    assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'abandoned');
    assert.deepEqual(JSON.parse(store.kvGet(`review-cancel:${row.id}`)), { reviewId: 'rv-1', claimToken: 'claim' });
    // A late finishReview for the abandoned review cannot overwrite the parked state.
    assert.equal(store.finishReview(item.id, row, 'rv-1', { outcome: 'pass', containment: 'clear', unresolved: false, verdict: 'pass' }, {}, { autoReview: true }, 'test').status, 'stale');
    assert.equal(store.getItem(item.id).state, 'parked');
    assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'abandoned');
    // A queued review with no live session leaves no cancel request behind.
    const item2 = enqueueLegacyFixture(store, good(), 'test');
    const run2 = store.startRun(item2.id, {}, 'test');
    store.updateRun(run2.id, { run_id: 'run-2' });
    store.transition(item2.id, 'verifying', { actor: 'test' });
    const row2 = store.queueReview(item2.id, { attempt: run2.attempt, runId: run2.id, run: 'run-2', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim2', autoReview: true }, 'test');
    parkItem(store, item2.id, 'operator parked it', 'test', 'needs-input');
    assert.equal(store.kvGet(`review-cancel:${row2.id}`), null);
  } finally { done(); }
});

test('requeue out of reviewing records a cancel request for a live reviewer and a late finish stays stale', () => {
  const { store, done } = fresh('requeue-records-review-cancel');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    const run = store.startRun(item.id, {}, 'test');
    store.updateRun(run.id, { run_id: 'run-1' });
    store.transition(item.id, 'verifying', { actor: 'test' });
    const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'run-1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: true }, 'test');
    store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-1');
    assert.equal(store.getItem(item.id).state, 'reviewing');
    requeueItem(store, item.id, 'test', 'manual requeue');
    assert.equal(store.getItem(item.id).state, 'ready');
    assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'abandoned');
    assert.deepEqual(JSON.parse(store.kvGet(`review-cancel:${row.id}`)), { reviewId: 'rv-1', claimToken: 'claim' });
    // A late finishReview for the abandoned review cannot overwrite the ready state.
    assert.equal(store.finishReview(item.id, row, 'rv-1', { outcome: 'pass', containment: 'clear', unresolved: false, verdict: 'pass' }, {}, { autoReview: true }, 'test').status, 'stale');
    assert.equal(store.getItem(item.id).state, 'ready');
    assert.equal(store.q('SELECT state FROM reviews WHERE id = ?').get(row.id).state, 'abandoned');
    // A queued review with no live session leaves no cancel request behind.
    const item2 = enqueueLegacyFixture(store, good(), 'test');
    const run2 = store.startRun(item2.id, {}, 'test');
    store.updateRun(run2.id, { run_id: 'run-2' });
    store.transition(item2.id, 'verifying', { actor: 'test' });
    const row2 = store.queueReview(item2.id, { attempt: run2.attempt, runId: run2.id, run: 'run-2', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim2', autoReview: true }, 'test');
    requeueItem(store, item2.id, 'test', 'manual requeue');
    assert.equal(store.kvGet(`review-cancel:${row2.id}`), null);
  } finally { done(); }
});

for (const giveUpReview of [null, 'rv-older', 'rv-1']) {
  test(`requeue with ${giveUpReview ?? 'no'} give-up event warns only for the latest review`, () => {
    const { store, done } = fresh('requeue-review-give-up');
    try {
      const item = enqueueLegacyFixture(store, good(), 'test');
      const run = store.startRun(item.id, {}, 'test');
      store.updateRun(run.id, { run_id: 'run-1' });
      store.transition(item.id, 'verifying', { actor: 'test' });
      const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'run-1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: true }, 'test');
      store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-1');
      parkItem(store, item.id, 'review needs attention', 'foreman', 'needs-input');
      if (giveUpReview) {
        store.kvDelete(`review-cancel:${row.id}`);
        store.event('review-cancel-gave-up', {
          item: item.id, run: 'run-1', actor: 'foreman',
          data: { review: giveUpReview, reviewRun: 'reviewer-1', failures: 5 },
        });
      }

      const result = requeueItem(store, item.id, 'operator');
      const stored = store.getItem(item.id);
      assert.equal(stored.state, 'ready');
      const warnings = store.events({ item: item.id }).filter(e => e.kind === 'requeue-orphan-reviewer-warning');
      if (giveUpReview === 'rv-1') {
        assert.deepEqual(result, {
          ...stored, warning: 'The reviewer of the previous attempt could not be cancelled and may still be running. Cancel its run by hand.',
        });
        assert.equal(warnings.length, 1);
        const [event] = warnings;
        assert.deepEqual({ item: event.item, actor: event.actor, data: event.data }, {
          item: item.id, actor: 'operator', data: { review: 'rv-1', reviewRun: 'reviewer-1' },
        });
        assert.deepEqual(JSON.parse(store.kvGet(`manual-requeue-claim:${item.id}`)), { attempt: row.attempt, token: 'claim' });
      } else {
        assert.deepEqual(result, stored);
        assert.equal(warnings.length, 0);
      }
    } finally { done(); }
  });
}

for (const reviewRun of ['repair-1', null]) {
  test(`requeue warns about the blocking format repair ${reviewRun ?? 'without a run id'}`, () => {
    const { store, done } = fresh('requeue-repair-give-up');
    try {
      const item = enqueueLegacyFixture(store, good(), 'test');
      const run = store.startRun(item.id, {}, 'test');
      store.updateRun(run.id, { run_id: 'run-1' });
      store.transition(item.id, 'verifying', { actor: 'test' });
      const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'run-1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: true }, 'test');
      store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-1');
      parkItem(store, item.id, 'review needs attention', 'foreman', 'needs-input');
      store.event('review-cancel-gave-up', {
        item: item.id, run: 'run-1', actor: 'foreman',
        data: { review: 'rv-1', reviewRun, failures: 5, blockedBy: 'format-repair' },
      });
      const result = requeueItem(store, item.id, 'operator');
      assert.equal(result.warning, `The format repair run ${reviewRun ?? 'run'} of the previous attempt could not be cancelled and may still be running. Cancel it by hand.`);
      const warnings = store.events({ item: item.id }).filter(e => e.kind === 'requeue-orphan-reviewer-warning');
      assert.equal(warnings.length, 1);
      assert.deepEqual(warnings[0].data, { review: 'rv-1', reviewRun, blockedBy: 'format-repair' });
    } finally { done(); }
  });
}

test('requeue after a newer attempt does not warn for an older attempt reviewer', () => {
  const { store, done } = fresh('requeue-older-attempt-give-up');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    const run = store.startRun(item.id, {}, 'test');
    store.updateRun(run.id, { run_id: 'run-1' });
    store.transition(item.id, 'verifying', { actor: 'test' });
    const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'run-1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: true }, 'test');
    store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-1');
    parkItem(store, item.id, 'review needs attention', 'foreman', 'needs-input');
    store.kvDelete(`review-cancel:${row.id}`);
    requeueItem(store, item.id, 'operator');
    const run2 = store.startRun(item.id, {}, 'test');
    store.updateRun(run2.id, { run_id: 'run-2' });
    store.event('review-cancel-gave-up', {
      item: item.id, run: 'run-1', actor: 'foreman',
      data: { review: 'rv-1', reviewRun: 'reviewer-1', failures: 5 },
    });

    const result = requeueItem(store, item.id, 'operator');
    const stored = store.getItem(item.id);
    assert.equal(stored.state, 'ready');
    assert.equal(stored.attempt, run2.attempt);
    assert.deepEqual(result, stored);
    assert.equal(store.events({ item: item.id }).filter(e => e.kind === 'requeue-orphan-reviewer-warning').length, 0);
  } finally { done(); }
});

for (const cancelled of [false, true, null]) {
  test(`requeue after a claim-changed cancel (${cancelled ?? 'null'}) warns only when the cancel failed`, () => {
    const { store, done } = fresh('requeue-claim-changed-warning');
    try {
      const item = enqueueLegacyFixture(store, good(), 'test');
      const run = store.startRun(item.id, {}, 'test');
      store.updateRun(run.id, { run_id: 'run-1' });
      store.transition(item.id, 'verifying', { actor: 'test' });
      const row = store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: 'run-1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: true }, 'test');
      store.prepareReview(item.id, row); store.attachReview(item.id, row, 'rv-1');
      parkItem(store, item.id, 'review needs attention', 'foreman', 'needs-input');
      store.kvDelete(`review-cancel:${row.id}`);
      store.event('review-cancel-claim-changed', {
        item: item.id, run: 'run-1', actor: 'foreman',
        data: { review: 'rv-1', reviewRun: 'reviewer-1', cancelled },
      });

      const result = requeueItem(store, item.id, 'operator');
      const stored = store.getItem(item.id);
      assert.equal(stored.state, 'ready');
      const warnings = store.events({ item: item.id }).filter(e => e.kind === 'requeue-orphan-reviewer-warning');
      if (cancelled === false) {
        assert.deepEqual(result, {
          ...stored, warning: 'The reviewer of the previous attempt could not be cancelled and may still be running. Cancel its run by hand.',
        });
        assert.equal(warnings.length, 1);
        const [event] = warnings;
        assert.deepEqual({ item: event.item, actor: event.actor, data: event.data }, {
          item: item.id, actor: 'operator', data: { review: 'rv-1', reviewRun: 'reviewer-1' },
        });
      } else {
        assert.deepEqual(result, stored);
        assert.equal(warnings.length, 0);
      }
    } finally { done(); }
  });
}

test('cross-review defect matching follows a renumbered finding and never aliases a new defect at F1', () => {
  const prior = [{ id: 'F1', kind: 'defect', path: 'test/parser.test.mjs', line: 1, category: 'off-spec done', claim: 'Output is wrong' }];
  // The same defect renumbered by the next reviewer still matches.
  assert.equal(matchPriorFinding(prior, { id: 'F2', kind: 'defect', path: 'test/parser.test.mjs', line: 1, category: 'off-spec done', claim: 'Output is wrong' })?.id, 'F1');
  // Whitespace and case in the claim do not break the match.
  assert.equal(matchPriorFinding(prior, { id: 'F2', kind: 'defect', path: 'test/parser.test.mjs', line: 1, category: 'Off-Spec Done', claim: '  output   is wrong ' })?.id, 'F1');
  // A genuinely new defect that happens to be labelled F1 on the same file does not alias the old one.
  assert.equal(matchPriorFinding(prior, { id: 'F1', kind: 'defect', path: 'test/parser.test.mjs', line: 1, category: 'off-spec done', claim: 'A different fault' }), null);
  // A defect in another file never matches, even with the same wording.
  assert.equal(matchPriorFinding(prior, { id: 'F2', kind: 'defect', path: 'test/other.test.mjs', line: 1, category: 'off-spec done', claim: 'Output is wrong' }), null);
  // An ambiguous fingerprint (the same defect recorded twice) matches nothing rather than guessing.
  assert.equal(matchPriorFinding([...prior, { ...prior[0] }], { id: 'F2', kind: 'defect', path: 'test/parser.test.mjs', line: 1, category: 'off-spec done', claim: 'Output is wrong' }), null);
  // Legacy evidence without a claim keeps the reviewer-local id match.
  assert.equal(matchPriorFinding([{ id: 'F1', kind: 'defect', path: 'test/parser.test.mjs', line: 1 }], { id: 'F1', kind: 'defect', path: 'test/parser.test.mjs', line: 1, claim: 'Output is wrong' })?.id, 'F1');
  assert.equal(matchPriorFinding(prior, { id: 'F2', kind: 'defect', path: 'test/parser.test.mjs', line: 1, category: 'off-spec done' }), null);
  assert.equal(matchPriorFinding(null, { id: 'F1', path: 'test/parser.test.mjs', claim: 'Output is wrong' }), null);
});

test('cross-review defect matching searches other IDs when F1 collides', () => {
  const first = { id: 'F1', kind: 'defect', path: 'foo.mjs', line: 10, category: 'off-spec done', claim: 'Defect A' };
  const second = { ...first, id: 'F2', line: 50, claim: 'Defect B' };
  const renumbered = { ...second, id: 'F1' };
  assert.equal(matchPriorFinding([first, second], renumbered), second);
  assert.equal(matchPriorFinding([first, second, { ...second, id: 'F3' }], renumbered), null);
});

test('advice skip refuses an assessment with no actionable items or an unperformed revert', () => {
  const { store, done } = fresh('public-skip-assessment');
  try {
    const item = enqueueLegacyFixture(store, good(), 'test');
    const run = store.startRun(item.id, {}, 'test');
    store.updateRun(run.id, { run_id: 'run-1' });
    store.transition(item.id, 'verifying', { actor: 'test' });
    const row = store.queueReview(item.id, { attempt: 1, runId: run.id, run: 'run-1', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'private', autoReview: true }, 'test');
    store.q("UPDATE reviews SET state = 'finished', outcome = 'validate-advice', containment = 'clear' WHERE id = ?").run(row.id);
    store.applyReviewDecision(item.id, row, { state: 'reviewing' }, { outcome: 'validate-advice', containment: 'clear', unresolved: false }, { autoReview: true }, 'test');
    const version = { round: row.round, snapshot: row.snapshot };
    const episode = { improvements: [{ id: 'I1', kind: 'improvement', path: 'test/parser.test.mjs' }], history: [] };
    store.kvSet('advice-episode:7', JSON.stringify(episode));
    store.kvSet(`advice-assessment:${row.id}`, JSON.stringify({ episodeId: 7, responses: { responses: { I1: { status: 'APPLIED' } } } }));
    // No recorded decision for this review: the assessment outcome is unknown.
    assert.equal(skipOperatorAdvice(store, item.id, version, 'alice').status, 'stale');
    episode.history.push({ reviewId: row.id, decision: { retained: [{ id: 'I1', verdict: 'kept' }], rejected: [], actionable: [] } });
    store.kvSet('advice-episode:7', JSON.stringify(episode));
    assert.equal(skipOperatorAdvice(store, item.id, version, 'alice').status, 'stale');
    episode.history[0].decision = { retained: [], rejected: [{ id: 'I1', verdict: 'revert' }], actionable: [] };
    store.kvSet('advice-episode:7', JSON.stringify(episode));
    assert.equal(skipOperatorAdvice(store, item.id, version, 'alice').status, 'stale');
    episode.history[0].decision = { retained: [], rejected: [], actionable: [{ id: 'I1', verdict: 'revise', reason: 'r', evidence: 'e' }] };
    store.kvSet('advice-episode:7', JSON.stringify(episode));
    assert.equal(skipOperatorAdvice(store, item.id, version, 'alice').status, 'skipped');
  } finally { done(); }
});
