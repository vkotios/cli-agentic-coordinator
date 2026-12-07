import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { spawnCapture } from '../src/foreman/fetch-base.mjs';
import { makePushBranch } from '../src/foreman/push-branch.mjs';

const OWNER_URL = 'https://example.invalid/delivery.git';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeRepos(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-push-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, 'remote.git');
  const repo = path.join(root, 'repo');
  git(root, 'init', '-q', '--bare', '-b', 'main', bare);
  git(root, 'clone', '-q', bare, repo);
  git(repo, 'config', 'user.name', 'orch-test');
  git(repo, 'config', 'user.email', 'orch-test@example.invalid');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'v1\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'plan-tip\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'plan work');
  const headSha = git(repo, 'rev-parse', 'HEAD');
  return { root, bare, repo, baseSha, headSha };
}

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

test('pushBranch pushes plan head without force or reading repo config/hooks', async (t) => {
  const { bare, repo, baseSha, headSha } = makeRepos(t);
  // Poison repo config & hook: pushBranch must ignore both.
  git(repo, 'config', 'remote.origin.url', 'https://attacker.invalid/evil.git');
  const hooksDir = path.join(repo, '.git', 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(path.join(hooksDir, 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  /** @type {any} */
  let capturedArgs = null;
  /** @type {any} */
  let capturedEnv = null;
  const run = async (args, options) => {
    capturedArgs = args;
    capturedEnv = options.env;
    return substitutingRun(bare)(args, options);
  };

  const pushBranch = makePushBranch({ run });
  const branch = 'orch/plan/alpha-plan-0001';
  const res = await pushBranch({ repo, remote: 'origin', url: OWNER_URL, branch, headSha });
  assert.deepEqual(res, { ok: true, branch, headSha });

  assert.equal(git(bare, 'rev-parse', `refs/heads/${branch}`), headSha);
  assert.equal(capturedArgs.includes('--force'), false);
  assert.equal(capturedArgs.includes('--no-verify'), true);
  assert.equal(capturedEnv.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(capturedEnv.GIT_ALLOW_PROTOCOL, 'https:ssh');
  assert.equal(git(bare, 'rev-parse', 'refs/heads/main'), baseSha);
});

test('pushBranch rejects non-fast-forward remote divergence cleanly and redacts credentials', async (t) => {
  const { root, bare, repo, baseSha, headSha } = makeRepos(t);
  const other = path.join(root, 'other');
  git(root, 'clone', '-q', bare, other);
  git(other, 'config', 'user.name', 'orch-test');
  git(other, 'config', 'user.email', 'orch-test@example.invalid');
  fs.writeFileSync(path.join(other, 'other.txt'), 'diverged\n');
  git(other, 'add', '-A');
  git(other, 'commit', '-qm', 'diverged');
  const divergedSha = git(other, 'rev-parse', 'HEAD');
  const branch = 'orch/plan/alpha-plan-0002';
  git(other, 'push', '-q', 'origin', `${divergedSha}:refs/heads/${branch}`);

  const res = await makePushBranch({ run: substitutingRun(bare) })({
    repo,
    remote: 'origin',
    url: OWNER_URL,
    branch,
    headSha,
  });
  assert.equal(res.ok, false);
  if (res.ok === false) {
    assert.equal(res.transient, false);
    assert.equal(res.rejected, true);
  }
  assert.equal(git(bare, 'rev-parse', `refs/heads/${branch}`), divergedSha);
  assert.notEqual(headSha, baseSha);

  // Refuses invalid branch/url inputs and scrubs credentials from stderr
  const badUrl = await makePushBranch()({ repo, remote: 'origin', url: 'https://user:secret@example.com/r.git', branch, headSha });
  assert.equal(badUrl.ok, false);
  if (badUrl.ok === false) assert.match(badUrl.reason, /password/);

  const badBranch = await makePushBranch()({ repo, remote: 'origin', url: OWNER_URL, branch: 'main', headSha });
  assert.equal(badBranch.ok, false);
  if (badBranch.ok === false) assert.match(badBranch.reason, /invalid plan branch/);

  const leakingRun = async () => ({ status: 1, stdout: '', stderr: 'fatal: unable to access https://tok:secret123@example.invalid/repo.git/\x1b[31mboom\x1b[0m\u202e', error: null, timedOut: false });
  const leaked = await makePushBranch({ run: leakingRun })({ repo, remote: 'origin', url: OWNER_URL, branch, headSha });
  assert.equal(leaked.ok, false);
  if (leaked.ok === false) {
    assert.doesNotMatch(leaked.reason, /secret123/);
    assert.doesNotMatch(leaked.reason, /[\x1b\u202e]/);
    assert.match(leaked.reason, /\[redacted\]@/);
  }

  const secretUrl = 'https://example.invalid/delivery.git?token=querySecret#fragSecret';
  const urlLeaked = await makePushBranch({
    run: async () => ({ status: 1, stdout: '', stderr: `fatal: remote ${secretUrl} denied`, error: null, timedOut: false }),
  })({ repo, remote: 'origin', url: secretUrl, branch, headSha });
  assert.equal(urlLeaked.ok, false);
  if (urlLeaked.ok === false) {
    assert.doesNotMatch(urlLeaked.reason, /querySecret|fragSecret/);
    assert.match(urlLeaked.reason, /https:\/\/example\.invalid\/delivery\.git/);
  }
});

test('pushBranch real git binary enforces protocol allowlist without test overrides', async (t) => {
  const { bare, repo, headSha } = makeRepos(t);
  const branch = 'orch/plan/alpha-plan-0003';
  const res = await makePushBranch()({
    repo,
    remote: 'origin',
    url: `file://${bare.replace(/\\/g, '/')}`,
    branch,
    headSha,
  });
  assert.equal(res.ok, false);

  // Even if someone passes a real file path through a custom wrapper WITHOUT stripping protocol flags,
  // git itself refuses file:// under GIT_ALLOW_PROTOCOL=https:ssh
  const rawRes = await makePushBranch({
    run: (args, options) => {
      const cloned = args.map((a) => (a === OWNER_URL ? bare : a));
      return spawnCapture('git', cloned, options);
    },
  })({ repo, remote: 'origin', url: OWNER_URL, branch, headSha });
  assert.equal(rawRes.ok, false);
  if (rawRes.ok === false) {
    assert.match(rawRes.reason, /protocol|transport|not allowed/i);
  }
});
