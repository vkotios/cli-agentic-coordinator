// Phase 2b Slice P2B-S1: Read-only owner attention derivation, model-free daily digest, and CLI wiring.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { TEST_ROOT, orch } from './helpers.mjs';
import { Store } from '../src/foreman/store.mjs';
import { acquireForemanLock } from '../src/foreman/lock.mjs';
import { addProject, parkItem, requeueItem, acceptItem, answerCheck } from '../src/foreman/api.mjs';
import { enqueueLegacyFixture, fixtureTask } from './foreman-fixtures.mjs';
import {
  deriveAttention,
  formatAttentionText,
  sanitizeUntrustedText,
  ATTENTION_REASONS,
  ATTENTION_ACTIONS,
} from '../src/foreman/attention.mjs';
import { buildDigest, formatDigestText, parseDurationMs } from '../src/foreman/digest.mjs';
import { OrchError } from '../src/errors.mjs';

function fresh(name) {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  const root = fs.mkdtempSync(path.join(TEST_ROOT, `attention-${name}-`));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const store = Store.open(root);
  addProject(store, { id: 'alpha', repo }, 'test');
  store.ensureGoal('alpha', 'g1', 'test');
  store.setGoalStatus('alpha', 'g1', 'approved', 'test');
  return { root, repo, store };
}

function makeItem(store, title, overrides = {}) {
  return enqueueLegacyFixture(
    store,
    {
      project: 'alpha',
      title,
      goal_ref: 'g1',
      allowlist: ['src/a.mjs'],
      acceptance: [{ kind: 'command', argv: ['node', '--version'] }],
      handoff: 'Implement slice.',
      task: fixtureTask('S'),
      ...overrides,
    },
    'test',
  );
}

test('deriveAttention covers all owner-waiting sources oldest first and clears entries on resolution', async () => {
  const { root, store } = fresh('derive');
  let lock = null;
  try {
    const parked = makeItem(store, 'Parked task');
    const awaiting = makeItem(store, 'Awaiting validation task');
    const needsRev = makeItem(store, 'Needs review task');
    const checking = makeItem(store, 'Running check task');
    const deferred = makeItem(store, 'Deferred review task');

    parkItem(store, parked.id, 'waiting on operator decision', 'test', 'needs-input');

    const rAwait = store.startRun(awaiting.id, { cli: 'fake', model: 'm1' }, 'test');
    store.updateRun(rAwait.id, { run_id: 'run-await' });
    store.transition(awaiting.id, 'verifying', { actor: 'test' });
    store.transition(awaiting.id, 'awaiting-validation', { actor: 'test', patch: { waiting_for: 'findings' } });

    const rNeeds = store.startRun(needsRev.id, { cli: 'fake', model: 'm1' }, 'test');
    store.updateRun(rNeeds.id, { run_id: 'run-needs' });
    store.transition(needsRev.id, 'verifying', { actor: 'test' });
    store.transition(needsRev.id, 'needs-review', { actor: 'test' });

    const rCheck = store.startRun(checking.id, { cli: 'fake', model: 'm1' }, 'test');
    store.updateRun(rCheck.id, { run_id: 'run-check' });
    const checkId = store.addCheck({ item: checking.id, run: 'run-check', tier: 2, status: 'pending', reason: 'slow' });

    const rDef = store.startRun(deferred.id, { cli: 'fake', model: 'm1' }, 'test');
    store.updateRun(rDef.id, { run_id: 'run-def' });
    store.transition(deferred.id, 'verifying', { actor: 'test' });
    const revRow = store.queueReview(
      deferred.id,
      {
        attempt: rDef.attempt,
        runId: rDef.id,
        run: 'run-def',
        snapshot: 'a'.repeat(40),
        tree: 'b'.repeat(40),
        baseline: 'c'.repeat(40),
        claimToken: 'tok-1',
        autoReview: true,
      },
      'test',
    );
    store.prepareReview(deferred.id, revRow);
    store.deferReview(deferred.id, revRow, 'quota-refused', Date.now() + 3_600_000);
    store.kvSet(`review-defer-reason:${revRow.id}`, 'daily-cap');

    // Pin deterministic timestamps so sort order is strictly tested oldest-first.
    store.q('UPDATE events SET at = ? WHERE item = ? AND kind = ?').run('2026-12-01T08:00:00.000Z', parked.id, 'item-parked');
    store.q('UPDATE events SET at = ? WHERE item = ? AND kind = ?').run('2026-12-01T09:00:00.000Z', awaiting.id, 'item-awaiting-validation');
    store.q('UPDATE events SET at = ? WHERE item = ? AND kind = ?').run('2026-12-01T10:00:00.000Z', needsRev.id, 'item-needs-review');
    store.q('UPDATE checks SET at = ? WHERE id = ?').run('2026-12-01T11:00:00.000Z', checkId);
    store.q('UPDATE reviews SET started_at = ? WHERE id = ?').run('2026-12-01T12:00:00.000Z', revRow.id);

    // Unexpected Foreman stop (foreman-started at 07:00 without foreman-stopped, and lock absent).
    const startSeq = store.event('foreman-started', { actor: 'foreman', data: { pid: 99999 } });
    store.q('UPDATE events SET at = ? WHERE seq = ?').run('2026-12-01T07:00:00.000Z', startSeq);

    const list = await deriveAttention(store, { stateRoot: root, guiUrl: 'http://127.0.0.1:7842' });
    assert.equal(list.length, 6);
    assert.deepEqual(
      list.map((e) => ({ id: e.id, item: e.item, reason: e.reason, action: e.action, since: e.since })),
      [
        {
          id: 'foreman',
          item: null,
          reason: 'foreman-stopped-unexpectedly',
          action: 'restart-foreman',
          since: '2026-12-01T07:00:00.000Z',
        },
        {
          id: parked.id,
          item: parked.id,
          reason: 'parked:needs-input',
          action: 'requeue',
          since: '2026-12-01T08:00:00.000Z',
        },
        {
          id: awaiting.id,
          item: awaiting.id,
          reason: 'awaiting-validation:findings',
          action: 'validate-findings',
          since: '2026-12-01T09:00:00.000Z',
        },
        {
          id: needsRev.id,
          item: needsRev.id,
          reason: 'needs-review',
          action: 'accept',
          since: '2026-12-01T10:00:00.000Z',
        },
        {
          id: `check:${checkId}`,
          item: checking.id,
          reason: 'pending-check',
          action: 'answer-check',
          since: '2026-12-01T11:00:00.000Z',
        },
        {
          id: `review:${revRow.id}`,
          item: deferred.id,
          reason: 'review-deferred:daily-cap',
          action: 'wait-or-reroute',
          since: '2026-12-01T12:00:00.000Z',
        },
      ],
    );
    assert.equal(list[0].guiUrl, 'http://127.0.0.1:7842/');
    assert.equal(list[1].guiUrl, `http://127.0.0.1:7842/#item=${parked.id}`);
    for (const entry of list) {
      assert.equal(ATTENTION_REASONS.includes(entry.reason), true, `unexpected reason ${entry.reason}`);
      assert.equal(ATTENTION_ACTIONS.includes(entry.action), true, `unexpected action ${entry.action}`);
    }

    // While the Foreman lock is held, unexpected-stop must NOT appear.
    lock = await acquireForemanLock(root);
    const withLock = await deriveAttention(store, { stateRoot: root });
    assert.equal(withLock.some((e) => e.id === 'foreman'), false);
    await lock.release();
    lock = null;

    // Recording foreman-stopped clears the unexpected-stop entry even when lock is absent.
    store.event('foreman-stopped', { actor: 'foreman', data: { pid: 99999 } });
    // Clear each item-level entry one by one.
    requeueItem(store, parked.id, 'owner');
    answerCheck(store, checkId, { verdict: 'progressing', reason: 'ok' }, 'owner');
    acceptItem(store, needsRev.id, 'owner', 'accepted', root);
    store.transition(awaiting.id, 'ready', { actor: 'owner', reason: 'validated' });
    store.q("UPDATE reviews SET state = 'finished' WHERE id = ?").run(revRow.id);
    store.transition(deferred.id, 'needs-review', { actor: 'owner', reason: 'passed' });
    acceptItem(store, deferred.id, 'owner', 'accepted', root);

    const cleared = await deriveAttention(store, { stateRoot: root });
    assert.deepEqual(cleared, []);
  } finally {
    if (lock) await lock.release();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('deriveAttention supports deferred per-run approval and forward-compatible Phase 2a states', async () => {
  const { root, store } = fresh('phase2a-hooks');
  try {
    const plan = makeItem(store, 'Plan review item');
    const ciFail = makeItem(store, 'CI failed integration item');
    const ciGreen = makeItem(store, 'CI green integration item');
    const prLimit = makeItem(store, 'PR feedback limit item');
    const approval = makeItem(store, 'Per-run approval item');

    store.q("UPDATE items SET state = 'plan-review', updated_at = ? WHERE id = ?").run('2026-12-01T06:00:00.000Z', plan.id);
    store.q("UPDATE items SET state = 'integration-pending', waiting_for = 'ci-failed', updated_at = ? WHERE id = ?").run('2026-12-01T07:00:00.000Z', ciFail.id);
    store.q("UPDATE items SET state = 'integration-pending', updated_at = ? WHERE id = ?").run('2026-12-01T07:30:00.000Z', ciGreen.id);
    store.q("UPDATE items SET state = 'integration-pending', waiting_for = 'pr-feedback-limit', updated_at = ? WHERE id = ?").run('2026-12-01T08:00:00.000Z', prLimit.id);

    const run = store.startRun(approval.id, { cli: 'fake', model: 'm1' }, 'test');
    store.updateRun(run.id, { run_id: 'run-app' });
    store.transition(approval.id, 'verifying', { actor: 'test' });
    const row = store.queueReview(
      approval.id,
      {
        attempt: run.attempt,
        runId: run.id,
        run: 'run-app',
        snapshot: 'd'.repeat(40),
        tree: 'e'.repeat(40),
        baseline: 'f'.repeat(40),
        claimToken: 'tok-app',
        autoReview: true,
      },
      'test',
    );
    store.prepareReview(approval.id, row);
    store.deferReview(approval.id, row, 'quota-refused', Date.now() + 60_000);
    store.kvSet(`review-defer-reason:${row.id}`, JSON.stringify({ reason: 'per-run-approval', since: '2026-12-01T09:00:00.000Z' }));

    const entries = await deriveAttention(store, { stateRoot: root });
    assert.deepEqual(
      entries.map((e) => ({ item: e.item, reason: e.reason, action: e.action })),
      [
        { item: plan.id, reason: 'plan-review', action: 'review-plan' },
        { item: ciFail.id, reason: 'integration-ci-failed', action: 'resolve-ci-failure' },
        { item: prLimit.id, reason: 'pr-feedback-limit', action: 'resolve-pr-feedback' },
        { item: approval.id, reason: 'review-deferred:per-run-approval', action: 'approve-review-run' },
      ],
    );
    assert.equal(entries.some((e) => e.item === ciGreen.id), false);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hygiene: zero bytes of park_reason, worker logs, or review prose leak into attention or digest', async () => {
  const { root, store } = fresh('hygiene');
  try {
    const parkCanary = 'ADVERSARIAL_PARK_REASON_CANARY_991';
    const workerLogCanary = 'ADVERSARIAL_WORKER_LOG_CANARY_882';
    const reviewProseCanary = 'ADVERSARIAL_REVIEW_PROSE_CANARY_773';
    const checkReasonCanary = 'ADVERSARIAL_CHECK_REASON_CANARY_664';
    const eventDataCanary = 'ADVERSARIAL_EVENT_DATA_CANARY_555';

    const item1 = makeItem(store, 'Clean\x07\n\t title\r\n');
    const item2 = makeItem(store, 'Second item');
    const item3 = makeItem(store, 'Third item');

    parkItem(store, item1.id, parkCanary, 'test', 'spec-ambiguous');

    const run2 = store.startRun(item2.id, { cli: 'fake', model: 'm1' }, 'test');
    store.updateRun(run2.id, {
      run_id: 'run-hyg-2',
      state: 'finished',
      result: { logTail: workerLogCanary, stdout: workerLogCanary },
    });
    store.transition(item2.id, 'verifying', { actor: 'test' });
    const rev = store.queueReview(
      item2.id,
      {
        attempt: run2.attempt,
        runId: run2.id,
        run: 'run-hyg-2',
        snapshot: '1'.repeat(40),
        tree: '2'.repeat(40),
        baseline: '3'.repeat(40),
        claimToken: 'tok-hyg',
        autoReview: true,
      },
      'test',
    );
    store.prepareReview(item2.id, rev);
    store.attachReview(item2.id, rev, 'rev-hyg');
    store.finishReview(
      item2.id,
      rev,
      'rev-hyg',
      {
        outcome: 'validate-findings',
        containment: 'clear',
        unresolved: false,
        verdict: 'changes-required',
        findings: {
          blocking: [{ id: 'F1', kind: 'defect', severity: 'high', in_scope: true, path: 'src/a.mjs', claim: reviewProseCanary }],
          needsValidation: [],
        },
        followups: [{ text: reviewProseCanary }],
      },
      { reviewerCli: 'fake', requestedModel: 'rev-model', identitySource: 'runtime-reported' },
      { autoReview: true },
      'test',
    );

    const run3 = store.startRun(item3.id, { cli: 'fake', model: 'm1' }, 'test');
    store.updateRun(run3.id, { run_id: 'run-hyg-3' });
    store.addCheck({
      item: item3.id,
      run: 'run-hyg-3',
      tier: 2,
      status: 'pending',
      signals: { tail: workerLogCanary },
      reason: checkReasonCanary,
    });
    store.event('tick-error', { item: item3.id, actor: 'foreman', data: { error: eventDataCanary } });

    const attention = await deriveAttention(store, { stateRoot: root });
    const digest = await buildDigest(store, { stateRoot: root }, { since: '24h' });
    const serialized = [
      JSON.stringify(attention),
      formatAttentionText(attention),
      JSON.stringify(digest),
      formatDigestText(digest),
    ].join('\n');

    for (const canary of [parkCanary, workerLogCanary, reviewProseCanary, checkReasonCanary, eventDataCanary]) {
      assert.equal(serialized.includes(canary), false, `untrusted text leaked: ${canary}`);
    }
    const sanitizedEntry = attention.find((e) => e.item === item1.id);
    assert.ok(sanitizedEntry);
    assert.equal(/[\x00-\x1f\x7f]/.test(sanitizedEntry.title), false);
    assert.equal(sanitizedEntry.title, 'Clean title');
    assert.equal(sanitizeUntrustedText('Clean\x00\n\t title\x1b[31m'), 'Clean title [31m');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildDigest matches fixture DB + ledger.jsonl counts, parkedByTag, completed, cloudRuns, and ownerWait exactly', async () => {
  const { root, store } = fresh('digest');
  try {
    const nowMs = Date.parse('2026-12-01T18:00:00.000Z');
    const doneRecent = makeItem(store, 'Done recently');
    const doneOld = makeItem(store, 'Done before window');
    const parked1 = makeItem(store, 'Parked 1');
    const parked2 = makeItem(store, 'Parked 2');
    const awaiting = makeItem(store, 'Awaiting');
    const ready = makeItem(store, 'Ready');

    // doneRecent: entered needs-review at 10:00, accepted at 12:00 -> 2h wait in window, completed = 1.
    store.startRun(doneRecent.id, { cli: 'codex', model: 'gpt-x' }, 'test');
    store.transition(doneRecent.id, 'verifying', { actor: 'test' });
    store.transition(doneRecent.id, 'needs-review', { actor: 'test' });
    store.q('UPDATE events SET at = ? WHERE item = ? AND kind = ?').run('2026-12-01T10:00:00.000Z', doneRecent.id, 'item-needs-review');
    acceptItem(store, doneRecent.id, 'owner', 'ok', root);
    store.q('UPDATE events SET at = ? WHERE item = ? AND kind = ?').run('2026-12-01T12:00:00.000Z', doneRecent.id, 'item-done');

    // doneOld: completed 48h ago (outside 24h window).
    store.startRun(doneOld.id, { cli: 'codex', model: 'gpt-x' }, 'test');
    store.transition(doneOld.id, 'verifying', { actor: 'test' });
    store.transition(doneOld.id, 'needs-review', { actor: 'test' });
    store.q('UPDATE events SET at = ? WHERE item = ? AND kind = ?').run('2026-11-29T10:00:00.000Z', doneOld.id, 'item-needs-review');
    acceptItem(store, doneOld.id, 'owner', 'ok', root);
    store.q('UPDATE events SET at = ? WHERE item = ? AND kind = ?').run('2026-11-29T11:00:00.000Z', doneOld.id, 'item-done');

    // parked1: parked at 14:00 (still open -> 4h wait up to 18:00).
    parkItem(store, parked1.id, 'r1', 'test', 'needs-input');
    store.q('UPDATE events SET at = ? WHERE item = ? AND kind = ?').run('2026-12-01T14:00:00.000Z', parked1.id, 'item-parked');

    // parked2: parked at 17:00 (still open -> 1h wait up to 18:00).
    parkItem(store, parked2.id, 'r2', 'test', 'timeout');
    store.q('UPDATE events SET at = ? WHERE item = ? AND kind = ?').run('2026-12-01T17:00:00.000Z', parked2.id, 'item-parked');

    // awaiting: entered awaiting-validation at 15:00 (still open -> 3h wait up to 18:00).
    store.startRun(awaiting.id, { cli: 'fake', model: 'm1' }, 'test');
    store.transition(awaiting.id, 'verifying', { actor: 'test' });
    store.transition(awaiting.id, 'awaiting-validation', { actor: 'test', patch: { waiting_for: 'advice' } });
    store.q('UPDATE events SET at = ? WHERE item = ? AND kind = ?').run('2026-12-01T15:00:00.000Z', awaiting.id, 'item-awaiting-validation');

    // Absent ledger initially should not fail.
    const noLedgerDigest = await buildDigest(store, { stateRoot: root }, { since: '24h', now: nowMs });
    assert.equal(noLedgerDigest.cloudRuns.total, 0);

    // Write ledger.jsonl with 2 cloud runs in window, 1 local run in window, 1 cloud run outside window.
    const ledgerLines = [
      { run_id: 'r1', recorded_at: '2026-12-01T10:30:00.000Z', cli: 'codex', model_canonical: 'gpt-5', pool: 'pool-a', disposition: 'accepted' },
      { run_id: 'r2', recorded_at: '2026-12-01T16:00:00.000Z', cli: 'claude', model_canonical: 'claude-sonnet', pool: 'pool-b', disposition: 'accepted' },
      { run_id: 'r3', recorded_at: '2026-12-01T16:30:00.000Z', cli: 'opencode', model_canonical: 'localai/qwen', disposition: 'accepted' },
      { run_id: 'r4', recorded_at: '2026-11-30T10:00:00.000Z', cli: 'codex', model_canonical: 'gpt-5', pool: 'pool-a', disposition: 'accepted' },
    ];
    fs.writeFileSync(path.join(root, 'ledger.jsonl'), ledgerLines.map((r) => JSON.stringify(r)).join('\n') + '\n');

    const caps = { dailyCloudLimit: 10 };
    const digest = await buildDigest(store, { stateRoot: root }, { since: '24h', now: nowMs, caps });

    assert.equal(digest.countsByState.done, 2);
    assert.equal(digest.countsByState.parked, 2);
    assert.equal(digest.countsByState['awaiting-validation'], 1);
    assert.equal(digest.countsByState.ready, 1);
    assert.equal(ready.state, 'ready');
    assert.equal(digest.completed, 1);
    assert.deepEqual(digest.parkedByTag, { 'needs-input': 1, timeout: 1 });
    assert.deepEqual(digest.cloudRuns, {
      total: 2,
      byCli: Object.assign(Object.create(null), { codex: 1, claude: 1 }),
      byModel: Object.assign(Object.create(null), { 'gpt-5': 1, 'claude-sonnet': 1 }),
      byPool: Object.assign(Object.create(null), { 'pool-a': 1, 'pool-b': 1 }),
      caps,
    });

    const hour = 3_600_000;
    assert.equal(digest.waitingMs, 10 * hour);
    assert.equal(digest.ownerWait.totalMs, 10 * hour);
    assert.equal(digest.ownerWait.maxMs, 4 * hour);
    assert.equal(digest.ownerWait.openTotalMs, 8 * hour);
    assert.equal(digest.ownerWait.openMaxMs, 4 * hour);
    assert.equal(digest.ownerWait.openCount, 3);
    assert.deepEqual(digest.ownerWait.byState, {
      parked: { count: 2, totalMs: 5 * hour, maxMs: 4 * hour },
      'awaiting-validation': { count: 1, totalMs: 3 * hour, maxMs: 3 * hour },
      'needs-review': { count: 0, totalMs: 2 * hour, maxMs: 2 * hour },
    });
    assert.equal(digest.attention.length, 3);

    const text = formatDigestText(digest);
    assert.match(text, /Foreman digest \(since 24h:/);
    assert.match(text, /Completed: 1/);
    assert.match(text, /Parked by tag: needs-input 1, timeout 1/);
    assert.match(text, /Cloud runs: 2 \| cli: codex 1, claude 1 \| pool: pool-a 1, pool-b 1 \| caps configured/);
    assert.match(text, /Attention \(3\):/);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('invalid --since throws OrchError and CLI attention/digest subcommands behave accurately', async () => {
  const { root, store } = fresh('cli');
  try {
    for (const bad of ['', '0h', '-24h', '1.5h', '24', 'abc', '24 h', null, 24]) {
      assert.throws(() => parseDurationMs(bad), (err) => err instanceof OrchError && err.code === 'foreman-bad-since');
      await assert.rejects(
        () => buildDigest(store, { stateRoot: root }, { since: /** @type {any} */ (bad) }),
        (err) => err instanceof OrchError && err.code === 'foreman-bad-since',
      );
    }

    const item = makeItem(store, 'CLI attention item');
    parkItem(store, item.id, 'cli test', 'test', 'operator');
    store.close();

    const attRes = await orch(['foreman', 'attention', '--state-root', root, '--json']);
    assert.equal(attRes.code, 0, attRes.stderr);
    const attJson = JSON.parse(attRes.stdout);
    assert.equal(attJson.count, 1);
    assert.equal(attJson.attention[0].item, item.id);
    assert.equal(attJson.attention[0].reason, 'parked:operator');

    const digRes = await orch(['foreman', 'digest', '--state-root', root, '--since', '7d', '--json']);
    assert.equal(digRes.code, 0, digRes.stderr);
    const digJson = JSON.parse(digRes.stdout);
    assert.equal(digJson.window.since, '7d');
    assert.equal(digJson.countsByState.parked, 1);
    assert.equal(digJson.attention.length, 1);

    const badRes = await orch(['foreman', 'digest', '--state-root', root, '--since', '0h']);
    assert.notEqual(badRes.code, 0);
    assert.match(badRes.stderr, /invalid --since/);
  } finally {
    try { store.close(); } catch { /* already closed */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('deriveAttention replaces existing guiUrl fragment cleanly for item and system entries', async () => {
  const { root, store } = fresh('gui-fragment');
  try {
    const parked = makeItem(store, 'Fragment task');
    parkItem(store, parked.id, 'waiting', 'test', 'needs-input');
    store.event('foreman-started', { actor: 'foreman', data: { pid: 99999 } });

    const withFragment = await deriveAttention(store, {
      stateRoot: root,
      foremanRunning: false,
      guiUrl: 'https://example.invalid/gui?tab=1#dashboard',
    });
    const sysEntry = withFragment.find((e) => e.id === 'foreman');
    const itemEntry = withFragment.find((e) => e.item === parked.id);
    assert.equal(sysEntry.guiUrl, 'https://example.invalid/gui?tab=1');
    assert.equal(itemEntry.guiUrl, `https://example.invalid/gui?tab=1#item=${encodeURIComponent(parked.id)}`);

    const rootFragment = await deriveAttention(store, {
      stateRoot: root,
      foremanRunning: false,
      guiUrl: 'http://127.0.0.1:7842/#section',
    });
    assert.equal(rootFragment.find((e) => e.id === 'foreman').guiUrl, 'http://127.0.0.1:7842/');
    assert.equal(rootFragment.find((e) => e.item === parked.id).guiUrl, `http://127.0.0.1:7842/#item=${parked.id}`);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildDigest uses null-prototype maps for dynamic ledger keys like __proto__ and constructor', async () => {
  const { root, store } = fresh('null-proto');
  try {
    const nowMs = Date.parse('2026-12-01T18:00:00.000Z');
    const ledgerLines = [
      { run_id: 'p1', recorded_at: '2026-12-01T12:00:00.000Z', lane: 'cloud', cli: '__proto__', model_canonical: 'constructor', pool: 'toString' },
      { run_id: 'p2', recorded_at: '2026-12-01T13:00:00.000Z', lane: 'cloud', cli: 'constructor', model_canonical: '__proto__', pool: 'valueOf' },
    ];
    fs.writeFileSync(path.join(root, 'ledger.jsonl'), ledgerLines.map((r) => JSON.stringify(r)).join('\n') + '\n');

    const digest = await buildDigest(store, { stateRoot: root }, { since: '24h', now: nowMs });
    assert.equal(digest.cloudRuns.total, 2);
    assert.equal(Object.getPrototypeOf(digest.cloudRuns.byCli), null);
    assert.equal(Object.getPrototypeOf(digest.cloudRuns.byModel), null);
    assert.equal(Object.getPrototypeOf(digest.cloudRuns.byPool), null);
    assert.equal(digest.cloudRuns.byCli['__proto__'], 1);
    assert.equal(digest.cloudRuns.byCli['constructor'], 1);
    assert.equal(digest.cloudRuns.byModel['constructor'], 1);
    assert.equal(digest.cloudRuns.byModel['__proto__'], 1);
    assert.equal(digest.cloudRuns.byPool['toString'], 1);
    assert.equal(digest.cloudRuns.byPool['valueOf'], 1);
    assert.equal(({})['toString'], Object.prototype.toString);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('deriveAttention surfaces plan-level plan-review, ci-failed, pr-feedback-limit, pr-feedback-pending, and delivery-blocked entries (L4-1, D1)', async () => {
  const { root, store } = fresh('plan-level');
  try {
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    const receiptHash = 'c'.repeat(64);
    store.q("INSERT INTO plans(id, project, goal, sha256, state, actor, at, branch, base, base_sha, head_sha) VALUES (?,?,?,?,'plan-review','test',?,?,?,?,?)")
      .run('alpha-plan-0001', 'alpha', 'g1', receiptHash, '2026-12-01T10:00:00.000Z', 'orch/plan/alpha-plan-0001', 'main', a, b);
    store.q("INSERT INTO plans(id, project, goal, sha256, state, actor, at, branch, base, base_sha, head_sha, pr_number) VALUES (?,?,?,?,'pr-open','test',?,?,?,?,?,15)")
      .run('alpha-plan-0002', 'alpha', 'g1', receiptHash, '2026-12-01T11:00:00.000Z', 'orch/plan/alpha-plan-0002', 'main', a, b);
    store.q("INSERT INTO plans(id, project, goal, sha256, state, actor, at, branch, base, base_sha, head_sha) VALUES (?,?,?,?,'integrating','test',?,?,?,?,?)")
      .run('alpha-plan-0003', 'alpha', 'g1', receiptHash, '2026-12-01T11:15:00.000Z', 'orch/plan/alpha-plan-0003', 'main', a, b);
    store.event('plan-review', { actor: 'foreman', data: { plan: 'alpha-plan-0001', project: 'alpha' } });
    store.kvSet('plan-delivery-state:alpha-plan-0002', JSON.stringify({ status: 'ci-failed', at: '2026-12-01T11:30:00.000Z' }));
    store.kvSet('plan-review-rejected:alpha-plan-0003', JSON.stringify({ headSha: b, actor: 'owner', reason: 'needs rework', at: '2026-12-01T11:20:00.000Z' }));

    const entries = await deriveAttention(store, { stateRoot: root, foremanRunning: true, guiUrl: 'http://127.0.0.1:7842/' });
    const p1 = entries.find((e) => e.plan === 'alpha-plan-0001');
    const p2 = entries.find((e) => e.plan === 'alpha-plan-0002');
    const p3 = entries.find((e) => e.plan === 'alpha-plan-0003');
    assert.equal(p1.reason, 'plan-review');
    assert.equal(p1.action, 'review-plan');
    assert.equal(p1.item, null);
    assert.equal(p1.guiUrl, 'http://127.0.0.1:7842/#plan=alpha-plan-0001');
    assert.equal(p2.reason, 'integration-ci-failed');
    assert.equal(p2.action, 'resolve-ci-failure');
    assert.equal(p3.reason, 'delivery-blocked');
    assert.equal(p3.action, 'resolve-delivery');

    const digestWithPlans = await buildDigest(store, { stateRoot: root }, { since: '24h' });
    assert.equal(digestWithPlans.plans.total, 3);
    assert.equal(digestWithPlans.plans.planReview, 1);
    assert.equal(digestWithPlans.plans.prOpen, 1);
    assert.equal(digestWithPlans.plans.integrating, 1);
    assert.match(formatDigestText(digestWithPlans), /^Plans: integrating 1, plan-review 1, pr-open 1$/m);
    const emptyRoot = fresh('empty-digest');
    try {
      const emptyDigest = await buildDigest(emptyRoot.store, { stateRoot: emptyRoot.root }, { since: '24h' });
      assert.equal(emptyDigest.plans.total, 0);
      assert.match(formatDigestText(emptyDigest), /^Plans: none$/m);
    } finally {
      emptyRoot.store.close();
      fs.rmSync(emptyRoot.root, { recursive: true, force: true });
    }

    store.kvSet('plan-delivery-state:alpha-plan-0002', JSON.stringify({ status: 'pr-feedback-limit', at: '2026-12-01T12:00:00.000Z' }));
    const entries2 = await deriveAttention(store, { stateRoot: root, foremanRunning: true });
    const p2Limit = entries2.find((e) => e.plan === 'alpha-plan-0002');
    assert.equal(p2Limit.reason, 'pr-feedback-limit');
    assert.equal(p2Limit.action, 'resolve-pr-feedback');

    store.kvDelete('plan-delivery-state:alpha-plan-0002');
    store.kvSet('plan-pr-feedback:alpha-plan-0002', JSON.stringify({ pendingBlocking: true, lastHeadSha: b }));
    const entries3 = await deriveAttention(store, { stateRoot: root, foremanRunning: true });
    const p2Pending = entries3.find((e) => e.plan === 'alpha-plan-0002');
    assert.equal(p2Pending.reason, 'pr-feedback-pending');
    assert.equal(p2Pending.action, 'resolve-pr-feedback');

    store.kvSet('plan-delivery-state:alpha-plan-0002', JSON.stringify({ status: 'pr-closed', headSha: b, at: '2026-12-01T12:30:00.000Z', since: '2026-12-01T12:30:00.000Z' }));
    const entries4 = await deriveAttention(store, { stateRoot: root, foremanRunning: true });
    const p2Closed = entries4.find((e) => e.plan === 'alpha-plan-0002');
    assert.equal(p2Closed.reason, 'delivery-blocked');
    assert.equal(p2Closed.action, 'resolve-delivery');

    // Head-SHA fencing: stale failure on an older head disappears once plan.head_sha advances
    store.q('UPDATE plans SET head_sha = ? WHERE id = ?').run('d'.repeat(40), 'alpha-plan-0002');
    const entries5 = await deriveAttention(store, { stateRoot: root, foremanRunning: true });
    assert.equal(entries5.some((e) => e.plan === 'alpha-plan-0002'), false);

    // Rejected pr-open plan-review-required must not keep emitting review-plan for the rejected head (4828808106)
    const d40 = 'd'.repeat(40);
    store.kvSet('plan-delivery-state:alpha-plan-0002', JSON.stringify({ status: 'plan-review-required', headSha: d40, at: '2026-12-01T13:00:00.000Z' }));
    store.kvSet('plan-review-rejected:alpha-plan-0002', JSON.stringify({ headSha: d40, actor: 'owner', reason: 'needs fix', at: '2026-12-01T13:01:00.000Z' }));
    const entries6 = await deriveAttention(store, { stateRoot: root, foremanRunning: true });
    assert.equal(entries6.some((e) => e.plan === 'alpha-plan-0002' && e.action === 'review-plan'), false);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
