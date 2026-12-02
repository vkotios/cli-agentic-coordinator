import { canonicalId, modelIdentity } from '../models.mjs';
import { normalizeRepoPath } from '../scope.mjs';

const lensesAllowed = new Set(['security', 'silent-failure', 'tests', 'performance']);
const tiers = ['T0', 'T1', 'T2', 'T3'];
const fail = (message) => { throw new Error('Invalid review routing input: ' + message); };
const name = (v) => typeof v === 'string' && v.trim() === v && v.length > 0 && v.length <= 120;

function riskRegex(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim()) return fail('risk pattern');
  try { return new RegExp(pattern); } catch { return fail('risk pattern syntax'); }
}

function normalizedPath(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return fail('changed path');
  const p = value.replace(/\\/g, '/');
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p)) return fail('path must be repository-relative');
  const normalized = normalizeRepoPath(value, false);
  if (/^[a-zA-Z]:/.test(normalized)) return fail('path must be repository-relative');
  const parts = normalized.split('/');
  if (parts.includes('..')) return fail('path traversal');
  const result = parts.filter((part) => part && part !== '.').join('/');
  if (!result) return fail('changed path');
  return result;
}

/**
 * Pure review-route proposal. routes is an owner-ordered array of
 * {tier, cli, model, family, available, taskFit, quota}, where quota is
 * 'eligible', 'deferred', or 'unknown'. Family is an explicit known identity;
 * omit it only when independence is not required. firstReviewer is required
 * for a second review. The caller supplies fresh policy and quota facts.
 * @param {any} input
 */
export function selectReviewRoute(input) {
  if (!input || !tiers.includes(input.implementationTier) || !Number.isSafeInteger(input.cursor) || input.cursor < 0 ||
      !['standard', 'critical'].includes(input.risk) || ![1, 2].includes(input.reviewNumber) ||
      !Array.isArray(input.implementerModels) || !input.implementerModels.length || input.implementerModels.length > 64 ||
      !Array.isArray(input.routes) || input.routes.length > 128 || !Array.isArray(input.riskPaths) || input.riskPaths.length > 32 ||
      !Array.isArray(input.changedPaths) || input.changedPaths.length > 512) return fail('missing or invalid policy facts');
  const models = input.implementerModels;
  if (models.some(m => !m || !name(m.model) || (m.family != null && !name(m.family)))) return fail('implementer identity');
  const first = input.firstReviewer;
  if (input.reviewNumber === 2 && (!first || !name(first.model) || (first.family != null && !name(first.family)))) return fail('second review needs first reviewer identity');
  if (input.reviewNumber === 1 && first != null) return fail('unexpected first reviewer');
  const paths = [...new Set(input.changedPaths.map(normalizedPath))];
  const hits = [];
  for (const rule of input.riskPaths) {
    if (!rule || !name(rule.reason) || !Array.isArray(rule.lenses) ||
        new Set(rule.lenses).size !== rule.lenses.length || rule.lenses.some(l => !lensesAllowed.has(l))) return fail('risk rule');
    const regex = riskRegex(rule.pattern);
    const matchedPaths = paths.filter(p => regex.test(p));
    if (matchedPaths.length) hits.push({pattern: rule.pattern, reason: rule.reason, lenses: [...rule.lenses], paths: matchedPaths});
  }
  const tier = tiers[Math.min(3, tiers.indexOf(input.implementationTier) + 1 + (hits.length ? 1 : 0))];
  const strict = input.risk === 'critical' || input.implementationTier === 'T3';
  const identities = first ? [...models, first] : models;
  const familyMap = new Map();
  for (const m of [...identities, ...input.routes]) {
    if (!m || !name(m.model) || (m.family != null && !name(m.family))) return fail('model identity');
    const id = modelIdentity(m.model);
    if (!id) return fail('model identity');
    if (m.family) {
      const family = m.family.toLowerCase();
      if (familyMap.has(id) && familyMap.get(id) !== family) return fail('conflicting model families');
      familyMap.set(id, family);
    }
  }
  const familyFor = (m) => familyMap.get(modelIdentity(m.model)) ?? null;
  if (strict && models.some(m => !familyFor(m))) return fail('known families required');
  if (first && !familyFor(first)) return fail('second review needs first reviewer identity');
  const excluded = new Set(identities.map(m => modelIdentity(m.model)));
  const implementerFamilies = new Set(models.map(familyFor).filter(Boolean));
  const firstFamily = first ? familyFor(first) : null;
  const seen = new Set();
  const candidates = input.routes.map(route => {
    if (!tiers.includes(route.tier) || !name(route.cli) || ![true, false, null].includes(route.available) ||
        ![true, false, null].includes(route.taskFit) || !['eligible', 'deferred', 'unknown'].includes(route.quota)) return fail('route facts');
    const key = JSON.stringify([route.tier, route.cli, canonicalId(route.model)]);
    if (seen.has(key)) return fail('duplicate route');
    seen.add(key);
    const family = familyFor(route);
    let reason = null;
    if (route.tier !== tier) reason = 'wrong tier';
    else if (excluded.has(modelIdentity(route.model))) reason = 'model already implemented or reviewed';
    else if (route.available === false || route.taskFit === false) reason = 'unavailable or task-incompatible';
    else if ((strict || first || hits.length) && !family) reason = 'family unknown';
    else if ((strict && implementerFamilies.has(family)) || (firstFamily && family === firstFamily)) reason = 'independent family required';
    else if (route.available === null || route.taskFit === null || route.quota === 'unknown') reason = 'policy facts unknown';
    else if (route.quota === 'deferred') reason = 'quota deferred';
    return {route, reason, differentFamily: !!family && !implementerFamilies.has(family)};
  });
  const eligible = candidates.filter(c => !c.reason);
  const preferred = eligible.filter(c => c.differentFamily);
  const pool = preferred.length ? preferred : eligible;
  const selected = pool.length ? pool[input.cursor % pool.length].route : null;
  const status = selected ? 'selected' : candidates.some(c => c.reason === 'policy facts unknown' || c.reason === 'family unknown') ? 'policy-unknown' :
    candidates.some(c => c.reason === 'quota deferred') ? 'quota-deferred' : 'no-eligible-route';
  return {status, tier, selected, candidates, riskHits: hits, lenses: [...new Set(hits.flatMap(h => h.lenses))],
    requiresSecondReviewer: hits.length > 0, reason: selected ? 'Eligible route selected by family preference and rotation' : status};
}
