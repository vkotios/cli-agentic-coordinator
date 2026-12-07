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
      if (argv[0] === 'repo' && argv[1] === 'view') {
        return {
          code: 0,
          stdout: JSON.stringify({ nameWithOwner: 'org/repo', url: 'https://github.com/org/repo' }),
          stderr: '',
        };
      }
      if (argv[0] === 'api' && argv[1] === 'graphql') {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  number: 69,
                  url: 'https://github.com/org/repo/pull/69',
                  state: 'OPEN',
                  headRefOid: HEAD_SHA.toUpperCase(),
                  baseRefName: 'main',
                  isDraft: false,
                  mergeStateStatus: 'CLEAN',
                  isInMergeQueue: false,
                  mergeQueueEntry: null,
                  autoMergeRequest: null,
                },
              },
            },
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
  assert.equal(pr.queued, false);

  // Draft PR sets --draft and honors created PR URL host/repo on read-back; hostname option propagates to createPr and mergePr
  await provider.createPr({
    head: 'orch/plan/p70',
    base: 'main',
    title: 'Draft PR',
    body: 'body',
    draft: true,
  });
  assert.ok(calls[2].argv.includes('--draft'));
  assert.ok(calls[3].argv.includes('owner=org'));
  assert.ok(calls[3].argv.includes('name=repo'));

  const gheCalls = [];
  const gheProvider = createGitHubGhProvider({
    hostname: 'ghe.example.com',
    exec: async (_bin, argv) => {
      gheCalls.push(argv);
      if (argv[0] === 'pr' && argv[1] === 'create') {
        return { code: 0, stdout: 'https://ghe.example.com/org/repo/pull/70\n', stderr: '' };
      }
      if (argv[0] === 'api' && argv[1] === 'graphql') {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  number: 70,
                  url: 'https://ghe.example.com/org/repo/pull/70',
                  state: 'OPEN',
                  headRefOid: HEAD_SHA,
                  baseRefName: 'main',
                  isDraft: false,
                  mergeStateStatus: 'CLEAN',
                  isInMergeQueue: false,
                  mergeQueueEntry: null,
                  autoMergeRequest: null,
                },
              },
            },
          }),
          stderr: '',
        };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  await gheProvider.createPr({ head: 'h', base: 'main', title: 'GHE', body: 'b', repo: 'org/repo' });
  assert.ok(gheCalls[0].includes('ghe.example.com/org/repo'));
  await gheProvider.mergePr({ number: 70, expectedHeadSha: HEAD_SHA, repo: 'org/repo' });
  assert.ok(gheCalls[2].includes('ghe.example.com/org/repo'));

  // getPr detects mergeQueueEntry / isInMergeQueue even when autoMergeRequest is null
  const mqProvider = createGitHubGhProvider({
    exec: async () => ({
      code: 0,
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 88,
              url: 'https://github.com/org/repo/pull/88',
              state: 'OPEN',
              headRefOid: HEAD_SHA,
              baseRefName: 'main',
              isDraft: false,
              mergeStateStatus: 'CLEAN',
              isInMergeQueue: true,
              mergeQueueEntry: { id: 'mq-1', state: 'QUEUED' },
              autoMergeRequest: null,
            },
          },
        },
      }),
      stderr: '',
    }),
  });
  const mqPr = await mqProvider.getPr({ number: 88, repo: 'org/repo' });
  assert.equal(mqPr.state, 'open');
  assert.equal(mqPr.queued, true);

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
      if (argv[0] === 'api' && argv.includes('--paginate') && argv.includes('--slurp') && argv.some((a) => a.includes('/pulls/12/reviews'))) {
        return {
          code: 0,
          stdout: JSON.stringify([
            [{ id: 1, user: { login: 'coderabbitai[bot]' }, body: 'Review body', state: 'COMMENTED', submitted_at: '2026-12-06T00:00:00Z', commit_id: HEAD_SHA }],
            [{ id: 4, user: { login: 'cubic-dev-ai[bot]' }, body: 'Page 2 review', state: 'COMMENTED', submitted_at: '2026-12-06T00:03:00Z', commit_id: HEAD_SHA }],
          ]),
          stderr: '',
        };
      }
      if (argv[0] === 'api' && argv.includes('--paginate') && argv.includes('--slurp') && argv.some((a) => a.includes('/pulls/12/comments'))) {
        return {
          code: 0,
          stdout: JSON.stringify([[{ id: 2, user: { login: 'cubic-dev-ai[bot]' }, body: 'Inline fix', path: 'src/a.mjs', line: 10, created_at: '2026-12-06T00:01:00Z', commit_id: HEAD_SHA }]]),
          stderr: '',
        };
      }
      if (argv[0] === 'api' && argv.includes('--paginate') && argv.includes('--slurp') && argv.some((a) => a.includes('/issues/12/comments'))) {
        return {
          code: 0,
          stdout: JSON.stringify([[{ id: 3, user: { login: 'kodus-ai[bot]' }, body: 'Summary note', created_at: '2026-12-06T00:02:00Z' }]]),
          stderr: '',
        };
      }
      if (argv[0] === 'api' && argv[1] === 'graphql') {
        const isPage2 = argv.includes('endCursor=CURSOR_1');
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: HEAD_SHA,
                  commits: {
                    nodes: [
                      {
                        commit: {
                          oid: HEAD_SHA,
                          statusCheckRollup: {
                            contexts: {
                              pageInfo: { hasNextPage: !isPage2, endCursor: isPage2 ? null : 'CURSOR_1' },
                              nodes: isPage2
                                ? [{ __typename: 'CheckRun', name: 'commit (windows)', status: 'COMPLETED', conclusion: 'FAILURE', isRequired: true }]
                                : [
                                    { __typename: 'CheckRun', name: 'commit (ubuntu)', status: 'COMPLETED', conclusion: 'SUCCESS', isRequired: true },
                                    { __typename: 'CheckRun', name: 'advisory-lint', status: 'COMPLETED', conclusion: 'FAILURE', isRequired: false },
                                  ],
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          stderr: '',
        };
      }
      throw new Error(`unexpected argv: ${argv.join(' ')}`);
    },
  });

  const feedback = await provider.listFeedback({ number: 12, repo: 'org/repo' });
  assert.equal(feedback.length, 4);
  assert.deepEqual(
    feedback.map((f) => [f.kind, f.author]),
    [
      ['review', 'coderabbitai[bot]'],
      ['review', 'cubic-dev-ai[bot]'],
      ['review-comment', 'cubic-dev-ai[bot]'],
      ['issue-comment', 'kodus-ai[bot]'],
    ]
  );
  assert.equal(feedback[2].path, 'src/a.mjs');
  assert.equal(feedback[2].line, 10);

  const checks = await provider.getChecks({ number: 12, repo: 'org/repo' });
  assert.equal(checks.number, 12);
  assert.equal(checks.repo, 'org/repo');
  assert.equal(checks.headSha, HEAD_SHA);
  assert.equal(checks.allRequiredGreen, false);
  assert.equal(checks.requiredCount, 2);
  assert.equal(checks.checks.length, 3);
});

test('createGitHubGhProvider getChecks resolves GHE host, uses string -f for numeric owner/repo, handles null rollup, and rejects torn pagination', async () => {
  let mode = 'optional-fail';
  let pageCall = 0;
  /** @type {string[][]} */
  const gqlArgvs = [];
  const provider = createGitHubGhProvider({
    exec: async (_bin, argv) => {
      if (argv[0] === 'repo' && argv[1] === 'view') {
        return {
          code: 0,
          stdout: JSON.stringify({ nameWithOwner: '123/456', url: 'https://ghe.example.com/123/456' }),
          stderr: '',
        };
      }
      assert.equal(argv[0], 'api');
      assert.equal(argv[1], 'graphql');
      gqlArgvs.push(argv);
      pageCall++;
      if (mode === 'torn') {
        const isPage2 = argv.includes('endCursor=C1');
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: OTHER_SHA,
                  commits: {
                    nodes: [
                      {
                        commit: {
                          oid: OTHER_SHA,
                          statusCheckRollup: {
                            contexts: {
                              pageInfo: { hasNextPage: !isPage2, endCursor: isPage2 ? null : 'C1' },
                              nodes: [
                                {
                                  __typename: 'CheckRun',
                                  name: isPage2 ? 'p2' : 'p1',
                                  status: 'COMPLETED',
                                  conclusion: Math.floor((pageCall - 1) / 2) % 2 === 0 ? 'SUCCESS' : 'FAILURE',
                                  isRequired: true,
                                },
                              ],
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          stderr: '',
        };
      }
      if (mode === 'null-continuation') {
        const isPage2 = argv.includes('endCursor=C1');
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: OTHER_SHA,
                  commits: {
                    nodes: [
                      {
                        commit: {
                          oid: OTHER_SHA,
                          statusCheckRollup: isPage2
                            ? null
                            : {
                                contexts: {
                                  pageInfo: { hasNextPage: true, endCursor: 'C1' },
                                  nodes: [{ __typename: 'CheckRun', name: 'p1', status: 'COMPLETED', conclusion: 'SUCCESS', isRequired: true }],
                                },
                              },
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
          stderr: '',
        };
      }
      const rollup =
        mode === 'null-rollup'
          ? null
          : {
              contexts: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  { __typename: 'CheckRun', name: 'required-ci', status: 'COMPLETED', conclusion: 'SUCCESS', isRequired: true },
                  { __typename: 'StatusContext', context: 'advisory-status', state: 'FAILURE', isRequired: false },
                ],
              },
            };
      const baseRef =
        mode === 'missing-required'
          ? { refUpdateRule: { requiredStatusCheckContexts: ['required-ci', 'missing-required-job'] } }
          : null;
      return {
        code: 0,
        stdout: JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                headRefOid: OTHER_SHA,
                baseRef,
                commits: { nodes: [{ commit: { oid: OTHER_SHA, statusCheckRollup: rollup } }] },
              },
            },
          },
        }),
        stderr: '',
      };
    },
  });

  const optFail = await provider.getChecks({ number: 22 });
  assert.equal(optFail.number, 22);
  assert.equal(optFail.repo, 'ghe.example.com/123/456');
  assert.equal(optFail.headSha, OTHER_SHA);
  assert.equal(optFail.allRequiredGreen, true);
  assert.equal(optFail.requiredCount, 1);
  // Verifies GHE --hostname and string -f flags for numeric owner/name
  assert.ok(gqlArgvs[0].includes('--hostname'));
  assert.equal(gqlArgvs[0][gqlArgvs[0].indexOf('--hostname') + 1], 'ghe.example.com');
  assert.equal(gqlArgvs[0][gqlArgvs[0].indexOf('owner=123') - 1], '-f');
  assert.equal(gqlArgvs[0][gqlArgvs[0].indexOf('name=456') - 1], '-f');

  mode = 'missing-required';
  const missingReq = await provider.getChecks({ number: 22, requireChecks: true });
  assert.equal(missingReq.allRequiredGreen, false);
  assert.equal(missingReq.requiredCount, 2);
  assert.ok(missingReq.checks.some((c) => c.name === 'missing-required-job' && c.bucket === 'pending' && c.required));

  mode = 'null-rollup';
  assert.equal((await provider.getChecks({ number: 22, requireChecks: false })).allRequiredGreen, true);
  assert.equal((await provider.getChecks({ number: 22, requireChecks: true })).allRequiredGreen, false);

  mode = 'null-continuation';
  await assert.rejects(() => provider.getChecks({ number: 22 }), /continuation page/);

  mode = 'torn';
  await assert.rejects(() => provider.getChecks({ number: 22 }), /changed during multi-page pagination/);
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
  /** @type {any[]} */
  const mergeArgs = [];
  /** @type {any[]} */
  const getPrArgs = [];
  let prState = 'open';
  const fakeProvider = {
    mergePr: async (args) => {
      mergeArgs.push(args);
      events.push(`merge:${args.number}:${args.expectedHeadSha}`);
      prState = 'merged';
      return { number: args.number, expectedHeadSha: args.expectedHeadSha, strategy: 'squash' };
    },
    getPr: async (args) => {
      getPrArgs.push(args);
      events.push(`getPr:${args.number}`);
      return { number: args.number, url: 'https://github.com/org/repo/pull/55', state: prState, headSha: HEAD_SHA, base: 'main', draft: false, mergeStateStatus: 'CLEAN' };
    },
  };

  const approvedReceipt = {
    headSha: HEAD_SHA,
    receiptHash: RECEIPT_HASH,
    seniorReview: { required: false, verdict: 'not-required' },
  };
  const noBlockers = async () => false;

  // Owner mode makes zero merge or checkpoint calls
  const ownerRes = await executeSafeMerge({
    provider: fakeProvider,
    mergeMode: 'owner',
    number: 55,
    receipt: approvedReceipt,
    checks: { allRequiredGreen: true, headSha: HEAD_SHA },
    hasOpenBlockingComments: false,
    checkpoint: async () => { events.push('checkpoint-owner'); },
  });
  assert.deepEqual(ownerRes, { action: 'wait-owner', merged: false });
  assert.deepEqual(events, []);

  // Auto mode blocked by seniorReview changes-requested, open comments, red checks, missing/stale check head
  assert.deepEqual(
    await executeSafeMerge({
      provider: fakeProvider,
      mergeMode: 'auto',
      number: 55,
      receipt: { headSha: HEAD_SHA, receiptHash: RECEIPT_HASH, seniorReview: { required: true, verdict: 'changes-requested' } },
      checks: { allRequiredGreen: true, headSha: HEAD_SHA },
      hasOpenBlockingComments: noBlockers,
      checkpoint: async () => { events.push('checkpoint'); },
    }),
    { action: 'blocked', merged: false, reason: 'senior-review-not-approved' }
  );
  assert.deepEqual(
    await executeSafeMerge({
      provider: fakeProvider,
      mergeMode: 'auto',
      number: 55,
      receipt: approvedReceipt,
      checks: { allRequiredGreen: true, headSha: HEAD_SHA },
      hasOpenBlockingComments: async () => true,
      checkpoint: async () => { events.push('checkpoint'); },
    }),
    { action: 'blocked', merged: false, reason: 'open-blocking-comments' }
  );
  assert.deepEqual(
    await executeSafeMerge({
      provider: fakeProvider,
      mergeMode: 'auto',
      number: 55,
      receipt: approvedReceipt,
      checks: { allRequiredGreen: false, headSha: HEAD_SHA },
      hasOpenBlockingComments: noBlockers,
      checkpoint: async () => { events.push('checkpoint'); },
    }),
    { action: 'blocked', merged: false, reason: 'checks-not-green' }
  );
  assert.deepEqual(
    await executeSafeMerge({
      provider: fakeProvider,
      mergeMode: 'auto',
      number: 55,
      receipt: approvedReceipt,
      checks: { allRequiredGreen: true },
      hasOpenBlockingComments: noBlockers,
      checkpoint: async () => { events.push('checkpoint'); },
    }),
    { action: 'blocked', merged: false, reason: 'missing-checks-head' }
  );
  assert.deepEqual(
    await executeSafeMerge({
      provider: fakeProvider,
      mergeMode: 'auto',
      number: 55,
      receipt: approvedReceipt,
      checks: { number: 99, allRequiredGreen: true, headSha: HEAD_SHA },
      hasOpenBlockingComments: noBlockers,
      checkpoint: async () => { events.push('checkpoint'); },
    }),
    { action: 'blocked', merged: false, reason: 'checks-pr-mismatch' }
  );
  assert.deepEqual(
    await executeSafeMerge({
      provider: fakeProvider,
      mergeMode: 'auto',
      number: 55,
      repo: 'org/repo',
      receipt: approvedReceipt,
      checks: { number: 55, repo: 'other/repo', allRequiredGreen: true, headSha: HEAD_SHA },
      hasOpenBlockingComments: noBlockers,
      checkpoint: async () => { events.push('checkpoint'); },
    }),
    { action: 'blocked', merged: false, reason: 'checks-repo-mismatch' }
  );
  assert.deepEqual(
    await executeSafeMerge({
      provider: fakeProvider,
      mergeMode: 'auto',
      number: 55,
      receipt: approvedReceipt,
      checks: { allRequiredGreen: true, headSha: OTHER_SHA },
      hasOpenBlockingComments: noBlockers,
      checkpoint: async () => { events.push('checkpoint'); },
    }),
    { action: 'blocked', merged: false, reason: 'checks-stale-head' }
  );
  assert.deepEqual(events, []);

  // Blocking comment arriving during checkpoint aborts mergePr
  let commentsOpen = false;
  const raceBlocked = await executeSafeMerge({
    provider: fakeProvider,
    mergeMode: 'auto',
    number: 55,
    receipt: approvedReceipt,
    checks: { allRequiredGreen: true, headSha: HEAD_SHA },
    hasOpenBlockingComments: async () => commentsOpen,
    checkpoint: async () => {
      events.push('checkpoint-race');
      commentsOpen = true;
    },
  });
  assert.deepEqual(raceBlocked, { action: 'blocked', merged: false, reason: 'open-blocking-comments' });
  assert.deepEqual(events, ['checkpoint-race']);
  events.length = 0;

  // Happy path: checkpoint -> recheck -> mergePr -> getPr read-back (equivalent repo identity spellings pass)
  const mergedRes = await executeSafeMerge({
    provider: fakeProvider,
    mergeMode: 'auto',
    number: 55,
    repo: 'org/repo',
    receipt: { headSha: HEAD_SHA, receiptHash: RECEIPT_HASH, seniorReview: { required: true, verdict: 'approved' } },
    checks: { number: 55, repo: 'ghe.example.com/ORG/REPO', allRequiredGreen: true, headSha: HEAD_SHA },
    hasOpenBlockingComments: false,
    recheckBlockingComments: noBlockers,
    checkpoint: async ({ number, headSha, receiptHash }) => {
      events.push(`checkpoint:${number}:${headSha}:${receiptHash}`);
    },
  });
  assert.deepEqual(mergedRes, { action: 'merged', merged: true, number: 55, headSha: HEAD_SHA });
  assert.deepEqual(mergeArgs, [{ number: 55, expectedHeadSha: HEAD_SHA, repo: 'org/repo' }]);
  assert.deepEqual(getPrArgs, [{ number: 55, repo: 'org/repo' }]);
  assert.deepEqual(events, [
    `checkpoint:55:${HEAD_SHA}:${RECEIPT_HASH}`,
    `merge:55:${HEAD_SHA}`,
    'getPr:55',
  ]);

  // Cross-host repo mismatch blocks before checkpoint
  assert.deepEqual(
    await executeSafeMerge({
      provider: fakeProvider,
      mergeMode: 'auto',
      number: 55,
      repo: 'github.com/org/repo',
      receipt: approvedReceipt,
      checks: { number: 55, repo: 'ghe.example.com/org/repo', allRequiredGreen: true, headSha: HEAD_SHA },
      hasOpenBlockingComments: noBlockers,
      checkpoint: async () => { throw new Error('should not checkpoint'); },
    }),
    { action: 'blocked', merged: false, reason: 'checks-repo-mismatch' }
  );

  // Merge queue: accepts either mergePr queued:true or read-back queued:true, and checks read-back headSha
  const queuedByMergeRes = await executeSafeMerge({
    provider: {
      mergePr: async () => ({ number: 57, expectedHeadSha: HEAD_SHA, strategy: 'squash', queued: true }),
      getPr: async () => ({ number: 57, state: 'open', headSha: HEAD_SHA, queued: false }),
    },
    mergeMode: 'auto',
    number: 57,
    receipt: approvedReceipt,
    checks: { allRequiredGreen: true, headSha: HEAD_SHA },
    hasOpenBlockingComments: noBlockers,
    checkpoint: async () => {},
  });
  assert.deepEqual(queuedByMergeRes, {
    action: 'queued',
    merged: false,
    queued: true,
    number: 57,
    headSha: HEAD_SHA,
    state: 'open',
  });

  const headMismatchMerged = await executeSafeMerge({
    provider: {
      mergePr: async () => ({ number: 58, expectedHeadSha: HEAD_SHA, strategy: 'squash' }),
      getPr: async () => ({ number: 58, state: 'merged', headSha: OTHER_SHA }),
    },
    mergeMode: 'auto',
    number: 58,
    receipt: approvedReceipt,
    checks: { allRequiredGreen: true, headSha: HEAD_SHA },
    hasOpenBlockingComments: noBlockers,
    checkpoint: async () => {},
  });
  assert.deepEqual(headMismatchMerged, {
    action: 'head-mismatch',
    merged: false,
    queued: false,
    state: 'merged',
    expectedHeadSha: HEAD_SHA,
    actualHeadSha: OTHER_SHA,
  });

  const headMismatchQueued = await executeSafeMerge({
    provider: {
      mergePr: async () => ({ number: 59, expectedHeadSha: HEAD_SHA, strategy: 'squash' }),
      getPr: async () => ({ number: 59, state: 'open', headSha: OTHER_SHA, queued: true }),
    },
    mergeMode: 'auto',
    number: 59,
    receipt: approvedReceipt,
    checks: { allRequiredGreen: true, headSha: HEAD_SHA },
    hasOpenBlockingComments: noBlockers,
    checkpoint: async () => {},
  });
  assert.deepEqual(headMismatchQueued, {
    action: 'head-mismatch',
    merged: false,
    queued: true,
    state: 'open',
    expectedHeadSha: HEAD_SHA,
    actualHeadSha: OTHER_SHA,
  });

  // Non-GitHub nested repo identifiers and null resolveRepo() fallback preserve explicitRepo
  const nestedCalls = [];
  const nestedProvider = {
    resolveRepo: async () => null,
    mergePr: async (args) => { nestedCalls.push(['merge', args]); return { number: 60, expectedHeadSha: HEAD_SHA }; },
    getPr: async (args) => { nestedCalls.push(['getPr', args]); return { number: 60, state: 'merged', headSha: HEAD_SHA }; },
  };
  const nestedRes = await executeSafeMerge({
    provider: nestedProvider,
    mergeMode: 'auto',
    number: 60,
    repo: 'group/division/team/project',
    receipt: approvedReceipt,
    checks: { number: 60, repo: 'group/division/team/project', allRequiredGreen: true, headSha: HEAD_SHA },
    hasOpenBlockingComments: noBlockers,
    checkpoint: async () => {},
  });
  assert.deepEqual(nestedRes, { action: 'merged', merged: true, number: 60, headSha: HEAD_SHA });
  assert.deepEqual(nestedCalls, [
    ['merge', { number: 60, expectedHeadSha: HEAD_SHA, repo: 'group/division/team/project' }],
    ['getPr', { number: 60, repo: 'group/division/team/project' }],
  ]);

  // If resolveRepo returns null and no explicit repo was given, checks.repo blocks as checks-repo-mismatch
  assert.deepEqual(
    await executeSafeMerge({
      provider: nestedProvider,
      mergeMode: 'auto',
      number: 60,
      receipt: approvedReceipt,
      checks: { number: 60, repo: 'org/repo', allRequiredGreen: true, headSha: HEAD_SHA },
      hasOpenBlockingComments: noBlockers,
      checkpoint: async () => { throw new Error('should not checkpoint'); },
    }),
    { action: 'blocked', merged: false, reason: 'checks-repo-mismatch' }
  );

  // provider.sameRepo must return a synchronous boolean (fail closed on Promises / non-booleans)
  await assert.rejects(
    () => executeSafeMerge({
      provider: {
        sameRepo: /** @type {any} */ (async () => true),
        mergePr: async () => { throw new Error('should not merge'); },
        getPr: async () => { throw new Error('should not read back'); },
      },
      mergeMode: 'auto',
      number: 61,
      repo: 'org/repo-a',
      receipt: approvedReceipt,
      checks: { number: 61, repo: 'org/repo-b', allRequiredGreen: true, headSha: HEAD_SHA },
      hasOpenBlockingComments: noBlockers,
      checkpoint: async () => { throw new Error('should not checkpoint'); },
    }),
    /sameRepo must return a synchronous boolean/
  );
  assert.deepEqual(
    await executeSafeMerge({
      provider: {
        sameRepo: () => false,
        mergePr: async () => { throw new Error('should not merge'); },
        getPr: async () => { throw new Error('should not read back'); },
      },
      mergeMode: 'auto',
      number: 61,
      repo: 'org/repo-a',
      receipt: approvedReceipt,
      checks: { number: 61, repo: 'org/repo-b', allRequiredGreen: true, headSha: HEAD_SHA },
      hasOpenBlockingComments: noBlockers,
      checkpoint: async () => { throw new Error('should not checkpoint'); },
    }),
    { action: 'blocked', merged: false, reason: 'checks-repo-mismatch' }
  );

  // Read-back fails closed if PR is neither merged nor queued
  const failProvider = {
    mergePr: async () => ({ number: 56, expectedHeadSha: HEAD_SHA, strategy: 'squash', queued: false }),
    getPr: async () => ({ number: 56, state: 'open', queued: false }),
  };
  const failReadback = await executeSafeMerge({
    provider: failProvider,
    mergeMode: 'auto',
    number: 56,
    receipt: approvedReceipt,
    checks: { allRequiredGreen: true, headSha: HEAD_SHA },
    hasOpenBlockingComments: noBlockers,
    checkpoint: async () => {},
  });
  assert.deepEqual(failReadback, { action: 'readback-failed', merged: false, queued: false, state: 'open' });
});

test('createGitHubGhProvider findOpenPrByHead discovers open PR or returns null', async () => {
  const calls = [];
  const provider = createGitHubGhProvider({
    exec: async (_bin, argv) => {
      calls.push(argv);
      if (argv[0] === 'pr' && argv[1] === 'list') {
        if (argv.includes('orch/plan/missing')) {
          return { code: 0, stdout: '[]', stderr: '' };
        }
        return { code: 0, stdout: JSON.stringify([{ number: 77 }]), stderr: '' };
      }
      if (argv[0] === 'api' && argv[1] === 'graphql') {
        return {
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  number: 77,
                  url: 'https://github.com/org/repo/pull/77',
                  state: 'OPEN',
                  headRefOid: HEAD_SHA,
                  baseRefName: 'main',
                  isDraft: false,
                  mergeStateStatus: 'CLEAN',
                  isInMergeQueue: false,
                  mergeQueueEntry: null,
                  autoMergeRequest: null,
                },
              },
            },
          }),
          stderr: '',
        };
      }
      throw new Error(`unexpected argv: ${argv.join(' ')}`);
    },
  });

  const none = await provider.findOpenPrByHead({ head: 'orch/plan/missing', base: 'main', repo: 'org/repo' });
  assert.equal(none, null);

  const found = await provider.findOpenPrByHead({ head: 'orch/plan/alpha-plan-0001', base: 'main', repo: 'org/repo' });
  assert.equal(found?.number, 77);
  assert.equal(found?.headSha, HEAD_SHA);
  const listCalls = calls.filter((a) => a[0] === 'pr' && a[1] === 'list');
  assert.equal(listCalls.length, 2);
  assert.deepEqual(listCalls[0], ['pr', 'list', '--state', 'open', '--head', 'orch/plan/missing', '--limit', '1', '--json', 'number', '--base', 'main', '--repo', 'org/repo']);
  assert.deepEqual(listCalls[1], ['pr', 'list', '--state', 'open', '--head', 'orch/plan/alpha-plan-0001', '--limit', '1', '--json', 'number', '--base', 'main', '--repo', 'org/repo']);
});
