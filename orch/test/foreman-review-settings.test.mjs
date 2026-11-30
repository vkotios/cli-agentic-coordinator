import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateReviewSettings } from '../src/foreman/review-settings.mjs';

const route = (tier, n) => ({ cli: `cli${tier}${n}`, model: `family${tier}${n}-model` });
const config = () => ({ enabled: true, projects: ['alpha', 'beta'], riskPaths: { alpha: [], beta: [{ pattern: '^(src|test)/.+\\.(mjs|js)$', reason: 'code', lenses: ['tests'] }] }, tiers: Object.fromEntries([1, 2, 3].map(t => [`T${t}`, { reviewers: [route(t, 1), route(t, 2)], implementers: [route(t, 1)] }])) });
const facts = () => ({ projects: ['alpha', 'beta'], roster: [1, 2, 3].flatMap(t => [1, 2].map(n => ({ ...route(t, n), family: `family${t}${n}`, workloads: ['review', 'implement'] }))) });
const invalid = (settings, f = facts()) => assert.throws(() => validateReviewSettings(settings, f), /invalid review settings/);

test('legacy absence and defaults are disabled and fresh', () => {
  const a = validateReviewSettings();
  assert.equal(a.enabled, false);
  assert.deepEqual(a.projects, []);
  a.tiers.T1.reviewers.push('changed');
  assert.deepEqual(validateReviewSettings({}).tiers.T1.reviewers, []);
});

test('valid mixed project policy and supplied quota and routing facts', () => {
  const c = config(), f = facts();
  c.capability = 'review';
  f.quota = { enabled: true, routes: [] };
  f.routing = { enabled: true, profiles: [] };
  for (const spec of Object.values(c.tiers)) for (const [field, role] of [['reviewers', 'reviewer'], ['implementers', 'worker']]) for (const r of spec[field]) {
    r.profile = `${r.model}-${role}`;
    f.routing.profiles.push({ id: r.profile, cli: r.cli, model: r.model, role });
    f.quota.routes.push({ cli: r.cli, model: r.model, role, capability: 'review' });
  }
  assert.deepEqual(validateReviewSettings(c, f).riskPaths, c.riskPaths);
  f.routing.profiles.pop();
  invalid(c, f);
});

test('rejects invalid bounds, risk policy and unknown fields', () => {
  for (const value of [0, -1, 1.5, '2', Infinity]) invalid({ maxConcurrent: value });
  let c = config(); delete c.riskPaths.alpha; invalid(c);
  c = config(); c.riskPaths.beta[0].pattern = '['; invalid(c);
  c = config(); c.riskPaths.beta[0].extra = true; invalid(c);
  invalid({ maxCloudRuns: 10 });
  invalid({ tiers: { C1: {} } });
});

test('requires known routes, workloads and complete independent tiers', () => {
  let c = config(), f = facts(); f.roster[0].workloads = ['implement']; invalid(c, f);
  c = config(); c.tiers.T2.implementers = []; invalid(c);
  c = config(); c.tiers.T3.reviewers.pop(); invalid(c);
  c = config(); c.tiers.T1.reviewers.push({ ...c.tiers.T1.reviewers[0], model: 'provider/' + c.tiers.T1.reviewers[0].model }); invalid(c);
  c = config(); f = facts(); f.quota = { enabled: true, routes: [] }; invalid(c, f);
});
