// Hardened plan-branch push (L5): mirrors fetch-base.mjs's trust boundary so pushing a
// plan tip never reads repository config, hooks, remotes, credential helpers, or
// external transport helpers from the worker-writable `.git/config`.
import { cleanGitReason, createPrivateGitSandbox, spawnCapture } from './fetch-base.mjs';
import { resolveCommit } from './git.mjs';
import { deliveryUrlProblem, isDeliveryRemote } from './settings.mjs';

const SHA40 = /^[0-9a-f]{40}$/;
const PLAN_BRANCH_RE = /^orch\/plan\/[A-Za-z0-9._-]+$/;

/** @param {string} branch */
function isSafePlanBranch(branch) {
  if (typeof branch !== 'string' || !PLAN_BRANCH_RE.test(branch)) return false;
  if (branch.includes('..') || branch.endsWith('.lock') || branch.endsWith('/')) return false;
  return true;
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

    let sandbox = null;
    try {
      sandbox = createPrivateGitSandbox(repo, 'orch-push-branch-', url);
      if (sandbox.ok === false) return { ok: false, reason: sandbox.reason, transient: true };

      const pushArgs = [
        ...sandbox.baseArgs,
        '-c', 'push.recurseSubmodules=no',
        'push',
        '--no-verify',
        '--',
        url,
        `${normalizedSha}:refs/heads/${branch}`,
      ];
      const res = await Promise.resolve(invoke(pushArgs, { cwd: sandbox.temp, timeoutMs, maxBuffer, env: sandbox.env }));
      if (res?.timedOut) return { ok: false, reason: 'git push timed out', transient: true };
      if (!res || res.status !== 0) {
        const raw = res?.stderr || res?.error?.message || 'git push failed';
        const rejected = /non-fast-forward|fetch first|rejected/i.test(String(raw));
        return {
          ok: false,
          reason: cleanGitReason(raw, 'git push failed', url),
          transient: !rejected,
          ...(rejected ? { rejected: true } : {}),
        };
      }
      return { ok: true, branch, headSha: normalizedSha };
    } catch (error) {
      return { ok: false, reason: cleanGitReason(error?.message || error, 'git push failed', url), transient: true };
    } finally {
      if (sandbox?.ok) sandbox.cleanup();
    }
  };
}
