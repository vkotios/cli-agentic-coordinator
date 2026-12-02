import fs from 'node:fs';
import { setting } from '../config.mjs';
import { canonicalId, modelIdentity, loadRoster } from '../models.mjs';
import { computePick, readLedger, ledgerPath } from '../ledger.mjs';
import { quotaSnapshot } from '../quota.mjs';
import { selectRouting, validateRoutingPolicy, validateTask } from '../routing.mjs';
import { getAdapter } from '../adapters/index.mjs';
import { normalizeRepoPath } from '../scope.mjs';

/** Compile a path pattern while rejecting nested or excessive unbounded quantifiers and backtracking features. */
export function compileSafePattern(pattern) {
  if (typeof pattern !== 'string' || !pattern.length || pattern.length > 200) throw new Error('invalid pattern');
  const stack = [];
  let inClass = false;
  let unboundedCount = 0;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      if (i + 1 < pattern.length && /[1-9]/.test(pattern[i + 1])) throw new Error('backreference in pattern');
      i++;
      continue;
    }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '(') {
      if (pattern[i + 1] === '?' && (pattern[i + 2] === '=' || pattern[i + 2] === '!' || pattern.slice(i + 2, i + 4) === '<=' || pattern.slice(i + 2, i + 4) === '<!')) {
        throw new Error('lookaround in pattern');
      }
      stack.push({ hasRepeatOrAlt: false });
      continue;
    }
    if (ch === ')') {
      const frame = stack.pop();
      const next = pattern[i + 1];
      const quantified = next === '*' || next === '+' || next === '{';
      if (frame?.hasRepeatOrAlt && quantified) throw new Error('nested quantifier in pattern');
      if (stack.length && (frame?.hasRepeatOrAlt || quantified)) stack[stack.length - 1].hasRepeatOrAlt = true;
      continue;
    }
    if (ch === '*' || ch === '+' || ch === '{' || ch === '|') {
      if (ch !== '|' && (pattern[i + 1] === '*' || pattern[i + 1] === '+')) throw new Error('nested quantifier in pattern');
      if (ch === '*' || ch === '+') {
        unboundedCount++;
      } else if (ch === '{') {
        const brace = /^\{\d+,\}/.exec(pattern.slice(i));
        if (brace) unboundedCount++;
      }
      if (unboundedCount > 4) throw new Error('too many unbounded quantifiers in pattern');
      if (stack.length) stack[stack.length - 1].hasRepeatOrAlt = true;
    }
  }
  return new RegExp(pattern);
}

/** Check whether a model satisfies an observed minimum capability band (A highest .. D lowest). */
export function meetsMinBand(roster, model, minBand) {
  if (!minBand) return true;
  const matching = roster.filter(r => canonicalId(r.model) === canonicalId(model));
  return matching.length > 0 && matching.every(r => ['A', 'B', 'C', 'D'].includes(r.capability_tier) && r.capability_tier <= minBand);
}

// Project rules can only raise requirements. Critical declared paths require cloud.
export function effectiveTask(raw, paths, rules = []) {
  const task = validateTask(raw);
  const normPaths = paths.map(p => normalizeRepoPath(p, false)).filter(Boolean);
  let cloud = task.risk === 'critical';
  let minBand = null;
  for (const rule of rules) {
    if (!rule || typeof rule.pattern !== 'string' || !/^C[1-4]$/.test(rule.minClass) || typeof rule.cloud !== 'boolean' || (rule.minBand != null && !['A', 'B', 'C', 'D'].includes(rule.minBand))) throw new Error('invalid project routing rule');
    const re = compileSafePattern(rule.pattern);
    if (normPaths.some(p => re.test(p))) {
      if (Number(rule.minClass[1]) > Number(task.class[1])) task.class = rule.minClass;
      cloud ||= rule.cloud;
      if (rule.minBand && (!minBand || rule.minBand < minBand)) minBand = rule.minBand;
    }
  }
  if (normPaths.some(p => /(^|\/)(payments?|billing|migrations?|schema|database|db)(\/|[._-]|$)/i.test(p))) cloud = true;
  if (cloud) task.risk = 'critical';
  return { task, cloud, ...(minBand ? { minBand } : {}) };
}

/** Common selector for initial and escalated implementations. */
export async function selectImplementation({ cfg, task, cloud, allowed = null, explicit = null, preferredLocal = null, excludedModels = [], minBand = null }) {
  const file = setting('ORCH_ROUTING_POLICY', 'routingPolicy', null, { isPath: true });
  if (!file || !fs.statSync(file).isFile() || fs.statSync(file).size > 262144) throw new Error('routing policy is missing or invalid');
  const policy = validateRoutingPolicy(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
  const roster = loadRoster().models, ledger = readLedger(ledgerPath(cfg), { strict: true }), quota = await quotaSnapshot();
  if (ledger.bad) throw new Error('routing ledger is unavailable');
  let candidates = computePick({ roster, rows: ledger.rows, workload: 'implement', size: task.size }).candidates;
  const excluded = new Set(excludedModels.map(modelIdentity));
  candidates = candidates.filter(c => !excluded.has(modelIdentity(c.model)));
  if (minBand) candidates = candidates.filter(c => meetsMinBand(roster, c.model, minBand));
  if (allowed) {
    candidates = candidates.filter(c => allowed.some(r => r.cli === c.cli && canonicalId(r.model) === canonicalId(c.model)));
    policy.profiles = policy.profiles.filter(p => allowed.some(r => r.cli === p.cli && canonicalId(r.model) === canonicalId(p.model) && (!r.profile || r.profile === p.id)));
  }
  if (explicit && (!cloud || getAdapter(explicit.cli).lane !== 'local')) candidates = candidates.filter(c => c.cli === explicit.cli && c.model === explicit.model);
  if (cloud) policy.profiles = policy.profiles.filter(p => p.billing === 'subscription');
  else if (!explicit && preferredLocal) policy.profiles = policy.profiles.filter(p => p.cli === preferredLocal.cli && p.model === preferredLocal.model);
  else if (!explicit && !allowed) throw new Error('no resident local default route is configured');
  const decision = selectRouting({ policy, task, role: 'worker', candidates, roster, quota, mode: 'qualified' });
  if (decision.status !== 'selected') throw new Error(`${decision.status}: ${decision.reason}`);
  const p = decision.profile;
  return { cli: p.cli, model: p.model, profile: p.id, task, capability: task.capability, ...(p.launch.agent ? { agent: p.launch.agent } : {}), ...(p.launch.effort ? { effort: p.launch.effort } : {}), flags: p.launch.flags };
}
