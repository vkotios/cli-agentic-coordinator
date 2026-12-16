// Opt-in diagnostic. Run the same file on a hosted Windows runner and a workstation:
// node orch/tools/bench-windows.mjs
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { KIT, makeCase, orch, idFrom, waitFor, keeperLines, identityOf, spawnedIdentity } from '../test/helpers.mjs';
import { g, commitAll } from '../test/wf-helpers.mjs';
import { Store } from '../src/foreman/store.mjs';

if (process.platform !== 'win32') throw Error('Requires a Windows host');
if (process.env.ORCH_KEEP_TEST_DIRS === '1') throw Error('Run with normal fixture cleanup');
const samples = new Map();
const errors = [];
async function timed(key, fn) {
  const start = performance.now();
  try {
    const value = await fn();
    if (!samples.has(key)) samples.set(key, []);
    samples.get(key).push(Math.round(performance.now() - start));
    return value;
  } catch (e) {
    errors.push({ key, code: e.code ?? e.name, message: String(e?.message ?? '').split(/\r?\n/)[0].slice(0, 300) });
    throw e;
  }
}
const run = (cmd, args) => execFileSync(cmd, args, { cwd: KIT, timeout: 30000, encoding: 'utf8', windowsHide: true }).trim();
const ps = command => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]);
const cli = async (c, args) => {
  const result = await orch(args, c.env, { timeout: 60000 });
  assert.equal(result.code, 0, 'fixture CLI ' + args[0] + ': ' + String(result.stderr ?? '').split(/\r?\n/)[0].slice(0, 300));
  return result.stdout;
};

async function fixture() {
  const c = makeCase('windows-bench');
  const wt = path.join(c.base, 'checkout');
  const release = path.join(c.base, 'release');
  try {
    await timed('init', () => g(c.work, 'init', '-q', '-b', 'main'));
    g(c.work, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(c.work, 'a.txt'), 'fixture\n');
    await timed('commit', () => commitAll(c.work, 'fixture'));
    await timed('worktreeAdd', () => g(c.work, 'worktree', 'add', '--detach', '-q', wt, 'HEAD'));
    await timed('worktreeRemove', () => g(c.work, 'worktree', 'remove', wt));
    await timed('sqlite', () => Store.open(c.stateRoot).close());
    const id = idFrom(await timed('launch', () => cli(c, ['run', '--cli', 'fake', '--dir', c.work,
      '--handoff', c.handoffPath, '--no-window', '--flag', '--wait-for-file', '--flag', release])));
    const trail = () => keeperLines(c.stateRoot, id);
    const created = await waitFor(() => trail().find(l => l.event === 'worker-identity')?.worker_created_at,
      { timeoutMs: 30000, what: 'worker identity' });
    const pid = trail().find(l => l.event === 'spawned').worker_pid;
    const spawned = spawnedIdentity(c.stateRoot, id);
    assert.equal(await timed('identity', () => identityOf(pid, created)), 'match');
    await timed('status', () => cli(c, ['status', id, '--json']));
    await timed('cancel', () => cli(c, ['cancel', id, '--json']));
    await timed('exit', async () => {
      await waitFor(() => trail().some(l => l.event === 'keeper-exit'), { timeoutMs: 60000 });
      for (const [p, birth] of [[pid, created], [spawned.keeper_pid, spawned.keeper_created_at],
        [spawned.monitor_pid, spawned.monitor_created_at]]) {
        assert.ok(p && birth, 'missing fixture identity');
        await waitFor(async () => ['gone', 'mismatch'].includes(await identityOf(p, birth)),
          { timeoutMs: 30000, what: 'confirmed fixture exit' });
      }
    });
  } finally {
    try { fs.writeFileSync(release, ''); } catch { /* cleanup below still cancels the worker */ }
    let leak = null;
    try {
      await timed('cleanup', () => c.cleanup());
      if (fs.existsSync(c.base) || fs.existsSync(c.laneDirLocal)) leak = 'fixture cleanup incomplete';
    } catch (e) {
      leak = 'fixture cleanup failed: ' + (e?.message ?? e);
    }
    if (leak) errors.push({ key: 'cleanup', code: leak });
    // A leak is reported, never thrown from here: it must not replace the
    // original fixture failure that brought us into the finally block.
  }
}

const host = { revision: g(KIT, 'rev-parse', 'HEAD').trim(), runner: process.env.ImageVersion ?? 'local',
  build: os.release(), cpu: os.cpus()[0].model, cores: os.availableParallelism(), availableMemoryBytes: os.freemem(),
  node: process.version, git: run('git', ['--version']), powershell: ps('$PSVersionTable.PSVersion.ToString()'),
  lock: createHash('sha256').update(fs.readFileSync(path.join(KIT, 'package-lock.json'))).digest('hex'),
  storage: fs.statfsSync(KIT).type, concurrency: 1, nodeOptionsPresent: !!process.env.NODE_OPTIONS };
console.log('BENCH_HOST', JSON.stringify(host));
try {
  for (let i = 0; i <= 20; i++) {
    const prefix = i ? 'warm-' : 'first-';
    await timed(prefix + 'node', () => run(process.execPath, ['-e', '']));
    await timed(prefix + 'git', () => run('git', ['--version']));
    await timed(prefix + 'powershell', () => ps('1'));
    await timed(prefix + 'cim', () => assert.equal(ps('(Get-CimInstance Win32_Process -Filter "ProcessId=' + process.pid + '").ProcessId'), String(process.pid)));
  }
  for (let i = 0; i < 10; i++) await timed('fixture', fixture);
} finally {
  for (const [key, times] of samples) {
    const sorted = [...times].sort((a, b) => a - b);
    const percentile = p => sorted[Math.ceil(sorted.length * p) - 1];
    console.log('BENCH_MS', JSON.stringify({ key, n: times.length, median: percentile(.5), p95: percentile(.95), max: percentile(1), times }));
  }
  console.log('BENCH_ERRORS', JSON.stringify(errors));
}
