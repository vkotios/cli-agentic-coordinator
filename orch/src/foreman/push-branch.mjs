// Hardened plan-branch push (L5): mirrors fetch-base.mjs's trust boundary so pushing a
// plan tip never reads repository config, hooks, remotes, credential helpers, or
// external transport helpers from the worker-writable `.git/config`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnCapture } from './fetch-base.mjs';
import { hardening, openInspection, resolveCommit } from './git.mjs';
import { safeEnv } from './env.mjs';
import { deliveryUrlProblem, isDeliveryRemote } from './settings.mjs';

const SHA40 = /^[0-9a-f]{40}$/;
const PLAN_BRANCH_RE = /^orch\/plan\/[A-Za-z0-9._-]+$/;

/** @param {string} branch */
function isSafePlanBranch(branch) {
  if (typeof branch !== 'string' || !PLAN_BRANCH_RE.test(branch)) return false;
  if (branch.includes('..') || branch.endsWith('.lock') || branch.endsWith('/')) return false;
  return true;
}

/** @param {unknown} value */
function cleanReason(value) {
  return String(value || 'git push failed')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1[redacted]@')
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

/**
 * Create a bounded hardened pusher that pushes `<headSha>:refs/heads/<branch>` directly
 * to the owner-configured `url` using objects from the repository's object store, without
 * reading repo config or hooks and without `--force`.
 * @param {{run?: (args: string[], options: any) => any, timeoutMs?: number, maxBuffer?: number}} [options]
 * @returns {(input: {repo: string, remote: string, url: string, branch: string, headSha: string}) => Promise<{ok: true, branch: string, headSha: string} | {ok: false, reason: string, transient: boolean, rejected?: boolean}>}
 */
export function makePushBranch({ run = null, timeoutMs = 120_000, maxBuffer = 1024 * 1024 } = {}) {
  const invoke = run ?? ((args, options) => spawnCapture('git', args, options));
  /** @param {{repo: string, remote: string, url: string, branch: string, headSha: string}} input */
  return async ({ repo, remote, url, branch, headSha }) => {
    if (!isDeliveryRemote(remote)) return { ok: false, reason: 'invalid delivery remote', transient: false };
    const urlIssue = deliveryUrlProblem(url);
    if (urlIssue) return { ok: false, reason: urlIssue, transient: false };
    if (!isSafePlanBranch(branch)) return { ok: false, reason: 'invalid plan branch name', transient: false };
    const normalizedSha = typeof headSha === 'string' ? headSha.trim().toLowerCase() : '';
    if (!SHA40.test(normalizedSha)) return { ok: false, reason: 'invalid head sha', transient: false };
    if (resolveCommit(repo, normalizedSha) !== normalizedSha) {
      return { ok: false, reason: `commit ${normalizedSha} does not resolve in repository`, transient: false };
    }

    let temp = null;
    try {
      const inspection = openInspection(repo);
      if ('error' in inspection) return { ok: false, reason: cleanReason(inspection.error), transient: true };
      const objects = path.join(inspection.common, 'objects');
      inspection.close();

      temp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-push-branch-'));
      const gitdir = path.join(temp, 'git');
      fs.mkdirSync(path.join(gitdir, 'objects'), { recursive: true });
      fs.mkdirSync(path.join(gitdir, 'refs'), { recursive: true });
      fs.writeFileSync(path.join(gitdir, 'HEAD'), 'ref: refs/heads/orch-push-branch\n');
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
      const pushArgs = [
        ...hardening(),
        '-c', 'protocol.allow=never',
        '-c', 'protocol.https.allow=always',
        '-c', 'protocol.ssh.allow=always',
        '-c', 'core.sshCommand=ssh',
        '-c', 'credential.helper=',
        '-c', 'maintenance.auto=false',
        '-c', 'push.recurseSubmodules=no',
        'push',
        '--no-verify',
        '--',
        url,
        `${normalizedSha}:refs/heads/${branch}`,
      ];
      const res = await Promise.resolve(invoke(pushArgs, { cwd: temp, timeoutMs, maxBuffer, env }));
      if (res?.timedOut) return { ok: false, reason: 'git push timed out', transient: true };
      if (!res || res.status !== 0) {
        const raw = res?.stderr || res?.error?.message || 'git push failed';
        const rejected = /non-fast-forward|fetch first|rejected/i.test(String(raw));
        return {
          ok: false,
          reason: cleanReason(raw),
          transient: !rejected,
          ...(rejected ? { rejected: true } : {}),
        };
      }
      return { ok: true, branch, headSha: normalizedSha };
    } catch (error) {
      return { ok: false, reason: cleanReason(error?.message || error), transient: true };
    } finally {
      if (temp) {
        try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* harmless cleanup failure */ }
      }
    }
  };
}
