// Model-free daily digest builder for the Foreman (SPEC-FOREMAN-ATTENTION.md §4).
// Reads only SQLite items/events and ledger.jsonl; performs zero model calls and never emits
// untrusted prose (park_reason, worker/reviewer logs, diffs, or secrets).
import fs from 'node:fs';
import path from 'node:path';
import { OrchError } from '../errors.mjs';
import { STATES, PARK_TAGS } from './schema.mjs';
import { ADAPTERS } from '../adapters/index.mjs';
import { readLedger, ledgerPath } from '../ledger.mjs';
import { loadQuotaPolicy } from '../quota.mjs';
import { deriveAttention, sanitizeUntrustedText } from './attention.mjs';

const MAX_LEDGER_BYTES = 16 * 1024 * 1024;
const DURATION_UNITS_MS = Object.freeze({
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
});
const MAX_DURATION_MS = 3650 * 86_400_000;
const OWNER_WAIT_STATES = new Set(['parked', 'awaiting-validation', 'needs-review']);
const KNOWN_PARK_TAGS = new Set([
  ...PARK_TAGS,
  'pr-feedback-limit',
  'ci-failed',
  'daily-cap',
  'quota-cap',
]);

/**
 * Parse a strict positive duration string like `24h`, `12h`, `7d`.
 * @param {unknown} spec
 * @returns {number}
 */
export function parseDurationMs(spec) {
  if (typeof spec !== 'string') {
    throw new OrchError('invalid --since duration: expected positive integer + unit (e.g. 24h, 7d)', 'foreman-bad-since');
  }
  const match = /^([1-9]\d*)(s|m|h|d|w)$/.exec(spec);
  if (!match) {
    throw new OrchError(`invalid --since duration "${spec}": expected positive integer + unit (s, m, h, d, w), e.g. 24h or 7d`, 'foreman-bad-since');
  }
  const amount = Number(match[1]);
  const ms = amount * DURATION_UNITS_MS[match[2]];
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_DURATION_MS) {
    throw new OrchError(`invalid --since duration "${spec}": duration out of range`, 'foreman-bad-since');
  }
  return ms;
}

function readBoundedLedger(file) {
  if (!file) return { rows: [], bad: 0 };
  let st;
  try {
    st = fs.statSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { rows: [], bad: 0 };
    throw error;
  }
  if (!st.isFile()) return { rows: [], bad: 0 };
  if (st.size <= MAX_LEDGER_BYTES) return readLedger(file);

  const fd = fs.openSync(file, 'r');
  try {
    const start = st.size - MAX_LEDGER_BYTES;
    const buf = Buffer.allocUnsafe(MAX_LEDGER_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, MAX_LEDGER_BYTES, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    const nl = text.indexOf('\n');
    text = nl >= 0 ? text.slice(nl + 1) : '';
    const rows = [];
    let bad = 0;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object') rows.push(obj);
        else bad++;
      } catch {
        bad++;
      }
    }
    return { rows, bad };
  } finally {
    fs.closeSync(fd);
  }
}

function ledgerRowTimestamp(row) {
  if (typeof row?.recorded_at === 'string') {
    const ts = Date.parse(row.recorded_at);
    if (Number.isFinite(ts)) return ts;
  }
  if (typeof row?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date)) {
    const ts = Date.parse(`${row.date}T12:00:00.000Z`);
    if (Number.isFinite(ts)) return ts;
  }
  return NaN;
}

function isCloudLedgerRow(row, roster = null) {
  if (!row || typeof row !== 'object') return false;
  if (row.lane === 'cloud') return true;
  if (row.lane === 'local') return false;
  const cli = typeof row.cli === 'string' ? row.cli.trim() : '';
  const model = typeof row.model_canonical === 'string'
    ? row.model_canonical
    : typeof row.model_actual === 'string'
      ? row.model_actual
      : typeof row.model_requested === 'string'
        ? row.model_requested
        : '';
  if (Array.isArray(roster)) {
    const hit = roster.find((m) => m && m.cli === cli && m.model === model);
    if (hit && (hit.lane === 'cloud' || hit.lane === 'local')) return hit.lane === 'cloud';
  }
  if (cli && Object.hasOwn(ADAPTERS, cli)) return ADAPTERS[cli].lane === 'cloud';
  return false;
}

function configuredCaps(store, options) {
  if (options.caps !== undefined) return options.caps;
  const settingsValue = store.getSetting('foreman', {}).value;
  if (settingsValue?.caps && typeof settingsValue.caps === 'object') return settingsValue.caps;
  if (settingsValue?.cloudCaps && typeof settingsValue.cloudCaps === 'object') return settingsValue.cloudCaps;
  try {
    const policy = loadQuotaPolicy(options.quotaPolicy);
    if (policy && Array.isArray(policy.pools)) {
      return {
        source: 'quota-policy',
        pools: policy.pools.map((p) => ({
          id: p.id,
          windows: p.windows.map((w) => ({
            id: w.id,
            unit: w.unit,
            reserve: w.controller + w.review + w.retry,
            warn: w.warn,
          })),
        })),
      };
    }
  } catch {
    // Missing or unreadable private quota policy must never fail digest generation.
  }
  return null;
}

function computeOwnerWait(store, items, fromMs, nowMs) {
  const events = store
    .q("SELECT item, kind, at FROM events WHERE item IS NOT NULL AND kind LIKE 'item-%' ORDER BY seq ASC")
    .all();

  /** @type {Map<string, {state: string, start: number}>} */
  const openByItem = new Map();
  /** @type {Array<{item: string, state: string, start: number, end: number, open: boolean}>} */
  const intervals = [];

  for (const ev of events) {
    if (ev.kind === 'item-edited' || ev.kind === 'item-enqueued') continue;
    const ts = Date.parse(ev.at);
    if (!Number.isFinite(ts)) continue;
    const toState = ev.kind.slice('item-'.length);
    const active = openByItem.get(ev.item);
    if (OWNER_WAIT_STATES.has(toState)) {
      if (active) {
        if (active.state === toState) continue;
        intervals.push({ item: ev.item, state: active.state, start: active.start, end: Math.max(active.start, ts), open: false });
      }
      openByItem.set(ev.item, { state: toState, start: ts });
    } else if (active) {
      intervals.push({ item: ev.item, state: active.state, start: active.start, end: Math.max(active.start, ts), open: false });
      openByItem.delete(ev.item);
    }
  }

  for (const item of items) {
    const active = openByItem.get(item.id);
    if (OWNER_WAIT_STATES.has(item.state)) {
      if (active) {
        intervals.push({ item: item.id, state: active.state, start: active.start, end: Math.max(active.start, nowMs), open: true });
        openByItem.delete(item.id);
      } else {
        const fallback = Date.parse(item.updated_at || item.created_at);
        const start = Number.isFinite(fallback) ? fallback : nowMs;
        intervals.push({ item: item.id, state: item.state, start, end: Math.max(start, nowMs), open: true });
      }
    } else if (active) {
      const closedAt = Date.parse(item.updated_at || item.created_at);
      const end = Number.isFinite(closedAt) ? Math.max(active.start, closedAt) : Math.max(active.start, nowMs);
      intervals.push({ item: item.id, state: active.state, start: active.start, end, open: false });
      openByItem.delete(item.id);
    }
  }

  /** @type {Record<string, {count: number, totalMs: number, maxMs: number}>} */
  const byState = {
    parked: { count: 0, totalMs: 0, maxMs: 0 },
    'awaiting-validation': { count: 0, totalMs: 0, maxMs: 0 },
    'needs-review': { count: 0, totalMs: 0, maxMs: 0 },
  };

  /** @type {Map<string, number>} */
  const windowByItem = new Map();
  let windowTotalMs = 0;
  let openTotalMs = 0;
  let openMaxMs = 0;
  let openCount = 0;

  for (const iv of intervals) {
    const clippedStart = Math.max(iv.start, fromMs);
    const clippedEnd = Math.min(iv.end, nowMs);
    const inWindow = Math.max(0, clippedEnd - clippedStart);
    if (inWindow > 0) {
      windowTotalMs += inWindow;
      windowByItem.set(iv.item, (windowByItem.get(iv.item) ?? 0) + inWindow);
      const bucket = byState[iv.state];
      if (bucket) {
        bucket.totalMs += inWindow;
        if (inWindow > bucket.maxMs) bucket.maxMs = inWindow;
      }
    }
    if (iv.open) {
      const openWait = Math.max(0, iv.end - iv.start);
      openCount++;
      openTotalMs += openWait;
      if (openWait > openMaxMs) openMaxMs = openWait;
    }
  }

  for (const item of items) {
    if (OWNER_WAIT_STATES.has(item.state) && byState[item.state]) {
      byState[item.state].count++;
    }
  }

  let windowMaxMs = 0;
  for (const ms of windowByItem.values()) {
    if (ms > windowMaxMs) windowMaxMs = ms;
  }

  return {
    totalMs: windowTotalMs,
    maxMs: windowMaxMs,
    openTotalMs,
    openMaxMs,
    openCount,
    byState,
  };
}

/**
 * Build a model-free digest from SQLite items/events and ledger.jsonl.
 * @param {any} store
 * @param {any} [cfg]
 * @param {{since?: string, now?: number|string, ledger?: string, roster?: any[], caps?: any, quotaPolicy?: string, holder?: any, foremanRunning?: boolean, guiUrl?: string|null}} [options]
 */
export async function buildDigest(store, cfg = null, options = {}) {
  const since = options.since === undefined ? '24h' : options.since;
  const durationMs = parseDurationMs(since);
  const nowMs = options.now === undefined
    ? Date.now()
    : typeof options.now === 'number'
      ? options.now
      : Date.parse(options.now);
  if (!Number.isFinite(nowMs)) {
    throw new OrchError('invalid now timestamp', 'foreman-bad-since');
  }
  const fromMs = nowMs - durationMs;

  const stateRoot =
    cfg?.stateRoot ??
    (store.file && store.file !== ':memory:' ? path.dirname(path.dirname(store.file)) : null);

  const items = store.q('SELECT id, state, park_tag, created_at, updated_at FROM items').all();

  /** @type {Record<string, number>} */
  const countsByState = Object.create(null);
  for (const s of STATES) countsByState[s] = 0;
  for (const item of items) {
    const state = typeof item.state === 'string' && item.state ? sanitizeUntrustedText(item.state, 40) : 'unknown';
    countsByState[state] = (countsByState[state] ?? 0) + 1;
  }

  const doneEvents = store
    .q("SELECT item, at FROM events WHERE item IS NOT NULL AND kind IN ('item-done', 'item-integrated')")
    .all();
  const completedItems = new Set();
  for (const ev of doneEvents) {
    const ts = Date.parse(ev.at);
    if (Number.isFinite(ts) && ts >= fromMs && ts <= nowMs) {
      completedItems.add(ev.item);
    }
  }

  /** @type {Record<string, number>} */
  const parkedByTagRaw = Object.create(null);
  for (const item of items) {
    if (item.state !== 'parked') continue;
    const tag = typeof item.park_tag === 'string' && KNOWN_PARK_TAGS.has(item.park_tag) ? item.park_tag : 'unknown';
    parkedByTagRaw[tag] = (parkedByTagRaw[tag] ?? 0) + 1;
  }
  const parkedByTag = Object.fromEntries(
    Object.entries(parkedByTagRaw).sort(([a], [b]) => a.localeCompare(b)),
  );

  const ledgerFile = options.ledger
    ? path.resolve(options.ledger)
    : cfg && cfg.stateRoot
      ? ledgerPath(cfg)
      : stateRoot
        ? path.join(stateRoot, 'ledger.jsonl')
        : null;
  const { rows: ledgerRows } = readBoundedLedger(ledgerFile);

  let cloudTotal = 0;
  /** @type {Record<string, number>} */
  const byCli = Object.create(null);
  /** @type {Record<string, number>} */
  const byModel = Object.create(null);
  /** @type {Record<string, number>} */
  const byPool = Object.create(null);
  for (const row of ledgerRows) {
    const ts = ledgerRowTimestamp(row);
    if (!Number.isFinite(ts) || ts < fromMs || ts > nowMs) continue;
    if (!isCloudLedgerRow(row, options.roster ?? null)) continue;
    cloudTotal++;
    const cli = sanitizeUntrustedText(row.cli || 'unknown', 40) || 'unknown';
    const model = sanitizeUntrustedText(row.model_canonical || row.model_actual || row.model_requested || 'unknown', 120) || 'unknown';
    byCli[cli] = (byCli[cli] ?? 0) + 1;
    byModel[model] = (byModel[model] ?? 0) + 1;
    if (typeof row.pool === 'string' && row.pool.trim()) {
      const pool = sanitizeUntrustedText(row.pool, 64) || 'unknown';
      byPool[pool] = (byPool[pool] ?? 0) + 1;
    }
  }

  const cloudRuns = {
    total: cloudTotal,
    byCli,
    byModel,
    ...(Object.keys(byPool).length ? { byPool } : {}),
    caps: configuredCaps(store, options),
  };

  const ownerWait = computeOwnerWait(store, items, fromMs, nowMs);
  const attention = await deriveAttention(store, {
    stateRoot,
    holder: options.holder,
    foremanRunning: options.foremanRunning,
    guiUrl: options.guiUrl,
  });

  const planRows = store.q('SELECT state, COUNT(*) AS n FROM plans GROUP BY state ORDER BY state').all();
  /** @type {Record<string, number>} */
  const plansByState = Object.create(null);
  let plansTotal = 0;
  for (const row of planRows) {
    const st = typeof row.state === 'string' && row.state ? sanitizeUntrustedText(row.state, 40) : 'unknown';
    const count = Number(row.n) || 0;
    plansByState[st] = count;
    plansTotal += count;
  }
  const plans = {
    total: plansTotal,
    byState: plansByState,
    integrating: plansByState.integrating ?? 0,
    planReview: plansByState['plan-review'] ?? 0,
    prOpen: plansByState['pr-open'] ?? 0,
    merged: plansByState.merged ?? 0,
    failed: plansByState.failed ?? 0,
  };

  return {
    window: {
      since,
      durationMs,
      from: new Date(fromMs).toISOString(),
      to: new Date(nowMs).toISOString(),
    },
    countsByState,
    plans,
    completed: completedItems.size,
    parkedByTag,
    cloudRuns,
    ownerWait,
    waitingMs: ownerWait.totalMs,
    attention,
  };
}

function formatDurationShort(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.round(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins ? `${hours}h${mins}m` : `${hours}h`;
}

/**
 * Format a digest as concise plain text (counts, ids, fixed vocabulary only; no code or logs).
 * @param {any} digest
 * @returns {string}
 */
export function formatDigestText(digest) {
  const nonZeroStates = Object.entries(digest.countsByState || {})
    .filter(([, count]) => count > 0)
    .map(([state, count]) => `${state} ${count}`)
    .join(', ') || 'none';
  const parkedText = Object.entries(digest.parkedByTag || {})
    .map(([tag, count]) => `${tag} ${count}`)
    .join(', ') || 'none';
  const cliText = Object.entries(digest.cloudRuns?.byCli || {})
    .map(([cli, count]) => `${cli} ${count}`)
    .join(', ');
  const poolText = Object.entries(digest.cloudRuns?.byPool || {})
    .map(([pool, count]) => `${pool} ${count}`)
    .join(', ');
  const cloudParts = [`${digest.cloudRuns?.total ?? 0}`];
  if (cliText) cloudParts.push(`cli: ${cliText}`);
  if (poolText) cloudParts.push(`pool: ${poolText}`);
  if (digest.cloudRuns?.caps) cloudParts.push('caps configured');

  const planSummary = Object.entries(digest.plans?.byState || {})
    .filter(([, count]) => count > 0)
    .map(([state, count]) => `${state} ${count}`)
    .join(', ') || 'none';

  const lines = [
    `Foreman digest (since ${digest.window.since}: ${digest.window.from} .. ${digest.window.to})`,
    `States: ${nonZeroStates}`,
    `Plans: ${planSummary}`,
    `Completed: ${digest.completed}`,
    `Parked by tag: ${parkedText}`,
    `Cloud runs: ${cloudParts.join(' | ')}`,
    `Owner wait: total ${formatDurationShort(digest.ownerWait?.totalMs ?? 0)}, max ${formatDurationShort(digest.ownerWait?.maxMs ?? 0)}, open ${digest.ownerWait?.openCount ?? 0}`,
    `Attention (${digest.attention?.length ?? 0}):`,
  ];

  for (const entry of digest.attention || []) {
    lines.push(
      `  - [${entry.since}] ${entry.item ?? entry.id} (${entry.project ?? 'system'}): ${entry.reason} -> ${entry.action} | ${entry.title}`,
    );
  }
  return lines.join('\n');
}
