// Read-only owner attention derivation for the Foreman (SPEC-FOREMAN-ATTENTION.md §1).
// Strictly derived on read from SQLite state and the Foreman lock; never writes or maintains
// a separate attention table, and never emits untrusted worker/reviewer/park_reason text.
import path from 'node:path';
import { PARK_TAGS } from './schema.mjs';
import { foremanHolder } from './lock.mjs';

const KNOWN_PARK_TAGS = new Set([
  ...PARK_TAGS,
  'pr-feedback-limit',
  'ci-failed',
  'daily-cap',
  'quota-cap',
]);

const WAITING_FOR_MAP = Object.freeze({
  findings: { reason: 'awaiting-validation:findings', action: 'validate-findings' },
  advice: { reason: 'awaiting-validation:advice', action: 'validate-advice' },
  acceptance: { reason: 'awaiting-validation:acceptance', action: 'validate-acceptance' },
  'plan-review': { reason: 'plan-review', action: 'review-plan' },
  'pr-feedback-limit': { reason: 'pr-feedback-limit', action: 'resolve-pr-feedback' },
  'ci-failed': { reason: 'integration-ci-failed', action: 'resolve-ci-failure' },
});

const DEFER_REASON_MAP = Object.freeze({
  'daily-cap': { reason: 'review-deferred:daily-cap', action: 'wait-or-reroute' },
  'quota-cap': { reason: 'review-deferred:daily-cap', action: 'wait-or-reroute' },
  'daily-quota-cap': { reason: 'review-deferred:daily-cap', action: 'wait-or-reroute' },
  'per-run-approval': { reason: 'review-deferred:per-run-approval', action: 'approve-review-run' },
  approval: { reason: 'review-deferred:per-run-approval', action: 'approve-review-run' },
  'outbound-scan': { reason: 'review-deferred:outbound-scan', action: 'approve-outbound-scan' },
  'scan-hold': { reason: 'review-deferred:outbound-scan', action: 'approve-outbound-scan' },
  'quota-refused': { reason: 'review-deferred:quota', action: 'wait-or-reroute' },
});

export const ATTENTION_REASONS = Object.freeze([
  ...PARK_TAGS.map((t) => `parked:${t}`),
  'parked:ci-failed',
  'parked:daily-cap',
  'parked:quota-cap',
  'parked:unknown',
  'awaiting-validation',
  'awaiting-validation:findings',
  'awaiting-validation:advice',
  'awaiting-validation:acceptance',
  'needs-review',
  'pending-check',
  'review-deferred:daily-cap',
  'review-deferred:per-run-approval',
  'review-deferred:outbound-scan',
  'review-deferred:quota',
  'foreman-stopped-unexpectedly',
  'integration-ci-failed',
  'plan-review',
  'pr-feedback-limit',
  'pr-feedback-pending',
  'delivery-blocked',
]);

export const ATTENTION_ACTIONS = Object.freeze([
  'requeue',
  'validate',
  'validate-findings',
  'validate-advice',
  'validate-acceptance',
  'accept',
  'answer-check',
  'wait-or-reroute',
  'approve-review-run',
  'approve-outbound-scan',
  'restart-foreman',
  'resolve-ci-failure',
  'review-plan',
  'resolve-pr-feedback',
  'resolve-delivery',
]);

/**
 * Strip ASCII/C1 control characters and Unicode bidi/format characters from operator-supplied
 * identifiers/titles and clamp length so untrusted characters cannot forge lines or controls.
 * @param {unknown} value
 * @param {number} [maxLen]
 * @returns {string}
 */
export function sanitizeUntrustedText(value, maxLen = 200) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function validTimestamp(value, fallback = '1970-01-01T00:00:00.000Z') {
  if (typeof value === 'string') {
    const cleaned = sanitizeUntrustedText(value, 40);
    if (cleaned && Number.isFinite(Date.parse(cleaned))) return cleaned;
  }
  return fallback;
}

function normalizeGuiBaseUrl(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = sanitizeUntrustedText(raw, 512);
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return cleaned.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function parseJsonSafe(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function latestItemEventAt(store, itemId, kinds, fallbackAt) {
  const placeholders = kinds.map(() => '?').join(',');
  const row = store
    .q(`SELECT at FROM events WHERE item = ? AND kind IN (${placeholders}) ORDER BY seq DESC LIMIT 1`)
    .get(itemId, ...kinds);
  return validTimestamp(row?.at ?? fallbackAt);
}

function latestPlanEventAt(store, planId, kinds, fallbackAt) {
  const placeholders = kinds.map(() => '?').join(',');
  const row = store
    .q(`SELECT at FROM events WHERE kind IN (${placeholders}) AND json_extract(data_json, '$.plan') = ? ORDER BY seq DESC LIMIT 1`)
    .get(...kinds, planId);
  return validTimestamp(row?.at ?? fallbackAt);
}

function parseDeferralInfo(store, review) {
  const candidates = [
    store.kvGet(`review-defer-reason:${review.id}`),
    store.kvGet(`review-defer:${review.id}`),
    store.kvGet(`review-approval:${review.id}`),
    review.outcome,
  ];
  let since = null;
  let mapped = null;
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (typeof candidate === 'string' && candidate.trim().startsWith('{')) {
      const parsed = parseJsonSafe(candidate);
      if (parsed && typeof parsed === 'object') {
        const key = typeof parsed.reason === 'string' ? parsed.reason.trim().toLowerCase() : null;
        if (key && Object.hasOwn(DEFER_REASON_MAP, key)) mapped ??= DEFER_REASON_MAP[key];
        if (!since && typeof parsed.since === 'string' && Number.isFinite(Date.parse(parsed.since))) since = parsed.since;
      }
      continue;
    }
    const key = String(candidate).trim().toLowerCase();
    if (Object.hasOwn(DEFER_REASON_MAP, key)) mapped ??= DEFER_REASON_MAP[key];
  }
  if (!mapped) {
    if (store.kvGet(`per-run-approval:${review.item}`)) mapped = DEFER_REASON_MAP['per-run-approval'];
    else mapped = DEFER_REASON_MAP['quota-refused'];
  }
  return { ...mapped, since };
}

function detectIntegrationSignals(store, item) {
  const signals = [];
  const kvIntegration = parseJsonSafe(store.kvGet(`integration:${item.id}`));
  const kvPr = parseJsonSafe(store.kvGet(`pr-state:${item.id}`));
  const events = store
    .q("SELECT seq, kind, at FROM events WHERE item = ? AND kind IN ('item-integration-pending','integration-ci-failed','ci-failed','ci-passed','pr-feedback-limit') ORDER BY seq DESC LIMIT 10")
    .all(item.id);
  const latestPendingSeq = events.find((e) => e.kind === 'item-integration-pending')?.seq ?? 0;

  const ciFailedEvent = events.find((e) => (e.kind === 'integration-ci-failed' || e.kind === 'ci-failed') && e.seq >= latestPendingSeq);
  const ciPassedEvent = events.find((e) => e.kind === 'ci-passed' && e.seq >= latestPendingSeq);
  const ciFailed =
    item.waiting_for === 'ci-failed' ||
    item.park_tag === 'ci-failed' ||
    kvIntegration?.ci === 'failed' ||
    kvIntegration?.ciStatus === 'failed' ||
    kvIntegration?.status === 'ci-failed' ||
    kvIntegration?.failed === true ||
    (!!ciFailedEvent && (!ciPassedEvent || ciFailedEvent.seq > ciPassedEvent.seq));

  if (ciFailed) {
    signals.push({
      reason: 'integration-ci-failed',
      action: 'resolve-ci-failure',
      since: validTimestamp(ciFailedEvent?.at ?? kvIntegration?.at ?? item.updated_at ?? item.created_at),
    });
  }

  const prLimitEvent = events.find((e) => e.kind === 'pr-feedback-limit' && e.seq >= latestPendingSeq);
  const prLimit =
    item.waiting_for === 'pr-feedback-limit' ||
    item.park_tag === 'pr-feedback-limit' ||
    kvIntegration?.feedbackLimitReached === true ||
    kvIntegration?.status === 'pr-feedback-limit' ||
    kvPr?.feedbackLimitReached === true ||
    kvPr?.status === 'pr-feedback-limit' ||
    !!store.kvGet(`pr-feedback-limit:${item.id}`) ||
    !!prLimitEvent;

  if (prLimit) {
    signals.push({
      reason: 'pr-feedback-limit',
      action: 'resolve-pr-feedback',
      since: validTimestamp(prLimitEvent?.at ?? kvPr?.at ?? kvIntegration?.at ?? item.updated_at ?? item.created_at),
    });
  }

  return signals;
}

function makeEntry({ id, project, item, title, reason, action, since, guiBaseUrl, extra = {} }) {
  /** @type {any} */
  const entry = {
    id,
    project: typeof project === 'string' && project ? sanitizeUntrustedText(project, 64) : null,
    item: typeof item === 'string' && item ? sanitizeUntrustedText(item, 64) : null,
    title: sanitizeUntrustedText(title, 200),
    reason,
    action,
    since: validTimestamp(since),
    ...extra,
  };
  if (guiBaseUrl) {
    const u = new URL(guiBaseUrl);
    u.hash = entry.item ? `#item=${encodeURIComponent(entry.item)}` : entry.plan ? `#plan=${encodeURIComponent(entry.plan)}` : '';
    entry.guiUrl = u.toString();
  }
  return entry;
}

function sortKeyTime(since) {
  const ms = Date.parse(since);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Derive the current owner attention set strictly on read from SQLite and the Foreman lock.
 * @param {any} store
 * @param {{stateRoot?: string|null, holder?: any, foremanRunning?: boolean, guiUrl?: string|null}} [options]
 * @returns {Promise<Array<{id: string, project: string|null, item: string|null, plan?: string, title: string, reason: string, action: string, since: string, guiUrl?: string, checkId?: number, reviewId?: number}>>}
 */
export async function deriveAttention(store, options = {}) {
  const stateRoot =
    options.stateRoot ??
    (store.file && store.file !== ':memory:' ? path.dirname(path.dirname(store.file)) : null);
  const guiBaseUrl = normalizeGuiBaseUrl(
    options.guiUrl ?? store.getSetting('foreman', {}).value?.attention?.guiUrl ?? null,
  );

  // Never select untrusted prose columns (park_reason, spec_json) into the attention projection.
  const items = store
    .q('SELECT id, project, title, state, park_tag, waiting_for, attempt, created_at, updated_at FROM items')
    .all();
  const itemById = new Map(items.map((row) => [row.id, row]));

  /** @type {any[]} */
  const entries = [];
  const emittedKeys = new Set();
  const pushUnique = (entry) => {
    const key = `${entry.id}:${entry.reason}`;
    if (emittedKeys.has(key)) return;
    emittedKeys.add(key);
    entries.push(entry);
  };

  for (const item of items) {
    const fallbackAt = item.updated_at || item.created_at;
    if (item.state === 'parked') {
      const tag = typeof item.park_tag === 'string' && KNOWN_PARK_TAGS.has(item.park_tag) ? item.park_tag : 'unknown';
      const reason = tag === 'pr-feedback-limit' ? 'pr-feedback-limit' : `parked:${tag}`;
      const action = tag === 'pr-feedback-limit' ? 'resolve-pr-feedback' : 'requeue';
      pushUnique(
        makeEntry({
          id: item.id,
          project: item.project,
          item: item.id,
          title: item.title,
          reason,
          action,
          since: latestItemEventAt(store, item.id, ['item-parked'], fallbackAt),
          guiBaseUrl,
        }),
      );
      continue;
    }

    if (item.state === 'awaiting-validation') {
      const mapped =
        (typeof item.waiting_for === 'string' && Object.hasOwn(WAITING_FOR_MAP, item.waiting_for)
          ? WAITING_FOR_MAP[item.waiting_for]
          : null) ?? { reason: 'awaiting-validation', action: 'validate' };
      pushUnique(
        makeEntry({
          id: item.id,
          project: item.project,
          item: item.id,
          title: item.title,
          reason: mapped.reason,
          action: mapped.action,
          since: latestItemEventAt(store, item.id, ['item-awaiting-validation'], fallbackAt),
          guiBaseUrl,
        }),
      );
      continue;
    }

    if (item.state === 'needs-review') {
      pushUnique(
        makeEntry({
          id: item.id,
          project: item.project,
          item: item.id,
          title: item.title,
          reason: 'needs-review',
          action: 'accept',
          since: latestItemEventAt(store, item.id, ['item-needs-review'], fallbackAt),
          guiBaseUrl,
        }),
      );
      continue;
    }

    if (item.state === 'plan-review') {
      pushUnique(
        makeEntry({
          id: item.id,
          project: item.project,
          item: item.id,
          title: item.title,
          reason: 'plan-review',
          action: 'review-plan',
          since: latestItemEventAt(store, item.id, ['item-plan-review'], fallbackAt),
          guiBaseUrl,
        }),
      );
      continue;
    }

    if (item.state === 'integration-pending') {
      for (const sig of detectIntegrationSignals(store, item)) {
        pushUnique(
          makeEntry({
            id: item.id,
            project: item.project,
            item: item.id,
            title: item.title,
            reason: sig.reason,
            action: sig.action,
            since: sig.since,
            guiBaseUrl,
          }),
        );
      }
      continue;
    }

    if (!['done', 'archived', 'integrated'].includes(item.state)) {
      const prFlag = store.kvGet(`pr-feedback-limit:${item.id}`) || parseJsonSafe(store.kvGet(`pr-state:${item.id}`));
      const prReached =
        prFlag === '1' ||
        prFlag === 'true' ||
        (prFlag && typeof prFlag === 'object' && (prFlag.feedbackLimitReached === true || prFlag.status === 'pr-feedback-limit'));
      if (prReached) {
        pushUnique(
          makeEntry({
            id: item.id,
            project: item.project,
            item: item.id,
            title: item.title,
            reason: 'pr-feedback-limit',
            action: 'resolve-pr-feedback',
            since: latestItemEventAt(store, item.id, ['pr-feedback-limit'], fallbackAt),
            guiBaseUrl,
          }),
        );
      }
    }
  }

  for (const check of store.listChecks({ status: 'pending' })) {
    const item = itemById.get(check.item);
    if (item && ['done', 'archived', 'integrated'].includes(item.state)) continue;
    pushUnique(
      makeEntry({
        id: `check:${check.id}`,
        project: item?.project ?? null,
        item: check.item,
        title: item?.title ?? check.item,
        reason: 'pending-check',
        action: 'answer-check',
        since: check.at,
        guiBaseUrl,
        extra: { checkId: check.id },
      }),
    );
  }

  const deferredReviews = store
    .q(
      `SELECT r.id, r.item, r.round, r.attempt, r.outcome, r.started_at, r.ended_at
       FROM reviews r
       WHERE r.state = 'deferred'
         AND r.id = (SELECT id FROM reviews WHERE item = r.item ORDER BY round DESC, id DESC LIMIT 1)
       ORDER BY r.id`,
    )
    .all();

  for (const review of deferredReviews) {
    const item = itemById.get(review.item);
    if (!item || ['done', 'archived', 'parked', 'integrated'].includes(item.state)) continue;
    const info = parseDeferralInfo(store, review);
    const since =
      info.since ??
      latestItemEventAt(store, review.item, ['review-deferred'], review.ended_at || review.started_at || item.updated_at);
    pushUnique(
      makeEntry({
        id: `review:${review.id}`,
        project: item.project,
        item: review.item,
        title: item.title,
        reason: info.reason,
        action: info.action,
        since,
        guiBaseUrl,
        extra: { reviewId: review.id },
      }),
    );
  }

  const blockedStatuses = new Set([
    'push-failed', 'pr-open-failed', 'pr-closed', 'base-mismatch',
    'remote-head-diverged', 'merge-head-mismatch', 'merge-blocked',
    'no-required-checks', 'stale-receipt', 'repo-mismatch', 'merged-with-unsettled-items',
  ]);
  for (const plan of store.listPlans()) {
    const planTitle = `Plan ${plan.id}: ${plan.goal}`;
    const planFallback = plan.updated_at || plan.at;
    if (plan.state === 'plan-review') {
      pushUnique(
        makeEntry({
          id: `plan:${plan.id}`,
          project: plan.project,
          item: null,
          title: planTitle,
          reason: 'plan-review',
          action: 'review-plan',
          since: latestPlanEventAt(store, plan.id, ['plan-review'], planFallback),
          guiBaseUrl,
          extra: { plan: plan.id },
        }),
      );
      continue;
    }
    if (plan.state === 'integrating' || plan.state === 'pr-open') {
      const rejection = parseJsonSafe(store.kvGet(`plan-review-rejected:${plan.id}`));
      const deliveryState = parseJsonSafe(store.kvGet(`plan-delivery-state:${plan.id}`));
      const deliveryStateMatchesHead = Boolean(
        deliveryState && (!deliveryState.headSha || deliveryState.headSha === plan.head_sha),
      );
      const feedbackState = plan.state === 'pr-open' ? parseJsonSafe(store.kvGet(`plan-pr-feedback:${plan.id}`)) : null;
      const rejectedThisHead = Boolean(rejection?.headSha && rejection.headSha === plan.head_sha);
      if (rejectedThisHead) {
        pushUnique(
          makeEntry({
            id: `plan:${plan.id}:rejected`,
            project: plan.project,
            item: null,
            title: planTitle,
            reason: 'delivery-blocked',
            action: 'resolve-delivery',
            since: latestPlanEventAt(store, plan.id, ['plan-review-rejected'], rejection.at || planFallback),
            guiBaseUrl,
            extra: { plan: plan.id },
          }),
        );
      }
      if (plan.state === 'pr-open' && deliveryStateMatchesHead && deliveryState.status === 'plan-review-required' && !rejectedThisHead) {
        pushUnique(
          makeEntry({
            id: `plan:${plan.id}:plan-review`,
            project: plan.project,
            item: null,
            title: planTitle,
            reason: 'plan-review',
            action: 'review-plan',
            since: validTimestamp(deliveryState.since ?? deliveryState.at ?? planFallback),
            guiBaseUrl,
            extra: { plan: plan.id },
          }),
        );
      } else if (deliveryStateMatchesHead && deliveryState.status === 'ci-failed') {
        pushUnique(
          makeEntry({
            id: `plan:${plan.id}:ci-failed`,
            project: plan.project,
            item: null,
            title: planTitle,
            reason: 'integration-ci-failed',
            action: 'resolve-ci-failure',
            since: latestPlanEventAt(store, plan.id, ['integration-ci-failed', 'ci-failed'], deliveryState.since ?? deliveryState.at ?? planFallback),
            guiBaseUrl,
            extra: { plan: plan.id },
          }),
        );
      } else if (deliveryStateMatchesHead && deliveryState.status === 'pr-feedback-limit') {
        pushUnique(
          makeEntry({
            id: `plan:${plan.id}:pr-feedback-limit`,
            project: plan.project,
            item: null,
            title: planTitle,
            reason: 'pr-feedback-limit',
            action: 'resolve-pr-feedback',
            since: latestPlanEventAt(store, plan.id, ['pr-feedback-limit'], deliveryState.since ?? deliveryState.at ?? planFallback),
            guiBaseUrl,
            extra: { plan: plan.id },
          }),
        );
      } else if (deliveryStateMatchesHead && deliveryState.status && blockedStatuses.has(deliveryState.status)) {
        pushUnique(
          makeEntry({
            id: `plan:${plan.id}:blocked`,
            project: plan.project,
            item: null,
            title: planTitle,
            reason: 'delivery-blocked',
            action: 'resolve-delivery',
            since: validTimestamp(deliveryState.since ?? deliveryState.at ?? planFallback),
            guiBaseUrl,
            extra: { plan: plan.id },
          }),
        );
      } else if (feedbackState?.pendingBlocking === true && feedbackState?.lastHeadSha === plan.head_sha) {
        pushUnique(
          makeEntry({
            id: `plan:${plan.id}:pr-feedback-pending`,
            project: plan.project,
            item: null,
            title: planTitle,
            reason: 'pr-feedback-pending',
            action: 'resolve-pr-feedback',
            since: latestPlanEventAt(store, plan.id, ['pr-feedback-received'], planFallback),
            guiBaseUrl,
            extra: { plan: plan.id },
          }),
        );
      }
    }
  }

  const lastStart = store.q("SELECT seq, at FROM events WHERE kind = 'foreman-started' ORDER BY seq DESC LIMIT 1").get();
  if (lastStart) {
    const stoppedAfter = store.q("SELECT 1 FROM events WHERE kind = 'foreman-stopped' AND seq > ? LIMIT 1").get(lastStart.seq);
    if (!stoppedAfter) {
      let running;
      if (typeof options.foremanRunning === 'boolean') running = options.foremanRunning;
      else if (options.holder !== undefined) running = options.holder !== null;
      else running = stateRoot ? (await foremanHolder(stateRoot)) !== null : false;
      if (!running) {
        pushUnique(
          makeEntry({
            id: 'foreman',
            project: null,
            item: null,
            title: 'Foreman stopped unexpectedly',
            reason: 'foreman-stopped-unexpectedly',
            action: 'restart-foreman',
            since: lastStart.at,
            guiBaseUrl,
          }),
        );
      }
    }
  }

  entries.sort(
    (a, b) =>
      sortKeyTime(a.since) - sortKeyTime(b.since) ||
      (a.item || a.id || '').localeCompare(b.item || b.id || '') ||
      (a.id || '').localeCompare(b.id || '') ||
      a.reason.localeCompare(b.reason),
  );

  return entries;
}

/**
 * Format attention entries as concise plain text (ids, fixed reason/action vocabulary, sanitized title).
 * @param {any[]} entries
 * @returns {string}
 */
export function formatAttentionText(entries) {
  if (!entries.length) return 'no items need owner attention';
  return entries
    .map((e) => `[${e.since}] ${e.item ?? e.id} (${e.project ?? 'system'})  ${e.reason}  action: ${e.action}  ${e.title}`)
    .join('\n');
}
