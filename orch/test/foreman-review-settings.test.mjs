import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateReviewSettings } from '../src/foreman/review-settings.mjs';
import { readSettings, saveSettings, integrationEnabledFor } from '../src/foreman/settings.mjs';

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
  c = config(); f = facts(); delete f.roster[0].family; invalid(c, f);
});

function fixtureStore(value = {}) {
  let row = { value, version: 0 }, events = [], inTransaction = false;
  return {
    tx: fn => {
      inTransaction = true;
      try { return fn(); } finally { inTransaction = false; }
    },
    getSetting: () => structuredClone(row),
    setSetting: (key, next, actor) => {
      assert.equal(inTransaction, true);
      row = { value: structuredClone(next), version: row.version + 1 };
      events.push({ key, actor, version: row.version });
      return structuredClone(row);
    },
    events: () => structuredClone(events),
  };
}

test('normal settings expose fresh disabled defaults and preserve legacy inspection', () => {
  const store = fixtureStore();
  readSettings(store).review.tiers.T1.reviewers.push('changed');
  assert.equal(readSettings(store).review.enabled, false);
  assert.deepEqual(readSettings(store).review.tiers.T1.reviewers, []);
  const legacy = { enabled: false, oldField: 'inspectable' };
  assert.deepEqual(readSettings(fixtureStore({ review: legacy })).review, legacy);
});

test('settings save validates all policy and qualification before persisting', () => {
  const store = fixtureStore({ paused: false });
  const f = facts(), c = config();
  const trusted = { loadFacts: () => f, qualified: project => ['alpha', 'beta'].includes(project) };
  const saved = saveSettings(store, { review: c, paused: true }, 'tester', trusted);
  assert.equal(saved.version, 1);
  assert.deepEqual(readSettings(store).review, validateReviewSettings(c, f));
  assert.deepEqual(store.events(), [{ key: 'foreman', actor: 'tester', version: 1 }]);
  const before = store.getSetting();
  f.roster[0].family = '';
  assert.throws(() => saveSettings(store, { review: c, paused: false }, 'tester', trusted), /family/);
  f.roster[0].family = 'family11';
  assert.throws(() => saveSettings(store, { review: c, paused: false }, 'tester', { ...trusted, qualified: () => false }), /qualification/);
  assert.throws(() => saveSettings(store, { review: c, paused: false }, 'tester', { loadFacts: () => f }), /qualification/);
  f.quota = { enabled: true, routes: [] };
  assert.throws(() => saveSettings(store, { review: c, paused: false }, 'tester', trusted), /quota/);
  assert.deepEqual(store.getSetting(), before);
  assert.equal(store.events().length, 1);
  saveSettings(store, { review: { enabled: false } }, 'tester', trusted);
  assert.equal(readSettings(store).review.enabled, false);
});

test('pause preserves enabled review without consulting review evidence', () => {
  const review = validateReviewSettings(config(), facts());
  const store = fixtureStore({ paused: false, review });
  const trusted = { loadFacts: () => { throw new Error('unexpected facts lookup'); }, qualified: () => { throw new Error('unexpected qualification'); } };
  saveSettings(store, { paused: true }, 'tester', trusted);
  assert.deepEqual(store.getSetting().value, { paused: true, review });
});

test('settings are read inside the save transaction for enabled and disabled policies', () => {
  for (const review of [validateReviewSettings(config(), facts()), { enabled: false }]) {
    const store = fixtureStore({ review });
    const getSetting = store.getSetting, tx = store.tx;
    let inTransaction = false;
    store.tx = fn => tx(() => {
      inTransaction = true;
      try { return fn(); } finally { inTransaction = false; }
    });
    store.getSetting = () => {
      assert.equal(inTransaction, true);
      return getSetting();
    };
    saveSettings(store, { paused: true }, 'tester');
    assert.deepEqual(getSetting().value, { review, paused: true });
  }
  assert.throws(() => validateReviewSettings({
    riskPaths: { alpha: [{ pattern: '^(?:a*/)*$', reason: 'backtrack', lenses: ['security'] }] },
  }, facts()), /invalid risk path regex/);
});

test('integratePlanItems defaults to false and saves as a strict boolean', () => {
  const store = fixtureStore();
  assert.equal(readSettings(store).integratePlanItems, false, 'off by default');
  for (const bad of ['yes', 1, 0, null, {}, []]) {
    assert.throws(() => saveSettings(store, { integratePlanItems: bad }, 'tester'), /integratePlanItems must be true or false/);
  }
  assert.equal(store.events().length, 0, 'a refused patch never persists');
  saveSettings(store, { integratePlanItems: true }, 'tester');
  assert.equal(readSettings(store).integratePlanItems, true);
  saveSettings(store, { integratePlanItems: false }, 'tester');
  assert.equal(readSettings(store).integratePlanItems, false);
});

test('integrationEnabledFor requires both the switch and delivery for the project', () => {
  const delivery = (enabled, projects) => ({ enabled, remote: 'origin', url: 'https://example.invalid/x.git', projects });
  const on = delivery(true, { alpha: {} });
  assert.equal(integrationEnabledFor({}, 'alpha'), false, 'no switch, no delivery');
  assert.equal(integrationEnabledFor({ integratePlanItems: true }, 'alpha'), false, 'no delivery');
  assert.equal(integrationEnabledFor({ integratePlanItems: 'yes', delivery: on }, 'alpha'), false, 'the switch must be strictly true');
  assert.equal(integrationEnabledFor({ integratePlanItems: false, delivery: on }, 'alpha'), false, 'switch off');
  assert.equal(integrationEnabledFor({ integratePlanItems: true, delivery: delivery(false, { alpha: {} }) }, 'alpha'), false, 'delivery disabled');
  assert.equal(integrationEnabledFor({ integratePlanItems: true, delivery: delivery(true, {}) }, 'alpha'), false, 'project not listed');
  assert.equal(integrationEnabledFor({ integratePlanItems: true, delivery: delivery(true, { beta: {} }) }, 'alpha'), false, 'another project listed');
  assert.equal(integrationEnabledFor({ integratePlanItems: true, delivery: on }, 'alpha'), true, 'both switches hold');
  assert.equal(integrationEnabledFor({ integratePlanItems: true, delivery: on }, 'beta'), false);
  // No delivery.url is required here, by design: integration only moves local refs, and
  // the step that needs the URL (creating the plan branch) refuses without one. A project
  // with delivery enabled but no URL can integrate onto a branch that already exists.
  const noUrl = { enabled: true, remote: 'origin', url: null, projects: { alpha: {} } };
  assert.equal(integrationEnabledFor({ integratePlanItems: true, delivery: noUrl }, 'alpha'), true, 'delivery enabled but no url: integration is allowed');
  const emptyUrl = { enabled: true, remote: 'origin', url: '', projects: { alpha: {} } };
  assert.equal(integrationEnabledFor({ integratePlanItems: true, delivery: emptyUrl }, 'alpha'), true, 'delivery url is empty: integration is allowed');
});
