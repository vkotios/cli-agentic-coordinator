// Phase 2b Slice P2B-S2: notification engine (de-duplication, quiet hours, scheduled digest),
// opt-in toast/command channels, and strict attention settings validation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { TEST_ROOT, orch } from './helpers.mjs';
import { Store } from '../src/foreman/store.mjs';
import { addProject, parkItem, requeueItem } from '../src/foreman/api.mjs';
import { enqueueLegacyFixture, fixtureTask } from './foreman-fixtures.mjs';
import { DEFAULT_SETTINGS, readSettings, saveSettings } from '../src/foreman/settings.mjs';
import { notifyTick, inQuietHours, NOTIFY_TIMEOUT_MS, NOTIFY_ENV_ALWAYS_DELETE, toastProcessSpec, defaultToast } from '../src/foreman/notify.mjs';
import { runForeman } from '../src/foreman/daemon.mjs';

const PAYLOAD_KEYS = ['kind', 'project', 'item', 'title', 'reason', 'action', 'guiUrl', 'at'];

function fresh(name) {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  const root = fs.mkdtempSync(path.join(TEST_ROOT, `notify-${name}-`));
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

/** Apply an attention patch through the real settings path and return the resolved settings. */
function withAttention(store, attention) {
  saveSettings(store, { attention }, 'test');
  return readSettings(store);
}

function notifyErrors(store) {
  return store
    .events()
    .filter((e) => e.kind === 'notify-error')
    .map((e) => e.data);
}

function atLocal(year, month, day, hour, minute) {
  // Local-time constructor on purpose: quiet hours and digest dates are local.
  return new Date(year, month - 1, day, hour, minute);
}

test('notifyTick de-duplicates per item+reason and notifies again after clearing + re-parking', async () => {
  const { root, store } = fresh('dedup');
  try {
    const item = makeItem(store, 'Parked task');
    parkItem(store, item.id, 'waiting on operator', 'test', 'needs-input');
    const settings = withAttention(store, { notify: { command: ['node', 'sink.mjs'] } });

    const sent = [];
    const runCommand = async (payload) => {
      sent.push(payload);
    };
    const cfg = { stateRoot: root };

    const first = await notifyTick(store, cfg, settings, { runCommand });
    assert.equal(first.sent, 1);
    assert.equal(sent.length, 1);
    assert.deepEqual(Object.keys(sent[0]).sort(), [...PAYLOAD_KEYS].sort());
    assert.deepEqual(
      { kind: sent[0].kind, project: sent[0].project, item: sent[0].item, title: sent[0].title, reason: sent[0].reason, action: sent[0].action, guiUrl: sent[0].guiUrl },
      { kind: 'attention', project: 'alpha', item: item.id, title: 'Parked task', reason: 'parked:needs-input', action: 'requeue', guiUrl: null },
    );
    assert.match(sent[0].at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(store.kvGet('attention:seq'), '1');

    // Second tick: same active item, no duplicate.
    const second = await notifyTick(store, cfg, settings, { runCommand });
    assert.equal(second.sent, 0);
    assert.equal(sent.length, 1);

    // Clearing prunes the key, so nothing new is sent while the item stays clear.
    requeueItem(store, item.id, 'owner');
    const third = await notifyTick(store, cfg, settings, { runCommand });
    assert.equal(third.sent, 0);
    assert.equal(sent.length, 1);
    assert.equal(store.kvGet('attention:notified'), '{}');

    // Re-parking notifies again.
    parkItem(store, item.id, 'waiting again', 'test', 'needs-input');
    const fourth = await notifyTick(store, cfg, settings, { runCommand });
    assert.equal(fourth.sent, 1);
    assert.equal(sent.length, 2);
    assert.equal(store.kvGet('attention:seq'), '2');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('toast invocation carries the fixed-shape payload and zero untrusted prose', async () => {
  const { root, store } = fresh('toast-hygiene');
  try {
    const parkCanary = 'ADVERSARIAL_PARK_REASON_CANARY_991';
    const workerLogCanary = 'ADVERSARIAL_WORKER_LOG_CANARY_882';
    const checkReasonCanary = 'ADVERSARIAL_CHECK_REASON_CANARY_664';

    const parked = makeItem(store, 'Parked task');
    parkItem(store, parked.id, parkCanary, 'test', 'spec-ambiguous');

    const needsRev = makeItem(store, 'Needs review task');
    const run = store.startRun(needsRev.id, { cli: 'fake', model: 'm1' }, 'test');
    store.updateRun(run.id, {
      run_id: 'run-toast-2',
      state: 'finished',
      result: { logTail: workerLogCanary, stdout: workerLogCanary },
    });
    store.transition(needsRev.id, 'verifying', { actor: 'test' });
    store.transition(needsRev.id, 'needs-review', { actor: 'test' });

    const checking = makeItem(store, 'Running check task');
    const run3 = store.startRun(checking.id, { cli: 'fake', model: 'm1' }, 'test');
    store.updateRun(run3.id, { run_id: 'run-toast-3' });
    store.addCheck({ item: checking.id, run: 'run-toast-3', tier: 2, status: 'pending', reason: checkReasonCanary });

    const settings = withAttention(store, { notify: { toast: true }, guiUrl: 'http://127.0.0.1:7842' });
    const toasts = [];
    const runToast = async (payload) => {
      toasts.push(payload);
    };

    const result = await notifyTick(store, { stateRoot: root }, settings, { runToast });
    assert.equal(result.sent, 3);
    assert.equal(toasts.length, 3);
    for (const payload of toasts) {
      assert.deepEqual(Object.keys(payload).sort(), [...PAYLOAD_KEYS].sort());
      assert.equal(payload.guiUrl.startsWith('http://127.0.0.1:7842/'), true);
    }
    const serialized = JSON.stringify(toasts);
    for (const canary of [parkCanary, workerLogCanary, checkReasonCanary]) {
      assert.equal(serialized.includes(canary), false, `untrusted text leaked: ${canary}`);
    }
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('command channel writes payload JSON on stdin via a real spawn', async () => {
  const { root, store } = fresh('command-stdin');
  try {
    const sink = path.join(root, 'sink.mjs');
    const out = path.join(root, 'payloads.txt');
    fs.writeFileSync(
      sink,
      "import fs from 'node:fs';\n" +
        "let data = '';\n" +
        "process.stdin.setEncoding('utf8');\n" +
        "process.stdin.on('data', (c) => { data += c; });\n" +
        "process.stdin.on('end', () => { fs.writeFileSync(process.argv[2], data); });\n",
    );
    const item = makeItem(store, 'Parked task');
    parkItem(store, item.id, 'waiting on operator', 'test', 'needs-input');
    const settings = withAttention(store, { notify: { command: ['node', sink, out] } });

    const result = await notifyTick(store, { stateRoot: root }, settings);
    assert.equal(result.sent, 1);
    assert.equal(fs.existsSync(out), true);
    const raw = fs.readFileSync(out, 'utf8');
    assert.equal(raw.endsWith('\n'), true);
    assert.equal(raw.trim().split('\n').length, 1, 'exactly one JSON line on stdin');
    const payload = JSON.parse(raw);
    assert.equal(payload.kind, 'attention');
    assert.equal(payload.item, item.id);
    assert.equal(payload.reason, 'parked:needs-input');
    assert.deepEqual(notifyErrors(store), []);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('command channel times out after 10s, kills the child, and logs notify-error without throwing', { timeout: 60000 }, async () => {
  const { root, store } = fresh('command-timeout');
  try {
    const item = makeItem(store, 'Parked task');
    parkItem(store, item.id, 'waiting on operator', 'test', 'needs-input');
    const settings = withAttention(store, { notify: { command: ['node', '-e', 'setTimeout(function () {}, 60000)'] } });

    const started = Date.now();
    const result = await notifyTick(store, { stateRoot: root }, settings);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= NOTIFY_TIMEOUT_MS - 1000, `elapsed ${elapsed}ms is below the timeout`);
    assert.ok(elapsed < 30000, `elapsed ${elapsed}ms took far longer than the timeout`);
    assert.equal(result.sent, 1, 'the delivery was attempted once');
    const errors = notifyErrors(store);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].channel, 'command');
    assert.match(errors[0].error, /timed out/);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('command channel failure logs notify-error, never throws, and is not retried', async () => {
  const { root, store } = fresh('command-failure');
  try {
    const item = makeItem(store, 'Parked task');
    parkItem(store, item.id, 'waiting on operator', 'test', 'needs-input');
    const settings = withAttention(store, { notify: { command: ['node', '-e', 'process.exit(3)'] } });

    const first = await notifyTick(store, { stateRoot: root }, settings);
    assert.equal(first.sent, 1);
    let errors = notifyErrors(store);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].channel, 'command');
    assert.match(errors[0].error, /exited with code 3/);

    // The failed delivery still counts as notified: the next tick does not retry it.
    const second = await notifyTick(store, { stateRoot: root }, settings);
    assert.equal(second.sent, 0);
    errors = notifyErrors(store);
    assert.equal(errors.length, 1);

    // An injected channel that throws behaves the same way.
    const failing = async () => {
      throw new Error('boom');
    };
    requeueItem(store, item.id, 'owner');
    parkItem(store, item.id, 'waiting again', 'test', 'needs-input');
    const third = await notifyTick(store, { stateRoot: root }, settings, { runCommand: failing });
    assert.equal(third.sent, 1);
    errors = notifyErrors(store);
    assert.equal(errors.length, 2);
    assert.equal(errors[1].channel, 'command');
    assert.match(errors[1].error, /boom/);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('overnight quietHours queue payloads and flush them once quiet hours end', async () => {
  const { root, store } = fresh('quiet-overnight');
  try {
    assert.equal(inQuietHours('23:30', '22:00-07:00'), true);
    assert.equal(inQuietHours('06:59', '22:00-07:00'), true);
    assert.equal(inQuietHours('07:00', '22:00-07:00'), false);
    assert.equal(inQuietHours('12:00', '22:00-07:00'), false);
    assert.equal(inQuietHours('12:00', '09:00-17:00'), true);
    assert.equal(inQuietHours('17:00', '09:00-17:00'), false);
    assert.equal(inQuietHours('08:59', '09:00-17:00'), false);
    assert.equal(inQuietHours('10:00', '10:00-10:00'), false);

    const item = makeItem(store, 'Parked task');
    parkItem(store, item.id, 'waiting on operator', 'test', 'needs-input');
    const settings = withAttention(store, { notify: { command: ['node', 'sink.mjs'] }, quietHours: '22:00-07:00' });
    const sent = [];
    const runCommand = async (payload) => {
      sent.push(payload);
    };
    const cfg = { stateRoot: root };

    const queued = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 1, 23, 30), runCommand });
    assert.equal(queued.queued, 1);
    assert.equal(queued.sent, 0);
    assert.equal(sent.length, 0);
    const held = JSON.parse(store.kvGet('attention:queued'));
    assert.equal(held.length, 1);
    assert.equal(held[0].payload.item, item.id);
    assert.equal(held[0].key, `${item.id}:parked:needs-input`);

    // A second tick during quiet hours does not queue a duplicate.
    const again = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 1, 23, 45), runCommand });
    assert.equal(again.queued, 0);
    assert.equal(JSON.parse(store.kvGet('attention:queued')).length, 1);

    // After quiet hours end the queued payload is flushed exactly once.
    const flushed = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 2, 7, 30), runCommand });
    assert.equal(flushed.flushed, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].item, item.id);
    assert.equal(store.kvGet('attention:queued'), '[]');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('queued payloads for items resolved during quiet hours are dropped on flush', async () => {
  const { root, store } = fresh('quiet-drop');
  try {
    const item = makeItem(store, 'Parked task');
    parkItem(store, item.id, 'waiting on operator', 'test', 'needs-input');
    const settings = withAttention(store, { notify: { command: ['node', 'sink.mjs'] }, quietHours: '22:00-07:00' });
    const sent = [];
    const runCommand = async (payload) => {
      sent.push(payload);
    };
    const cfg = { stateRoot: root };

    await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 1, 23, 30), runCommand });
    assert.equal(JSON.parse(store.kvGet('attention:queued')).length, 1);

    requeueItem(store, item.id, 'owner');
    const flushed = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 2, 7, 30), runCommand });
    assert.equal(flushed.flushed, 0);
    assert.equal(sent.length, 0);
    assert.equal(store.kvGet('attention:queued'), '[]');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('daily digestTime sends once per local day, at or after digestTime, never before it', async () => {
  const { root, store } = fresh('digest-time');
  try {
    const item = makeItem(store, 'Parked task');
    parkItem(store, item.id, 'waiting on operator', 'test', 'needs-input');
    const settings = withAttention(store, { notify: { command: ['node', 'sink.mjs'] }, digestTime: '08:00' });
    const sent = [];
    const runCommand = async (payload) => {
      sent.push(payload);
    };
    const cfg = { stateRoot: root };
    const digests = () => sent.filter((p) => p.kind === 'digest');

    // Before digestTime: attention only, no digest.
    const early = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 1, 7, 59), runCommand });
    assert.equal(early.digestSent, false);
    assert.equal(digests().length, 0);
    assert.equal(store.kvGet('attention:last-digest-date'), null);

    // At digestTime: one digest, with the built digest and its text summary.
    const morning = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 1, 9, 0), runCommand });
    assert.equal(morning.digestSent, true);
    assert.equal(digests().length, 1);
    const payload = digests()[0];
    assert.deepEqual(Object.keys(payload).sort(), ['at', 'digest', 'guiUrl', 'kind', 'summary'].sort());
    assert.equal(payload.guiUrl, null);
    assert.match(payload.summary, /Foreman digest \(since 24h:/);
    assert.equal(payload.digest.countsByState.parked, 1);
    assert.equal(payload.digest.attention.length, 1);
    assert.equal(store.kvGet('attention:last-digest-date'), '2026-12-01');

    // Later the same day: no second digest.
    const later = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 1, 10, 0), runCommand });
    assert.equal(later.digestSent, false);
    assert.equal(digests().length, 1);

    // Next day: the digest goes out again.
    const nextDay = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 2, 9, 0), runCommand });
    assert.equal(nextDay.digestSent, true);
    assert.equal(digests().length, 2);
    assert.equal(store.kvGet('attention:last-digest-date'), '2026-12-02');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('digest final writes roll back together when clearing pending date fails', async () => {
  const { root, store } = fresh('digest-rollback');
  try {
    const settings = withAttention(store, { notify: { command: ['node', 'sink.mjs'] }, digestTime: '08:00' });
    store.kvSet('attention:last-digest-date', '2026-11-30');
    store.kvSet('attention:pending-digest-date', '2026-12-01');
    const wrapped = new Proxy(store, {
      get(target, prop) {
        if (prop === 'kvDelete') return (key) => {
          if (key === 'attention:pending-digest-date') throw new Error('injected delete failure');
          return target.kvDelete(key);
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const sent = [];
    await notifyTick(wrapped, { stateRoot: root }, settings, {
      now: atLocal(2026, 12, 2, 9, 0), foremanRunning: true,
      runCommand: async (payload) => { sent.push(payload); },
    });
    assert.equal(sent.filter((payload) => payload.kind === 'digest').length, 1);
    assert.equal(store.kvGet('attention:last-digest-date'), '2026-11-30');
    assert.equal(store.kvGet('attention:pending-digest-date'), '2026-12-01');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('digest is held during quiet hours even after digestTime', async () => {
  const { root, store } = fresh('digest-quiet');
  try {
    const item = makeItem(store, 'Parked task');
    parkItem(store, item.id, 'waiting on operator', 'test', 'needs-input');
    const settings = withAttention(store, {
      notify: { command: ['node', 'sink.mjs'] },
      quietHours: '22:00-07:00',
      digestTime: '06:00',
    });
    const sent = [];
    const runCommand = async (payload) => {
      sent.push(payload);
    };
    const cfg = { stateRoot: root };

    // 06:30 is after digestTime but inside quiet hours: nothing is sent or queued for the digest.
    const held = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 1, 6, 30), runCommand });
    assert.equal(held.digestSent, false);
    assert.equal(sent.filter((p) => p.kind === 'digest').length, 0);
    assert.equal(store.kvGet('attention:last-digest-date'), null);

    // 07:30 is outside quiet hours: the digest goes out.
    const after = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 1, 7, 30), runCommand });
    assert.equal(after.digestSent, true);
    assert.equal(store.kvGet('attention:last-digest-date'), '2026-12-01');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('both channels disabled is a no-op: nothing sent, queued, or digested', async () => {
  const { root, store } = fresh('disabled');
  try {
    const item = makeItem(store, 'Parked task');
    parkItem(store, item.id, 'waiting on operator', 'test', 'needs-input');
    const settings = withAttention(store, { digestTime: '08:00' });
    const sent = [];
    const runCommand = async (payload) => {
      sent.push(payload);
    };
    const toasts = [];
    const runToast = async (payload) => {
      toasts.push(payload);
    };

    const result = await notifyTick(store, { stateRoot: root }, settings, { now: atLocal(2026, 12, 1, 9, 0), runCommand, runToast });
    assert.deepEqual(result, { sent: 0, queued: 0, flushed: 0, digestSent: false });
    assert.equal(sent.length, 0);
    assert.equal(toasts.length, 0);
    assert.equal(store.kvGet('attention:notified'), null);
    assert.equal(store.kvGet('attention:queued'), null);
    assert.equal(store.kvGet('attention:last-digest-date'), null);
    assert.deepEqual(notifyErrors(store), []);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('strict attention settings validation rejects bad patches and accepts good ones', () => {
  const { root, store } = fresh('settings');
  try {
    assert.deepEqual(DEFAULT_SETTINGS.attention, {
      notify: { toast: false, command: null },
      quietHours: null,
      digestTime: null,
      guiUrl: null,
    });

    const bad = [
      { attention: 'nope' },
      { attention: { bogus: 1 } },
      { attention: { notify: 'nope' } },
      { attention: { notify: { bogus: true } } },
      { attention: { notify: { toast: 'yes' } } },
      { attention: { notify: { toast: 1 } } },
      { attention: { notify: { command: 'node sink.mjs' } } },
      { attention: { notify: { command: [] } } },
      { attention: { notify: { command: ['node', ''] } } },
      { attention: { notify: { command: [42] } } },
      { attention: { quietHours: '9:00-17:00' } },
      { attention: { quietHours: '24:00-25:00' } },
      { attention: { quietHours: '22:00' } },
      { attention: { quietHours: '22:00-07:60' } },
      { attention: { quietHours: '22:00/07:00' } },
      { attention: { quietHours: 2200 } },
      { attention: { digestTime: '8:00' } },
      { attention: { digestTime: '24:00' } },
      { attention: { digestTime: '12:60' } },
      { attention: { digestTime: '08:00:00' } },
      { attention: { guiUrl: 'ftp://example.invalid' } },
      { attention: { guiUrl: 'not-a-url' } },
      { attention: { guiUrl: 'http://' } },
      { attention: { guiUrl: 42 } },
    ];
    for (const patch of bad) {
      assert.throws(() => saveSettings(store, patch, 'test'), /attention/, JSON.stringify(patch));
    }
    // A rejected patch leaves the stored settings untouched.
    assert.deepEqual(readSettings(store).attention, DEFAULT_SETTINGS.attention);

    // A full valid patch is stored exactly.
    const full = {
      notify: { toast: true, command: ['node', 'sink.mjs'] },
      quietHours: '22:00-07:00',
      digestTime: '08:00',
      guiUrl: 'https://example.invalid/gui',
    };
    saveSettings(store, { attention: full }, 'test');
    assert.deepEqual(readSettings(store).attention, full);

    // A partial patch keeps the keys it does not mention.
    saveSettings(store, { attention: { quietHours: '23:00-06:00' } }, 'test');
    assert.deepEqual(readSettings(store).attention, { ...full, quietHours: '23:00-06:00' });

    // Clearing back to nulls is allowed.
    saveSettings(
      store,
      { attention: { notify: { toast: false, command: null }, quietHours: null, digestTime: null, guiUrl: null } },
      'test',
    );
    assert.deepEqual(readSettings(store).attention, DEFAULT_SETTINGS.attention);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('daemon: runForeman --once notifies a parked item through the configured command', { timeout: 120000 }, async () => {
  const { root, store } = fresh('daemon');
  try {
    const sink = path.join(root, 'sink.mjs');
    const out = path.join(root, 'payloads.txt');
    fs.writeFileSync(
      sink,
      "import fs from 'node:fs';\n" +
        "let data = '';\n" +
        "process.stdin.setEncoding('utf8');\n" +
        "process.stdin.on('data', (c) => { data += c; });\n" +
        "process.stdin.on('end', () => { fs.writeFileSync(process.argv[2], data); });\n",
    );
    const item = makeItem(store, 'Parked task');
    parkItem(store, item.id, 'waiting on operator', 'test', 'needs-input');
    saveSettings(store, { attention: { notify: { command: ['node', sink, out] } } }, 'test');
    store.close();

    await runForeman({ stateRoot: root, once: true, tickSeconds: 1, log: () => {} });

    assert.equal(fs.existsSync(out), true);
    const payload = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(payload.kind, 'attention');
    assert.equal(payload.item, item.id);
    assert.equal(payload.reason, 'parked:needs-input');
    const reopened = Store.open(root);
    try {
      assert.deepEqual(notifyErrors(reopened), []);
    } finally {
      reopened.close();
    }
  } finally {
    try {
      store.close();
    } catch {
      // runForeman already closed it.
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('notifyTick detects clear + re-park within the same millisecond via SQLite event seq', async () => {
  const { root, store } = fresh('same-ms-seq');
  try {
    const item = makeItem(store, 'Same ms task');
    parkItem(store, item.id, 'first park', 'test', 'needs-input');
    const fixedTs = '2026-12-01T10:00:00.000Z';
    store.q('UPDATE events SET at = ? WHERE item = ? AND kind = ?').run(fixedTs, item.id, 'item-parked');
    const settings = withAttention(store, { notify: { command: ['node', 'sink.mjs'] } });
    const sent = [];
    const runCommand = async (payload) => { sent.push(payload); };

    const first = await notifyTick(store, { stateRoot: root }, settings, { runCommand });
    assert.equal(first.sent, 1);
    assert.equal(sent.length, 1);

    // Clear and re-park without an intermediate tick, pinning the identical millisecond timestamp.
    requeueItem(store, item.id, 'owner');
    parkItem(store, item.id, 'second park', 'test', 'needs-input');
    store.q('UPDATE events SET at = ? WHERE item = ? AND kind = ?').run(fixedTs, item.id, 'item-parked');

    const second = await notifyTick(store, { stateRoot: root }, settings, { runCommand });
    assert.equal(second.sent, 1);
    assert.equal(sent.length, 2);
    assert.equal(store.kvGet('attention:seq'), '2');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('attention:queued stores since+seq, deduplicates by key, and drops superseded occurrences on flush', async () => {
  const { root, store } = fresh('queued-occ');
  try {
    const item1 = makeItem(store, 'Superseded in quiet with tick');
    const item2 = makeItem(store, 'Superseded in quiet without tick');
    const item3 = makeItem(store, 'Still valid in quiet');
    parkItem(store, item1.id, 'r1', 'test', 'needs-input');
    parkItem(store, item2.id, 'r2', 'test', 'needs-input');
    parkItem(store, item3.id, 'r3', 'test', 'needs-input');

    const settings = withAttention(store, { notify: { command: ['node', 'sink.mjs'] }, quietHours: '22:00-07:00' });
    const sent = [];
    const runCommand = async (payload) => { sent.push(payload); };
    const cfg = { stateRoot: root };

    const q1 = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 1, 23, 10), runCommand });
    assert.equal(q1.queued, 3);
    const held1 = JSON.parse(store.kvGet('attention:queued'));
    assert.equal(held1.length, 3);
    for (const h of held1) {
      assert.equal(typeof h.since, 'string');
      assert.equal(Number.isSafeInteger(h.seq), true);
    }

    // Re-park item1 and run a quiet-hours tick: queued entry for item1 is replaced (still 3 entries total).
    requeueItem(store, item1.id, 'owner');
    parkItem(store, item1.id, 'r1-again', 'test', 'needs-input');
    const q2 = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 1, 23, 20), runCommand });
    assert.equal(q2.queued, 1);
    const held2 = JSON.parse(store.kvGet('attention:queued'));
    assert.equal(held2.length, 3);

    // Re-park item2 without an intermediate quiet tick so its queued seq becomes stale before flush.
    requeueItem(store, item2.id, 'owner');
    parkItem(store, item2.id, 'r2-again', 'test', 'needs-input');

    // Outside quiet hours: item1 and item3 flush (2), stale item2 queued entry is dropped, fresh item2 sends (1).
    const flushed = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 2, 7, 30), runCommand });
    assert.equal(flushed.flushed, 2);
    assert.equal(flushed.sent, 1);
    assert.equal(sent.length, 3);
    assert.deepEqual(
      sent.map((p) => p.item).sort(),
      [item1.id, item2.id, item3.id].sort(),
    );
    assert.equal(store.kvGet('attention:queued'), '[]');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('digestTime inside overnight quietHours persists attention:pending-digest-date and delivers after quietHours end', async () => {
  const { root, store } = fresh('digest-pending');
  try {
    const item = makeItem(store, 'Parked task');
    parkItem(store, item.id, 'waiting on operator', 'test', 'needs-input');
    const settings = withAttention(store, {
      notify: { command: ['node', 'sink.mjs'] },
      quietHours: '22:00-07:00',
      digestTime: '23:00',
    });
    const sent = [];
    const runCommand = async (payload) => { sent.push(payload); };
    const cfg = { stateRoot: root };

    // Before digestTime inside quietHours: nothing pending yet.
    await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 1, 22, 30), runCommand });
    assert.equal(store.kvGet('attention:pending-digest-date'), null);

    // At 23:30 inside quietHours: digestTime is due, so pending-digest-date is recorded.
    const held = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 1, 23, 30), runCommand });
    assert.equal(held.digestSent, false);
    assert.equal(store.kvGet('attention:pending-digest-date'), '2026-12-01');
    assert.equal(store.kvGet('attention:last-digest-date'), null);

    // Next morning at 07:30 (outside quietHours, even though 07:30 < 23:00): pending digest is delivered.
    const morning = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 2, 7, 30), runCommand });
    assert.equal(morning.digestSent, true);
    assert.equal(sent.filter((p) => p.kind === 'digest').length, 1);
    assert.equal(store.kvGet('attention:pending-digest-date'), null);
    assert.equal(store.kvGet('attention:last-digest-date'), '2026-12-01');

    // Later that morning: no duplicate digest.
    const later = await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 2, 9, 0), runCommand });
    assert.equal(later.digestSent, false);
    assert.equal(sent.filter((p) => p.kind === 'digest').length, 1);

    // That night at 23:30: next day's digest becomes pending.
    await notifyTick(store, cfg, settings, { now: atLocal(2026, 12, 2, 23, 30), runCommand });
    assert.equal(store.kvGet('attention:pending-digest-date'), '2026-12-02');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('notifyTick bounds per-tick execution with deadlineMs and leaves un-attempted items for the next tick', async () => {
  const { root, store } = fresh('deadline');
  try {
    const items = [
      makeItem(store, 'Task 1'),
      makeItem(store, 'Task 2'),
      makeItem(store, 'Task 3'),
    ];
    for (const item of items) parkItem(store, item.id, 'waiting', 'test', 'needs-input');
    const settings = withAttention(store, { notify: { command: ['node', 'sink.mjs'] } });
    const sent = [];
    const runCommand = async (payload) => {
      await new Promise((r) => setTimeout(r, 40));
      sent.push(payload.item);
    };

    const tick1 = await notifyTick(store, { stateRoot: root }, settings, { deadlineMs: 55, runCommand });
    assert.ok(tick1.sent >= 1 && tick1.sent < 3, `expected partial delivery under tight deadline, got ${tick1.sent}`);

    const tick2 = await notifyTick(store, { stateRoot: root }, settings, { deadlineMs: 5000, runCommand });
    assert.equal(tick1.sent + tick2.sent, 3);
    assert.deepEqual([...new Set(sent)].sort(), items.map((i) => i.id).sort());
    assert.equal(sent.length, 3);

    // Also verify queued flush preserves un-attempted items when deadlineMs is hit.
    for (const item of items) {
      requeueItem(store, item.id, 'owner');
      parkItem(store, item.id, 'quiet again', 'test', 'needs-input');
    }
    const quietSettings = withAttention(store, { notify: { command: ['node', 'sink.mjs'] }, quietHours: '22:00-07:00' });
    const qTick = await notifyTick(store, { stateRoot: root }, quietSettings, { now: atLocal(2026, 12, 1, 23, 30), runCommand });
    assert.equal(qTick.queued, 3);
    const flushedItems = [];
    const slowFlush = async (payload) => {
      await new Promise((r) => setTimeout(r, 40));
      flushedItems.push(payload.item);
    };
    const f1 = await notifyTick(store, { stateRoot: root }, quietSettings, { now: atLocal(2026, 12, 2, 7, 30), deadlineMs: 55, runCommand: slowFlush });
    assert.ok(f1.flushed >= 1 && f1.flushed < 3, `expected partial flush under tight deadline, got ${f1.flushed}`);
    assert.equal(JSON.parse(store.kvGet('attention:queued')).length, 3 - f1.flushed);
    const f2 = await notifyTick(store, { stateRoot: root }, quietSettings, { now: atLocal(2026, 12, 2, 7, 35), deadlineMs: 5000, runCommand: slowFlush });
    assert.equal(f1.flushed + f2.flushed, 3);
    assert.equal(store.kvGet('attention:queued'), '[]');
    assert.deepEqual([...new Set(flushedItems)].sort(), items.map((i) => i.id).sort());
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('macOS toast uses osascript with env vars only and logs failures without retry loop', async () => {
  const { root, store } = fresh('darwin-toast');
  try {
    const hostileTitle = 'Evil" & do shell script "whoami';
    const item = makeItem(store, hostileTitle);
    parkItem(store, item.id, 'waiting', 'test', 'needs-input');
    const settings = withAttention(store, { notify: { toast: true } });

    const spec = toastProcessSpec(
      { kind: 'attention', title: hostileTitle, reason: 'parked:needs-input', action: 'requeue' },
      'darwin',
    );
    assert.equal(spec.argv[0], 'osascript');
    assert.equal(spec.argv[1], '-e');
    assert.match(spec.argv[2], /system attribute "ORCH_NOTIFY_TITLE"/);
    assert.match(spec.argv[2], /system attribute "ORCH_NOTIFY_BODY"/);
    assert.equal(spec.argv[2].includes(hostileTitle), false);
    assert.equal(spec.env.ORCH_NOTIFY_TITLE, hostileTitle);
    assert.equal(spec.env.ORCH_NOTIFY_BODY, 'parked:needs-input (action: requeue)');

    let attempts = 0;
    const runToast = async (payload) => {
      attempts += 1;
      await defaultToast(payload, {
        platform: 'darwin',
        run: async () => {
          throw new Error('osascript exited with code 1');
        },
      });
    };

    const first = await notifyTick(store, { stateRoot: root }, settings, { runToast });
    assert.equal(first.sent, 1);
    assert.equal(attempts, 1);
    const errors = notifyErrors(store);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].channel, 'toast');
    assert.match(errors[0].error, /osascript exited with code 1/);

    // Next tick does not retry in a loop.
    const second = await notifyTick(store, { stateRoot: root }, settings, { runToast });
    assert.equal(second.sent, 0);
    assert.equal(attempts, 1);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('orch foreman settings configures and strictly validates attention via CLI flags', async () => {
  const { root, store } = fresh('cli-settings');
  store.close();
  try {
    const run = (...args) => orch(['foreman', 'settings', '--state-root', root, ...args]);

    const jsonRes = await run(
      '--attention',
      JSON.stringify({ notify: { toast: true }, quietHours: '22:00-07:00' }),
      '--json',
    );
    assert.equal(jsonRes.code, 0, jsonRes.stderr);
    assert.deepEqual(JSON.parse(jsonRes.stdout).attention, {
      notify: { toast: true, command: null },
      quietHours: '22:00-07:00',
      digestTime: null,
      guiUrl: null,
    });

    const convRes = await run(
      '--attention-command',
      JSON.stringify(['node', 'sink.mjs']),
      '--digest-time',
      '08:30',
      '--gui-url',
      'https://example.invalid/gui#tab',
      '--quiet-hours',
      '23:00-06:00',
      '--json',
    );
    assert.equal(convRes.code, 0, convRes.stderr);
    const expected = {
      notify: { toast: true, command: ['node', 'sink.mjs'] },
      quietHours: '23:00-06:00',
      digestTime: '08:30',
      guiUrl: 'https://example.invalid/gui#tab',
    };
    assert.deepEqual(JSON.parse(convRes.stdout).attention, expected);

    const badCases = [
      ['--attention', '{not-json'],
      ['--attention', '"nope"'],
      ['--attention-toast', 'yes'],
      ['--attention-command', '[]'],
      ['--quiet-hours', '9:00-17:00'],
      ['--digest-time', '8:00'],
      ['--gui-url', 'ftp://example.invalid'],
    ];
    for (const args of badCases) {
      const bad = await run(...args);
      assert.notEqual(bad.code, 0, `expected failure for ${args.join(' ')}`);
      assert.match(bad.stderr + bad.stdout, /attention/);
    }

    // Rejected CLI patches must leave the valid settings intact.
    const afterBad = await run('--json');
    assert.equal(afterBad.code, 0, afterBad.stderr);
    assert.deepEqual(JSON.parse(afterBad.stdout).attention, expected);

    const cleared = await run(
      '--attention-toast',
      'false',
      '--attention-command',
      'off',
      '--quiet-hours',
      'off',
      '--digest-time',
      'off',
      '--gui-url',
      'off',
      '--json',
    );
    assert.equal(cleared.code, 0, cleared.stderr);
    assert.deepEqual(JSON.parse(cleared.stdout).attention, DEFAULT_SETTINGS.attention);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('notifyTick honors foremanRunning=true to skip lock probe and short-circuits disabled idle ticks', async () => {
  const { root, store } = fresh('daemon-fast-path');
  try {
    store.event('foreman-started', { actor: 'foreman', data: { pid: 99999 } });

    // Disabled channels + no prior attention:notified returns zeroed summary without probing.
    const idleRes = await notifyTick(store, { stateRoot: root }, DEFAULT_SETTINGS);
    assert.deepEqual(idleRes, { sent: 0, queued: 0, flushed: 0, digestSent: false });
    assert.equal(store.kvGet('attention:notified'), null);

    // Enabled channel + foremanRunning:true suppresses foreman-stopped-unexpectedly probe.
    const settings = withAttention(store, { notify: { command: ['node', 'sink.mjs'] } });
    const sent = [];
    const runCommand = async (payload) => { sent.push(payload); };
    const daemonTick = await notifyTick(store, { stateRoot: root }, settings, { foremanRunning: true, runCommand });
    assert.deepEqual(daemonTick, { sent: 0, queued: 0, flushed: 0, digestSent: false });
    assert.equal(sent.length, 0);

    // Omitting foremanRunning falls back to probing the lock and detects stopped daemon.
    const outsideTick = await notifyTick(store, { stateRoot: root }, settings, { runCommand });
    assert.equal(outsideTick.sent, 1);
    assert.equal(sent[0].reason, 'foreman-stopped-unexpectedly');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('notifyTick rechecks quiet hours before each delivery and queues remaining entries across boundary', async () => {
  const { root, store } = fresh('quiet-boundary');
  try {
    const a = makeItem(store, 'First boundary item');
    const b = makeItem(store, 'Second boundary item');
    parkItem(store, a.id, 'question 1', 'foreman', 'needs-input');
    parkItem(store, b.id, 'question 2', 'foreman', 'needs-input');
    const settings = withAttention(store, {
      notify: { command: ['node', 'sink.mjs'] },
      quietHours: '22:00-06:00',
      digestTime: '21:00',
    });
    const sent = [];
    const boundary = new Date(2026, 11, 1, 21, 59, 59, 500);
    const res = await notifyTick(store, { stateRoot: root }, settings, {
      now: boundary,
      foremanRunning: true,
      runCommand: async (payload) => {
        sent.push(payload);
        if (sent.length === 1) await new Promise((r) => setTimeout(r, 600));
      },
    });
    assert.equal(res.sent, 1);
    assert.equal(res.queued, 1);
    assert.equal(res.digestSent, false);
    assert.equal(sent.length, 1);
    const queued = JSON.parse(store.kvGet('attention:queued') || '[]');
    assert.equal(queued.length, 1);
    assert.equal(store.kvGet('attention:pending-digest-date'), '2026-12-01');
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('notifyTick rechecks quiet hours and deadline after a slow digest build', async (t) => {
  const { root, store } = fresh('digest-post-build');
  try {
    let wallClock = Date.now();
    t.mock.method(Date, 'now', () => wallClock);
    let digestDelayHits = 0;
    const slowStore = (delayMs) => new Proxy(store, {
      get(target, prop) {
        if (prop === 'q') {
          return (sql) => {
            if (typeof sql === 'string' && sql.includes("'item-done'")) {
              digestDelayHits += 1;
              wallClock += delayMs;
            }
            return target.q(sql);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const quietSettings = withAttention(store, {
      notify: { command: ['node', 'sink.mjs'] },
      quietHours: '22:00-06:00',
      digestTime: '21:00',
    });
    const sent = [];
    const runCommand = async (payload) => { sent.push(payload); };

    // Digest starts 500ms before quiet hours and finishes inside them: nothing delivered, pending date recorded.
    const quietRes = await notifyTick(slowStore(600), { stateRoot: root }, quietSettings, {
      now: new Date(2026, 11, 1, 21, 59, 59, 500),
      foremanRunning: true,
      runCommand,
    });
    assert.equal(digestDelayHits, 1);
    assert.equal(quietRes.digestSent, false);
    assert.equal(sent.length, 0);
    assert.equal(store.kvGet('attention:pending-digest-date'), '2026-12-01');
    assert.equal(store.kvGet('attention:last-digest-date'), null);

    // The next digest build runs outside quiet hours and crosses both the deadline and midnight.
    store.kvDelete('attention:pending-digest-date');
    const daySettings = withAttention(store, {
      notify: { command: ['node', 'sink.mjs'] },
      quietHours: null,
      digestTime: '08:00',
    });
    const deadlineRes = await notifyTick(slowStore(600), { stateRoot: root }, daySettings, {
      now: new Date(2026, 11, 1, 23, 59, 59, 500),
      deadlineMs: 300,
      foremanRunning: true,
      runCommand,
    });
    assert.equal(digestDelayHits, 2);
    assert.equal(deadlineRes.digestSent, false);
    assert.equal(sent.length, 0);
    assert.equal(store.kvGet('attention:last-digest-date'), null);
    assert.equal(store.kvGet('attention:pending-digest-date'), '2026-12-01');

    // The next tick runs before the new local day's scheduled digest.
    const nextOptions = { now: atLocal(2026, 12, 2, 0, 5), foremanRunning: true, runCommand };
    const nextRes = await notifyTick(store, { stateRoot: root }, daySettings, nextOptions);
    assert.equal(nextRes.digestSent, true);
    assert.equal(sent.filter((p) => p.kind === 'digest').length, 1);
    assert.equal(store.kvGet('attention:last-digest-date'), '2026-12-01');
    assert.equal(store.kvGet('attention:pending-digest-date'), null);

    const later = await notifyTick(store, { stateRoot: root }, daySettings, nextOptions);
    assert.equal(later.digestSent, false);
    assert.equal(sent.filter((p) => p.kind === 'digest').length, 1);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('notifyTick records a due digest when the deadline has already expired', async () => {
  const { root, store } = fresh('digest-expired-before-build');
  try {
    const settings = withAttention(store, {
      notify: { command: ['node', 'sink.mjs'] },
      digestTime: '08:00',
    });
    const sent = [];
    const runCommand = async (payload) => { sent.push(payload); };
    const cfg = { stateRoot: root };
    const held = await notifyTick(store, cfg, settings, {
      now: atLocal(2026, 12, 1, 12, 0),
      deadlineMs: 0,
      foremanRunning: true,
      runCommand,
    });
    assert.equal(held.digestSent, false);
    assert.equal(sent.length, 0);
    assert.equal(store.kvGet('attention:pending-digest-date'), '2026-12-01');
    assert.equal(store.kvGet('attention:last-digest-date'), null);

    const nextRes = await notifyTick(store, cfg, settings, {
      now: atLocal(2026, 12, 2, 0, 5),
      foremanRunning: true,
      runCommand,
    });
    assert.equal(nextRes.digestSent, true);
    assert.equal(sent.filter((p) => p.kind === 'digest').length, 1);
    assert.equal(store.kvGet('attention:last-digest-date'), '2026-12-01');
    assert.equal(store.kvGet('attention:pending-digest-date'), null);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('notification children do not inherit WORKER_ENV_ALWAYS_DELETE variables such as IGM_CONTROL_KEY', async () => {
  const { root, store } = fresh('strip-control-key');
  const prev = process.env.IGM_CONTROL_KEY;
  process.env.IGM_CONTROL_KEY = 'secret-gateway-control-key';
  try {
    const probe = path.join(root, 'probe.mjs');
    const out = path.join(root, 'env-check.json');
    fs.writeFileSync(
      probe,
      "import fs from 'node:fs';\n" +
        "const keys = Object.keys(process.env).filter((k) => k.toUpperCase() === 'IGM_CONTROL_KEY');\n" +
        "fs.writeFileSync(process.argv[2], JSON.stringify({ defined: process.env.IGM_CONTROL_KEY !== undefined, keys }));\n",
    );
    const item = makeItem(store, 'Secret check task');
    parkItem(store, item.id, 'waiting on operator', 'test', 'needs-input');
    const settings = withAttention(store, { notify: { command: [process.execPath, probe, out] } });

    const result = await notifyTick(store, { stateRoot: root }, settings, { foremanRunning: true });
    assert.equal(result.sent, 1);
    assert.deepEqual(notifyErrors(store), []);
    const seen = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(seen.defined, false);
    assert.deepEqual(seen.keys, []);

    for (const platform of ['win32', 'darwin']) {
      const spec = toastProcessSpec(
        { kind: 'attention', title: 'Secret check task', reason: 'parked:needs-input', action: 'requeue' },
        platform,
      );
      assert.equal(
        Object.keys(spec.env || {}).some((k) => k.toUpperCase() === 'IGM_CONTROL_KEY'),
        false,
        `${platform} toast env must not contain IGM_CONTROL_KEY`,
      );
    }
  } finally {
    if (prev === undefined) delete process.env.IGM_CONTROL_KEY;
    else process.env.IGM_CONTROL_KEY = prev;
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('NOTIFY_ENV_ALWAYS_DELETE matches WORKER_ENV_ALWAYS_DELETE in keeper.mjs', () => {
  const keeperText = fs.readFileSync(new URL('../src/keeper.mjs', import.meta.url), 'utf8');
  const match = keeperText.match(/WORKER_ENV_ALWAYS_DELETE\s*=\s*Object\.freeze\(\s*\[([^\]]*)\]\s*\)/);
  assert.ok(match, 'WORKER_ENV_ALWAYS_DELETE = Object.freeze([...]) must exist in keeper.mjs');
  const keeperList = [...match[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(keeperList.length > 0, 'WORKER_ENV_ALWAYS_DELETE must not be empty');
  assert.deepEqual([...NOTIFY_ENV_ALWAYS_DELETE], keeperList);
});

test('notifyTick delivers and deduplicates plan-level plan-review notifications (L4-1)', async () => {
  const { root, store } = fresh('plan-review-notify');
  try {
    const sent = [];
    const hash = 'c'.repeat(64);
    store.q("INSERT INTO plans(id, project, goal, sha256, state, actor, at, branch, base, base_sha, head_sha) VALUES (?,?,?,?,'plan-review','test',?,?,?,?,?)")
      .run('alpha-plan-0001', 'alpha', 'g1', hash, '2026-12-01T10:00:00.000Z', 'orch/plan/alpha-plan-0001', 'main', 'a'.repeat(40), 'b'.repeat(40));
    store.event('plan-review', { actor: 'foreman', data: { plan: 'alpha-plan-0001', project: 'alpha' } });

    const settings = {
      ...readSettings(store),
      attention: { notify: { toast: true, command: null }, quietHours: null, digestTime: null, guiUrl: null },
    };
    const r1 = await notifyTick(store, { stateRoot: root }, settings, { foremanRunning: true, runToast: async (p) => { sent.push(p); } });
    assert.equal(r1.sent, 1);
    assert.equal(sent[0].plan, 'alpha-plan-0001');
    assert.equal(sent[0].reason, 'plan-review');
    assert.equal(sent[0].action, 'review-plan');

    // Steady-state tick deduplicates
    const r2 = await notifyTick(store, { stateRoot: root }, settings, { foremanRunning: true, runToast: async (p) => { sent.push(p); } });
    assert.equal(r2.sent, 0);

    // Fresh plan-review event for the same plan fires again via event seq
    store.event('plan-review', { actor: 'foreman', data: { plan: 'alpha-plan-0001', project: 'alpha' } });
    const r3 = await notifyTick(store, { stateRoot: root }, settings, { foremanRunning: true, runToast: async (p) => { sent.push(p); } });
    assert.equal(r3.sent, 1);

    // pr-feedback-pending notifies and deduplicates
    store.q("INSERT INTO plans(id, project, goal, sha256, state, actor, at, branch, base, base_sha, head_sha, pr_number) VALUES (?,?,?,?,'pr-open','test',?,?,?,?,?,22)")
      .run('alpha-plan-0002', 'alpha', 'g1', hash, '2026-12-01T11:00:00.000Z', 'orch/plan/alpha-plan-0002', 'main', 'a'.repeat(40), 'b'.repeat(40));
    store.kvSet('plan-pr-feedback:alpha-plan-0002', JSON.stringify({ pendingBlocking: true, lastHeadSha: 'b'.repeat(40) }));
    store.event('pr-feedback-received', { actor: 'foreman', data: { plan: 'alpha-plan-0002', count: 1, round: 1 } });
    const r4 = await notifyTick(store, { stateRoot: root }, settings, { foremanRunning: true, runToast: async (p) => { sent.push(p); } });
    assert.equal(r4.sent, 1);
    assert.equal(sent.at(-1).reason, 'pr-feedback-pending');

    // delivery-blocked notifies on transition and stays suppressed across repeated delivery-tick retries
    store.q("INSERT INTO plans(id, project, goal, sha256, state, actor, at, branch, base, base_sha, head_sha, pr_number) VALUES (?,?,?,?,'pr-open','test',?,?,?,?,?,23)")
      .run('alpha-plan-0003', 'alpha', 'g1', hash, '2026-12-01T11:30:00.000Z', 'orch/plan/alpha-plan-0003', 'main', 'a'.repeat(40), 'b'.repeat(40));
    store.kvSet('plan-delivery-state:alpha-plan-0003', JSON.stringify({
      status: 'pr-closed',
      headSha: 'b'.repeat(40),
      at: '2026-12-01T11:31:00.000Z',
      since: '2026-12-01T11:31:00.000Z',
    }));
    store.event('delivery-blocked', { actor: 'foreman', data: { plan: 'alpha-plan-0003', project: 'alpha', status: 'pr-closed', head_sha: 'b'.repeat(40) } });
    const r5 = await notifyTick(store, { stateRoot: root }, settings, { foremanRunning: true, runToast: async (p) => { sent.push(p); } });
    assert.equal(r5.sent, 1);
    assert.equal(sent.at(-1).plan, 'alpha-plan-0003');
    assert.equal(sent.at(-1).reason, 'delivery-blocked');
    assert.equal(sent.at(-1).action, 'resolve-delivery');

    store.event('delivery-tick', { actor: 'foreman', data: { plan: 'alpha-plan-0003', ok: false, stage: 'pr-open', action: 'pr-closed' } });
    const r6 = await notifyTick(store, { stateRoot: root }, settings, { foremanRunning: true, runToast: async (p) => { sent.push(p); } });
    assert.equal(r6.sent, 0);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
