// Foreman L5/L6: provider-agnostic PR delivery contract (§4, §6) and built-in GitHub `gh` adapter.
import { spawn } from 'node:child_process';

export const DEFAULT_PR_PROVIDER = 'github-gh';

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const PROVIDER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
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

function assertSafeHostname(hostname, label = 'hostname') {
  if (hostname === undefined || hostname === null) return null;
  if (typeof hostname !== 'string' || !HOSTNAME_RE.test(hostname) || hostname.includes('..')) {
    throw new Error(`${label} must be a valid hostname`);
  }
  return hostname.toLowerCase();
}

function parseSafeRepo(repo) {
  if (repo === undefined || repo === null) return null;
  if (typeof repo !== 'string' || repo.includes('..')) {
    throw new Error('repo must be in "owner/name" or "host/owner/name" format');
  }
  const parts = repo.split('/');
  if (parts.length !== 2 && parts.length !== 3) {
    throw new Error('repo must be in "owner/name" or "host/owner/name" format');
  }
  const hostname = parts.length === 3 ? assertSafeHostname(parts[0], 'repo host') : null;
  const [owner, name] = parts.length === 3 ? [parts[1], parts[2]] : parts;
  if (!REPO_SEGMENT_RE.test(owner) || !REPO_SEGMENT_RE.test(name) || owner.startsWith('.') || owner.startsWith('-') || name.startsWith('.') || name.startsWith('-')) {
    throw new Error('repo owner and name must be valid identifiers not starting with "." or "-"');
  }
  return {
    repo,
    hostname,
    owner,
    name,
    ownerRepo: `${owner}/${name}`,
  };
}

function assertSafeRepo(repo) {
  return parseSafeRepo(repo)?.repo ?? null;
}

function formatRepoArg(target) {
  return target.hostname ? `${target.hostname}/${target.ownerRepo}` : target.ownerRepo;
}

function reposMatch(provider, a, b) {
  if (typeof provider?.sameRepo === 'function') {
    const same = provider.sameRepo(a, b);
    if (typeof same !== 'boolean') {
      throw new Error('provider.sameRepo must return a synchronous boolean');
    }
    return same;
  }
  let pa;
  let pb;
  try { pa = parseSafeRepo(a); } catch { pa = null; }
  try { pb = parseSafeRepo(b); } catch { pb = null; }
  if (pa && pb) {
    if (pa.owner.toLowerCase() !== pb.owner.toLowerCase() || pa.name.toLowerCase() !== pb.name.toLowerCase()) {
      return false;
    }
    if (pa.hostname && pb.hostname) {
      return pa.hostname === pb.hostname;
    }
    return true;
  }
  return String(a).trim() === String(b).trim();
}

function parsePrCreateOutput(stdout) {
  const urlMatch = /(https?:\/\/[^\s]+\/pull\/(\d+))\b/.exec(stdout);
  if (urlMatch) {
    const number = Number(urlMatch[2]);
    try {
      const parsed = new URL(urlMatch[1]);
      const parts = parsed.pathname.split('/').filter(Boolean);
      const pullIdx = parts.lastIndexOf('pull');
      if (pullIdx >= 2) {
        const owner = parts[pullIdx - 2];
        const name = parts[pullIdx - 1];
        const host = assertSafeHostname(parsed.hostname, 'created PR URL hostname');
        const repoSpec = `${host}/${owner}/${name}`;
        assertSafeRepo(repoSpec);
        return { number, repo: repoSpec };
      }
    } catch { /* fall back to number-only if URL path is non-standard */ }
    return { number, repo: null };
  }
  const numMatch = /^\s*(\d+)\s*$/m.exec(stdout);
  if (numMatch) return { number: Number(numMatch[1]), repo: null };
  throw new Error('Unable to parse created PR number from gh pr create output');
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
    /** @type {Buffer[]} */
    const outChunks = [];
    /** @type {Buffer[]} */
    const errChunks = [];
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
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outBytes += buf.length;
      if (outBytes <= maxBytes) outChunks.push(buf);
    });
    child.stderr.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      errBytes += buf.length;
      if (errBytes <= maxBytes) errChunks.push(buf);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (outBytes > maxBytes || errBytes > maxBytes) {
        finish(new Error(`${bin} output exceeded ${maxBytes} bytes`));
        return;
      }
      finish(null, {
        code: code ?? 1,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });

    child.stdin.on('error', (err) => {
      const code = /** @type {any} */ (err)?.code;
      if (code === 'EPIPE') return;
      finish(err);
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
    throw new Error(`${context}: invalid JSON output (${err instanceof Error ? err.message : String(err)})`, { cause: err });
  }
}

function flattenPaginatedJson(raw, context) {
  const parsed = parseJsonOutput(raw, context);
  if (!Array.isArray(parsed)) {
    throw new Error(`${context} must return a JSON array`);
  }
  if (parsed.length > 0 && parsed.every(Array.isArray)) {
    return parsed.flat();
  }
  return parsed;
}

function normalizeGhState(state) {
  const lower = typeof state === 'string' ? state.trim().toLowerCase() : '';
  if (lower === 'open' || lower === 'closed' || lower === 'merged') return lower;
  return 'unknown';
}

const PR_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      url
      state
      headRefOid
      baseRefName
      isDraft
      mergeStateStatus
      isInMergeQueue
      mergeQueueEntry {
        id
        state
      }
      autoMergeRequest {
        enabledAt
      }
    }
  }
}`;

const CHECKS_GRAPHQL_QUERY = `query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      headRefOid
      baseRef {
        refUpdateRule {
          requiredStatusCheckContexts
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first: 100, after: $endCursor) {
                pageInfo {
                  hasNextPage
                  endCursor
                }
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    isRequired(pullRequestNumber: $number)
                  }
                  ... on StatusContext {
                    context
                    state
                    isRequired(pullRequestNumber: $number)
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

function normalizeGraphqlCheck(node) {
  if (!isPlainObject(node)) return null;
  if (node.__typename === 'StatusContext' || Object.hasOwn(node, 'context')) {
    const rawState = typeof node.state === 'string' ? node.state.toUpperCase() : 'UNKNOWN';
    let bucket = 'fail';
    if (rawState === 'SUCCESS') bucket = 'pass';
    else if (rawState === 'PENDING' || rawState === 'EXPECTED') bucket = 'pending';
    return {
      name: typeof node.context === 'string' ? node.context : '',
      state: rawState,
      bucket,
      required: Boolean(node.isRequired),
    };
  }
  const status = typeof node.status === 'string' ? node.status.toUpperCase() : 'UNKNOWN';
  const conclusion = typeof node.conclusion === 'string' ? node.conclusion.toUpperCase() : null;
  let bucket = 'fail';
  if (status !== 'COMPLETED') bucket = 'pending';
  else if (conclusion === 'SUCCESS' || conclusion === 'NEUTRAL') bucket = 'pass';
  else if (conclusion === 'SKIPPED') bucket = 'skipping';
  else if (conclusion === 'CANCELLED') bucket = 'cancel';
  return {
    name: typeof node.name === 'string' ? node.name : '',
    state: status === 'COMPLETED' ? (conclusion ?? 'COMPLETED') : status,
    bucket,
    required: Boolean(node.isRequired),
  };
}

/**
 * Create the GitHub `gh` CLI implementation of the `PrProvider` contract.
 * Uses `refUpdateRule.requiredStatusCheckContexts` for required check detection so
 * fine-grained tokens only need `Checks: read`, `Statuses: read`, and `Pull requests: read`
 * for `getChecks` (plus `Contents: write` for `mergePr`; no `Administration: read` required).
 * Accepts an injectable `exec` runner `(bin, argv, opts) => Promise<{ code, stdout, stderr }>`
 * for unit testing without network access.
 * @param {{ exec?: Function, cwd?: string, timeoutMs?: number, hostname?: string | null }} [options]
 */
export function createGitHubGhProvider(options = {}) {
  if (!isPlainObject(options)) throw new Error('options must be an object');
  if (options.exec !== undefined && typeof options.exec !== 'function') {
    throw new Error('options.exec must be a function when provided');
  }
  const exec = options.exec ?? defaultExec;
  const cwd = options.cwd;
  const timeoutMs = options.timeoutMs;
  const defaultHostname = assertSafeHostname(options.hostname, 'options.hostname');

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

  async function resolveApiTarget(repoInput) {
    const parsed = parseSafeRepo(repoInput);
    if (parsed) {
      return {
        hostname: parsed.hostname ?? defaultHostname,
        owner: parsed.owner,
        name: parsed.name,
        ownerRepo: parsed.ownerRepo,
      };
    }

    const stdout = await runGh(['repo', 'view', '--json', 'url,nameWithOwner']);
    const data = parseJsonOutput(stdout, 'gh repo view');
    const nameWithOwner = parseSafeRepo(data?.nameWithOwner);
    if (!nameWithOwner || nameWithOwner.hostname !== null) {
      throw new Error('gh repo view returned invalid nameWithOwner');
    }
    let resolvedHost = defaultHostname;
    if (!resolvedHost && typeof data?.url === 'string' && data.url) {
      try {
        resolvedHost = assertSafeHostname(new URL(data.url).hostname, 'gh repo view url hostname');
      } catch {
        throw new Error('gh repo view returned invalid url');
      }
    }
    return {
      hostname: resolvedHost,
      owner: nameWithOwner.owner,
      name: nameWithOwner.name,
      ownerRepo: nameWithOwner.ownerRepo,
    };
  }

  return {
    name: DEFAULT_PR_PROVIDER,

    /** @param {string | null} [repoInput] */
    async resolveRepo(repoInput = null) {
      const target = await resolveApiTarget(repoInput);
      return formatRepoArg(target);
    },

    /** @param {{ head: string, base?: string | null, repo?: string | null }} input */
    async findOpenPrByHead(input) {
      if (!isPlainObject(input)) throw new Error('findOpenPrByHead input must be an object');
      const head = assertSafeRef(input.head, 'head');
      const base = input.base !== undefined && input.base !== null ? assertSafeRef(input.base, 'base') : null;
      const repo = assertSafeRepo(input.repo);
      const target = repo || defaultHostname ? await resolveApiTarget(repo) : null;
      const repoArg = target ? formatRepoArg(target) : null;

      const argv = ['pr', 'list', '--state', 'open', '--head', head, '--limit', '1', '--json', 'number'];
      if (base) argv.push('--base', base);
      if (repoArg) argv.push('--repo', repoArg);

      const stdout = await runGh(argv);
      const list = parseJsonOutput(stdout, 'gh pr list');
      if (!Array.isArray(list) || list.length === 0) return null;
      const num = list[0]?.number;
      if (!Number.isSafeInteger(num) || num <= 0) return null;
      return this.getPr({ number: num, ...(repoArg ? { repo: repoArg } : {}) });
    },

    /** @param {{ head: string, base: string, title: string, body: string, draft?: boolean, repo?: string | null }} input */
    async createPr(input) {
      if (!isPlainObject(input)) throw new Error('createPr input must be an object');
      const head = assertSafeRef(input.head, 'head');
      const base = assertSafeRef(input.base, 'base');
      const title = assertSafeTitle(input.title);
      if (typeof input.body !== 'string') throw new Error('body must be a string');
      const draft = Boolean(input.draft);
      const repo = assertSafeRepo(input.repo);
      const target = repo || defaultHostname ? await resolveApiTarget(repo) : null;
      const repoArg = target ? formatRepoArg(target) : null;

      const argv = ['pr', 'create', '--head', head, '--base', base, '--title', title, '--body-file', '-'];
      if (draft) argv.push('--draft');
      if (repoArg) argv.push('--repo', repoArg);

      const stdout = await runGh(argv, input.body);
      const created = parsePrCreateOutput(stdout);
      const readbackRepo = created.repo ?? repoArg;
      return this.getPr({ number: created.number, ...(readbackRepo ? { repo: readbackRepo } : {}) });
    },

    /** @param {{ number: number, repo?: string | null }} input */
    async getPr(input) {
      if (!isPlainObject(input)) throw new Error('getPr input must be an object');
      const number = assertPositiveInt(input.number, 'number');
      const repo = assertSafeRepo(input.repo);
      const target = await resolveApiTarget(repo);

      const argv = [
        'api',
        'graphql',
        ...(target.hostname ? ['--hostname', target.hostname] : []),
        '-f',
        `owner=${target.owner}`,
        '-f',
        `name=${target.name}`,
        '-F',
        `number=${number}`,
        '-f',
        `query=${PR_GRAPHQL_QUERY}`,
      ];

      const stdout = await runGh(argv);
      const payload = parseJsonOutput(stdout, 'gh api graphql getPr');
      if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
        throw new Error(`gh api graphql getPr error: ${payload.errors.map((e) => e?.message || 'unknown').join('; ')}`);
      }
      const data = payload?.data?.repository?.pullRequest;
      if (!isPlainObject(data)) throw new Error('gh api graphql getPr: missing pullRequest');
      const headSha = assertValidSha(data.headRefOid, 'graphql pullRequest.headRefOid');
      return {
        number: assertPositiveInt(data.number ?? number, 'graphql pullRequest.number'),
        url: typeof data.url === 'string' ? data.url : '',
        state: normalizeGhState(data.state),
        headSha,
        base: typeof data.baseRefName === 'string' ? data.baseRefName : '',
        draft: Boolean(data.isDraft),
        mergeStateStatus: typeof data.mergeStateStatus === 'string' ? data.mergeStateStatus : null,
        queued: Boolean(data.isInMergeQueue || data.mergeQueueEntry || data.autoMergeRequest),
      };
    },

    /** @param {{ number: number, repo?: string | null }} input */
    async listFeedback(input) {
      if (!isPlainObject(input)) throw new Error('listFeedback input must be an object');
      const number = assertPositiveInt(input.number, 'number');
      const repo = assertSafeRepo(input.repo);
      const target = await resolveApiTarget(repo);
      const hostArgs = target.hostname ? ['--hostname', target.hostname] : [];

      const [reviewsRaw, reviewCommentsRaw, issueCommentsRaw] = await Promise.all([
        runGh(['api', ...hostArgs, '--paginate', '--slurp', `repos/${target.ownerRepo}/pulls/${number}/reviews?per_page=100`]),
        runGh(['api', ...hostArgs, '--paginate', '--slurp', `repos/${target.ownerRepo}/pulls/${number}/comments?per_page=100`]),
        runGh(['api', ...hostArgs, '--paginate', '--slurp', `repos/${target.ownerRepo}/issues/${number}/comments?per_page=100`]),
      ]);

      const reviews = flattenPaginatedJson(reviewsRaw, 'gh api reviews');
      const reviewComments = flattenPaginatedJson(reviewCommentsRaw, 'gh api pull comments');
      const issueComments = flattenPaginatedJson(issueCommentsRaw, 'gh api issue comments');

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

    /** @param {{ number: number, repo?: string | null, requireChecks?: boolean }} input */
    async getChecks(input) {
      if (!isPlainObject(input)) throw new Error('getChecks input must be an object');
      const number = assertPositiveInt(input.number, 'number');
      const repo = assertSafeRepo(input.repo);
      const requireChecks = Boolean(input.requireChecks);
      const target = await resolveApiTarget(repo);

      const readPass = async () => {
        const checks = [];
        const expectedRequired = new Set();
        let expectedOid = null;
        let cursor = null;
        let paginated = false;
        const seenCursors = new Set();

        for (let page = 0; page < 50; page++) {
          const argv = [
            'api',
            'graphql',
            ...(target.hostname ? ['--hostname', target.hostname] : []),
            '-f',
            `owner=${target.owner}`,
            '-f',
            `name=${target.name}`,
            '-F',
            `number=${number}`,
            '-f',
            `query=${CHECKS_GRAPHQL_QUERY}`,
          ];
          if (cursor !== null) argv.push('-f', `endCursor=${cursor}`);

          const stdout = await runGh(argv);
          const payload = parseJsonOutput(stdout, 'gh api graphql checks');
          if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
            throw new Error(`gh api graphql checks error: ${payload.errors.map((e) => e?.message || 'unknown').join('; ')}`);
          }
          const prNode = payload?.data?.repository?.pullRequest;
          if (!isPlainObject(prNode)) throw new Error('gh api graphql checks: missing pullRequest');

          for (const ctx of prNode.baseRef?.refUpdateRule?.requiredStatusCheckContexts ?? []) {
            if (typeof ctx === 'string' && ctx) expectedRequired.add(ctx);
          }

          const headRefOid = assertValidSha(prNode.headRefOid, 'graphql pullRequest.headRefOid');
          const commitNode = prNode.commits?.nodes?.[0]?.commit;
          const commitOid = assertValidSha(commitNode?.oid, 'graphql commit.oid');
          if (headRefOid !== commitOid) {
            throw new Error('PR headRefOid and commit.oid mismatch during check read');
          }
          if (expectedOid === null) expectedOid = commitOid;
          else if (commitOid !== expectedOid) {
            throw new Error('PR head changed while paginating checks');
          }

          const rollup = commitNode.statusCheckRollup;
          if (!rollup) {
            if (page > 0) {
              throw new Error('gh api graphql checks: statusCheckRollup disappeared on continuation page');
            }
            break;
          }
          const contexts = rollup.contexts;
          const nodes = Array.isArray(contexts?.nodes) ? contexts.nodes : [];
          for (const node of nodes) {
            const normalized = normalizeGraphqlCheck(node);
            if (normalized) checks.push(normalized);
          }

          const pageInfo = contexts?.pageInfo;
          if (!pageInfo?.hasNextPage) break;
          if (page === 49) {
            throw new Error('gh api graphql checks exceeded pagination limit');
          }
          if (typeof pageInfo.endCursor !== 'string' || !pageInfo.endCursor || seenCursors.has(pageInfo.endCursor)) {
            throw new Error('gh api graphql checks: invalid pagination cursor');
          }
          paginated = true;
          seenCursors.add(pageInfo.endCursor);
          cursor = pageInfo.endCursor;
        }
        return { oid: expectedOid, checks, expectedRequired: [...expectedRequired].sort(), paginated };
      };

      let snapshot = await readPass();
      if (snapshot.paginated) {
        let coherent = false;
        let currentSig = JSON.stringify(snapshot);
        for (let attempt = 0; attempt < 2; attempt++) {
          const next = await readPass();
          const nextSig = JSON.stringify(next);
          if (nextSig === currentSig) {
            snapshot = next;
            coherent = true;
            break;
          }
          snapshot = next;
          currentSig = nextSig;
        }
        if (!coherent) {
          throw new Error('PR check states changed during multi-page pagination');
        }
      }

      const requiredNames = new Set(snapshot.expectedRequired);
      const finalChecks = snapshot.checks.map((c) => ({
        ...c,
        required: c.required || requiredNames.has(c.name),
      }));
      const seenNames = new Set(finalChecks.map((c) => c.name));
      for (const reqName of requiredNames) {
        if (!seenNames.has(reqName)) {
          finalChecks.push({ name: reqName, state: 'MISSING', bucket: 'pending', required: true });
        }
      }

      const requiredChecks = finalChecks.filter((c) => c.required);
      const allRequiredPass = requiredChecks.every((c) => c.bucket === 'pass' || c.bucket === 'skipping');
      const allRequiredGreen = requireChecks ? requiredChecks.length > 0 && allRequiredPass : allRequiredPass;

      return {
        number,
        repo: formatRepoArg(target),
        headSha: snapshot.oid,
        checks: finalChecks,
        requiredCount: requiredChecks.length,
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
      const target = await resolveApiTarget(repo);
      const repoArg = formatRepoArg(target);

      const argv = ['pr', 'merge', String(number), `--${strategy}`, '--match-head-commit', expectedHeadSha, '--repo', repoArg];

      await runGh(argv);
      return {
        number,
        expectedHeadSha,
        strategy,
        repo: repoArg,
      };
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
 * - In `'auto'` mode, requires an approved (or not-required) senior review verdict,
 *   green required checks bound to the receipt's `headSha`, zero open blocking comments
 *   (checked both before and after `checkpoint`), writes `checkpoint` BEFORE calling
 *   `provider.mergePr` with `expectedHeadSha`, and reads back `provider.getPr` AFTER merge
 *   (distinguishing `'queued'` from `'readback-failed'`).
 * @param {{
 *   provider: { mergePr: Function, getPr: Function, resolveRepo?: (repo?: string | null) => Promise<string | null>, sameRepo?: (a: string, b: string) => boolean },
 *   mergeMode: 'owner' | 'auto',
 *   number: number,
 *   expectedBase?: string | null,
 *   repo?: string | null,
 *   receipt: { headSha: string, receiptHash: string, seniorReview?: { required: boolean, verdict: string } },
 *   checks: { allRequiredGreen: boolean, headSha?: string | null, number?: number, repo?: string | null },
 *   hasOpenBlockingComments: boolean | (() => Promise<boolean> | boolean),
 *   recheckBlockingComments?: () => Promise<boolean> | boolean,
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
  if (typeof options.hasOpenBlockingComments !== 'boolean' && typeof options.hasOpenBlockingComments !== 'function') {
    throw new Error('options.hasOpenBlockingComments must be a boolean or function');
  }
  if (options.recheckBlockingComments !== undefined && typeof options.recheckBlockingComments !== 'function') {
    throw new Error('options.recheckBlockingComments must be a function when provided');
  }

  if (options.mergeMode !== 'auto') {
    return { action: 'wait-owner', merged: false };
  }

  const recheckFn =
    typeof options.recheckBlockingComments === 'function'
      ? options.recheckBlockingComments
      : typeof options.hasOpenBlockingComments === 'function'
        ? options.hasOpenBlockingComments
        : null;
  if (!recheckFn) {
    throw new Error('auto merge mode requires a callable hasOpenBlockingComments or recheckBlockingComments check');
  }

  if (!isPlainObject(options.receipt)) {
    return { action: 'blocked', merged: false, reason: 'missing-receipt' };
  }
  const headSha = assertValidSha(options.receipt.headSha, 'receipt.headSha');
  if (typeof options.receipt.receiptHash !== 'string' || !SHA256_RE.test(options.receipt.receiptHash)) {
    throw new Error('receipt.receiptHash must be a 64-character hex SHA-256');
  }
  const receiptHash = options.receipt.receiptHash.toLowerCase();

  const sr = options.receipt.seniorReview;
  if (
    !isPlainObject(sr) ||
    typeof sr.required !== 'boolean' ||
    typeof sr.verdict !== 'string' ||
    sr.verdict === 'changes-requested' ||
    (sr.required && sr.verdict !== 'approved') ||
    (!sr.required && sr.verdict !== 'not-required')
  ) {
    return { action: 'blocked', merged: false, reason: 'senior-review-not-approved' };
  }

  const initialBlocked =
    typeof options.hasOpenBlockingComments === 'function'
      ? Boolean(await options.hasOpenBlockingComments())
      : options.hasOpenBlockingComments;
  if (initialBlocked) {
    return { action: 'blocked', merged: false, reason: 'open-blocking-comments' };
  }
  if (!isPlainObject(options.checks) || options.checks.allRequiredGreen !== true) {
    return { action: 'blocked', merged: false, reason: 'checks-not-green' };
  }
  if (options.checks.number !== undefined && options.checks.number !== number) {
    return { action: 'blocked', merged: false, reason: 'checks-pr-mismatch' };
  }

  let explicitRepo = null;
  if (options.repo !== undefined && options.repo !== null) {
    if (typeof options.repo !== 'string' || !options.repo.trim() || /[\p{Cc}\p{Cf}]/u.test(options.repo)) {
      throw new Error('options.repo must be a non-empty string without control characters');
    }
    explicitRepo = options.repo.trim();
  }
  const resolvedFromProvider =
    typeof options.provider.resolveRepo === 'function'
      ? await options.provider.resolveRepo(explicitRepo)
      : null;
  const resolvedRepo = resolvedFromProvider ?? explicitRepo;
  if (options.checks.repo !== undefined && options.checks.repo !== null) {
    if (!resolvedRepo || !reposMatch(options.provider, options.checks.repo, resolvedRepo)) {
      return { action: 'blocked', merged: false, reason: 'checks-repo-mismatch' };
    }
  }
  if (options.checks.headSha === undefined || options.checks.headSha === null) {
    return { action: 'blocked', merged: false, reason: 'missing-checks-head' };
  }
  const checkSha = assertValidSha(options.checks.headSha, 'checks.headSha');
  if (checkSha !== headSha) {
    return { action: 'blocked', merged: false, reason: 'checks-stale-head' };
  }
  if (typeof options.checkpoint !== 'function') {
    throw new Error('options.checkpoint function is required in auto merge mode');
  }

  await options.checkpoint({ number, headSha, receiptHash });
  if (await recheckFn()) {
    return { action: 'blocked', merged: false, reason: 'open-blocking-comments' };
  }
  const mergeRes = await options.provider.mergePr({
    number,
    expectedHeadSha: headSha,
    ...(options.strategy ? { strategy: options.strategy } : {}),
    ...(resolvedRepo ? { repo: resolvedRepo } : {}),
  });
  const readback = await options.provider.getPr({
    number,
    ...(resolvedRepo ? { repo: resolvedRepo } : {}),
  });
  const readbackSha =
    typeof readback?.headSha === 'string' && SHA_RE.test(readback.headSha)
      ? readback.headSha.toLowerCase()
      : null;
  const isQueued = readback?.state === 'open' && (readback.queued === true || mergeRes?.queued === true);

  const readbackBase = typeof readback?.base === 'string' && readback.base ? readback.base : null;

  if (readback?.state === 'merged') {
    if (options.expectedBase && readbackBase && readbackBase !== options.expectedBase) {
      return {
        action: 'base-mismatch',
        merged: false,
        queued: false,
        state: 'merged',
        expectedBase: options.expectedBase,
        actualBase: readbackBase,
        reason: `PR merged into unexpected base ${readbackBase}`,
      };
    }
    if (readbackSha !== null && readbackSha !== headSha) {
      return {
        action: 'head-mismatch',
        merged: false,
        queued: false,
        state: 'merged',
        expectedHeadSha: headSha,
        actualHeadSha: readbackSha,
      };
    }
    return {
      action: 'merged',
      merged: true,
      number,
      headSha,
      ...(options.expectedBase ? { base: readbackBase } : {}),
    };
  }
  if (isQueued) {
    if (options.expectedBase && readbackBase && readbackBase !== options.expectedBase) {
      return {
        action: 'base-mismatch',
        merged: false,
        queued: true,
        state: 'open',
        expectedBase: options.expectedBase,
        actualBase: readbackBase,
        reason: `PR queued on unexpected base ${readbackBase}`,
      };
    }
    if (readbackSha !== null && readbackSha !== headSha) {
      return {
        action: 'head-mismatch',
        merged: false,
        queued: true,
        state: 'open',
        expectedHeadSha: headSha,
        actualHeadSha: readbackSha,
      };
    }
    return {
      action: 'queued',
      merged: false,
      queued: true,
      number,
      headSha,
      state: 'open',
      ...(options.expectedBase ? { base: readbackBase } : {}),
    };
  }
  return {
    action: 'readback-failed',
    merged: false,
    queued: false,
    state: readback?.state ?? 'unknown',
  };
}
