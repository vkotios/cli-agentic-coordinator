// Work-item schema for the Foreman (DESIGN.md section 3.4). Pure: no I/O, no clock.
//
// `validateItem` never throws on bad input; it returns every problem at once so a frontier
// session or the GUI form can fix them in one round. An item with no acceptance check is
// refused: the Foreman only runs work that can be checked mechanically or is explicitly
// marked for review.

import crypto from 'node:crypto';
import { validateTask } from '../routing.mjs';

export const STATES = ['ready', 'blocked', 'running', 'verifying', 'reviewing', 'awaiting-validation', 'needs-review', 'integration-pending', 'integrated', 'parked', 'done', 'archived'];
export const DOMAINS = ['code', 'academic', 'work'];
export const SIZES = ['XS', 'S', 'M'];
export const LATENCIES = ['blocking', 'today', 'whenever'];
export const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
export const REVIEWS = ['full', 'light'];
export const PARK_TAGS = ['spec-ambiguous', 'flaky-test', 'timeout', 'scope-violation', 'capability-wall', 'needs-input', 'check-failed', 'setup-failed', 'operator', 'review-breach', 'review-failed', 'review-unresolved', 'base-stale'];
export const ACCEPTANCE_KINDS = ['command', 'validator', 'rubric'];

export const MAX_HANDOFF_BYTES = 64 * 1024;
export const MAX_ACCEPTANCE = 16;
export const MAX_ALLOWLIST = 200;
export const MAX_OUT_OF_SCOPE = 20;
export const MAX_OUT_OF_SCOPE_TEXT = 200;
export const MAX_PLAN_ITEMS = 200;
export const MAX_GOAL_TEXT = 2000;

/** sha256 hex of a UTF-8 string; approvals and plan hashes are bound to content, never to a row id. */
export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** Deterministic JSON (object keys sorted recursively) so a plan's sha256 is stable. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The canonical plan payload that a plan's sha256 is computed over. */
export function planCanonical(plan) {
  return { project: plan.project, goal: plan.goal, items: plan.items.map((e) => ({ id: e.localId, ...e.item })) };
}

export function planSha256(plan) {
  return sha256Hex(canonicalJson(planCanonical(plan)));
}
const ID = /^[a-z0-9][a-z0-9-]{0,30}$/;
const ITEM_ID = /^[a-z0-9][a-z0-9-]{0,30}-\d{4,}$/;

/** Allowed state transitions. The store refuses anything else. */
export const TRANSITIONS = {
  ready: ['running', 'blocked', 'parked', 'archived'],
  blocked: ['ready', 'parked', 'archived'],
  running: ['verifying', 'parked', 'ready'],
  verifying: ['needs-review', 'reviewing', 'done', 'parked', 'ready', 'awaiting-validation', 'integration-pending'],
  reviewing: ['needs-review', 'ready', 'parked', 'awaiting-validation', 'integration-pending'],
  'awaiting-validation': ['needs-review', 'ready', 'parked'],
  'needs-review': ['done', 'parked', 'ready', 'archived', 'reviewing'],
  'integration-pending': ['integrated', 'ready', 'parked', 'awaiting-validation'],
  integrated: ['done', 'ready', 'parked', 'archived'],
  parked: ['ready', 'archived', 'reviewing', 'needs-review'],
  done: ['archived'],
  archived: [],
};

/** Plan states whose items may still dispatch: the plan is approved or being delivered. */
export const LIVE_PLAN_STATES = Object.freeze(['approved', 'integrating', 'plan-review', 'pr-open']);

/** True only for a plan state whose items are still live (dispatchable). */
export function isLivePlanState(state) {
  return LIVE_PLAN_STATES.includes(state);
}

/** Plan states of a plan that is being delivered: its branch exists or is about to. */
export const DELIVERING_PLAN_STATES = Object.freeze(['integrating', 'plan-review', 'pr-open']);

/** True only for a plan state that is being delivered (its branch exists or is about to). */
export function isDeliveringPlanState(state) {
  return DELIVERING_PLAN_STATES.includes(state);
}

/** The delivery event vocabulary (L1): every event kind plan delivery may write. */
export const DELIVERY_EVENT_KINDS = Object.freeze([
  'item-integration-pending',
  'item-integrated',
  'integration-ci-failed',
  'ci-failed',
  'ci-passed',
  'pr-feedback-limit',
  'plan-review',
  'plan-merged',
  'delivery-started',
  'delivery-finished',
  'plan-branch-created',
  'plan-abandoned',
  'plan-head-advanced',
]);

export function isProjectId(value) {
  return typeof value === 'string' && ID.test(value);
}

export function isItemId(value) {
  return typeof value === 'string' && ITEM_ID.test(value);
}

export const SETUP_DEFAULT_TIMEOUT_S = 900;
export const SETUP_MAX_TIMEOUT_S = 3600;
export const SETUP_MAX_ARGV = 32;

/**
 * A project's setup command: one argv list (never a shell string) that runs once in each fresh
 * worktree before the worker starts, for example `["npm","ci"]`. Returns `{ok, setup, error}`;
 * `setup` is `{argv, timeout_s}` or null (clear it).
 * @param {unknown} argv an array of strings, or null / [] to clear
 * @param {unknown} [timeoutS]
 */
export function validateSetup(argv, timeoutS) {
  if (argv === null || argv === undefined || (Array.isArray(argv) && argv.length === 0)) return { ok: true, setup: null, error: null };
  if (!Array.isArray(argv) || argv.length > SETUP_MAX_ARGV || !argv.every((a) => typeof a === 'string' && a.length > 0 && a.length <= 4096 && !a.includes('\0'))) {
    return { ok: false, setup: null, error: `setup must be a JSON array of 1 to ${SETUP_MAX_ARGV} non-empty strings, for example ["npm","ci"]` };
  }
  const seconds = timeoutS === undefined || timeoutS === null || timeoutS === '' ? SETUP_DEFAULT_TIMEOUT_S : Number(timeoutS);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > SETUP_MAX_TIMEOUT_S) {
    return { ok: false, setup: null, error: `setup timeout must be a whole number of seconds from 1 to ${SETUP_MAX_TIMEOUT_S}` };
  }
  return { ok: true, setup: { argv: [...argv], timeout_s: seconds }, error: null };
}

const isString = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

function relativePath(p) {
  if (typeof p !== 'string' || !p || p.length > 300 || p.includes('\0')) return false;
  if (/^([a-zA-Z]:|[\\/])/.test(p)) return false; // absolute
  return !p.split(/[\\/]/).some((part) => part === '..');
}

function validateAcceptance(list, errors) {
  if (!Array.isArray(list) || list.length === 0) {
    errors.push('acceptance: at least one acceptance check is required (a command, a validator or a rubric); an item with none is refused');
    return [];
  }
  if (list.length > MAX_ACCEPTANCE) errors.push(`acceptance: at most ${MAX_ACCEPTANCE} checks`);
  const out = [];
  list.slice(0, MAX_ACCEPTANCE).forEach((check, i) => {
    const at = `acceptance[${i}]`;
    if (!check || typeof check !== 'object' || Array.isArray(check)) {
      errors.push(`${at}: must be an object`);
      return;
    }
    if (!ACCEPTANCE_KINDS.includes(check.kind)) {
      errors.push(`${at}.kind: must be one of ${ACCEPTANCE_KINDS.join(', ')}`);
      return;
    }
    if (check.kind === 'rubric') {
      if (!isString(check.text, 4000)) errors.push(`${at}.text: a rubric needs its text (at most 4000 characters)`);
      else out.push({ kind: 'rubric', text: check.text.trim() });
      return;
    }
    // command and validator: argv only, never a shell string.
    if (!Array.isArray(check.argv) || check.argv.length === 0 || check.argv.length > 64 || check.argv.some((a) => typeof a !== 'string' || !a || a.includes('\0') || a.length > 2000)) {
      errors.push(`${at}.argv: a non-empty array of non-empty strings (no shell string)`);
      return;
    }
    if (check.cwd !== undefined && !relativePath(check.cwd) && check.cwd !== '.') errors.push(`${at}.cwd: a relative path inside the worktree`);
    const entry = { kind: check.kind, argv: check.argv.slice() };
    if (check.cwd !== undefined) entry.cwd = check.cwd;
    if (check.timeout_s !== undefined) {
      if (!Number.isInteger(check.timeout_s) || check.timeout_s < 1 || check.timeout_s > 3600) errors.push(`${at}.timeout_s: a whole number from 1 to 3600`);
      else entry.timeout_s = check.timeout_s;
    }
    out.push(entry);
  });
  return out;
}

/**
 * @param {any} raw
 * @returns {{ok:true, item:any, errors:[]} | {ok:false, item:null, errors:string[]}}
 */
export function validateItem(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, item: null, errors: ['the item must be a JSON object'] };
  const known = new Set(['project', 'title', 'domain', 'goal_ref', 'allowlist', 'acceptance', 'context_budget', 'size', 'capability', 'latency',
    'priority', 'depends_on', 'review', 'handoff', 'route', 'notes', 'class', 'task', 'out_of_scope']);
  for (const key of Object.keys(raw)) if (!known.has(key)) errors.push(`${key}: unknown field`);

  if (!isProjectId(raw.project)) errors.push('project: a registered project id (lowercase letters, digits, hyphen; at most 31 characters)');
  if (!isString(raw.title, 200)) errors.push('title: required, at most 200 characters');
  const domain = raw.domain ?? 'code';
  if (!DOMAINS.includes(domain)) errors.push(`domain: one of ${DOMAINS.join(', ')}`);
  const size = raw.size ?? raw.task?.size ?? 'S';
  if (!SIZES.includes(size)) errors.push(`size: one of ${SIZES.join(', ')}`);
  const latency = raw.latency ?? 'whenever';
  if (!LATENCIES.includes(latency)) errors.push(`latency: one of ${LATENCIES.join(', ')}`);
  const priority = raw.priority ?? 'P2';
  if (!PRIORITIES.includes(priority)) errors.push(`priority: one of ${PRIORITIES.join(', ')}`);
  const review = raw.review ?? 'full';
  if (!REVIEWS.includes(review)) errors.push(`review: one of ${REVIEWS.join(', ')}`);
  if (raw.class !== undefined && !['C1', 'C2', 'C3', 'C4'].includes(raw.class)) errors.push('class: one of C1, C2, C3, C4');
  let goalRef = null;
  if (raw.goal_ref !== undefined && raw.goal_ref !== null) {
    if (!isString(raw.goal_ref, 80)) errors.push('goal_ref: a goal id, at most 80 characters');
    else goalRef = raw.goal_ref.trim();
  }
  const contextBudget = raw.context_budget ?? 32000;
  if (!Number.isInteger(contextBudget) || contextBudget < 1000 || contextBudget > 262144) errors.push('context_budget: a whole number of tokens from 1000 to 262144');
  if (raw.capability !== undefined && !isString(raw.capability, 80)) errors.push('capability: at most 80 characters');
  let task = null;
  if (raw.task !== undefined) {
    try {
      task = validateTask(raw.task);
      if (task.class === 'C0') errors.push('task: C0 requires a deterministic action route');
      if (task.size !== size || (raw.class !== undefined && task.class !== raw.class) || (raw.capability !== undefined && task.capability !== raw.capability)) errors.push('task: size, class and capability must match the corresponding item fields');
    } catch (e) { errors.push(`task: ${e.message}`); }
  }

  let allowlist = [];
  if (!Array.isArray(raw.allowlist) || raw.allowlist.length === 0) errors.push('allowlist: the files the worker may change (the scope guard input); at least one path');
  else if (raw.allowlist.length > MAX_ALLOWLIST) errors.push(`allowlist: at most ${MAX_ALLOWLIST} paths`);
  else {
    const bad = raw.allowlist.filter((p) => !relativePath(p));
    if (bad.length) errors.push(`allowlist: relative paths inside the repository only (no absolute paths, no ".."): ${bad.slice(0, 3).map(String).join(', ')}`);
    else allowlist = [...new Set(raw.allowlist)];
  }

  const acceptance = validateAcceptance(raw.acceptance, errors);

  let dependsOn = [];
  if (raw.depends_on !== undefined) {
    if (!Array.isArray(raw.depends_on) || raw.depends_on.some((d) => !isItemId(d))) errors.push('depends_on: a list of item ids');
    else dependsOn = [...new Set(raw.depends_on)];
  }

  let outOfScope = null;
  if (raw.out_of_scope !== undefined && raw.out_of_scope !== null) {
    if (!Array.isArray(raw.out_of_scope) || raw.out_of_scope.length > MAX_OUT_OF_SCOPE) {
      errors.push(`out_of_scope: an array of at most ${MAX_OUT_OF_SCOPE} strings`);
    } else if (raw.out_of_scope.some((x) => typeof x !== 'string' || !x.trim() || x.length > MAX_OUT_OF_SCOPE_TEXT)) {
      errors.push(`out_of_scope: each entry is a non-empty string of at most ${MAX_OUT_OF_SCOPE_TEXT} characters`);
    } else outOfScope = [...new Set(raw.out_of_scope.map((x) => x.trim()))];
  }

  if (!isString(raw.handoff, MAX_HANDOFF_BYTES)) errors.push(`handoff: the worker's instructions, required, at most ${MAX_HANDOFF_BYTES} characters`);

  let route = null;
  if (raw.route !== undefined && raw.route !== null) {
    if (typeof raw.route !== 'object' || !isString(raw.route.cli, 40) || !isString(raw.route.model, 200)) errors.push('route: {cli, model} when given');
    else if (raw.route.flags !== undefined && (!Array.isArray(raw.route.flags) || raw.route.flags.length > 20 || raw.route.flags.some((f) => typeof f !== 'string' || !f || f.length > 200))) errors.push('route.flags: at most 20 non-empty strings');
    else route = { cli: raw.route.cli, model: raw.route.model, ...(raw.route.flags ? { flags: raw.route.flags } : {}) };
  }
  if (raw.notes !== undefined && !isString(raw.notes, 2000)) errors.push('notes: at most 2000 characters');

  if (errors.length) return { ok: false, item: null, errors };
  return {
    ok: true,
    errors: [],
    item: {
      project: raw.project,
      title: raw.title.trim(),
      domain,
      goal_ref: goalRef,
      allowlist,
      acceptance,
      context_budget: contextBudget,
      size,
      capability: raw.capability ?? null,
      latency,
      priority,
      depends_on: dependsOn,
      review,
      ...(raw.class !== undefined ? { class: raw.class } : {}),
      ...(task ? { task, class: task.class, capability: task.capability } : {}),
      handoff: raw.handoff,
      route,
      notes: raw.notes ?? null,
      ...(outOfScope ? { out_of_scope: outOfScope } : {}),
    },
  };
}

/** Does the item need a person or a frontier session to judge the result (no command can)? */
export function needsReview(item) {
  return item.acceptance.some((c) => c.kind === 'rubric') || item.review === 'full';
}

// ---- whole-plan (batch) validation ------------------------------------------------------

const LOCAL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

const normalizeAllowlistPath = (p) => {
  // Unicode-normalize first: canonically equivalent spellings (NFC vs NFD) must compare
  // equal, or a scope check and a seam overlap check can disagree about the same file.
  const trailingSlash = /[/\\]$/.test(String(p));
  const parts = String(p).normalize('NFC').replace(/\\/g, '/').split('/').filter((seg) => seg && seg !== '.');
  return parts.join('/') + (trailingSlash && parts.length ? '/' : '');
};

/** Do two allowlist paths touch the same file or directory? */
/**
 * Whether two allowlist paths overlap (same path, or one contains the other). A path
 * that fails to normalise overlaps everything: failing closed is safer than silently
 * skipping a predecessor's checks. `caseInsensitive` is the repository's verified
 * case mode (`core.ignorecase`): on a case-insensitive filesystem the same file can
 * be named two ways, and those must count as the same path.
 * @param {string} a
 * @param {string} b
 * @param {boolean} [caseInsensitive]
 */
export function pathsOverlap(a, b, caseInsensitive = false) {
  const pa = normalizeAllowlistPath(a);
  const pb = normalizeAllowlistPath(b);
  if (!pa || !pb) return true;
  const ca = caseInsensitive ? pa.toLowerCase() : pa;
  const cb = caseInsensitive ? pb.toLowerCase() : pb;
  const na = ca.endsWith('/') ? ca : `${ca}/`;
  const nb = cb.endsWith('/') ? cb : `${cb}/`;
  return ca === cb || na.startsWith(nb) || nb.startsWith(na);
}

/**
 * Validate a whole plan batch at once: `{ project, goal: { id, text }, items: [...] }`.
 * Batch items carry a local `id` and may reference each other (or existing items) in
 * `depends_on`. `ctx` supplies the store lookups: `lookupItem(id)` returns
 * `{ project, state, allowlist }` for an existing item or null, and `openItems(project)`
 * returns the project's existing items that are not done/archived. Nothing is inserted by
 * this function; on any error every problem is reported together and `plan` is null.
 * @param {any} raw
 * @param {{lookupItem?: (id: string) => any, openItems?: (project: string) => any[]}} [ctx]
 * @returns {{ok: true, errors: [], plan: {project: string, goal: {id: string, text: string}, items: {localId: string, item: any}[]}} | {ok: false, errors: string[], plan: null}}
 */
export function validatePlan(raw, ctx = {}) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['the plan must be a JSON object: { project, goal: { id, text }, items: [...] }'], plan: null };
  }
  if (!isProjectId(raw.project)) errors.push('project: a registered project id (lowercase letters, digits, hyphen; at most 31 characters)');
  let goalId = null, goalText = null;
  const goal = raw.goal;
  if (!goal || typeof goal !== 'object' || Array.isArray(goal)) errors.push('goal: an object { id, text } is required');
  else {
    if (!isString(goal.id, 80)) errors.push('goal.id: a goal id, at most 80 characters');
    else goalId = goal.id.trim();
    if (!isString(goal.text, MAX_GOAL_TEXT)) errors.push(`goal.text: required, at most ${MAX_GOAL_TEXT} characters`);
    else goalText = goal.text;
  }
  if (!Array.isArray(raw.items) || raw.items.length === 0) errors.push('items: a non-empty array of batch items');
  else if (raw.items.length > MAX_PLAN_ITEMS) errors.push(`items: at most ${MAX_PLAN_ITEMS} items per plan`);

  // Pass 1: collect the local ids (unique, non-empty, not colliding with a real item id).
  const localIds = new Map();
  if (Array.isArray(raw.items)) {
    raw.items.forEach((rawItem, i) => {
      const id = rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem) ? rawItem.id : undefined;
      if (typeof id !== 'string' || !LOCAL_ID.test(id.trim())) errors.push(`items[${i}].id: a local batch id (1-40 letters, digits, "_" or "-")`);
      else if (localIds.has(id.trim())) errors.push(`items[${i}].id: duplicate local id "${id.trim()}"`);
      else if (ITEM_ID.test(id.trim()) && ctx.lookupItem && ctx.lookupItem(id.trim())) errors.push(`items[${i}].id: "${id.trim()}" collides with an existing item id`);
      else localIds.set(id.trim(), i);
    });
  }

  // Pass 2: validate each item and resolve its dependencies.
  /** @type {{localId: string|null, item: any, deps: string[]}[]} */
  const entries = [];
  if (Array.isArray(raw.items)) {
    raw.items.forEach((rawItem, i) => {
      const at = `items[${i}]`;
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return; // already reported in pass 1
      const { id, depends_on, ...rest } = rawItem;
      const localId = typeof id === 'string' && LOCAL_ID.test(id.trim()) && localIds.get(id.trim()) === i ? id.trim() : null;
      const label = localId ? `${at} (${localId})` : at;
      if (rest.project !== undefined && rest.project !== raw.project) errors.push(`${label}.project: the plan's project applies to every item`);
      if (goalId && rest.goal_ref !== undefined && rest.goal_ref !== null && String(rest.goal_ref).trim() !== goalId) {
        errors.push(`${label}.goal_ref: must match the plan's goal "${goalId}" (or be omitted)`);
      }
      const checked = validateItem({ ...rest, project: raw.project });
      if (!checked.ok) {
        for (const e of checked.errors) errors.push(`${label}: ${e}`);
        return;
      }
      const deps = [];
      if (depends_on !== undefined) {
        if (!Array.isArray(depends_on) || depends_on.some((d) => typeof d !== 'string' || !d.trim() || d.length > 40)) {
          errors.push(`${label}.depends_on: a list of local ids or existing item ids`);
        } else {
          for (const d of [...new Set(depends_on.map((x) => x.trim()))]) {
            if (localIds.has(d)) deps.push(d);
            else if (ITEM_ID.test(d)) {
              const existing = ctx.lookupItem ? ctx.lookupItem(d) : null;
              if (!existing) errors.push(`${label}.depends_on: no such item ${d}`);
              else if (isProjectId(raw.project) && existing.project !== raw.project) errors.push(`${label}.depends_on: ${d} belongs to another project`);
              else deps.push(d);
            } else errors.push(`${label}.depends_on: unknown dependency "${d}" (not a local id, not an existing item)`);
          }
        }
      }
      if (!checked.item.acceptance.some((c) => c.kind === 'command')) errors.push(`${label}: acceptance needs at least one command check (kind "command")`);
      entries.push({ localId, item: { ...checked.item, depends_on: deps }, deps });
    });
  }

  // Cycle detection over the batch-local dependency graph.
  const byLocal = new Map(entries.filter((e) => e.localId).map((e) => [e.localId, e]));
  const color = new Map();
  const visit = (id, path) => {
    if (color.get(id) === 2) return;
    if (color.get(id) === 1) { errors.push(`items: dependency cycle: ${[...path, id].join(' -> ')}`); return; }
    color.set(id, 1);
    for (const d of byLocal.get(id)?.deps ?? []) if (byLocal.has(d)) visit(d, [...path, id]);
    color.set(id, 2);
  };
  for (const id of byLocal.keys()) visit(id, []);

  // Transitive closure (local and store deps) per batch item.
  const reachOf = (id) => {
    const out = new Set();
    const stack = [...(byLocal.get(id)?.deps ?? [])];
    while (stack.length) {
      const d = stack.pop();
      if (out.has(d)) continue;
      out.add(d);
      if (byLocal.has(d)) for (const dd of byLocal.get(d).deps) stack.push(dd);
    }
    return out;
  };

  // Overlapping allowlists may not be free to run concurrently unless ordered by a dependency.
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i], b = entries[j];
      if (!a.localId || !b.localId) continue;
      if (!a.item.allowlist.some((p) => b.item.allowlist.some((q) => pathsOverlap(p, q)))) continue;
      if (!reachOf(a.localId).has(b.localId) && !reachOf(b.localId).has(a.localId)) {
        errors.push(`items: "${a.localId}" and "${b.localId}" have overlapping allowlists but no dependency between them; order them with depends_on`);
      }
    }
  }
  if (ctx.openItems && isProjectId(raw.project)) {
    for (const e of entries) {
      for (const s of ctx.openItems(raw.project) || []) {
        if (!e.item.allowlist.some((p) => (s.allowlist || []).some((q) => pathsOverlap(p, q)))) continue;
        const ordered = e.localId ? reachOf(e.localId).has(s.id) : false;
        if (!ordered) errors.push(`items${e.localId ? ` "${e.localId}"` : ''}: allowlist overlaps open item ${s.id}; depend on it first`);
      }
    }
  }

  if (errors.length) return { ok: false, errors, plan: null };
  return {
    ok: true,
    errors: [],
    plan: {
      project: raw.project,
      goal: { id: goalId, text: goalText },
      items: entries.map((e) => ({ localId: e.localId, item: e.item })),
    },
  };
}
