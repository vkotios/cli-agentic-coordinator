import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeFetchBase } from '../src/foreman/fetch-base.mjs';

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
  return { repo, bare, head, index };
}

test('fetchBase persists remote objects in the real repository and changes only its owned ref', async (t) => {
  const { repo, head, index } = repos(t);
  const refsBefore = git(repo, 'for-each-ref', '--format=%(refname) %(objectname)');
  const fetched = await makeFetchBase()({ repo, remote: 'origin', branch: 'main' });
  assert.deepEqual(fetched, { ok: true, sha: head });
  assert.equal(git(repo, 'cat-file', '-e', `${head}^{commit}`), '');
  const refsAfter = git(repo, 'for-each-ref', '--format=%(refname) %(objectname)');
  assert.deepEqual(refsAfter.split('\n').filter((line) => !line.startsWith('refs/orch/base/')), refsBefore.split('\n'));
  assert.equal(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/tags'), '');
  assert.equal(fs.readFileSync(path.join(repo, '.git', 'index')).compare(index), 0);
  assert.equal(fs.readFileSync(path.join(repo, 'untracked'), 'utf8'), 'preserve');
  assert.equal(git(repo, 'rev-parse', 'refs/orch/base/heads_main'), head);
});

test('fetchBase accepts short and full branch refs and identifies a missing remote branch', async (t) => {
  const { repo, head } = repos(t);
  assert.equal((await makeFetchBase()({ repo, remote: 'origin', branch: 'main' })).sha, head);
  assert.equal((await makeFetchBase()({ repo, remote: 'origin', branch: 'refs/heads/main' })).sha, head);
  const missing = await makeFetchBase()({ repo, remote: 'origin', branch: 'absent' });
  assert.equal(missing.ok, false);
  assert.equal(missing.transient, false);
});

test('fetchBase classifies unreachable remotes and rejects hostile branches before invoking git', async (t) => {
  const { repo, bare } = repos(t);
  git(repo, 'remote', 'set-url', 'origin', path.join(bare, 'missing.git'));
  const unreachable = await makeFetchBase()({ repo, remote: 'origin', branch: 'main' });
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.transient, true);
  let called = false;
  const fetch = makeFetchBase({ run: () => { called = true; return { status: 0, stdout: '' }; } });
  for (const branch of ['-x', 'a..b']) assert.equal((await fetch({ repo, remote: 'origin', branch })).ok, false);
  assert.equal(called, false);
});

test('fetchBase bounds hangs and redacts credential URLs from failure reasons', async (t) => {
  const { repo } = repos(t);
  const timed = await makeFetchBase({ timeoutMs: 5, run: () => new Promise(() => {}) })({ repo, remote: 'origin', branch: 'main' });
  assert.equal(timed.transient, true);
  const redacted = await makeFetchBase({ run: () => ({ status: 128, stderr: 'fatal: https://user:secret@example.invalid/repo denied' }) })({ repo, remote: 'origin', branch: 'main' });
  assert.equal(redacted.transient, true);
  assert.doesNotMatch(redacted.reason, /user|secret/);
});
