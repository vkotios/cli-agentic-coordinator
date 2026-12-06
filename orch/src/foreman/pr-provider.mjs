// Foreman L5/L6: provider-agnostic PR delivery contract (§4, §6) and built-in GitHub `gh` adapter.
import { spawn } from 'node:child_process';

export const DEFAULT_PR_PROVIDER = 'github-gh';

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const PROVIDER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const REF_BAD_RE = /[\s\p{Cc}\p{Cf}]/u;
const MERGE_STRATEGIES = new Set(['squash', 'merge', 'rebase']);
const MERGE_MODES = new Set(['owner', 'auto']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertPositiveInt(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function assertValidSha(value, label) {
  if (typeof value !== 'string' || !SHA_RE.test(value)) {
    throw new Error(`${label} must be a 40- or 64-character hex SHA`);
  }
  return value.toLowerCase();
}

function assertSafeRef(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('-') || REF_BAD_RE.test(value)) {
    throw new Error(`${label} must be a non-empty ref without leading "-", whitespace, or control characters`);
  }
  return value;
}

function assertSafeRepo(repo) {
  if (repo === undefined || repo === null) return null;
  if (typeof repo !== 'string' || !REPO_RE.test(repo) || repo.includes('..')) {
    throw new Error('repo must be in "owner/name" format');
  }
  const [owner, name] = repo.split('/');
  if (owner.startsWith('.') || owner.startsWith('-') || name.startsWith('.') || name.startsWith('-')) {
    throw new Error('repo owner and name cannot start with "." or "-"');
  }
  return repo;
}

function assertSafeTitle(title) {
  if (!isNonEmptyString(title) || /[\p{Cc}\p{Cf}]/u.test(title)) {
    throw new Error('title must be a non-empty single-line string without control characters');
  }
  return title.trim();
}

function defaultExec(bin, argv, opts = {}) {
  const timeoutMs = Number.isSafeInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 30000;
  const maxBytes = Number.isSafeInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : 2 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, argv, {
      cwd: opts.cwd || process.cwd(),
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* best effort */ }
      finish(new Error(`${bin} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes <= maxBytes) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      errBytes += chunk.length;
      if (errBytes <= maxBytes) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (outBytes > maxBytes || errBytes > maxBytes) {
        finish(new Error(`${bin} output exceeded ${maxBytes} bytes`));
        return;
      }
      finish(null, { code: code ?? 1, stdout, stderr });
    });

    if (typeof opts.stdin === 'string' && opts.stdin.length > 0) {
      child.stdin.write(opts.stdin);
    }
    child.stdin.end();
  });
}

function parseJsonOutput(raw, context) {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`${context}: invalid JSON output (${err instanceof Error ? err.message : String(err)})`);
  }
}

function parsePrNumberFromCreateOutput(stdout) {
  const urlMatch = /\/pull\/(\d+)\b/.exec(stdout);
  if (urlMatch) return Number(urlMatch[1]);
  const numMatch = /^\s*(\d+)\s*$/m.exec(stdout);
  if (numMatch) return Number(numMatch[1]);
  throw new Error('Unable to parse created PR number from gh pr create output');
}

function normalizeGhState(state) {
  const lower = typeof state === 'string' ? state.trim().toLowerCase() : '';
  if (lower === 'open' || lower === 'closed' || lower === 'merged') return lower;
  return 'unknown';
}

/**
 * Create the GitHub `gh` CLI implementation of the `PrProvider` contract.
 * Accepts an injectable `exec` runner `(bin, argv, opts) => Promise<{ code, stdout, stderr }>`
 * for unit testing without network access.
 * @param {{ exec?: Function, cwd?: string, timeoutMs?: number }} [options]
 */
export function createGitHubGhProvider(options = {}) {
  if (!isPlainObject(options)) throw new Error('options must be an object');
  if (options.exec !== undefined && typeof options.exec !== 'function') {
    throw new Error('options.exec must be a function when provided');
  }
  const exec = options.exec ?? defaultExec;
  const cwd = options.cwd;
  const timeoutMs = options.timeoutMs;

  async function runGh(argv, stdin) {
    const res = await exec('gh', argv, {
      ...(cwd ? { cwd } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(stdin !== undefined ? { stdin } : {}),
    });
    if (!res || res.code !== 0) {
      const detail = (res?.stderr || res?.stdout || `exit code ${res?.code ?? 'unknown'}`).trim();
      throw new Error(`gh ${argv.slice(0, 2).join(' ')} failed: ${detail}`);
    }
    return res.stdout ?? '';
  }

  return {
    name: DEFAULT_PR_PROVIDER,

    /** @param {{ head: string, base: string, title: string, body: string, draft?: boolean, repo?: string | null }} input */
    async createPr(input) {
      if (!isPlainObject(input)) throw new Error('createPr input must be an object');
      const head = assertSafeRef(input.head, 'head');
      const base = assertSafeRef(input.base, 'base');
      const title = assertSafeTitle(input.title);
      if (typeof input.body !== 'string') throw new Error('body must be a string');
      const draft = Boolean(input.draft);
      const repo = assertSafeRepo(input.repo);

      const argv = ['pr', 'create', '--head', head, '--base', base, '--title', title, '--body-file', '-'];
      if (draft) argv.push('--draft');
      if (repo) argv.push('--repo', repo);

      const stdout = await runGh(argv, input.body);
      const number = parsePrNumberFromCreateOutput(stdout);
      return this.getPr({ number, ...(repo ? { repo } : {}) });
    },

    /** @param {{ number: number, repo?: string | null }} input */
    async getPr(input) {
      if (!isPlainObject(input)) throw new Error('getPr input must be an object');
      const number = assertPositiveInt(input.number, 'number');
      const repo = assertSafeRepo(input.repo);

      const argv = [
        'pr',
        'view',
        String(number),
        '--json',
        'number,url,state,headRefOid,baseRefName,isDraft,mergeStateStatus',
      ];
      if (repo) argv.push('--repo', repo);

      const stdout = await runGh(argv);
      const data = parseJsonOutput(stdout, 'gh pr view');
      const headSha = assertValidSha(data.headRefOid, 'gh pr view headRefOid');
      return {
        number: assertPositiveInt(data.number ?? number, 'gh pr view number'),
        url: typeof data.url === 'string' ? data.url : '',
        state: normalizeGhState(data.state),
        headSha,
        base: typeof data.baseRefName === 'string' ? data.baseRefName : '',
        draft: Boolean(data.isDraft),
        mergeStateStatus: typeof data.mergeStateStatus === 'string' ? data.mergeStateStatus : null,
      };
    },

    /** @param {{ number: number, repo?: string | null }} input */
    async listFeedback(input) {
      if (!isPlainObject(input)) throw new Error('listFeedback input must be an object');
      const number = assertPositiveInt(input.number, 'number');
      const repo = assertSafeRepo(input.repo);
      const repoPath = repo ?? '{owner}/{repo}';

      const [reviewsRaw, reviewCommentsRaw, issueCommentsRaw] = await Promise.all([
        runGh(['api', `repos/${repoPath}/pulls/${number}/reviews?per_page=100`]),
        runGh(['api', `repos/${repoPath}/pulls/${number}/comments?per_page=100`]),
        runGh(['api', `repos/${repoPath}/issues/${number}/comments?per_page=100`]),
      ]);

      const reviews = parseJsonOutput(reviewsRaw, 'gh api reviews');
      const reviewComments = parseJsonOutput(reviewCommentsRaw, 'gh api pull comments');
      const issueComments = parseJsonOutput(issueCommentsRaw, 'gh api issue comments');

      if (!Array.isArray(reviews) || !Array.isArray(reviewComments) || !Array.isArray(issueComments)) {
        throw new Error('gh api feedback endpoints must return JSON arrays');
      }

      /** @type {Array<{ id: string, kind: string, author: string | null, body: string, path?: string | null, line?: number | null, state?: string | null, createdAt: string | null, commitSha?: string | null }>} */
      const out = [];

      for (const r of reviews) {
        out.push({
          id: String(r?.id ?? ''),
          kind: 'review',
          author: typeof r?.user?.login === 'string' ? r.user.login : null,
          body: typeof r?.body === 'string' ? r.body : '',
          state: typeof r?.state === 'string' ? r.state : null,
          createdAt: typeof r?.submitted_at === 'string' ? r.submitted_at : null,
          commitSha: typeof r?.commit_id === 'string' ? r.commit_id : null,
        });
      }
      for (const c of reviewComments) {
        out.push({
          id: String(c?.id ?? ''),
          kind: 'review-comment',
          author: typeof c?.user?.login === 'string' ? c.user.login : null,
          body: typeof c?.body === 'string' ? c.body : '',
          path: typeof c?.path === 'string' ? c.path : null,
          line: Number.isInteger(c?.line) ? c.line : Number.isInteger(c?.original_line) ? c.original_line : null,
          createdAt: typeof c?.created_at === 'string' ? c.created_at : null,
          commitSha: typeof c?.commit_id === 'string' ? c.commit_id : null,
        });
      }
      for (const ic of issueComments) {
        out.push({
          id: String(ic?.id ?? ''),
          kind: 'issue-comment',
          author: typeof ic?.user?.login === 'string' ? ic.user.login : null,
          body: typeof ic?.body === 'string' ? ic.body : '',
          createdAt: typeof ic?.created_at === 'string' ? ic.created_at : null,
        });
      }

      return out;
    },

    /** @param {{ number: number, headSha?: string, repo?: string | null, requireChecks?: boolean }} input */
    async getChecks(input) {
      if (!isPlainObject(input)) throw new Error('getChecks input must be an object');
      const number = assertPositiveInt(input.number, 'number');
      const repo = assertSafeRepo(input.repo);
      const headSha = input.headSha !== undefined ? assertValidSha(input.headSha, 'headSha') : null;
      const requireChecks = Boolean(input.requireChecks);

      const argv = ['pr', 'checks', String(number), '--json', 'name,state,bucket,workflow'];
      if (repo) argv.push('--repo', repo);

      const stdout = await runGh(argv);
      const rows = parseJsonOutput(stdout, 'gh pr checks');
      if (!Array.isArray(rows)) throw new Error('gh pr checks must return a JSON array');

      const checks = rows.map((row) => ({
        name: typeof row?.name === 'string' ? row.name : '',
        state: typeof row?.state === 'string' ? row.state : 'unknown',
        bucket: typeof row?.bucket === 'string' ? row.bucket.toLowerCase() : 'unknown',
        workflow: typeof row?.workflow === 'string' ? row.workflow : null,
      }));

      const allPass = checks.every((c) => c.bucket === 'pass' || c.bucket === 'skipping');
      const allRequiredGreen = requireChecks ? checks.length > 0 && allPass : allPass;

      return {
        ...(headSha ? { headSha } : {}),
        checks,
        allRequiredGreen,
      };
    },

    /** @param {{ number: number, expectedHeadSha: string, strategy?: 'squash' | 'merge' | 'rebase', repo?: string | null }} input */
    async mergePr(input) {
      if (!isPlainObject(input)) throw new Error('mergePr input must be an object');
      const number = assertPositiveInt(input.number, 'number');
      const expectedHeadSha = assertValidSha(input.expectedHeadSha, 'expectedHeadSha');
      const strategy = input.strategy ?? 'squash';
      if (typeof strategy !== 'string' || !MERGE_STRATEGIES.has(strategy)) {
        throw new Error('strategy must be "squash", "merge", or "rebase"');
      }
      const repo = assertSafeRepo(input.repo);

      const argv = ['pr', 'merge', String(number), `--${strategy}`, '--match-head-commit', expectedHeadSha];
      if (repo) argv.push('--repo', repo);

      await runGh(argv);
      return { number, expectedHeadSha, strategy };
    },
  };
}

/** @type {Map<string, (options?: any) => any>} */
const providerFactories = new Map([[DEFAULT_PR_PROVIDER, createGitHubGhProvider]]);

/**
 * Register a PR provider factory so hosts other than GitHub `gh` can be plugged in.
 * @param {string} name
 * @param {(options?: any) => any} factory
 */
export function registerPrProvider(name, factory) {
  if (typeof name !== 'string' || !PROVIDER_NAME_RE.test(name)) {
    throw new Error('provider name must match ^[a-z0-9][a-z0-9._-]{0,63}$');
  }
  if (typeof factory !== 'function') {
    throw new Error('provider factory must be a function');
  }
  providerFactories.set(name, factory);
}

/**
 * List all registered PR provider names.
 * @returns {string[]}
 */
export function listPrProviders() {
  return [...providerFactories.keys()].sort();
}

/**
 * Instantiate a PR provider by name and validate its contract methods.
 * @param {string} [name]
 * @param {any} [options]
 */
export function createPrProvider(name = DEFAULT_PR_PROVIDER, options = {}) {
  const factory = providerFactories.get(name);
  if (!factory) throw new Error(`Unknown PR provider: ${name}`);
  const provider = factory(options);
  for (const method of ['createPr', 'getPr', 'listFeedback', 'getChecks', 'mergePr']) {
    if (!provider || typeof provider[method] !== 'function') {
      throw new Error(`PR provider "${name}" is missing required method ${method}`);
    }
  }
  return provider;
}

/**
 * Enforce §6 safe-merge policy:
 * - In `'owner'` mode, never calls `checkpoint` or `provider.mergePr`.
 * - In `'auto'` mode, requires green checks, zero open blocking comments, a valid receipt,
 *   writes `checkpoint` BEFORE calling `provider.mergePr` with `expectedHeadSha`, and
 *   reads back `provider.getPr` AFTER merge (failing closed if not `'merged'`).
 * @param {{
 *   provider: { mergePr: Function, getPr: Function },
 *   mergeMode: 'owner' | 'auto',
 *   number: number,
 *   repo?: string | null,
 *   receipt: { headSha: string, receiptHash: string },
 *   checks: { allRequiredGreen: boolean, headSha?: string },
 *   hasOpenBlockingComments: boolean,
 *   strategy?: 'squash' | 'merge' | 'rebase',
 *   checkpoint?: (info: { number: number, headSha: string, receiptHash: string }) => Promise<void> | void,
 * }} options
 */
export async function executeSafeMerge(options) {
  if (!isPlainObject(options)) throw new Error('executeSafeMerge options must be an object');
  if (!options.provider || typeof options.provider.mergePr !== 'function' || typeof options.provider.getPr !== 'function') {
    throw new Error('options.provider must implement mergePr and getPr');
  }
  if (typeof options.mergeMode !== 'string' || !MERGE_MODES.has(options.mergeMode)) {
    throw new Error('options.mergeMode must be "owner" or "auto"');
  }
  const number = assertPositiveInt(options.number, 'options.number');
  if (typeof options.hasOpenBlockingComments !== 'boolean') {
    throw new Error('options.hasOpenBlockingComments must be a boolean');
  }

  if (options.mergeMode !== 'auto') {
    return { action: 'wait-owner', merged: false };
  }

  if (!isPlainObject(options.receipt)) {
    return { action: 'blocked', merged: false, reason: 'missing-receipt' };
  }
  const headSha = assertValidSha(options.receipt.headSha, 'receipt.headSha');
  if (typeof options.receipt.receiptHash !== 'string' || !SHA256_RE.test(options.receipt.receiptHash)) {
    throw new Error('receipt.receiptHash must be a 64-character hex SHA-256');
  }
  const receiptHash = options.receipt.receiptHash.toLowerCase();

  if (options.hasOpenBlockingComments) {
    return { action: 'blocked', merged: false, reason: 'open-blocking-comments' };
  }
  if (!isPlainObject(options.checks) || options.checks.allRequiredGreen !== true) {
    return { action: 'blocked', merged: false, reason: 'checks-not-green' };
  }
  if (options.checks.headSha !== undefined) {
    const checkSha = assertValidSha(options.checks.headSha, 'checks.headSha');
    if (checkSha !== headSha) {
      return { action: 'blocked', merged: false, reason: 'checks-stale-head' };
    }
  }
  if (typeof options.checkpoint !== 'function') {
    throw new Error('options.checkpoint function is required in auto merge mode');
  }

  await options.checkpoint({ number, headSha, receiptHash });
  await options.provider.mergePr({
    number,
    expectedHeadSha: headSha,
    ...(options.strategy ? { strategy: options.strategy } : {}),
    ...(options.repo ? { repo: options.repo } : {}),
  });
  const readback = await options.provider.getPr({
    number,
    ...(options.repo ? { repo: options.repo } : {}),
  });
  if (!readback || readback.state !== 'merged') {
    return {
      action: 'readback-failed',
      merged: false,
      state: readback?.state ?? 'unknown',
    };
  }

  return {
    action: 'merged',
    merged: true,
    number,
    headSha,
  };
}
