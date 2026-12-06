// Foreman L5/L6 unit tests: provider-agnostic PR registry, github-gh adapter (fake gh), and safe merge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PR_PROVIDER,
  createGitHubGhProvider,
  registerPrProvider,
  createPrProvider,
  listPrProviders,
  executeSafeMerge,
} from '../src/foreman/pr-provider.mjs';

const HEAD_SHA = 'd'.repeat(40);
const OTHER_SHA = 'e'.repeat(40);
const RECEIPT_HASH = '2'.repeat(64);

test('provider registry supports built-in github-gh and custom provider swaps', async () => {
  assert.equal(DEFAULT_PR_PROVIDER, 'github-gh');
  assert.ok(listPrProviders().includes('github-gh'));

  const fakeProvider = {
    name: 'custom-forge',
    createPr: async (input) => ({ number: 1, url: 'https://forge.example/1', state: 'open', headSha: HEAD_SHA, base: input.base, draft: false, mergeStateStatus: 'CLEAN' }),
    getPr: async ({ number }) => ({ number, url: 'https://forge.example/1', state: 'merged', headSha: HEAD_SHA, base: 'main', draft: false, mergeStateStatus: 'CLEAN' }),
    listFeedback: async () => [],
    getChecks: async () => ({ checks: [], allRequiredGreen: true }),
    mergePr: async ({ number, expectedHeadSha }) => ({ number, expectedHeadSha, strategy: 'squash' }),
  };

  registerPrProvider('custom-forge', () => fakeProvider);
  assert.ok(listPrProviders().includes('custom-forge'));
  const resolved = createPrProvider('custom-forge');
  assert.equal(resolved.name, 'custom-forge');
  const pr = await resolved.createPr({ head: 'orch/plan/p1', base: 'main', title: 'Test', body: 'Body' });
  assert.equal(pr.number, 1);

  assert.throws(() => createPrProvider('nonexistent-provider'), /Unknown PR provider/);
  registerPrProvider('broken-provider', () => ({ name: 'broken-provider' }));
  assert.throws(() => createPrProvider('broken-provider'), /missing required method/);
});

test('createGitHubGhProvider creates ready PR with body on stdin and reads back head', async () => {
  /** @type {Array<{ bin: string, argv: string[], stdin?: string }>} */
  const calls = [];
  const provider = createGitHubGhProvider({
    exec: async (bin, argv, opts) => {
      calls.push({ bin, argv, stdin: opts?.stdin });
      if (argv[0] === 'pr' && argv[1] === 'create') {
        return { code: 0, stdout: 'https://github.com/org/repo/pull/69\n', stderr: '' };
      }
      if (argv[0] === 'pr' && argv[1] === 'view') {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 69,
            url: 'https://github.com/org/repo/pull/69',
            state: 'OPEN',
            headRefOid: HEAD_SHA.toUpperCase(),
            baseRefName: 'main',
            isDraft: false,
            mergeStateStatus: 'CLEAN',
          }),
          stderr: '',
        };
      }
      throw new Error(`unexpected argv: ${argv.join(' ')}`);
    },
  });

  const pr = await provider.createPr({
    head: 'orch/plan/p69',
    base: 'main',
    title: 'Plan 69 delivery',
    body: '## Receipt\nbody text',
    repo: 'org/repo',
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].bin, 'gh');
  assert.deepEqual(calls[0].argv, [
    'pr',
    'create',
    '--head',
    'orch/plan/p69',
    '--base',
    'main',
    '--title',
    'Plan 69 delivery',
    '--body-file',
    '-',
    '--repo',
    'org/repo',
  ]);
  assert.ok(!calls[0].argv.includes('--draft'));
  assert.equal(calls[0].stdin, '## Receipt\nbody text');
  assert.equal(pr.number, 69);
  assert.equal(pr.state, 'open');
  assert.equal(pr.headSha, HEAD_SHA);
  assert.equal(pr.draft, false);

  // Draft PR sets --draft and rejects unsafe refs/repos
  await provider.createPr({
    head: 'orch/plan/p70',
    base: 'main',
    title: 'Draft PR',
    body: 'body',
    draft: true,
  });
  assert.ok(calls[2].argv.includes('--draft'));

  await assert.rejects(
    () => provider.createPr({ head: '--malicious', base: 'main', title: 'Bad', body: 'x' }),
    /head/
  );
  await assert.rejects(
    () => provider.createPr({ head: 'h', base: 'main', title: 'Bad', body: 'x', repo: '../escape' }),
    /repo/
  );
});

test('createGitHubGhProvider normalizes listFeedback and getChecks', async () => {
  const provider = createGitHubGhProvider({
    exec: async (_bin, argv) => {
      if (argv[0] === 'api' && argv[1].includes('/pulls/12/reviews')) {
        return {
          code: 0,
          stdout: JSON.stringify([{ id: 1, user: { login: 'coderabbitai[bot]' }, body: 'Review body', state: 'COMMENTED', submitted_at: '2026-12-06T00:00:00Z', commit_id: HEAD_SHA }]),
          stderr: '',
        };
      }
      if (argv[0] === 'api' && argv[1].includes('/pulls/12/comments')) {
        return {
          code: 0,
          stdout: JSON.stringify([{ id: 2, user: { login: 'cubic-dev-ai[bot]' }, body: 'Inline fix', path: 'src/a.mjs', line: 10, created_at: '2026-12-06T00:01:00Z', commit_id: HEAD_SHA }]),
          stderr: '',
        };
      }
      if (argv[0] === 'api' && argv[1].includes('/issues/12/comments')) {
        return {
          code: 0,
          stdout: JSON.stringify([{ id: 3, user: { login: 'kodus-ai[bot]' }, body: 'Summary note', created_at: '2026-12-06T00:02:00Z' }]),
          stderr: '',
        };
      }
      if (argv[0] === 'pr' && argv[1] === 'checks') {
        return {
          code: 0,
          stdout: JSON.stringify([
            { name: 'commit (ubuntu)', state: 'SUCCESS', bucket: 'pass', workflow: 'CI' },
            { name: 'commit (windows)', state: 'FAILURE', bucket: 'fail', workflow: 'CI' },
          ]),
          stderr: '',
        };
      }
      throw new Error(`unexpected argv: ${argv.join(' ')}`);
    },
  });

  const feedback = await provider.listFeedback({ number: 12, repo: 'org/repo' });
  assert.equal(feedback.length, 3);
  assert.deepEqual(
    feedback.map((f) => [f.kind, f.author]),
    [
      ['review', 'coderabbitai[bot]'],
      ['review-comment', 'cubic-dev-ai[bot]'],
      ['issue-comment', 'kodus-ai[bot]'],
    ]
  );
  assert.equal(feedback[1].path, 'src/a.mjs');
  assert.equal(feedback[1].line, 10);

  const checks = await provider.getChecks({ number: 12, headSha: HEAD_SHA });
  assert.equal(checks.allRequiredGreen, false);
  assert.equal(checks.checks.length, 2);
});

test('createGitHubGhProvider mergePr requires expectedHeadSha and passes --match-head-commit', async () => {
  /** @type {string[][]} */
  const calls = [];
  const provider = createGitHubGhProvider({
    exec: async (_bin, argv) => {
      calls.push(argv);
      return { code: 0, stdout: '', stderr: '' };
    },
  });

  await provider.mergePr({ number: 55, expectedHeadSha: HEAD_SHA.toUpperCase(), strategy: 'squash', repo: 'org/repo' });
  assert.deepEqual(calls[0], ['pr', 'merge', '55', '--squash', '--match-head-commit', HEAD_SHA, '--repo', 'org/repo']);

  await assert.rejects(() => provider.mergePr({ number: 55, expectedHeadSha: 'not-a-sha' }), /expectedHeadSha/);
});

test('executeSafeMerge respects owner mode, blocks on red checks/open comments, and checkpoints before merge + read-back', async () => {
  const events = [];
  let prState = 'open';
  const fakeProvider = {
    mergePr: async ({ number, expectedHeadSha }) => {
      events.push(`merge:${number}:${expectedHeadSha}`);
      prState = 'merged';
      return { number, expectedHeadSha, strategy: 'squash' };
    },
    getPr: async ({ number }) => {
      events.push(`getPr:${number}`);
      return { number, url: 'https://github.com/org/repo/pull/55', state: prState, headSha: HEAD_SHA, base: 'main', draft: false, mergeStateStatus: 'CLEAN' };
    },
  };

  // Owner mode makes zero merge or checkpoint calls
  const ownerRes = await executeSafeMerge({
    provider: fakeProvider,
    mergeMode: 'owner',
    number: 55,
    receipt: { headSha: HEAD_SHA, receiptHash: RECEIPT_HASH },
    checks: { allRequiredGreen: true, headSha: HEAD_SHA },
    hasOpenBlockingComments: false,
    checkpoint: async () => { events.push('checkpoint-owner'); },
  });
  assert.deepEqual(ownerRes, { action: 'wait-owner', merged: false });
  assert.deepEqual(events, []);

  // Auto mode blocked by open comments, red checks, or stale check head
  assert.deepEqual(
    await executeSafeMerge({
      provider: fakeProvider,
      mergeMode: 'auto',
      number: 55,
      receipt: { headSha: HEAD_SHA, receiptHash: RECEIPT_HASH },
      checks: { allRequiredGreen: true, headSha: HEAD_SHA },
      hasOpenBlockingComments: true,
      checkpoint: async () => { events.push('checkpoint'); },
    }),
    { action: 'blocked', merged: false, reason: 'open-blocking-comments' }
  );
  assert.deepEqual(
    await executeSafeMerge({
      provider: fakeProvider,
      mergeMode: 'auto',
      number: 55,
      receipt: { headSha: HEAD_SHA, receiptHash: RECEIPT_HASH },
      checks: { allRequiredGreen: false, headSha: HEAD_SHA },
      hasOpenBlockingComments: false,
      checkpoint: async () => { events.push('checkpoint'); },
    }),
    { action: 'blocked', merged: false, reason: 'checks-not-green' }
  );
  assert.deepEqual(
    await executeSafeMerge({
      provider: fakeProvider,
      mergeMode: 'auto',
      number: 55,
      receipt: { headSha: HEAD_SHA, receiptHash: RECEIPT_HASH },
      checks: { allRequiredGreen: true, headSha: OTHER_SHA },
      hasOpenBlockingComments: false,
      checkpoint: async () => { events.push('checkpoint'); },
    }),
    { action: 'blocked', merged: false, reason: 'checks-stale-head' }
  );
  assert.deepEqual(events, []);

  // Happy path: checkpoint -> mergePr -> getPr read-back
  const mergedRes = await executeSafeMerge({
    provider: fakeProvider,
    mergeMode: 'auto',
    number: 55,
    repo: 'org/repo',
    receipt: { headSha: HEAD_SHA, receiptHash: RECEIPT_HASH },
    checks: { allRequiredGreen: true, headSha: HEAD_SHA },
    hasOpenBlockingComments: false,
    checkpoint: async ({ number, headSha, receiptHash }) => {
      events.push(`checkpoint:${number}:${headSha}:${receiptHash}`);
    },
  });
  assert.deepEqual(mergedRes, { action: 'merged', merged: true, number: 55, headSha: HEAD_SHA });
  assert.deepEqual(events, [
    `checkpoint:55:${HEAD_SHA}:${RECEIPT_HASH}`,
    `merge:55:${HEAD_SHA}`,
    'getPr:55',
  ]);

  // Read-back fails closed if PR is not merged
  const failProvider = {
    mergePr: async () => ({ number: 56, expectedHeadSha: HEAD_SHA, strategy: 'squash' }),
    getPr: async () => ({ number: 56, state: 'open' }),
  };
  const failReadback = await executeSafeMerge({
    provider: failProvider,
    mergeMode: 'auto',
    number: 56,
    receipt: { headSha: HEAD_SHA, receiptHash: RECEIPT_HASH },
    checks: { allRequiredGreen: true, headSha: HEAD_SHA },
    hasOpenBlockingComments: false,
    checkpoint: async () => {},
  });
  assert.deepEqual(failReadback, { action: 'readback-failed', merged: false, state: 'open' });
});
