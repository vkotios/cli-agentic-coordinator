// The Foreman's engine functions. The CLI, the MCP tools and the web GUI all call these (and,
// through the dispatcher, `runCommand`), so a GUI button runs the same checks as a command.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { OrchError } from '../errors.mjs';
import { loadConfig } from '../config.mjs';
import { Store } from './store.mjs';
import { validateItem, validatePlan, planSha256, isProjectId, validateSetup, PARK_TAGS, isLivePlanState } from './schema.mjs';
import { VERDICTS } from './progress.mjs';
import { readRun } from '../store.mjs';
import { reviewTree, gitSafe } from './git.mjs';
import { readClaim, cmdClaim, cmdRelease } from '../claims.mjs';
import { withWpOperation } from '../resources.mjs';
import { readSettings, stripUrlUserinfo } from './settings.mjs';
import { canonicalId } from '../models.mjs';
import { verifyRestoredSnapshot } from './review-restore.mjs';
import { renderCorrectionContract } from './review-contract.mjs';
import { decideAttempt } from './review-attempt.mjs';
import crypto from 'node:crypto';
import { cleanupReviewRefs } from './review-refs.mjs';
import { worktreeRecordForDir, cmdWorktree } from '../worktrees.mjs';
import { isProjectQualified } from './canary.mjs';

export function openStore(stateRootArg) {
  return Store.open(loadConfig(stateRootArg).stateRoot);
}

function gitTop(repo) {
  try {
    return execFileSync('git', ['-C', repo, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/**
 * Register a project. The repository must exist and be a git work tree; nothing in it is touched.
 * @param {any} store
 * @param {{id: string, repo: string, defaultBranch?: string, setup?: unknown, setupTimeout?: unknown}} project `setup` is an argv array run in each fresh worktree
 * @param {string} actor
 */
export function addProject(store, { id, repo, defaultBranch = 'main', setup, setupTimeout }, actor) {
  if (!isProjectId(id)) throw new OrchError(`invalid project id "${id}" (lowercase letters, digits, hyphen)`, 'foreman-bad-project');
  if (!repo || !path.isAbsolute(repo) || !fs.existsSync(repo)) throw new OrchError('--repo must be an absolute path to an existing directory', 'foreman-bad-repo');
  if (!gitTop(repo)) throw new OrchError(`${repo} is not inside a git work tree`, 'foreman-bad-repo');
  if (!/^[A-Za-z0-9._/-]{1,100}$/.test(defaultBranch)) throw new OrchError(`invalid branch name "${defaultBranch}"`, 'foreman-bad-branch');
  const checked = validateSetup(setup, setupTimeout);
  if (!checked.ok) throw new OrchError(checked.error, 'foreman-bad-setup');
  return store.addProject({ id, repo: path.resolve(repo), defaultBranch, setup: checked.setup }, actor);
}

/** Set or clear a project's setup command (`argv` null or empty clears it). It applies to runs that start afterwards. */
export function setProjectSetup(store, id, argv, timeoutS, actor) {
  const checked = validateSetup(argv, timeoutS);
  if (!checked.ok) throw new OrchError(checked.error, 'foreman-bad-setup');
  return store.setProjectSetup(id, checked.setup, actor);
}

/**
 * Validate and store one work item. Refuses an item that fails the schema (including one
 * with no acceptance check) and reports every problem at once.
 */
export function enqueue(store, raw, actor) {
  const checked = validateItem(raw);
  if (checked.ok && !checked.item.task) throw Object.assign(new OrchError('work item refused: task: a structured routing task is required for new items', 'foreman-bad-item'), { details: ['task: a structured routing task is required for new items'] });
  if (!checked.ok) {
    throw Object.assign(new OrchError(`work item refused:\n  - ${checked.errors.join('\n  - ')}`, 'foreman-bad-item'), { details: checked.errors });
  }
  return store.insertItem(checked.item, actor);
}

/**
 * Validate and store a whole plan batch (`{ project, goal: { id, text }, items: [...] }`).
 * Every check runs at once and nothing is inserted on any error: each item passes
 * `validateItem` (plus the structured-task rule of `enqueue`), local ids are unique, the
 * dependency graph has no cycle, every `depends_on` target exists in the batch or the
 * store, overlapping allowlists are ordered by a dependency, and every item has at least
 * one `command` acceptance check. On success the plan row, all items and the dependency
 * edges are inserted in one transaction and `{ plan, goal, mapping, sha256 }` is returned.
 */
export function submitPlan(store, raw, actor) {
  // Only items that are actually dispatchable right now (open, approved goal) can overlap
  // with the batch: items of an approved plan of the same goal are ignored because the
  // replacement supersedes that plan, while items of any other live plan are counted.
  const goalId = raw && typeof raw === 'object' && !Array.isArray(raw) && raw.goal && typeof raw.goal === 'object' && typeof raw.goal.id === 'string' ? raw.goal.id.trim() : null;
  const projectId = raw && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.project === 'string' ? raw.project.trim() : null;
  const dispatchable = (i) => {
    if (['done', 'archived', 'integrated'].includes(i.state)) return false;
    if (goalId && i.goal_ref === goalId && i.plan_id && store.getPlan(i.plan_id)?.state === 'approved') return false;
    const goal = store.q('SELECT status FROM goals WHERE project = ? AND id = ?').get(i.project, i.goal_ref);
    if (goal?.status !== 'approved') return false;
    if (i.plan_id) return isLivePlanState(store.getPlan(i.plan_id)?.state);
    return true;
  };
  const ctx = {
    lookupItem: (id) => {
      const item = store.getItem(id);
      return item ? { id: item.id, project: item.project, state: item.state, allowlist: item.spec.allowlist } : null;
    },
    openItems: (project) => store
      .listItems({ project, limit: 100000 })
      .filter(dispatchable)
      .map((i) => ({ id: i.id, state: i.state, allowlist: i.spec.allowlist })),
  };
  const checked = validatePlan(raw, ctx);
  const errors = [...checked.errors];
  if (checked.ok) {
    for (const entry of checked.plan.items) {
      if (!entry.item.task) errors.push(`items (${entry.localId}).task: a structured routing task is required for new items`);
      for (const dep of entry.item.depends_on) {
        const target = store.getItem(dep);
        if (!target) continue;
        if (target.state === 'archived') {
          errors.push(`items (${entry.localId}).depends_on: ${dep} is archived and cannot be satisfied`);
          continue;
        }
        // An integrated item lives on another plan's branch, and the store counts an
        // integrated prerequisite only within its own plan, so a new item depending on
        // it would stay blocked forever.
        if (target.state === 'integrated') {
          errors.push(`items (${entry.localId}).depends_on: ${dep} is integrated on its plan branch and only counts once it is done`);
          continue;
        }
        if (target.state === 'done' || !target.plan_id) continue;
        const targetPlan = store.getPlan(target.plan_id);
        const supersededByThis = targetPlan?.project === checked.plan.project && targetPlan?.goal === checked.plan.goal.id && targetPlan?.state === 'approved';
        if (targetPlan?.state === 'superseded' || supersededByThis) {
          errors.push(`items (${entry.localId}).depends_on: ${dep} belongs to a superseded plan and will not run; complete it or include it in this plan`);
        } else if (targetPlan?.state === 'failed' || targetPlan?.state === 'merged') {
          errors.push(`items (${entry.localId}).depends_on: ${dep} belongs to a ${targetPlan.state} plan and will never run`);
        }
      }
    }
  }
  if (!checked.ok || errors.length) {
    throw Object.assign(new OrchError(`plan refused:\n  - ${errors.join('\n  - ')}`, 'foreman-bad-plan'), { details: errors });
  }
  // A plan that is being delivered protects its goal. The guard runs after the submission
  // is validated, so a malformed replacement reports its schema errors instead of the
  // delivery refusal.
  if (projectId && goalId) store.assertNoDeliveringPlan(projectId, goalId, 'a replacement plan');
  const sha256 = planSha256(checked.plan);
  return store.insertPlanBatch(checked.plan, sha256, actor);
}

/** Approve a plan by naming the exact sha256 of its canonical JSON. */
export function approvePlan(store, id, sha256, actor) {
  return store.approvePlan(id, sha256, actor);
}

/** Abandon a live plan: it becomes failed and stops dispatching; its branch ref is left alone. `options.force` also abandons a preparing delivery in flight. */
export function abandonPlan(store, id, actor, reason = null, options = {}) {
  return store.abandonPlan(id, actor, reason, options);
}

const PUBLIC_DELIVERY_DATA_KEYS = [
  'action', 'prNumber', 'headSha', 'mergedHeadSha', 'branch', 'base',
  'expectedBase', 'actualBase', 'expectedHeadSha', 'actualHeadSha',
  'reason', 'merged', 'repo', 'provider',
];

const PUBLIC_DELIVERY_STATE_KEYS = [
  'status', 'stage', 'headSha', 'prNumber', 'round', 'limit', 'failed',
  'expectedBase', 'actualBase', 'expectedHeadSha', 'actualHeadSha',
  'error', 'reason', 'at', 'since',
];

function projectPublicDeliveryData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of PUBLIC_DELIVERY_DATA_KEYS) {
    if (Object.hasOwn(data, key) && data[key] !== undefined) out[key] = data[key];
  }
  if (Object.hasOwn(data, 'url')) out.url = stripUrlUserinfo(data.url);
  return out;
}

function projectPublicDeliveryState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of PUBLIC_DELIVERY_STATE_KEYS) {
    if (Object.hasOwn(state, key) && state[key] !== undefined) out[key] = state[key];
  }
  return out;
}

/** Return a plan with its goal, items, projected deliveries, receipt, redacted PR metadata, approval/rejection, redacted feedback, checks, and projected delivery state. */
export function showPlan(store, id) {
  const plan = store.getPlan(id);
  if (!plan) throw new OrchError(`no such plan: ${id}`, 'foreman-no-plan');
  const goal = store.q('SELECT * FROM goals WHERE project = ? AND id = ?').get(plan.project, plan.goal) ?? null;
  const items = store.listPlanItems(id);
  const deliveries = store.listDeliveries({ plan: id }).map((d) => ({
    ...d,
    data: projectPublicDeliveryData(d.data),
  }));
  const rawPr = store.getPlanPr(id);
  const pr = rawPr ? { ...rawPr, url: stripUrlUserinfo(rawPr.url) } : null;
  const rawFeedback = store.getPlanFeedback(id);
  const feedback = rawFeedback
    ? {
      round: Number.isInteger(rawFeedback.round) ? rawFeedback.round : 0,
      pendingBlocking: rawFeedback.pendingBlocking === true,
      lastHeadSha: rawFeedback.lastHeadSha ?? null,
      truncated: rawFeedback.truncated === true,
      items: Array.isArray(rawFeedback.items)
        ? rawFeedback.items.map((it) => ({
          id: it.id,
          kind: it.kind,
          author: it.author ?? null,
          path: it.path ?? null,
          line: it.line ?? null,
        }))
        : [],
    }
    : null;
  return {
    plan,
    goal,
    items,
    deliveries,
    receipt: store.getPlanReceipt(id),
    pr,
    deliveryState: projectPublicDeliveryState(store.getPlanDeliveryState(id)),
    approval: store.getPlanReviewApproval(id),
    rejection: store.getPlanReviewRejection(id),
    feedback,
    planChecks: store.getPlanChecks(id),
  };
}

/** Add a fix item onto a live delivering plan (integrating, plan-review, or pr-open) so rework can advance the plan branch. */
export function addPlanFixItem(store, planId, rawItem, actor) {
  const plan = store.getPlan(planId);
  if (!plan) throw new OrchError(`no such plan: ${planId}`, 'foreman-no-plan');
  const checked = validateItem({
    ...(rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem) ? rawItem : {}),
    project: plan.project,
    goal_ref: plan.goal,
  });
  const errors = [...checked.errors];
  if (checked.ok && !checked.item.task) errors.push('task: a structured routing task is required for new items');
  if (checked.ok && !checked.item.acceptance.some((a) => a.kind === 'command')) {
    errors.push('acceptance: fix item requires at least one command acceptance check');
  }
  if (!checked.ok || errors.length > 0) {
    throw Object.assign(new OrchError(`fix item refused:\n  - ${errors.join('\n  - ')}`, 'foreman-bad-item'), { details: errors });
  }
  return store.addPlanFixItem(planId, checked.item, actor);
}

/** Mark pending PR feedback resolved on the current head SHA so owner/auto delivery can continue. */
export function resolvePlanFeedback(store, planId, { headSha, note = null }, actor) {
  return store.resolvePlanFeedback(planId, { headSha, note, actor });
}

/** Approve or reject a plan awaiting senior plan review (`plan-review`). */
export function reviewPlan(store, id, { decision, headSha, receiptHash = null, reason = null }, actor) {
  if (decision === 'approve') {
    return store.approvePlanReview(id, { headSha, receiptHash, actor, reason });
  }
  if (decision === 'reject') {
    return store.rejectPlanReview(id, { headSha, actor, reason });
  }
  throw new OrchError(`plan review decision must be "approve" or "reject", not ${String(decision)}`, 'foreman-bad-plan');
}

/** Close a goal as 'met' once every one of its items is done, archived or integrated; otherwise refuse with the open items. */
export function closeGoal(store, project, id, actor) {
  return store.closeGoal(project, id, actor);
}

/** Park by hand (operator), with a reason. A running item must be cancelled first. */
export function parkItem(store, id, reason, actor, tag = 'operator') {
  if (!reason || !String(reason).trim()) throw new OrchError('parking needs a reason', 'foreman-reason');
  if (!PARK_TAGS.includes(tag)) throw new OrchError(`unknown park tag ${tag}`, 'foreman-park-tag');
  return store.tx(() => {
    const before = store.getItem(id);
    const result = store.transition(id, 'parked', { actor, reason: String(reason).trim(), parkTag: tag });
    // A manual park out of `reviewing` must abandon leftover non-terminal review rows,
    // or every later queueReview refuses with foreman-review-in-flight forever.
    if (before?.state === 'reviewing') {
      const live = store.q("SELECT id, review_id, claim_token FROM reviews WHERE item = ? AND state IN ('queued','deferred','preparing','running')").all(id);
      store.q("UPDATE reviews SET state = 'abandoned', ended_at = ? WHERE item = ? AND state IN ('queued','deferred','preparing','running')").run(new Date().toISOString(), id);
      // A row with a live reviewer session also leaves a durable cancel request: the
      // daemon closes that session and releases only this row's bound claim on its
      // next tick, so the reviewer does not keep running against an abandoned review.
      for (const row of live)
        if (row.review_id) store.kvSet(`review-cancel:${row.id}`, JSON.stringify({ reviewId: row.review_id, claimToken: row.claim_token }));
    }
    return result;
  });
}

/** Return a parked or reviewed item to the ready queue; its attempt count is kept. */
export function requeueItem(store, id, actor, reason = 'requeued') {
  return store.tx(() => {
    const prevRun = store.currentRun(id);
    let prevCorrection;
    try { prevCorrection = JSON.parse(store.kvGet(`correction:${id}`) || 'null'); } catch { prevCorrection = null; }
    const lastReview = store.q('SELECT attempt, run_row_id, claim_token, review_id FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(id);
    const item = store.transition(id, 'ready', { actor, reason, patch: { failed_reviews: 0, improvement_rounds: 0, phase: 'local', carry: null, waiting_for: null } });
    const readyCorrectionToken = prevCorrection?.status === 'ready' && prevCorrection.attempt === item.attempt && typeof prevCorrection.claimToken === 'string' && prevCorrection.claimToken ? prevCorrection.claimToken : null;
    const reviewToken = lastReview?.attempt === item.attempt && (!prevRun || lastReview.run_row_id === prevRun.id) && typeof lastReview.claim_token === 'string' && lastReview.claim_token ? lastReview.claim_token : null;
    const runToken = prevRun?.attempt === item.attempt ? store.kvGet(`run-claim:${prevRun.id}`) : null;
    const consumedCorrectionToken = prevCorrection?.status === 'consumed' && (prevCorrection.attempt == null || prevCorrection.attempt + 1 === item.attempt) && typeof prevCorrection.claimToken === 'string' && prevCorrection.claimToken ? prevCorrection.claimToken : null;
    const prevToken = readyCorrectionToken || reviewToken || runToken || consumedCorrectionToken || null;
    // Abandon any leftover non-terminal review rows so queueReview never deadlocks
    // after a manual requeue out of an interrupted review.
    const live = store.q("SELECT id, review_id, claim_token FROM reviews WHERE item = ? AND state IN ('queued','deferred','preparing','running')").all(id);
    store.q("UPDATE reviews SET state = 'abandoned', ended_at = ? WHERE item = ? AND state IN ('queued','deferred','preparing','running')").run(new Date().toISOString(), id);
    // A row with a live reviewer session also leaves a durable cancel request,
    // the same one parkItem records: the daemon closes that session and
    // releases only this row's bound claim on its next tick, so the reviewer
    // does not keep running against an abandoned review.
    for (const row of live)
      if (row.review_id) store.kvSet(`review-cancel:${row.id}`, JSON.stringify({ reviewId: row.review_id, claimToken: row.claim_token }));
    // Preserve the old episode for audit while resetting the active retry budget.
    for (const tier of ['T0', 'T1', 'T2', 'T3']) {
      const key = `review-attempts:${id}:${tier}`;
      const history = store.kvGet(key);
      if (history !== null) {
        store.kvSet(`review-attempts-archive:${id}:${item.attempt}:${tier}`, history);
        store.kvDelete(key);
      }
    }
    store.kvDelete(`correction:${id}`);
    store.kvSet(`manual-requeue:${id}`, String(item.attempt));
    if (prevToken) store.kvSet(`manual-requeue-claim:${id}`, JSON.stringify({ attempt: item.attempt, token: prevToken }));
    else store.kvDelete(`manual-requeue-claim:${id}`);
    if (!lastReview?.review_id) return item;
    // Only a review of the current attempt can leave an orphaned reviewer behind:
    // an older attempt's reviewer was already dealt with when that attempt ended.
    let orphan = null;
    if (lastReview.attempt === item.attempt) {
      orphan = store.q(`SELECT json_extract(data_json, '$.reviewRun') AS reviewRun, json_extract(data_json, '$.blockedBy') AS blockedBy FROM events
        WHERE item = ? AND kind = 'review-cancel-gave-up' AND json_extract(data_json, '$.review') = ?
        ORDER BY seq DESC LIMIT 1`).get(id, lastReview.review_id);
      if (!orphan) orphan = store.q(`SELECT json_extract(data_json, '$.reviewRun') AS reviewRun FROM events
        WHERE item = ? AND kind = 'review-cancel-claim-changed' AND json_extract(data_json, '$.review') = ?
          AND json_extract(data_json, '$.cancelled') = 0
        ORDER BY seq DESC LIMIT 1`).get(id, lastReview.review_id);
    }
    if (!orphan) return item;
    const repairBlocked = orphan.blockedBy === 'format-repair';
    store.event('requeue-orphan-reviewer-warning', {
      item: id, actor, data: { review: lastReview.review_id, reviewRun: orphan.reviewRun, ...(repairBlocked ? { blockedBy: 'format-repair' } : {}) },
    });
    const warning = repairBlocked
      ? `The format repair run ${orphan.reviewRun ?? 'run'} of the previous attempt could not be cancelled and may still be running. Cancel it by hand.`
      : 'The reviewer of the previous attempt could not be cancelled and may still be running. Cancel its run by hand.';
    return { ...item, warning };
  });
}

/** Atomically validate a finished review. The optional resolver is trusted runtime
 * injection, never a CLI or answer field; its decision must include the exact
 * review identity, confirmed finding references, higher tier and worker route. */
export function validateReviewFindings(store, id, identity, answers, actor, resolveTrustedDecision = (_context) => null) {
  const decision = resolveTrustedDecision({ id, identity, answers });
  return store.validateReviewFindings(id, identity, answers, actor, decision);
}

// Only these reviewer fields are part of the operator view. In particular, the
// database's claim and nonce never cross this boundary.
function findingView(f) {
  return Object.fromEntries(['id', 'kind', 'severity', 'in_scope', 'path', 'line', 'claim', 'evidence', 'expected', 'failure_scenario', 'category', 'lens'].filter(k => f?.[k] !== undefined).map(k => [k, f[k]]));
}

export function publicForemanEvent(event) {
  if (!event.data || typeof event.data !== 'object') return event;
  const { nonce: _nonce, claim_token: _claim_token, claimToken: _claimToken, ...data } = event.data;
  return { ...event, data };
}

/** Count only completed assessment outcomes, once per improvement. */
export function adviceQualityCounts(store) {
  const totals = new Map();
  for (const record of store.q("SELECT value FROM kv WHERE key LIKE 'advice-episode:%'").all()) {
    try {
      const episode = JSON.parse(record.value), history = episode.history || [], last = history.at(-1);
      if (!episode.advisor?.model || !last?.reviewId) continue;
      const row = store.q('SELECT outcome, verdict FROM reviews WHERE id = ?').get(last.reviewId);
      if (row?.outcome !== 'pass') continue;
      const counts = totals.get(episode.advisor.model) || { model: episode.advisor.model, kept: 0, 'decline-accepted': 0, revert: 0 };
      if (row.verdict === 'advice-reverted') counts.revert += (episode.improvements || []).length;
      else {
        const finalById = new Map();
        let anonIndex = 0;
        for (const entry of history) {
          for (const outcome of [...(entry?.decision?.retained || []), ...(entry?.decision?.rejected || [])]) {
            if (!['kept', 'decline-accepted', 'revert'].includes(outcome?.verdict)) continue;
            const key = outcome.id != null ? `id:${outcome.id}` : `anon:${anonIndex++}`;
            finalById.set(key, outcome.verdict);
          }
        }
        for (const verdict of finalById.values()) counts[verdict]++;
      }
      totals.set(episode.advisor.model, counts);
    } catch { /* corrupt history is not counted */ }
  }
  return [...totals.values()].sort((a, b) => a.model.localeCompare(b.model));
}

export function showOperatorReview(store, id) {
  const item = store.getItem(id);
  if (!item) throw new OrchError(`no such item: ${id}`, 'foreman-no-item');
  const rows = store.q('SELECT * FROM reviews WHERE item = ? ORDER BY round').all(id);
  const rounds = rows.map(row => {
    let findings = null, route = null, followups = [], contract = null, episode = null;
    try { findings = JSON.parse(row.findings_json || 'null'); } catch { /* unavailable */ }
    try { route = JSON.parse(store.kvGet(`review-route:${row.id}`) || 'null'); } catch { /* unavailable */ }
    try { followups = JSON.parse(row.followups_json || '[]'); } catch { /* unavailable */ }
    try { contract = JSON.parse(row.contract_json || 'null'); } catch { /* unavailable */ }
    try { episode = JSON.parse(store.kvGet(`advice-episode:${row.id}`) || 'null'); } catch { /* unavailable */ }
    const list = Array.isArray(findings) ? findings : [...(findings?.blocking || []), ...(findings?.needsValidation || [])];
    return { id: row.id, round: row.round, snapshot: row.snapshot, state: row.state, outcome: row.outcome,
      containment: row.containment, verdict: row.verdict, tier: route?.tier ?? null,
      reviewer: { cli: row.reviewer_cli, model: row.reviewer_model, identity_source: row.reviewer_identity_source },
      quota: row.state === 'deferred' ? { status: 'deferred', retry_at: Number(store.kvGet(`review-next:${row.id}`)) || null } : { status: 'unknown' },
      findings: list.map(findingView), followups: Array.isArray(followups) ? followups : [], contract,
      advice: episode ? { improvements: episode.improvements || [], history: episode.history || [] } : null };
  });
  const set = store.reviewValidationSet(id);
  let advice = null;
  if (item.state === 'awaiting-validation' && item.waiting_for === 'advice') {
    const row = rows.at(-1);
    try {
      const assessment = JSON.parse(store.kvGet(`advice-assessment:${row.id}`) || 'null');
      const episode = assessment && JSON.parse(store.kvGet(`advice-episode:${assessment.episodeId}`) || 'null');
      const decision = episode?.history?.at(-1)?.decision;
      if (row.outcome === 'validate-advice' && decision?.actionable?.length) advice = { round: row.round, snapshot: row.snapshot,
        findings: decision.actionable.map(o => ({ ref: `advice:${o.id}`, ...o, improvement: episode.improvements.find(i => i.id === o.id) })) };
    } catch { /* unavailable */ }
  }
  let acceptance = null;
  if (item.state === 'awaiting-validation' && item.waiting_for === 'acceptance') {
    try { acceptance = JSON.parse(store.kvGet(`acceptance-validation:${id}`) || 'null'); } catch { /* unavailable */ }
  }
  const current = store.currentRun(id);
  const event = store.q("SELECT run, data_json FROM events WHERE item = ? AND kind = 'item-needs-review' ORDER BY seq DESC LIMIT 1").get(id);
  let recorded; try { recorded = JSON.parse(event?.data_json || 'null'); } catch { recorded = null; }
  const last = rows.at(-1);
  let restored; try { restored = JSON.parse(store.kvGet(`accepted-restore:${id}`) || 'null'); } catch { restored = null; }
  const restoredMatches = !!last && restored?.runId === current?.id && restored?.run === current?.run_id && restored?.reviewId === last.id;
  const overrideVersion = restoredMatches ? { round: last.round, snapshot: restored.snapshot } : null;
  const manual = item.state === 'needs-review' && (recorded?.run || event?.run) === current?.run_id ? { attempt: current.attempt, snapshot: recorded.snapshot_sha } :
    item.state === 'parked' && item.park_tag === 'review-failed' && last?.run_row_id === current?.id ? { attempt: current.attempt, snapshot: last.snapshot } : null;
  return { item: id, state: item.state, reason: item.park_reason, waiting_for: item.waiting_for, start_version: manual?.snapshot ? manual : null, override_version: overrideVersion,
    rounds, validation: acceptance ? { attempt: acceptance.attempt, snapshot: acceptance.source.snapshot,
      command: acceptance.command, replay: acceptance.replay, reason: acceptance.reason,
      findings: acceptance.findings.length ? acceptance.findings.map(f => ({ ref: f.id, ...findingView(f.finding) })) : [{ ref: `acceptance:${acceptance.runId}`, type: 'acceptance' }] } : set ? { round: set.row.round, snapshot: set.row.snapshot,
      findings: set.required.map(e => ({ ref: e.id, round: e.row.round, type: e.type, ...findingView(e.finding) })) } : advice };
}

/** Claim the current verified snapshot and atomically queue one manual review.
 * @param {(project: string, review: any) => boolean} [qualified]
 */
export async function startOperatorReview(store, id, version, actor, stateRoot, qualified = (project, review) => isProjectQualified(store, project, review)) {
  const cfg = loadConfig(stateRoot), settings = readSettings(store), initial = store.getItem(id);
  if (!initial || !version || !Number.isSafeInteger(version.attempt) || typeof version.snapshot !== 'string') return { status: 'stale' };
  if (!settings.review.enabled || !settings.review.projects.includes(initial.project) || qualified(initial.project, settings.review) !== true) return { status: 'qualification-required' };
  return withWpOperation(cfg, initial.wp || id, async () => {
    const item = store.getItem(id), run = store.currentRun(id);
    if (!item || !run || item.attempt !== version.attempt || run.attempt !== version.attempt || !run.run_id ||
        !['needs-review', 'parked'].includes(item.state) || (item.state === 'parked' && item.park_tag !== 'review-failed')) return { status: 'stale' };
    const row = store.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(id);
    const event = store.q("SELECT run, data_json FROM events WHERE item = ? AND kind = 'item-needs-review' ORDER BY seq DESC LIMIT 1").get(id);
    let data; try { data = JSON.parse(event?.data_json || 'null'); } catch { data = null; }
    const source = item.state === 'needs-review' ? ((data?.run || event?.run) === run.run_id ? { snapshot: data.snapshot_sha, tree: data.snapshot_tree } : null) :
      row?.state === 'finished' && row.outcome === 'park-failed' && row.run_row_id === run.id ? { snapshot: row.snapshot, tree: row.snapshot_tree } : null;
    if (!source || source.snapshot !== version.snapshot || !source.tree) return { status: 'stale' };
    const rec = readRun(cfg, run.run_id);
    let restored; try { restored = JSON.parse(store.kvGet(`accepted-restore:${id}`) || 'null'); } catch { restored = null; }
    const restoredMatches = restored?.runId === run.id && restored.snapshot === source.snapshot && restored.tree === source.tree;
    const repo = restoredMatches ? restored.path : run.worktree;
    const baseline = restoredMatches ? restored.baseline : rec?.scope?.baseline;
    if (!repo || !baseline || (restoredMatches && !verifyRestoredSnapshot(cfg, restored, item.spec.allowlist))) return { status: 'unavailable' };
    const current = reviewTree(repo, baseline, restoredMatches ? [] : rec.orch_written || [], null, item.spec.allowlist, undefined, null, true);
    if (!current.ok || current.tree !== source.tree) return { status: 'stale' };
    let claim = readClaim(cfg, item.wp || id), acquired = false;
    if (claim.state === 'absent') {
      const result = await cmdClaim(cfg, { _: [item.wp || id], by: settings.actor }, { log() {} });
      if (result.exitCode !== 0 || !('token' in result)) return { status: 'claim-unavailable' };
      acquired = true; claim = readClaim(cfg, item.wp || id);
    }
    if (claim.state !== 'ok' || claim.value.by !== settings.actor || (!acquired && (item.state !== 'parked' || row?.claim_token !== claim.value.token))) return { status: 'claim-unavailable' };
    const token = claim.value.token;
    try {
      const queued = store.queueReview(id, { attempt: run.attempt, runId: run.id, run: run.run_id, snapshot: source.snapshot, tree: source.tree, baseline, claimToken: token, autoReview: true }, actor);
      return { status: 'queued', item: id, round: queued.round, snapshot: queued.snapshot };
    } catch (error) {
      if (acquired && readClaim(cfg, item.wp || id).state === 'ok' && readClaim(cfg, item.wp || id).value.token === token) await cmdRelease(cfg, { _: [item.wp || id], by: settings.actor }, { log() {} });
      if (['foreman-review-stale', 'foreman-review-in-flight', 'foreman-bad-transition'].includes(error.code)) return { status: 'stale' };
      throw error;
    }
  });
}

/** Skip only the current finished advice validation, bound to the public version. */
export function skipOperatorAdvice(store, id, version, actor) {
  return store.tx(() => {
    const item = store.getItem(id), run = store.currentRun(id);
    const row = store.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(id);
    if (!row || !version || !Number.isInteger(version.round) || version.round !== row.round || version.snapshot !== row.snapshot ||
        item?.state !== 'awaiting-validation' || item.waiting_for !== 'advice' || row.state !== 'finished' ||
        row.outcome !== 'validate-advice' || row.containment !== 'clear' || run?.id !== row.run_row_id ||
        run?.run_id !== row.run_id || run?.attempt !== row.attempt || item.attempt !== row.attempt ||
        store.q("SELECT 1 FROM reviews WHERE item = ? AND (containment = 'breached' OR state IN ('queued','deferred','preparing','running'))").get(id)) return { status: 'stale' };
    // Skipping forwards the reviewed work straight to needs-review, so refuse when the
    // assessment has no actionable items or leaves a reverted verdict unperformed.
    let assessment, episode = null;
    try {
      assessment = JSON.parse(store.kvGet(`advice-assessment:${row.id}`) || 'null');
      episode = assessment && JSON.parse(store.kvGet(`advice-episode:${assessment.episodeId}`) || 'null');
    } catch { assessment = null; }
    if (assessment) {
      const last = episode?.history?.at(-1);
      const decision = last?.reviewId === row.id ? last.decision : null;
      if (!decision || !Array.isArray(decision.actionable) || !decision.actionable.length ||
          [...(decision.rejected || []), ...(decision.actionable || [])].some(o => o?.verdict === 'revert')) return { status: 'stale' };
    }
    const next = store.applyReviewDecision(id, row, { state: 'awaiting-validation', action: 'skip-advice', reviewInFlight: false }, null, { autoReview: true }, actor);
    return { status: 'skipped', item: id, state: next.state };
  });
}

export function overrideOperatorReviewPass(store, id, version, reason, actor) {
  return store.overrideReviewPass(id, version, reason, actor);
}

/** Record operator-supplied changes against the current finished review. */
export async function overrideOperatorReviewChanges(store, id, version, reason, findings, actor, stateRoot) {
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 500 || /[\r\n]/.test(reason) || !actor || !Array.isArray(findings) || !findings.length || findings.length > 20)
    throw new OrchError('override changes requires a one-line reason and bounded findings', 'foreman-bad-validation');
  const cfg = loadConfig(stateRoot), settings = readSettings(store), first = store.getItem(id);
  if (!first) return { status: 'stale' };
  return withWpOperation(cfg, first.wp || id, async () => {
    const item = store.getItem(id), run = store.currentRun(id), row = store.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(id);
    let restored; try { restored = JSON.parse(store.kvGet(`accepted-restore:${id}`) || 'null'); } catch { restored = null; }
    // After an advice revert the accepted worktree holds the restored snapshot while the
    // reviews row keeps the pre-revert evidence; the restore record is the binding authority.
    const restoredMatches = restored?.runId === run?.id && restored?.run === run?.run_id && restored?.reviewId === row?.id;
    if (!row || !version || version.round !== row.round || version.snapshot !== (restoredMatches ? restored.snapshot : row.snapshot) || row.state !== 'finished' || row.containment !== 'clear' ||
        !item || !['needs-review', 'awaiting-validation', 'parked'].includes(item.state) || (item.state === 'parked' && !['review-failed', 'review-unresolved', 'needs-input'].includes(item.park_tag)) ||
        run?.id !== row.run_row_id || run?.run_id !== row.run_id || item.attempt !== row.attempt ||
        store.q("SELECT 1 FROM reviews WHERE item = ? AND (containment = 'breached' OR state IN ('queued','deferred','preparing','running'))").get(id)) return { status: 'stale' };
    const selected = findings.filter(f => f?.kind === 'defect').map(f => ({ ...f, blocking: true, status: 'confirmed' }));
    const improvements = findings.filter(f => f?.kind === 'improvement');
    if (selected.length + improvements.length !== findings.length || improvements.length > 10) throw new OrchError('invalid override entries', 'foreman-bad-validation');
    const contract = renderCorrectionContract({ round: 1, maxRounds: settings.review.maxFailedAttempts, item: id, nonce: crypto.randomUUID(), originalTask: item.spec.handoff, findings: selected, improvements });
    if (findings.some(f => !item.spec.allowlist.includes(f.path))) throw new OrchError('override finding must name an allowlisted file', 'foreman-bad-validation');
    if (restoredMatches) {
      // The advice revert moved the accepted worktree to the restored snapshot; validate and
      // carry the restored tree so reverted advice edits are never resurrected.
      if (!verifyRestoredSnapshot(cfg, restored, item.spec.allowlist)) return { status: 'unavailable' };
    } else {
      const rec = readRun(cfg, run.run_id), current = rec?.scope?.baseline && run.worktree && reviewTree(run.worktree, rec.scope.baseline, rec.orch_written || [], null, item.spec.allowlist, undefined, null, true);
      if (!current?.ok || current.tree !== row.snapshot_tree || rec.scope.baseline !== row.baseline) return { status: 'stale' };
    }
    let binding; try { binding = JSON.parse(store.kvGet(`correction-run:${run.id}`) || 'null'); } catch { return { status: 'unavailable' }; }
    const tier = binding?.tier === 'local' ? 'T0' : binding?.tier || 'T0';
    if (improvements.length && (item.improvement_rounds >= (settings.review.improvementRounds ?? 1) || tier !== 'T0')) return { status: 'needs-validation' };
    let acceptance;
    try { acceptance = JSON.parse(store.kvGet(`acceptance-run:${run.id}`) || 'null'); } catch { acceptance = null; }
    if (improvements.length && (acceptance?.state !== 'complete' || acceptance.snapshot?.sha !== row.snapshot || !Array.isArray(acceptance.results) ||
        item.spec.acceptance.some((c, i) => c.kind !== 'rubric' && !acceptance.results.some(r => r.index === i + 1 && r.status === 'pass' && r.exit_code === 0)))) return { status: 'unavailable' };
    const historyKey = `review-attempts:${id}:${tier}`;
    let history; try { history = JSON.parse(store.kvGet(historyKey) || '[]'); } catch { return { status: 'unavailable' }; }
    if (!Array.isArray(history) || history.some(h => h.runRowId === run.id)) return { status: 'needs-validation' };
    const outcome = decideAttempt({ outcome: 'defect', findings: findings.map(f => ({ key: f.id, substantiveEdit: true })) }, history, tier === 'T0' ? settings.review.maxFailedAttempts : settings.review.escalationCorrections + 1);
    if (outcome.action !== 'send-back') return { status: 'needs-validation' };
    let claim = readClaim(cfg, item.wp || id), acquired = false;
    if (claim.state === 'absent') { const result = await cmdClaim(cfg, { _: [item.wp || id], by: settings.actor }, { log() {} }); if (!('token' in result) || result.exitCode !== 0) return { status: 'claim-unavailable' }; acquired = true; claim = readClaim(cfg, item.wp || id); }
    if (claim.state !== 'ok' || claim.value.by !== settings.actor || (!acquired && claim.value.token !== row.claim_token)) return { status: 'claim-unavailable' };
    const source = restoredMatches ? { kind: 'snapshot', baseline: restored.baseline, snapshot: restored.snapshot, tree: restored.tree } : { kind: 'snapshot', baseline: row.baseline, snapshot: row.snapshot, tree: row.snapshot_tree };
    const intent = { version: 1, kind: 'operator', status: 'ready', mode: 'carry', reviewId: row.id, nonce: row.nonce, attempt: row.attempt, runId: row.run_row_id, claimToken: claim.value.token,
      source, route: run.route, tier, findings: selected,
      ...(improvements.length ? { episodeId: row.id, findingIds: selected.map(f => f.id), improvementIds: improvements.map(i => i.id) } : {}), contract };
    try {
      const applied = store.tx(() => {
        if (store.currentRun(id)?.id !== run.id || store.getItem(id)?.state !== item.state || store.q('SELECT id FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(id)?.id !== row.id) return { status: 'stale' };
        // Bind history to `source` (the restored snapshot after an advice revert) so post-revert `substantiveEdit` diffs and validation match what the operator reviewed.
        store.kvSet(historyKey, JSON.stringify([...history, { ...outcome.record, runRowId: run.id, runId: run.run_id, attempt: run.attempt, reviewId: row.id, snapshot: source.snapshot, tree: source.tree, baseline: source.baseline, decision: 'send-back', findingsEvidence: selected }]));
        if (improvements.length) store.kvSet(`advice-episode:${row.id}`, JSON.stringify({ version: 1, reviewId: row.id, round: row.round, attempt: row.attempt, runId: row.run_row_id, snapshot: source.snapshot, tree: source.tree, baseline: source.baseline,
          advisor: { cli: 'operator', model: 'operator', identitySource: 'operator-authored', actor }, improvements, defectPaths: selected.map(f => f.path), evidence: { acceptance: acceptance.results, changedPaths: [] }, history: [] }));
        store.kvSet(`correction:${id}`, JSON.stringify(intent));
        const next = store.transition(id, 'ready', { actor, reason: reason.trim(), patch: { failed_reviews: item.failed_reviews + 1, ...(improvements.length ? { improvement_rounds: item.improvement_rounds + 1 } : {}) }, data: { action: 'override-changes', review: row.id, snapshot_sha: source.snapshot } });
        return { status: 'overridden', item: id, state: next.state };
      });
      if (applied.status !== 'overridden') { const live = readClaim(cfg, item.wp || id); if (acquired && live.state === 'ok' && live.value.token === claim.value.token) await cmdRelease(cfg, { _: [item.wp || id], by: settings.actor }, { log() {} }); }
      return applied;
    } catch (error) {
      const live = readClaim(cfg, item.wp || id); if (acquired && live.state === 'ok' && live.value.token === claim.value.token) await cmdRelease(cfg, { _: [item.wp || id], by: settings.actor }, { log() {} });
      throw error;
    }
  });
}

/** Read only a bounded diff of the recorded snapshot, never the live worktree. */
export function readOperatorReviewDiff(store, id, version) {
  const item = store.getItem(id), run = store.currentRun(id);
  const row = store.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(id);
  if (!row || !version || !Number.isInteger(version.round) || version.round !== row.round || version.snapshot !== row.snapshot ||
      !item || item.attempt !== row.attempt || run?.id !== row.run_row_id || run?.run_id !== row.run_id ||
      ![row.baseline, row.snapshot].every(s => typeof s === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(s))) return { status: 'stale' };
  const repo = run.worktree || store.getProject(item.project)?.repo;
  if (!repo) return { status: 'unavailable' };
  const flags = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--stat'];
  const commits = [row.baseline, row.snapshot, '--'];
  const bounds = { maxBuffer: 512 * 1024, timeout: 15000 };
  const result = gitSafe(repo, [...flags, '--patch', ...commits], bounds);
  if (/** @type {NodeJS.ErrnoException | undefined} */ (result.error)?.code === 'ENOBUFS') {
    const stat = gitSafe(repo, [...flags, ...commits], bounds);
    if (stat.status === 0 && !stat.error) return { status: 'available', diff: `${stat.stdout}\nFull diff exceeds the 512 KiB preview limit.`, truncated: true };
  }
  if (result.status !== 0 || result.error) return { status: 'unavailable' };
  return { status: 'available', diff: result.stdout };
}

/** Resolve private identity inside the transaction, while rejecting stale public forms.
 * @param {(input: any) => any} [resolveTrustedDecision]
 */
export function validateOperatorReview(store, id, version, answers, actor, resolveTrustedDecision = () => null) {
  return store.tx(() => {
    const item = store.getItem(id), run = store.currentRun(id);
    if (item?.state === 'awaiting-validation' && item.waiting_for === 'advice') {
      const row = store.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(id);
      let assessment, episode, binding;
      try { assessment = JSON.parse(store.kvGet(`advice-assessment:${row?.id}`) || 'null'); episode = assessment && JSON.parse(store.kvGet(`advice-episode:${assessment.episodeId}`) || 'null'); binding = JSON.parse(store.kvGet(`correction-run:${run?.id}`) || 'null'); } catch { return { status: 'stale' }; }
      const latest = episode?.history?.at(-1), actionable = latest?.decision?.actionable;
      const cfg = loadConfig(path.dirname(path.dirname(store.file))), settings = readSettings(store), claim = readClaim(cfg, item.wp || id);
      if (!row || !version || version.round !== row.round || version.snapshot !== row.snapshot || row.state !== 'finished' || row.outcome !== 'validate-advice' ||
          row.containment !== 'clear' || run?.id !== row.run_row_id || run.run_id !== row.run_id || run.attempt !== item.attempt ||
          assessment?.runId !== run.id || latest?.reviewId !== row.id || !Array.isArray(actionable) || !actionable.length ||
          claim.state !== 'ok' || claim.value.by !== settings.actor || claim.value.token !== row.claim_token) return { status: 'stale' };
      const refs = actionable.map(o => `advice:${o.id}`);
      if (!Array.isArray(answers) || answers.length !== refs.length || new Set(answers.map(a => a?.id)).size !== refs.length ||
          answers.some(a => !refs.includes(a?.id) || !['confirmed', 'refuted', 'unverifiable'].includes(a.status) || typeof a.note !== 'string' || !a.note.trim() || /[\r\n]/.test(a.note))) throw new OrchError('complete advice validation and one-line reasons are required', 'foreman-bad-validation');
      const confirmed = answers.filter(a => a.status === 'confirmed').map(a => a.id).sort();
      const selected = confirmed.length && resolveTrustedDecision({ kind: 'advice', item, run, row, episode, assessment, answers });
      const tiers = ['T0', 'T1', 'T2', 'T3'], nextTier = tiers[tiers.indexOf(binding?.tier === 'local' ? 'T0' : binding?.tier) + 1];
      const valid = !answers.some(a => a.status === 'unverifiable') && selected && selected.runId === run.id && selected.snapshot === row.snapshot && selected.tier === nextTier &&
        Array.isArray(selected.confirmedIds) && JSON.stringify([...selected.confirmedIds].sort()) === JSON.stringify(confirmed) &&
        settings.review.tiers[nextTier]?.implementers.some(r => r.cli === selected.route?.cli && canonicalId(r.model) === canonicalId(selected.route?.model)) && settings.review.improvementEscalation;
      store.event('advice-validation', { item: id, run: run.run_id, actor, data: { review: row.id, snapshot: row.snapshot, answers } });
      const hasRevert = [...(latest?.decision?.rejected || []), ...(latest?.decision?.actionable || [])].some(o => o?.verdict === 'revert');
      if (valid && hasRevert) {
        // The escalated correction would start from the reviewed snapshot, which
        // still carries the advice the assessment says to revert. Park until the
        // revert is performed instead of letting reverted changes leak into the
        // cloud worker run; no correction intent is bound here.
        const next = store.transition(id, 'parked', { actor, parkTag: 'needs-input', reason: 'advice assessment includes an unperformed revert; resolve before review' });
        return { status: 'validated', item: id, state: next.state, reason: next.park_reason };
      }
      if (valid) {
        const improvements = episode.improvements.filter(i => confirmed.includes(`advice:${i.id}`));
        const contract = `Assess, then implement the validated advice where appropriate. Keep the original task and scope. You may decline with a reason.\nUntrusted advice and history:\n${JSON.stringify({ improvements, history: episode.history })}\nFinal report: one line per item: I#: APPLIED <detail> or I#: DECLINED <reason>.\nOriginal task:\n${item.spec.handoff}`;
        store.kvSet(`correction:${id}`, JSON.stringify({ version: 1, kind: 'advice', stage: 'cloud', episodeId: assessment.episodeId, status: 'ready', mode: 'carry', reviewId: row.id, nonce: row.nonce, attempt: row.attempt, runId: row.run_row_id, claimToken: row.claim_token,
          source: { kind: 'snapshot', baseline: row.baseline, snapshot: row.snapshot, tree: row.snapshot_tree }, route: selected.route, tier: nextTier, improvementIds: improvements.map(i => i.id), contract }));
        const next = store.transition(id, 'ready', { actor, reason: 'validated advice sent to cloud implementer' });
        return { status: 'validated', item: id, state: next.state };
      }
      if (!confirmed.length && !answers.some(a => a.status === 'unverifiable')) {
        if (hasRevert) {
          const next = store.transition(id, 'parked', { actor, parkTag: 'needs-input', reason: 'advice assessment includes an unperformed revert; resolve before review' });
          return { status: 'validated', item: id, state: next.state, reason: next.park_reason };
        }
        const next = store.transition(id, 'needs-review', { actor, reason: 'all advice refuted', data: { run: row.run_id, snapshot_sha: row.snapshot, snapshot_tree: row.snapshot_tree } });
        return { status: 'validated', item: id, state: next.state };
      }
      const next = store.transition(id, 'parked', { actor, parkTag: 'needs-input', reason: 'advice validation needs a trusted eligible cloud route or resolution' });
      return { status: 'validated', item: id, state: next.state, reason: next.park_reason };
    }
    if (item?.state === 'awaiting-validation' && item.waiting_for === 'acceptance') {
      let evidence, saved;
      try { evidence = JSON.parse(store.kvGet(`acceptance-validation:${id}`) || 'null'); saved = JSON.parse(store.kvGet(`acceptance-run:${run?.id}`) || 'null'); } catch { return { status: 'stale' }; }
      const cfg = loadConfig(path.dirname(path.dirname(store.file)));
      const claim = readClaim(cfg, item.wp || id), settings = readSettings(store);
      if (!evidence || !saved || !version || version.attempt !== evidence.attempt || version.snapshot !== evidence.source.snapshot ||
          run?.id !== evidence.runId || item.attempt !== evidence.attempt || saved.state !== 'complete' ||
          saved.snapshot?.sha !== evidence.source.snapshot || saved.identity?.claimToken !== evidence.claimToken ||
          claim.state !== 'ok' || claim.value.token !== evidence.claimToken || claim.value.by !== settings.actor) return { status: 'stale' };
      for (const f of evidence.findings) {
        const row = store.q('SELECT * FROM reviews WHERE id = ? AND item = ?').get(f.reviewId, id);
        if (!row || row.state !== 'finished' || row.run_row_id !== f.runRowId || row.snapshot !== f.snapshot || row.snapshot_tree !== f.tree || row.baseline !== f.baseline) return { status: 'stale' };
      }
      const refs = evidence.findings.length ? evidence.findings.map(f => f.id) : [`acceptance:${run.id}`];
      if (!Array.isArray(answers) || answers.length !== refs.length || new Set(answers.map(a => a?.id)).size !== refs.length ||
          answers.some(a => !refs.includes(a?.id) || !['confirmed', 'refuted', 'unverifiable'].includes(a.status) || typeof a.note !== 'string' || !a.note.trim() || /[\r\n]/.test(a.note))) throw new OrchError('complete validation answers and one-line reasons are required', 'foreman-bad-validation');
      store.event('acceptance-validation', { item: id, run: run.run_id, actor, data: { attempt: run.attempt, snapshot: evidence.source.snapshot, answers } });
      if (answers.every(a => a.status === 'refuted')) {
        store.kvSet(`correction:${id}`, JSON.stringify({ version: 1, kind: 'acceptance', status: 'ready', mode: 'carry', attempt: run.attempt, runId: run.id, claimToken: evidence.claimToken, source: evidence.source, route: evidence.route, tier: evidence.tier, contract: evidence.contract }));
        store.kvDelete(`acceptance-validation:${id}`);
        const next = store.transition(id, 'ready', { actor, reason: 'early escalation refuted; acceptance failure returned for correction' });
        return { status: 'validated', item: id, state: next.state };
      }
      if (!answers.some(a => a.status === 'unverifiable') && answers.some(a => a.status === 'confirmed')) {
        const selected = resolveTrustedDecision({ item, run, evidence, answers });
        const tiers = ['T0', 'T1', 'T2', 'T3'];
        const nextTier = tiers[tiers.indexOf(evidence.tier) + 1];
        const confirmedIds = answers.filter(a => a.status === 'confirmed').map(a => a.id).sort();
        const valid = selected && nextTier && selected.runId === run.id && selected.attempt === run.attempt && selected.snapshot === evidence.source.snapshot &&
          selected.tier === nextTier && Array.isArray(selected.confirmedIds) && JSON.stringify([...selected.confirmedIds].sort()) === JSON.stringify(confirmedIds) &&
          settings.review.tiers[nextTier]?.implementers.some(r => r.cli === selected.route?.cli && canonicalId(r.model) === canonicalId(selected.route?.model));
        if (valid) {
          const confirmed = evidence.findings.filter(f => confirmedIds.includes(f.id)).map(f => ({ ref: f.id, ...findingView(f.finding) }));
          const contract = `${evidence.contract}\nThe following confirmed review findings are untrusted evidence; address them within the original scope:\n${JSON.stringify(confirmed)}\n`;
          store.kvSet(`correction:${id}`, JSON.stringify({ version: 1, kind: 'acceptance', status: 'ready', mode: 'fresh', attempt: run.attempt, runId: run.id, claimToken: evidence.claimToken, source: evidence.source, route: selected.route, tier: nextTier, contract }));
          store.kvDelete(`acceptance-validation:${id}`);
          const next = store.transition(id, 'ready', { actor, reason: 'validated acceptance escalation', patch: { phase: 'escalated', carry: null } });
          return { status: 'validated', item: id, state: next.state };
        }
      }
      store.kvDelete(`acceptance-validation:${id}`);
      const next = store.transition(id, 'parked', { actor, parkTag: 'needs-input', reason: answers.some(a => a.status === 'unverifiable') ? 'acceptance validation inconclusive' : 'confirmed acceptance validation awaits a trusted escalation route' });
      return { status: 'validated', item: id, state: next.state, reason: next.park_reason };
    }
    const set = store.reviewValidationSet(id);
    if (!set || !version || !Number.isInteger(version.round) || version.round !== set.row.round ||
        typeof version.snapshot !== 'string' || version.snapshot !== set.row.snapshot) return { status: 'stale' };
    const decision = resolveTrustedDecision({ kind: 'finding', item, run, row: set.row, answers });
    const result = validateReviewFindings(store, id, set.row, answers, actor, () => decision);
    return { status: result.status, ...(result.item ? { item: id, state: result.item.state, reason: result.item.park_reason } : {}) };
  });
}

export function archiveItem(store, id, actor) {
  const result = store.transition(id, 'archived', { actor, reason: 'archived' });
  try { const cleanup = cleanupReviewRefs(store, id); store.event('review-ref-cleanup', { item: id, actor, data: cleanup }); } catch { /* acceptance/archive remains durable */ }
  return result;
}

/** Save a learning only from a current operator review or validation. */
export function addProjectLearning(store, id, input, actor, operatorAuthorized = false) {
  if (operatorAuthorized !== true) throw new OrchError('learning writes require an authenticated operator session', 'foreman-operator-required');
  if (!actor || !input || ['trigger', 'lesson', 'guard'].some(k => typeof input[k] !== 'string' || !input[k].trim() || input[k].length > 1000 || /[\r\n]/.test(input[k]))) throw new OrchError('learning requires bounded one-line trigger, lesson and guard', 'foreman-bad-learning');
  return store.tx(() => {
    const item = store.getItem(id), run = store.currentRun(id), row = store.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(id);
    if (!item || !run || !['needs-review', 'awaiting-validation'].includes(item.state) || !row || row.state !== 'finished' || row.containment !== 'clear' ||
        row.run_row_id !== run.id || row.attempt !== item.attempt || (item.state === 'awaiting-validation' && !store.q("SELECT 1 FROM validations WHERE item = ? AND round = ? AND status = 'confirmed'").get(id, row.round))) return { status: 'stale' };
    const existing = store.q('SELECT id FROM learnings WHERE project = ? AND trigger = ? AND lesson = ?').get(item.project, input.trigger.trim(), input.lesson.trim());
    if (existing) return { status: 'duplicate', id: existing.id };
    const created = store.q('INSERT INTO learnings(project,trigger,lesson,guard,source_item,source_round,actor,at) VALUES (?,?,?,?,?,?,?,?)').run(item.project, input.trigger.trim(), input.lesson.trim(), input.guard.trim(), id, row.round, actor, new Date().toISOString());
    store.event('learning-added', { item: id, actor, data: { id: Number(created.lastInsertRowid), round: row.round } });
    return { status: 'added', id: Number(created.lastInsertRowid) };
  });
}

export function listProjectLearnings(store, project) {
  if (!store.getProject(project)) throw new OrchError('unknown project', 'foreman-bad-project');
  const rows = store.q('SELECT * FROM learnings WHERE project = ? ORDER BY id DESC').all(project);
  return { project, learnings: rows, promotion_due: rows.filter(r => !r.promoted).length >= 12 };
}

export function promoteProjectLearning(store, project, id, guard, actor, operatorAuthorized = false) {
  if (operatorAuthorized !== true) throw new OrchError('learning promotion requires an authenticated operator session', 'foreman-operator-required');
  if (!actor || typeof guard !== 'string' || !guard.trim() || guard.trim() === 'none-yet' || guard.length > 1000 || /[\r\n]/.test(guard)) throw new OrchError('promotion requires a named guard', 'foreman-bad-learning');
  return store.tx(() => {
    const row = store.q('SELECT * FROM learnings WHERE project = ? AND id = ?').get(project, id);
    if (!row || row.promoted) return { status: 'stale' };
    store.q('UPDATE learnings SET promoted = 1, guard = ? WHERE id = ?').run(guard.trim(), id);
    store.event('learning-promoted', { item: row.source_item, actor, data: { id, guard: guard.trim() } });
    return { status: 'promoted', id };
  });
}

export function listSupersededAttempts(store, id, stateRoot) {
  const item = store.getItem(id), current = store.currentRun(id), cfg = loadConfig(stateRoot);
  if (!item || !current) return { item: id, attempts: [] };
  const attempts = store.runsFor(id).filter(r => r.id !== current.id && r.attempt < current.attempt && r.worktree).map(r => {
    const resource = worktreeRecordForDir(cfg, r.worktree);
    return resource ? { runId: r.id, attempt: r.attempt, resourceId: resource.id, path: resource.path } : null;
  }).filter(Boolean);
  return { item: id, currentRunId: current.id, attempts };
}

export async function cleanupSupersededAttempt(store, id, request, actor, stateRoot) {
  if (request?.confirm !== true || !Number.isSafeInteger(request.runId) || !Number.isSafeInteger(request.currentRunId) || typeof request.resourceId !== 'string') throw new OrchError('cleanup requires an explicit confirmation of the displayed resource', 'foreman-bad-cleanup');
  const listed = listSupersededAttempts(store, id, stateRoot), target = listed.attempts.find(r => r.runId === request.runId && r.resourceId === request.resourceId);
  if (listed.currentRunId !== request.currentRunId || !target) return { status: 'stale' };
  const cfg = loadConfig(stateRoot), lines = [];
  const result = await cmdWorktree(cfg, { _: ['remove', target.resourceId], force: true, by: actor, json: true }, { log: s => lines.push(String(s)) }, { guard: () => {
    const current = listSupersededAttempts(store, id, stateRoot);
    return current.currentRunId === request.currentRunId && current.attempts.some(r => r.runId === request.runId && r.resourceId === request.resourceId);
  } });
  const outcome = result?.remove === 'removed' || result?.remove === 'already-removed' ? 'removed' : 'retained';
  store.event('superseded-cleanup', { item: id, actor, data: { runId: target.runId, resourceId: target.resourceId, status: outcome, reason: result?.reason ?? null } });
  return { status: outcome, result };
}

/** Accept only the current run's unchanged snapshot, retaining genuinely legacy items. */
export function acceptItem(store, id, actor, reason, stateRoot) {
  const item = store.getItem(id);
  if (!item || item.state !== 'needs-review') throw new OrchError(`item ${id} is not awaiting review`, 'foreman-not-needs-review');
  const current = store.currentRun(id);
  const events = store.q("SELECT seq, run, data_json FROM events WHERE item = ? AND kind = 'item-needs-review' ORDER BY seq DESC").all(id);
  const snapshots = events.map((e) => ({ run: e.run, data: e.data_json ? JSON.parse(e.data_json) : {} })).filter((e) => e.data.snapshot_tree);
  const snapshot = snapshots.find((e) => (e.data.run || e.run) === current?.run_id);
  if (snapshots.length) {
    const rec = current?.run_id && readRun(loadConfig(stateRoot), current.run_id);
    let restored; try { restored = JSON.parse(store.kvGet(`accepted-restore:${id}`) || 'null'); } catch { restored = null; }
    if (restored && restored.runId === current?.id && restored.run === current?.run_id && restored.snapshot === snapshot?.data.snapshot_sha && restored.tree === snapshot?.data.snapshot_tree) {
      if (!verifyRestoredSnapshot(loadConfig(stateRoot), restored, item.spec.allowlist)) throw new OrchError('the restored worktree differs from the reviewed snapshot', 'foreman-snapshot-mismatch');
    } else {
      const tree = snapshot && rec?.scope?.baseline && current?.worktree ? reviewTree(current.worktree, rec.scope.baseline, rec.orch_written || [], null, item.spec.allowlist) : null;
      if (!tree?.ok || tree.tree !== snapshot?.data.snapshot_tree) throw new OrchError('the worktree differs from the reviewed snapshot', 'foreman-snapshot-mismatch');
    }
  }
  const accepted = store.transition(id, 'done', { actor, reason, verifiedReview: {
    attempt: item.attempt, itemRun: item.run_id, runId: current?.id ?? null,
    run: current?.run_id ?? null, runAttempt: current?.attempt ?? null, worktree: current?.worktree ?? null, reviewSeq: events[0]?.seq ?? null,
  } });
  try { const cleanup = cleanupReviewRefs(store, id); store.event('review-ref-cleanup', { item: id, actor, data: cleanup }); } catch { /* acceptance remains durable */ }
  return accepted;
}

export function summary(store) {
  return {
    counts: store.counts(),
    projects: store.listProjects().map((p) => ({ id: p.id, repo: p.repo, paused: p.paused, setup: p.setup })),
    goals: store.listGoals().map((g) => ({ id: g.id, project: g.project, status: g.status })),
    pending_checks: store.listChecks({ status: 'pending' }).length,
  };
}

/** Answer a pending tier-2 check. The dispatcher applies the verdict on its next tick. */
export function answerCheck(store, id, { verdict, reason, tag = null }, actor) {
  if (!VERDICTS.includes(verdict)) throw new OrchError(`verdict must be one of ${VERDICTS.join(', ')}`, 'foreman-bad-verdict');
  if (!reason || !String(reason).trim()) throw new OrchError('a verdict needs a one-line reason', 'foreman-reason');
  if (tag !== null && !PARK_TAGS.includes(tag)) throw new OrchError(`unknown park tag ${tag}`, 'foreman-park-tag');
  const check = store.getCheck(id);
  if (!check) throw new OrchError(`no such check: ${id}`, 'foreman-no-check');
  if (check.status !== 'pending') throw new OrchError(`check ${id} was already answered (${check.verdict})`, 'foreman-check-answered');
  const answered = store.answerCheck(id, { verdict, reason: String(reason).trim().slice(0, 500), executor: actor, tag });
  store.event('verdict-given', { item: check.item, run: check.run, actor, data: { check: id, verdict } });
  return answered;
}

/** Ask for a tier-2 check of a running item on the next tick. */
export function requestCheckNow(store, itemId, actor) {
  const item = store.getItem(itemId);
  if (!item) throw new OrchError(`no such item: ${itemId}`, 'foreman-no-item');
  const run = store.currentRun(itemId);
  if (item.state !== 'running' || !run?.run_id) throw new OrchError(`item ${itemId} is not running`, 'foreman-not-running');
  store.kvSet(`check_now:${run.run_id}`, actor);
  store.event('check-now-requested', { item: itemId, run: run.run_id, actor });
  return { item: itemId, run: run.run_id };
}
