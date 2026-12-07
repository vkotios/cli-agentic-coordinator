// Foreman L4-L6 runtime delivery orchestrator:
// - Evaluates plan-tip checks + senior-review triggers -> plan-review or immediate PR open
// - Pushes plan branches through the hardened push helper and opens PRs via PrProvider
// - Polls PR CI + allowlisted review-agent feedback with prompt fencing and round bounds
// - Reconciles in-flight deliveries across crashes and drives owner/auto safe-merge.
import crypto from 'node:crypto';
import { gitSafe, isAncestor } from './git.mjs';
import { sha256Hex, canonicalJson } from './schema.mjs';
import { evaluateSeniorReview, buildPlanReceipt, verifyPlanReceiptHead, formatPrBody } from './plan-review.mjs';
import { filterPrFeedback, fencePrFeedback, checkFeedbackRoundLimit } from './pr-feedback.mjs';
import { createPrProvider, executeSafeMerge } from './pr-provider.mjs';
import { deliveryUrlProblem, isDeliveryProvider, isDeliveryRemote } from './settings.mjs';

const SHA40 = /^[0-9a-f]{40}$/;

function readJsonKv(store, key) {
  const raw = store.kvGet(key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonKv(store, key, value) {
  store.kvSet(key, JSON.stringify(value));
}

function setDeliveryState(store, planId, state) {
  writeJsonKv(store, `plan-delivery-state:${planId}`, state);
}

function clearDeliveryStateIfStatus(store, planId, statuses) {
  const current = store.getPlanDeliveryState(planId);
  if (current && statuses.includes(current.status)) {
    store.kvDelete(`plan-delivery-state:${planId}`);
  }
}

function compileRiskRegexes(settings, projectId) {
  const rules = settings?.review?.riskPaths?.[projectId];
  if (!Array.isArray(rules)) return [];
  const regexes = [];
  for (const rule of rules) {
    if (typeof rule?.pattern === 'string' && rule.pattern.trim()) {
      try {
        regexes.push(new RegExp(rule.pattern));
      } catch { /* ignore invalid stored pattern */ }
    }
  }
  return regexes;
}

function listDiffFiles(repo, baseSha, headSha, items) {
  if (typeof repo === 'string' && repo && SHA40.test(baseSha || '') && SHA40.test(headSha || '')) {
    const res = gitSafe(repo, ['diff', '--name-only', `${baseSha}..${headSha}`]);
    if (res.status === 0) {
      return res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    }
  }
  const fallback = new Set();
  for (const item of items) {
    for (const p of item?.spec?.allowlist ?? []) fallback.add(p);
  }
  return [...fallback];
}

function itemEscalatedPastT1(store, item) {
  if (store.kvGet(`review-attempts:${item.id}:T2`) !== null || store.kvGet(`review-attempts:${item.id}:T3`) !== null) {
    return true;
  }
  const reviews = store.q('SELECT contract_json FROM reviews WHERE item = ?').all(item.id);
  for (const row of reviews) {
    if (!row?.contract_json) continue;
    try {
      const parsed = JSON.parse(row.contract_json);
      if (parsed?.tier === 'T2' || parsed?.tier === 'T3') return true;
    } catch { /* ignore */ }
  }
  const runs = store.q('SELECT route_json FROM runs WHERE item = ?').all(item.id);
  for (const row of runs) {
    if (!row?.route_json) continue;
    try {
      const parsed = JSON.parse(row.route_json);
      if (parsed?.tier === 'T2' || parsed?.tier === 'T3') return true;
    } catch { /* ignore */ }
  }
  return false;
}

function itemHadNeedsValidation(store, item) {
  const check = store.q("SELECT 1 AS one FROM checks WHERE item = ? AND verdict IN ('needs-validation', 'validate') LIMIT 1").get(item.id);
  if (check) return true;
  const ev = store.q("SELECT 1 AS one FROM events WHERE item = ? AND kind = 'item-awaiting-validation' LIMIT 1").get(item.id);
  return Boolean(ev);
}

function collectReceiptAndReviewInputs(store, plan, project, settings, planChecks) {
  const integratedItems = store.integratedItemsOfPlan(plan.id);
  const doneIntegrations = store.listDeliveries({ plan: plan.id, state: 'done' })
    .filter((d) => d.kind === 'integrate');
  const integrationByItem = new Map();
  for (const d of doneIntegrations) {
    if (d.item) integrationByItem.set(d.item, d);
  }

  const diffFiles = listDiffFiles(project.repo, plan.base_sha, plan.head_sha, integratedItems);
  const riskRegexes = compileRiskRegexes(settings, plan.project);

  const reviewItems = [];
  const receiptItems = [];
  for (const item of integratedItems) {
    const deliv = integrationByItem.get(item.id);
    const integrationSha = (deliv?.target_sha && SHA40.test(deliv.target_sha) ? deliv.target_sha : plan.head_sha).toLowerCase();
    const passReview = store.q("SELECT id FROM reviews WHERE item = ? AND state = 'finished' AND outcome = 'pass' AND attempt = ? ORDER BY round DESC, id DESC LIMIT 1").get(item.id, item.attempt);
    const reviewReceiptId = typeof deliv?.data?.receiptId === 'string'
      ? deliv.data.receiptId
      : passReview
        ? String(passReview.id)
        : null;

    const itemPaths = [...(item?.spec?.allowlist ?? []), ...diffFiles];
    const touchedRiskPath = item?.spec?.risk === 'critical' ||
      (riskRegexes.length > 0 && itemPaths.some((p) => riskRegexes.some((rx) => rx.test(String(p)))));

    reviewItems.push({
      id: item.id,
      touchedRiskPath,
      escalatedPastT1: itemEscalatedPastT1(store, item),
      hasNeedsValidation: itemHadNeedsValidation(store, item),
    });
    receiptItems.push({
      id: item.id,
      title: item.title,
      reviewReceiptId,
      integrationSha,
    });
  }

  return {
    diffFileCount: diffFiles.length,
    reviewItems,
    receiptItems,
    planAcceptance: {
      ok: planChecks.ok === true,
      failedCommand: Array.isArray(planChecks.results)
        ? (planChecks.results.find((r) => !r.ok)?.command ?? null)
        : null,
    },
  };
}

function goalTextForPlan(store, plan) {
  const row = store.q('SELECT text FROM goals WHERE project = ? AND id = ?').get(plan.project, plan.goal);
  return typeof row?.text === 'string' && row.text.trim() ? row.text : plan.goal;
}

function emitDedupedCiEvent(store, planId, kind, keyState, actor, data) {
  const prev = readJsonKv(store, `plan-ci-state:${planId}`);
  const serialized = JSON.stringify(keyState);
  if (prev?.key === serialized) return false;
  writeJsonKv(store, `plan-ci-state:${planId}`, { key: serialized });
  store.event(kind, { actor, data });
  return true;
}

/**
 * True when an `integrating` plan has a valid branch/head, zero `preparing` deliveries,
 * all items settled (`integrated` / `done` / `archived`), and at least one `integrated` item.
 * @param {any} store
 * @param {string} planId
 */
export function isPlanReadyForDelivery(store, planId) {
  const plan = store.getPlan(planId);
  if (!plan || plan.state !== 'integrating' || !plan.branch || !SHA40.test(plan.head_sha || '')) return false;
  const preparing = store.listDeliveries({ plan: planId, state: 'preparing' });
  if (preparing.length > 0) return false;
  const items = store.listItems({ project: plan.project, limit: 100000 }).filter((i) => i.plan_id === planId);
  if (items.length === 0) return false;
  let hasIntegrated = false;
  for (const item of items) {
    if (item.state === 'integrated') hasIntegrated = true;
    else if (item.state !== 'done' && item.state !== 'archived') return false;
  }
  return hasIntegrated;
}

/**
 * Reconcile leftover `preparing` `push` / `pr` deliveries for a plan across restarts (L5/L6).
 * Never retries a merge while an in-flight merge outcome is unknown or still queued.
 */
export async function reconcilePlanDeliveries({ store, project, plan, delivery, actor, createProvider = createPrProvider }) {
  const preparing = store.listDeliveries({ plan: plan.id, state: 'preparing' })
    .filter((d) => d.kind === 'push' || d.kind === 'pr');
  for (const row of preparing) {
    if (row.kind === 'push') {
      if (row.target_sha && plan.head_sha && row.target_sha !== plan.head_sha) {
        store.finishDelivery(row.id, 'abandoned', { reason: 'plan head moved past preparing push' }, actor);
      } else {
        store.finishDelivery(row.id, 'failed', { reason: 'interrupted push; safe to retry' }, actor);
      }
      continue;
    }

    const action = row.data?.action ?? 'open';
    if (action === 'open') {
      if (plan.pr_number) {
        store.finishDelivery(row.id, 'done', { prNumber: plan.pr_number, headSha: plan.head_sha }, actor);
      } else {
        store.finishDelivery(row.id, 'failed', { reason: 'interrupted PR open' }, actor);
      }
      continue;
    }

    if (action === 'merge') {
      if (!plan.pr_number) {
        store.finishDelivery(row.id, 'failed', { reason: 'missing pr_number on merge reconcile' }, actor);
        continue;
      }
      if (!delivery || !isDeliveryProvider(delivery.provider)) {
        return { waiting: true, action: 'reconcile-error' };
      }
      const planPr = store.getPlanPr(plan.id);
      const repoArg = planPr?.repo ?? null;
      let provider;
      let pr;
      try {
        provider = createProvider(delivery.provider, { cwd: project.repo });
        pr = await provider.getPr({ number: plan.pr_number, ...(repoArg ? { repo: repoArg } : {}) });
      } catch {
        return { waiting: true, action: 'reconcile-error' };
      }
      if (pr?.state === 'merged') {
        if (pr.headSha && pr.headSha.toLowerCase() !== plan.head_sha) {
          const actualHeadSha = pr.headSha.toLowerCase();
          store.finishDelivery(row.id, 'failed', {
            reason: 'merged head mismatch',
            expectedHeadSha: plan.head_sha,
            actualHeadSha,
          }, actor);
          setDeliveryState(store, plan.id, {
            status: 'merge-head-mismatch',
            expectedHeadSha: plan.head_sha,
            actualHeadSha,
            at: new Date().toISOString(),
          });
          return { waiting: false, merged: false };
        }
        store.markPlanMerged(plan.id, { headSha: plan.head_sha, prNumber: plan.pr_number, delivery: row.id, actor });
        return { waiting: false, merged: true };
      }
      if (pr?.state === 'open' && pr.queued === true) {
        return { waiting: true, action: 'merge-queued' };
      }
      store.finishDelivery(row.id, 'failed', { reason: `merge did not complete (state: ${pr?.state ?? 'unknown'})` }, actor);
    }
  }
  return { waiting: false, merged: false };
}

async function pushAndOpenPr({ store, project, plan, delivery, settings, receipt, actor, pushBranch, createProvider }) {
  if (!isDeliveryRemote(delivery.remote)) {
    return { ok: false, stage: 'push', action: 'invalid-remote', error: 'invalid delivery remote' };
  }
  const urlIssue = deliveryUrlProblem(delivery.url);
  if (urlIssue) {
    setDeliveryState(store, plan.id, { status: 'push-failed', error: urlIssue, at: new Date().toISOString() });
    return { ok: false, stage: 'push', action: 'missing-or-invalid-delivery-url', error: urlIssue };
  }
  if (!isDeliveryProvider(delivery.provider)) {
    return { ok: false, stage: 'pr', action: 'invalid-provider', error: `invalid provider ${String(delivery.provider)}` };
  }
  if (typeof pushBranch !== 'function') {
    return { ok: false, stage: 'push', action: 'no-push-runner', error: 'no push runner configured' };
  }

  const pushRow = store.beginDelivery({
    plan: plan.id,
    kind: 'push',
    beforeSha: plan.base_sha,
    targetSha: plan.head_sha,
    data: { branch: plan.branch, remote: delivery.remote },
    actor,
  });
  let pushRes;
  try {
    pushRes = await pushBranch({
      repo: project.repo,
      remote: delivery.remote,
      url: delivery.url,
      branch: plan.branch,
      headSha: plan.head_sha,
    });
  } catch (err) {
    pushRes = { ok: false, reason: String(err?.message || err), transient: true };
  }
  if (!pushRes?.ok) {
    store.finishDelivery(pushRow.id, 'failed', { reason: pushRes?.reason || 'push failed' }, actor);
    setDeliveryState(store, plan.id, { status: 'push-failed', error: pushRes?.reason || 'push failed', at: new Date().toISOString() });
    return { ok: false, stage: 'push', action: 'push-failed', error: pushRes?.reason || 'push failed' };
  }
  store.finishDelivery(pushRow.id, 'done', { branch: plan.branch, headSha: plan.head_sha }, actor);

  const provider = createProvider(delivery.provider, { cwd: project.repo });
  const prRow = store.beginDelivery({
    plan: plan.id,
    kind: 'pr',
    beforeSha: plan.base_sha,
    targetSha: plan.head_sha,
    data: { action: 'open', provider: delivery.provider, branch: plan.branch, base: plan.base },
    actor,
  });
  let resolvedRepo = null;
  if (typeof provider.resolveRepo === 'function') {
    try { resolvedRepo = await provider.resolveRepo(null); } catch { resolvedRepo = null; }
  }
  const title = `Plan ${plan.id}: ${receipt.goal}`.replace(/[\r\n]+/g, ' ').slice(0, 120);
  const body = formatPrBody(receipt, {
    ...(settings?.attention?.guiUrl ? { guiUrl: settings.attention.guiUrl } : {}),
  });
  let created;
  try {
    created = await provider.createPr({
      head: plan.branch,
      base: plan.base,
      title,
      body,
      draft: delivery.draft === true,
      ...(resolvedRepo ? { repo: resolvedRepo } : {}),
    });
  } catch (err) {
    const reason = String(err?.message || err).slice(0, 300);
    store.finishDelivery(prRow.id, 'failed', { reason }, actor);
    setDeliveryState(store, plan.id, { status: 'pr-open-failed', error: reason, at: new Date().toISOString() });
    return { ok: false, stage: 'pr', action: 'pr-open-failed', error: reason };
  }

  if (!Number.isSafeInteger(created?.number) || created.number <= 0) {
    store.finishDelivery(prRow.id, 'failed', { reason: 'provider.createPr returned no valid PR number' }, actor);
    return { ok: false, stage: 'pr', action: 'pr-open-failed', error: 'missing PR number' };
  }
  if (created.headSha && created.headSha.toLowerCase() !== plan.head_sha) {
    store.finishDelivery(prRow.id, 'failed', { reason: `PR head ${created.headSha} does not match ${plan.head_sha}` }, actor);
    return { ok: false, stage: 'pr', action: 'head-mismatch', error: 'PR head SHA mismatch' };
  }

  const prRepo = typeof created.repo === 'string' && created.repo ? created.repo : resolvedRepo;
  clearDeliveryStateIfStatus(store, plan.id, ['push-failed', 'pr-open-failed', 'ci-failed']);
  store.recordPlanPr(plan.id, {
    prNumber: created.number,
    headSha: plan.head_sha,
    url: created.url ?? null,
    repo: prRepo,
    provider: delivery.provider,
    delivery: prRow.id,
    receipt,
    actor,
  });
  return { ok: true, stage: 'pr-open', action: 'pr-opened', prNumber: created.number, url: created.url ?? null };
}

/**
 * Run one bounded delivery step for a plan in `integrating`, `plan-review`, or `pr-open`.
 */
export async function deliverPlanStep({
  store,
  project,
  plan: initialPlan,
  delivery,
  settings = null,
  actor,
  runPlanChecks = null,
  pushBranch = null,
  createProvider = createPrProvider,
  now = () => Date.now(),
}) {
  const reconciled = await reconcilePlanDeliveries({ store, project, plan: initialPlan, delivery, actor, createProvider });
  if (reconciled.merged) return { ok: true, stage: 'merged', action: 'reconcile-merged' };
  if (reconciled.waiting) return { ok: true, stage: 'reconcile', action: reconciled.action };

  const plan = store.getPlan(initialPlan.id);
  if (!plan) return { ok: false, stage: 'unknown', action: 'missing-plan' };

  if (plan.state === 'integrating') {
    if (!isPlanReadyForDelivery(store, plan.id)) {
      return { ok: true, stage: 'integrating', action: 'not-ready' };
    }
    const rejected = readJsonKv(store, `plan-review-rejected:${plan.id}`);
    if (rejected?.headSha === plan.head_sha) {
      return { ok: true, stage: 'integrating', action: 'review-rejected-waiting' };
    }

    let cachedChecks = readJsonKv(store, `plan-checks:${plan.id}`);
    if (!cachedChecks || cachedChecks.headSha !== plan.head_sha || cachedChecks.ok !== true) {
      if (typeof runPlanChecks !== 'function') {
        return { ok: false, stage: 'plan-checks', action: 'no-plan-checks-runner' };
      }
      const items = store.integratedItemsOfPlan(plan.id);
      const checkOutcome = await runPlanChecks({ plan, project, items, settings });
      if (!checkOutcome?.ok) {
        const failedList = Array.isArray(checkOutcome?.results)
          ? checkOutcome.results.filter((r) => !r.ok).map((r) => r.command || r.id || 'check')
          : [];
        const at = new Date(now()).toISOString();
        setDeliveryState(store, plan.id, {
          status: 'ci-failed',
          stage: 'plan-checks',
          headSha: plan.head_sha,
          failed: failedList,
          error: checkOutcome?.error ?? null,
          at,
        });
        emitDedupedCiEvent(store, plan.id, 'integration-ci-failed', { stage: 'plan-checks', headSha: plan.head_sha, failed: failedList }, actor, {
          plan: plan.id,
          project: plan.project,
          head_sha: plan.head_sha,
          failed: failedList,
        });
        return { ok: false, stage: 'plan-checks', action: 'ci-failed' };
      }
      cachedChecks = {
        headSha: plan.head_sha,
        ok: true,
        results: Array.isArray(checkOutcome.results) ? checkOutcome.results : [],
      };
      writeJsonKv(store, `plan-checks:${plan.id}`, cachedChecks);
      clearDeliveryStateIfStatus(store, plan.id, ['ci-failed']);
    }

    const planChecks = { ok: true, results: cachedChecks.results ?? [] };
    const goalText = goalTextForPlan(store, plan);
    const { diffFileCount, reviewItems, receiptItems, planAcceptance } =
      collectReceiptAndReviewInputs(store, plan, project, settings, planChecks);

    const sr = evaluateSeniorReview({
      mode: delivery.seniorReviewMode ?? 'auto',
      seniorReviewFiles: delivery.seniorReviewFiles ?? 20,
      items: reviewItems,
      planAcceptance,
      diffFileCount,
    });

    const createdAt = new Date(now()).toISOString();
    if (sr.required) {
      const pendingCore = {
        planId: plan.id,
        goal: goalText,
        planHash: plan.sha256,
        headSha: plan.head_sha,
        items: receiptItems,
        planChecks,
        seniorReview: {
          required: true,
          verdict: 'pending',
          triggers: sr.triggered,
          reasons: sr.reasons,
          reason: sr.summary,
          diffFileCount: sr.diffFileCount,
          threshold: sr.threshold,
        },
        createdAt,
      };
      const receipt = {
        ...pendingCore,
        receiptHash: sha256Hex(canonicalJson(pendingCore)),
      };
      store.setPlanReview(plan.id, { headSha: plan.head_sha, receipt, actor });
      return { ok: true, stage: 'plan-review', action: 'awaiting-plan-review', triggers: sr.triggered };
    }

    const receipt = buildPlanReceipt({
      planId: plan.id,
      goal: goalText,
      planHash: plan.sha256,
      headSha: plan.head_sha,
      items: receiptItems,
      planChecks,
      seniorReview: {
        required: false,
        verdict: 'not-required',
        reason: sr.summary,
      },
      createdAt,
    });
    return pushAndOpenPr({ store, project, plan, delivery, settings, receipt, actor, pushBranch, createProvider });
  }

  if (plan.state === 'plan-review') {
    const storedReceipt = store.getPlanReceipt(plan.id);
    const approval = readJsonKv(store, `plan-review-approval:${plan.id}`);
    if (
      !storedReceipt ||
      !verifyPlanReceiptHead(storedReceipt, plan.head_sha).valid ||
      !approval ||
      approval.headSha !== plan.head_sha ||
      approval.receiptHash !== storedReceipt.receiptHash ||
      storedReceipt.seniorReview?.verdict !== 'approved'
    ) {
      return { ok: true, stage: 'plan-review', action: 'waiting-approval' };
    }

    const officialReceipt = buildPlanReceipt({
      planId: plan.id,
      goal: storedReceipt.goal || goalTextForPlan(store, plan),
      planHash: plan.sha256,
      headSha: plan.head_sha,
      items: storedReceipt.items,
      planChecks: storedReceipt.planChecks,
      seniorReview: {
        required: true,
        verdict: 'approved',
        reason: approval.reason || storedReceipt.seniorReview?.reason || 'approved by owner',
        reviewer: approval.actor,
        reviewedAt: approval.at,
      },
      createdAt: storedReceipt.createdAt,
    });
    return pushAndOpenPr({ store, project, plan, delivery, settings, receipt: officialReceipt, actor, pushBranch, createProvider });
  }

  if (plan.state === 'pr-open') {
    if (!plan.pr_number) return { ok: false, stage: 'pr-open', action: 'missing-pr-number' };
    if (!isDeliveryProvider(delivery.provider)) return { ok: false, stage: 'pr-open', action: 'invalid-provider' };

    const planPr = store.getPlanPr(plan.id);
    const repoArg = planPr?.repo ?? null;
    const provider = createProvider(delivery.provider, { cwd: project.repo });
    const pr = await provider.getPr({ number: plan.pr_number, ...(repoArg ? { repo: repoArg } : {}) });

    if (pr.state === 'merged') {
      if (pr.headSha && pr.headSha.toLowerCase() !== plan.head_sha) {
        const actualHeadSha = pr.headSha.toLowerCase();
        setDeliveryState(store, plan.id, {
          status: 'merge-head-mismatch',
          expectedHeadSha: plan.head_sha,
          actualHeadSha,
          at: new Date(now()).toISOString(),
        });
        return { ok: false, stage: 'pr-open', action: 'merged-head-mismatch' };
      }
      store.markPlanMerged(plan.id, { headSha: plan.head_sha, prNumber: plan.pr_number, actor });
      return { ok: true, stage: 'merged', action: 'merged-externally' };
    }
    if (pr.state === 'closed') {
      setDeliveryState(store, plan.id, { status: 'pr-closed', prNumber: plan.pr_number, at: new Date(now()).toISOString() });
      return { ok: false, stage: 'pr-open', action: 'pr-closed' };
    }
    if (pr.base && pr.base !== plan.base) {
      setDeliveryState(store, plan.id, {
        status: 'base-mismatch',
        expectedBase: plan.base,
        actualBase: pr.base,
        at: new Date(now()).toISOString(),
      });
      return { ok: false, stage: 'pr-open', action: 'base-mismatch' };
    }
    if (pr.headSha && pr.headSha.toLowerCase() !== plan.head_sha) {
      const remoteHead = pr.headSha.toLowerCase();
      if (typeof pushBranch === 'function' && deliveryUrlProblem(delivery.url) === null && isAncestor(project.repo, remoteHead, plan.head_sha)) {
        const pushRow = store.beginDelivery({
          plan: plan.id,
          kind: 'push',
          beforeSha: remoteHead,
          targetSha: plan.head_sha,
          data: { branch: plan.branch, remote: delivery.remote },
          actor,
        });
        const pushRes = await pushBranch({
          repo: project.repo,
          remote: delivery.remote,
          url: delivery.url,
          branch: plan.branch,
          headSha: plan.head_sha,
        });
        if (!pushRes?.ok) {
          store.finishDelivery(pushRow.id, 'failed', { reason: pushRes?.reason || 'push failed' }, actor);
          return { ok: false, stage: 'pr-open', action: 'push-failed', error: pushRes?.reason || 'push failed' };
        }
        store.finishDelivery(pushRow.id, 'done', { branch: plan.branch, headSha: plan.head_sha }, actor);
        return { ok: true, stage: 'pr-open', action: 'pushed-update' };
      }
      return { ok: false, stage: 'pr-open', action: 'remote-head-diverged' };
    }
    if (pr.queued === true) {
      return { ok: true, stage: 'pr-open', action: 'merge-queued' };
    }

    const checks = await provider.getChecks({
      number: plan.pr_number,
      ...(repoArg ? { repo: repoArg } : {}),
      requireChecks: true,
    });
    if (Array.isArray(checks.failed) && checks.failed.length > 0) {
      const failedNames = checks.failed.map((c) => c.name || 'check');
      setDeliveryState(store, plan.id, {
        status: 'ci-failed',
        stage: 'pr-ci',
        headSha: plan.head_sha,
        failed: failedNames,
        at: new Date(now()).toISOString(),
      });
      emitDedupedCiEvent(store, plan.id, 'ci-failed', { stage: 'pr-ci', headSha: plan.head_sha, failed: failedNames }, actor, {
        plan: plan.id,
        project: plan.project,
        pr_number: plan.pr_number,
        head_sha: plan.head_sha,
        failed: failedNames,
      });
    } else if (checks.allRequiredGreen) {
      clearDeliveryStateIfStatus(store, plan.id, ['ci-failed']);
      emitDedupedCiEvent(store, plan.id, 'ci-passed', { stage: 'pr-ci', headSha: plan.head_sha }, actor, {
        plan: plan.id,
        project: plan.project,
        pr_number: plan.pr_number,
        head_sha: plan.head_sha,
      });
    }

    const feedbackState = readJsonKv(store, `plan-pr-feedback:${plan.id}`) ?? {
      round: 0,
      seenIds: [],
      lastHeadSha: null,
      pendingBlocking: false,
    };
    const seenIds = Array.isArray(feedbackState.seenIds) ? feedbackState.seenIds : [];
    const ownerLogins = Array.isArray(delivery.ownerLogins) ? delivery.ownerLogins : [];
    const rawFeedback = await provider.listFeedback({ number: plan.pr_number, ...(repoArg ? { repo: repoArg } : {}) });
    const filtered = filterPrFeedback(rawFeedback, {
      reviewAgents: delivery.reviewAgents,
      ownerLogins,
      seenIds,
      ignoredLogger: (entry) => {
        store.event('pr-feedback-ignored', {
          actor,
          data: { plan: plan.id, pr_number: plan.pr_number, id: entry.id, kind: entry.kind, author: entry.author, reason: entry.reason },
        });
      },
    });

    let currentSeenKeys = filtered.seenKeys;
    let pendingBlocking = Boolean(feedbackState.pendingBlocking && feedbackState.lastHeadSha === plan.head_sha);

    if (filtered.accepted.length > 0) {
      const round = Number.isInteger(feedbackState.round) ? feedbackState.round : 0;
      const limit = checkFeedbackRoundLimit(round, delivery.prFeedbackRounds ?? 3);
      if (!limit.allowed) {
        const at = new Date(now()).toISOString();
        setDeliveryState(store, plan.id, {
          status: 'pr-feedback-limit',
          headSha: plan.head_sha,
          round,
          limit: limit.limit,
          at,
        });
        writeJsonKv(store, `plan-pr-feedback:${plan.id}`, {
          round,
          seenIds: currentSeenKeys,
          lastHeadSha: plan.head_sha,
          pendingBlocking: true,
        });
        store.event('pr-feedback-limit', {
          actor,
          data: { plan: plan.id, project: plan.project, pr_number: plan.pr_number, round, max_rounds: limit.limit },
        });
        return { ok: false, stage: 'pr-open', action: 'pr-feedback-limit' };
      }

      const nonce = crypto.randomBytes(12).toString('hex');
      const fenced = fencePrFeedback(filtered.accepted, {
        nonce,
        prNumber: plan.pr_number,
        headSha: plan.head_sha,
      });
      const nextRound = round + 1;
      pendingBlocking = true;
      writeJsonKv(store, `plan-pr-feedback:${plan.id}`, {
        round: nextRound,
        seenIds: currentSeenKeys,
        lastHeadSha: plan.head_sha,
        pendingBlocking: true,
        fenced,
        items: filtered.accepted.map((item) => ({
          id: item.id,
          kind: item.kind,
          author: item.author,
          path: item.path ?? null,
          line: item.line ?? null,
        })),
      });
      store.event('pr-feedback-received', {
        actor,
        data: { plan: plan.id, project: plan.project, pr_number: plan.pr_number, count: filtered.accepted.length, round: nextRound },
      });
      return { ok: true, stage: 'pr-open', action: 'feedback-queued', count: filtered.accepted.length, round: nextRound };
    }

    if (delivery.merge !== 'auto') {
      return { ok: true, stage: 'pr-open', action: 'wait-owner', checksGreen: checks.allRequiredGreen === true };
    }

    const receipt = store.getPlanReceipt(plan.id);
    if (!receipt || !verifyPlanReceiptHead(receipt, plan.head_sha).valid) {
      return { ok: false, stage: 'pr-open', action: 'stale-or-missing-receipt' };
    }
    if (pendingBlocking) {
      return { ok: false, stage: 'pr-open', action: 'blocked', reason: 'open-blocking-comments' };
    }
    if (!checks.allRequiredGreen || !checks.headSha || checks.headSha.toLowerCase() !== plan.head_sha) {
      return { ok: true, stage: 'pr-open', action: 'waiting-checks' };
    }

    // Fresh policy/base/checks revalidation right before auto-merge submission.
    const freshPr = await provider.getPr({ number: plan.pr_number, ...(repoArg ? { repo: repoArg } : {}) });
    if (freshPr.state !== 'open' || (freshPr.base && freshPr.base !== plan.base) ||
        (freshPr.headSha && freshPr.headSha.toLowerCase() !== plan.head_sha)) {
      return { ok: false, stage: 'pr-open', action: 'stale-pr-state' };
    }
    const freshChecks = await provider.getChecks({
      number: plan.pr_number,
      ...(repoArg ? { repo: repoArg } : {}),
      requireChecks: true,
    });

    let mergeDeliveryId = null;
    const mergeRes = await executeSafeMerge({
      provider,
      mergeMode: 'auto',
      number: plan.pr_number,
      ...(repoArg ? { repo: repoArg } : {}),
      receipt,
      checks: freshChecks,
      hasOpenBlockingComments: async () => {
        const latest = await provider.listFeedback({ number: plan.pr_number, ...(repoArg ? { repo: repoArg } : {}) });
        const checked = filterPrFeedback(latest, { reviewAgents: delivery.reviewAgents, ownerLogins, seenIds: currentSeenKeys });
        return checked.accepted.length > 0 || pendingBlocking;
      },
      checkpoint: async ({ number, headSha, receiptHash }) => {
        const row = store.beginDelivery({
          plan: plan.id,
          kind: 'pr',
          beforeSha: headSha,
          targetSha: headSha,
          data: { action: 'merge', prNumber: number, receiptHash, base: plan.base },
          actor,
        });
        mergeDeliveryId = row.id;
      },
    });

    if (mergeRes.action === 'merged') {
      store.markPlanMerged(plan.id, {
        headSha: plan.head_sha,
        prNumber: plan.pr_number,
        delivery: mergeDeliveryId,
        actor,
      });
      return { ok: true, stage: 'merged', action: 'merged' };
    }
    if (mergeRes.action === 'queued') {
      return { ok: true, stage: 'pr-open', action: 'merge-queued' };
    }
    if (mergeDeliveryId !== null) {
      store.finishDelivery(mergeDeliveryId, 'failed', { reason: mergeRes.reason || mergeRes.action }, actor);
    }
    setDeliveryState(store, plan.id, {
      status: 'merge-blocked',
      action: mergeRes.action,
      reason: mergeRes.reason ?? null,
      at: new Date(now()).toISOString(),
    });
    return { ok: false, stage: 'pr-open', action: mergeRes.action, reason: mergeRes.reason ?? null };
  }

  return { ok: true, stage: plan.state, action: 'noop' };
}
