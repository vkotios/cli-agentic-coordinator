import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TEST_ROOT } from './helpers.mjs';
import { makeRepo, commitAll, g } from './wf-helpers.mjs';
import { Store } from '../src/foreman/store.mjs';
import { addProject, submitPlan, approvePlan, showPlan, reviewPlan } from '../src/foreman/api.mjs';
import { saveSettings } from '../src/foreman/settings.mjs';
import { fixtureTask } from './foreman-fixtures.mjs';
import { planBranchName, planBranchRef } from '../src/foreman/plan-branch.mjs';
import { deliverPlanStep } from '../src/foreman/plan-delivery.mjs';
import { registerPrProvider } from '../src/foreman/pr-provider.mjs';
import { Dispatcher } from '../src/foreman/dispatcher.mjs';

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

/** @param {any} store @param {string} repo @param {string} A @param {{ goalId?: string, files?: Record<string, string>, allowlist?: string[], itemRisk?: string }} [opts] */
function makeIntegratedPlan(store, repo, A, { goalId = 'g1', files = { 'src/a.mjs': 'export const a = 1;\n' }, allowlist = ['src/a.mjs'], itemRisk = undefined } = {}) {
  const itemSpec = {
    title: 'Implement slice feature',
    handoff: 'TASK: implement feature',
    allowlist,
    acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
    task: fixtureTask(),
  };
  const sub = submitPlan(store, {
    project: 'alpha',
    goal: { id: goalId, text: `Ship ${goalId}` },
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

test('deliverPlanStep: seniorReviewMode auto vs always, plan-review approve/reject, and PR open', async (t) => {
  const { store, repo, A } = setupEnv(t, 'sr-pr');
  const { planId, itemId, tipSha } = makeIntegratedPlan(store, repo, A);

  const calls = [];
  const providerName = `fake-deliv-${crypto.randomBytes(3).toString('hex')}`;
  registerPrProvider(providerName, () => ({
    async resolveRepo() { return 'org/repo'; },
    async createPr(input) {
      calls.push(['createPr', input]);
      return { number: 71, url: 'https://github.com/org/repo/pull/71', state: 'open', headSha: tipSha, base: 'main', queued: false };
    },
    async getPr() { return { number: 71, state: 'open', headSha: tipSha, base: 'main', queued: false }; },
    async listFeedback() { return []; },
    async getChecks() { return { number: 71, headSha: tipSha, repo: 'org/repo', allRequiredGreen: true, failed: [], pending: [], passed: [{ name: 'ci', state: 'SUCCESS', bucket: 'pass', required: true }] }; },
    async mergePr() { return { number: 71, expectedHeadSha: tipSha, merged: true, queued: false }; },
  }));

  saveSettings(store, {
    delivery: {
      enabled: true,
      url: 'https://example.invalid/org/repo.git',
      provider: providerName,
      seniorReviewMode: 'always',
      merge: 'owner',
      projects: { alpha: {} },
    },
    integratePlanItems: true,
  }, 'test');

  const project = store.getProject('alpha');
  let plan = store.getPlan(planId);
  const delivery = {
    remote: 'origin',
    url: 'https://example.invalid/org/repo.git',
    draft: false,
    reviewAgents: ['coderabbitai[bot]'],
    prFeedbackRounds: 3,
    seniorReviewFiles: 20,
    seniorReviewMode: 'always',
    provider: providerName,
    merge: 'owner',
  };

  // Failing plan checks record integration-ci-failed and block senior-review/PR
  const failRes = await deliverPlanStep({
    store,
    project,
    plan,
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: false, results: [{ id: 'c1', command: 'npm test', ok: false }] }),
    pushBranch: async () => { throw new Error('must not push on check failure'); },
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.action, 'ci-failed');
  assert.equal(store.getPlanDeliveryState(planId).status, 'ci-failed');

  // Passing checks with seniorReviewMode='always' enters plan-review with pending receipt
  const srRes = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [{ id: 'c1', command: 'npm test', ok: true }] }),
    pushBranch: async () => { throw new Error('must wait for approval'); },
  });
  assert.equal(srRes.ok, true);
  assert.equal(srRes.action, 'awaiting-plan-review');
  plan = store.getPlan(planId);
  assert.equal(plan.state, 'plan-review');
  const shown = showPlan(store, planId);
  assert.equal(shown.receipt.seniorReview.verdict, 'pending');

  // Reject sends plan back to integrating and pauses automatic transition for same headSha
  reviewPlan(store, planId, { decision: 'reject', headSha: tipSha, reason: 'needs tweak' }, 'owner');
  assert.equal(store.getPlan(planId).state, 'integrating');
  const waitRejected = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
  });
  assert.equal(waitRejected.action, 'review-rejected-waiting');

  // Clear rejection (simulating re-submission/re-review) and re-enter plan-review -> approve
  store.kvDelete(`plan-review-rejected:${planId}`);
  await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman', runPlanChecks: async () => ({ ok: true, results: [] }) });
  const receipt = store.getPlanReceipt(planId);
  reviewPlan(store, planId, { decision: 'approve', headSha: tipSha, receiptHash: receipt.receiptHash, reason: 'lgtm' }, 'owner');

  // Next step pushes and opens ready PR
  const pushCalls = [];
  const prRes = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    pushBranch: async (args) => { pushCalls.push(args); return { ok: true, branch: args.branch, headSha: args.headSha }; },
  });
  assert.equal(prRes.ok, true);
  assert.equal(prRes.action, 'pr-opened');
  assert.equal(prRes.prNumber, 71);
  assert.equal(pushCalls.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].draft, false);
  assert.match(calls[0][1].body, /Plan Receipt|approved/i);
  assert.equal(store.getPlan(planId).state, 'pr-open');
  assert.equal(store.getPlan(planId).pr_number, 71);
  assert.equal(store.getItem(itemId).state, 'integrated');
});

test('deliverPlanStep L6: feedback round cap, crash reconcile before merge retry, and auto safe-merge', async (t) => {
  const { store, repo, A } = setupEnv(t, 'l6-auto');
  const { planId, itemId, branch, tipSha } = makeIntegratedPlan(store, repo, A);

  const feedbackItems = [{ id: 'c1', kind: 'review_comment', author: 'coderabbitai[bot]', body: 'fix null check', path: 'src/a.mjs', line: 1 }];
  let prState = 'open';
  let prQueued = false;
  let mergeCalls = 0;
  const providerName = `fake-l6-${crypto.randomBytes(3).toString('hex')}`;
  registerPrProvider(providerName, () => ({
    async resolveRepo() { return 'org/repo'; },
    async createPr() { return { number: 88, url: 'https://github.com/org/repo/pull/88', state: 'open', headSha: tipSha, base: 'main', queued: false }; },
    async getPr() { return { number: 88, state: prState, headSha: tipSha, base: 'main', queued: prQueued }; },
    async listFeedback() { return feedbackItems; },
    async getChecks() { return { number: 88, headSha: tipSha, repo: 'org/repo', allRequiredGreen: true, failed: [], pending: [], passed: [{ name: 'ci', state: 'SUCCESS', bucket: 'pass', required: true }] }; },
    async mergePr() { mergeCalls += 1; prState = 'merged'; return { number: 88, expectedHeadSha: tipSha, merged: true, queued: false }; },
  }));

  const delivery = {
    remote: 'origin',
    url: 'https://example.invalid/org/repo.git',
    draft: false,
    reviewAgents: ['coderabbitai[bot]'],
    prFeedbackRounds: 1,
    seniorReviewFiles: 20,
    seniorReviewMode: 'auto',
    provider: providerName,
    merge: 'auto',
  };
  const project = store.getProject('alpha');

  // Auto senior review skips plan-review when no triggers fire and opens PR directly
  const openRes = await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(planId),
    delivery,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => ({ ok: true, branch, headSha: tipSha }),
  });
  assert.equal(openRes.action, 'pr-opened');

  // Round 1 feedback queues fenced feedback and blocks auto-merge on same headSha
  const fb1 = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(fb1.action, 'feedback-queued');
  assert.equal(fb1.round, 1);

  // Additional comment on round 1 hits prFeedbackRounds=1 -> pr-feedback-limit
  feedbackItems.push({ id: 'c2', kind: 'review_comment', author: 'coderabbitai[bot]', body: 'second issue', path: 'src/a.mjs', line: 1 });
  const fbLimit = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(fbLimit.ok, false);
  assert.equal(fbLimit.action, 'pr-feedback-limit');
  assert.equal(store.getPlanDeliveryState(planId).status, 'pr-feedback-limit');

  // Clear feedback blocker (as if resolved) + verify preparing merge crash reconcile when remote ALREADY merged!
  store.kvDelete(`plan-pr-feedback:${planId}`);
  store.kvDelete(`plan-delivery-state:${planId}`);
  feedbackItems.length = 0;
  store.beginDelivery({ plan: planId, kind: 'pr', beforeSha: tipSha, targetSha: tipSha, data: { action: 'merge', prNumber: 88 }, actor: 'foreman' });
  prState = 'merged';
  const recMerged = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(recMerged.action, 'reconcile-merged');
  assert.equal(mergeCalls, 0, 'reconcile MUST NOT retry merge when PR already merged remotely');
  assert.equal(store.getPlan(planId).state, 'merged');
  assert.equal(store.getItem(itemId).state, 'done');

  // Fresh plan reaching auto-merge normally
  const second = makeIntegratedPlan(store, repo, A, { goalId: 'g2', files: { 'src/b.mjs': 'export const b = 2;\n' }, allowlist: ['src/b.mjs'] });
  prState = 'open';
  const provider2 = `fake-l6b-${crypto.randomBytes(3).toString('hex')}`;
  let s2Calls = 0;
  registerPrProvider(provider2, () => ({
    async resolveRepo() { return 'org/repo'; },
    async createPr() { return { number: 89, url: 'https://github.com/org/repo/pull/89', state: 'open', headSha: second.tipSha, base: 'main', queued: false }; },
    async getPr() { return { number: 89, state: prState, headSha: second.tipSha, base: 'main', queued: false }; },
    async listFeedback() { return []; },
    async getChecks() { return { number: 89, headSha: second.tipSha, repo: 'org/repo', allRequiredGreen: true, failed: [], pending: [], passed: [{ name: 'ci', state: 'SUCCESS', bucket: 'pass', required: true }] }; },
    async mergePr() { s2Calls += 1; prState = 'merged'; return { number: 89, expectedHeadSha: second.tipSha, merged: true, queued: false }; },
  }));
  const d2 = { ...delivery, provider: provider2 };
  await deliverPlanStep({
    store,
    project,
    plan: store.getPlan(second.planId),
    delivery: d2,
    actor: 'foreman',
    runPlanChecks: async () => ({ ok: true, results: [] }),
    pushBranch: async () => ({ ok: true, branch: second.branch, headSha: second.tipSha }),
  });
  const merged2 = await deliverPlanStep({ store, project, plan: store.getPlan(second.planId), delivery: d2, actor: 'foreman' });
  assert.equal(merged2.action, 'merged');
  assert.equal(s2Calls, 1);
  assert.equal(store.getPlan(second.planId).state, 'merged');
  assert.equal(store.getItem(second.itemId).state, 'done');
});

test('Dispatcher.tick drives deliveryTick only when unpaused and integratePlanItems + delivery enabled', async (t) => {
  const { base, store, repo, A } = setupEnv(t, 'disp-tick');
  const { planId, tipSha } = makeIntegratedPlan(store, repo, A);

  const providerName = `fake-disp-${crypto.randomBytes(3).toString('hex')}`;
  registerPrProvider(providerName, () => ({
    async resolveRepo() { return 'org/repo'; },
    async createPr() { return { number: 99, url: 'https://github.com/org/repo/pull/99', state: 'open', headSha: tipSha, base: 'main', queued: false }; },
    async getPr() { return { number: 99, state: 'open', headSha: tipSha, base: 'main', queued: false }; },
    async listFeedback() { return []; },
    async getChecks() { return { number: 99, headSha: tipSha, repo: 'org/repo', allRequiredGreen: true, failed: [], pending: [], passed: [] }; },
    async mergePr() { return { number: 99, expectedHeadSha: tipSha, merged: true, queued: false }; },
  }));

  saveSettings(store, {
    delivery: {
      enabled: true,
      url: 'https://example.invalid/org/repo.git',
      provider: providerName,
      merge: 'owner',
      projects: { alpha: {} },
    },
    integratePlanItems: false,
  }, 'test');

  const dispatcher = new Dispatcher({
    store,
    stateRoot: base,
    call: async () => ({ ok: false, text: 'unexpected call' }),
    pushBranch: async ({ branch, headSha }) => ({ ok: true, branch, headSha }),
    planChecksRunner: async () => ({ ok: true, results: [{ id: 'c1', command: 'node -e 0', ok: true }] }),
  });

  // Off when integratePlanItems=false
  await dispatcher.tick();
  assert.equal(store.getPlan(planId).state, 'integrating');

  // Enable integratePlanItems=true -> opens PR on tick
  saveSettings(store, { integratePlanItems: true }, 'test');
  await dispatcher.tick();
  assert.equal(store.getPlan(planId).state, 'pr-open');
  assert.equal(store.getPlan(planId).pr_number, 99);
});

test('reconcilePlanDeliveries blocks markPlanMerged when merged PR headSha mismatches plan.head_sha', async (t) => {
  const { store, repo, A } = setupEnv(t, 'reconcile-sha-mismatch');
  const { planId, branch, tipSha } = makeIntegratedPlan(store, repo, A);
  const wrongSha = 'f'.repeat(40);
  const providerName = `fake-mismatch-${crypto.randomBytes(3).toString('hex')}`;
  registerPrProvider(providerName, () => ({
    async resolveRepo() { return 'org/repo'; },
    async createPr() { return { number: 72, url: 'https://github.com/org/repo/pull/72', state: 'open', headSha: tipSha, base: 'main', queued: false }; },
    async getPr() { return { number: 72, state: 'merged', headSha: wrongSha, base: 'main', queued: false }; },
    async listFeedback() { return []; },
    async getChecks() { return { number: 72, headSha: tipSha, repo: 'org/repo', allRequiredGreen: true, failed: [], pending: [], passed: [] }; },
    async mergePr() { throw new Error('should not retry merge'); },
  }));
  const delivery = {
    remote: 'origin',
    url: 'https://example.invalid/org/repo.git',
    draft: false,
    reviewAgents: ['coderabbitai[bot]'],
    prFeedbackRounds: 3,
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
  const dRow = store.beginDelivery({ plan: planId, kind: 'pr', beforeSha: tipSha, targetSha: tipSha, data: { action: 'merge', prNumber: 72 }, actor: 'foreman' });
  const res = await deliverPlanStep({ store, project, plan: store.getPlan(planId), delivery, actor: 'foreman' });
  assert.equal(res.ok, false);
  assert.equal(res.action, 'merged-head-mismatch');
  assert.equal(store.getDelivery(dRow.id).state, 'failed');
  assert.equal(store.getDelivery(dRow.id).data.reason, 'merged head mismatch');
  assert.equal(store.getPlanDeliveryState(planId).status, 'merge-head-mismatch');
});
