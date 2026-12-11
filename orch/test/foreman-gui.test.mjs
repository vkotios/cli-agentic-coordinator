// Control-plane GUI server: sign-in, CSRF, Host and Origin checks, the LAN-needs-a-password rule,
// the audit trail, and the actions behind each screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { TEST_ROOT, KIT, makeCase, orch, idFrom, waitFor } from './helpers.mjs';
import { makeRepo } from './wf-helpers.mjs';
import { Store } from '../src/foreman/store.mjs';
import { startGui } from '../src/gui/server.mjs';
import { setPassword, hasPassword } from '../src/gui/auth.mjs';
import { addProject } from '../src/foreman/api.mjs';
import { readSettings, saveSettings } from '../src/foreman/settings.mjs';
import { enqueueLegacyFixture, fixtureTask } from './foreman-fixtures.mjs';
import { parkIntent } from '../src/foreman/progress.mjs';
import { callTool } from '../src/mcp.mjs';

const PASSWORD = 'a sufficiently long test password';

function stateDir(name) {
  const root = path.join(TEST_ROOT, `fm-gui-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(root, { recursive: true });
  return root;
}

async function withGui(t, name, /** @type {{password?: boolean, setup?: (root: string) => Promise<void>, call?: any, igm?: any}} */ { password = true, setup, call, igm } = {}) {
  const root = stateDir(name);
  const saved = process.env.ORCH_STATE_ROOT;
  process.env.ORCH_STATE_ROOT = root;
  if (password) await setPassword(root, PASSWORD);
  const repo = path.join(root, 'repo');
  makeRepo(repo, { 'README.md': 'r\n' });
  const store = Store.open(root);
  addProject(store, { id: 'alpha', repo }, 'test');
  store.close();
  if (setup) await setup(root);
  const gui = await startGui({ stateRoot: root, host: '127.0.0.1', port: 0, call, igm });
  t.after(async () => {
    await gui.close();
    if (saved === undefined) delete process.env.ORCH_STATE_ROOT; else process.env.ORCH_STATE_ROOT = saved;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${gui.port}`;
  return { root, gui, base, repo };
}

/** A tiny browser: keeps the cookie, sends the CSRF header on mutations. */
function browser(base) {
  let cookie = '';
  let csrf = '';
  const request = async (method, url, body, extra = {}, signal) => {
    const headers = { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(method !== 'GET' && csrf ? { 'x-csrf-token': csrf } : {}), ...extra };
    const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
    const set = res.headers.getSetCookie?.() ?? [];
    if (set.length) cookie = set[0].split(';')[0];
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text, headers: res.headers, set };
  };
  return {
    request,
    get: (u) => request('GET', u),
    post: (u, b = {}, h, signal) => request('POST', u, b, h, signal),
    async login(password = PASSWORD) {
      const r = await request('POST', '/api/auth/login', { password });
      if (r.status === 200) csrf = r.json.csrf_token;
      return r;
    },
    cookie: () => cookie,
  };
}

const goodItem = (over = {}) => ({
  project: 'alpha', title: 'a task', goal_ref: 'g1', handoff: 'TASK: x', allowlist: ['out.txt'], size: 'XS',
  acceptance: [{ kind: 'command', argv: ['node', '--version'] }], ...over,
});

for (const password of [true, false]) test(`learning writes ${password ? 'require and accept password authentication' : 'refuse passwordless sessions'}`, async t => {
  let id;
  const { base, gui } = await withGui(t, `learning-${password}`, { password, setup: async root => {
    const store = Store.open(root);
    try {
      const item = enqueueLegacyFixture(store, goodItem(), 'test'); id = item.id;
      const run = store.startRun(id, {}, 'test'); store.updateRun(run.id, { run_id: 'worker' }); store.transition(id, 'verifying', { actor: 'test' });
      const row = store.queueReview(id, { attempt: run.attempt, runId: run.id, run: 'worker', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'claim', autoReview: true }, 'test');
      store.prepareReview(id, row); store.attachReview(id, row, 'rv-learning');
      store.finishReview(id, row, 'rv-learning', { outcome: 'pass', containment: 'clear', unresolved: false }, {}, { autoReview: true }, 'test');
    } finally { store.close(); }
  } });
  if (password) {
    const b = browser(base); await b.login();
    const added = await b.post(`/api/items/${id}/learning`, { trigger: 'trigger', lesson: 'lesson', guard: 'none-yet' });
    assert.equal(added.status, 200); assert.equal(added.json.status, 'added');
  } else {
    const { token, session } = gui.sessions.create('127.0.0.1');
    const response = await fetch(`${base}/api/items/${id}/learning`, { method: 'POST', headers: { cookie: `orch_session=${token}`, 'x-csrf-token': session.csrf, 'content-type': 'application/json' }, body: JSON.stringify({ trigger: 'worker', lesson: 'self approval', guard: 'none-yet' }) });
    assert.equal(response.status, 409); assert.equal((await response.json()).code, 'foreman-operator-required');
  }
});

test('gui review routes bind validation and settings to displayed versions', async (t) => {
  let id;
  const { base, root } = await withGui(t, 'operator-review', { setup: async root => {
    const store = Store.open(root);
    try {
      const item = enqueueLegacyFixture(store, goodItem(), 'test'); id = item.id;
      const run = store.startRun(id, {}, 'test');
      store.updateRun(run.id, { run_id: 'worker' });
      store.transition(id, 'verifying', { actor: 'test' });
      const row = store.queueReview(id, { attempt: run.attempt, runId: run.id, run: 'worker', snapshot: 'a'.repeat(40), tree: 'b'.repeat(40), baseline: 'c'.repeat(40), claimToken: 'secret-token', autoReview: true }, 'test');
      store.prepareReview(id, row); store.attachReview(id, row, 'rv-1');
      store.finishReview(id, row, 'rv-1', { outcome: 'validate-findings', containment: 'clear', unresolved: false, findings: { blocking: [{ id: 'F1', claim: 'broken' }], needsValidation: [] } }, {}, { autoReview: true }, 'test');
    } finally { store.close(); }
  } });
  const b = browser(base);
  assert.equal((await b.get(`/api/items/${id}/review`)).status, 401);
  await b.login();
  const shown = await b.get(`/api/items/${id}/review`);
  assert.equal(shown.status, 200);
  assert.doesNotMatch(shown.text, /secret-token|nonce|claim_token/);
  const version = { round: shown.json.validation.round, snapshot: shown.json.validation.snapshot };
  const answers = [{ id: 'blocking:F1', status: 'refuted', note: 'checked' }];
  const mcpShown = await callTool('foreman_review_show', { item: id }, { stateRoot: root });
  assert.equal(mcpShown.isError, false);
  assert.deepEqual(mcpShown.structuredContent.output.validation, shown.json.validation);
  const mcpStale = await callTool('foreman_review_validate', { item: id, request: JSON.stringify({ version: { ...version, round: 2 }, answers }) }, { stateRoot: root });
  assert.equal(mcpStale.structuredContent.exit_code, 2);
  assert.equal(mcpStale.structuredContent.output.status, 'stale');
  assert.equal((await b.post(`/api/items/${id}/review/validate`, { version: { ...version, round: 2 }, answers })).json.status, 'stale');
  assert.equal((await b.post(`/api/items/${id}/review/validate`, { version, answers })).json.state, 'needs-review');
  const settings = (await b.get('/api/foreman/review-settings')).json;
  assert.equal((await b.post('/api/foreman/review-settings', settings)).status, 200);
  assert.equal((await b.post('/api/foreman/review-settings', settings)).status, 409);
});

test('review settings writes refuse passwordless sessions and accept authenticated ones', async (t) => {
  const open = await withGui(t, 'review-settings-open', { password: false });
  const { token, session } = open.gui.sessions.create('127.0.0.1');
  const shown = await (await fetch(`${open.base}/api/foreman/review-settings`, { headers: { cookie: `orch_session=${token}` } })).json();
  const refused = await fetch(`${open.base}/api/foreman/review-settings`, { method: 'POST',
    headers: { cookie: `orch_session=${token}`, 'x-csrf-token': session.csrf, 'content-type': 'application/json' },
    body: JSON.stringify(shown) });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, 'foreman-operator-required');
  const authed = await withGui(t, 'review-settings-authed', { password: true });
  const b = browser(authed.base);
  await b.login();
  const settings = (await b.get('/api/foreman/review-settings')).json;
  assert.equal((await b.post('/api/foreman/review-settings', settings)).status, 200);
});

test('integration settings: auth required, version checked, boolean enforced, audited, userinfo stripped', async (t) => {
  const open = await withGui(t, 'integration-open', { password: false });
  const { token, session } = open.gui.sessions.create('127.0.0.1');
  const shown = await (await fetch(`${open.base}/api/foreman/integration`, { headers: { cookie: `orch_session=${token}` } })).json();
  assert.equal(shown.integratePlanItems, false, 'off by default');
  assert.equal(shown.delivery.enabled, false);
  const refused = await fetch(`${open.base}/api/foreman/integration`, { method: 'POST',
    headers: { cookie: `orch_session=${token}`, 'x-csrf-token': session.csrf, 'content-type': 'application/json' },
    body: JSON.stringify({ version: shown.version, integratePlanItems: true }) });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, 'foreman-operator-required');

  // M2: plan delivery mutations are also refused when no GUI password is configured
  for (const [routePath, payload] of [
    ['/api/plans/alpha-plan-0001/review', { decision: 'approve', headSha: 'a'.repeat(40), receiptHash: 'b'.repeat(64) }],
    ['/api/plans/alpha-plan-0001/feedback-resolve', { headSha: 'a'.repeat(40), note: 'ok' }],
    ['/api/plans/alpha-plan-0001/abandon', { reason: 'nope' }],
    ['/api/plans/alpha-plan-0001/fix-item', { item: { title: 'x' } }],
  ]) {
    const r = await fetch(`${open.base}${routePath}`, {
      method: 'POST',
      headers: { cookie: `orch_session=${token}`, 'x-csrf-token': session.csrf, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(r.status, 409, String(routePath));
    assert.equal((await r.json()).code, 'foreman-operator-required', String(routePath));
  }

  const authed = await withGui(t, 'integration-authed', { password: true, setup: async root => {
    const store = Store.open(root);
    try {
      saveSettings(store, { delivery: { enabled: true, remote: 'origin', url: 'https://user@example.invalid/x.git', projects: { alpha: {} } } }, 'test');
    } finally { store.close(); }
  } });
  const b = browser(authed.base);
  await b.login();
  const got = (await b.get('/api/foreman/integration')).json;
  assert.equal(got.integratePlanItems, false);
  assert.equal(got.delivery.enabled, true);
  assert.equal(got.delivery.remote, 'origin');
  assert.equal(got.delivery.url, 'https://example.invalid/x.git', 'userinfo is stripped from the shown url');
  assert.equal((await b.post('/api/foreman/integration', { version: got.version + 1, integratePlanItems: true })).status, 409, 'stale version');
  const bad = await b.post('/api/foreman/integration', { version: got.version, integratePlanItems: 'yes' });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /integratePlanItems must be true or false/);
  const ok = await b.post('/api/foreman/integration', { version: got.version, integratePlanItems: true });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.integratePlanItems, true);
  const store = Store.open(authed.root);
  try {
    assert.equal(readSettings(store).integratePlanItems, true, 'the save persisted');
    const actions = store.events().filter((e) => e.kind === 'gui-action' && e.data?.action === 'integration-setting');
    assert.equal(actions.length, 1, 'one audit entry');
    assert.match(actions[0].actor, /^gui:/);
    // An scp-like url loses its user part too (global & per-project).
    saveSettings(store, {
      delivery: {
        enabled: true,
        remote: 'origin',
        url: 'git@example.invalid:org/repo.git',
        projects: { alpha: { url: 'deploy@example.invalid:org/alpha.git' } },
      },
    }, 'test');
  } finally { store.close(); }
  const again = (await b.get('/api/foreman/integration')).json;
  assert.equal(again.delivery.url, 'example.invalid:org/repo.git', 'scp-like userinfo is stripped');
  assert.equal(again.delivery.projects.alpha.url, 'example.invalid:org/alpha.git');

  // M1: Posting back the redacted scp URL on an unrelated toggle save succeeds and preserves original git@ URLs
  const roundTrip = await b.post('/api/foreman/integration', {
    version: again.version,
    integratePlanItems: false,
    delivery: again.delivery,
  });
  assert.equal(roundTrip.status, 200, roundTrip.text);
  const storeAfter = Store.open(authed.root);
  try {
    const dAfter = readSettings(storeAfter).delivery;
    assert.equal(dAfter.url, 'git@example.invalid:org/repo.git');
    assert.equal(dAfter.projects.alpha.url, 'deploy@example.invalid:org/alpha.git');

    // Explicit null per-project URL override is preserved when GUI omits per-project url
    saveSettings(storeAfter, {
      delivery: {
        enabled: true,
        url: 'https://example.invalid/global.git',
        projects: { alpha: { url: null, merge: 'owner' } },
      },
    }, 'test');
  } finally { storeAfter.close(); }

  const beforeNullSave = (await b.get('/api/foreman/integration')).json;
  const nullOverrideSave = await b.post('/api/foreman/integration', {
    version: beforeNullSave.version,
    integratePlanItems: true,
    delivery: {
      ...beforeNullSave.delivery,
      projects: { alpha: { merge: 'auto' } },
    },
  });
  assert.equal(nullOverrideSave.status, 200, nullOverrideSave.text);
  const storeNull = Store.open(authed.root);
  try {
    const dNull = readSettings(storeNull).delivery;
    assert.equal(Object.hasOwn(dNull.projects.alpha, 'url'), true);
    assert.equal(dNull.projects.alpha.url, null);
    assert.equal(dNull.projects.alpha.merge, 'auto');

    // Explicit replaceDeliveryUrls lets operator replace credential-bearing URLs with stripped equivalents
    saveSettings(storeNull, {
      delivery: {
        enabled: true,
        url: 'https://tok_cred@example.invalid/global.git',
        projects: { alpha: { url: 'ssh://deploy@example.invalid/org/alpha.git', merge: 'auto' } },
      },
    }, 'test');
  } finally { storeNull.close(); }

  const beforeReplace = (await b.get('/api/foreman/integration')).json;
  const badReplaceType = await b.post('/api/foreman/integration', {
    version: beforeReplace.version,
    delivery: { ...beforeReplace.delivery },
    replaceDeliveryUrls: 'yes',
  });
  assert.equal(badReplaceType.status, 400);
  assert.match(badReplaceType.json.error, /replaceDeliveryUrls must be a boolean/);

  const replacedSave = await b.post('/api/foreman/integration', {
    version: beforeReplace.version,
    replaceDeliveryUrls: true,
    delivery: {
      ...beforeReplace.delivery,
      url: 'https://example.invalid/global.git',
      projects: { alpha: { url: 'ssh://example.invalid/org/alpha.git', merge: 'auto' } },
    },
  });
  assert.equal(replacedSave.status, 200, replacedSave.text);
  const storeReplaced = Store.open(authed.root);
  try {
    const dRep = readSettings(storeReplaced).delivery;
    assert.equal(dRep.url, 'https://example.invalid/global.git');
    assert.equal(dRep.projects.alpha.url, 'ssh://example.invalid/org/alpha.git');
  } finally { storeReplaced.close(); }

  // Served /app.js captures draftVersion into deliveryDraft, reveals Discard edits on dirty, and sends draftVersion on save
  const appJs = await fetch(`${authed.base}/app.js`).then((r) => r.text());
  assert.match(appJs, /const draftVersion = draft \? draft\.version : integration\.version;/);
  assert.match(appJs, /const discardDeliveryBtn = el\('button',[\s\S]*?hidden: !draft,/);
  assert.match(appJs, /discardDeliveryBtn\.hidden = false;/);
  assert.match(appJs, /deliveryDraft = \{\s*version: draftVersion,/);
  assert.match(appJs, /version: draftVersion,\s*integratePlanItems: integrate\.control\.checked,/);
});

test('gui: a LAN address is never served without a password, loopback may be', async (t) => {
  const root = stateDir('lan');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await assert.rejects(() => startGui({ stateRoot: root, host: '0.0.0.0', port: 0 }), (/** @type {any} */ e) => e.code === 'gui-no-password');
  assert.equal(hasPassword(root), false);
  const open = await startGui({ stateRoot: root, host: '127.0.0.1', port: 0 });
  const r = await fetch(`http://127.0.0.1:${open.port}/api/overview`);
  assert.equal(r.status, 200, 'loopback with no password is open to this machine');
  await open.close();
  assert.throws(() => { throw new Error('x'); });
  await assert.rejects(() => setPassword(root, 'short'), /at least 12/);
});

test('gui sign-in: password, cookie flags, CSRF, Host, Origin and the rate limit', async (t) => {
  const { base, root } = await withGui(t, 'auth');
  const b = browser(base);
  assert.equal((await b.get('/api/overview')).status, 401, 'no session, no data');
  assert.equal((await b.post('/api/auth/login', { password: 'wrong wrong wrong' })).status, 401);
  const ok = await b.login();
  assert.equal(ok.status, 200);
  const cookie = ok.set[0];
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.equal(fs.readFileSync(path.join(root, 'gui', 'auth.json'), 'utf8').includes(PASSWORD), false, 'only a hash is stored');
  assert.equal((await b.get('/api/overview')).status, 200);

  const noCsrf = await fetch(base + '/api/foreman/pause', { method: 'POST', headers: { cookie: b.cookie(), 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noCsrf.status, 403, 'a mutation without the CSRF token is refused');
  const wrongOrigin = await b.post('/api/foreman/pause', {}, { origin: 'http://evil.example' });
  assert.equal(wrongOrigin.status, 403);
  const wrongType = await fetch(base + '/api/foreman/pause', { method: 'POST', headers: { cookie: b.cookie(), 'content-type': 'text/plain', 'x-csrf-token': (await b.get('/api/auth/session')).json.csrf_token }, body: '{}' });
  assert.equal(wrongType.status, 415);
  // fetch cannot set Host, so use a raw request: an unknown Host is refused (DNS rebinding).
  const rebound = await new Promise((resolve, reject) => {
    const req = http.request(base + '/api/overview', { headers: { cookie: b.cookie(), host: 'evil.example' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(rebound, 403, 'an unknown Host is refused (DNS rebinding)');

  assert.equal((await b.post('/api/auth/logout')).status, 200);
  assert.equal((await b.get('/api/overview')).status, 401, 'the session is gone');

  const attacker = browser(base);
  let last;
  for (let i = 0; i < 6; i++) last = await attacker.post('/api/auth/login', { password: `nope nope nope ${i}` });
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get('retry-after')) > 0);
  assert.equal((await attacker.post('/api/auth/login', { password: PASSWORD })).status, 429, 'even the right password waits');
});

test('gui sign-in: a burst of simultaneous guesses cannot get past the limit', async (t) => {
  const { base } = await withGui(t, 'burst');
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) => browser(base).post('/api/auth/login', { password: `guess number ${i} nope` })));
  const checked = results.filter((r) => r.status === 401).length;
  assert.ok(checked <= 5, `at most 5 guesses were checked, got ${checked}`);
  assert.ok(results.filter((r) => r.status === 429).length >= 25);
  // Simultaneous attempts from one address are serialised, so the burst checked very few guesses and the
  // sequential lockout test above covers the five-failure rule; the right password still works afterwards.
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await browser(base).post('/api/auth/login', { password: PASSWORD })).status, 200);
});

test('gui static pages: security headers, a fixed file list and no traversal', async (t) => {
  const { base } = await withGui(t, 'static');
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(await page.text(), /orch control plane/);
  for (const p of ['/app.js', '/style.css', '/favicon.svg']) assert.equal((await fetch(base + p)).status, 200, p);
  for (const p of ['/../package.json', '/..%2fpackage.json', '/package.json', '/gui/app.js', '/%2e%2e/src/config.mjs']) assert.equal((await fetch(base + p)).status, 404, p);
});

// The browser test harness cannot run app.js (it needs a DOM), so the Requeue notice is
// asserted on the served source, the same file the static test above fetches as /app.js.
test('the Requeue button shows the warning a requeue returns', () => {
  const app = fs.readFileSync(path.join(KIT, 'gui', 'app.js'), 'utf8');
  assert.ok(app.includes("notice(typeof label === 'function' ? label(result) : label)"), 'act accepts a label computed from the result');
  assert.ok(app.includes("act((result) => result?.warning ? `Back in the queue. Warning: ${result.warning}` : 'Back in the queue.', () => post('requeue'))"),
    'the Requeue notice carries the requeue warning');
  assert.equal(app.includes("act('Back in the queue.', () => post('requeue'))"), false, 'the fixed Requeue label is gone');
});

test('gui actions: add an item, approve a goal, park with a reason, and every action is audited with the session', async (t) => {
  const { base, root } = await withGui(t, 'actions');
  const b = browser(base);
  const session = (await b.login()).json.session_id;

  const refused = await b.post('/api/items', goodItem({ acceptance: [] }));
  assert.equal(refused.status, 422);
  assert.match(refused.json.details.join(), /acceptance/);
  const created = await b.post('/api/items', goodItem({ task: fixtureTask() }));
  assert.equal(created.status, 200, created.text);
  assert.equal(created.json.id, 'alpha-0001');
  assert.equal(created.json.spec, undefined, 'the list view does not carry the whole spec');
  assert.equal((await b.get('/api/items')).json.items.length, 1);
  const detail = (await b.get('/api/items/alpha-0001')).json;
  assert.equal(detail.item.spec.handoff, 'TASK: x');
  assert.equal(detail.events[0].kind, 'item-enqueued');

  const overview = (await b.get('/api/overview')).json;
  assert.equal(overview.counts.ready, 1);
  assert.equal(overview.goals[0].status, 'proposed');
  assert.equal((await b.post('/api/goals/alpha/g1/approve')).json.status, 'approved');

  assert.equal((await b.post('/api/items/alpha-0001/park', {})).status, 400, 'parking needs a reason');
  const parked = await b.post('/api/items/alpha-0001/park', { reason: 'wrong approach' });
  assert.equal(parked.json.state, 'parked');
  assert.equal(parked.json.park_tag, 'operator');
  assert.equal((await b.post('/api/items/alpha-0001/requeue')).json.state, 'ready');
  assert.equal((await b.post('/api/items/alpha-0001/edit', { priority: 'P0' })).json.priority, 'P0');
  assert.equal((await b.post('/api/items/alpha-0001/edit', { priority: 'P9' })).status, 409);
  assert.equal((await b.post('/api/projects/alpha/pause')).json.paused, true);
  assert.equal((await b.post('/api/foreman/pause')).json.paused, true);
  assert.equal((await b.get('/api/overview')).json.foreman.paused, true);

  const store = Store.open(root);
  const gui = store.events().filter((e) => e.kind === 'gui-action');
  store.close();
  assert.ok(gui.length >= 6);
  for (const e of gui) assert.equal(e.actor, `gui:${session}`, 'every GUI action names the browser session');
  assert.ok(gui.some((e) => e.data.action === 'park' && e.data.reason === 'wrong approach'));
  const audit = (await b.get('/api/audit')).json.actions;
  assert.ok(audit.length >= 6 && audit.every((e) => e.kind === 'gui-action'));
});

test('gui verdicts, claims and cleanup preview go through orch', async (t) => {
  const { base, root } = await withGui(t, 'orchcalls');
  const b = browser(base);
  await b.login();

  assert.equal((await b.post('/api/checks/99/verdict', { verdict: 'looping', reason: 'x' })).status, 409);
  assert.equal((await b.post('/api/claims', { wp: 'WP-GUI', by: 'owner' })).status, 200);
  const held = (await b.get('/api/claims')).json.claims;
  assert.ok(held.some((c) => c.wp === 'WP-GUI' && c.by === 'owner'), JSON.stringify(held));
  assert.equal((await b.post('/api/claims', { wp: 'WP-GUI', by: 'owner' })).status, 409, 'a second claim is refused');
  assert.equal((await b.post('/api/claims', { wp: '../bad', by: 'owner' })).status, 400);
  assert.equal((await b.post('/api/claims', { wp: 'WP-X', by: 'root' })).status, 400);
  assert.equal((await b.post('/api/claims/WP-GUI/release', { by: 'codex' })).status, 409, 'release by a non-holder is refused');
  assert.equal((await b.post('/api/claims/WP-GUI/release', { by: 'owner', force: true })).status, 400, 'a forced release needs a reason');
  assert.equal((await b.post('/api/claims/WP-GUI/release', { by: 'owner' })).status, 200);
  assert.equal((await b.post('/api/claims/WP-NONE/finish', { by: 'owner' })).status, 400, 'finish needs confirmation');

  const preview = await b.post('/api/cleanup/preview', { wp: 'WP-GUI' });
  assert.ok([200, 409, 502].includes(preview.status), preview.text);
  assert.equal((await b.post('/api/cleanup/apply', { wp: 'WP-GUI', by: 'owner' })).status, 400, 'apply needs the explicit confirmation');
  void root;
});

test('gui runs: list, status, log, and a cancel that needs a reason and a confirmation', { timeout: 120000 }, async (t) => {
  const c = makeCase('fm-gui-runs');
  const repo = path.join(c.base, 'repo');
  makeRepo(repo, { 'src/a.js': '1\n' });
  t.after(() => c.cleanup());
  const saved = {};
  for (const key of ['ORCH_STATE_ROOT', 'ORCH_LANE_ID', 'ORCH_ALLOW_FAKE', 'ORCH_FAKE_WORKER']) { saved[key] = process.env[key]; process.env[key] = c.env[key]; }
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  await setPassword(c.stateRoot, PASSWORD);
  const gui = await startGui({ stateRoot: c.stateRoot, host: '127.0.0.1', port: 0 });
  t.after(() => gui.close());
  const started = await orch(['run', '--cli', 'fake', '--dir', repo, '--handoff', c.handoffPath, '--no-window', '--no-monitor', '--flag', '--hold', '--flag', '60', '--flag', '--echo', '--flag', 'hello from the worker'], c.env);
  assert.equal(started.code, 0, started.stdout + started.stderr);
  const id = idFrom(started.stdout);
  const linked = Store.open(c.stateRoot);
  addProject(linked, { id: 'alpha', repo }, 'test');
  const item = enqueueLegacyFixture(linked, goodItem(), 'test');
  const run = linked.startRun(item.id, {}, 'test');
  linked.updateRun(run.id, { run_id: id, state: 'running' });
  linked.close();
  const b = browser(`http://127.0.0.1:${gui.port}`);
  await b.login();
  const list = (await b.get('/api/runs')).json.runs;
  assert.ok(list.some((r) => r.id === id));
  const one = (await b.get(`/api/runs/${id}`)).json.run;
  assert.ok(['running', 'queued', 'running_quiet'].includes(one.derived_status || one.status), one.derived_status);
  await waitFor(async () => (await b.get(`/api/runs/${id}/log?stream=stdout&tail=50`)).json.lines.join('\n').includes('hello from the worker'), { what: 'the worker output in the log', timeoutMs: 30000 });
  assert.equal((await b.get('/api/runs/not-a-run')).status, 404);

  assert.equal((await b.post(`/api/runs/${id}/cancel`, { confirm: true })).status, 400, 'a reason is required');
  assert.equal((await b.post(`/api/runs/${id}/cancel`, { reason: 'wrong model' })).status, 400, 'a confirmation is required');
  const cancelled = await b.post(`/api/runs/${id}/cancel`, { reason: 'wrong model for this task', confirm: true });
  assert.equal(cancelled.status, 200, cancelled.text);
  const after = await waitFor(async () => { const r = (await b.get(`/api/runs/${id}`)).json.run; return r.derived_status === 'cancelled' ? r : null; }, { timeoutMs: 30000, what: 'the run to be cancelled' });
  assert.equal(after.derived_status, 'cancelled');
  const store = Store.open(c.stateRoot);
  assert.deepEqual(parkIntent(store, item.id, id), { tag: 'operator', reason: 'cancelled from the GUI: wrong model for this task' });
  store.kvDelete(`park-run:${id}`);
  const missingId = '20260101-000000-abcdef';
  store.q('UPDATE runs SET run_id = ? WHERE id = ?').run(missingId, run.id);
  const refused = await b.post(`/api/runs/${missingId}/cancel`, { reason: 'missing run', confirm: true });
  assert.notEqual(refused.status, 200);
  assert.ok(store.events().some((x) => x.kind === 'gui-action' && x.data.action === 'cancel' && x.data.reason === 'missing run'), 'valid missing run reached the cancellation route');
  assert.equal(store.kvGet(`park-run:${missingId}`), null);
  const e = store.events().find((x) => x.kind === 'gui-action' && x.data.action === 'cancel');
  store.close();
  assert.equal(e.data.reason, 'wrong model for this task');
});

test('gui rolls back intent when a valid associated run is missing', async (t) => {
  const { base, root } = await withGui(t, 'cancel-missing');
  const store = Store.open(root);
  const it = enqueueLegacyFixture(store, goodItem(), 'test');
  const run = store.startRun(it.id, {}, 'test');
  const id = '20260101-000000-abcdef';
  store.updateRun(run.id, { run_id: id });
  const original = JSON.stringify({ tag: 'operator', reason: 'original' });
  store.kvSet(`park-run:${id}`, original);
  const b = browser(base);
  await b.login();
  const result = await b.post(`/api/runs/${id}/cancel`, { reason: 'missing run', confirm: true });
  assert.notEqual(result.status, 200);
  assert.ok(store.events().some((e) => e.kind === 'gui-action' && e.data.action === 'cancel' && e.data.reason === 'missing run'));
  assert.equal(store.kvGet(`park-run:${id}`), original);
  store.close();
});

test('gui serializes cancellation by run and releases it after errors', async (t) => {
  let release = () => {};
  let entered = () => {};
  const started = new Promise((resolve) => { entered = () => resolve(undefined); });
  const held = new Promise((resolve) => { release = () => resolve(undefined); });
  let calls = 0;
  const call = async (argv) => {
    assert.equal(argv[0], 'cancel');
    calls++;
    if (calls === 1) { entered(); await held; throw new Error('fixture failure'); }
    return { ok: false, error: 'missing run', out: null };
  };
  const { base, root } = await withGui(t, 'cancel-serial', { call });
  const store = Store.open(root);
  const it = enqueueLegacyFixture(store, goodItem(), 'test');
  const run = store.startRun(it.id, {}, 'test');
  const id = '20260101-000000-abcdef';
  store.updateRun(run.id, { run_id: id });
  const original = JSON.stringify({ tag: 'operator', reason: 'original' });
  store.kvSet(`park-run:${id}`, original);
  const b = browser(base);
  await b.login();
  const first = b.post(`/api/runs/${id}/cancel`, { reason: 'first', confirm: true }, undefined, AbortSignal.timeout(10000));
  try {
    await Promise.race([started, first.then(
      (result) => { throw new Error(`first cancellation returned before entering the command: ${result.status} ${result.text}`); },
      (error) => { throw new Error('first cancellation failed or timed out before entering the command', { cause: error }); },
    )]);
    const overlap = await b.post(`/api/runs/${id}/cancel`, { reason: 'second', confirm: true }, undefined, AbortSignal.timeout(10000));
    assert.equal(overlap.status, 409);
    assert.equal(overlap.json.code, 'gui-cancel-busy');
    assert.match(store.kvGet(`park-run:${id}`), /first/);
    const other = await b.post('/api/runs/20260101-000000-abc123/cancel', { reason: 'other', confirm: true }, undefined, AbortSignal.timeout(10000));
    assert.notEqual(other.status, 200);
    assert.equal(calls, 2, 'a different run reaches the command');
  } finally {
    release();
    await first.catch(() => {});
  }
  assert.equal((await first).status, 500);
  assert.equal(store.kvGet(`park-run:${id}`), original);
  const retry = await b.post(`/api/runs/${id}/cancel`, { reason: 'retry', confirm: true });
  assert.notEqual(retry.status, 200);
  assert.equal(calls, 3);
  assert.equal(store.kvGet(`park-run:${id}`), original);
  store.close();
});

test('gui sign-in: a client that never finishes its body cannot block other sign-ins', async (t) => {
  const { base, gui } = await withGui(t, 'slowbody');
  const net = await import('node:net');
  const stalled = [];
  for (let i = 0; i < 10; i++) {
    const socket = net.connect(gui.port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write(`POST /api/auth/login HTTP/1.1
Host: 127.0.0.1:${gui.port}
Content-Type: application/json
Content-Length: 100

{"pass`);
    stalled.push(socket);
  }
  t.after(() => stalled.forEach((s) => s.destroy()));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await browser(base).post('/api/auth/login', { password: PASSWORD })).status, 200, 'stalled bodies hold no sign-in slot');
});

test('gui plan delivery routes and integration delivery settings (L7-3, D5)', async (t) => {
  const { base, root, repo } = await withGui(t, 'plan-delivery-gui');
  const b = browser(base);
  await b.login();

  // Integration delivery settings: reject unknown project (L7-3), persist sanitized delivery config
  const initInt = await b.get('/api/foreman/integration');
  assert.equal(initInt.status, 200);
  assert.deepEqual(initInt.json.registeredProjects, ['alpha']);

  const badProj = await b.post('/api/foreman/integration', {
    version: initInt.json.version,
    integratePlanItems: true,
    delivery: { enabled: true, projects: { nope: {} } },
  });
  assert.equal(badProj.status, 400);
  assert.match(badProj.json.error, /unknown project/i);

  const savedInt = await b.post('/api/foreman/integration', {
    version: initInt.json.version,
    integratePlanItems: true,
    delivery: {
      enabled: true,
      url: 'https://github.com/org/repo.git',
      seniorReviewMode: 'always',
      merge: 'auto',
      reviewAgents: ['coderabbitai[bot]'],
      ownerLogins: ['vkotios'],
      projects: { alpha: {} },
    },
  });
  assert.equal(savedInt.status, 200, savedInt.text);
  assert.equal(savedInt.json.delivery.enabled, true);
  assert.equal(savedInt.json.delivery.seniorReviewMode, 'always');

  // Seed a plan in plan-review and drive review -> approve -> pr-open -> fix-item -> feedback-resolve -> abandon via HTTP
  const { submitPlan, approvePlan } = await import('../src/foreman/api.mjs');
  const { planBranchName } = await import('../src/foreman/plan-branch.mjs');
  const { commitAll, g } = await import('./wf-helpers.mjs');
  const A = g(repo, 'rev-parse', 'HEAD').trim();
  const s = Store.open(root);
  let planId;
  let B;
  const receiptHash = 'e'.repeat(64);
  try {
    const sub = submitPlan(s, {
      project: 'alpha',
      goal: { id: 'g-gui', text: 'Ship via GUI' },
      items: [{
        id: 's1',
        title: 'Task',
        handoff: 'TASK: x',
        allowlist: ['src/x.mjs'],
        acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
        task: fixtureTask(),
      }],
    }, 'test');
    planId = sub.plan.id;
    s.setGoalStatus('alpha', 'g-gui', 'approved', 'test');
    approvePlan(s, planId, sub.sha256, 'test');
    const branch = planBranchName(planId);
    const dBr = s.beginDelivery({ plan: planId, kind: 'plan-branch', targetSha: A, actor: 'test' });
    s.setPlanBranch(planId, { branch, base: 'main', baseSha: A, headSha: A }, 'test');
    s.finishDelivery(dBr.id, 'done', null, 'test');
    g(repo, 'checkout', '-q', '-B', branch, A);
    fs.writeFileSync(path.join(repo, 'x.mjs'), '1\n');
    B = commitAll(repo, 'gui commit');
    g(repo, 'checkout', '-q', 'main');
    const item = sub.mapping.s1;
    s.q("UPDATE items SET state = 'integration-pending' WHERE id = ?").run(item);
    const dInt = s.beginDelivery({ plan: planId, item, kind: 'integrate', beforeSha: A, targetSha: B, actor: 'test' });
    s.completeIntegration({ plan: planId, item, delivery: dInt.id, fromSha: A, toSha: B, actor: 'test' });
    s.setPlanReview(planId, {
      headSha: B,
      receipt: { planId, headSha: B, receiptHash, seniorReview: { required: true, verdict: 'pending', triggers: ['risk-path'] } },
      actor: 'foreman',
    });
  } finally {
    s.close();
  }

  const shown = await b.get(`/api/plans/${encodeURIComponent(planId)}`);
  assert.equal(shown.status, 200);
  assert.equal(shown.json.plan.state, 'plan-review');

  const missingPlan = await b.get('/api/plans/alpha-plan-9999');
  assert.equal(missingPlan.status, 404);
  const badParam = await b.get('/api/plans/%E0');
  assert.equal(badParam.status, 400);

  const tooLongReason = await b.post(`/api/plans/${encodeURIComponent(planId)}/review`, { decision: 'reject', headSha: B, reason: 'x'.repeat(201) });
  assert.equal(tooLongReason.status, 400);
  const multilineNote = await b.post(`/api/plans/${encodeURIComponent(planId)}/feedback-resolve`, { headSha: B, note: 'a\nb' });
  assert.equal(multilineNote.status, 400);

  const rejectedPlan = await b.post(`/api/plans/${encodeURIComponent(planId)}/review`, { decision: 'reject', headSha: B, reason: 'rework needed' });
  assert.equal(rejectedPlan.status, 200, rejectedPlan.text);
  assert.equal(rejectedPlan.json.state, 'integrating');
  const sRe = Store.open(root);
  try {
    sRe.setPlanReview(planId, {
      headSha: B,
      receipt: { planId, headSha: B, receiptHash, seniorReview: { required: true, verdict: 'pending', triggers: ['risk-path'] } },
      actor: 'foreman',
    });
  } finally { sRe.close(); }

  const approved = await b.post(`/api/plans/${encodeURIComponent(planId)}/review`, { decision: 'approve', headSha: B, receiptHash });
  assert.equal(approved.status, 200, approved.text);

  const s2 = Store.open(root);
  try {
    const dPr = s2.beginDelivery({ plan: planId, kind: 'pr', beforeSha: A, targetSha: B, data: { action: 'open' }, actor: 'foreman' });
    s2.recordPlanPr(planId, {
      prNumber: 99,
      headSha: B,
      url: 'https://gui_SECRET@github.com/org/repo/pull/99',
      repo: 'org/repo',
      provider: 'github-gh',
      delivery: dPr.id,
      expectedFromState: 'plan-review',
      approvedReviewHash: receiptHash,
      actor: 'foreman',
    });
    s2.kvSet(`plan-pr-feedback:${planId}`, JSON.stringify({
      round: 1,
      seenIds: [],
      lastHeadSha: B,
      lastCountedHeadSha: B,
      pendingBlocking: true,
      fenced: { prompt: 'INJECT_GUI_SECRET' },
    }));
  } finally {
    s2.close();
  }

  const shownOpenGui = await b.get(`/api/plans/${encodeURIComponent(planId)}`);
  assert.equal(shownOpenGui.status, 200);
  assert.equal(shownOpenGui.json.pr.url, 'https://github.com/org/repo/pull/99');
  assert.equal(shownOpenGui.text.includes('gui_SECRET'), false);
  assert.equal(shownOpenGui.text.includes('INJECT_GUI_SECRET'), false);
  assert.equal(shownOpenGui.json.feedback.fenced, undefined);
  assert.equal(shownOpenGui.json.feedback.lastCountedHeadSha, undefined);

  const fbRes = await b.post(`/api/plans/${encodeURIComponent(planId)}/feedback-resolve`, { headSha: B, note: 'resolved' });
  assert.equal(fbRes.status, 200, fbRes.text);

  const fixRes = await b.post(`/api/plans/${encodeURIComponent(planId)}/fix-item`, {
    item: {
      title: 'GUI fix',
      handoff: 'Fix',
      allowlist: ['src/fix.mjs'],
      acceptance: [{ kind: 'command', argv: ['node', '-e', 'process.exit(0)'] }],
      task: fixtureTask(),
    },
  });
  assert.equal(fixRes.status, 200, fixRes.text);
  assert.equal(fixRes.json.item.plan_id, planId);

  const abd = await b.post(`/api/plans/${encodeURIComponent(planId)}/abandon`, { reason: 'done testing gui' });
  assert.equal(abd.status, 200);
  assert.equal(abd.json.state, 'failed');
});

test('GET /api/runs honors ?limit and returns newest first with total count', async (t) => {
  const runIds = [1, 2, 3, 4, 5].map((i) => `20261201-00000${i}-aa000${i}`);
  const { base } = await withGui(t, 'runs-limit', {
    setup: async (root) => {
      for (const id of runIds) {
        const dir = path.join(root, 'runs', id);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({
          id,
          status: 'completed',
          reason: null,
          cli: 'codex',
          lane: 'local',
          model_canonical: 'gpt-5',
          dir: path.join(root, 'repo'),
        }));
      }
    },
  });
  const b = browser(base);
  await b.login();
  const res = await b.get('/api/runs?limit=2');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.total, 5);
  assert.deepEqual(res.json.runs.map((r) => r.id), [runIds[4], runIds[3]]);
});

test('GET /api/worktrees supports ?scope=active, returns counts and status_pending non-blockingly', async (t) => {
  const { base } = await withGui(t, 'wt-scope', {
    setup: async (root) => {
      const wtDir = path.join(root, 'worktrees');
      fs.mkdirSync(wtDir, { recursive: true });
      const presentPath = path.join(root, 'repo');
      const missingPath = path.join(root, 'missing-wt');
      fs.writeFileSync(path.join(wtDir, 'wt-active.json'), JSON.stringify({
        id: 'wt-active', wp: 'WP-1', slice: 's1', path: presentPath, branch: 'orch/wp1', baseline: 'a'.repeat(40), created_at: '2026-12-01T00:00:00.000Z',
      }));
      fs.writeFileSync(path.join(wtDir, 'wt-missing.json'), JSON.stringify({
        id: 'wt-missing', wp: 'WP-2', slice: 's1', path: missingPath, branch: 'orch/wp2', baseline: 'b'.repeat(40), created_at: '2026-12-01T00:00:00.000Z',
      }));
      fs.writeFileSync(path.join(wtDir, 'wt-removed.json'), JSON.stringify({
        id: 'wt-removed', wp: 'WP-3', slice: 's1', path: missingPath, branch: 'orch/wp3', baseline: 'c'.repeat(40), created_at: '2026-12-01T00:00:00.000Z', removed_at: '2026-12-02T00:00:00.000Z',
      }));
    },
  });
  const b = browser(base);
  await b.login();
  const active = await b.get('/api/worktrees?scope=active');
  assert.equal(active.status, 200, active.text);
  assert.deepEqual(active.json.counts, { active: 1, missing: 1, removed: 1, total: 3 });
  assert.deepEqual(active.json.worktrees.map((w) => w.id), ['wt-active']);
  assert.equal(active.json.status_pending, true);

  const all = await b.get('/api/worktrees');
  assert.equal(all.status, 200, all.text);
  assert.equal(all.json.worktrees.length, 3);
});

test('GET /api/overview includes resource counts and does not stall on slow igm.status', async (t) => {
  let resolveIgm;
  const igmReady = new Promise((r) => { resolveIgm = r; });
  const slowIgm = {
    status: () => new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve({ active: 1, max: 3 });
        resolveIgm();
      }, 1500);
      timer.unref?.();
    }),
  };
  const { base } = await withGui(t, 'slow-igm', {
    igm: slowIgm,
    setup: async (root) => {
      const s = Store.open(root);
      try {
        saveSettings(s, { igmUrl: 'http://127.0.0.1:9999' }, 'test');
      } finally {
        s.close();
      }
      fs.mkdirSync(path.join(root, 'claims'), { recursive: true });
      fs.writeFileSync(path.join(root, 'claims', 'wp-1.json'), JSON.stringify({ wp: 'WP-1', by: 'owner' }));
    },
  });
  const b = browser(base);
  await b.login();
  const t0 = Date.now();
  const first = await b.get('/api/overview');
  const elapsed = Date.now() - t0;
  assert.equal(first.status, 200, first.text);
  assert.ok(elapsed < 1300, `overview stalled for ${elapsed}ms on slow IGM`);
  assert.equal(first.json.igm.pending, true);
  assert.deepEqual(first.json.resources, { claims: 1, worktrees_active: 0, worktrees_total: 0, active_runs: 0 });

  await igmReady;
  let second = await b.get('/api/overview');
  for (let i = 0; i < 20 && second.json.igm?.active !== 1; i++) {
    await new Promise((r) => setTimeout(r, 50));
    second = await b.get('/api/overview');
  }
  assert.equal(second.json.igm?.active, 1);
});

test('GET /api/worktrees reads an oversized removal resource record as a summary', async (t) => {
  const { base } = await withGui(t, 'wt-big-resource', {
    setup: async (root) => {
      const wtDir = path.join(root, 'worktrees');
      fs.mkdirSync(wtDir, { recursive: true });
      const resDir = path.join(root, 'resources');
      fs.mkdirSync(resDir, { recursive: true });
      const missingPath = path.join(root, 'missing-wt');
      fs.writeFileSync(path.join(wtDir, 'wt-big.json'), JSON.stringify({
        id: 'wt-big', wp: 'WP-9', slice: 's1', path: missingPath, branch: 'orch/wp9', baseline: 'd'.repeat(40), created_at: '2026-12-01T00:00:00.000Z',
      }));
      // A real removal snapshot carries one sha256 + identity per removed file; this one
      // exceeds the 1 MiB JSON read limit, with removed_at assigned last like the CLI writes it.
      // A removed directory named removed_at leaves a nested identity under that name.
      const resource = { id: 'wt-big', kind: 'worktree', state: 'removed', removal_snapshot: { dirs: { removed_at: '1:101:1700000000000000000' }, files: {}, head: 'e'.repeat(40) } };
      for (let i = 0; i < 6000; i++) resource.removal_snapshot.files[`src/file-${i}.mjs`] = { sha256: 'f'.repeat(64), identity: { size: 1234, mtime: 1700000000 } };
      resource.cleanup_error = null;
      resource.removed_at = '2026-12-02T00:00:00.000Z';
      fs.writeFileSync(path.join(resDir, 'wt-big.json'), JSON.stringify(resource, null, 2));
      assert.ok(fs.statSync(path.join(resDir, 'wt-big.json')).size > 1024 * 1024, 'the resource record exceeds the JSON read limit');
      // The same, with removed_at created BEFORE the snapshot (key order kept on update)
      // and a nested removed_at after it: only the top-level key counts.
      fs.writeFileSync(path.join(wtDir, 'wt-big2.json'), JSON.stringify({
        id: 'wt-big2', wp: 'WP-9', slice: 's2', path: path.join(root, 'missing-wt2'), branch: 'orch/wp9b', baseline: 'd'.repeat(40), created_at: '2026-12-01T00:00:00.000Z',
      }));
      const early = { id: 'wt-big2', kind: 'worktree', state: 'removed', removed_at: '2026-12-03T00:00:00.000Z', removal_snapshot: { files: {}, head: 'e'.repeat(40) } };
      for (let i = 0; i < 6000; i++) early.removal_snapshot.files[`src/file-${i}.mjs`] = { sha256: 'f'.repeat(64), identity: { size: 1234, mtime: 1700000000 } };
      early.removal_snapshot.dirs = { removed_at: '1:101:1700000000000000000' };
      fs.writeFileSync(path.join(resDir, 'wt-big2.json'), JSON.stringify(early, null, 2));
    },
  });
  const b = browser(base);
  await b.login();
  const res = await b.get('/api/worktrees');
  assert.equal(res.status, 200, res.text);
  const wt = res.json.worktrees.find((w) => w.id === 'wt-big');
  assert.ok(wt, 'the worktree row loads despite the oversized resource');
  assert.equal(wt.removed_at, '2026-12-02T00:00:00.000Z');
  assert.equal(wt.cleanup_state, 'removed');
  const wt2 = res.json.worktrees.find((w) => w.id === 'wt-big2');
  assert.equal(wt2?.removed_at, '2026-12-03T00:00:00.000Z', 'the top-level timestamp, not a nested removed_at');
});
