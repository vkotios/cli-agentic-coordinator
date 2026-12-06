import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { hardening } from './git.mjs';
import { safeEnv } from './env.mjs';
import { isDeliveryRemote } from './settings.mjs';

const SHA40 = /^[0-9a-f]{40}$/;

/** @param {unknown} branch @returns {string|null} */
function branchRef(branch) {
  if (typeof branch !== 'string' || !branch || branch.startsWith('-') || branch.includes('..') || /[\x00-\x1f\x7f]/.test(branch)) return null;
  const ref = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
  if (!/^refs\/[A-Za-z0-9._/-]+$/.test(ref) || ref.endsWith('/') || ref.endsWith('.lock') || ref.includes('//')) return null;
  return ref;
}

/** @param {unknown} value */
function cleanReason(value) {
  return String(value || 'git fetch failed')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1[redacted]@')
    .replace(/[\r\n\0]+/g, ' ')
    .slice(0, 300);
}

/** Create a bounded fetcher that writes fetched objects and one owned ref to the real repository. */
/** @param {{run?: (args: string[], options: any) => any, timeoutMs?: number, maxBuffer?: number}} [options] */
/** @returns {import('./plan-branch.mjs').FetchBase} */
export function makeFetchBase({ run = null, timeoutMs = 120_000, maxBuffer = 1024 * 1024 } = {}) {
  const invoke = run ?? ((args, options) => spawnSync('git', args, options));
  /** @param {{repo: string, remote: string, branch: string}} input */
  return async ({ repo, remote, branch }) => {
    const sourceRef = branchRef(branch);
    if (!isDeliveryRemote(remote)) return { ok: false, reason: 'invalid delivery remote', transient: false };
    if (!sourceRef) return { ok: false, reason: 'invalid branch name', transient: false };
    const name = sourceRef.replace(/^refs\//, '').replace(/[^A-Za-z0-9._/-]/g, '_').replaceAll('/', '_');
    const destination = `refs/orch/base/${name}`;
    const refspec = `+${sourceRef}:${destination}`;
    let temp = null;
    try {
      temp = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-fetch-base-'));
      const emptyConfig = path.join(temp, 'empty-config');
      fs.writeFileSync(emptyConfig, '', { mode: 0o600 });
      const env = {
        ...safeEnv(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig,
        GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat',
      };
      const options = { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer, env };
      /** @param {...string} args */
      const gitArgs = (...args) => [...hardening(), '-c', 'protocol.ext.allow=never', ...args];
      const fetchArgs = gitArgs('-C', repo, 'fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--refmap=', remote, refspec);
      let timer;
      const timed = await Promise.race([
        Promise.resolve().then(() => invoke(fetchArgs, options)),
        new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs); }),
      ]).finally(() => clearTimeout(timer));
      if (timed?.timedOut) return { ok: false, reason: 'git fetch timed out', transient: true };
      if (!timed || timed.status !== 0) {
        const raw = timed?.stderr || timed?.error?.message || 'git fetch failed';
        const missing = /couldn.t find remote ref|remote ref .* not found/i.test(String(raw));
        return { ok: false, reason: cleanReason(raw), transient: !missing };
      }
      const read = await Promise.resolve(invoke(gitArgs('-C', repo, 'rev-parse', '--verify', `${destination}^{commit}`), options));
      const sha = String(read?.stdout ?? '').trim().toLowerCase();
      if (read?.status !== 0 || !SHA40.test(sha)) return { ok: false, reason: cleanReason(read?.stderr || 'fetched ref did not resolve to a commit'), transient: true };
      return { ok: true, sha };
    } catch (error) {
      return { ok: false, reason: cleanReason(error?.message || error), transient: true };
    } finally {
      if (temp) { try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* harmless temp cleanup failure */ } }
    }
  };
}
