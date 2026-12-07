import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TEST_ROOT } from './helpers.mjs';
import { makeRepo, commitAll, g } from './wf-helpers.mjs';
import { Store } from '../src/foreman/store.mjs';
import { addProject, submitPlan, approvePlan, showPlan, reviewPlan, addPlanFixItem, resolvePlanFeedback } from '../src/foreman/api.mjs';
import { saveSettings } from '../src/foreman/settings.mjs';
import { fixtureTask } from './foreman-fixtures.mjs';
import { planBranchName, planBranchRef } from '../src/foreman/plan-branch.mjs';
import { deliverPlanStep, reconcilePlanDeliveries, parseRepoFromDeliveryUrl } from '../src/foreman/plan-delivery.mjs';
import { registerPrProvider } from '../src/foreman/pr-provider.mjs';
import { Dispatcher } from '../src/foreman/dispatcher.mjs';

const GITHUB_URL = 'https://github.com/org/repo.git';

function setupEnv(t, name) {
  const base = path.join(TEST_ROOT, `fm-deliv-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(base, { recursive: true });
  const store = Store.open(base);
  t.after(() => {
    store.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const repo = path.join(base, 'repo');
  const A = makeRepo(repo, { 'README.md': 'base\n' });
  addProject(store, { id: 'alpha', repo }, 'test');
  return { base, store, repo, A };
}

/** @param {any} store @param {string} repo @param {string} A @param {{ goalId?: string, goalText?: string, files?: Record<string, string>, allowlist?: string[], itemRisk?: string }} [opts] */
function makeIntegratedPlan(store, repo, A, { goalId = 'g1', goalText = undefined, files = { 'src/a.mjs': 'export const a = 1;\n' }, allowlist = ['src/a.mjs'], itemRisk = undefined } = {}) {
  const itemSpec = {
    title: 'Implement slice feature',
    handoff: 'TASK: implement feature',
    allowlist,
    acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
    task: fixtureTask(),
  };
  const sub = submitPlan(store, {
    project: 'alpha',
    goal: { id: goalId, text: goalText ?? `Ship ${goalId}` },
    items: [{ id: 's1', ...itemSpec }],
  }, 'test');
  store.setGoalStatus('alpha', goalId, 'approved', 'test');
  approvePlan(store, sub.plan.id, sub.sha256, 'test');
  const itemId = sub.mapping.s1;
  if (itemRisk) {
    const cur = store.getItem(itemId);
    store.q('UPDATE items SET spec_json = ? WHERE id = ?').run(JSON.stringify({ ...cur.spec, risk: itemRisk }), itemId);
  }
  const branch = planBranchName(sub.plan.id);
  const dBranch = store.beginDelivery({ plan: sub.plan.id, kind: 'plan-branch', targetSha: A, actor: 'test' });
  store.setPlanBranch(sub.plan.id, { branch, base: 'main', baseSha: A, headSha: A }, 'test');
  store.finishDelivery(dBranch.id, 'done', null, 'test');

  g(repo, 'checkout', '-q', '-B', branch, A);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const tipSha = commitAll(repo, 'integrated commit');
  g(repo, 'update-ref', planBranchRef(sub.plan.id), tipSha);
  g(repo, 'checkout', '-q', 'main');

  store.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(itemId);
  const deliv = store.beginDelivery({ plan: sub.plan.id, item: itemId, kind: 'integrate', beforeSha: A, targetSha: tipSha, data: { receiptId: '1' }, actor: 'test' });
  store.completeIntegration({ plan: sub.plan.id, item: itemId, delivery: deliv.id, fromSha: A, toSha: tipSha, actor: 'test' });
  return { planId: sub.plan.id, itemId, branch, baseSha: A, tipSha };
}

function advancePlanFixCommit(store, repo, planId, fixItemId, branch, files) {
  const planBefore = store.getPlan(planId);
  const prevTip = planBefore.head_sha;
  g(repo, 'checkout', '-q', branch);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const newTip = commitAll(repo, 'fix commit');
  g(repo, 'update-ref', planBranchRef(planId), newTip);
  g(repo, 'checkout', '-q', 'main');
  store.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(fixItemId);
  const d = store.beginDelivery({ plan: planId, item: fixItemId, kind: 'integrate', beforeSha: prevTip, targetSha: newTip, data: { receiptId: 'fix-1' }, actor: 'test' });
  store.completeIntegration({ plan: planId, item: fixItemId, delivery: d.id, fromSha: prevTip, toSha: newTip, actor: 'test' });
  return newTip;
}

const greenChecks = (number, headSha, repo = 'org/repo', extra = []) => ({
  number,
  repo,
  headSha,
  checks: [{ name: 'ci/test', state: 'SUCCESS', bucket: 'pass', required: true }, ...extra],
  requiredCount: 1 + extra.filter((c) => c.required).length,
  allRequiredGreen: true,
});

const failedChecks = (number, headSha, repo = 'org/repo') => ({
  number,
  repo,
  headSha,
  checks: [{ name: 'ci/test', state: 'FAILURE', bucket: 'fail', required: true }],
  requiredCount: 1,
  allRequiredGreen: false,
});

test('parseRepoFromDeliveryUrl derives trusted owner/repo across https, ssh, and scp forms (S1)', () => {
  assert.equal(parseRepoFromDeliveryUrl('https://github.com/vkotios/cli-agentic-coordinator.git'), 'vkotios/cli-agentic-coordinator');
  assert.equal(parseRepoFromDeliveryUrl('ssh://git@github.com:22/vkotios/cli-agentic-coordinator.git'), 'vkotios/cli-agentic-coordinator');
  assert.equal(parseRepoFromDeliveryUrl('git@github.com:vkotios/cli-agentic-coordinator.git'), 'vkotios/cli-agentic-coordinator');
  assert.equal(parseRepoFromDeliveryUrl('https://ghe.example.com/org/repo.git'), 'ghe.example.com/org/repo');
  assert.equal(parseRepoFromDeliveryUrl('https://github.com/only-owner'), null);
  assert.equal(parseRepoFromDeliveryUrl('https://user:pass@github.com/org/repo.git'), null);
});

test('deliverPlanStep L4/L5: plan-acceptance failure routing + cache (B4, C2), rework item (B1), S1 repo derivation, S2 CAS, control-char goal (B10)', async (t) => {
  const { store, repo, A } = setupEnv(t, 'sr-pr');
  const { planId, itemId, branch, tipSha } = makeIntegratedPlan(store, repo, A, { goalText: 'Ship\tfeat\x07\u202e' });

  let currentTip = tipSha;
  const calls = [];
  const providerName = `fake-deliv-${crypto.randomBytes(3).toString('hex')}`;
  registerPrProvider(providerName, () => ({
    async resolveRepo() { throw new Error('must derive repo from delivery.url, not .git/config'); },
    async findOpenPrByHead() { return null; },
    async createPr(input) {
      calls.push(['createPr', input]);
      return { number: 71, url: 'https://github.com/org/repo/pull/71', state: 'open', headSha: currentTip, base: 'main', queued: false };
    },
    async getPr() { return { number: 71, state: 'open', headSha: currentTip, base: 'main', queued: false }; },
    async listFeedback() { return []; },
    async getChecks() { return greenChecks(71, currentTip); },
    async mergePr() { throw new Error('owner mode must not call mergePr'); },
  }));

  saveSettings(store, {
    delivery: {
      enabled: true,
      url: GITHUB_URL,
      provider: providerName,
      seniorReviewMode: 'auto',
      merge: 'owner',
      projects: { alpha: {} },
    },
    integratePlanItems: true,
  }, 'test');

  const project = store.getProject('alpha');
  const delivery = {
    remote: 'origin',
    url: GITHUB_URL,
    draft: false,
    reviewAgents: ['coderabbitai[bot]'],
    ownerLogins: ['vkotios'],
    prFeedbackRounds: 3,
    seniorReviewFiles: 20,
    seniorReviewMode: 'auto',
    provider: providerName,
    merge: 'owner',
  };

  // Failing plan checks cache failure for tipSha, route plan to plan-review (B4, C2), and surface ci-failed
  let checkRunCount = 0;
  const failPlanRunner = async () => {
    checkRunCount += 1;
    return { ok: false, results: [{ id: 'c1', command: 'npm test', ok: false }] };
  };
  const failToReview = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: failPlanRunner,
    pushBranch: async () => { throw new Error('must wait for senior review'); },
  });
  assert.equal(failToReview.ok, true);
  assert.equal(failToReview.stage, 'plan-review');
  assert.deepEqual(failToReview.triggers, ['plan-acceptance-failed']);
  assert.equal(store.getPlan(planId).state, 'plan-review');
  assert.equal(store.getPlanDeliveryState(planId).status, 'ci-failed');

  // Owner rejects senior review, then adds a fix item (real rework path, no kvDelete hacks) -> new headSha passes checks & re-enters plan-review
  reviewPlan(store, planId, { decision: 'reject', headSha: tipSha, reason: 'fix failing plan check' }, 'owner');
  assert.equal(store.getPlan(planId).state, 'integrating');

  // Cached plan check result on tipSha does not re-run checks; rejection pauses delivery cleanly
  const waitRejected = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: failPlanRunner,
  });
  assert.equal(waitRejected.action, 'review-rejected-waiting');
  assert.equal(checkRunCount, 1);

  const fixRes = addPlanFixItem(store, planId, {
    title: 'Fix test failure',
    handoff: 'TASK: fix test',
    allowlist: ['src/a.mjs'],
    acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
    task: fixtureTask(),
  }, 'foreman');
  const tip2 = advancePlanFixCommit(store, repo, planId, fixRes.item.id, branch, { 'src/a.mjs': 'export const a = 2;\n' });
  currentTip = tip2;

  // Always mode forces plan-review on tip2 with passing checks
  const deliveryAlways = { ...delivery, seniorReviewMode: 'always' };
  const srRes = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery: deliveryAlways,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [{ id: 'c1', command: 'npm test', ok: true }] }),
  });
  assert.equal(srRes.action, 'awaiting-plan-review');
  const pending = showPlan(store, planId).receipt;
  assert.equal(pending.seniorReview.verdict, 'pending');

  // Approve keeping pending receipt hash intact (D3)
  reviewPlan(store, planId, { decision: 'approve', headSha: tip2, receiptHash: pending.receiptHash, reason: 'lgtm' }, 'owner');
  assert.equal(store.getPlanReceipt(planId).receiptHash, pending.receiptHash);

  // Open ready PR with sanitized title (B10) & official receipt body, derived repo 'org/repo'
  const prRes = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery: deliveryAlways,
    actor: 'foreman',
    pushBranch: async (args) => ({ ok: true, branch: args.branch, headSha: args.headSha }),
  });
  assert.equal(prRes.ok, true);
  assert.equal(prRes.action, 'pr-opened');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].repo, 'org/repo');
  assert.equal(calls[0][1].draft, false);
  assert.doesNotMatch(calls[0][1].title, /[\t\x07\u202e]/);
  assert.match(calls[0][1].body, /\*\*Senior Review:\*\* approved/);
  assert.match(calls[0][1].body, new RegExp(tip2));
  assert.equal(store.getItem(itemId).state, 'integrated');

  // Spec test 8: owner mode polling never calls mergePr even when PR CI is green
  const ownerPoll = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery: deliveryAlways, actor: 'foreman' });
  assert.deepEqual(ownerPoll, { ok: true, stage: 'pr-open', action: 'wait-owner', checksGreen: true });
});

test('deliverPlanStep L6: real getChecks ci-failed (B2), ownerLogins (B5), APPROVED/pending bot (B3), single-head round count (B6), deduped ignored logs (C7), pushed-update + receipt renewal (B1)', async (t) => {
  const { store, repo, A } = setupEnv(t, 'l6-real');
  const { planId, itemId, branch, tipSha } = makeIntegratedPlan(store, repo, A);

  let currentHead = tipSha;
  let checksMode = 'fail'; // 'fail' | 'pending-agent' | 'green'
  let prState = 'open';
  /** @type {any[]} */
  let feedbackList = [
    { id: 'r-approved', kind: 'review', author: 'coderabbitai[bot]', body: '', state: 'APPROVED' },
    { id: 'c-other', kind: 'issue_comment', author: 'random-user', body: 'hi there' },
  ];

  const providerName = `fake-l6-real-${crypto.randomBytes(3).toString('hex')}`;
  registerPrProvider(providerName, () => ({
    async findOpenPrByHead() { return null; },
    async createPr() { return { number: 88, url: 'https://github.com/org/repo/pull/88', state: 'open', headSha: currentHead, base: 'main', queued: false }; },
    async getPr() { return { number: 88, state: prState, headSha: currentHead, base: 'main', queued: false }; },
    async listFeedback() { return feedbackList; },
    async getChecks() {
      if (checksMode === 'fail') return failedChecks(88, currentHead);
      if (checksMode === 'pending-agent') {
        return greenChecks(88, currentHead, 'org/repo', [{ name: 'CodeRabbit', state: 'IN_PROGRESS', bucket: 'pending', required: false }]);
      }
      return greenChecks(88, currentHead);
    },
    async mergePr() { prState = 'merged'; return { number: 88, expectedHeadSha: currentHead, merged: true, queued: false }; },
  }));

  const delivery = {
    remote: 'origin',
    url: GITHUB_URL,
    draft: false,
    reviewAgents: ['coderabbitai[bot]'],
    ownerLogins: ['vkotios'],
    prFeedbackRounds: 1,
    seniorReviewFiles: 20,
    seniorReviewMode: 'auto',
    provider: providerName,
    merge: 'auto',
  };
  const project = store.getProject('alpha');

  await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => ({ ok: true, branch, headSha: tipSha }),
  });

  // B2 + C7: real checks failure returns ci-failed and logs ignored comment ONCE across multiple ticks
  const ciFail1 = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  const ciFail2 = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(ciFail1.action, 'ci-failed');
  assert.equal(ciFail2.action, 'ci-failed');
  assert.equal(store.getPlanDeliveryState(planId).status, 'ci-failed');
  assert.equal(store.events().filter((e) => e.kind === 'pr-feedback-ignored').length, 1);

  // B3: APPROVED review is non-blocking; pending CodeRabbit check causes auto-merge to wait
  checksMode = 'pending-agent';
  const waitBot = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(waitBot.action, 'waiting-review-agents');

  // B5 + B6 + B9: owner comment queues round 1 feedback; a second comment batch on the SAME headSha stays in round 1!
  checksMode = 'green';
  feedbackList.push({ id: 'c-owner-1', kind: 'review_comment', author: 'vkotios', body: 'please rename var', path: 'src/a.mjs', line: 1 });
  const fb1 = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(fb1.action, 'feedback-queued');
  assert.equal(fb1.round, 1);

  feedbackList.push({ id: 'c-bot-1', kind: 'review_comment', author: 'coderabbitai[bot]', body: 'also add null guard', path: 'src/a.mjs', line: 1 });
  const fbSameHead = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(fbSameHead.action, 'feedback-queued');
  assert.equal(fbSameHead.round, 1, 'second batch on same headSha must not consume another fix round');

  // Rework fix item integrated -> new headSha -> pushed-update pushes new commit and renews receipt (B1, spec test 6)
  const fix = addPlanFixItem(store, planId, {
    title: 'Address owner + bot feedback',
    handoff: 'TASK: address feedback',
    allowlist: ['src/a.mjs'],
    acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
    task: fixtureTask(),
  }, 'foreman');
  const receiptBeforeFix = store.getPlanReceipt(planId).receiptHash;
  const tip2 = advancePlanFixCommit(store, repo, planId, fix.item.id, branch, { 'src/a.mjs': 'export const a = 3;\n' });

  const pushed = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [{ id: 'c1', command: 'node -e 0', ok: true }] }),
    pushBranch: async () => { currentHead = tip2; return { ok: true, branch, headSha: tip2 }; },
  });
  assert.equal(pushed.action, 'pushed-update');
  const renewedReceipt = store.getPlanReceipt(planId);
  assert.equal(renewedReceipt.headSha, tip2);
  assert.notEqual(renewedReceipt.receiptHash, receiptBeforeFix);

  // Additional feedback on the new headSha after round 1 exceeds prFeedbackRounds=1 -> records maxRounds=1 (B9)
  feedbackList.push({ id: 'c-bot-2', kind: 'review_comment', author: 'coderabbitai[bot]', body: 'another issue on v2', path: 'src/a.mjs', line: 1 });
  const hitCap = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(hitCap.action, 'pr-feedback-limit');
  assert.equal(store.getPlanDeliveryState(planId).limit, 1);

  // Clean PR merges automatically once new commit has zero blocking feedback
  feedbackList = [];
  const tip3 = advancePlanFixCommit(store, repo, planId, fix.item.id, branch, { 'src/a.mjs': 'export const a = 4;\n' });
  const push3 = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => { currentHead = tip3; return { ok: true, branch, headSha: tip3 }; },
  });
  assert.equal(push3.action, 'pushed-update');

  const merged = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(merged.action, 'merged');
  assert.equal(store.getPlan(planId).state, 'merged');
  assert.equal(store.getItem(itemId).state, 'done');
});

test('C4 PR rediscovery on createPr crash + B7 outside update-branch / owner merge + C6 auto-merge failure cap', async (t) => {
  const { store, repo, A } = setupEnv(t, 'c4-b7-c6');
  const { planId, branch, tipSha } = makeIntegratedPlan(store, repo, A);

  let createCalls = 0;
  let prState = 'open';
  let prHead = tipSha;
  let prBase = 'main';
  let mergeErr = true;
  let discoveredPr = null;
  const providerName = `fake-c4-${crypto.randomBytes(3).toString('hex')}`;
  registerPrProvider(providerName, () => ({
    async findOpenPrByHead() { return discoveredPr; },
    async createPr() {
      createCalls += 1;
      discoveredPr = { number: 101, url: 'https://github.com/org/repo/pull/101', state: 'open', headSha: tipSha, base: 'main', queued: false };
      throw new Error('network timeout after PR created');
    },
    async getPr() { return { number: 101, state: prState, headSha: prHead, base: prBase, queued: false }; },
    async listFeedback() { return []; },
    async getChecks() { return greenChecks(101, prHead); },
    async mergePr() { if (mergeErr) throw new Error('branch protection requires human approval'); return { number: 101, expectedHeadSha: prHead, merged: true }; },
  }));

  const delivery = {
    remote: 'origin',
    url: GITHUB_URL,
    draft: false,
    reviewAgents: ['coderabbitai[bot]'],
    ownerLogins: [],
    prFeedbackRounds: 3,
    seniorReviewFiles: 20,
    seniorReviewMode: 'auto',
    provider: providerName,
    merge: 'auto',
  };
  const project = store.getProject('alpha');

  // Crash/error after createPr -> next step rediscovers PR #101 via findOpenPrByHead without calling createPr a second time!
  const firstFail = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => ({ ok: true, branch, headSha: tipSha }),
  });
  assert.equal(firstFail.action, 'pr-open-failed');

  const rediscovered = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => ({ ok: true, branch, headSha: tipSha }),
  });
  assert.equal(rediscovered.action, 'pr-opened');
  assert.equal(rediscovered.prNumber, 101);
  assert.equal(createCalls, 1);

  // C6: failing mergePr retries up to 3 times then caps with merge-blocked
  for (let i = 0; i < 4; i++) {
    await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  }
  const blockedRes = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(blockedRes.action, 'merge-blocked');
  assert.equal(store.getPlanDeliveryState(planId).status, 'merge-blocked');

  // B7: outside change to PR base branch triggers base-mismatch, then outside push triggers remote-head-diverged,
  // then owner merges externally in owner mode -> markPlanMerged records mergedHeadSha
  prBase = 'develop';
  const baseMismatch = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(baseMismatch.ok, false);
  assert.equal(baseMismatch.action, 'base-mismatch');
  assert.equal(store.getPlanDeliveryState(planId).status, 'base-mismatch');
  prBase = 'main';

  prHead = 'e'.repeat(40);
  const diverged = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(diverged.ok, false);
  assert.equal(diverged.action, 'remote-head-diverged');

  // Unverified merged head (not proven descendant of tipSha) must NOT mark plan merged in owner mode (Major 1 / 3fec93a8)
  prState = 'merged';
  const unverifiedOwnerMerge = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery: { ...delivery, merge: 'owner' },
    actor: 'foreman',
  });
  assert.equal(unverifiedOwnerMerge.action, 'merged-head-mismatch');
  assert.equal(store.getPlan(planId).state, 'pr-open');

  // Confirmed descendant commit on wrong base blocks on base-mismatch before completing external merge (Major 3 / c20b093b)
  g(repo, 'checkout', '-q', branch);
  fs.writeFileSync(path.join(repo, 'src/owner.mjs'), 'export const owner = 1;\n');
  const ownerHead = commitAll(repo, 'owner descendant');
  g(repo, 'checkout', '-q', 'main');
  prHead = ownerHead;
  prBase = 'develop';
  const mergedWrongBase = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery: { ...delivery, merge: 'owner' },
    actor: 'foreman',
  });
  assert.equal(mergedWrongBase.action, 'base-mismatch');
  assert.equal(store.getPlan(planId).state, 'pr-open');

  prBase = 'main';
  const ownerMerged = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery: { ...delivery, merge: 'owner' },
    actor: 'foreman',
  });
  assert.equal(ownerMerged.action, 'merged-externally');
  assert.equal(store.getPlan(planId).state, 'merged');
});

test('Dispatcher.tick C1/C3 non-starvation & throw isolation + T2 real runPlanTipChecks + paused reconcile', async (t) => {
  const { base, store, repo, A } = setupEnv(t, 'fairness');
  const p1 = makeIntegratedPlan(store, repo, A, { goalId: 'g-stuck' });
  const p2 = makeIntegratedPlan(store, repo, A, { goalId: 'g-healthy', files: { 'src/b.mjs': 'export const b = 1;\n' }, allowlist: ['src/b.mjs'] });

  const prov1 = `fake-f1-${crypto.randomBytes(3).toString('hex')}`;
  registerPrProvider(prov1, () => ({
    async findOpenPrByHead() { return null; },
    async createPr() { return { number: 201, url: 'https://github.com/org/repo/pull/201', state: 'open', headSha: p1.tipSha, base: 'main', queued: false }; },
    async getPr() { return { number: 201, state: 'closed', headSha: p1.tipSha, base: 'main', queued: false }; },
    async listFeedback() { return []; },
    async getChecks() { return greenChecks(201, p1.tipSha); },
    async mergePr() { throw new Error('closed'); },
  }));

  let p2Merged = false;
  let p2PrState = 'open';
  const prov2 = `fake-f2-${crypto.randomBytes(3).toString('hex')}`;
  registerPrProvider(prov2, () => ({
    async findOpenPrByHead() { return null; },
    async createPr() { return { number: 202, url: 'https://github.com/org/repo/pull/202', state: 'open', headSha: p2.tipSha, base: 'main', queued: false }; },
    async getPr() { return { number: 202, state: p2PrState, headSha: p2.tipSha, base: 'main', queued: false }; },
    async listFeedback() { return []; },
    async getChecks() { return greenChecks(202, p2.tipSha); },
    async mergePr() { p2Merged = true; p2PrState = 'merged'; return { number: 202, expectedHeadSha: p2.tipSha, merged: true }; },
  }));

  saveSettings(store, {
    delivery: {
      enabled: true,
      url: GITHUB_URL,
      provider: prov1,
      merge: 'owner',
      projects: { alpha: {} },
    },
    integratePlanItems: true,
  }, 'test');

  // Open PRs for both, then switch plan 1 to pr-closed and verify plan 2 still progresses via Dispatcher!
  const disp = new Dispatcher({
    store,
    stateRoot: base,
    call: async (argv) => {
      if (argv[0] === 'claim') return { ok: true, out: { token: 'tok-tip' } };
      if (argv[0] === 'worktree' && argv[1] === 'create') {
        const idx = argv.indexOf('--base');
        const sha = argv[idx + 1];
        const wtDir = path.join(base, `wt-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`);
        g(repo, 'worktree', 'add', '--detach', wtDir, sha);
        return { ok: true, out: { id: wtDir, path: wtDir } };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        const wtDir = argv[2];
        g(repo, 'worktree', 'remove', '--force', wtDir);
        return { ok: true };
      }
      return { ok: false, text: 'unexpected' };
    },
    pushBranch: async ({ branch, headSha }) => ({ ok: true, branch, headSha }),
  });

  // Exercise real runPlanTipChecks directly (T2) -> verifies worktree created, checks run, scratch cleaned up!
  const tipRes = await disp.runPlanTipChecks({
    plan: store.getPlan(p1.planId),
    project: store.getProject('alpha'),
    items: store.integratedItemsOfPlan(p1.planId),
    settings: disp.settings,
  });
  assert.equal(tipRes.ok, true);
  assert.equal(tipRes.infraError, false);
  assert.equal(store.kvGet(`seam-scratch:plan-checks-${p1.planId}`), null);

  // Move p1 to pr-open via sharedProv, then make p1's getPr THROW on tick 1 (C3 throw isolation)
  // so p1 records delivery-error and defers; on tick 2 p2 still opens PR #202 (C1 non-starvation).
  let p1Throw = false;
  let p1State = 'open';
  const sharedProv = `fake-shared-${crypto.randomBytes(3).toString('hex')}`;
  registerPrProvider(sharedProv, () => ({
    async findOpenPrByHead() { return null; },
    async createPr({ head }) {
      if (head === p1.branch) return { number: 201, url: 'https://github.com/org/repo/pull/201', state: 'open', headSha: p1.tipSha, base: 'main', queued: false };
      return { number: 202, url: 'https://github.com/org/repo/pull/202', state: 'open', headSha: p2.tipSha, base: 'main', queued: false };
    },
    async getPr({ number }) {
      if (number === 201) {
        if (p1Throw) throw new Error('simulated provider outage for p1');
        return { number: 201, state: p1State, headSha: p1.tipSha, base: 'main', queued: false };
      }
      return { number: 202, state: p2PrState, headSha: p2.tipSha, base: 'main', queued: false };
    },
    async listFeedback() { return []; },
    async getChecks({ number }) {
      if (number === 202) {
        return { headSha: p2.tipSha, requiredCount: 1, allRequiredGreen: false, checks: [{ name: 'ci', bucket: 'pending', required: true }] };
      }
      return greenChecks(number, p1.tipSha);
    },
    async mergePr() { p2Merged = true; p2PrState = 'merged'; return { number: 202, expectedHeadSha: p2.tipSha, merged: true }; },
  }));

  const p1Open = await deliverPlanStep({
    store,
    project: store.getProject('alpha'),
    plan: store.getPlan(p1.planId),
    delivery: { ...disp.settings.delivery, provider: sharedProv },
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async ({ branch, headSha }) => ({ ok: true, branch, headSha }),
  });
  assert.equal(p1Open.action, 'pr-opened');

  saveSettings(store, { delivery: { provider: sharedProv, merge: 'auto' } }, 'test');
  p1Throw = true;
  await disp.tick();
  const errEvents = store.events({ limit: 500 }).filter((e) => e.kind === 'delivery-error');
  assert.ok(errEvents.some((e) => e.data?.plan === p1.planId), 'tick must record delivery-error when p1 throws');

  p1Throw = false;
  p1State = 'closed';
  await disp.tick();
  assert.equal(store.getPlan(p2.planId).state, 'pr-open', 'deferred/stalled p1 must not starve p2');
  await disp.tick();
  assert.equal(store.getPlanDeliveryState(p1.planId).status, 'pr-closed');
  assert.equal(p2Merged, false);

  // Paused reconcile still resolves preparing merge when remote merged while paused
  store.beginDelivery({ plan: p2.planId, kind: 'pr', beforeSha: p2.tipSha, targetSha: p2.tipSha, data: { action: 'merge', prNumber: 202 }, actor: 'foreman' });
  p2PrState = 'merged';
  saveSettings(store, { paused: true }, 'test');
  await disp.tick();
  assert.equal(store.getPlan(p2.planId).state, 'merged');
});

test('Rework requiring senior review gates on fresh approval, plus lookup/preflight/fix/disabled-reconcile/feedback guards', async (t) => {
  const { store, repo, A } = setupEnv(t, 'guards-suite');
  const { planId, branch, tipSha } = makeIntegratedPlan(store, repo, A, { itemRisk: 'critical' });

  let lookupShouldThrow = true;
  let createCalls = 0;
  let prState = 'open';
  let prHead = tipSha;
  let mergeBlocking = true;
  let feedbackBatch = 1;
  const provName = `fake-guards-${crypto.randomBytes(3).toString('hex')}`;
  registerPrProvider(provName, () => ({
    async findOpenPrByHead() {
      if (lookupShouldThrow) throw new Error('transient github outage');
      return null;
    },
    async createPr() {
      createCalls += 1;
      return { number: 301, url: 'https://github.com/org/repo/pull/301', state: 'open', headSha: tipSha, base: 'main', queued: false };
    },
    async getPr() { return { number: 301, state: prState, headSha: prHead, base: 'main', queued: false }; },
    async listFeedback() {
      if (feedbackBatch === 1) {
        return [{ id: 'c1', kind: 'issue-comment', author: 'coderabbitai[bot]', body: 'First comment', createdAt: '2026-12-01T10:00:00Z' }];
      }
      if (feedbackBatch === 2) {
        return [{ id: 'c2', kind: 'issue-comment', author: 'coderabbitai[bot]', body: 'Second comment', createdAt: '2026-12-01T10:01:00Z' }];
      }
      if (feedbackBatch === 3) {
        return Array.from({ length: 48 }, (_, i) => ({
          id: `p${i + 1}`,
          kind: 'issue-comment',
          author: 'coderabbitai[bot]',
          body: `Pad comment ${i + 1}`,
          createdAt: '2026-12-01T10:01:10Z',
        }));
      }
      if (feedbackBatch === 4) {
        return [{ id: 'p49', kind: 'issue-comment', author: 'coderabbitai[bot]', body: 'Overflow comment', createdAt: '2026-12-01T10:01:20Z' }];
      }
      return [];
    },
    async getChecks() { return greenChecks(301, prHead); },
    async mergePr() { return { number: 301, expectedHeadSha: prHead, merged: true }; },
  }));

  const delivery = {
    remote: 'origin',
    url: GITHUB_URL,
    draft: false,
    reviewAgents: ['coderabbitai[bot]'],
    ownerLogins: [],
    prFeedbackRounds: 3,
    seniorReviewFiles: 20,
    seniorReviewMode: 'always',
    provider: provName,
    merge: 'auto',
  };
  const project = store.getProject('alpha');

  // Enters plan-review and owner approves H1
  const s1 = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman', runPlanChecks: async () => ({ ok: true, results: [] }) });
  assert.equal(s1.action, 'awaiting-plan-review');
  const r1 = showPlan(store, planId).receipt;
  reviewPlan(store, planId, { decision: 'approve', headSha: tipSha, receiptHash: r1.receiptHash, reason: 'ok' }, 'owner');

  // Cubic #4: findOpenPrByHead error must NOT call createPr
  const lookupErr = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => ({ ok: true, branch, headSha: tipSha }),
  });
  assert.equal(lookupErr.action, 'pr-lookup-failed');
  assert.equal(createCalls, 0);

  // Now allow lookup to succeed -> PR opens
  lookupShouldThrow = false;
  const opened = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => ({ ok: true, branch, headSha: tipSha }),
  });
  assert.equal(opened.action, 'pr-opened');

  // Feedback batch 1 -> batch 2 preserves batch 1 item c1 in fenced prompt (CodeRabbit #35)
  const fb1 = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(fb1.action, 'feedback-queued');
  feedbackBatch = 2;
  const fb2 = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(fb2.action, 'feedback-queued');
  assert.equal(fb2.count, 2);
  assert.match(store.getPlanFeedback(planId).fenced.prompt, /First comment/);
  assert.match(store.getPlanFeedback(planId).fenced.prompt, /Second comment/);

  // Fill capacity (50) then receive overflow item -> returns passive waiting-feedback-resolution without burning round (4828808212)
  feedbackBatch = 3;
  const fb3 = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(fb3.action, 'feedback-queued');
  assert.equal(fb3.count, 50);
  feedbackBatch = 4;
  const fbWait = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(fbWait.action, 'waiting-feedback-resolution');

  // Resolving batch 1 while keeping p49 visible queues p49 without advancing the same-head round (CodeRabbit nit)
  resolvePlanFeedback(store, planId, { headSha: tipSha, note: 'resolved batch 1' }, 'owner');
  const fbNext = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(fbNext.action, 'feedback-queued');
  assert.equal(fbNext.count, 1);
  assert.equal(fbNext.round, 1);
  feedbackBatch = 0;

  // Rework adds fix item and advances head to H2 -> P0: must pause for fresh senior review!
  const fix = addPlanFixItem(store, planId, {
    title: 'Fix comment',
    handoff: 'Fix',
    allowlist: ['src/fix.mjs'],
    acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
    task: fixtureTask(),
  }, 'foreman');
  g(repo, 'checkout', '-q', branch);
  fs.writeFileSync(path.join(repo, 'src/fix.mjs'), 'export const f = 1;\n');
  const tip2 = commitAll(repo, 'fix commit');
  g(repo, 'checkout', '-q', 'main');

  // Unsettled fix item blocks update push (CodeRabbit #30)
  const blockedPush = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman', pushBranch: async () => ({ ok: true, branch, headSha: tip2 }) });
  assert.equal(blockedPush.action, 'waiting-fix-items');

  store.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(fix.item.id);
  const dInt2 = store.beginDelivery({ plan: planId, item: fix.item.id, kind: 'integrate', beforeSha: tipSha, targetSha: tip2, actor: 'foreman' });
  store.completeIntegration({ plan: planId, item: fix.item.id, delivery: dInt2.id, fromSha: tipSha, toSha: tip2, actor: 'foreman' });

  // Advance requires new senior review (seniorReviewMode: always) -> awaiting-plan-review, NOT pushed yet!
  let pushCalls = 0;
  const needReview = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => { pushCalls += 1; return { ok: true, branch, headSha: tip2 }; },
  });
  assert.equal(needReview.action, 'awaiting-plan-review');
  assert.equal(pushCalls, 0);
  const r2 = showPlan(store, planId).receipt;
  assert.equal(r2.seniorReview.verdict, 'pending');

  // Approving r2 on pr-open allows push to H2 with owner approval attribution
  reviewPlan(store, planId, { decision: 'approve', headSha: tip2, receiptHash: r2.receiptHash, reason: 'lgtm2' }, 'owner');
  const pushed2 = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => { pushCalls += 1; prHead = tip2; return { ok: true, branch, headSha: tip2 }; },
  });
  assert.equal(pushed2.action, 'pushed-update');
  assert.equal(pushCalls, 1);
  assert.equal(showPlan(store, planId).receipt.seniorReview.reviewer, 'owner');

  // CodeRabbit #37: preflight blocked BEFORE mergePr checkpoint must NOT burn merge retries
  store.kvSet(`plan-pr-feedback:${planId}`, JSON.stringify({ round: 1, seenIds: [], lastHeadSha: tip2, pendingBlocking: false }));
  // Initial poll returns empty so preflight sees mergeBlocking
  feedbackBatch = 0;
  let listCount = 0;
  let mergePrCalls = 0;
  const raceProv = `fake-race-${crypto.randomBytes(3).toString('hex')}`;
  registerPrProvider(raceProv, () => ({
    async findOpenPrByHead() { return null; },
    async createPr() { throw new Error('unexpected createPr'); },
    async getPr() { return { number: 301, state: prState, headSha: prHead, base: 'main', queued: false }; },
    async listFeedback() {
      listCount += 1;
      if (mergeBlocking && listCount % 2 === 0) {
        return [{ id: 'race1', kind: 'issue-comment', author: 'coderabbitai[bot]', body: 'race block', createdAt: '2026-12-01T10:02:00Z' }];
      }
      return [];
    },
    async getChecks() { return greenChecks(301, prHead); },
    async mergePr() {
      mergePrCalls += 1;
      return { number: 301, expectedHeadSha: prHead, merged: true };
    },
  }));

  const mergeRowsBefore = store.listDeliveries({ plan: planId }).filter((d) => d.kind === 'pr' && d.data?.action === 'merge').length;
  const preflightStop = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery: { ...delivery, provider: raceProv }, actor: 'foreman' });
  assert.equal(preflightStop.action, 'blocked');
  assert.equal(preflightStop.reason, 'open-blocking-comments');
  assert.equal(mergePrCalls, 0);
  assert.equal(store.kvGet(`merge-attempts:${planId}`), null);
  assert.equal(
    store.listDeliveries({ plan: planId }).filter((d) => d.kind === 'pr' && d.data?.action === 'merge').length,
    mergeRowsBefore,
  );
  assert.equal(store.getPlanDeliveryState(planId), null, 'preflight stop must not permanently set merge-blocked');

  // Reconcile completes in-flight merge even when delivery=null (disabled) (CodeRabbit #23)
  store.beginDelivery({ plan: planId, kind: 'pr', beforeSha: tip2, targetSha: tip2, data: { action: 'merge', prNumber: 301, provider: provName, repo: 'org/repo' }, actor: 'foreman' });
  prState = 'merged';
  const disp = new Dispatcher({
    store,
    stateRoot: store.file ? path.dirname(path.dirname(store.file)) : '',
    call: async () => ({ ok: false, text: 'unused' }),
  });
  saveSettings(store, { paused: true, integratePlanItems: false, delivery: { enabled: false } }, 'owner');
  await disp.deliveryTick(disp.settings);
  assert.equal(store.getPlan(planId).state, 'merged');
});

test('runPlanTipChecks refuses leftover scratch record and dirty post-setup worktree', async (t) => {
  const { base, store, repo, A } = setupEnv(t, 'tip-guards');
  const { planId, tipSha } = makeIntegratedPlan(store, repo, A);
  store.q('UPDATE projects SET setup_json = ? WHERE id = ?').run(JSON.stringify({ argv: ['node', '-e', "require('fs').writeFileSync('README.md','dirty')"], timeout_s: 30 }), 'alpha');

  const scratchKey = `seam-scratch:plan-checks-${planId}`;
  store.kvSet(scratchKey, JSON.stringify({ state: 'worktree', wp: `plan-checks-${planId}`, claimToken: 'old-tok', worktreeId: 'wt-old' }));

  let calls = 0;
  const disp = new Dispatcher({
    store,
    stateRoot: base,
    call: async (argv) => {
      calls += 1;
      if (argv[0] === 'claim') return { ok: true, out: { token: 'new-tok' } };
      if (argv[0] === 'worktree' && argv[1] === 'create') {
        const wtDir = path.join(base, `wt-dirty-${Date.now()}`);
        g(repo, 'worktree', 'add', '--detach', wtDir, tipSha);
        return { ok: true, out: { id: wtDir, path: wtDir } };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        g(repo, 'worktree', 'remove', '--force', argv[2]);
        return { ok: true };
      }
      return { ok: false, text: 'unexpected' };
    },
  });

  // Leftover scratch record must be preserved and refused
  const refused = await disp.runPlanTipChecks({
    plan: store.getPlan(planId),
    project: store.getProject('alpha'),
    items: store.integratedItemsOfPlan(planId),
    settings: disp.settings,
  });
  assert.equal(refused.infraError, true);
  assert.equal(calls, 0);
  assert.ok(store.kvGet(scratchKey)?.includes('wt-old'));

  // Clear leftover -> setup that modifies tracked README.md fails clean-tree check
  store.kvDelete(scratchKey);
  const dirty = await disp.runPlanTipChecks({
    plan: store.getPlan(planId),
    project: store.getProject('alpha'),
    items: store.integratedItemsOfPlan(planId),
    settings: disp.settings,
  });
  assert.equal(dirty.infraError, true);
  assert.match(dirty.error, /modified tracked/);

  // Setup moving HEAD away from plan.head_sha must also fail cleanly (4828808139)
  store.q('UPDATE projects SET setup_json = ? WHERE id = ?').run(
    JSON.stringify({ argv: ['git', 'checkout', '--detach', A], timeout_s: 30 }),
    'alpha',
  );
  const movedHead = await disp.runPlanTipChecks({
    plan: store.getPlan(planId),
    project: store.getProject('alpha'),
    items: store.integratedItemsOfPlan(planId),
    settings: disp.settings,
  });
  assert.equal(movedHead.infraError, true);
  assert.match(movedHead.error, /moved worktree HEAD/);

  // Claim lock refusal cleans up the 'claiming' scratch record written for this attempt (4828808113)
  let lockPhase = 0;
  const lockDisp = new Dispatcher({
    store,
    stateRoot: base,
    call: async (argv) => {
      lockPhase += 1;
      if (argv[0] === 'claim') return { ok: false, code: 'resource-locked', error: 'busy' };
      return { ok: false, text: 'unexpected' };
    },
  });
  const locked = await lockDisp.runPlanTipChecks({
    plan: store.getPlan(planId),
    project: store.getProject('alpha'),
    items: store.integratedItemsOfPlan(planId),
    settings: lockDisp.settings,
  });
  assert.equal(locked.infraError, true);
  assert.equal(lockPhase, 1);
  assert.equal(store.kvGet(scratchKey), null);
});

test('owner merge blocks stale PR head missing local commits, and uncertain update push reconciles (4828808160, 4828808184)', async (t) => {
  const { store, repo, A } = setupEnv(t, 'owner-stale-push');
  const { planId, branch, tipSha } = makeIntegratedPlan(store, repo, A);
  const project = store.getProject('alpha');
  let prState = 'open';
  let prHead = tipSha;
  let prBase = 'main';
  const provName = `fake-stale-${crypto.randomBytes(3).toString('hex')}`;
  registerPrProvider(provName, () => ({
    async findOpenPrByHead() { return null; },
    async createPr() {
      return { number: 401, url: 'https://github.com/org/repo/pull/401', state: 'open', headSha: tipSha, base: 'main', queued: false };
    },
    async getPr() { return { number: 401, state: prState, headSha: prHead, base: prBase, queued: false }; },
    async listFeedback() { return []; },
    async getChecks() { return greenChecks(401, prHead); },
    async mergePr() { return { number: 401, expectedHeadSha: prHead, merged: true }; },
  }));

  const delivery = {
    enabled: true,
    provider: provName,
    url: 'https://github.com/org/repo',
    remote: 'origin',
    merge: 'owner',
    seniorReviewMode: 'auto',
    seniorReviewFiles: 20,
    prFeedbackRounds: 3,
    reviewAgents: [],
    ownerLogins: [],
    draft: false,
  };
  const opened = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => ({ ok: true, branch, headSha: tipSha }),
  });
  assert.equal(opened.action, 'pr-opened');

  // Local fix item integrated onto plan branch -> tip2
  const fix = addPlanFixItem(store, planId, {
    title: 'Local rework',
    handoff: 'Add fix',
    allowlist: ['src/fix.mjs'],
    acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
    task: fixtureTask(),
  }, 'foreman');
  g(repo, 'checkout', '-q', branch);
  fs.writeFileSync(path.join(repo, 'src/fix.mjs'), 'export const fix = 1;\n');
  const tip2 = commitAll(repo, 'local fix');
  g(repo, 'checkout', '-q', 'main');
  store.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(fix.item.id);
  const dInt = store.beginDelivery({ plan: planId, item: fix.item.id, kind: 'integrate', beforeSha: tipSha, targetSha: tip2, actor: 'foreman' });
  store.completeIntegration({ plan: planId, item: fix.item.id, delivery: dInt.id, fromSha: tipSha, toSha: tip2, actor: 'foreman' });

  // Uncertain update-pr push leaves delivery preparing instead of failing immediately
  const uncertainPush = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => ({ ok: false, transient: true, reason: 'network timeout' }),
  });
  assert.equal(uncertainPush.action, 'push-uncertain');
  const prepUpdates = store.listDeliveries({ plan: planId, state: 'preparing' }).filter((d) => d.data?.action === 'update-pr');
  assert.equal(prepUpdates.length, 1);

  // Remote PR saw tipSha first when reconcile ran (row failed), then tip2 propagated -> deliverPlanStep rebuilds receipt (2abd304b)
  const recEarly = await reconcilePlanDeliveries({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(recEarly.waiting, false);
  assert.equal(store.listDeliveries({ plan: planId, state: 'preparing' }).length, 0);
  assert.equal(store.getPlanReceipt(planId).headSha, tipSha);

  prHead = tip2;
  const rebuilt = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
  });
  assert.equal(rebuilt.action, 'wait-owner');
  assert.equal(store.getPlanReceipt(planId).headSha, tip2);

  // Reconcile checks PR base before completing an external merge (c20b093b)
  store.beginDelivery({ plan: planId, kind: 'pr', beforeSha: tip2, targetSha: tip2, data: { action: 'merge', prNumber: 401, provider: provName, repo: 'org/repo', mergeMode: 'owner' }, actor: 'foreman' });
  prState = 'merged';
  prBase = 'develop';
  const recWrongBase = await reconcilePlanDeliveries({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(recWrongBase.merged, false);
  assert.equal(store.getPlan(planId).state, 'pr-open');
  assert.equal(store.getPlanDeliveryState(planId).status, 'base-mismatch');
  prBase = 'main';
  prState = 'open';

  // Now simulate external squash/older head merge while local tip3 wasn't pushed: owner mode MUST block!
  const fix2 = addPlanFixItem(store, planId, {
    title: 'Second rework',
    handoff: 'Add fix 2',
    allowlist: ['src/fix2.mjs'],
    acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
    task: fixtureTask(),
  }, 'foreman');
  g(repo, 'checkout', '-q', branch);
  fs.writeFileSync(path.join(repo, 'src/fix2.mjs'), 'export const fix2 = 1;\n');
  const tip3 = commitAll(repo, 'local fix 2');
  g(repo, 'checkout', '-q', 'main');
  store.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(fix2.item.id);
  const dInt2 = store.beginDelivery({ plan: planId, item: fix2.item.id, kind: 'integrate', beforeSha: tip2, targetSha: tip3, actor: 'foreman' });
  store.completeIntegration({ plan: planId, item: fix2.item.id, delivery: dInt2.id, fromSha: tip2, toSha: tip3, actor: 'foreman' });

  prState = 'merged';
  prHead = tip2;
  const staleOwnerMerge = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
  });
  assert.equal(staleOwnerMerge.action, 'merged-head-mismatch');
  assert.equal(store.getPlan(planId).state, 'pr-open');
  assert.equal(store.getPlanDeliveryState(planId).status, 'merge-head-mismatch');
});

test('round-4 guards: reconcile visible update-pr, pending-receipt approval recovery, limit seenIds, and merge readback base check', async (t) => {
  const { store, repo, A } = setupEnv(t, 'round4-guards');
  const { planId, branch, tipSha } = makeIntegratedPlan(store, repo, A);
  const project = store.getProject('alpha');
  let prState = 'open';
  let prHead = tipSha;
  let readbackBase = 'main';
  let feedbackItems = [];
  const provName = `fake-r4-${crypto.randomBytes(3).toString('hex')}`;
  registerPrProvider(provName, () => ({
    async findOpenPrByHead() { return null; },
    async createPr() {
      return { number: 501, url: 'https://github.com/org/repo/pull/501', state: 'open', headSha: tipSha, base: 'main', queued: false };
    },
    async getPr() { return { number: 501, state: prState, headSha: prHead, base: readbackBase, queued: false }; },
    async listFeedback() { return feedbackItems; },
    async getChecks() { return greenChecks(501, prHead); },
    async mergePr() { prState = 'merged'; readbackBase = 'retargeted-base'; return { number: 501, expectedHeadSha: prHead, merged: true }; },
  }));

  const delivery = {
    enabled: true,
    provider: provName,
    url: 'https://github.com/org/repo',
    remote: 'origin',
    merge: 'auto',
    seniorReviewMode: 'always',
    seniorReviewFiles: 20,
    prFeedbackRounds: 1,
    reviewAgents: ['coderabbitai[bot]'],
    ownerLogins: [],
    draft: false,
  };

  // Open PR at tipSha with owner approval
  const s1 = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman', runPlanChecks: async () => ({ ok: true, results: [] }) });
  assert.equal(s1.action, 'awaiting-plan-review');
  const r1 = showPlan(store, planId).receipt;
  reviewPlan(store, planId, { decision: 'approve', headSha: tipSha, receiptHash: r1.receiptHash, reason: 'ok1' }, 'owner');
  const opened = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => ({ ok: true, branch, headSha: tipSha }),
  });
  assert.equal(opened.action, 'pr-opened');

  // Round-limit guard (69c801f9): unadmitted comments when limit is hit must stay out of seenIds
  store.kvSet(`plan-pr-feedback:${planId}`, JSON.stringify({ round: 1, seenIds: [], lastHeadSha: tipSha, lastCountedHeadSha: '0'.repeat(40), pendingBlocking: false }));
  feedbackItems = [{ id: 'limit-c1', kind: 'issue-comment', author: 'coderabbitai[bot]', body: 'At limit comment', createdAt: '2026-12-01T10:00:00Z' }];
  const hitLimit = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(hitLimit.action, 'pr-feedback-limit');
  assert.deepEqual(store.getPlanFeedback(planId).seenIds, []);
  feedbackItems = [];

  // Rework to tip2 -> owner approves -> uncertain update-pr push already visible as tip2 during reconcile (fa482e24)
  const fix = addPlanFixItem(store, planId, {
    title: 'Rework 1',
    handoff: 'Fix',
    allowlist: ['src/r4.mjs'],
    acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
    task: fixtureTask(),
  }, 'foreman');
  g(repo, 'checkout', '-q', branch);
  fs.writeFileSync(path.join(repo, 'src/r4.mjs'), 'export const r4 = 1;\n');
  const tip2 = commitAll(repo, 'r4 commit');
  g(repo, 'checkout', '-q', 'main');
  store.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(fix.item.id);
  const dInt = store.beginDelivery({ plan: planId, item: fix.item.id, kind: 'integrate', beforeSha: tipSha, targetSha: tip2, actor: 'foreman' });
  store.completeIntegration({ plan: planId, item: fix.item.id, delivery: dInt.id, fromSha: tipSha, toSha: tip2, actor: 'foreman' });

  const revNeeded = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => ({ ok: true, branch, headSha: tip2 }),
  });
  assert.equal(revNeeded.action, 'awaiting-plan-review');
  const r2 = showPlan(store, planId).receipt;
  reviewPlan(store, planId, { decision: 'approve', headSha: tip2, receiptHash: r2.receiptHash, reason: 'ok2' }, 'owner');
  const uncertain = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => ({ ok: false, transient: true, reason: 'timeout' }),
  });
  assert.equal(uncertain.action, 'push-uncertain');
  const expectedCheckpointReceipt = store.listDeliveries({ plan: planId, state: 'preparing' }).find((d) => d.data?.action === 'update-pr').data.receipt;

  // Case A: tip2 ALREADY visible before reconcilePlanDeliveries runs -> marks update-pr done with exact checkpointed receipt
  prHead = tip2;
  const recVisible = await reconcilePlanDeliveries({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(recVisible.waiting, false);
  assert.equal(store.listDeliveries({ plan: planId, state: 'preparing' }).length, 0);
  assert.deepEqual(store.getPlanReceipt(planId), expectedCheckpointReceipt);
  assert.equal(store.getPlanReceipt(planId).seniorReview.reviewer, 'owner');

  // Case B (023186eb): simulate reconcile having failed earlier while receipt stayed pending + owner approved -> deliverPlanStep finalizes pending receipt and hits immediate merge base readback check (12f29dd4)!
  store.kvSet(`plan-receipt:${planId}`, JSON.stringify(r2));
  const mergeRes = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman', runPlanChecks: async () => ({ ok: true, results: [] }) });
  assert.equal(store.getPlanReceipt(planId).seniorReview.verdict, 'approved');
  assert.equal(store.getPlanReceipt(planId).seniorReview.reviewer, 'owner');
  assert.equal(mergeRes.action, 'base-mismatch');
  assert.equal(store.getPlan(planId).state, 'pr-open');
  assert.equal(store.getPlanDeliveryState(planId).status, 'base-mismatch');
});
