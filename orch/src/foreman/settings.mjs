// Foreman policy: defaults, and the live, versioned copy kept in the store (DESIGN.md D2).
// A setting is read at the start of every tick, so a change applies without a restart.
import fs from 'node:fs';
import { setting } from '../config.mjs';
import { loadRoster } from '../models.mjs';
import { loadQuotaPolicy } from '../quota.mjs';
import { validateRoutingPolicy } from '../routing.mjs';
import { DEFAULT_REVIEW_SETTINGS, validateReviewSettings } from './review-settings.mjs';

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
  review: DEFAULT_REVIEW_SETTINGS,
};

export function readSettings(store) {
  const { value } = store.getSetting('foreman', {});
  return { ...DEFAULT_SETTINGS, ...(value || {}), review: structuredClone(value?.review ?? DEFAULT_REVIEW_SETTINGS) };
}

// The seam is supplied by trusted application code, never by the settings patch.
// Until a qualification provider exists, activation fails closed.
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

/** @param {{loadFacts: (store: any, review: any) => any, qualified?: (project: string, review: any) => boolean}} [trusted] */
export function saveSettings(store, patch, actor, trusted = { loadFacts: loadReviewFacts, qualified: () => false }) {
  for (const key of Object.keys(patch)) {
    if (!(key in DEFAULT_SETTINGS)) throw new Error(`unknown Foreman setting: ${key}`);
  }
  if (Object.hasOwn(patch, 'purgeIgnored') &&
      (!Array.isArray(patch.purgeIgnored) || !patch.purgeIgnored.every((pattern) => typeof pattern === 'string'))) {
    throw new Error('purgeIgnored must be a JSON array of strings');
  }
  return store.tx(() => {
    const current = store.getSetting('foreman', {}).value || {};
    const next = { ...current, ...patch };
    if (Object.hasOwn(patch, 'review')) {
      if (isDisableOnlyReviewPatch(patch.review, current.review)) {
        next.review = current.review && typeof current.review === 'object'
          ? { ...structuredClone(current.review), enabled: false }
          : validateReviewSettings({ enabled: false });
      } else {
        const review = validateReviewSettings(next.review, trusted.loadFacts(store, next.review));
        if (review.enabled && review.projects.some(project => trusted.qualified?.(project, review) !== true))
          throw new Error('invalid review settings: project qualification unavailable or stale');
        next.review = review;
      }
    }
    return store.setSetting('foreman', next, actor);
  });
}
