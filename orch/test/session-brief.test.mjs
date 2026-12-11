// `orch session-brief` (MCP session_brief): read-only, creates no state, global claims,
// allow-list policy without credentials, adoption freshness from the manifest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TEST_ROOT } from './helpers.mjs';
import { makeRepo } from './wf-helpers.mjs';
import { runCommand } from '../src/cli.mjs';
import { DatabaseSync } from 'node:sqlite';
import { Store, SCHEMA_VERSION } from '../src/foreman/store.mjs';
import { addProject, parkItem } from '../src/foreman/api.mjs';
import { enqueueLegacyFixture, fixtureTask } from './foreman-fixtures.mjs';
import { execFileSync } from 'node:child_process';
import { saveSettings } from '../src/foreman/settings.mjs';
import { KIT_ROOT, MANIFEST, lf, sha, renderKitText } from '../src/adopt.mjs';

function setup(t, name) {
  const base = path.join(TEST_ROOT, `brief-${name}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(base, { recursive: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = path.join(base, 'repo');
  makeRepo(repo, { 'README.md': 'base\n' });
  return { base, repo, stateRoot: path.join(base, 'state') };
}

async function brief(repo, stateRoot, json = true) {
  const lines = [];
  const out = await runCommand('session-brief', { _: [], repo, 'state-root': stateRoot, json }, { log: (s) => lines.push(s) });
  return { out, json: lines.join('\n') };
}

function listTree(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map(String).sort();
}

test('session-brief on an empty state root reports nothing set up and creates no state at all', async (t) => {
  const { base, repo, stateRoot } = setup(t, 'empty');
  fs.mkdirSync(stateRoot);
  const before = listTree(stateRoot);
  const notGitDir = (f) => f !== '.git' && !f.startsWith('.git' + path.sep);
  const repoBefore = listTree(repo).filter(notGitDir);
  const { out } = await brief(repo, stateRoot);
  assert.equal(out.exitCode, 0);
  assert.equal(out.adoption.manifest, 'absent');
  assert.equal(out.claims.count, 0);
  assert.match(out.claims.scope, /global/);
  assert.deepEqual(out.worktrees, []);
  assert.deepEqual(out.foreman, { database: 'absent' });
  assert.ok(out.checklist.onboarding.some((s) => /not adopted/.test(s)));
  assert.ok(out.checklist.onboarding.some((s) => /Foreman is not set up/.test(s)));
  assert.deepEqual(listTree(stateRoot), before, 'no file or directory was created under the state root');
  assert.equal(fs.existsSync(path.join(stateRoot, 'foreman')), false);
  assert.deepEqual(listTree(repo).filter(notGitDir), repoBefore, 'nothing was written into the repository');
  assert.ok(fs.existsSync(base));
});

test('session-brief emits an allow-list policy: no URL, credential or notification command reaches the output', async (t) => {
  const { repo, stateRoot } = setup(t, 'policy');
  const store = Store.open(stateRoot);
  try {
    addProject(store, { id: 'alpha', repo }, 'test');
    saveSettings(store, {
      igmUrl: 'http://gwuser:SECRETPW1@gateway.example:9000',
      attention: { notify: { toast: false, command: ['notify-send', '--token', 'SECRETPW2'] }, guiUrl: 'http://guiuser:SECRETPW3@gui.example:7000' },
      delivery: { enabled: true, url: 'https://SECRETPW4@forge.example/o/r.git', merge: 'owner', projects: { alpha: { merge: 'auto', url: 'https://SECRETPW5@forge.example/o/a.git' } } },
    }, 'test');
    // one parked item, so the attention derivation runs with a GUI URL configured
    store.ensureGoal('alpha', 'g1', 'test');
    store.setGoalStatus('alpha', 'g1', 'approved', 'test');
    const item = enqueueLegacyFixture(store, { project: 'alpha', title: 'Parked SECRETPW6 title', goal_ref: 'g1', allowlist: ['src/a.mjs'], acceptance: [{ kind: 'command', argv: ['node', '--version'] }], handoff: 'Implement slice.', task: fixtureTask('S') }, 'test');
    parkItem(store, item.id, 'waiting on operator decision', 'test', 'needs-input');
  } finally { store.close(); }
  const { out, json } = await brief(repo, stateRoot);
  const { json: text } = await brief(repo, stateRoot, false);
  assert.ok(out.foreman.attention.some((e) => e.reason.startsWith('parked')), 'the parked item is an attention entry');
  assert.ok(out.checklist.decisions.some((s) => /Foreman attention entr/.test(s)));
  for (const [label, output] of [['json', json], ['text', text]])
    for (const secret of ['SECRETPW', 'gateway.example', 'gui.example', 'forge.example', 'notify-send', 'http'])
      assert.equal(output.includes(secret), false, `${label} output must not contain ${secret}`);
  assert.equal(out.foreman.database, 'present');
  assert.deepEqual(out.foreman.projects.map((p) => p.id), ['alpha']);
  assert.deepEqual(out.foreman.policy.projects.alpha, { review: false, delivery: true, merge: 'auto' });
  assert.equal(out.foreman.policy.delivery.enabled, true);
  assert.equal(out.foreman.policy.delivery.merge, 'owner');
});

test('session-brief reports claims as global and adoption freshness from the manifest', async (t) => {
  const { repo, stateRoot } = setup(t, 'adopt');
  const claimed = await runCommand('claim', { _: ['WP-OTHER'], by: 'owner', note: 'work in another repository', 'state-root': stateRoot }, { log() {} });
  assert.equal(claimed.exitCode, 0);
  const source = 'skills/orchestrate/workflow.md';
  const kit = lf(renderKitText(fs.readFileSync(path.join(KIT_ROOT, source), 'utf8')));
  const files = {
    'current.md': { body: kit, recorded: kit },
    'stale.md': { body: 'an older kit copy\n', recorded: 'an older kit copy\n' },
    'edited.md': { body: 'edited by hand\n', recorded: kit },
  };
  const manifest = { tool: 'orch adopt', schema: 2, kit: KIT_ROOT.replace(/\\/g, '/'), files: {}, blocks: { 'AGENTS.md': { sha256: 'x' } }, mcp_entry: { command: 'node' } };
  for (const [rel, f] of Object.entries(files)) {
    fs.writeFileSync(path.join(repo, rel), f.body);
    manifest.files[rel] = { source, sha256: sha(f.recorded) };
  }
  manifest.files['missing.md'] = { source, sha256: sha(kit) };
  fs.writeFileSync(path.join(repo, MANIFEST), JSON.stringify(manifest));
  const { out } = await brief(repo, stateRoot);
  assert.equal(out.adoption.manifest, 'present');
  assert.equal(out.adoption.kit_moved, false);
  assert.deepEqual(out.adoption.files, { current: 1, stale: 1, edited: 1, missing: 1, unknown: 0 });
  assert.deepEqual([out.adoption.stale, out.adoption.edited, out.adoption.missing], [['stale.md'], ['edited.md'], ['missing.md']]);
  assert.equal(out.adoption.unchecked_managed, 2, 'managed blocks and the MCP entry are counted as not checked');
  assert.equal(out.claims.count, 1);
  assert.equal(out.claims.claims[0].wp, 'WP-OTHER');
  assert.ok(out.checklist.decisions.some((s) => /across all repositories/.test(s)));
  assert.ok(out.checklist.decisions.some((s) => /edited by hand/.test(s)));
  assert.ok(out.checklist.onboarding.some((s) => /older than the kit/.test(s)));
});

test('session-brief refuses a path that is not a git repository', async (t) => {
  const { base, stateRoot } = setup(t, 'norepo');
  const plain = path.join(base, 'plain');
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, '.git'), 'gitdir: does-not-exist\n');
  await assert.rejects(runCommand('session-brief', { _: [], repo: plain, 'state-root': stateRoot, json: true }, { log() {} }), /not inside a git repository/);
});

const dbFile = (stateRoot) => path.join(stateRoot, 'foreman', 'foreman.db');
const fileHash = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const userVersion = (file) => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare('PRAGMA user_version').get().user_version; } finally { db.close(); } };

test('session-brief reads an existing Foreman database without changing it', async (t) => {
  const { repo, stateRoot } = setup(t, 'dbsame');
  const store = Store.open(stateRoot);
  try { addProject(store, { id: 'alpha', repo }, 'test'); } finally { store.close(); }
  const before = fileHash(dbFile(stateRoot));
  const { out } = await brief(repo, stateRoot);
  assert.equal(out.foreman.database, 'present');
  assert.deepEqual(out.foreman.projects.map((p) => p.id), ['alpha']);
  assert.equal(fileHash(dbFile(stateRoot)), before, 'the database file is byte-identical after the brief');
  assert.equal(userVersion(dbFile(stateRoot)), SCHEMA_VERSION);
});

test('session-brief reports a database of another schema version and never migrates it', async (t) => {
  const { repo, stateRoot } = setup(t, 'dbold');
  const store = Store.open(stateRoot);
  store.close();
  const db = new DatabaseSync(dbFile(stateRoot));
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION - 1}`);
  db.close();
  const before = fileHash(dbFile(stateRoot));
  const { out } = await brief(repo, stateRoot);
  assert.equal(out.foreman.database, 'present');
  assert.equal(out.foreman.readable, false);
  assert.match(out.foreman.reason, /schema version/);
  assert.ok(out.checklist.onboarding.some((x) => /Foreman database not read/.test(x)));
  assert.equal(userVersion(dbFile(stateRoot)), SCHEMA_VERSION - 1, 'not migrated');
  assert.equal(fileHash(dbFile(stateRoot)), before);
});

test('session-brief reports an unreadable Foreman database instead of failing the preflight', async (t) => {
  const { repo, stateRoot } = setup(t, 'dbbad');
  fs.mkdirSync(path.dirname(dbFile(stateRoot)), { recursive: true });
  fs.writeFileSync(dbFile(stateRoot), 'this is not a SQLite database, but it is long enough to be read as one header\n'.repeat(4));
  const before = fileHash(dbFile(stateRoot));
  const { out } = await brief(repo, stateRoot);
  assert.equal(out.foreman.database, 'present');
  assert.equal(out.foreman.readable, false);
  assert.ok(out.foreman.reason.length > 0);
  assert.ok(out.checklist.onboarding.some((x) => /Foreman database not read/.test(x)));
  assert.equal(fileHash(dbFile(stateRoot)), before, 'the file is left as it was');
});

test('session-brief lists this repository\'s recorded worktrees: dirty ones and ones missing on disk', async (t) => {
  const { repo, stateRoot } = setup(t, 'wt');
  const io = { log() {} };
  assert.equal((await runCommand('claim', { _: ['WP-B'], by: 'owner', 'state-root': stateRoot }, io)).exitCode, 0);
  const one = await runCommand('worktree', { _: ['create'], repo, wp: 'WP-B', slice: 's1', by: 'owner', 'state-root': stateRoot }, io);
  const two = await runCommand('worktree', { _: ['create'], repo, wp: 'WP-B', slice: 's2', by: 'owner', 'state-root': stateRoot }, io);
  fs.writeFileSync(path.join(one.path, 'scratch.txt'), 'uncommitted\n');
  fs.rmSync(two.path, { recursive: true, force: true });
  const { out } = await brief(repo, stateRoot);
  const byId = Object.fromEntries(out.worktrees.map((w) => [w.id, w]));
  assert.equal(byId[one.id].exists, true);
  assert.equal(byId[one.id].dirty_entries, 1);
  assert.equal(byId[two.id].exists, false);
  assert.ok(out.checklist.decisions.some((x) => x.includes(one.id) && /1 uncommitted entry/.test(x)));
  assert.ok(out.checklist.decisions.some((x) => /1 recorded worktree\(s\) are missing on disk/.test(x)));
  const other = setup(t, 'wt-other');
  assert.deepEqual((await brief(other.repo, stateRoot)).out.worktrees, [], 'another repository does not see them');
});

test('session-brief run from a linked worktree reports the main repository\'s projects', async (t) => {
  const { base, repo, stateRoot } = setup(t, 'linked');
  const store = Store.open(stateRoot);
  try { addProject(store, { id: 'alpha', repo }, 'test'); } finally { store.close(); }
  const linked = path.join(base, 'linked');
  execFileSync('git', ['worktree', 'add', '-q', '--detach', linked], { cwd: repo });
  const { out } = await brief(linked, stateRoot);
  assert.equal(path.resolve(out.repo).toLowerCase(), path.resolve(repo).toLowerCase());
  assert.equal(path.resolve(out.checkout).toLowerCase(), path.resolve(linked).toLowerCase());
  assert.deepEqual(out.foreman.projects.map((p) => p.id), ['alpha']);
});
