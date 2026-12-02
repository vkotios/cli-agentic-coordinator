// Foreman policy: defaults, and the live, versioned copy kept in the store (DESIGN.md D2).
// A setting is read at the start of every tick, so a change applies without a restart.
import fs from 'node:fs';
import { setting } from '../config.mjs';
import { loadRoster } from '../models.mjs';
import { loadQuotaPolicy } from '../quota.mjs';
import { validateRoutingPolicy } from '../routing.mjs';
import { DEFAULT_REVIEW_SETTINGS, validateReviewSettings } from './review-settings.mjs';
import { isProjectQualified } from './canary.mjs';

export const DEFAULT_SETTINGS = {
  tickSeconds: 60,
  maxConcurrent: 1,
  paused: false,
  /** Used when an item names no route: {cli, model, flags?}. Null means the item is parked `needs-input`. */
  defaultRoute: null,
  /** Who the Foreman names itself as on claims, worktrees and runs. */
  actor: 'foreman',
  acceptanceTimeoutSeconds: 600,
  maxLogBytes: 262144,
  /** Ignored directories a worker may create without it being a scope violation (tests often make these). */
  toleratedIgnored: ['.pytest_cache/', '.mypy_cache/', '.ruff_cache/', '.cache/'],
  /** Ignored worker caches to remove before acceptance, at any depth. */
  purgeIgnored: ['__pycache__/', 'node_modules/.vite/', 'tsconfig.tsbuildinfo'],
  /** Gateway base URL (for example http://gateway.example:9000); null turns IGM event reading off. */
  igmUrl: null,
  /** The environment variable holding the gateway control key. The key itself is never stored. */
  igmKeyEnv: 'IGM_CONTROL_KEY',
  /** Overrides for the progress thresholds (see PROGRESS_DEFAULTS). */
  progress: {},
  /** Owner attention notifications (P2B-S2): opt-in toast/command channels, quiet hours, daily digest time, GUI base URL. */
  attention: { notify: { toast: false, command: null }, quietHours: null, digestTime: null, guiUrl: null },
  review: DEFAULT_REVIEW_SETTINGS,
};

export function readSettings(store) {
  const { value } = store.getSetting('foreman', {});
  const stored = value || {};
  const storedAttention =
    stored.attention && typeof stored.attention === 'object' && !Array.isArray(stored.attention) ? stored.attention : {};
  const storedNotify =
    storedAttention.notify && typeof storedAttention.notify === 'object' && !Array.isArray(storedAttention.notify)
      ? storedAttention.notify
      : {};
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    review: structuredClone(stored.review ?? DEFAULT_REVIEW_SETTINGS),
    attention: {
      ...DEFAULT_SETTINGS.attention,
      ...storedAttention,
      notify: { ...DEFAULT_SETTINGS.attention.notify, ...storedNotify },
    },
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const ATTENTION_KEYS = new Set(['notify', 'quietHours', 'digestTime', 'guiUrl']);
const NOTIFY_KEYS = new Set(['toast', 'command']);
const STRICT_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const STRICT_TIME_RANGE = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * Strictly validate an `attention` settings patch (P2B-S2). Only keys present in the patch
 * are checked, so a partial patch is fine; unknown keys and malformed values are rejected.
 * @param {any} attention
 */
export function validateAttentionSettings(attention) {
  if (!isPlainObject(attention)) throw new Error('attention must be an object');
  for (const key of Object.keys(attention)) {
    if (!ATTENTION_KEYS.has(key)) throw new Error(`unknown attention setting: ${key}`);
  }
  if (Object.hasOwn(attention, 'notify')) {
    const notify = attention.notify;
    if (!isPlainObject(notify)) throw new Error('attention.notify must be an object');
    for (const key of Object.keys(notify)) {
      if (!NOTIFY_KEYS.has(key)) throw new Error(`unknown attention.notify setting: ${key}`);
    }
    if (Object.hasOwn(notify, 'toast') && typeof notify.toast !== 'boolean') {
      throw new Error('attention.notify.toast must be a boolean');
    }
    if (Object.hasOwn(notify, 'command')) {
      const command = notify.command;
      if (
        command !== null &&
        (!Array.isArray(command) ||
          command.length === 0 ||
          !command.every((part) => typeof part === 'string' && part.length > 0))
      ) {
        throw new Error('attention.notify.command must be null or a non-empty argv array of non-empty strings');
      }
    }
  }
  if (Object.hasOwn(attention, 'quietHours')) {
    const quietHours = attention.quietHours;
    if (quietHours !== null && (typeof quietHours !== 'string' || !STRICT_TIME_RANGE.test(quietHours))) {
      throw new Error('attention.quietHours must be null or a strict "HH:MM-HH:MM" 24h range');
    }
  }
  if (Object.hasOwn(attention, 'digestTime')) {
    const digestTime = attention.digestTime;
    if (digestTime !== null && (typeof digestTime !== 'string' || !STRICT_TIME.test(digestTime))) {
      throw new Error('attention.digestTime must be null or a strict "HH:MM" 24h time');
    }
  }
  if (Object.hasOwn(attention, 'guiUrl')) {
    const guiUrl = attention.guiUrl;
    if (guiUrl !== null) {
      let parsed = null;
      try {
        parsed = new URL(guiUrl);
      } catch {
        parsed = null;
      }
      if (typeof guiUrl !== 'string' || /[\u0000-\u001f\u007f]/.test(guiUrl) || !parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
        throw new Error('attention.guiUrl must be null or an http:// or https:// URL');
      }
    }
  }
  return attention;
}

// The seam is supplied by trusted application code, never by the settings patch.
// By default, activation requires passing loop drills and project acceptance canary.
export function loadReviewFacts(store, review) {
  const routes = Object.values(review?.tiers ?? {}).some(t => t?.reviewers?.length || t?.implementers?.length);
  if (!review?.enabled) {
    return { projects: store.listProjects().map(p => p.id), roster: routes ? loadRoster().models : [],
      quota: { enabled: false }, routing: { enabled: false } };
  }
  const quota = loadQuotaPolicy();
  const file = setting('ORCH_ROUTING_POLICY', 'routingPolicy', null, { isPath: true });
  let routing = null;
  if (file) {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 262144) throw new Error('Routing policy must be a bounded regular file');
    routing = validateRoutingPolicy(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
  }
  return { projects: store.listProjects().map(p => p.id), roster: routes ? loadRoster().models : [],
    quota: quota ? { enabled: true, routes: [...quota.routes, ...quota.localRoutes] } : { enabled: false },
    routing: routing ? { enabled: true, profiles: routing.profiles } : { enabled: false } };
}

function isDisableOnlyReviewPatch(patchReview, currentReview) {
  if (!patchReview || typeof patchReview !== 'object' || Array.isArray(patchReview) || patchReview.enabled !== false) return false;
  const keys = Object.keys(patchReview);
  if (keys.length === 1) return true;
  if (!currentReview || typeof currentReview !== 'object') return false;
  return JSON.stringify({ ...currentReview, enabled: false }) === JSON.stringify({ ...patchReview, enabled: false });
}

/** @param {{loadFacts?: (store: any, review: any) => any, qualified?: (project: string, review: any) => boolean}} [trusted] */
export function saveSettings(store, patch, actor, trusted = {}) {
  const loadFacts = trusted?.loadFacts ?? loadReviewFacts;
  const qualified = trusted?.qualified ?? ((project, _review) => isProjectQualified(store, project, _review));
  for (const key of Object.keys(patch)) {
    if (!(key in DEFAULT_SETTINGS)) throw new Error(`unknown Foreman setting: ${key}`);
  }
  if (Object.hasOwn(patch, 'purgeIgnored') &&
      (!Array.isArray(patch.purgeIgnored) || !patch.purgeIgnored.every((pattern) => typeof pattern === 'string'))) {
    throw new Error('purgeIgnored must be a JSON array of strings');
  }
  if (Object.hasOwn(patch, 'attention')) validateAttentionSettings(patch.attention);
  return store.tx(() => {
    const current = store.getSetting('foreman', {}).value || {};
    const next = { ...current, ...patch };
    if (Object.hasOwn(patch, 'attention')) {
      // Deep-merge so a partial attention patch never wipes the keys it does not mention.
      const currentAttention = isPlainObject(current.attention) ? current.attention : {};
      const currentNotify = isPlainObject(currentAttention.notify) ? currentAttention.notify : {};
      const patchNotify = isPlainObject(patch.attention.notify) ? patch.attention.notify : {};
      next.attention = {
        ...DEFAULT_SETTINGS.attention,
        ...currentAttention,
        ...patch.attention,
        notify: { ...DEFAULT_SETTINGS.attention.notify, ...currentNotify, ...patchNotify },
      };
    }
    if (Object.hasOwn(patch, 'review')) {
      if (isDisableOnlyReviewPatch(patch.review, current.review)) {
        next.review = current.review && typeof current.review === 'object'
          ? { ...structuredClone(current.review), enabled: false }
          : validateReviewSettings({ enabled: false });
      } else {
        const review = validateReviewSettings(next.review, loadFacts(store, next.review));
        if (review.enabled && review.projects.some(project => qualified(project, review) !== true))
          throw new Error('invalid review settings: project qualification unavailable or stale');
        next.review = review;
      }
    }
    return store.setSetting('foreman', next, actor);
  });
}
