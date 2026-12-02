// Pure review policy validation. All registry and policy data is supplied by the caller.
import { canonicalId, modelIdentity } from '../models.mjs';
import { isProjectId } from './schema.mjs';
import { compileSafePattern } from './task-routing.mjs';

export const DEFAULT_REVIEW_SETTINGS = Object.freeze({
  enabled: false, projects: [], riskPaths: {}, capability: null,
  tiers: { T1: { reviewers: [], implementers: [] }, T2: { reviewers: [], implementers: [] }, T3: { reviewers: [], implementers: [] } },
  maxConcurrent: 2, maxFailedAttempts: 3, improvementRounds: 1,
  improvementFollowUps: 1, improvementEscalation: true, escalationCorrections: 1,
  acceptanceFailuresSendBack: true,
});

const lenses = ['security', 'silent-failure', 'tests', 'performance'];
const tiers = ['T1', 'T2', 'T3'];
const fail = message => { throw new Error(`invalid review settings: ${message}`); };
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
function keys(value, allowed, name) {
  if (!object(value) || Object.keys(value).some(k => !allowed.includes(k))) fail(`${name} has unknown fields or is not an object`);
}
const nonempty = v => typeof v === 'string' && v.trim().length > 0;

/** Validate a review settings object (undefined means a legacy installation).
 * facts: { projects: string[], roster: model[], quota: {enabled, routes},
 * routing: {enabled, profiles} }. Routes and profiles are already validated policy facts.
 * This does not check project canary or drill readiness.
 */
export function validateReviewSettings(raw = undefined, facts = {}) {
  if (raw === undefined) raw = {};
  keys(raw, Object.keys(DEFAULT_REVIEW_SETTINGS), 'review');
  const out = { ...structuredClone(DEFAULT_REVIEW_SETTINGS), ...structuredClone(raw) };
  for (const k of ['enabled', 'improvementEscalation', 'acceptanceFailuresSendBack'])
    if (typeof out[k] !== 'boolean') fail(`${k} must be boolean`);
  for (const k of ['maxConcurrent', 'maxFailedAttempts', 'improvementRounds', 'improvementFollowUps', 'escalationCorrections'])
    if (!Number.isSafeInteger(out[k]) || out[k] < 1 || out[k] > 1000) fail(`${k} must be an integer from 1 to 1000`);
  if (out.capability !== null && !nonempty(out.capability)) fail('capability must be a nonempty string or null');
  if (!Array.isArray(out.projects) || new Set(out.projects).size !== out.projects.length || out.projects.some(p => !isProjectId(p))) fail('projects must contain distinct project ids');
  if (out.projects.length && (!Array.isArray(facts.projects) || out.projects.some(p => !facts.projects.includes(p)))) fail('projects must be registered');
  keys(out.riskPaths, Object.keys(out.riskPaths ?? {}), 'riskPaths');
  for (const [project, paths] of Object.entries(out.riskPaths)) {
    if (!isProjectId(project) || !Array.isArray(paths) || paths.length > 32 || !Array.isArray(facts.projects) || !facts.projects.includes(project)) fail('riskPaths requires registered project ids and bounded lists');
    for (const entry of paths) {
      keys(entry, ['pattern', 'reason', 'lenses'], 'risk path');
      if (!nonempty(entry.pattern) || !nonempty(entry.reason) || !Array.isArray(entry.lenses) || new Set(entry.lenses).size !== entry.lenses.length || entry.lenses.some(l => !lenses.includes(l))) fail('invalid risk path');
      try { compileSafePattern(entry.pattern); } catch { fail('invalid risk path regex'); }
    }
  }
  keys(out.tiers, tiers, 'tiers');
  // Partial tier objects retain empty defaults, but malformed or unknown values never do.
  const assigned = new Set();
  let totalReviewers = 0;
  for (const tier of tiers) {
    const spec = Object.hasOwn(out.tiers, tier) ? out.tiers[tier] : { reviewers: [], implementers: [] };
    keys(spec, ['reviewers', 'implementers'], tier);
    out.tiers[tier] = { reviewers: Object.hasOwn(spec, 'reviewers') ? spec.reviewers : [], implementers: Object.hasOwn(spec, 'implementers') ? spec.implementers : [] };
    for (const [field, role] of [['reviewers', 'review'], ['implementers', 'implement']]) {
      const routes = out.tiers[tier][field];
      if (!Array.isArray(routes)) fail(`${tier}.${field} must be a list`);
      if (field === 'reviewers') {
        totalReviewers += routes.length;
        if (totalReviewers > 128) fail('too many reviewer routes');
      }
      const seen = new Set();
      for (const route of routes) {
        keys(route, ['cli', 'model', 'profile', 'maxTurns', 'maxPrice', 'printTimeout'], 'route');
        if (!nonempty(route.cli) || !nonempty(route.model) || !canonicalId(route.model)) fail('route needs cli and model');
        const id = JSON.stringify([route.cli, canonicalId(route.model)]);
        if (seen.has(id)) fail('duplicate route');
        seen.add(id);
        const assignment = JSON.stringify([field, route.cli, canonicalId(route.model)]);
        if (assigned.has(assignment)) fail('route assigned to multiple tiers');
        assigned.add(assignment);
        const matches = (facts.roster ?? []).filter(r => r.cli === route.cli && canonicalId(r.model) === canonicalId(route.model));
        if (matches.length !== 1 || !Array.isArray(matches[0].workloads) || !matches[0].workloads.includes(role)) fail('route must match one roster entry with the required workload');
        if (out.enabled && !nonempty(matches[0].family)) fail('enabled routes require roster family metadata');
        for (const k of ['maxTurns', 'maxPrice']) if (route[k] != null && (typeof route[k] !== 'number' || !Number.isFinite(route[k]) || route[k] <= 0 || route[k] > 1000000 || k === 'maxTurns' && !Number.isSafeInteger(route[k]))) fail(`invalid ${k}`);
        if (route.printTimeout != null && (typeof route.printTimeout !== 'string' || !/^[1-9]\d*(ms|s|m|h)$/.test(route.printTimeout))) fail('invalid printTimeout');
        if (route.profile != null && !nonempty(route.profile)) fail('invalid route profile');
        if (facts.routing?.enabled) {
          const profiles = (facts.routing.profiles ?? []).filter(p => p.id === route.profile && p.cli === route.cli && canonicalId(p.model) === canonicalId(route.model) && p.role === (role === 'review' ? 'reviewer' : 'worker'));
          if (profiles.length !== 1) fail('route needs a matching routing profile');
        }
        if (facts.quota?.enabled && out.enabled) {
          const matchesQuota = (facts.quota.routes ?? []).filter(r => r.capability === out.capability && r.cli === route.cli && canonicalId(r.model) === canonicalId(route.model) && r.role === (role === 'review' ? 'reviewer' : 'worker'));
          if (matchesQuota.length !== 1) fail('route needs a matching quota capability');
        }
      }
    }
  }
  if (out.enabled) {
    const family = route => facts.roster.find(r => r.cli === route.cli && canonicalId(r.model) === canonicalId(route.model)).family.trim().toLowerCase();
    if (!out.projects.length || out.projects.some(p => !Object.hasOwn(out.riskPaths, p))) fail('enabled projects require explicit riskPaths');
    if (facts.quota?.enabled && !nonempty(out.capability)) fail('quota requires a capability');
    for (const tier of tiers) {
      const { reviewers, implementers } = out.tiers[tier];
      const required = tier === 'T1' ? 1 : 2;
      if (!implementers.length || new Set(reviewers.map(r => modelIdentity(r.model))).size < required || new Set(reviewers.map(family)).size < required) fail(`${tier} lacks implementers or independent reviewer families`);
    }
    for (const route of out.tiers.T3.implementers)
      if (!out.tiers.T3.reviewers.some(r => modelIdentity(r.model) !== modelIdentity(route.model) && family(r) !== family(route))) fail('T3 implementer needs an independent T3 reviewer');
  }
  return out;
}
