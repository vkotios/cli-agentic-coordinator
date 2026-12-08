// Slice 2 (L7 interfaces): CLI `orch foreman plan show|review|fix-item|feedback-resolve`,
// `orch foreman settings --delivery|--integrate-plan-items`, and MCP `foreman_plan_*` / `foreman_items` (L7-1..L7-5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TEST_ROOT, orch } from './helpers.mjs';
import { makeRepo, commitAll, g } from './wf-helpers.mjs';
import { Store } from '../src/foreman/store.mjs';
import { addProject, submitPlan, approvePlan } from '../src/foreman/api.mjs';
import { readSettings, stripUrlUserinfo, preserveRedactedDeliveryUrls } from '../src/foreman/settings.mjs';
import { fixtureTask } from './foreman-fixtures.mjs';
import { planBranchName } from '../src/foreman/plan-branch.mjs';
import { TOOLS, toolList, toArgv, callTool } from '../src/mcp.mjs';

function makeEnv(t, name) {
  const root = path.join(TEST_ROOT, `fm-l7-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(root, { recursive: true });
  const repo = path.join(root, 'repo');
  const A = makeRepo(repo, { 'README.md': 'base\n' });
  const store = Store.open(root);
  addProject(store, { id: 'alpha', repo }, 'test');
  t.after(() => {
    try { store.close(); } catch { /* closed */ }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { root, repo, store, A };
}

test('CLI foreman settings supports --delivery (with L7-3 project check) and --integrate-plan-items', async (t) => {
  const { root, store } = makeEnv(t, 'settings');
  store.close();

  const badProj = await orch([
    'foreman', 'settings', '--state-root', root,
    '--delivery', JSON.stringify({ enabled: true, projects: { unregistered: {} } }),
    '--json',
  ]);
  assert.notEqual(badProj.code, 0);
  assert.match(badProj.stderr + badProj.stdout, /unknown project/i);

  const okSet = await orch([
    'foreman', 'settings', '--state-root', root,
    '--integrate-plan-items', 'true',
    '--delivery', JSON.stringify({
      enabled: true,
      url: 'https://ghp_SECRET@github.com/org/repo.git',
      seniorReviewMode: 'always',
      merge: 'auto',
      reviewAgents: ['coderabbitai[bot]'],
      ownerLogins: ['vkotios'],
      projects: { alpha: {} },
    }),
    '--by', 'owner',
    '--json',
  ]);
  assert.equal(okSet.code, 0, okSet.stderr);
  const parsed = JSON.parse(okSet.stdout);
  assert.equal(parsed.integratePlanItems, true);
  assert.equal(parsed.delivery.enabled, true);
  assert.equal(parsed.delivery.seniorReviewMode, 'always');
  assert.equal(parsed.delivery.merge, 'auto');
  assert.equal(parsed.delivery.url, 'https://github.com/org/repo.git', 'CLI settings output redacts URL userinfo (m8)');

  const verifyStore = Store.open(root);
  try {
    const s = readSettings(verifyStore);
    assert.equal(s.integratePlanItems, true);
    assert.equal(s.delivery.url, 'https://ghp_SECRET@github.com/org/repo.git');
    assert.deepEqual(s.delivery.ownerLogins, ['vkotios']);
  } finally {
    verifyStore.close();
  }

  // stripUrlUserinfo stops at authority delimiter /?# and handles multiple @ signs
  assert.equal(stripUrlUserinfo('https://prefix@SECRET@example.invalid/repo.git'), 'https://example.invalid/repo.git');
  assert.equal(stripUrlUserinfo('https://example.invalid/repo.git?contact=a@b'), 'https://example.invalid/repo.git?contact=a@b');
  assert.equal(stripUrlUserinfo('https://example.invalid#user@host'), 'https://example.invalid#user@host');
  assert.equal(stripUrlUserinfo('a@b@example.invalid:org/repo.git'), 'example.invalid:org/repo.git');

  // CLI settings round-trip with redacted delivery URL preserves raw stored URL in SQLite
  const roundTripCli = await orch([
    'foreman', 'settings', '--state-root', root,
    '--delivery', JSON.stringify(parsed.delivery),
    '--json',
  ]);
  assert.equal(roundTripCli.code, 0, roundTripCli.stderr);
  const verifyStore2 = Store.open(root);
  try {
    assert.equal(readSettings(verifyStore2).delivery.url, 'https://ghp_SECRET@github.com/org/repo.git');
  } finally {
    verifyStore2.close();
  }

  // m10: settings supports @file and surfaces invalid JSON/arg details cleanly
  const deliveryFile = path.join(root, 'delivery.json');
  fs.writeFileSync(deliveryFile, JSON.stringify({ draft: true }));
  const fromFile = await orch(['foreman', 'settings', '--state-root', root, '--delivery', `@${deliveryFile}`, '--json']);
  assert.equal(fromFile.code, 0, fromFile.stderr);
  assert.equal(JSON.parse(fromFile.stdout).delivery.draft, true);

  const badDeliveryJson = await orch(['foreman', 'settings', '--state-root', root, '--delivery', '{bad', '--json']);
  assert.notEqual(badDeliveryJson.code, 0);
  assert.match(badDeliveryJson.stderr + badDeliveryJson.stdout, /--delivery must be valid JSON \(/);

  const badIntegrateFlag = await orch(['foreman', 'settings', '--state-root', root, '--integrate-plan-items', 'maybe', '--json']);
  assert.notEqual(badIntegrateFlag.code, 0);
  assert.match(badIntegrateFlag.stderr + badIntegrateFlag.stdout, /--integrate-plan-items must be true or false/);

  // Explicit URL replacement mode allows replacing credential-bearing URLs with their stripped counterparts
  const preservedDefault = preserveRedactedDeliveryUrls(
    {
      url: 'https://github.com/org/repo.git',
      projects: { alpha: { url: 'example.invalid:org/alpha.git' }, beta: { merge: 'auto' } },
    },
    {
      url: 'https://tok_old@github.com/org/repo.git',
      projects: { alpha: { url: 'deploy@example.invalid:org/alpha.git' }, beta: { url: null } },
    },
    { restoreOmittedProjectUrl: true },
  );
  assert.equal(Object.hasOwn(preservedDefault, 'url'), false);
  assert.equal(preservedDefault.projects.alpha.url, 'deploy@example.invalid:org/alpha.git');
  assert.equal(preservedDefault.projects.beta.url, null);

  const replacedHelper = preserveRedactedDeliveryUrls(
    {
      url: 'https://github.com/org/repo.git',
      projects: { alpha: { url: 'example.invalid:org/alpha.git' }, beta: { merge: 'auto' } },
    },
    {
      url: 'https://tok_old@github.com/org/repo.git',
      projects: { alpha: { url: 'deploy@example.invalid:org/alpha.git' }, beta: { url: null } },
    },
    { restoreOmittedProjectUrl: true, replaceUrls: true },
  );
  assert.equal(replacedHelper.url, 'https://github.com/org/repo.git');
  assert.equal(replacedHelper.projects.alpha.url, 'example.invalid:org/alpha.git');
  assert.equal(replacedHelper.projects.beta.url, null);

  const setCredProject = await orch([
    'foreman', 'settings', '--state-root', root,
    '--delivery', JSON.stringify({
      url: 'https://tok_global@example.invalid/org/repo.git',
      projects: { alpha: { url: 'ssh://deploy@example.invalid/org/alpha.git' } },
    }),
    '--json',
  ]);
  assert.equal(setCredProject.code, 0, setCredProject.stderr);

  const badReplaceEq = await orch([
    'foreman', 'settings', '--state-root', root,
    '--delivery', JSON.stringify({
      url: 'https://example.invalid/org/repo.git',
      projects: { alpha: { url: 'ssh://example.invalid/org/alpha.git' } },
    }),
    '--replace-delivery-urls=no',
    '--json',
  ]);
  assert.notEqual(badReplaceEq.code, 0);
  assert.match(badReplaceEq.stderr + badReplaceEq.stdout, /--replace-delivery-urls must be true or false/);

  const badReplaceStandalone = await orch([
    'foreman', 'settings', '--state-root', root,
    '--replace-delivery-urls=no',
    '--json',
  ]);
  assert.notEqual(badReplaceStandalone.code, 0);
  assert.match(badReplaceStandalone.stderr + badReplaceStandalone.stdout, /--replace-delivery-urls must be true or false/);

  const preservedWithFalseFlag = await orch([
    'foreman', 'settings', '--state-root', root,
    '--delivery', JSON.stringify({
      url: 'https://example.invalid/org/repo.git',
      projects: { alpha: { url: 'ssh://example.invalid/org/alpha.git' } },
    }),
    '--replace-delivery-urls=false',
    '--json',
  ]);
  assert.equal(preservedWithFalseFlag.code, 0, preservedWithFalseFlag.stderr);
  const verifyPreserved = Store.open(root);
  try {
    const dPreserved = readSettings(verifyPreserved).delivery;
    assert.equal(dPreserved.url, 'https://tok_global@example.invalid/org/repo.git');
    assert.equal(dPreserved.projects.alpha.url, 'ssh://deploy@example.invalid/org/alpha.git');
  } finally {
    verifyPreserved.close();
  }

  const replacedCli = await orch([
    'foreman', 'settings', '--state-root', root,
    '--delivery', JSON.stringify({
      url: 'https://example.invalid/org/repo.git',
      projects: { alpha: { url: 'ssh://example.invalid/org/alpha.git' } },
    }),
    '--replace-delivery-urls=true',
    '--json',
  ]);
  assert.equal(replacedCli.code, 0, replacedCli.stderr);
  const verifyStore3 = Store.open(root);
  try {
    const d3 = readSettings(verifyStore3).delivery;
    assert.equal(d3.url, 'https://example.invalid/org/repo.git');
    assert.equal(d3.projects.alpha.url, 'ssh://example.invalid/org/alpha.git');
  } finally {
    verifyStore3.close();
  }
});

test('CLI foreman plan show, review (approve/reject), fix-item, feedback-resolve, and abandon', async (t) => {
  const { root, repo, store, A } = makeEnv(t, 'plan-cli');
  const sub = submitPlan(store, {
    project: 'alpha',
    goal: { id: 'g1', text: 'Ship L7 CLI' },
    items: [{
      id: 's1',
      title: 'Step one',
      handoff: 'TASK: step one',
      allowlist: ['src/a.mjs'],
      acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
      task: fixtureTask(),
    }],
  }, 'test');
  store.setGoalStatus('alpha', 'g1', 'approved', 'test');
  approvePlan(store, sub.plan.id, sub.sha256, 'test');
  const branch = planBranchName(sub.plan.id);
  const dBr = store.beginDelivery({ plan: sub.plan.id, kind: 'plan-branch', targetSha: A, actor: 'test' });
  store.setPlanBranch(sub.plan.id, { branch, base: 'main', baseSha: A, headSha: A }, 'test');
  store.finishDelivery(dBr.id, 'done', null, 'test');

  g(repo, 'checkout', '-q', '-B', branch, A);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/a.mjs'), 'export const a = 1;\n');
  const B = commitAll(repo, 's1');
  g(repo, 'checkout', '-q', 'main');

  const item1 = sub.mapping.s1;
  store.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(item1);
  const dInt = store.beginDelivery({ plan: sub.plan.id, item: item1, kind: 'integrate', beforeSha: A, targetSha: B, actor: 'test' });
  store.completeIntegration({ plan: sub.plan.id, item: item1, delivery: dInt.id, fromSha: A, toSha: B, actor: 'test' });

  const receiptHash = 'c'.repeat(64);
  store.setPlanReview(sub.plan.id, {
    headSha: B,
    receipt: { planId: sub.plan.id, headSha: B, receiptHash, seniorReview: { required: true, verdict: 'pending', triggers: ['risk-path'] } },
    actor: 'foreman',
  });
  store.close();

  const shown = await orch(['foreman', 'plan', 'show', sub.plan.id, '--state-root', root, '--json']);
  assert.equal(shown.code, 0, shown.stderr);
  const showObj = JSON.parse(shown.stdout);
  assert.equal(showObj.plan.state, 'plan-review');
  assert.equal(showObj.receipt.receiptHash, receiptHash);
  assert.equal(showObj.items.length, 1);

  const rejected = await orch([
    'foreman', 'plan', 'review', sub.plan.id, '--reject', '--head', B, '--reason', 'add coverage', '--by', 'owner', '--state-root', root, '--json',
  ]);
  assert.equal(rejected.code, 0, rejected.stderr);
  assert.equal(JSON.parse(rejected.stdout).state, 'integrating');

  const s2 = Store.open(root);
  s2.setPlanReview(sub.plan.id, {
    headSha: B,
    receipt: { planId: sub.plan.id, headSha: B, receiptHash, seniorReview: { required: true, verdict: 'pending', triggers: ['risk-path'] } },
    actor: 'foreman',
  });
  s2.close();

  const approved = await orch([
    'foreman', 'plan', 'review', sub.plan.id, '--approve', '--head', B, '--receipt', receiptHash, '--by', 'owner', '--state-root', root, '--json',
  ]);
  assert.equal(approved.code, 0, approved.stderr);

  const s3 = Store.open(root);
  const dPr = s3.beginDelivery({ plan: sub.plan.id, kind: 'pr', beforeSha: A, targetSha: B, data: { action: 'open' }, actor: 'foreman' });
  s3.recordPlanPr(sub.plan.id, {
    prNumber: 77,
    headSha: B,
    url: 'https://tok_SECRET@github.com/org/repo/pull/77',
    repo: 'org/repo',
    provider: 'github-gh',
    delivery: dPr.id,
    expectedFromState: 'plan-review',
    approvedReviewHash: receiptHash,
    actor: 'foreman',
  });
  s3.kvSet(`plan-pr-feedback:${sub.plan.id}`, JSON.stringify({
    round: 1,
    seenIds: ['comment:1'],
    loggedIgnoredKeys: ['ignore:1'],
    lastHeadSha: B,
    lastCountedHeadSha: B,
    pendingBlocking: true,
    pendingItems: [{ id: 'c1', kind: 'issue-comment', author: 'bot', body: 'INJECT_RAW_SECRET_BODY' }],
    items: [{ id: 'c1', kind: 'issue-comment', author: 'bot', path: 'src/a.mjs', line: 1 }],
    fenced: { prompt: 'Untrusted PR feedback:\nINJECT_RAW_SECRET_BODY\nEnd feedback.' },
  }));
  s3.close();

  // M3 & m8: plan show omits raw pendingItems.body / fenced.prompt / internal bookkeeping and redacts all PR URL copies (including deliveries[].data.url)
  const shownOpen = await orch(['foreman', 'plan', 'show', sub.plan.id, '--state-root', root, '--json']);
  assert.equal(shownOpen.code, 0, shownOpen.stderr);
  const openObj = JSON.parse(shownOpen.stdout);
  assert.equal(openObj.pr.url, 'https://github.com/org/repo/pull/77');
  assert.equal(openObj.feedback.pendingItems, undefined);
  assert.equal(openObj.feedback.seenIds, undefined);
  assert.equal(openObj.feedback.fenced, undefined);
  assert.equal(openObj.feedback.lastCountedHeadSha, undefined);
  assert.equal(shownOpen.stdout.includes('INJECT_RAW_SECRET_BODY'), false);
  assert.equal(shownOpen.stdout.includes('tok_SECRET'), false);

  // m12: feedback-resolve normalizes uppercase --head
  const resolvedFb = await orch([
    'foreman', 'plan', 'feedback-resolve', sub.plan.id, '--head', B.toUpperCase(), '--note', 'handled in followup', '--by', 'owner', '--state-root', root,
  ]);
  assert.equal(resolvedFb.code, 0, resolvedFb.stderr);
  assert.match(resolvedFb.stdout, new RegExp(B));

  // plan review error cases
  assert.notEqual((await orch(['foreman', 'plan', 'review', sub.plan.id, '--approve', '--reject', '--head', B, '--state-root', root])).code, 0);
  assert.notEqual((await orch(['foreman', 'plan', 'review', sub.plan.id, '--head', B, '--state-root', root])).code, 0);
  assert.notEqual((await orch(['foreman', 'plan', 'review', sub.plan.id, '--approve', '--state-root', root])).code, 0);

  // m9: fix-item --item refuses local file paths as invalid JSON, while --file reads them
  const fixFile = path.join(root, 'fix.json');
  const fixPayload = {
    title: 'Fix typo from file',
    handoff: 'Fix typo',
    allowlist: ['src/fix-file.mjs'],
    acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
    task: fixtureTask(),
  };
  fs.writeFileSync(fixFile, JSON.stringify(fixPayload));
  const fixPathRejected = await orch(['foreman', 'plan', 'fix-item', sub.plan.id, '--item', fixFile, '--state-root', root]);
  assert.notEqual(fixPathRejected.code, 0);
  assert.match(fixPathRejected.stderr + fixPathRejected.stdout, /not valid JSON/);

  const fixFromFile = await orch(['foreman', 'plan', 'fix-item', sub.plan.id, '--file', fixFile, '--by', 'foreman', '--state-root', root, '--json']);
  assert.equal(fixFromFile.code, 0, fixFromFile.stderr);
  assert.equal(JSON.parse(fixFromFile.stdout).item.plan_id, sub.plan.id);

  const fixAdded = await orch([
    'foreman', 'plan', 'fix-item', sub.plan.id,
    '--item', JSON.stringify({
      title: 'Fix typo',
      handoff: 'Fix typo',
      allowlist: ['src/fix.mjs'],
      acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
      task: fixtureTask(),
    }),
    '--by', 'foreman',
    '--state-root', root,
    '--json',
  ]);
  assert.equal(fixAdded.code, 0, fixAdded.stderr);
  assert.equal(JSON.parse(fixAdded.stdout).item.plan_id, sub.plan.id);

  // Invalid fix item exits cleanly with refusal
  const badFix = await orch([
    'foreman', 'plan', 'fix-item', sub.plan.id, '--item', JSON.stringify({ title: 'missing' }), '--state-root', root, '--json',
  ]);
  assert.equal(badFix.code, 2);
  assert.equal(JSON.parse(badFix.stdout).refused, true);
});

test('MCP L7 plan tools map to CLI argvs and foreman_items covers all states (L7-2)', async () => {
  const list = toolList();
  const itemsTool = list.find((tl) => tl.name === 'foreman_items');
  assert.ok(itemsTool);
  assert.match(itemsTool.description, /integration-pending/);
  assert.match(itemsTool.description, /integrated/);

  for (const name of [
    'foreman_plan_list',
    'foreman_plan_show',
    'foreman_plan_review',
    'foreman_plan_abandon',
    'foreman_plan_fix_item',
  ]) {
    assert.ok(Object.hasOwn(TOOLS, name), `missing MCP tool ${name}`);
  }
  assert.equal(Object.hasOwn(TOOLS, 'foreman_plan_feedback_resolve'), false, 'feedback_resolve must stay owner-only');

  assert.deepEqual(toArgv('foreman_plan_list', { project: 'alpha' }), ['plan', 'list', '--project', 'alpha']);
  assert.deepEqual(toArgv('foreman_plan_show', { plan: 'alpha-plan-0001' }), ['plan', 'show', 'alpha-plan-0001']);
  assert.deepEqual(
    toArgv('foreman_plan_review', { plan: 'alpha-plan-0001', approve: true, head: 'a'.repeat(40), receipt: 'b'.repeat(64), by: 'owner' }),
    ['plan', 'review', 'alpha-plan-0001', '--approve', '--head', 'a'.repeat(40), '--receipt', 'b'.repeat(64), '--by', 'owner'],
  );
  assert.deepEqual(
    toArgv('foreman_plan_abandon', { plan: 'alpha-plan-0001', reason: 'superseded', force: true, by: 'owner' }),
    ['plan', 'abandon', 'alpha-plan-0001', '--reason', 'superseded', '--force', '--by', 'owner'],
  );

  const errMissingHead = await callTool('foreman_plan_review', { plan: 'alpha-plan-0001', approve: true });
  assert.equal(errMissingHead.isError, true);
});
