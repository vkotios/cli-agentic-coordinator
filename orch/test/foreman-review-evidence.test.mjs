import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { collectReviewEvidence } from '../src/foreman/review-evidence.mjs';
import { parseReviewReport } from '../src/foreman/review-report.mjs';
import { Store } from '../src/foreman/store.mjs';
import { addProject, requeueItem } from '../src/foreman/api.mjs';
import { enqueueLegacyFixture } from './foreman-fixtures.mjs';

test('evidence comes from the recorded snapshot and literal cited files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-review-evidence-'));
  let store;
  t.after(() => { store?.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  git('init'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'base'), 'base\n'); git('add', '--', 'base'); git('commit', '-m', 'base');
  const baseline = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, '[literal].txt'), 'one\r\ntwo');
  fs.writeFileSync(path.join(dir, 'other.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, 'check'), 'literal\n');
  fs.writeFileSync(path.join(dir, ' other.txt'), 'different\nline\n');
  fs.writeFileSync(path.join(dir, 'binary'), Buffer.from([1, 0, 2]));
  fs.mkdirSync(path.join(dir, 'folder')); fs.writeFileSync(path.join(dir, 'folder', 'file'), 'x');
  git('add', '--all');
  const linkBlob = git('hash-object', '-w', 'other.txt');
  git('update-index', '--add', '--cacheinfo', `120000,${linkBlob},link`);
  git('commit', '-m', 'snapshot');
  const snapshot = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}');
  fs.writeFileSync(path.join(dir, '[literal].txt'), 'live\n');
  const item = { id: 'i', state: 'reviewing', attempt: 1, run_id: 'r', spec: { acceptance: [
    { kind: 'command', argv: ['node', 'check'] }, { kind: 'validator', argv: ['validate'] }] } };
  const run = { item: 'i', id: 5, run_id: 'r', attempt: 1, worktree: dir };
  const review = { item: 'i', state: 'running', review_id: 'rv', attempt: 1, run_id: 'r', run_row_id: 5, round: 1, baseline, snapshot, snapshot_tree: tree, nonce: 'n' };
  const event = (seq, kind, data) => ({ seq, kind, item: 'i', run: 'r', data_json: JSON.stringify(data) });
  const events = [event(1, 'launched', { attempt: 1 }), event(2, 'acceptance', { results: [
    { index: 1, kind: 'command', status: 'pass', exit_code: 0 }, { index: 2, kind: 'validator', status: 'pass', exit_code: 0 }] }),
  event(3, 'item-reviewing', { attempt: 1, round: 1, nonce: 'n', snapshot_sha: snapshot, snapshot_tree: tree })];
  const report = (reasons) => `\`\`\`orch-review\n${JSON.stringify({ nonce: 'n', findings: [], coverage: ['reviewed'], limitations: [], rubrics: reasons.map((reason, index) => ({ index, met: 'met', reason })) })}\n\`\`\``;
  const input = { item, run, review, events, ignoreCase: false, message: report(['[literal].txt:2', 'other.txt:1']) };
  const evidence = collectReviewEvidence(input);
  assert.equal(evidence.usable, true);
  assert.deepEqual(evidence.verifiedFiles, [{ path: '[literal].txt', lineCount: 2 }, { path: 'other.txt', lineCount: 1 }]);
  assert.deepEqual(evidence.successfulCheckIds, ['1', '2']);
  assert.ok(evidence.changedPaths.includes('[literal].txt'));
  assert.equal(parseReviewReport(input.message, { ...evidence, nonce: 'n', allowlist: [], handoff: '', rubricCount: 2, ignoreCase: false }).verdict, 'pass');
  const equivalent = { ...input, message: report(['other.txt:1', './other.txt:1']) };
  const equivalentEvidence = collectReviewEvidence(equivalent);
  assert.deepEqual(equivalentEvidence.verifiedFiles, [{ path: 'other.txt', lineCount: 1 }]);
  assert.equal(parseReviewReport(equivalent.message, { ...equivalentEvidence, nonce: 'n', allowlist: [], handoff: '', rubricCount: 2, ignoreCase: false }).verdict, 'pass');
  const nonFiles = collectReviewEvidence({ ...input, message: report(['check:1', 'node check exit: 0', './check:1']) });
  assert.deepEqual(nonFiles.verifiedFiles, [{ path: 'check', lineCount: 1 }]);
  assert.deepEqual(nonFiles.unknown, []);
  const bad = collectReviewEvidence({ ...input, message: report(['binary:1', 'folder:1', 'link:1', 'missing:1', ' other.txt:1', 'other.txt :1']) });
  assert.deepEqual(bad.verifiedFiles, []); assert.equal(bad.unknown.length, 6);
  const later = collectReviewEvidence({ ...input, message: `${input.message}\n\`\`\`orch-review\n{` });
  assert.deepEqual(later.verifiedFiles, []);
  const stale = collectReviewEvidence({ ...input, review: { ...review, snapshot_tree: baseline } });
  assert.equal(stale.usable, false); assert.deepEqual(stale.successfulCheckIds, []); assert.ok(stale.unknown.length);
  const missing = collectReviewEvidence({ ...input, events: [events[0], events[2]] });
  assert.deepEqual(missing.acceptanceResults, []); assert.ok(missing.unknown.includes('acceptance results'));
  assert.equal(missing.usable, true);
  for (const altered of [
    { ...input, item: { ...item, state: 'parked' } },
    ...['queued', 'deferred', 'finished', 'abandoned'].map((state) => ({ ...input, review: { ...review, state } })),
    { ...input, review: { ...review, state: 'preparing', review_id: null } },
    { ...input, item: { ...item, run_id: 'wrong' } },
    { ...input, events: [events[2], events[0], events[1]].map((e, i) => ({ ...e, seq: i + 1 })) },
    { ...input, events: [events[0], events[1], { ...events[2], kind: 'forged' }] },
    { ...input, events: [events[0], events[1], event(3, 'item-reviewing', { attempt: 1, round: 1, nonce: 'old', snapshot_sha: snapshot, snapshot_tree: tree })] },
    { ...input, run: { ...run, worktree: path.join(dir, 'missing') } },
  ]) {
    const result = collectReviewEvidence(altered);
    assert.equal(result.usable, false);
    for (const key of ['changedPaths', 'successfulCheckIds', 'acceptanceResults', 'verifiedFiles']) assert.deepEqual(result[key], []);
  }

  store = Store.open(path.join(dir, 'state'));
  addProject(store, { id: 'alpha', repo: dir }, 'test');
  const persistedItem = enqueueLegacyFixture(store, { project: 'alpha', title: 'Review evidence', handoff: 'Inspect changes', allowlist: ['other.txt'],
    acceptance: [{ kind: 'command', argv: ['node', 'check'] }] }, 'test');
  const started = store.startRun(persistedItem.id, {}, 'test');
  store.updateRun(started.id, { run_id: 'worker-1', worktree: dir, state: 'running' });
  store.event('launched', { item: persistedItem.id, run: 'worker-1', actor: 'test', data: { attempt: started.attempt } });
  store.transition(persistedItem.id, 'verifying', { actor: 'test' });
  store.event('acceptance', { item: persistedItem.id, run: 'worker-1', actor: 'test', data: { results: [{ index: 1, kind: 'command', status: 'pass', exit_code: 0 }] } });
  store.transition(persistedItem.id, 'needs-review', { actor: 'test', data: { run: 'worker-1', snapshot_sha: snapshot, snapshot_tree: tree } });
  const queued = store.queueReview(persistedItem.id, { attempt: started.attempt, runId: started.id, run: 'worker-1', snapshot, tree, baseline, claimToken: 'claim', autoReview: true }, 'test');
  assert.equal(store.prepareReview(persistedItem.id, queued).status, 'preparing');
  assert.equal(store.attachReview(persistedItem.id, queued, 'review-1').status, 'running');
  const activeReview = store.q('SELECT * FROM reviews WHERE id = ?').get(queued.id);
  const persisted = { item: store.getItem(persistedItem.id), run: store.currentRun(persistedItem.id), review: queued,
    events: store.events({ item: persistedItem.id }), message: '', ignoreCase: false };
  persisted.review = activeReview;
  assert.equal(persisted.item.run_id, null);
  assert.equal(persisted.events.find((e) => e.kind === 'item-needs-review').run, null);
  assert.equal(persisted.events.find((e) => e.kind === 'item-reviewing').run, null);
  const actual = collectReviewEvidence(persisted);
  assert.equal(actual.usable, true); assert.deepEqual(actual.successfulCheckIds, ['1']);
  assert.ok(actual.changedPaths.includes('other.txt'));
  const empty = collectReviewEvidence({ ...persisted, review: { ...activeReview, baseline: snapshot } });
  assert.equal(empty.usable, true); assert.deepEqual(empty.changedPaths, []);
  assert.equal(collectReviewEvidence({ ...persisted, review: { ...activeReview, state: 'preparing' } }).usable, true);
  assert.equal(store.finishReview(persistedItem.id, queued, 'review-1',
    { outcome: 'park-failed', containment: 'clear', unresolved: false }, {}, { autoReview: true }, 'test').status, 'finished');
  const assertStale = () => {
    const result = collectReviewEvidence({ ...persisted, item: store.getItem(persistedItem.id), events: store.events({ item: persistedItem.id }) });
    assert.equal(result.usable, false);
    for (const key of ['changedPaths', 'successfulCheckIds', 'acceptanceResults', 'verifiedFiles']) assert.deepEqual(result[key], []);
  };
  assertStale();
  assert.equal(requeueItem(store, persistedItem.id, 'test').attempt, started.attempt);
  assertStale();
});
