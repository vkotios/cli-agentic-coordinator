// Foreman L4-L6 runtime delivery orchestrator:
// - Derives target repository strictly from owner-trusted delivery.url (never .git/config)
// - Evaluates plan-tip checks (caching both pass and fail) + senior-review triggers
// - Reconciles in-flight push / PR-open / merge deliveries across crashes (including PR rediscovery)
// - Polls PR CI + allowlisted review-agent & owner feedback with fencing and per-head round caps
// - Pushes rework fix commits with receipt renewal and enforces safe-merge caps & guards.
import crypto from 'node:crypto';
import { gitSafe, isAncestor } from './git.mjs';
import { sha256Hex, canonicalJson } from './schema.mjs';
import { evaluateSeniorReview, buildPlanReceipt, verifyPlanReceiptHead, formatPrBody } from './plan-review.mjs';
import { filterPrFeedback, fencePrFeedback, checkFeedbackRoundLimit } from './pr-feedback.mjs';
import { createPrProvider, executeSafeMerge } from './pr-provider.mjs';
import { deliveryUrlProblem, isDeliveryProvider, isDeliveryRemote } from './settings.mjs';

const SHA40 = /^[0-9a-f]{40}$/;

/**
 * Strip URL userinfo passwords and all Unicode control/format chars, clamping length (B10, S3).
 * @param {unknown} value
 * @param {number} [limit]
 */
export function cleanControlText(value, limit = 300) {
  return String(value ?? '')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1[redacted]@')
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

/**
 * Derive normalized `owner/repo` (or `host/owner/repo` for GHE) strictly from owner-configured
 * `delivery.url`, so worker-writable `.git/config` remotes never select the target PR repo (S1).
 * @param {unknown} url
 * @returns {string|null}
 */
export function parseRepoFromDeliveryUrl(url) {
  if (typeof url !== 'string' || deliveryUrlProblem(url) !== null) return null;
  let host = null;
  let rawPath = null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) {
    let parsed;
    try { parsed = new URL(url); } catch { return null; }
    host = parsed.hostname.toLowerCase();
    rawPath = parsed.pathname;
  } else {
    const match = /^[A-Za-z0-9][A-Za-z0-9._-]*@([A-Za-z0-9][A-Za-z0-9._-]*):(.+)$/.exec(url);
    if (!match) return null;
    host = match[1].toLowerCase();
    rawPath = match[2];
  }
  const cleaned = rawPath.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  if (host === 'github.com') {
    if (parts.length !== 2) return null;
    return `${parts[0]}/${parts[1]}`;
  }
  return `${host}/${parts.join('/')}`;
}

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
      return {
        fromGit: true,
        files: res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
      };
    }
  }
  const fallback = new Set();
  for (const item of items) {
    for (const p of item?.spec?.allowlist ?? []) fallback.add(p);
  }
  return { fromGit: false, files: [...fallback] };
}

function itemEscalatedPastT1(store, item) {
  // Items explicitly routed to T2 on initial dispatch do not count unless escalated beyond T1.
  if (item.phase !== 'escalated') return false;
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

  const diffInfo = listDiffFiles(project.repo, plan.base_sha, plan.head_sha, integratedItems);
  const riskRegexes = compileRiskRegexes(settings, plan.project);
  const matchedDiffPaths = diffInfo.fromGit && riskRegexes.length > 0
    ? diffInfo.files.filter((p) => riskRegexes.some((rx) => rx.test(String(p))))
    : [];

  const reviewItems = [];
  const receiptItems = [];
  for (let i = 0; i < integratedItems.length; i++) {
    const item = integratedItems[i];
    const deliv = integrationByItem.get(item.id);
    const integrationSha = (deliv?.target_sha && SHA40.test(deliv.target_sha) ? deliv.target_sha : plan.head_sha).toLowerCase();
    const passReview = store.q("SELECT id FROM reviews WHERE item = ? AND state = 'finished' AND outcome = 'pass' AND attempt = ? ORDER BY round DESC, id DESC LIMIT 1").get(item.id, item.attempt);
    const reviewReceiptId = typeof deliv?.data?.receiptId === 'string'
      ? deliv.data.receiptId
      : passReview
        ? String(passReview.id)
        : null;

    let touchedRiskPath = item?.spec?.risk === 'critical';
    if (!touchedRiskPath && riskRegexes.length > 0) {
      if (diffInfo.fromGit) {
        const allow = item?.spec?.allowlist ?? [];
        touchedRiskPath = matchedDiffPaths.some((p) => allow.includes(p)) || (i === 0 && matchedDiffPaths.length > 0);
      } else {
        touchedRiskPath = (item?.spec?.allowlist ?? []).some((p) => riskRegexes.some((rx) => rx.test(String(p))));
      }
    }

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
    diffFileCount: diffInfo.files.length,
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

function isAncestorSafe(repo, ancestor, descendant) {
  try {
    return isAncestor(repo, ancestor, descendant) === true;
  } catch {
    return false;
  }
}

function hasUnsettledPlanItems(store, planId) {
  const rows = store.q("SELECT 1 AS one FROM items WHERE plan_id = ? AND state NOT IN ('integrated', 'done', 'archived') LIMIT 1").get(planId);
  return Boolean(rows);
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
  const rows = store.q('SELECT state, COUNT(*) AS n FROM items WHERE plan_id = ? GROUP BY state').all(planId);
  if (rows.length === 0) return false;
  let integratedCount = 0;
  for (const row of rows) {
    if (row.state === 'integrated') integratedCount += Number(row.n);
    else if (row.state !== 'done' && row.state !== 'archived') return false;
  }
  return integratedCount > 0;
}

function resolveTrustedRepo(delivery, provider = null) {
  const fromUrl = parseRepoFromDeliveryUrl(delivery?.url);
  if (delivery?.provider === 'github-gh') {
    return { ok: Boolean(fromUrl), repo: fromUrl, error: fromUrl ? null : 'delivery.url must name an owner/repo for github-gh' };
  }
  return { ok: true, repo: fromUrl ?? null, error: null, providerFallback: fromUrl === null && typeof provider?.resolveRepo === 'function' };
}

function extractCheckSummary(checksResult, reviewAgents) {
  const list = Array.isArray(checksResult?.checks) ? checksResult.checks : [];
  const failedRequired = list.filter((c) => c.required && (c.bucket === 'fail' || c.bucket === 'cancel'));
  const failedAny = list.filter((c) => c.bucket === 'fail' || c.bucket === 'cancel');
  const agentTokens = (Array.isArray(reviewAgents) ? reviewAgents : [])
    .map((a) => String(a).replace(/\[bot\]$/i, '').toLowerCase().replace(/(?:-?dev)?-?ai$/i, '').trim())
    .filter((t) => t.length >= 3);
  const pendingReviewAgent = list.some((c) => {
    if (c.bucket !== 'pending') return false;
    const lower = String(c.name || '').toLowerCase();
    return agentTokens.some((tok) => lower.includes(tok));
  });
  return {
    failedRequired,
    failedAny,
    pendingReviewAgent,
    requiredCount: Number.isInteger(checksResult?.requiredCount) ? checksResult.requiredCount : list.filter((c) => c.required).length,
  };
}

function isActionableFeedback(item) {
  if (item.kind === 'review') {
    const state = String(item.state || '').trim().toUpperCase();
    if (state === 'APPROVED' || state === 'DISMISSED') return false;
    if (state === 'COMMENTED' && !String(item.body || '').trim()) return false;
  }
  return true;
}

function buildOfficialPrReceipt(store, plan, storedReceipt, approval) {
  const goalText = storedReceipt?.goal || goalTextForPlan(store, plan);
  if (storedReceipt?.seniorReview?.required && approval) {
    return buildPlanReceipt({
      planId: plan.id,
      goal: goalText,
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
  }
  return buildPlanReceipt({
    planId: plan.id,
    goal: goalText,
    planHash: plan.sha256,
    headSha: plan.head_sha,
    items: storedReceipt?.items ?? [],
    planChecks: storedReceipt?.planChecks ?? { ok: true, results: [] },
    seniorReview: {
      required: false,
      verdict: 'not-required',
      reason: storedReceipt?.seniorReview?.reason || 'not required by policy',
    },
    createdAt: storedReceipt?.createdAt,
  });
}

async function runOrLoadPlanChecks({ store, plan, project, settings, runPlanChecks, actor, now }) {
  const cached = store.getPlanChecks(plan.id);
  if (cached && cached.headSha === plan.head_sha && typeof cached.ok === 'boolean') {
    return { ok: cached.ok, results: cached.results ?? [], fromCache: true };
  }
  if (typeof runPlanChecks !== 'function') {
    return { ok: false, infraError: true, error: 'no plan checks runner configured', results: [] };
  }
  const items = store.integratedItemsOfPlan(plan.id);
  let checkOutcome;
  try {
    checkOutcome = await runPlanChecks({ plan, project, items, settings });
  } catch (err) {
    return { ok: false, infraError: true, error: cleanControlText(err?.message || err, 300), results: [] };
  }
  if (!checkOutcome?.ok && checkOutcome?.infraError === true) {
    return {
      ok: false,
      infraError: true,
      error: cleanControlText(checkOutcome.error || 'plan checks unavailable', 300),
      results: Array.isArray(checkOutcome.results) ? checkOutcome.results : [],
    };
  }
  const nextCache = {
    headSha: plan.head_sha,
    ok: checkOutcome?.ok === true,
    results: Array.isArray(checkOutcome?.results) ? checkOutcome.results : [],
    at: new Date(now()).toISOString(),
  };
  writeJsonKv(store, `plan-checks:${plan.id}`, nextCache);
  return { ok: nextCache.ok, results: nextCache.results, fromCache: false };
}

/**
 * Reconcile leftover `preparing` `push` / `pr` deliveries for a plan across restarts (L5/L6).
 * Rediscovers already-created PRs via `findOpenPrByHead` and never retries a merge while remote state is unknown.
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
        continue;
      }
      if (delivery && isDeliveryProvider(delivery.provider)) {
        const repoInfo = resolveTrustedRepo(delivery);
        if (repoInfo.ok) {
          let provider;
          try { provider = createProvider(delivery.provider, { cwd: project.repo }); } catch { provider = null; }
          if (provider && typeof provider.findOpenPrByHead === 'function') {
            try {
              const existing = await provider.findOpenPrByHead({
                head: plan.branch,
                base: plan.base,
                ...(repoInfo.repo ? { repo: repoInfo.repo } : {}),
              });
              if (existing && Number.isSafeInteger(existing.number) && existing.number > 0) {
                if (existing.headSha && existing.headSha.toLowerCase() !== plan.head_sha) {
                  store.finishDelivery(row.id, 'failed', { reason: 'discovered PR head mismatches plan head' }, actor);
                  continue;
                }
                const storedReceipt = store.getPlanReceipt(plan.id);
                const approval = plan.state === 'plan-review' ? store.getPlanReviewApproval(plan.id) : null;
                const officialReceipt = storedReceipt ? buildOfficialPrReceipt(store, plan, storedReceipt, approval) : null;
                store.recordPlanPr(plan.id, {
                  prNumber: existing.number,
                  headSha: plan.head_sha,
                  url: existing.url ?? null,
                  repo: existing.repo ?? repoInfo.repo ?? null,
                  provider: delivery.provider,
                  delivery: row.id,
                  receipt: officialReceipt,
                  approvedReviewHash: approval?.receiptHash ?? null,
                  actor,
                });
                continue;
              }
            } catch {
              return { waiting: true, action: 'reconcile-error' };
            }
          }
        }
      }
      store.finishDelivery(row.id, 'failed', { reason: 'interrupted PR open' }, actor);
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
      const repoInfo = resolveTrustedRepo(delivery);
      const repoArg = planPr?.repo ?? repoInfo.repo ?? null;
      let pr;
      try {
        const provider = createProvider(delivery.provider, { cwd: project.repo });
        pr = await provider.getPr({ number: plan.pr_number, ...(repoArg ? { repo: repoArg } : {}) });
      } catch {
        return { waiting: true, action: 'reconcile-error' };
      }
      if (pr?.state === 'merged') {
        const actualHeadSha = pr.headSha ? pr.headSha.toLowerCase() : null;
        if (actualHeadSha && actualHeadSha !== plan.head_sha) {
          if (delivery.merge === 'owner') {
            store.markPlanMerged(plan.id, {
              headSha: plan.head_sha,
              mergedHeadSha: actualHeadSha,
              prNumber: plan.pr_number,
              delivery: row.id,
              actor,
            });
            return { waiting: false, merged: true };
          }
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

async function pushAndOpenPr({
  store,
  project,
  plan,
  delivery,
  settings,
  receipt,
  expectedFromState,
  approvedReviewHash = null,
  actor,
  pushBranch,
  createProvider,
}) {
  if (!isDeliveryRemote(delivery.remote)) {
    return { ok: false, stage: 'push', action: 'invalid-remote', error: 'invalid delivery remote' };
  }
  const urlIssue = deliveryUrlProblem(delivery.url);
  if (urlIssue) {
    setDeliveryState(store, plan.id, { status: 'push-failed', error: urlIssue, at: new Date().toISOString() });
    return { ok: false, stage: 'push', action: 'missing-or-invalid-delivery-url', error: urlIssue };
  }
  if (!isDeliveryProvider(delivery.provider)) {
    return { ok: false, stage: 'pr', action: 'invalid-provider', error: `invalid provider ${cleanControlText(delivery.provider, 80)}` };
  }
  let provider;
  try {
    provider = createProvider(delivery.provider, { cwd: project.repo });
  } catch (err) {
    const error = cleanControlText(err?.message || err, 300);
    setDeliveryState(store, plan.id, { status: 'pr-open-failed', error, at: new Date().toISOString() });
    return { ok: false, stage: 'pr', action: 'pr-open-failed', error };
  }
  const repoInfo = resolveTrustedRepo(delivery, provider);
  if (!repoInfo.ok) {
    setDeliveryState(store, plan.id, { status: 'pr-open-failed', error: repoInfo.error, at: new Date().toISOString() });
    return { ok: false, stage: 'pr', action: 'invalid-delivery-url-repo', error: repoInfo.error };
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
    pushRes = { ok: false, reason: cleanControlText(err?.message || err, 300), transient: true };
  }
  if (!pushRes?.ok) {
    const reason = cleanControlText(pushRes?.reason || 'push failed', 300);
    store.finishDelivery(pushRow.id, 'failed', { reason }, actor);
    setDeliveryState(store, plan.id, { status: 'push-failed', error: reason, at: new Date().toISOString() });
    return { ok: false, stage: 'push', action: 'push-failed', error: reason };
  }
  store.finishDelivery(pushRow.id, 'done', { branch: plan.branch, headSha: plan.head_sha }, actor);

  const prRow = store.beginDelivery({
    plan: plan.id,
    kind: 'pr',
    beforeSha: plan.base_sha,
    targetSha: plan.head_sha,
    data: { action: 'open', provider: delivery.provider, branch: plan.branch, base: plan.base },
    actor,
  });

  let resolvedRepo = repoInfo.repo;
  if (!resolvedRepo && repoInfo.providerFallback) {
    try { resolvedRepo = await provider.resolveRepo(null); } catch { resolvedRepo = null; }
  }

  // Rediscover an already-open PR before creating a duplicate.
  let created = null;
  if (typeof provider.findOpenPrByHead === 'function') {
    try {
      created = await provider.findOpenPrByHead({
        head: plan.branch,
        base: plan.base,
        ...(resolvedRepo ? { repo: resolvedRepo } : {}),
      });
    } catch {
      created = null;
    }
  }

  if (!created) {
    const cleanGoal = cleanControlText(receipt.goal, 100) || plan.id;
    const title = cleanControlText(`Plan ${plan.id}: ${cleanGoal}`, 120);
    const body = formatPrBody(receipt, {
      ...(settings?.attention?.guiUrl ? { guiUrl: settings.attention.guiUrl } : {}),
    });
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
      const reason = cleanControlText(err?.message || err, 300);
      store.finishDelivery(prRow.id, 'failed', { reason }, actor);
      setDeliveryState(store, plan.id, { status: 'pr-open-failed', error: reason, at: new Date().toISOString() });
      return { ok: false, stage: 'pr', action: 'pr-open-failed', error: reason };
    }
  }

  if (!Number.isSafeInteger(created?.number) || created.number <= 0) {
    store.finishDelivery(prRow.id, 'failed', { reason: 'provider.createPr returned no valid PR number' }, actor);
    setDeliveryState(store, plan.id, { status: 'pr-open-failed', error: 'missing PR number', at: new Date().toISOString() });
    return { ok: false, stage: 'pr', action: 'pr-open-failed', error: 'missing PR number' };
  }
  if (created.headSha && created.headSha.toLowerCase() !== plan.head_sha) {
    store.finishDelivery(prRow.id, 'failed', { reason: `PR head ${created.headSha} does not match ${plan.head_sha}` }, actor);
    setDeliveryState(store, plan.id, { status: 'pr-open-failed', error: 'PR head SHA mismatch', at: new Date().toISOString() });
    return { ok: false, stage: 'pr', action: 'head-mismatch', error: 'PR head SHA mismatch' };
  }

  const prRepo = resolvedRepo ?? (typeof created.repo === 'string' && created.repo ? created.repo : null);
  clearDeliveryStateIfStatus(store, plan.id, ['push-failed', 'pr-open-failed', 'ci-failed']);
  store.recordPlanPr(plan.id, {
    prNumber: created.number,
    headSha: plan.head_sha,
    url: created.url ?? null,
    repo: prRepo,
    provider: delivery.provider,
    delivery: prRow.id,
    receipt,
    expectedFromState,
    approvedReviewHash,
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
  skipReconcile = false,
}) {
  if (!skipReconcile) {
    const reconciled = await reconcilePlanDeliveries({ store, project, plan: initialPlan, delivery, actor, createProvider });
    if (reconciled.merged) return { ok: true, stage: 'merged', action: 'reconcile-merged' };
    if (reconciled.waiting) return { ok: true, stage: 'reconcile', action: reconciled.action };
  }

  const plan = store.getPlan(initialPlan.id);
  if (!plan) return { ok: false, stage: 'unknown', action: 'missing-plan' };

  if (plan.state === 'integrating') {
    if (!isPlanReadyForDelivery(store, plan.id)) {
      return { ok: true, stage: 'integrating', action: 'not-ready' };
    }
    const rejected = store.getPlanReviewRejection(plan.id);
    if (rejected?.headSha === plan.head_sha) {
      return { ok: true, stage: 'integrating', action: 'review-rejected-waiting' };
    }

    const checkRes = await runOrLoadPlanChecks({ store, plan, project, settings, runPlanChecks, actor, now });
    if (checkRes.infraError) {
      return { ok: false, stage: 'plan-checks', action: 'checks-unavailable', transient: true, error: checkRes.error };
    }

    const planChecks = { ok: checkRes.ok === true, results: checkRes.results ?? [] };
    if (!planChecks.ok) {
      const failedList = planChecks.results.filter((r) => !r.ok).map((r) => r.command || r.id || 'check');
      const at = new Date(now()).toISOString();
      setDeliveryState(store, plan.id, {
        status: 'ci-failed',
        stage: 'plan-checks',
        headSha: plan.head_sha,
        failed: failedList,
        at,
      });
      emitDedupedCiEvent(store, plan.id, 'integration-ci-failed', { stage: 'plan-checks', headSha: plan.head_sha, failed: failedList }, actor, {
        plan: plan.id,
        project: plan.project,
        head_sha: plan.head_sha,
        failed: failedList,
      });
    } else {
      clearDeliveryStateIfStatus(store, plan.id, ['ci-failed']);
    }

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
    return pushAndOpenPr({
      store,
      project,
      plan,
      delivery,
      settings,
      receipt,
      expectedFromState: 'integrating',
      actor,
      pushBranch,
      createProvider,
    });
  }

  if (plan.state === 'plan-review') {
    const storedReceipt = store.getPlanReceipt(plan.id);
    const approval = store.getPlanReviewApproval(plan.id);
    if (
      !storedReceipt ||
      !verifyPlanReceiptHead(storedReceipt, plan.head_sha).valid ||
      !approval ||
      approval.headSha !== plan.head_sha ||
      approval.receiptHash !== storedReceipt.receiptHash
    ) {
      return { ok: true, stage: 'plan-review', action: 'waiting-approval' };
    }

    const officialReceipt = buildOfficialPrReceipt(store, plan, storedReceipt, approval);
    return pushAndOpenPr({
      store,
      project,
      plan,
      delivery,
      settings,
      receipt: officialReceipt,
      expectedFromState: 'plan-review',
      approvedReviewHash: approval.receiptHash,
      actor,
      pushBranch,
      createProvider,
    });
  }

  if (plan.state === 'pr-open') {
    if (!plan.pr_number) return { ok: false, stage: 'pr-open', action: 'missing-pr-number' };
    if (!isDeliveryProvider(delivery.provider)) return { ok: false, stage: 'pr-open', action: 'invalid-provider' };

    const planPr = store.getPlanPr(plan.id);
    const provider = createProvider(delivery.provider, { cwd: project.repo });
    const repoInfo = resolveTrustedRepo(delivery, provider);
    if (!repoInfo.ok) {
      setDeliveryState(store, plan.id, { status: 'pr-open-failed', error: repoInfo.error, at: new Date(now()).toISOString() });
      return { ok: false, stage: 'pr-open', action: 'invalid-delivery-url-repo', error: repoInfo.error };
    }
    const repoArg = planPr?.repo ?? repoInfo.repo ?? null;
    const pr = await provider.getPr({ number: plan.pr_number, ...(repoArg ? { repo: repoArg } : {}) });

    if (pr.state === 'merged') {
      const actualHeadSha = pr.headSha ? pr.headSha.toLowerCase() : null;
      if (actualHeadSha && actualHeadSha !== plan.head_sha) {
        if (delivery.merge === 'owner') {
          store.markPlanMerged(plan.id, {
            headSha: plan.head_sha,
            mergedHeadSha: actualHeadSha,
            prNumber: plan.pr_number,
            actor,
          });
          return { ok: true, stage: 'merged', action: 'merged-externally' };
        }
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
      if (hasUnsettledPlanItems(store, plan.id)) {
        return { ok: true, stage: 'pr-open', action: 'waiting-fix-items' };
      }
      if (typeof pushBranch === 'function' && deliveryUrlProblem(delivery.url) === null && isAncestorSafe(project.repo, remoteHead, plan.head_sha)) {
        const checkRes = await runOrLoadPlanChecks({ store, plan, project, settings, runPlanChecks, actor, now });
        if (checkRes.infraError) {
          return { ok: false, stage: 'plan-checks', action: 'checks-unavailable', transient: true, error: checkRes.error };
        }
        const planChecks = { ok: checkRes.ok === true, results: checkRes.results ?? [] };
        if (!planChecks.ok) {
          const failedList = planChecks.results.filter((r) => !r.ok).map((r) => r.command || r.id || 'check');
          setDeliveryState(store, plan.id, {
            status: 'ci-failed',
            stage: 'plan-checks',
            headSha: plan.head_sha,
            failed: failedList,
            at: new Date(now()).toISOString(),
          });
          return { ok: false, stage: 'plan-checks', action: 'ci-failed' };
        }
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
          const reason = cleanControlText(pushRes?.reason || 'push failed', 300);
          store.finishDelivery(pushRow.id, 'failed', { reason }, actor);
          setDeliveryState(store, plan.id, { status: 'push-failed', error: reason, at: new Date(now()).toISOString() });
          return { ok: false, stage: 'pr-open', action: 'push-failed', error: reason };
        }
        store.finishDelivery(pushRow.id, 'done', { branch: plan.branch, headSha: plan.head_sha }, actor);
        const oldReceipt = store.getPlanReceipt(plan.id);
        const { reviewItems, receiptItems, planAcceptance } =
          collectReceiptAndReviewInputs(store, plan, project, settings, planChecks);
        const sr = evaluateSeniorReview({
          mode: delivery.seniorReviewMode ?? 'auto',
          seniorReviewFiles: delivery.seniorReviewFiles ?? 20,
          items: reviewItems,
          planAcceptance,
          diffFileCount: 0,
        });
        const priorApproval = oldReceipt?.seniorReview?.verdict === 'approved' ? oldReceipt.seniorReview : null;
        const renewed = buildPlanReceipt({
          planId: plan.id,
          goal: goalTextForPlan(store, plan),
          planHash: plan.sha256,
          headSha: plan.head_sha,
          items: receiptItems,
          planChecks,
          seniorReview: sr.required
            ? {
                required: true,
                verdict: 'approved',
                reason: priorApproval?.reason || sr.summary,
                reviewer: priorApproval?.reviewer || actor,
                reviewedAt: priorApproval?.reviewedAt || new Date(now()).toISOString(),
              }
            : { required: false, verdict: 'not-required', reason: sr.summary },
          createdAt: new Date(now()).toISOString(),
        });
        writeJsonKv(store, `plan-receipt:${plan.id}`, renewed);
        if (planPr) writeJsonKv(store, `plan-pr:${plan.id}`, { ...planPr, headSha: plan.head_sha });
        clearDeliveryStateIfStatus(store, plan.id, ['push-failed', 'ci-failed', 'pr-feedback-limit', 'merge-blocked']);
        store.event('plan-receipt-renewed', { actor, data: { plan: plan.id, head_sha: plan.head_sha, receipt_hash: renewed.receiptHash } });
        return { ok: true, stage: 'pr-open', action: 'pushed-update', headSha: plan.head_sha };
      }
      setDeliveryState(store, plan.id, {
        status: 'remote-head-diverged',
        localHeadSha: plan.head_sha,
        remoteHeadSha: remoteHead,
        at: new Date(now()).toISOString(),
      });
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
    const summary = extractCheckSummary(checks, delivery.reviewAgents);
    if (summary.failedRequired.length > 0) {
      const failedNames = summary.failedRequired.map((c) => c.name || 'check');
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
      clearDeliveryStateIfStatus(store, plan.id, ['ci-failed', 'no-required-checks']);
      emitDedupedCiEvent(store, plan.id, 'ci-passed', { stage: 'pr-ci', headSha: plan.head_sha }, actor, {
        plan: plan.id,
        project: plan.project,
        pr_number: plan.pr_number,
        head_sha: plan.head_sha,
      });
    } else if (delivery.merge === 'auto' && summary.requiredCount === 0 && !checks.allRequiredGreen) {
      setDeliveryState(store, plan.id, {
        status: 'no-required-checks',
        headSha: plan.head_sha,
        at: new Date(now()).toISOString(),
      });
    }

    const feedbackState = store.getPlanFeedback(plan.id) ?? {
      round: 0,
      seenIds: [],
      loggedIgnoredKeys: [],
      lastHeadSha: null,
      lastCountedHeadSha: null,
      pendingBlocking: false,
    };
    const seenIds = Array.isArray(feedbackState.seenIds) ? feedbackState.seenIds : [];
    const loggedIgnoredSet = new Set(Array.isArray(feedbackState.loggedIgnoredKeys) ? feedbackState.loggedIgnoredKeys : []);
    let loggedIgnoredChanged = false;
    const ownerLogins = Array.isArray(delivery.ownerLogins) ? delivery.ownerLogins : [];
    const rawFeedback = await provider.listFeedback({ number: plan.pr_number, ...(repoArg ? { repo: repoArg } : {}) });
    const filtered = filterPrFeedback(rawFeedback, {
      reviewAgents: delivery.reviewAgents,
      ownerLogins,
      seenIds,
      ignoredLogger: (entry) => {
        const dedupeKey = JSON.stringify([entry.kind, entry.id]);
        if (loggedIgnoredSet.has(dedupeKey)) return;
        loggedIgnoredSet.add(dedupeKey);
        loggedIgnoredChanged = true;
        store.event('pr-feedback-ignored', {
          actor,
          data: { plan: plan.id, pr_number: plan.pr_number, id: entry.id, kind: entry.kind, author: entry.author, reason: entry.reason },
        });
      },
    });

    const currentSeenKeys = filtered.seenKeys;
    const actionable = filtered.accepted.filter(isActionableFeedback);
    const seenChanged = currentSeenKeys.length !== seenIds.length;
    let pendingBlocking = Boolean(feedbackState.pendingBlocking && feedbackState.lastHeadSha === plan.head_sha);

    if (actionable.length > 0) {
      const round = Number.isInteger(feedbackState.round) ? feedbackState.round : 0;
      const alreadyCountedThisHead = feedbackState.lastCountedHeadSha === plan.head_sha;
      const limit = checkFeedbackRoundLimit(alreadyCountedThisHead ? Math.max(0, round - 1) : round, delivery.prFeedbackRounds ?? 3);
      if (!limit.allowed) {
        const at = new Date(now()).toISOString();
        setDeliveryState(store, plan.id, {
          status: 'pr-feedback-limit',
          headSha: plan.head_sha,
          round,
          limit: limit.maxRounds,
          at,
        });
        writeJsonKv(store, `plan-pr-feedback:${plan.id}`, {
          ...feedbackState,
          round,
          seenIds: currentSeenKeys,
          loggedIgnoredKeys: [...loggedIgnoredSet].slice(-500),
          lastHeadSha: plan.head_sha,
          pendingBlocking: true,
        });
        store.event('pr-feedback-limit', {
          actor,
          data: { plan: plan.id, project: plan.project, pr_number: plan.pr_number, round, max_rounds: limit.maxRounds },
        });
        return { ok: false, stage: 'pr-open', action: 'pr-feedback-limit' };
      }

      const nonce = crypto.randomBytes(12).toString('hex');
      const fenced = fencePrFeedback(actionable, {
        nonce,
        prNumber: plan.pr_number,
        headSha: plan.head_sha,
      });
      const nextRound = alreadyCountedThisHead ? Math.max(1, round) : round + 1;
      pendingBlocking = true;
      writeJsonKv(store, `plan-pr-feedback:${plan.id}`, {
        round: nextRound,
        seenIds: currentSeenKeys,
        loggedIgnoredKeys: [...loggedIgnoredSet].slice(-500),
        lastHeadSha: plan.head_sha,
        lastCountedHeadSha: plan.head_sha,
        pendingBlocking: true,
        fenced,
        items: actionable.map((item) => ({
          id: item.id,
          kind: item.kind,
          author: item.author,
          path: item.path ?? null,
          line: item.line ?? null,
        })),
      });
      store.event('pr-feedback-received', {
        actor,
        data: { plan: plan.id, project: plan.project, pr_number: plan.pr_number, count: actionable.length, round: nextRound },
      });
      return { ok: true, stage: 'pr-open', action: 'feedback-queued', count: actionable.length, round: nextRound };
    }

    if (seenChanged || loggedIgnoredChanged) {
      writeJsonKv(store, `plan-pr-feedback:${plan.id}`, {
        ...feedbackState,
        seenIds: currentSeenKeys,
        loggedIgnoredKeys: [...loggedIgnoredSet].slice(-500),
      });
    }

    if (summary.failedRequired.length > 0 && delivery.merge !== 'auto') {
      return { ok: false, stage: 'pr-open', action: 'ci-failed' };
    }

    if (delivery.merge !== 'auto') {
      return { ok: true, stage: 'pr-open', action: 'wait-owner', checksGreen: checks.allRequiredGreen === true };
    }

    const receipt = store.getPlanReceipt(plan.id);
    if (!receipt || !verifyPlanReceiptHead(receipt, plan.head_sha).valid) {
      setDeliveryState(store, plan.id, { status: 'stale-receipt', headSha: plan.head_sha, at: new Date(now()).toISOString() });
      return { ok: false, stage: 'pr-open', action: 'stale-or-missing-receipt' };
    }
    if (pendingBlocking) {
      return { ok: false, stage: 'pr-open', action: 'blocked', reason: 'open-blocking-comments' };
    }
    if (summary.failedRequired.length > 0) {
      return { ok: false, stage: 'pr-open', action: 'ci-failed' };
    }
    if (summary.requiredCount === 0 && !checks.allRequiredGreen) {
      return { ok: false, stage: 'pr-open', action: 'no-required-checks' };
    }
    if (summary.pendingReviewAgent) {
      return { ok: true, stage: 'pr-open', action: 'waiting-review-agents' };
    }
    if (!checks.allRequiredGreen || !checks.headSha || checks.headSha.toLowerCase() !== plan.head_sha) {
      return { ok: true, stage: 'pr-open', action: 'waiting-checks' };
    }

    const attempts = readJsonKv(store, `merge-attempts:${plan.id}`);
    if (attempts?.headSha === plan.head_sha && attempts?.blocked === true) {
      return { ok: false, stage: 'pr-open', action: 'merge-blocked', reason: attempts.reason ?? 'merge retry limit reached' };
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
    let mergeRes;
    try {
      mergeRes = await executeSafeMerge({
        provider,
        mergeMode: 'auto',
        number: plan.pr_number,
        ...(repoArg ? { repo: repoArg } : {}),
        receipt,
        checks: freshChecks,
        hasOpenBlockingComments: async () => {
          const latest = await provider.listFeedback({ number: plan.pr_number, ...(repoArg ? { repo: repoArg } : {}) });
          const checked = filterPrFeedback(latest, { reviewAgents: delivery.reviewAgents, ownerLogins, seenIds: currentSeenKeys });
          return checked.accepted.some(isActionableFeedback) || pendingBlocking;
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
    } catch (err) {
      const error = cleanControlText(err?.message || err, 300);
      if (mergeDeliveryId !== null) {
        store.finishDelivery(mergeDeliveryId, 'failed', { reason: error }, actor);
      }
      const nextCount = attempts?.headSha === plan.head_sha ? Number(attempts.count || 0) + 1 : 1;
      const blocked = nextCount >= 3;
      writeJsonKv(store, `merge-attempts:${plan.id}`, { headSha: plan.head_sha, count: nextCount, blocked, reason: error });
      setDeliveryState(store, plan.id, { status: 'merge-blocked', action: 'merge-error', reason: error, at: new Date(now()).toISOString() });
      return { ok: false, stage: 'pr-open', action: 'merge-blocked', reason: error };
    }

    if (mergeRes.action === 'merged') {
      store.kvDelete(`merge-attempts:${plan.id}`);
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
    const reason = cleanControlText(mergeRes.reason || mergeRes.action, 300);
    writeJsonKv(store, `merge-attempts:${plan.id}`, { headSha: plan.head_sha, count: 1, blocked: true, reason });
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
