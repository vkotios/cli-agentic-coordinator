import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectReviewRoute } from '../src/foreman/review-routing.mjs';

const route = (model, family, tier = 'T1', extra = {}) => ({tier, cli: model, model, family, available: true, taskFit: true, quota: 'eligible', ...extra});
const base = () => ({implementationTier: 'T0', implementerModels: [{model: 'provider/Impl', family: 'alpha'}], cursor: 0,
  risk: 'standard', reviewNumber: 1, riskPaths: [], changedPaths: ['src/file.mjs'],
  routes: [route('impl', 'alpha'), route('other', 'alpha'), route('one', 'beta'), route('two', 'gamma')]});

test('canonical aliases excluded and known different family preferred with deterministic rotation', () => {
  const x = base();
  assert.equal(selectReviewRoute(x).selected.model, 'one');
  x.cursor = 1;
  assert.equal(selectReviewRoute(x).selected.model, 'two');
  x.cursor = 2;
  assert.equal(selectReviewRoute(x).selected.model, 'one');
  assert.equal(selectReviewRoute(x).candidates[0].reason, 'model already implemented or reviewed');
});

test('Neon efforts are distinct routes for one model and cannot review each other', () => {
  const input = base();
  input.implementerModels = [{ model: 'agy/Gemini-4-Neon-Medium', family: 'gemini' }];
  input.routes = [route('gemini-4-neon-medium', 'gemini'), route('gemini-4-neon-high', 'gemini')];
  const result = selectReviewRoute(input);
  assert.equal(result.status, 'no-eligible-route');
  assert.deepEqual(result.candidates.map(candidate => candidate.reason), ['model already implemented or reviewed', 'model already implemented or reviewed']);
});

test('strict independence for critical, second and T3 reviews', () => {
  const x = base(); x.risk = 'critical'; x.routes = [route('other', 'alpha')];
  assert.equal(selectReviewRoute(x).status, 'no-eligible-route');
  x.implementerModels[0].family = null;
  assert.throws(() => selectReviewRoute(x), /known families/);
  x.implementerModels[0].family = 'alpha'; x.risk = 'standard'; x.reviewNumber = 2;
  x.firstReviewer = {model: 'first', family: 'beta'};
  x.routes = [route('first', 'beta'), route('b', 'beta'), route('c', 'gamma')];
  assert.equal(selectReviewRoute(x).selected.model, 'c');
  x.implementationTier = 'T3'; x.reviewNumber = 1; delete x.firstReviewer;
  x.routes = [route('same', 'alpha', 'T3'), route('independent', 'beta', 'T3')];
  assert.equal(selectReviewRoute(x).selected.model, 'independent');
  assert.equal(selectReviewRoute(x).tier, 'T3');
});

test('risk review requires a known primary family and never falls back to a lower tier', () => {
  const x = base();
  x.riskPaths = [{pattern: '^src/', reason: 'sensitive path', lenses: []}];
  x.routes = [route('unknown', null, 'T2'), route('lower', 'beta', 'T1')];
  let result = selectReviewRoute(x);
  assert.equal(result.status, 'policy-unknown');
  assert.equal(result.candidates[0].reason, 'family unknown');
  assert.equal(result.candidates[1].reason, 'wrong tier');
  x.routes[0].available = false;
  assert.equal(selectReviewRoute(x).status, 'no-eligible-route');
  x.routes[0].available = true; x.routes[0].family = 'beta'; x.routes[0].quota = 'deferred';
  assert.equal(selectReviewRoute(x).status, 'quota-deferred');
});

test('canonical family facts resolve omitted identities and conflicts still fail', () => {
  /** @type {any} */
  const x = base();
  x.risk = 'critical';
  x.implementerModels = [{model: 'provider/Impl'}];
  x.routes = [route('impl', 'alpha'), route('provider/other', null), route('other', 'beta', 'T2')];
  assert.equal(selectReviewRoute(x).selected.model, 'provider/other');
  x.reviewNumber = 2;
  x.firstReviewer = {model: 'provider/FIRST'};
  x.routes = [route('impl', 'alpha', 'T2'), route('first', 'gamma', 'T2'), route('candidate', 'gamma'), route('other', 'beta')];
  assert.equal(selectReviewRoute(x).selected.model, 'other');
  x.routes.push(route('provider/first', 'delta', 'T3'));
  assert.throws(() => selectReviewRoute(x), /conflicting model families/);
});

test('ordinary risk at T3 permits second reviewer in implementer family, while strict cases do not', () => {
  const x = base();
  x.implementationTier = 'T1';
  x.riskPaths = [{pattern: '^src/', reason: 'risk', lenses: []}];
  x.routes = [route('alpha-reviewer', 'alpha', 'T3'), route('beta-reviewer', 'beta', 'T3')];
  assert.equal(selectReviewRoute(x).selected.model, 'beta-reviewer');
  x.reviewNumber = 2; x.firstReviewer = {model: 'beta-reviewer', family: 'beta'};
  assert.equal(selectReviewRoute(x).selected.model, 'alpha-reviewer');
  x.risk = 'critical';
  assert.equal(selectReviewRoute(x).status, 'no-eligible-route');
  x.risk = 'standard'; x.implementationTier = 'T3';
  assert.equal(selectReviewRoute(x).status, 'no-eligible-route');
});

test('blank patterns are rejected while regex and internal spaces remain valid', () => {
  const x = base();
  for (const pattern of ['', '  ', '\t\n']) {
    x.riskPaths = [{pattern, reason: 'has spaces', lenses: []}];
    assert.throws(() => selectReviewRoute(x), /risk pattern/);
  }
  x.changedPaths = ['src/auth file.mjs'];
  x.riskPaths = [{pattern: '^src/auth file\\.mjs$', reason: 'has spaces', lenses: []}];
  x.routes = [route('reviewer name', 'family name', 'T2')];
  assert.equal(selectReviewRoute(x).selected.model, 'reviewer name');
});

test('risk paths normalize, aggregate metadata, raise tier, and cap at T3', () => {
  const x = base(); x.changedPaths = ['.\\src\\auth.mjs', 'src/auth.mjs', 'db/migrations/1.sql'];
  x.riskPaths = [{pattern: '^src/', reason: 'auth', lenses: ['security', 'tests']},
    {pattern: '^db/', reason: 'schema', lenses: ['tests', 'silent-failure']}];
  x.routes = [route('high', 'beta', 'T2')];
  const result = selectReviewRoute(x);
  assert.equal(result.tier, 'T2'); assert.equal(result.selected.model, 'high');
  assert.deepEqual(result.riskHits.map(h => h.paths), [['src/auth.mjs'], ['db/migrations/1.sql']]);
  assert.deepEqual(result.lenses, ['security', 'tests', 'silent-failure']);
  assert.equal(result.requiresSecondReviewer, true);
  x.implementationTier = 'T2'; x.routes = [route('top', 'beta', 'T3')];
  assert.equal(selectReviewRoute(x).tier, 'T3');
});

test('long paths with whitespace and configured alternatives match after normalization', () => {
  const x = base();
  const longPath = `src/${'nested folder/'.repeat(12)}cafe\u0301/auth file.mjs`;
  x.changedPaths = [`.\\${longPath.replaceAll('/', '\\')}`, 'billing/invoice.mjs'];
  x.riskPaths = [{pattern: '^(src/.*/(auth|login) file\\.mjs|billing/.*)$', reason: 'sensitive', lenses: ['security']}];
  x.routes = [route('high', 'beta', 'T2')];
  const result = selectReviewRoute(x);
  assert.equal(result.tier, 'T2');
  assert.deepEqual(result.riskHits[0].paths, [longPath.normalize('NFC'), 'billing/invoice.mjs']);
  assert.equal(result.requiresSecondReviewer, true);
});

test('unavailable, quota and unknown policy outcomes are distinct', () => {
  const x = base(); x.routes = [route('a', 'beta', 'T1', {available: false})];
  assert.equal(selectReviewRoute(x).status, 'no-eligible-route');
  x.routes[0].available = true; x.routes[0].quota = 'deferred';
  assert.equal(selectReviewRoute(x).status, 'quota-deferred');
  x.routes[0].quota = 'unknown';
  assert.equal(selectReviewRoute(x).status, 'policy-unknown');
  x.routes.push(route('b', 'gamma'));
  assert.equal(selectReviewRoute(x).selected.model, 'b');
});

test('invalid or absent policy facts, unsafe paths, patterns and conflicting identities refuse', () => {
  const x = base(); delete x.riskPaths; assert.throws(() => selectReviewRoute(x));
  x.riskPaths = [{pattern: '[', reason: 'x', lenses: []}]; assert.throws(() => selectReviewRoute(x), /risk pattern syntax/);
  x.riskPaths = [{pattern: '^src/', reason: 'x', lenses: ['unknown']}]; assert.throws(() => selectReviewRoute(x));
  x.riskPaths = []; x.changedPaths = ['../secret']; assert.throws(() => selectReviewRoute(x));
  for (const path of ['/absolute', 'C:\\absolute', './C:/absolute', 'src/../secret']) {
    x.changedPaths = [path]; assert.throws(() => selectReviewRoute(x));
  }
  x.changedPaths = []; x.routes.push(route('provider/IMPL', 'different')); assert.throws(() => selectReviewRoute(x));
  x.routes.pop(); delete x.routes[0].quota; assert.throws(() => selectReviewRoute(x));
});
