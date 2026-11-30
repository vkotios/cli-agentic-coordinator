// Durable queue consumer. The injected selector is the trust boundary for route facts.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openInspection } from './git.mjs';
import { buildReviewPacket, buildReviewArgv } from './review-packet.mjs';
import { collectReviewEvidence } from './review-evidence.mjs';
import { parseReviewReport } from './review-report.mjs';
import { selectReviewRoute } from './review-routing.mjs';
import { canonicalId } from '../models.mjs';

const latest = (d, item) => d.store.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(item.id);
const key = p => process.platform === 'win32' ? p.toLowerCase() : p;
function common(d, item) {
  const run = d.store.currentRun(item.id);
  const repo = run?.worktree || d.store.getProject(item.project)?.repo;
  if (!repo) return null;
  const inspection = openInspection(repo);
  if (!inspection.ok) return null;
  try { return key(fs.realpathSync(inspection.common)); } catch { return null; } finally { inspection.close(); }
}
export function reviewRepoBusy(d, item) {
  const others = d.store.reviewingItems().filter(i => i.id !== item.id && ['preparing', 'running'].includes(latest(d, i)?.state));
  if (!others.length) return false;
  const repo = common(d, item);
  return !repo || others.some(i => { const other = common(d, i); return !other || repo === other; });
}
function workerRepoBusy(d, item) {
  const workers = d.store.activeItems().filter(i => i.id !== item.id);
  if (!workers.length) return false;
  const repo = common(d, item);
  return !repo || workers.some(i => { const other = common(d, i); return !other || repo === other; });
}
function defer(d, item, row) {
  d.store.deferReview(item.id, row, 'quota-refused', d.now() + 60000);
}
export async function launchReview(d, settings) {
  const items = d.store.reviewingItems();
  if (items.filter(i => ['preparing', 'running'].includes(latest(d, i)?.state)).length >= settings.review.maxConcurrent) return;
  for (const item of items) {
    const row = latest(d, item);
    if (!row || !['queued', 'deferred'].includes(row.state) || (settings.review.enabled !== true || !settings.review.projects.includes(item.project) || d.reviewQualified(item.project, settings.review) !== true) ||
        (row.state === 'deferred' && Number(d.store.kvGet(`review-next:${row.id}`) || 0) > d.now()) || workerRepoBusy(d, item) || reviewRepoBusy(d, item)) continue;
    const run = d.store.currentRun(item.id);
    if (!d.store.boundReview(item.id, row)) continue;
    const evidence = collectReviewEvidence({ item, run, review: { ...row, state: 'preparing', review_id: 'pending' },
      events: d.store.events({ item: item.id, limit: 10000 }), message: '', ignoreCase: process.platform === 'win32' });
    if (!evidence.usable) continue;
    let first, facts, decision;
    try {
      first = JSON.parse(d.store.kvGet(`review-first:${row.id}`) || 'null');
      facts = await d.reviewRouteFacts({ item, run, review: { ...row }, settings });
      const routes = Object.entries(settings.review.tiers).flatMap(([tier, spec]) => spec.reviewers.map(route => {
        const matches = (facts?.routes ?? []).filter(f => f.cli === route.cli && canonicalId(f.model) === canonicalId(route.model));
        const f = matches.length === 1 ? matches[0] : {};
        return { ...route, tier, family: f.family, available: f.available ?? null, taskFit: f.taskFit ?? null, quota: f.quota ?? 'unknown' };
      }));
      const implementerTiers = Object.entries(settings.review.tiers).filter(([, spec]) => spec.implementers.some(r => r.cli === run.route?.cli && canonicalId(r.model) === canonicalId(run.route?.model)));
      const recorded = d.store.q('SELECT route_json FROM runs WHERE item = ? AND attempt <= ?').all(item.id, row.attempt)
        .map(r => { try { return JSON.parse(r.route_json || 'null'); } catch { return null; } });
      if (implementerTiers.length !== 1 || !Array.isArray(facts?.implementerModels) || recorded.some(r => !r?.model || !facts.implementerModels.some(m => canonicalId(m.model) === canonicalId(r.model)))) continue;
      decision = selectReviewRoute({ implementationTier: implementerTiers[0][0], implementerModels: facts.implementerModels,
        risk: facts?.risk, routes, riskPaths: settings.review.riskPaths[item.project], changedPaths: evidence.changedPaths,
        cursor: Number(d.store.kvGet('review-rotation') || 0), reviewNumber: first ? 2 : 1, firstReviewer: first?.reviewer ?? null });
    } catch { continue; }
    if (decision.status === 'quota-deferred') {
      if (d.store.prepareReview(item.id, row).status === 'preparing') defer(d, item, row);
      return;
    }
    if (decision.status !== 'selected') continue;
    if (first && (decision.tier !== first.route?.tier || JSON.stringify(decision.riskHits) !== JSON.stringify(first.route?.riskHits))) continue;
    const rubrics = item.spec.acceptance.filter(c => c.kind === 'rubric').map(c => c.text);
    const packet = buildReviewPacket({ nonce: row.nonce, snapshot: row.snapshot, baseline: row.baseline,
      handoff: item.spec.handoff, allowlist: item.spec.allowlist, rubrics, acceptance: JSON.stringify(evidence.acceptanceResults),
      successfulCheckIds: evidence.successfulCheckIds, riskLenses: decision.lenses ?? [], outOfScope: item.spec.out_of_scope ?? [] });
    const dir = path.join(d.dir, 'review-packets');
    fs.mkdirSync(dir, { recursive: true });
    const prompt = path.join(dir, `${item.id}-r${row.round}-${crypto.randomUUID()}.txt`);
    fs.writeFileSync(prompt, packet, { flag: 'wx' });
    const route = decision.selected;
    const argv = buildReviewArgv({ run: row.run_id, reviewer: route.cli, model: route.model, prompt, snapshot: row.snapshot,
      maxTurns: route.maxTurns, maxPrice: route.maxPrice, printTimeout: route.printTimeout,
      capability: settings.review.capability, size: item.spec.size, quotaPurpose: decision.quotaPurpose });
    const prepared = d.store.tx(() => {
      if (d.store.prepareReview(item.id, row).status !== 'preparing') return false;
      d.store.kvSet(`review-route:${row.id}`, JSON.stringify({ ...route, tier: decision.tier, role: first ? 'second' : 'first', riskHits: decision.riskHits, lenses: decision.lenses, requiresSecondReviewer: decision.requiresSecondReviewer }));
      d.store.kvSet('review-rotation', String(Number(d.store.kvGet('review-rotation') || 0) + 1));
      return true;
    });
    if (!prepared) return;
    let launch;
    try { launch = await d.call(argv, { expectedClaimToken: row.claim_token }); } catch { return; }
    if (launch.out?.review_id && ['running', 'still-running'].includes(launch.out.status) && launch.out.run_id) d.store.attachReview(item.id, row, launch.out.review_id);
    else if (launch.out?.id && launch.out.status === 'finished' && launch.out.implementer_run === row.run_id &&
      launch.out.commit === row.snapshot && launch.out.ref === row.snapshot && launch.out.reviewer_cli === route.cli && launch.out.reviewer_model === route.model)
      d.store.attachReview(item.id, row, launch.out.id);
    else if (launch.out?.admission === 'quota-refused') defer(d, item, row);
    return;
  }
}
export async function reconcileReviews(d, settings) {
  // Finish the release after a crash between the committed decision and release.
  const completed = d.store.q(`SELECT r.* FROM reviews r JOIN items i ON i.id = r.item
    WHERE r.state IN ('finished','abandoned') AND i.state IN ('needs-review','parked')
      AND r.id = (SELECT id FROM reviews WHERE item = r.item ORDER BY round DESC LIMIT 1)`).all();
  for (const row of completed) {
    const item = d.store.getItem(row.item), run = d.store.currentRun(row.item);
    if (item?.attempt !== row.attempt || run?.id !== row.run_row_id || run?.run_id !== row.run_id) continue;
    await d.releaseBoundClaim(item, settings, row.claim_token, () => {
      const current = d.store.getItem(row.item), active = d.store.currentRun(row.item), review = latest(d, current);
      return current?.state === item.state && current.attempt === row.attempt && active?.id === row.run_row_id && review?.id === row.id && review.state === row.state;
    });
  }
  for (const item of d.store.reviewingItems()) {
    const row = latest(d, item);
    if (!row || !['preparing', 'running'].includes(row.state)) continue;
    const recovery = d.store.recoverReview(item.id, row, settings.actor);
    if (recovery.status === 'abandoned') {
      await d.releaseBoundClaim(item, settings, row.claim_token, () => d.store.getItem(item.id)?.state === 'parked' && latest(d, item)?.id === row.id && latest(d, item)?.state === 'abandoned');
      continue;
    }
    if (recovery.status !== 'finish') continue;
    let finished;
    try { finished = await d.call(['review', '--finish', recovery.reviewId, '--by', settings.actor, '--json'], { expectedClaimToken: row.claim_token }); } catch { continue; }
    const receipt = finished.out;
    if (!receipt || ['running', 'still-running'].includes(receipt.status)) continue;
    let route;
    try { route = JSON.parse(d.store.kvGet(`review-route:${row.id}`)); } catch { route = null; }
    const matches = receipt.status === 'finished' && receipt.id === recovery.reviewId && receipt.implementer_run === row.run_id && receipt.commit === row.snapshot && receipt.ref === row.snapshot &&
      route && receipt.reviewer_cli === route.cli && receipt.reviewer_model === route.model &&
      (!receipt.reviewer_model_actual || canonicalId(receipt.reviewer_model_actual) === canonicalId(route.model));
    if (matches && receipt.containment === 'clean' && ((receipt.outcome === 'not-launched' && receipt.admission === 'quota-refused') ||
        (receipt.outcome === 'not-reviewed' && receipt.reviewer_run_status === 'blocked-quota'))) {
      d.store.deferFinishedReview(item.id, row, receipt, d.now() + 60000);
      continue;
    }
    /** @type {any} */
    let result = { outcome: 'park-failed', containment: 'clear', unresolved: false, verdict: 'unparseable' };
    if (matches && ['containment-breach', 'unknown'].includes(receipt.containment)) result = { outcome: 'park-breach', containment: 'breached', unresolved: false };
    else if (matches && receipt.run_id && receipt.containment === 'clean' && receipt.outcome === 'reviewed') {
      let response;
      try { response = await d.call(['result', receipt.run_id, '--json']); } catch { continue; }
      const output = response.out;
      if (response.ok && output?.id === receipt.run_id && output.status === 'completed' && output.model_requested === receipt.reviewer_model && !output.final_message_truncated) {
        const run = d.store.currentRun(item.id);
        const ignoreCase = process.platform === 'win32';
        const evidence = collectReviewEvidence({ item: d.store.getItem(item.id), run, review: { ...row, review_id: recovery.reviewId }, events: d.store.events({ item: item.id, limit: 10000 }), message: output.final_message, ignoreCase });
        if (evidence.usable) {
          const parsed = parseReviewReport(output.final_message, { ...evidence, nonce: row.nonce, allowlist: item.spec.allowlist, handoff: item.spec.handoff, rubricCount: item.spec.acceptance.filter(c => c.kind === 'rubric').length, ignoreCase });
          if (parsed.verdict === 'pass') result = { outcome: 'pass', containment: 'clear', unresolved: false, verdict: parsed.verdict, findings: parsed.blocking, followups: parsed.followups };
          else if (parsed.verdict === 'changes-required' && !parsed.failedRubrics.length && (parsed.blocking.length || parsed.needsValidation.length)) {
            result = { outcome: 'validate-findings', containment: 'clear', unresolved: false, verdict: parsed.verdict,
              findings: { blocking: parsed.blocking, needsValidation: parsed.needsValidation }, followups: parsed.followups };
          } else if (parsed.verdict !== 'unparseable') result = { outcome: 'park-unresolved', containment: 'clear', unresolved: true, verdict: parsed.verdict, findings: parsed, followups: parsed.followups };
        }
      }
    }
    let first;
    try { first = JSON.parse(d.store.kvGet(`review-first:${row.id}`) || 'null'); } catch { continue; }
    if (route?.requiresSecondReviewer && !first && ['pass', 'validate-findings', 'park-unresolved'].includes(result.outcome)) {
      const reviewer = { model: canonicalId(route.model), family: route.family };
      if (!reviewer.model || !reviewer.family) continue;
      d.store.queueSecondReview(item.id, row, recovery.reviewId, receipt, result, reviewer, route);
      continue;
    }
    if (first) {
      // A peer cannot erase another review's findings or failure. When both have
      // findings, require human resolution instead of merging potentially colliding IDs.
      if (first.result.outcome !== 'pass' && result.outcome === 'pass') result = first.result;
      else if (first.result.outcome !== 'pass' && result.outcome !== 'pass' && !['park-breach', 'park-failed'].includes(result.outcome))
        result = { outcome: 'park-unresolved', containment: 'clear', unresolved: true, verdict: 'multiple-review-findings', findings: [first.result, result] };
    }
    let correction = null;
    if (result.outcome === 'validate-findings' && result.findings.blocking.length && !result.findings.needsValidation.length) {
      try { correction = await d.resolveCorrection({ item: d.store.getItem(item.id), review: row, findings: result.findings.blocking, settings }); } catch { correction = null; }
      if (correction) result = { ...result, outcome: 'send-back' };
    }
    let applied;
    try {
      applied = d.store.finishReview(item.id, row, recovery.reviewId, result, { reviewerCli: receipt.reviewer_cli, requestedModel: receipt.reviewer_model, identitySource: receipt.reviewer_model_actual ? 'runtime-reported' : 'unknown' }, { autoReview: true, correction, maxFailedAttempts: settings.review.maxFailedAttempts, escalationCorrections: settings.review.escalationCorrections }, settings.actor);
    } catch (error) {
      if (!correction) throw error;
      result = { ...result, outcome: 'validate-findings' };
      applied = d.store.finishReview(item.id, row, recovery.reviewId, result, { reviewerCli: receipt.reviewer_cli, requestedModel: receipt.reviewer_model, identitySource: receipt.reviewer_model_actual ? 'runtime-reported' : 'unknown' }, { autoReview: true, maxFailedAttempts: settings.review.maxFailedAttempts, escalationCorrections: settings.review.escalationCorrections }, settings.actor);
    }
    if (applied.status === 'finished' && !['awaiting-validation', 'ready'].includes(applied.item.state)) await d.releaseBoundClaim(item, settings, row.claim_token, () => {
      const current = d.store.getItem(item.id), run = d.store.currentRun(item.id), review = latest(d, item);
      return current?.state === applied.item.state && current.attempt === row.attempt && run?.id === row.run_row_id && review?.id === row.id && review.state === 'finished';
    });
  }
}
