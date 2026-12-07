// Phase 2b Slice P2B-S2: owner attention notification engine (quiet hours + scheduled digest).
// Sends fixed-shape payloads only (ids, fixed reason/action vocabulary, sanitized titles).
// Never includes code, diffs, log tails, park_reason, or worker/reviewer prose: every payload
// is built from deriveAttention entries, which already exclude untrusted prose.
// Channels are opt-in only; with both disabled notifyTick is a no-op for delivery.
// Channel failures are recorded as notify-error events and never retried in a tight loop,
// and notifyTick never throws out of the daemon tick.
import { spawn } from 'node:child_process';
import { deriveAttention } from './attention.mjs';
import { buildDigest, formatDigestText } from './digest.mjs';

// Must equal WORKER_ENV_ALWAYS_DELETE in ../keeper.mjs (never import keeper.mjs:
// it runs its CLI entry on import). Enforced by a drift-guard test in foreman-notify.test.mjs.
export const NOTIFY_ENV_ALWAYS_DELETE = Object.freeze(['IGM_CONTROL_KEY']);

const BLOCKED_CHILD_ENV = new Set(NOTIFY_ENV_ALWAYS_DELETE.map((name) => name.toUpperCase()));

function childEnv(baseEnv) {
  /** @type {Record<string, string|undefined>} */
  const out = {};
  for (const [key, value] of Object.entries(baseEnv ?? process.env)) {
    if (BLOCKED_CHILD_ENV.has(key.toUpperCase())) continue;
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Hard timeout for a notification channel child process (command and toast). */
export const NOTIFY_TIMEOUT_MS = 10000;

/** Total per-tick execution budget for notification delivery so slow hooks cannot stall the daemon tick. */
export const DEFAULT_NOTIFY_TICK_BUDGET_MS = 15000;

const STRICT_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const STRICT_TIME_RANGE = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * Parse a strict "HH:MM" 24h time into minutes since midnight, or null when malformed.
 * @param {unknown} value
 * @returns {number|null}
 */
export function parseHHMM(value) {
  if (typeof value !== 'string') return null;
  const match = STRICT_TIME.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * True when a local time falls inside a quiet-hours range. `now` is minutes since local
 * midnight or a strict "HH:MM" string. Overnight ranges ("22:00-07:00") wrap midnight;
 * same-day ranges ("09:00-17:00") do not. An empty range (start == end) is never quiet.
 * @param {number|string} now
 * @param {unknown} quietHours
 * @returns {boolean}
 */
export function inQuietHours(now, quietHours) {
  const current = typeof now === 'number' ? now : parseHHMM(now);
  if (current === null || !Number.isFinite(current)) return false;
  if (typeof quietHours !== 'string') return false;
  const match = STRICT_TIME_RANGE.exec(quietHours);
  if (!match) return false;
  const start = Number(match[1]) * 60 + Number(match[2]);
  const end = Number(match[3]) * 60 + Number(match[4]);
  if (start === end) return false;
  if (start < end) return current >= start && current < end;
  return current >= start || current < end;
}

function localParts(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return {
    minutes: date.getHours() * 60 + date.getMinutes(),
    date: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
  };
}

function resolveAttention(settings) {
  const raw =
    settings && typeof settings === 'object' && settings.attention && typeof settings.attention === 'object' && !Array.isArray(settings.attention)
      ? settings.attention
      : {};
  const rawNotify =
    raw.notify && typeof raw.notify === 'object' && !Array.isArray(raw.notify) ? raw.notify : {};
  return {
    notify: {
      toast: rawNotify.toast === true,
      command: Array.isArray(rawNotify.command) && rawNotify.command.length > 0 ? [...rawNotify.command] : null,
    },
    quietHours: typeof raw.quietHours === 'string' ? raw.quietHours : null,
    digestTime: typeof raw.digestTime === 'string' ? raw.digestTime : null,
    guiUrl: typeof raw.guiUrl === 'string' ? raw.guiUrl : null,
  };
}

function readJsonObject(raw) {
  if (typeof raw !== 'string' || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readJsonArray(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** De-duplication key for an attention entry: `<itemId>:<reason>` (entry id when item is null). */
function attentionKey(entry) {
  const item = typeof entry.item === 'string' && entry.item ? entry.item : entry.id;
  return `${item}:${entry.reason}`;
}

/** Fixed-shape attention payload: ids and fixed vocabulary only, never prose. */
function toPayload(entry, at) {
  return {
    kind: 'attention',
    project: typeof entry.project === 'string' ? entry.project : null,
    item: typeof entry.item === 'string' ? entry.item : null,
    ...(typeof entry.plan === 'string' ? { plan: entry.plan } : {}),
    title: typeof entry.title === 'string' ? entry.title : '',
    reason: typeof entry.reason === 'string' ? entry.reason : 'unknown',
    action: typeof entry.action === 'string' ? entry.action : 'requeue',
    guiUrl: typeof entry.guiUrl === 'string' ? entry.guiUrl : null,
    at,
  };
}

function toastText(payload) {
  if (payload.kind === 'digest') {
    const firstLine = String(payload.summary || '').split('\n')[0] || 'Foreman daily digest';
    return { title: 'Foreman daily digest', body: firstLine };
  }
  return {
    title: payload.title || 'Foreman attention',
    body: `${payload.reason} (action: ${payload.action})`,
  };
}

// Fixed PowerShell toast script. Payload values travel only through environment variables;
// nothing is ever interpolated into this script, so a hostile title cannot inject code.
const POWERSHELL_TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$title = $env:ORCH_NOTIFY_TITLE',
  '$body = $env:ORCH_NOTIFY_BODY',
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  "$template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
  "$texts = $template.GetElementsByTagName('text')",
  "$texts.Item(0).AppendChild($template.CreateTextNode($title)) | Out-Null",
  "$texts.Item(1).AppendChild($template.CreateTextNode($body)) | Out-Null",
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($template)",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Foreman').Show($toast)",
].join('\n');

// Fixed AppleScript toast script. Payload values travel only through environment variables;
// nothing is ever interpolated into this script, so a hostile title cannot inject code.
const MACOS_TOAST_SCRIPT = [
  'set notifTitle to system attribute "ORCH_NOTIFY_TITLE"',
  'set notifBody to system attribute "ORCH_NOTIFY_BODY"',
  'display notification notifBody with title notifTitle',
].join('\n');

/**
 * Build the platform-specific toast process invocation (argv + optional env).
 * @param {any} payload
 * @param {string} [platform]
 * @returns {{argv: string[], env: Record<string, string|undefined>|null, platform: string}}
 */
export function toastProcessSpec(payload, platform = process.platform) {
  const { title, body } = toastText(payload);
  if (platform === 'win32') {
    return {
      platform,
      argv: ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', POWERSHELL_TOAST_SCRIPT],
      env: { ...childEnv(process.env), ORCH_NOTIFY_TITLE: title, ORCH_NOTIFY_BODY: body },
    };
  }
  if (platform === 'darwin') {
    return {
      platform,
      argv: ['osascript', '-e', MACOS_TOAST_SCRIPT],
      env: { ...childEnv(process.env), ORCH_NOTIFY_TITLE: title, ORCH_NOTIFY_BODY: body },
    };
  }
  return {
    platform,
    argv: ['notify-send', title, body],
    env: null,
  };
}

/**
 * Run a child process with argv only (never a shell string), no stdin unless `input` is set,
 * and a hard timeout that kills the child. Rejects on spawn failure, non-zero exit, or timeout.
 * @param {string[]} argv
 * @param {{input?: string|null, env?: any, timeoutMs?: number}} [options]
 * @returns {Promise<{code: number}>}
 */
function runProcess(argv, { input = null, env = null, timeoutMs = NOTIFY_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        shell: false,
        stdio: ['pipe', 'ignore', 'ignore'],
        env: childEnv(env ?? process.env),
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone; the timeout is the outcome either way.
      }
      reject(new Error(`command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve({ code });
      else reject(new Error(`command exited with code ${code}`));
    });
    child.stdin.on('error', () => {
      // The child closed stdin early; its exit code decides the outcome.
    });
    try {
      if (input !== null) child.stdin.end(input);
      else child.stdin.end();
    } catch {
      // The child already exited; its exit code decides the outcome.
    }
  });
}

/** Default toast channel: Windows PowerShell toast, macOS osascript, otherwise Linux notify-send. */
export async function defaultToast(payload, { timeoutMs = NOTIFY_TIMEOUT_MS, platform = process.platform, run = runProcess } = {}) {
  const spec = toastProcessSpec(payload, platform);
  if (spec.platform === 'win32' || spec.platform === 'darwin') {
    await run(spec.argv, { env: spec.env, timeoutMs });
    return;
  }
  try {
    await run(spec.argv, { timeoutMs });
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error('notify-send is not installed');
    throw error;
  }
}

/** Default command channel: argv spawn (shell: false), payload JSON on stdin, hard timeout. */
async function defaultCommand(payload, command, timeoutMs = NOTIFY_TIMEOUT_MS) {
  await runProcess(command, { input: `${JSON.stringify(payload)}\n`, timeoutMs });
}

function logNotifyError(store, actor, channel, error) {
  try {
    store.event('notify-error', {
      actor,
      data: { channel, error: String(error && error.message ? error.message : error) },
    });
  } catch {
    // Recording the failure must never break the tick.
  }
}

/**
 * Deliver one payload through every enabled channel. A channel failure is recorded as a
 * notify-error event and never throws. Returns true when at least one channel was attempted.
 * @param {any} store
 * @param {string} actor
 * @param {any} attention resolved attention settings
 * @param {any} payload
 * @param {any} opts
 * @param {number} [budgetMs]
 * @returns {Promise<boolean>}
 */
async function deliverPayload(store, actor, attention, payload, opts, budgetMs = NOTIFY_TIMEOUT_MS) {
  let attempted = false;
  const callDeadline = Date.now() + Math.max(1, budgetMs);
  if (attention.notify.toast) {
    attempted = true;
    try {
      const timeoutMs = Math.min(NOTIFY_TIMEOUT_MS, Math.max(1, callDeadline - Date.now()));
      if (opts.runToast) await opts.runToast(payload);
      else await defaultToast(payload, { timeoutMs });
    } catch (error) {
      logNotifyError(store, actor, 'toast', error);
    }
  }
  if (attention.notify.command) {
    attempted = true;
    try {
      const timeoutMs = Math.min(NOTIFY_TIMEOUT_MS, Math.max(1, callDeadline - Date.now()));
      if (opts.runCommand) await opts.runCommand(payload, attention.notify.command);
      else await defaultCommand(payload, attention.notify.command, timeoutMs);
    } catch (error) {
      logNotifyError(store, actor, 'command', error);
    }
  }
  return attempted;
}

function latestEventSeq(store, itemId, kinds) {
  if (!itemId || !kinds.length) return null;
  const placeholders = kinds.map(() => '?').join(',');
  const row = store
    .q(`SELECT seq FROM events WHERE item = ? AND kind IN (${placeholders}) ORDER BY seq DESC LIMIT 1`)
    .get(itemId, ...kinds);
  return row && Number.isSafeInteger(row.seq) ? row.seq : null;
}

function latestPlanEventSeq(store, planId, kinds) {
  if (!planId || !kinds.length) return null;
  const placeholders = kinds.map(() => '?').join(',');
  const rows = store
    .q(`SELECT seq, data_json FROM events WHERE kind IN (${placeholders}) ORDER BY seq DESC LIMIT 50`)
    .all(...kinds);
  for (const row of rows) {
    if (!Number.isSafeInteger(row.seq)) continue;
    const data = readJsonObject(row.data_json);
    if (data.plan === planId) return row.seq;
  }
  return null;
}

function eventKindsForEntry(entry) {
  if (entry.reason === 'needs-review') return ['item-needs-review'];
  if (entry.reason === 'plan-review') return ['plan-review', 'item-plan-review', 'item-awaiting-validation'];
  if (entry.reason === 'awaiting-validation' || entry.reason.startsWith('awaiting-validation:')) {
    return ['item-awaiting-validation'];
  }
  if (entry.reason.startsWith('parked:')) return ['item-parked'];
  if (entry.reason === 'integration-ci-failed') {
    return ['integration-ci-failed', 'ci-failed', 'item-awaiting-validation', 'item-integration-pending'];
  }
  if (entry.reason === 'pr-feedback-limit') {
    return ['pr-feedback-limit', 'item-parked', 'item-awaiting-validation', 'item-integration-pending'];
  }
  if (entry.reason === 'pr-feedback-pending') return ['pr-feedback-received'];
  if (entry.reason === 'delivery-blocked') return ['plan-review-rejected', 'delivery-tick', 'delivery-error'];
  if (entry.reason.startsWith('review-deferred:')) return ['review-deferred'];
  return [];
}

function entryOccurrence(store, entry) {
  let seq = null;
  if (entry.id === 'foreman' && entry.reason === 'foreman-stopped-unexpectedly') {
    const row = store.q("SELECT seq FROM events WHERE kind = 'foreman-started' ORDER BY seq DESC LIMIT 1").get();
    seq = row && Number.isSafeInteger(row.seq) ? row.seq : null;
  } else if (entry.reason === 'pending-check' && Number.isSafeInteger(entry.checkId)) {
    seq = entry.checkId;
  } else if (entry.item) {
    seq = latestEventSeq(store, entry.item, eventKindsForEntry(entry));
    if (seq === null && entry.reason.startsWith('review-deferred:') && Number.isSafeInteger(entry.reviewId)) {
      seq = entry.reviewId;
    }
  } else if (entry.plan) {
    seq = latestPlanEventSeq(store, entry.plan, eventKindsForEntry(entry));
  }
  return { since: entry.since, seq };
}

function normalizeOccurrence(value) {
  if (typeof value === 'string') return { since: value, seq: null };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return {
      since: typeof value.since === 'string' ? value.since : '',
      seq: Number.isSafeInteger(value.seq) ? value.seq : null,
    };
  }
  return null;
}

function isNewOccurrence(prevRaw, curr) {
  const prev = normalizeOccurrence(prevRaw);
  if (!prev) return true;
  if (curr.seq !== null && prev.seq !== null && curr.seq > prev.seq) return true;
  const prevMs = Date.parse(prev.since);
  const nextMs = Date.parse(curr.since);
  if (Number.isFinite(prevMs) && Number.isFinite(nextMs) && nextMs > prevMs) return true;
  if (curr.seq !== null && prev.seq === null && curr.since !== prev.since) return true;
  return false;
}

function sameOccurrence(held, activeOcc) {
  if (!held || !activeOcc) return false;
  if (typeof held.since !== 'string' || held.since !== activeOcc.since) return false;
  const heldSeq = Number.isSafeInteger(held.seq) ? held.seq : null;
  return heldSeq === activeOcc.seq;
}

function resolveDeadlineAt(startedAt, opts) {
  if (Number.isFinite(opts.deadlineMs) && opts.deadlineMs >= 0) {
    return opts.deadlineMs > 1e12 ? opts.deadlineMs : startedAt + opts.deadlineMs;
  }
  if (Number.isFinite(opts.budgetMs) && opts.budgetMs >= 0) {
    return startedAt + opts.budgetMs;
  }
  return startedAt + DEFAULT_NOTIFY_TICK_BUDGET_MS;
}

/**
 * One notification tick: reconcile the live attention set, notify once per `<itemId>:<reason>`,
 * queue during quiet hours and flush after them, and send the daily digest once per day.
 * Never throws.
 * @param {any} store
 * @param {any} cfg
 * @param {any} settings
 * @param {{now?: Date|number, deadlineMs?: number, budgetMs?: number, foremanRunning?: boolean, runToast?: (payload: any) => any, runCommand?: (payload: any, command: string[]) => any}} [opts]
 * @returns {Promise<{sent: number, queued: number, flushed: number, digestSent: boolean}>}
 */
export async function notifyTick(store, cfg, settings, opts = {}) {
  const summary = { sent: 0, queued: 0, flushed: 0, digestSent: false };
  const actor = typeof settings?.actor === 'string' && settings.actor ? settings.actor : 'foreman';
  const startedAt = Date.now();
  const deadlineAt = resolveDeadlineAt(startedAt, opts);
  try {
    const attention = resolveAttention(settings);
    const parsedNow = opts.now !== undefined && opts.now !== null
      ? (opts.now instanceof Date ? opts.now.getTime() : Number(opts.now))
      : NaN;
    const baseNowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
    const clock = () => {
      const ms = Number.isFinite(parsedNow) ? baseNowMs + Math.max(0, Date.now() - startedAt) : Date.now();
      const parts = localParts(new Date(ms));
      return {
        ms,
        at: new Date(ms).toISOString(),
        minutes: parts.minutes,
        date: parts.date,
        quiet: attention.quietHours !== null && inQuietHours(parts.minutes, attention.quietHours),
      };
    };
    const { at, quiet } = clock();
    const channelsOn = attention.notify.toast === true || attention.notify.command !== null;
    if (!channelsOn && !store.kvGet('attention:notified')) {
      return summary;
    }

    const entries = await deriveAttention(store, {
      stateRoot: cfg?.stateRoot ?? undefined,
      guiUrl: attention.guiUrl ?? undefined,
      ...(typeof opts.foremanRunning === 'boolean' ? { foremanRunning: opts.foremanRunning } : {}),
    });

    // Active set, first entry wins per de-duplication key.
    const active = new Map();
    const activeOcc = new Map();
    for (const entry of entries) {
      const key = attentionKey(entry);
      if (!active.has(key)) {
        active.set(key, entry);
        activeOcc.set(key, entryOccurrence(store, entry));
      }
    }

    // Prune keys that are no longer active, so clearing + re-parking notifies again.
    // Track monotonic SQLite event seq plus `since` per occurrence, so even a clear + re-park
    // within the same millisecond triggers a fresh notification.
    const notified = readJsonObject(store.kvGet('attention:notified'));
    let changed = false;
    for (const key of Object.keys(notified)) {
      if (!active.has(key)) {
        delete notified[key];
        changed = true;
      }
    }

    // Monotonic notification cursor (attention:seq), one step per payload first emitted.
    let seq = Number.parseInt(store.kvGet('attention:seq') || '0', 10);
    if (!Number.isSafeInteger(seq) || seq < 0) seq = 0;

    const fresh = [];
    for (const [key, entry] of active) {
      const occ = activeOcc.get(key);
      if (!Object.hasOwn(notified, key) || isNewOccurrence(notified[key], occ)) {
        fresh.push([key, entry, occ]);
      }
    }

    const queueFreshEntries = (items, stampAt) => {
      if (!items.length) return;
      const existing = readJsonArray(store.kvGet('attention:queued'));
      const byKey = new Map();
      for (const held of existing) {
        if (held && typeof held === 'object' && typeof held.key === 'string' && held.payload) {
          byKey.set(held.key, held);
        }
      }
      for (const [key, entry, occ] of items) {
        byKey.set(key, {
          key,
          since: occ.since,
          seq: occ.seq,
          payload: toPayload(entry, stampAt),
        });
        seq += 1;
        notified[key] = occ;
        summary.queued += 1;
      }
      store.kvSet('attention:queued', JSON.stringify([...byKey.values()]));
      changed = true;
    };

    if (channelsOn && quiet && fresh.length) {
      queueFreshEntries(fresh, at);
    }

    // Flush what quiet hours held back, once outside them. Payloads whose item resolved or
    // whose occurrence was superseded while queued are dropped silently; un-attempted entries
    // stay queued if the per-tick deadline or quiet hours are reached.
    if (!quiet && channelsOn) {
      const queued = readJsonArray(store.kvGet('attention:queued'));
      if (queued.length) {
        const remainingQueued = [];
        for (let i = 0; i < queued.length; i++) {
          const held = queued[i];
          if (!held || typeof held !== 'object' || typeof held.key !== 'string' || !held.payload) continue;
          const occ = activeOcc.get(held.key);
          if (!occ || !sameOccurrence(held, occ)) continue;
          if (Date.now() >= deadlineAt || clock().quiet) {
            for (let j = i; j < queued.length; j++) {
              const rem = queued[j];
              if (!rem || typeof rem !== 'object' || typeof rem.key !== 'string' || !rem.payload) continue;
              const remOcc = activeOcc.get(rem.key);
              if (remOcc && sameOccurrence(rem, remOcc)) remainingQueued.push(rem);
            }
            break;
          }
          const remainingBudget = Math.max(1, deadlineAt - Date.now());
          if (await deliverPayload(store, actor, attention, held.payload, opts, remainingBudget)) {
            summary.flushed += 1;
          }
        }
        store.kvSet('attention:queued', JSON.stringify(remainingQueued));
      }

      for (let i = 0; i < fresh.length; i++) {
        const [key, entry, occ] = fresh[i];
        if (Date.now() >= deadlineAt) break;
        const nowTick = clock();
        if (nowTick.quiet) {
          queueFreshEntries(fresh.slice(i), nowTick.at);
          break;
        }
        const payload = toPayload(entry, nowTick.at);
        const remainingBudget = Math.max(1, deadlineAt - Date.now());
        if (await deliverPayload(store, actor, attention, payload, opts, remainingBudget)) {
          seq += 1;
          notified[key] = occ;
          summary.sent += 1;
          changed = true;
        }
      }
    }

    // Daily digest: once per local day, at or after digestTime, never during quiet hours.
    // Persist the due date when quiet hours or the deadline defer delivery, including across midnight.
    if (channelsOn && attention.digestTime !== null) {
      const digestNow = clock();
      const digestMinutes = parseHHMM(attention.digestTime);
      const lastDigestDate = store.kvGet('attention:last-digest-date');
      const pendingDate = store.kvGet('attention:pending-digest-date');
      const dueToday = digestMinutes !== null && digestNow.minutes >= digestMinutes && lastDigestDate !== digestNow.date;
      if (digestNow.quiet) {
        if (dueToday && pendingDate !== digestNow.date) {
          store.kvSet('attention:pending-digest-date', digestNow.date);
        }
      } else {
        if (pendingDate && lastDigestDate === pendingDate) {
          store.kvDelete('attention:pending-digest-date');
        }
        const duePending = Boolean(pendingDate) && lastDigestDate !== pendingDate;
        if (duePending || dueToday) {
          const digestDate = dueToday ? digestNow.date : pendingDate;
          try {
            const digest = Date.now() < deadlineAt
              ? await buildDigest(store, cfg, { since: '24h', now: digestNow.ms })
              : null;
            if (digest === null || clock().quiet || Date.now() >= deadlineAt) {
              if (digestDate && pendingDate !== digestDate) {
                store.kvSet('attention:pending-digest-date', digestDate);
              }
            } else {
              const payload = {
                kind: 'digest',
                digest,
                summary: formatDigestText(digest),
                guiUrl: attention.guiUrl ?? null,
                at: digestNow.at,
              };
              const remainingBudget = Math.max(1, deadlineAt - Date.now());
              if (await deliverPayload(store, actor, attention, payload, opts, remainingBudget)) {
                store.tx(() => {
                  store.kvSet('attention:last-digest-date', digestDate);
                  if (pendingDate) store.kvDelete('attention:pending-digest-date');
                });
                summary.digestSent = true;
              }
            }
          } catch (error) {
            logNotifyError(store, actor, 'digest', error);
          }
        }
      }
    }

    if (changed) {
      store.kvSet('attention:notified', JSON.stringify(notified));
      store.kvSet('attention:seq', String(seq));
    }
    return summary;
  } catch (error) {
    logNotifyError(store, actor, 'notify', error);
    return summary;
  }
}
