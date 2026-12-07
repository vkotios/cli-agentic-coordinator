import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { makeFetchBase, spawnCapture } from '../src/foreman/fetch-base.mjs';

const OWNER_URL = 'https://example.invalid/delivery.git';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function repos(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-fetch-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const bare = path.join(root, 'remote.git');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(source);
  git(source, 'init', '-q', '-b', 'main');
  git(source, 'config', 'user.name', 'orch-test');
  git(source, 'config', 'user.email', 'orch-test@example.invalid');
  fs.writeFileSync(path.join(source, 'base.txt'), 'base');
  git(source, 'add', '-A'); git(source, 'commit', '-qm', 'base');
  const base = git(source, 'rev-parse', 'HEAD');
  git(root, 'clone', '-q', source, repo);
  fs.writeFileSync(path.join(source, 'remote.txt'), 'remote object');
  git(source, 'add', '-A'); git(source, 'commit', '-qm', 'remote');
  const head = git(source, 'rev-parse', 'HEAD');
  git(source, 'clone', '-q', '--bare', source, bare);
  git(repo, 'read-tree', 'HEAD');
  fs.writeFileSync(path.join(repo, 'untracked'), 'preserve');
  const index = fs.readFileSync(path.join(repo, '.git', 'index'));
  return { root, repo, bare, base, head, index };
}

/**
 * A `run` that substitutes only the transport: the owner's URL becomes the local bare
 * remote (a test can reach no network host), and the protocol allowlist is widened for
 * the substitution. Everything else - the private GIT_DIR, GIT_OBJECT_DIRECTORY, the
 * empty global config, the refspec - is exactly what fetchBase built.
 */
function substitutingRun(bare) {
  return async (args, options) => {
    const substituted = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '-c' && /^protocol\./.test(String(args[i + 1] ?? ''))) { i += 1; continue; }
      substituted.push(args[i] === OWNER_URL ? bare : args[i]);
    }
    return spawnCapture('git', substituted, { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL: 'https:ssh:file' } });
  };
}

test('fetchBase lands the fetched objects in the real repository and writes no ref there', async (t) => {
  const { repo, bare, head, index } = repos(t);
  const refsBefore = git(repo, 'for-each-ref', '--format=%(refname) %(objectname)');
  const configBefore = fs.readFileSync(path.join(repo, '.git', 'config'));
  const fetched = await makeFetchBase({ run: substitutingRun(bare) })({ repo, remote: 'origin', url: OWNER_URL, branch: 'main' });
  assert.deepEqual(fetched, { ok: true, sha: head });
  assert.equal(git(repo, 'cat-file', '-e', `${head}^{commit}`), '', 'the fetched objects are in the real repository');
  assert.equal(git(repo, 'for-each-ref', '--format=%(refname) %(objectname)'), refsBefore, 'the real repository has no new ref');
  assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/orch'), '', 'no orch ref exists in the real repository');
  assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/tags'), '', 'no tag was created');
  assert.equal(fs.readFileSync(path.join(repo, '.git', 'config')).compare(configBefore), 0, 'the repository config is unchanged');
  assert.equal(fs.readFileSync(path.join(repo, '.git', 'index')).compare(index), 0, 'the index is unchanged');
  assert.equal(fs.readFileSync(path.join(repo, 'untracked'), 'utf8'), 'preserve', 'the worktree is untouched');
});

test('fetchBase accepts short and full branch refs and identifies a missing remote branch', async (t) => {
  const { repo, bare, head } = repos(t);
  const fetchBase = makeFetchBase({ run: substitutingRun(bare) });
  assert.equal((await fetchBase({ repo, remote: 'origin', url: OWNER_URL, branch: 'main' })).sha, head);
  assert.equal((await fetchBase({ repo, remote: 'origin', url: OWNER_URL, branch: 'refs/heads/main' })).sha, head);
  const missing = await fetchBase({ repo, remote: 'origin', url: OWNER_URL, branch: 'absent' });
  assert.equal(missing.ok, false);
  assert.equal(missing.transient, false, 'a missing remote branch is not a transient failure');
});

test('fetchBase refuses a local path URL through the transport allowlist', async (t) => {
  const { repo, bare } = repos(t);
  const refused = await makeFetchBase()({ repo, remote: 'origin', url: bare, branch: 'main' });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /not allowed/i);
  assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/orch'), '', 'no ref was created');
});

test('fetchBase never reads the repository config: a hostile remote url and ssh command are not used', async (t) => {
  const { repo, bare, root } = repos(t);
  const marker = path.join(root, 'ssh-command-ran');
  // A hostile config in the real repository, worker-writable in production.
  git(repo, 'config', 'remote.origin.url', path.join(bare, 'missing.git'));
  git(repo, 'config', 'core.sshCommand', `node -e "require('fs').writeFileSync('${marker.replaceAll('\\', '/')}','x')"`);
  const seen = [];
  const run = (args, options) => {
    seen.push({ args, env: options.env });
    return { status: 128, stdout: '', stderr: 'fatal: the remote is unreachable' };
  };
  const url = 'ssh://git@example.invalid:29418/delivery.git';
  const result = await makeFetchBase({ run })({ repo, remote: 'origin', url, branch: 'main' });
  assert.equal(result.ok, false);
  assert.equal(result.transient, true);
  assert.equal(seen.length, 1, 'only the fetch ran (the failure never reached the read-back)');
  const { args, env } = seen[0];
  assert.ok(args.includes(url), 'the owner URL is fetched, not a remote name');
  assert.equal(args.includes('origin'), false, 'the remote name is never used');
  assert.equal(args.includes(path.join(bare, 'missing.git')), false, 'the hostile remote.origin.url is never used');
  assert.equal(args.includes('-C'), false, 'git is never pointed at the repository');
  assert.ok(args.includes('+refs/heads/main:refs/orch/base/tip'), 'the refspec targets the private ref');
  assert.ok(args.includes('-c') && args.includes('core.sshCommand=ssh'), 'core.sshCommand is pinned on the command line');
  assert.ok(args.includes('-c') && args.includes('credential.helper='), 'credential helpers are disabled on the command line');
  assert.match(env.GIT_DIR, /orch-fetch-base-/, 'GIT_DIR is a Foreman-owned private dir');
  assert.notEqual(env.GIT_DIR, path.join(repo, '.git'));
  assert.equal(env.GIT_OBJECT_DIRECTORY, path.join(repo, '.git', 'objects'), 'fetched objects land in the real repository');
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.match(env.GIT_CONFIG_GLOBAL, /orch-fetch-base-/, 'the global config is an empty file Foreman owns');
  assert.equal(env.GIT_ALLOW_PROTOCOL, 'https:ssh');
  assert.equal(env.LC_ALL, 'C');
  assert.equal(fs.existsSync(marker), false, 'the hostile core.sshCommand never ran');
});

test('fetchBase never runs a hostile ssh command from the repository config (real git)', { timeout: 60000 }, async (t) => {
  // The stub-run test above proves the fetch arguments are right; this one proves the
  // marker check itself can fail: real git runs, and only Foreman's pinned
  // `-c core.sshCommand=ssh` (not the repository config) selects the ssh program. The
  // fetch fails - example.invalid never resolves - but the marker must stay unwritten.
  const { repo, bare } = repos(t);
  const marker = path.join(repo, 'ran.txt');
  git(repo, 'config', 'remote.origin.url', path.join(bare, 'missing.git'));
  git(repo, 'config', 'core.sshCommand', `node -e "require('fs').writeFileSync('${marker.replaceAll('\\', '/')}','x')"`);
  const realRun = async (args, options) => spawnCapture('git', args, { ...options, timeoutMs: 15000 });
  const result = await makeFetchBase({ run: realRun, timeoutMs: 15000 })({ repo, remote: 'origin', url: 'ssh://git@example.invalid:29418/delivery.git', branch: 'main' });
  assert.equal(result.ok, false, 'the unreachable host fails the fetch');
  assert.equal(result.transient, true);
  assert.equal(fs.existsSync(marker), false, 'the hostile core.sshCommand never ran under real git');
});

test('fetchBase rejects hostile remotes, branches and urls before invoking git', async (t) => {
  const { repo } = repos(t);
  let called = false;
  const fetch = makeFetchBase({ run: () => { called = true; return { status: 0, stdout: '' }; } });
  for (const remote of ['-x', 'a/b', 'bad remote']) {
    assert.equal((await fetch({ repo, remote, url: OWNER_URL, branch: 'main' })).ok, false, remote);
  }
  for (const branch of ['-x', 'a..b']) {
    assert.equal((await fetch({ repo, remote: 'origin', url: OWNER_URL, branch })).ok, false, branch);
  }
  for (const url of ['', '-x', 'a b', 'x'.repeat(301), 'a\nb', 7, null]) {
    const result = await fetch({ repo, remote: 'origin', url: /** @type {any} */ (url), branch: 'main' });
    assert.equal(result.ok, false, JSON.stringify(url));
    assert.match(result.reason, /invalid delivery url/, JSON.stringify(url));
  }
  assert.equal(called, false, 'git is never invoked for a refused input');
});

test('fetchBase redacts credential URLs from failure reasons', async (t) => {
  const { repo } = repos(t);
  const redacted = await makeFetchBase({ run: () => ({ status: 128, stderr: 'fatal: https://user:secret@example.invalid/repo denied' }) })({ repo, remote: 'origin', url: OWNER_URL, branch: 'main' });
  assert.equal(redacted.transient, true);
  assert.doesNotMatch(redacted.reason, /user|secret/);
  assert.match(redacted.reason, /https:\/\/\[redacted\]@example\.invalid\/repo denied/);
});

test('fetchBase disables Git auto-maintenance on the fetch', async (t) => {
  const { repo } = repos(t);
  const seen = [];
  const run = (args) => { seen.push(args); return { status: 128, stdout: '', stderr: 'fatal: the remote is unreachable' }; };
  await makeFetchBase({ run })({ repo, remote: 'origin', url: OWNER_URL, branch: 'main' });
  assert.equal(seen.length, 1, 'only the fetch ran (the failure never reached the read-back)');
  assert.ok(seen[0].includes('-c') && seen[0].includes('maintenance.auto=false'), 'the fetch must not trigger Git auto-maintenance');
});

test('fetchBase does not let Git auto-maintenance discard a commit reachable only from a real branch', async (t) => {
  const { repo, bare, head } = repos(t);
  git(repo, 'config', 'user.name', 'orch-test');
  git(repo, 'config', 'user.email', 'orch-test@example.invalid');
  // A commit reachable only from a real branch: the private fetch git dir never
  // sees this ref, so an auto-maintenance repack/prune triggered by the fetch
  // would treat it as garbage.
  git(repo, 'checkout', '-qb', 'feature');
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'feature work');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'feature');
  const feature = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  // Age the commit object past gc.pruneExpire (2 weeks) so a prune would take it.
  const objPath = path.join(repo, '.git', 'objects', feature.slice(0, 2), feature.slice(2));
  const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  fs.utimesSync(objPath, old, old);
  // Flood the object store past gc.auto (6700 loose objects) so the fetch trips
  // the auto-maintenance check.
  const objectsDir = path.join(repo, '.git', 'objects');
  for (let i = 0; i < 6800; i++) {
    const content = Buffer.from(`blob ${String(i).length + 1}\0x${i}`, 'utf8');
    const sha = crypto.createHash('sha1').update(content).digest('hex');
    const dir = path.join(objectsDir, sha.slice(0, 2));
    const file = path.join(dir, sha.slice(2));
    if (!fs.existsSync(file)) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, zlib.deflateSync(content)); }
  }
  const fetched = await makeFetchBase({ run: substitutingRun(bare) })({ repo, remote: 'origin', url: OWNER_URL, branch: 'main' });
  assert.deepEqual(fetched, { ok: true, sha: head });
  const resolves = () => { try { git(repo, 'cat-file', '-e', `${feature}^{commit}`); return true; } catch { return false; } };
  // Auto-maintenance runs detached, so the prune lands after the fetch returns:
  // poll, since the bug shows up within a second and five seconds is ample margin.
  for (let i = 0; i < 20; i++) {
    assert.equal(resolves(), true, 'a commit reachable only from a real branch must survive the fetch');
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(resolves(), true);
});

test('spawnCapture captures a successful command', async () => {
  const result = await spawnCapture('git', ['--version'], { timeoutMs: 15_000, maxBuffer: 64 * 1024 });
  assert.equal(result.status, 0);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, /git version/);
  assert.equal(result.error, null);
});

test('spawnCapture kills a real hanging process on the timeout', async () => {
  const started = Date.now();
  const result = await spawnCapture(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 400, maxBuffer: 64 * 1024 });
  assert.equal(result.timedOut, true);
  assert.equal(result.status, null);
  assert.ok(Date.now() - started < 15_000, 'the timeout resolves instead of hanging');
});

test('spawnCapture settles as timed out when a surviving descendant holds the pipes open', { timeout: 30000 }, async () => {
  // The child exits at once, but a detached grandchild inherits stdout and sleeps: the
  // `close` event never fires, so without the forced settle the call would hang even
  // though the timeout already killed the child's own process group. The grandchild
  // signals readiness on the inherited stdout first, and the test asserts that signal:
  // without it, a slow Node startup could let the timeout kill the child before it
  // spawns the descendant, and the assertions would pass without ever exercising the
  // forced-settle fallback. The timeout gives the child 3s to start and spawn.
  const started = Date.now();
  const res = await spawnCapture(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const g = spawn(process.execPath, ['-e', 'process.stdout.write("READY\\\\n"); setTimeout(() => {}, 20000)'], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] });
    g.unref();
  `], { timeoutMs: 3000 });
  const elapsed = Date.now() - started;
  assert.equal(res.timedOut, true, 'the timeout is reported');
  assert.equal(res.status, null);
  assert.match(res.stdout, /READY/, 'the descendant started and inherited stdout before the timeout');
  assert.ok(elapsed < 10000, `the call settled in ${elapsed}ms instead of waiting for the 20s grandchild`);
});

test('spawnCapture caps captured output at maxBuffer', async () => {
  const result = await spawnCapture(process.execPath, ['-e', 'process.stdout.write("x".repeat(4096))'], { timeoutMs: 15_000, maxBuffer: 1024 });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.length, 1024, 'the captured output is capped');
});

test('spawnCapture keeps draining a producer that continues past the cap, so the child still exits 0', async () => {
  const script = 'let n=0;const t=setInterval(()=>{process.stdout.write("y".repeat(8192));if(++n>=40){clearInterval(t);process.exit(0);}},5)';
  const result = await spawnCapture(process.execPath, ['-e', script], { timeoutMs: 20_000, maxBuffer: 1024 });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.length, 1024);
});
