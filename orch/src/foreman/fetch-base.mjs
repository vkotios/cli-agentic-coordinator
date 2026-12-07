// The base fetch (L3e-1): the one place Foreman runs `git fetch`, and the trust decision
// that shapes it (F9). The repository's own `.git/config` is the COMMON config shared by
// every worker worktree, so it is worker-writable (the git.mjs header states this threat
// model): a worker could set remote.<name>.url, url.<x>.insteadOf, core.sshCommand,
// credential.helper or include.path and make the fetch pull an attacker's commit or run a
// command as the daemon. The fetch therefore NEVER reads the repository config: git runs
// against a Foreman-owned private git directory (a fresh temp dir holding only a HEAD and
// a config with nothing but `repositoryformatversion = 0`), with GIT_CONFIG_NOSYSTEM=1 and
// GIT_CONFIG_GLOBAL pointed at an empty file, so no system, owner-global or repository
// config is read at all. Credential helpers and the owner's global git config are
// intentionally NOT used: a private HTTPS remote must be reachable without a credential
// helper (an ssh agent for ssh:// URLs, or a public remote). The remote location comes only
// from the owner setting `delivery.url` (validated in settings.mjs), fetched directly by
// URL; `delivery.remote` stays a label. Fetched objects are written into the real
// repository's object directory (GIT_OBJECT_DIRECTORY, resolved through the hardened
// openInspection of git.mjs, never by reading the config), the fetched tip is read back
// from the private dir's own ref and verified present in the real repository through the
// hardened resolveCommit; the real repository gets NO new ref (the plan branch creation
// that follows is what makes the objects reachable). The transport allowlist allows only
// https and ssh (GIT_ALLOW_PROTOCOL plus protocol.* overrides), core.sshCommand is pinned
// to `ssh` and credential helpers are disabled, so nothing from any config can redirect
// the fetch or run a program.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { hardening, openInspection, resolveCommit } from './git.mjs';
import { safeEnv } from './env.mjs';
import { isDeliveryRemote } from './settings.mjs';

const SHA40 = /^[0-9a-f]{40}$/;
const DESTINATION = 'refs/orch/base/tip';

/** @param {unknown} branch @returns {string|null} */
function branchRef(branch) {
  if (typeof branch !== 'string' || !branch || branch.startsWith('-') || branch.includes('..') || /[\x00-\x1f\x7f]/.test(branch)) return null;
  const ref = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
  if (!/^refs\/[A-Za-z0-9._/-]+$/.test(ref) || ref.endsWith('/') || ref.endsWith('.lock') || ref.includes('//')) return null;
  return ref;
}

/** Strip userinfo, query, and fragment from a URL before replacing echoed URLs in errors. */
function stripUrlSecrets(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rawUrl)) {
    try {
      const parsed = new URL(rawUrl);
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      return parsed.toString();
    } catch {
      return '[redacted-url]';
    }
  }
  const at = rawUrl.indexOf('@');
  const withoutUser = at > 0 && rawUrl.indexOf(':', at) !== -1 ? rawUrl.slice(at + 1) : rawUrl;
  return withoutUser.replace(/[?#].*$/, '');
}

/**
 * Sanitize a git failure string: strip configured URL query/fragment/userinfo tokens,
 * redact any other embedded `scheme://userinfo@`, remove Unicode control/format chars,
 * collapse whitespace, and cap length at 300 chars.
 * @param {unknown} value
 * @param {string} [fallback]
 * @param {string|null} [secretUrl]
 * @returns {string}
 */
export function cleanGitReason(value, fallback = 'git command failed', secretUrl = null) {
  let text = String(value || fallback);
  if (typeof secretUrl === 'string' && secretUrl) {
    const safeUrl = stripUrlSecrets(secretUrl) || '[redacted-url]';
    text = text.replaceAll(secretUrl, () => safeUrl);
    const trimmedUrl = secretUrl.replace(/\/+$/, '');
    if (trimmedUrl && trimmedUrl !== secretUrl) {
      text = text.replaceAll(trimmedUrl, () => safeUrl);
    }
  }
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1[redacted]@')
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/**
 * Create a Foreman-owned private git directory and hardened environment/flags pointing
 * `GIT_OBJECT_DIRECTORY` at the repository's real object store without reading repo,
 * system, or global git configs or hooks.
 * @param {string} repo
 * @param {string} prefix
 * @param {string|null} [secretUrl]
 * @returns {{ok: true, temp: string, gitdir: string, env: Record<string, string>, baseArgs: string[], cleanup: () => void} | {ok: false, reason: string}}
 */
export function createPrivateGitSandbox(repo, prefix, secretUrl = null) {
  const inspection = openInspection(repo);
  if ('error' in inspection) {
    return { ok: false, reason: cleanGitReason(inspection.error, 'inspection failed', secretUrl) };
  }
  const objects = path.join(inspection.common, 'objects');
  inspection.close();
  // The Foreman-owned private git dir: HEAD plus a minimal config, nothing else
  // (git refuses a gitdir without objects/ and refs/, so the two empty dirs exist).
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const gitdir = path.join(temp, 'git');
  fs.mkdirSync(path.join(gitdir, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(gitdir, 'refs'), { recursive: true });
  fs.writeFileSync(path.join(gitdir, 'HEAD'), `ref: refs/heads/${prefix.replace(/-+$/, '')}\n`);
  fs.writeFileSync(path.join(gitdir, 'config'), '[core]\n\trepositoryformatversion = 0\n');
  const emptyConfig = path.join(temp, 'empty-config');
  fs.writeFileSync(emptyConfig, '', { mode: 0o600 });
  const env = {
    ...safeEnv(),
    GIT_DIR: gitdir,
    GIT_OBJECT_DIRECTORY: objects,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}),
    LC_ALL: 'C',
    GIT_ALLOW_PROTOCOL: 'https:ssh',
  };
  // maintenance.auto=false: the command uses the real object store from a private git dir
  // without all refs visible, so auto-maintenance could prune real branch objects.
  const baseArgs = [
    ...hardening(),
    '-c', 'protocol.allow=never',
    '-c', 'protocol.https.allow=always',
    '-c', 'protocol.ssh.allow=always',
    '-c', 'core.sshCommand=ssh',
    '-c', 'credential.helper=',
    '-c', 'maintenance.auto=false',
  ];
  return {
    ok: true,
    temp,
    gitdir,
    env,
    baseArgs,
    cleanup: () => {
      try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* harmless temp cleanup failure */ }
    },
  };
}

/** Kill a whole process tree where possible: the group on POSIX, taskkill /T on Windows. */
function killTree(child) {
  if (child.pid == null) return;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      // A taskkill that cannot start fails asynchronously: fall back to killing the child itself.
      killer.on('error', () => { try { child.kill('SIGKILL'); } catch { /* already gone */ } });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

/**
 * Run a command asynchronously and capture its output: the daemon never blocks on a
 * child process. stdout and stderr are captured as strings capped at `maxBuffer`
 * (output past the cap is discarded while the stream keeps draining, so a verbose child
 * never gets a broken pipe), and a kill timer on `timeoutMs` kills the
 * process tree where possible; a timeout resolves with `timedOut: true` and a null
 * status instead of hanging the caller. A spawn failure resolves with `error` set,
 * it never rejects.
 * @param {string} command
 * @param {string[]} args
 * @param {{cwd?: string, env?: Record<string, string>, timeoutMs?: number, maxBuffer?: number}} [options]
 * @returns {Promise<{status: number|null, stdout: string, stderr: string, error: Error|null, timedOut: boolean}>}
 */
export function spawnCapture(command, args, { cwd, env, timeoutMs = 120_000, maxBuffer = 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    /** @type {import('node:child_process').ChildProcess} */
    let child;
    try {
      child = spawn(command, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ status: null, stdout: '', stderr: '', error: /** @type {Error} */ (error), timedOut: false });
      return;
    }
    const out = { text: '', capped: false };
    const err = { text: '', capped: false };
    let timedOut = false;
    let settled = false;
    let forceTimer = null;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // The `close` event may never fire when a surviving descendant holds the pipes
      // open (a process tree that survives the kill): never leave the caller hanging.
      // After a short grace period for a clean close, settle as timed out anyway; the
      // caller treats it as a transient failure and retries, and a surviving child can
      // only write content-addressed objects, never a ref.
      forceTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch { /* already closed */ }
        try { child.stderr?.destroy(); } catch { /* already closed */ }
        finish(null, null);
      }, 2000);
    }, timeoutMs);
    const finish = (status, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      resolve({ status, stdout: out.text, stderr: err.text, error, timedOut });
    };
    // Capture capped at maxBuffer: past the cap the stream is destroyed, not buffered.
    const capture = (stream, sink) => {
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        if (sink.capped) return;
        sink.text += chunk;
        if (sink.text.length >= maxBuffer) {
          sink.capped = true;
          sink.text = sink.text.slice(0, maxBuffer);
          // Keep draining (and discarding) so a verbose child never gets a broken pipe.
          stream.resume();
        }
      });
    };
    capture(child.stdout, out);
    capture(child.stderr, err);
    child.on('error', (error) => finish(null, error));
    child.on('close', (code) => finish(timedOut ? null : code, null));
  });
}

/**
 * Create a bounded fetcher that fetches the owner-configured `url` into the real
 * repository's object store without ever reading the repository config (see the file
 * header). `run` is injectable for tests and may return a promise or a plain object;
 * by default it is the async `spawnCapture` above, so a hanging fetch is killed on
 * `timeoutMs` instead of blocking the daemon.
 * @param {{run?: (args: string[], options: any) => any, timeoutMs?: number, maxBuffer?: number}} [options]
 * @returns {import('./plan-branch.mjs').FetchBase}
 */
export function makeFetchBase({ run = null, timeoutMs = 120_000, maxBuffer = 1024 * 1024 } = {}) {
  const invoke = run ?? ((args, options) => spawnCapture('git', args, options));
  /** @param {{repo: string, remote: string, url: string, branch: string}} input */
  return async ({ repo, remote, url, branch }) => {
    const sourceRef = branchRef(branch);
    if (!isDeliveryRemote(remote)) return { ok: false, reason: 'invalid delivery remote', transient: false };
    if (!sourceRef) return { ok: false, reason: 'invalid branch name', transient: false };
    if (typeof url !== 'string' || !url || url.length > 300 || url.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(url)) {
      return { ok: false, reason: 'invalid delivery url', transient: false };
    }
    const refspec = `+${sourceRef}:${DESTINATION}`;
    let sandbox = null;
    try {
      sandbox = createPrivateGitSandbox(repo, 'orch-fetch-base-', url);
      if (sandbox.ok === false) return { ok: false, reason: sandbox.reason, transient: true };
      const options = { cwd: sandbox.temp, timeoutMs, maxBuffer, env: sandbox.env };
      /** @param {...string} args */
      const gitArgs = (...args) => [...sandbox.baseArgs, ...args];
      const fetchArgs = gitArgs('fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', url, refspec);
      const timed = await Promise.resolve(invoke(fetchArgs, options));
      if (timed?.timedOut) return { ok: false, reason: 'git fetch timed out', transient: true };
      if (!timed || timed.status !== 0) {
        const raw = timed?.stderr || timed?.error?.message || 'git fetch failed';
        const missing = /couldn.t find remote ref|remote ref .* not found/i.test(String(raw));
        return { ok: false, reason: cleanGitReason(raw, 'git fetch failed', url), transient: !missing };
      }
      const read = await Promise.resolve(invoke(gitArgs('rev-parse', '--verify', `${DESTINATION}^{commit}`), options));
      const sha = String(read?.stdout ?? '').trim().toLowerCase();
      if (read?.timedOut || read?.status !== 0 || !SHA40.test(sha)) {
        return { ok: false, reason: cleanGitReason(read?.stderr || 'fetched ref did not resolve to a commit', 'git fetch failed', url), transient: true };
      }
      // The sha must name a commit in the REAL repository; a mismatch is a transient failure.
      if (resolveCommit(repo, sha) !== sha) return { ok: false, reason: `the fetched commit ${sha} is not present in the repository`, transient: true };
      return { ok: true, sha };
    } catch (error) {
      return { ok: false, reason: cleanGitReason(error?.message || error, 'git fetch failed', url), transient: true };
    } finally {
      if (sandbox?.ok) sandbox.cleanup();
    }
  };
}
