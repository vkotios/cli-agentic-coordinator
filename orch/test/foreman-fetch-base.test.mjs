import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
