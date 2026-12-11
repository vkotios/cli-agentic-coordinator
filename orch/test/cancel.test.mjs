// G5 — cancel tells the truth (amendment A3).
//
// `orch cancel` may report success ONLY with positive worker-death evidence: a
// readable post-kill table or the keeper's recorded exit. A refused kill is NOT
// evidence of death, and `cancel.json`
// is a request that can never make a live worker look terminal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeCase,
  orch,
  idFrom,
  waitFor,
  waitForStatus,
  keeperLines,
  readRunRecord,
  identityOf,
  killOwnedChecked, testReps } from './helpers.mjs';
import { probeFree } from '../src/lanepipe.mjs';
import { readProcessTable, verifyIdentity, observeDescendants } from '../src/procs.mjs';

const REPS = testReps(20, 'ORCH_G5_REPS');

function runArgs(c, extra = []) {
  return ['run', '--cli', 'fake', '--dir', c.work, '--handoff', c.handoffPath, '--lane', 'local', '--no-window', ...extra];
}

// The hold is only the worker's upper lifetime (every test cancels it). It must outlast
// the keeper's Windows identity retry (3 x 15 s queries + 2 x 2 s, about 49 s), or the
// worker can exit before its identity is recorded.
const HOLD_S = 90;

async function launch(c, holdS = HOLD_S, extra = []) {
  const r = await orch(runArgs(c, ['--flag', '--alive-marker', '--flag', '--hold', '--flag', String(holdS), ...extra]), c.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const id = idFrom(r.stdout);
  const workerPid = await waitFor(
    () => {
      const l = keeperLines(c.stateRoot, id).find((x) => x.event === 'spawned');
      return l ? l.worker_pid : null;
    },
    { timeoutMs: 20000, what: 'the worker pid' },
  );
  const workerCreatedAt = await waitFor(
    () => {
      const l = keeperLines(c.stateRoot, id).find((x) => x.event === 'worker-identity');
      return l ? l.worker_created_at : null;
    },
    // Windows retries a timed-out identity query (keeper.mjs), so the wait must cover
    // a failed attempt plus the retries, not just one 15 s query.
    { timeoutMs: 60000, what: 'the worker OS creation time' },
  );
  return { id, workerPid, workerCreatedAt };
}

function childReceiptPid(work, parentPid) {
  const file = path.join(work, `fake-child-${parentPid}.json`);
  try {
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    return receipt.parent_pid === parentPid && Number.isSafeInteger(receipt.child_pid) && receipt.child_pid > 0 ? receipt.child_pid : null;
  } catch (error) {
    if (error instanceof SyntaxError || ['ENOENT', 'EBUSY'].includes(error.code)) return null;
    throw error;
  }
}

test('G5 fixture: incomplete spawn receipts never supply a child identity', (t) => {
  const c = makeCase('g5-receipt');
  t.after(() => c.cleanup());
  const file = path.join(c.work, 'fake-child-41.json');
  fs.writeFileSync(file, '{"parent_pid":41,');
  assert.equal(childReceiptPid(c.work, 41), null);
  fs.writeFileSync(file, JSON.stringify({ parent_pid: 41, child_pid: 42 }));
  assert.equal(childReceiptPid(c.work, 41), 42);
  fs.writeFileSync(file, JSON.stringify({ parent_pid: 40, child_pid: 42 }));
  assert.equal(childReceiptPid(c.work, 41), null);
});

test(`G5/TE: cancel at ${REPS} randomised offsets -> never 'cancelled' without a verified-gone worker`, { timeout: 25 * 60 * 1000 }, async (t) => {
  const c = makeCase('g5');
  t.after(() => c.cleanup());
  const dist = { cancelled: 0, unconfirmed: 0, offsets: [], laneFreed: 0 };

  for (let rep = 0; rep < REPS; rep++) {
    const { id, workerPid, workerCreatedAt } = await launch(c, HOLD_S);
    const offset = Math.round(Math.random() * 1500);
    dist.offsets.push(offset);
    await new Promise((r) => setTimeout(r, offset));

    const res = await orch(['cancel', id, '--json'], c.env);
    const out = JSON.parse(res.stdout);
    const after = await identityOf(workerPid, workerCreatedAt);

    if (out.cancel_state === 'cancelled') {
      dist.cancelled++;
      assert.equal(res.code, 0);
      assert.ok(['gone', 'mismatch'].includes(after), `rep ${rep}: 'cancelled' was claimed while the worker verifies ${after}`);
      assert.equal(out.kill_verdict, 'match', 'a refused kill cannot confirm cancellation');
      const trail = keeperLines(c.stateRoot, id);
      const exit = trail.find((line) => line.event === 'worker-exit');
      const bound = trail.some((line) => line.event === 'worker-identity' && line.worker_pid === workerPid && line.worker_created_at === workerCreatedAt);
      const recordedExit = out.exit_recorded === true && exit && bound;
      assert.ok(out.worker_identity_after === 'gone' || recordedExit, `rep ${rep}: no post-kill verification: ${res.stdout}`);
      if (recordedExit) {
        const request = JSON.parse(fs.readFileSync(path.join(c.stateRoot, 'runs', id, 'cancel.json'), 'utf8'));
        assert.ok(Date.parse(exit.at) >= Date.parse(request.requested_at), 'a stale exit cannot confirm this cancellation');
      }
      assert.deepEqual(out.survivors, []);
    } else {
      dist.unconfirmed++;
      assert.equal(res.code, 3, `rep ${rep}: an unconfirmed cancel must exit 3`);
      assert.match(res.stdout, /unconfirmed/);
    }
    // The lane must be released once the worker is gone.
    if (['gone', 'mismatch'].includes(after)) {
      const free = await waitFor(async () => (await probeFree(c.lanePipe)).free, { timeoutMs: 20000, what: 'lane free after cancel' });
      if (free) dist.laneFreed++;
    }
    // And the record must be terminal only because the worker really ended.
    const rec = await waitForStatus(c.stateRoot, id, ['cancelled', 'failed', 'interrupted', 'completed'], { timeoutMs: 40000 });
    assert.ok(keeperLines(c.stateRoot, id).some((l) => l.event === 'worker-exit'), `rep ${rep}: terminal without a worker-exit line`);
    assert.ok(['cancelled', 'failed'].includes(rec.status), `rep ${rep}: unexpected terminal status ${rec.status}`);
  }
  console.log(`G5 distribution over ${REPS} reps: cancelled=${dist.cancelled} unconfirmed=${dist.unconfirmed} laneFreed=${dist.laneFreed}`);
  console.log(`  cancel offsets ms: ${dist.offsets.join(',')}`);
  assert.equal(dist.cancelled + dist.unconfirmed, REPS);
});

test('G5: PID-REUSE simulation -> no kill at all, `unconfirmed`, and the worker is still alive', { timeout: 180000 }, async (t) => {
  const c = makeCase('g5-pidreuse');
  t.after(() => c.cleanup());
  const { id, workerPid, workerCreatedAt } = await launch(c, HOLD_S);

  // Simulate a stale record: the pid is right, the recorded OS creation time is not.
  // (Exactly what a recycled pid looks like from the outside.)
  const keeperFile = path.join(c.stateRoot, 'runs', id, 'keeper.ndjson');
  fs.appendFileSync(
    keeperFile,
    JSON.stringify({ event: 'worker-identity', worker_pid: workerPid, worker_created_at: workerCreatedAt.replace(/:\d+$/, ':1'), at: new Date().toISOString() }) + '\n',
  );

  const res = await orch(['cancel', id, '--json'], c.env);
  const out = JSON.parse(res.stdout);
  assert.equal(out.kill_verdict, 'mismatch', `the kill should have been REFUSED on identity: ${res.stdout}`);
  assert.equal(out.killed, false);
  assert.equal(out.cancel_state, 'unconfirmed-identity-mismatch');
  assert.equal(res.code, 3);
  assert.match(res.stdout, /unconfirmed/);

  // r2-8 / r3-4: a refused kill is not evidence of death. The worker is untouched...
  assert.equal(await identityOf(workerPid, workerCreatedAt), 'match', 'the worker was killed despite an identity mismatch');
  // ...and the run is NOT terminal.
  const st = await orch(['status', id, '--json'], c.env);
  const row = JSON.parse(st.stdout).runs[0];
  assert.equal(row.cancel_requested, true, 'the request is recorded...');
  assert.ok(!['cancelled', 'completed', 'failed'].includes(row.record_status), `...but it must not terminalize a live worker: ${row.record_status}`);
  assert.equal(row.derived_status, 'running', 'a mismatch is NOT evidence that our worker died (A3)');
  assert.match(row.derived_reason, /cancel-requested-worker-not-confirmed-gone/);

  // Clean up the run properly: repair the record and cancel for real.
  fs.appendFileSync(
    keeperFile,
    JSON.stringify({ event: 'worker-identity', worker_pid: workerPid, worker_created_at: workerCreatedAt, at: new Date().toISOString() }) + '\n',
  );
  fs.rmSync(path.join(c.stateRoot, 'runs', id, 'cancel.json'), { force: true });
  const real = await orch(['cancel', id, '--json'], c.env);
  assert.equal(JSON.parse(real.stdout).cancel_state, 'cancelled');
});

test('G5: concurrent cancels are serialised by `wx`; the loser prints the standing request and changes nothing', { timeout: 180000 }, async (t) => {
  const c = makeCase('g5-concurrent');
  t.after(() => c.cleanup());
  const { id, workerPid, workerCreatedAt } = await launch(c, HOLD_S);
  const [a, b] = await Promise.all([orch(['cancel', id, '--json'], c.env), orch(['cancel', id, '--json'], c.env)]);
  const outs = [JSON.parse(a.stdout), JSON.parse(b.stdout)];
  assert.equal(outs.filter((o) => o.first_requester === true).length, 1, 'exactly one cancel process may create cancel.json');
  assert.ok(['gone', 'mismatch'].includes(await identityOf(workerPid, workerCreatedAt)));
  const rec = await waitForStatus(c.stateRoot, id, ['cancelled', 'failed'], { timeoutMs: 40000 });
  assert.ok(['cancelled', 'failed'].includes(rec.status));
});

test('G5: cancel with NO recorded worker identity refuses to kill and says so', { timeout: 120000 }, async (t) => {
  const c = makeCase('g5-noidentity');
  t.after(() => c.cleanup());
  // A run that was refused at Phase A has no worker at all.
  const r = await orch(runArgs(c), { ...c.env, ORCH_FAKE_EXE: path.join(c.base, 'nope.exe') });
  assert.notEqual(r.code, 0);
  const id = fs.readdirSync(path.join(c.stateRoot, 'runs')).sort().pop();
  const res = await orch(['cancel', id, '--json'], c.env);
  const out = JSON.parse(res.stdout);
  assert.equal(out.cancel_state, 'unconfirmed-no-identity');
  assert.equal(res.code, 3);
  assert.match(res.stdout, /no worker pid was ever recorded|unconfirmed/);
});

test('G5/T4: cancel leaves no non-detached descendant behind, and says that /T reached the tree', { timeout: 180000 }, async (t) => {
  const c = makeCase('g5-tree');
  const strays = [];
  let fixtureTreeVerified = false;
  t.after(async () => {
    // If discovery was uncertain, retain evidence and rely on the unchanged fake
    // workers' self-destruct backstop. Never clean up by an unverified PID.
    if (!fixtureTreeVerified) return;
    for (const s of strays) {
      const result = await killOwnedChecked(s.pid, s.createdAt);
      const verdict = await identityOf(s.pid, s.createdAt);
      assert.ok(['gone', 'mismatch'].includes(verdict), `fixture cleanup unconfirmed: ${JSON.stringify({ ...s, result, verdict })}`);
    }
    c.cleanup();
  });
  const spawnReceipt = path.join(c.base, 'worker-spawn.json');
  const { id, workerPid, workerCreatedAt } = await launch(c, HOLD_S, ['--flag', '--grandchild', '--flag', '--spawn-receipt', '--flag', spawnReceipt]);
  const fixture = await waitFor(() => { try { const r=JSON.parse(fs.readFileSync(spawnReceipt,'utf8'));return Number.isSafeInteger(r.worker_pid)&&r.worker_pid>0&&Number.isSafeInteger(r.parent_pid)&&r.parent_pid>0?r:null; } catch { return null; } }, {timeoutMs:5000,what:'the explicit fake worker launch receipt'});
  const fakePid = fixture.worker_pid;
  if (process.platform !== 'win32') assert.equal(fixture.parent_pid, workerPid, 'the fixture must be the recorded supervisor\'s own child');
  else assert.equal(fakePid, workerPid, 'the fixture must be the directly recorded worker');
  // Require the fixture's own spawn receipts, not every PPID neighbour (which also
  // includes OS console helpers and can refer to an older process incarnation).
  const childPid = await waitFor(() => childReceiptPid(c.work, fakePid), { timeoutMs: 5000, what: 'the fake worker child spawn receipt' });
  const grandchildPid = await waitFor(() => childReceiptPid(c.work, childPid), { timeoutMs: 5000, what: 'the fake worker grandchild spawn receipt' });
  const full = await readProcessTable({ deadlineMs: 6000 });
  const observed = observeDescendants(workerPid, workerCreatedAt, full);
  assert.equal(observed.rootVerified, true, JSON.stringify(observed));
  const before = [childPid, grandchildPid].map(pid => {
    const entry = observed.candidates.find(p => p.pid === pid && p.ancestry === 'verified');
    assert.ok(entry, `spawned fixture descendant ${pid} has no verified process ancestry: ${JSON.stringify(observed)}`);
    return entry;
  });
  for (const d of before) strays.push({ pid: d.pid, createdAt: d.createdAt });
  if (process.platform !== 'win32') {
    const launched = observed.candidates.find(p => p.pid === fakePid && p.ancestry === 'verified');
    assert.ok(launched, 'the fixture launch receipt also needs verified native ancestry');
    assert.equal(launched.ppid, workerPid);
  }
  assert.equal(before[0].ppid, fakePid);
  assert.equal(before[1].ppid, childPid);
  fixtureTreeVerified = true;

  const res = await orch(['cancel', id, '--json'], c.env);
  const out = JSON.parse(res.stdout);
  assert.equal(out.cancel_state, 'cancelled', res.stdout);
  assert.match(String(out.note), process.platform !== 'win32' ? /verified worker process group/ : /tree kill also ends descendants/, 'the platform-specific cancellation scope must be stated in the output');
  const human = await orch(['cancel', id], c.env); // already terminal now, but the text path must carry it too
  assert.equal(human.code, 0);
  assert.ok(['gone', 'mismatch'].includes(await identityOf(workerPid, workerCreatedAt)));
  const after = await readProcessTable({ deadlineMs: 6000, pids: before.map((d) => d.pid) });
  for (const d of before) {
    const v = verifyIdentity(d.pid, d.createdAt, after).verdict;
    assert.ok(['gone', 'mismatch'].includes(v), `a non-detached descendant survived the tree kill: ${JSON.stringify({ workerPid, workerCreatedAt, before, after, cancel: out })}`);
  }
});

test('cancel of an already-terminal run is a no-op that exits 0', { timeout: 120000 }, async (t) => {
  const c = makeCase('g5-terminal');
  t.after(() => c.cleanup());
  const r = await orch(runArgs(c), c.env);
  const id = idFrom(r.stdout);
  await waitForStatus(c.stateRoot, id, ['completed', 'failed'], { timeoutMs: 40000 });
  const res = await orch(['cancel', id, '--json'], c.env);
  assert.equal(res.code, 0);
  assert.equal(JSON.parse(res.stdout).cancel_state, 'already-terminal');
  assert.ok(!fs.existsSync(path.join(c.stateRoot, 'runs', id, 'cancel.json')), 'no cancel request should be created for a finished run');
});
