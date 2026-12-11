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
import { Store } from '../src/foreman/store.mjs';
import { addProject } from '../src/foreman/api.mjs';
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

async function brief(repo, stateRoot) {
  const lines = [];
  const out = await runCommand('session-brief', { _: [], repo, 'state-root': stateRoot, json: true }, { log: (s) => lines.push(s) });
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
  const repoBefore = listTree(repo).filter((f) => !f.startsWith('.git'));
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
  assert.deepEqual(listTree(repo).filter((f) => !f.startsWith('.git')), repoBefore, 'nothing was written into the repository');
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
  } finally { store.close(); }
  const { out, json } = await brief(repo, stateRoot);
  for (const secret of ['SECRETPW', 'gateway.example', 'gui.example', 'forge.example', 'notify-send'])
    assert.equal(json.includes(secret), false, `output must not contain ${secret}`);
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
  const manifest = { tool: 'orch adopt', schema: 2, kit: KIT_ROOT.replace(/\\/g, '/'), files: {}, blocks: {} };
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
