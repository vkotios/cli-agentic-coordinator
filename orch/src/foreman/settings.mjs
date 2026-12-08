// Foreman policy: defaults, and the live, versioned copy kept in the store (DESIGN.md D2).
// A setting is read at the start of every tick, so a change applies without a restart.
import fs from 'node:fs';
import { setting } from '../config.mjs';
import { loadRoster } from '../models.mjs';
import { loadQuotaPolicy } from '../quota.mjs';
import { validateRoutingPolicy } from '../routing.mjs';
import { DEFAULT_REVIEW_SETTINGS, validateReviewSettings } from './review-settings.mjs';
import { isProjectQualified } from './canary.mjs';
import { isProjectId } from './schema.mjs';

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
  /** Plan delivery (L1): off until `enabled` is true and `projects` names the project. */
  delivery: { enabled: false, remote: 'origin', url: null, draft: false, reviewAgents: ['coderabbitai[bot]', 'cubic-dev-ai[bot]'], ownerLogins: [], prFeedbackRounds: 3, seniorReviewFiles: 20, seniorReviewMode: 'auto', provider: 'github-gh', merge: 'owner', projects: {} },
  /** Plan integration (L3e-4): off by default; with delivery enabled for the project, reviewed plan items integrate onto the plan branch. */
  integratePlanItems: false,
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
  const storedDelivery = isPlainObject(stored.delivery) ? stored.delivery : {};
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    review: structuredClone(stored.review ?? DEFAULT_REVIEW_SETTINGS),
    attention: {
      ...DEFAULT_SETTINGS.attention,
      ...storedAttention,
      notify: { ...DEFAULT_SETTINGS.attention.notify, ...storedNotify },
    },
    delivery: { ...structuredClone(DEFAULT_SETTINGS.delivery), ...storedDelivery },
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

const DELIVERY_KEYS = new Set(['enabled', 'remote', 'url', 'draft', 'reviewAgents', 'ownerLogins', 'prFeedbackRounds', 'seniorReviewFiles', 'seniorReviewMode', 'provider', 'merge', 'projects']);
const PROJECT_DELIVERY_KEYS = new Set(['merge', 'seniorReviewMode', 'provider', 'reviewAgents', 'ownerLogins', 'url']);
const DELIVERY_REMOTE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DELIVERY_PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const DELIVERY_AGENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,38}(\[bot\])?$/;
const DELIVERY_URL_MAX = 300;
const DELIVERY_URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+$/;
const DELIVERY_URL_SCP = /^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*:\S+$/;

export function isDeliveryProvider(value) {
  return typeof value === 'string' && DELIVERY_PROVIDER.test(value);
}

/**
 * The problem with a candidate `delivery.url`, or null when it is acceptable. The URL is the
 * TRUSTED source of the remote location (the fetch never reads the repository config), so
 * only the three owner-facing forms are accepted: `https://host/path`, `ssh://[user@]host[:port]/path`
 * and the scp-like `user@host:path`. A password component (`user:pass@`) is refused in every
 * form, and so are a leading `-`, a hostname starting with `-`, a non-lowercase scheme spelling
 * (`HTTPS://` parses but git receives the original string), whitespace, control characters,
 * lengths over 300 and every other transport (`file:`, `ext::`, `fd::`, `git:`, `http:`, a bare
 * local path, ...): the fetch itself allows only https and ssh.
 * @param {unknown} url
 * @returns {string|null}
 */
export function deliveryUrlProblem(url) {
  if (typeof url !== 'string' || url.length === 0 || url.length > DELIVERY_URL_MAX) {
    return 'delivery.url must be a string of 1 to 300 characters';
  }
  if (url.startsWith('-')) return 'delivery.url must not start with "-"';
  if (/[\s\x00-\x1f\x7f]/.test(url)) return 'delivery.url must not contain whitespace or control characters';
  if (DELIVERY_URL_SCHEME.test(url)) {
    let parsed = null;
    try { parsed = new URL(url); } catch { parsed = null; }
    if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'ssh:')) {
      return 'delivery.url must be an https:// or ssh:// URL, an scp-like user@host:path, or null';
    }
    // new URL() lowercases the scheme, so HTTPS:// would pass while git receives the
    // original string: require the scheme exactly as written to be lowercase https/ssh.
    const scheme = url.slice(0, url.indexOf(':'));
    if (scheme !== 'https' && scheme !== 'ssh') {
      return 'delivery.url scheme must be lowercase https or ssh';
    }
    if (!parsed.hostname) return 'delivery.url must name a host';
    // The whole-URL '-' guard above cannot see a hostname starting with '-', which the
    // scp-like form already rejects by construction; reject it here for every scheme form.
    if (parsed.hostname.startsWith('-')) return 'delivery.url host must not start with "-"';
    if (parsed.password) return 'delivery.url must not carry a password (user:pass@ is refused)';
    return null;
  }
  // The scp-like form: the user part cannot contain ':', so no password can hide in it.
  if (DELIVERY_URL_SCP.test(url)) return null;
  return 'delivery.url must be an https:// or ssh:// URL, an scp-like user@host:path, or null';
}

function validateReviewAgentsList(agents, label) {
  if (!Array.isArray(agents) || agents.length > 20) {
    throw new Error(`${label} must be an array of at most 20 distinct login strings (optionally [bot] logins)`);
  }
  // A sparse array (holes) is refused: every index up to length-1 must be an own string
  // element, and distinctness is case-insensitive (`Bot[bot]` and `bot[bot]` collide).
  const seen = new Set();
  for (let i = 0; i < agents.length; i++) {
    const agent = agents[i];
    if (!Object.hasOwn(agents, i) || typeof agent !== 'string' || !DELIVERY_AGENT.test(agent)) {
      throw new Error(`${label} must be an array of at most 20 distinct login strings (optionally [bot] logins)`);
    }
    const key = agent.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`${label} must be an array of at most 20 distinct login strings (optionally [bot] logins)`);
    }
    seen.add(key);
  }
}

/**
 * Strictly validate a `delivery` settings patch (L1). Only keys present in the patch are
 * checked, so a partial patch is fine; unknown keys and malformed values are rejected.
 * @param {any} delivery
 */
export function validateDeliverySettings(delivery) {
  if (!isPlainObject(delivery)) throw new Error('delivery must be an object');
  for (const key of Object.keys(delivery)) {
    if (!DELIVERY_KEYS.has(key)) throw new Error(`delivery.${key}: unknown delivery setting`);
  }
  if (Object.hasOwn(delivery, 'enabled') && typeof delivery.enabled !== 'boolean') {
    throw new Error('delivery.enabled must be a boolean');
  }
  if (Object.hasOwn(delivery, 'draft') && typeof delivery.draft !== 'boolean') {
    throw new Error('delivery.draft must be a boolean');
  }
  if (Object.hasOwn(delivery, 'remote')) {
    const remote = delivery.remote;
    if (typeof remote !== 'string' || !DELIVERY_REMOTE.test(remote)) {
      throw new Error('delivery.remote must be a remote name of 1 to 64 letters, digits, dots, underscores or hyphens, starting with a letter or digit');
    }
  }
  if (Object.hasOwn(delivery, 'url')) {
    const url = delivery.url;
    if (url !== null) {
      const problem = deliveryUrlProblem(url);
      if (problem) throw new Error(problem);
    }
  }
  if (Object.hasOwn(delivery, 'reviewAgents')) {
    validateReviewAgentsList(delivery.reviewAgents, 'delivery.reviewAgents');
  }
  if (Object.hasOwn(delivery, 'ownerLogins')) {
    validateReviewAgentsList(delivery.ownerLogins, 'delivery.ownerLogins');
  }
  if (Object.hasOwn(delivery, 'prFeedbackRounds')) {
    const rounds = delivery.prFeedbackRounds;
    if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) {
      throw new Error('delivery.prFeedbackRounds must be a whole number from 1 to 10');
    }
  }
  if (Object.hasOwn(delivery, 'seniorReviewFiles')) {
    const files = delivery.seniorReviewFiles;
    if (!Number.isInteger(files) || files < 1 || files > 500) {
      throw new Error('delivery.seniorReviewFiles must be a whole number from 1 to 500');
    }
  }
  if (Object.hasOwn(delivery, 'seniorReviewMode') && !['auto', 'always'].includes(delivery.seniorReviewMode)) {
    throw new Error('delivery.seniorReviewMode must be "auto" or "always"');
  }
  if (Object.hasOwn(delivery, 'provider') && !isDeliveryProvider(delivery.provider)) {
    throw new Error('delivery.provider must be 1 to 64 letters, digits, dots, underscores or hyphens, starting with a letter or digit');
  }
  if (Object.hasOwn(delivery, 'merge') && !['owner', 'auto'].includes(delivery.merge)) {
    throw new Error('delivery.merge must be "owner" or "auto"');
  }
  if (Object.hasOwn(delivery, 'projects')) {
    const projects = delivery.projects;
    if (!isPlainObject(projects)) throw new Error('delivery.projects must be an object keyed by project id');
    for (const [id, value] of Object.entries(projects)) {
      if (!isProjectId(id)) throw new Error(`delivery.projects: ${id} is not a project id`);
      if (!isPlainObject(value)) throw new Error(`delivery.projects.${id} must be an object`);
      for (const key of Object.keys(value)) {
        if (!PROJECT_DELIVERY_KEYS.has(key)) throw new Error(`delivery.projects.${id}.${key}: unknown project delivery setting`);
      }
      if (Object.hasOwn(value, 'merge') && !['owner', 'auto'].includes(value.merge)) {
        throw new Error(`delivery.projects.${id}.merge must be "owner" or "auto"`);
      }
      if (Object.hasOwn(value, 'seniorReviewMode') && !['auto', 'always'].includes(value.seniorReviewMode)) {
        throw new Error(`delivery.projects.${id}.seniorReviewMode must be "auto" or "always"`);
      }
      if (Object.hasOwn(value, 'provider') && !isDeliveryProvider(value.provider)) {
        throw new Error(`delivery.projects.${id}.provider must be 1 to 64 letters, digits, dots, underscores or hyphens, starting with a letter or digit`);
      }
      if (Object.hasOwn(value, 'reviewAgents')) {
        validateReviewAgentsList(value.reviewAgents, `delivery.projects.${id}.reviewAgents`);
      }
      if (Object.hasOwn(value, 'ownerLogins')) {
        validateReviewAgentsList(value.ownerLogins, `delivery.projects.${id}.ownerLogins`);
      }
      if (Object.hasOwn(value, 'url') && value.url !== null) {
        const problem = deliveryUrlProblem(value.url);
        if (problem) throw new Error(problem.replace(/^delivery\.url\b/, `delivery.projects.${id}.url`));
      }
    }
  }
  return delivery;
}

/**
 * True only for a string that is a valid delivery remote name: the same pattern
 * `validateDeliverySettings` enforces for `delivery.remote` (settings are untrusted
 * data, so callers re-check before using the value).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isDeliveryRemote(value) {
  return typeof value === 'string' && DELIVERY_REMOTE.test(value);
}

function normalizeAgentLogins(raw, fallback = []) {
  const source = Array.isArray(raw) ? raw : fallback;
  const out = [];
  const seen = new Set();
  for (const entry of source) {
    if (typeof entry !== 'string' || !DELIVERY_AGENT.test(entry)) continue;
    const key = entry.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/**
 * The delivery configuration for one project, or null when delivery is not enabled for it:
 * `delivery.enabled` must be true and `projects` must carry an own key for the project
 * (so the id `constructor` never matches through the prototype). Pure: reads only the
 * settings object it is given and re-validates persisted fields safely (B14).
 * @param {any} settings
 * @param {string} projectId
 */
export function deliveryFor(settings, projectId) {
  const delivery = isPlainObject(settings?.delivery) ? settings.delivery : null;
  if (!delivery || delivery.enabled !== true) return null;
  const projects = isPlainObject(delivery.projects) ? delivery.projects : null;
  if (!projects || !Object.hasOwn(projects, projectId)) return null;
  const project = isPlainObject(projects[projectId]) ? projects[projectId] : {};

  const rawUrl = Object.hasOwn(project, 'url') ? project.url : delivery.url;
  const url = typeof rawUrl === 'string' && rawUrl && deliveryUrlProblem(rawUrl) === null ? rawUrl : null;
  const remote = isDeliveryRemote(delivery.remote) ? delivery.remote : DEFAULT_SETTINGS.delivery.remote;
  const reviewAgents = normalizeAgentLogins(
    Array.isArray(project.reviewAgents) ? project.reviewAgents : delivery.reviewAgents,
    DEFAULT_SETTINGS.delivery.reviewAgents,
  );
  const ownerLogins = normalizeAgentLogins(
    Array.isArray(project.ownerLogins) ? project.ownerLogins : delivery.ownerLogins,
    DEFAULT_SETTINGS.delivery.ownerLogins,
  );
  const prFeedbackRounds =
    Number.isInteger(delivery.prFeedbackRounds) && delivery.prFeedbackRounds >= 1 && delivery.prFeedbackRounds <= 10
      ? delivery.prFeedbackRounds
      : DEFAULT_SETTINGS.delivery.prFeedbackRounds;
  const seniorReviewFiles =
    Number.isInteger(delivery.seniorReviewFiles) && delivery.seniorReviewFiles >= 1 && delivery.seniorReviewFiles <= 500
      ? delivery.seniorReviewFiles
      : DEFAULT_SETTINGS.delivery.seniorReviewFiles;
  const rawMode = Object.hasOwn(project, 'seniorReviewMode') ? project.seniorReviewMode : delivery.seniorReviewMode;
  const seniorReviewMode = rawMode === 'always' || rawMode === 'auto' ? rawMode : DEFAULT_SETTINGS.delivery.seniorReviewMode;
  const rawProvider = Object.hasOwn(project, 'provider') ? project.provider : delivery.provider;
  const provider = isDeliveryProvider(rawProvider) ? rawProvider : DEFAULT_SETTINGS.delivery.provider;
  const rawMerge = Object.hasOwn(project, 'merge') ? project.merge : delivery.merge;
  const merge = rawMerge === 'auto' ? 'auto' : 'owner';

  return {
    remote,
    url,
    draft: delivery.draft === true,
    reviewAgents,
    ownerLogins,
    prFeedbackRounds,
    seniorReviewFiles,
    seniorReviewMode,
    provider,
    merge,
  };
}

/**
 * True only when BOTH switches hold for the project (L3e-4): the global
 * `integratePlanItems` switch is on AND delivery is enabled for the project
 * (`deliveryFor` is non-null, so `delivery.enabled` is true and `delivery.projects`
 * lists the project). Pure: reads only the settings object it is given.
 * No `delivery.url` is required here, by design: integration itself only moves local
 * refs, and the step that does need the URL -- creating the plan branch -- refuses
 * without one (plan-branch.mjs), so a project without a URL can integrate onto a
 * branch that already exists but cannot create one. Requiring the URL here would
 * disable that legitimate configuration (see the canary tests, which deliver without
 * one).
 * @param {any} settings
 * @param {string} projectId
 * @returns {boolean}
 */
export function integrationEnabledFor(settings, projectId) {
  return settings?.integratePlanItems === true && deliveryFor(settings, projectId) !== null;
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
    if (!Object.hasOwn(DEFAULT_SETTINGS, key)) throw new Error(`unknown Foreman setting: ${key}`);
  }
  if (Object.hasOwn(patch, 'purgeIgnored') &&
      (!Array.isArray(patch.purgeIgnored) || !patch.purgeIgnored.every((pattern) => typeof pattern === 'string'))) {
    throw new Error('purgeIgnored must be a JSON array of strings');
  }
  if (Object.hasOwn(patch, 'integratePlanItems') && typeof patch.integratePlanItems !== 'boolean') {
    throw new Error('integratePlanItems must be true or false');
  }
  if (Object.hasOwn(patch, 'attention')) validateAttentionSettings(patch.attention);
  if (Object.hasOwn(patch, 'delivery')) validateDeliverySettings(patch.delivery);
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
    if (Object.hasOwn(patch, 'delivery')) {
      // Deep-merge so a partial delivery patch never wipes the keys it does not mention;
      // projects and reviewAgents replace, so a project or an agent can be removed.
      const currentDelivery = isPlainObject(current.delivery) ? current.delivery : {};
      next.delivery = {
        ...DEFAULT_SETTINGS.delivery,
        ...currentDelivery,
        ...patch.delivery,
        projects: { ...(patch.delivery.projects ?? currentDelivery.projects ?? {}) },
        // reviewAgents replace, so an agent can be removed; a malformed persisted value is
        // normalised to the default instead of being spread.
        reviewAgents: [...(Array.isArray(patch.delivery.reviewAgents) ? patch.delivery.reviewAgents : Array.isArray(currentDelivery.reviewAgents) ? currentDelivery.reviewAgents : DEFAULT_SETTINGS.delivery.reviewAgents)],
        ownerLogins: [...(Array.isArray(patch.delivery.ownerLogins) ? patch.delivery.ownerLogins : Array.isArray(currentDelivery.ownerLogins) ? currentDelivery.ownerLogins : DEFAULT_SETTINGS.delivery.ownerLogins)],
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

/**
 * Strip any userinfo (`user@` or `user:pass@`) from a delivery URL before displaying or returning it (L7-4, m8).
 * @param {unknown} url
 * @returns {string | null}
 */
export function stripUrlUserinfo(url) {
  if (typeof url !== 'string' || !url) return null;
  let out = url.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/?#]*@/g, '$1');
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(out)) {
    const colon = out.indexOf(':');
    const at = colon > 0 ? out.lastIndexOf('@', colon - 1) : -1;
    if (at > 0) out = out.slice(at + 1);
  }
  return out;
}

/**
 * Preserve stored credentials / explicit project URL overrides when a caller submits back
 * redacted URLs or omits unedited per-project URL fields.
 * @param {any} patchDelivery
 * @param {any} currentDelivery
 * @param {{ restoreOmittedProjectUrl?: boolean, replaceUrls?: boolean }} [options]
 */
export function preserveRedactedDeliveryUrls(patchDelivery, currentDelivery, options = {}) {
  if (!isPlainObject(patchDelivery)) return patchDelivery;
  const restoreOmittedProjectUrl = options.restoreOmittedProjectUrl === true;
  const replaceUrls = options.replaceUrls === true;
  const cur = isPlainObject(currentDelivery) ? currentDelivery : {};
  const dPatch = { ...patchDelivery };
  if (
    !replaceUrls &&
    Object.hasOwn(dPatch, 'url') &&
    typeof dPatch.url === 'string' &&
    typeof cur.url === 'string' &&
    dPatch.url === stripUrlUserinfo(cur.url)
  ) {
    delete dPatch.url;
  }
  if (Object.hasOwn(dPatch, 'projects') && isPlainObject(dPatch.projects)) {
    /** @type {Record<string, any>} */
    const nextProjects = {};
    const curProjects = isPlainObject(cur.projects) ? cur.projects : {};
    for (const [pid, projCfg] of Object.entries(dPatch.projects)) {
      if (!isPlainObject(projCfg)) {
        nextProjects[pid] = projCfg;
        continue;
      }
      const cloneCfg = { ...projCfg };
      const curProj = curProjects[pid];
      if (isPlainObject(curProj) && Object.hasOwn(curProj, 'url')) {
        if (restoreOmittedProjectUrl && !Object.hasOwn(cloneCfg, 'url')) {
          cloneCfg.url = curProj.url;
        } else if (
          !replaceUrls &&
          typeof cloneCfg.url === 'string' &&
          typeof curProj.url === 'string' &&
          cloneCfg.url === stripUrlUserinfo(curProj.url)
        ) {
          cloneCfg.url = curProj.url;
        }
      }
      nextProjects[pid] = cloneCfg;
    }
    dPatch.projects = nextProjects;
  }
  return dPatch;
}

/**
 * Return a copy of a `delivery` settings object with global and per-project URL userinfo stripped (m8).
 * @param {any} delivery
 */
export function redactDeliverySettings(delivery) {
  if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery)) return delivery;
  const rawProjects = delivery.projects && typeof delivery.projects === 'object' && !Array.isArray(delivery.projects)
    ? delivery.projects
    : null;
  /** @type {Record<string, any> | undefined} */
  let projects;
  if (rawProjects) {
    projects = {};
    for (const [id, entry] of Object.entries(rawProjects)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      projects[id] = {
        ...entry,
        ...(Object.hasOwn(entry, 'url') ? { url: stripUrlUserinfo(entry.url) } : {}),
      };
    }
  }
  return {
    ...delivery,
    ...(Object.hasOwn(delivery, 'url') ? { url: stripUrlUserinfo(delivery.url) } : {}),
    ...(projects !== undefined ? { projects } : {}),
  };
}
