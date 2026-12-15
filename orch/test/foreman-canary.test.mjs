import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ORCH_BIN } from './helpers.mjs';
import { loadConfig } from '../src/config.mjs';
import { addProject, enqueue, startOperatorReview } from '../src/foreman/api.mjs';
import { Dispatcher } from '../src/foreman/dispatcher.mjs';
import { isProjectQualified, runAcceptanceCanary } from '../src/foreman/canary.mjs';
import { cmdForeman } from '../src/foreman/commands.mjs';
import { DRILL_SOURCE_HASH, runLoopDrills } from '../src/foreman/drill.mjs';
import { applyFirstMutation, isMutationCandidate, MUTATION_OPERATORS } from '../src/foreman/mutations.mjs';
import { saveSettings, readSettings } from '../src/foreman/settings.mjs';
import { Store } from '../src/foreman/store.mjs';

// The default drill suite uses its own Git fixture and takes no project inputs.
// Reuse only a passing receipt within this file. Each store gets an independent copy.
let drillJson;
function passingDrill() {
  if (!drillJson) {
    const receipt = runLoopDrills();
    assert.equal(receipt.ok, true, JSON.stringify(receipt.cases.filter(c => !c.ok)));
    drillJson = JSON.stringify(receipt);
  }
  return JSON.parse(drillJson);
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createProjectRepo(t, files, prefix = 'orch-canary-repo-') {
  const repo = makeTempDir(t, prefix);
  const git = (...args) => {
    const out = execFileSync(
      'git',
      ['-c', 'user.name=Orch Canary', '-c', 'user.email=canary@example.invalid', ...args],
      { cwd: repo, encoding: 'utf8', windowsHide: true },
    );
    return out.trim();
  };
  git('init', '-q');
  const writeAndCommit = (updates, message = 'commit') => {
    for (const [rel, content] of Object.entries(updates)) {
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  const head = writeAndCommit(files, 'initial');
  return { repo, git, writeAndCommit, head };
}

function worktreeCount(repo) {
  const out = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: repo,
    encoding: 'utf8',
    windowsHide: true,
  });
  return out.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).length;
}

function repoStatus(repo) {
  return execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: repo,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

function validItemSpec(project, acceptanceArgv) {
  return {
    project,
    title: 'Canary verified item',
    allowlist: ['src/app.mjs'],
    acceptance: [{ kind: 'command', argv: acceptanceArgv }],
    handoff: 'Implement exact equality check in src/app.mjs.',
    task: {
      version: 1,
      type: 'helper',
      class: 'C2',
      size: 'S',
      risk: 'standard',
      tools: [],
      modalities: ['text'],
      contextTokens: 8000,
      capability: 'code',
    },
  };
}

function validReviewConfig(project) {
  const route = (tier, n) => ({ cli: `cli${tier}${n}`, model: `family${tier}${n}-model` });
  const tiers = Object.fromEntries(
    [1, 2, 3].map((t) => [`T${t}`, { reviewers: [route(t, 1), route(t, 2)], implementers: [route(t, 1)] }]),
  );
  return {
    enabled: true,
    projects: [project],
    riskPaths: { [project]: [{ pattern: '^src/.+\\.mjs$', reason: 'source', lenses: ['tests'] }] },
    tiers,
  };
}

function reviewRosterModels() {
  return [1, 2, 3].flatMap((t) =>
    [1, 2].map((n) => ({
      cli: `cli${t}${n}`,
      model: `family${t}${n}-model`,
      family: `family${t}${n}`,
      workloads: ['review', 'implement'],
    })),
  );
}

test('mutations.mjs exports all 7 mechanical operators, skips comments/strings, and supports preferredOperators', () => {
  assert.equal(MUTATION_OPERATORS.length, 7);
  assert.deepEqual(
    MUTATION_OPERATORS.map((op) => op.id),
    [
      'strict-equality-flip',
      'strict-inequality-flip',
      'boundary-off-by-one',
      'boundary-off-by-one-gte',
      'logical-and-to-or',
      'return-true-to-false',
      'return-false-to-true',
    ],
  );

  const src = [
    '// a === b in line comment',
    '/* a !== b in block comment */',
    '# a <= b in hash comment',
    "const s1 = 'a && b';",
    'const s2 = "return true";',
    'const s3 = `a >= b`;',
    'export function check(a, b) {',
    '  if (a >= b && a === b) return true;',
    '  return false;',
    '}',
  ].join('\n');

  const defaultMut = applyFirstMutation(src);
  assert.equal(defaultMut.ok, true);
  if (!defaultMut.ok) return;
  assert.equal(defaultMut.operator, 'strict-equality-flip');
  assert.equal(defaultMut.before, 'if (a >= b && a === b) return true;');
  assert.equal(defaultMut.after, 'if (a >= b && a !== b) return true;');
  assert.match(defaultMut.patched, /\/\/ a === b in line comment/);

  const preferredMut = applyFirstMutation(src, ['logical-and-to-or']);
  assert.equal(preferredMut.ok, true);
  if (!preferredMut.ok) return;
  assert.equal(preferredMut.operator, 'logical-and-to-or');
  assert.equal(preferredMut.after, 'if (a >= b || a === b) return true;');

  const noMatch = applyFirstMutation('// === !== <= >= &&\nexport const msg = "return true";\n');
  assert.equal(noMatch.ok, false);

  assert.equal(isMutationCandidate('src/app.mjs'), true);
  assert.equal(isMutationCandidate('test/app.test.mjs'), false);
  assert.equal(isMutationCandidate('node_modules/pkg/index.js'), false);
  assert.equal(isMutationCandidate('dist/app.js'), false);
});

test('canary fails a project whose check passes on a seeded defect', async (t) => {
  const stateRoot = makeTempDir(t, 'orch-canary-state-');
  const { repo, head } = createProjectRepo(t, {
    'src/app.mjs': 'export function same(a, b) {\n  return a === b;\n}\n',
    'test/app.test.mjs': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('trivial', () => assert.equal(1, 1));\n",
  });

  const store = Store.open(stateRoot);
  try {
    addProject(store, { id: 'demo', repo }, 'owner');
    enqueue(store, validItemSpec('demo', ['node', '--test', 'test/app.test.mjs']), 'owner');
    const drill = passingDrill();
    store.kvSet('foreman:drill-receipt', JSON.stringify(drill));

    const logs = [];
    const res = await cmdForeman(
      { _: ['canary', 'demo'], json: true, 'state-root': stateRoot },
      { log: (s) => logs.push(s) },
    );

    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 1);
    assert.equal(res.baseSha, head);
    assert.equal(res.targetFile, 'src/app.mjs');
    assert.equal(res.mutationOperator, 'strict-equality-flip');
    assert.equal(res.steps.some((s) => s.phase === 'clean-base' && s.ok === true), true);
    assert.equal(res.steps.some((s) => s.phase === 'fresh-worktree' && s.ok === true), true);
    assert.equal(res.steps.some((s) => s.phase === 'seeded-defect' && s.caught === false), true);
    assert.equal(worktreeCount(repo), 1);
    assert.equal(repoStatus(repo), '');
    assert.equal(isProjectQualified(store, 'demo', {}), false);

    const persisted = JSON.parse(store.kvGet('qualification:demo') || 'null');
    assert.equal(persisted.ok, false);
  } finally {
    store.close();
  }
});

test('canary fails a project whose check passes on clean base but fails in a fresh worktree (FU-1)', async (t) => {
  const stateRoot = makeTempDir(t, 'orch-canary-fu1-');
  const { repo, head } = createProjectRepo(t, {
    '.gitignore': '.local-runtime-only.json\n',
    'src/app.mjs': 'export function same(a, b) {\n  return a === b;\n}\n',
    'test/app.test.mjs': [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "import { same } from '../src/app.mjs';",
      "test('requires untracked local file (FU-1)', () => {",
      "  assert.equal(fs.existsSync('.local-runtime-only.json'), true);",
      '  assert.equal(same(1, 1), true);',
      '  assert.equal(same(1, 2), false);',
      '});',
    ].join('\n'),
  });
  // Untracked gitignored file exists only in main checkout, never in a fresh worktree.
  fs.writeFileSync(path.join(repo, '.local-runtime-only.json'), '{"ok":true}\n', 'utf8');

  const store = Store.open(stateRoot);
  try {
    addProject(store, { id: 'demo', repo }, 'owner');
    enqueue(store, validItemSpec('demo', ['node', '--test', 'test/app.test.mjs']), 'owner');

    const cfg = loadConfig(stateRoot);
    const receipt = await runAcceptanceCanary(store, cfg, 'demo', { actor: 'owner' });

    assert.equal(receipt.ok, false);
    assert.equal(receipt.baseSha, head);
    assert.equal(receipt.steps.some((s) => s.phase === 'clean-base' && s.ok === true), true);
    assert.equal(receipt.steps.some((s) => s.phase === 'fresh-worktree' && s.ok === false), true);
    assert.equal(receipt.steps.some((s) => s.phase === 'seeded-defect'), false);
    assert.equal(worktreeCount(repo), 1);
    assert.equal(repoStatus(repo), '');
    assert.equal(fs.readFileSync(path.join(repo, '.local-runtime-only.json'), 'utf8'), '{"ok":true}\n');
    assert.equal(isProjectQualified(store, 'demo', {}), false);
  } finally {
    store.close();
  }
});

test('canary passes a valid project, cleans up throwaway worktrees and junctions safely, strips secrets, and persists receipt', async (t) => {
  const stateRoot = makeTempDir(t, 'orch-canary-pass-');
  const sharedDeps = makeTempDir(t, 'orch-canary-shared-deps-');
  const markerFile = path.join(sharedDeps, 'preserve-me.txt');
  fs.writeFileSync(markerFile, 'must survive junction removal\n', 'utf8');

  const setupScript = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "fs.mkdirSync('orch', { recursive: true });",
    `const target = ${JSON.stringify(sharedDeps)};`,
    "const link = path.join(process.cwd(), 'orch', 'node_modules');",
    "if (!fs.existsSync(link)) fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');",
  ].join(' ');

  const { repo, head } = createProjectRepo(t, {
    '.gitignore': 'orch/node_modules\n',
    'src/app.mjs': 'export function same(a, b) {\n  return a === b;\n}\n',
    'test/app.test.mjs': [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { same } from '../src/app.mjs';",
      "test('checks secret stripping and logic', () => {",
      '  assert.equal(process.env.OPENAI_API_KEY, undefined);',
      '  assert.equal(process.env.IGM_CONTROL_KEY, undefined);',
      '  assert.equal(same(2, 2), true);',
      '  assert.equal(same(2, 3), false);',
      '});',
    ].join('\n'),
  });

  const store = Store.open(stateRoot);
  try {
    addProject(store, { id: 'demo', repo, setup: ['node', '-e', setupScript] }, 'owner');
    enqueue(store, validItemSpec('demo', ['node', '--test', 'test/app.test.mjs']), 'owner');

    const drill = passingDrill();
    assert.equal(drill.ok, true);
    store.kvSet('foreman:drill-receipt', JSON.stringify(drill));

    const stdout = execFileSync(
      process.execPath,
      [ORCH_BIN, 'foreman', 'canary', 'demo', '--target', 'src/app.mjs', '--json', '--state-root', stateRoot],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          ORCH_STATE_ROOT: stateRoot,
          OPENAI_API_KEY: 'sk-test-must-not-leak',
          IGM_CONTROL_KEY: 'igm-secret-must-not-leak',
        },
      },
    );
    const receipt = JSON.parse(stdout);

    assert.equal(receipt.ok, true);
    assert.equal(receipt.project, 'demo');
    assert.equal(receipt.baseSha, head);
    assert.match(receipt.acceptanceHash, /^[a-f0-9]{64}$/);
    assert.equal(receipt.drillSuiteHash, drill.suiteHash);
    assert.equal(receipt.targetFile, 'src/app.mjs');
    assert.equal(receipt.mutationOperator, 'strict-equality-flip');
    assert.equal(receipt.steps.some((s) => s.phase === 'clean-base' && s.ok === true), true);
    assert.equal(receipt.steps.some((s) => s.phase === 'fresh-worktree' && s.ok === true), true);
    assert.equal(receipt.steps.some((s) => s.phase === 'seeded-defect' && s.caught === true), true);

    // Throwaway worktrees removed, project.repo untouched, junction target untouched.
    assert.equal(worktreeCount(repo), 1);
    assert.equal(repoStatus(repo), '');
    assert.equal(fs.readFileSync(markerFile, 'utf8'), 'must survive junction removal\n');

    const stored = JSON.parse(store.kvGet('qualification:demo') || 'null');
    assert.deepEqual(stored, receipt);
    assert.equal(isProjectQualified(store, 'demo', {}), true);
  } finally {
    store.close();
  }
});

test('saveSettings fails closed until drill and canary receipts pass and match, and invalidates on stale sha/acceptance', async (t) => {
  const stateRoot = makeTempDir(t, 'orch-canary-settings-');
  const configDir = makeTempDir(t, 'orch-canary-cfg-');
  const configPath = path.join(configDir, 'orch.config.json');
  const rosterPath = path.join(configDir, 'roster.json');
  fs.writeFileSync(configPath, '{}\n', 'utf8');
  fs.writeFileSync(rosterPath, JSON.stringify({ models: reviewRosterModels() }), 'utf8');

  const prevConfig = process.env.ORCH_CONFIG;
  const prevRoster = process.env.ORCH_ROSTER;
  const prevQuota = process.env.ORCH_QUOTA_POLICY;
  const prevRouting = process.env.ORCH_ROUTING_POLICY;
  process.env.ORCH_CONFIG = configPath;
  process.env.ORCH_ROSTER = rosterPath;
  delete process.env.ORCH_QUOTA_POLICY;
  delete process.env.ORCH_ROUTING_POLICY;
  t.after(() => {
    if (prevConfig === undefined) delete process.env.ORCH_CONFIG;
    else process.env.ORCH_CONFIG = prevConfig;
    if (prevRoster === undefined) delete process.env.ORCH_ROSTER;
    else process.env.ORCH_ROSTER = prevRoster;
    if (prevQuota === undefined) delete process.env.ORCH_QUOTA_POLICY;
    else process.env.ORCH_QUOTA_POLICY = prevQuota;
    if (prevRouting === undefined) delete process.env.ORCH_ROUTING_POLICY;
    else process.env.ORCH_ROUTING_POLICY = prevRouting;
  });

  const { repo, writeAndCommit } = createProjectRepo(t, {
    'src/app.mjs': 'export function isPositive(n) {\n  return n >= 1;\n}\n',
    'test/app.test.mjs': [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { isPositive } from '../src/app.mjs';",
      "test('boundary check', () => {",
      '  assert.equal(isPositive(1), true);',
      '  assert.equal(isPositive(0), false);',
      '});',
    ].join('\n'),
  });

  const store = Store.open(stateRoot);
  try {
    addProject(store, { id: 'demo', repo }, 'owner');
    enqueue(store, validItemSpec('demo', ['node', '--test', 'test/app.test.mjs']), 'owner');

    const review = validReviewConfig('demo');
    const cfg = loadConfig(stateRoot);

    // 1. Missing both drill and canary receipts -> refused.
    assert.throws(() => saveSettings(store, { review }, 'owner'), /qualification/);

    // 2. Drill passed, canary missing -> refused.
    const drill = passingDrill();
    assert.equal(drill.ok, true);
    store.kvSet('foreman:drill-receipt', JSON.stringify(drill));
    assert.throws(() => saveSettings(store, { review }, 'owner'), /qualification/);

    // 3. Canary passed while drill matches -> succeeds.
    const canary = await runAcceptanceCanary(store, cfg, 'demo', { actor: 'owner' });
    assert.equal(canary.ok, true);
    assert.equal(canary.drillSuiteHash, drill.suiteHash);
    const saved = saveSettings(store, { review }, 'owner');
    assert.equal(saved.version, 1);
    assert.equal(readSettings(store).review.enabled, true);

    // 4. Stale drill suiteHash -> refused.
    store.kvSet('foreman:drill-receipt', JSON.stringify({ ...drill, suiteHash: '0'.repeat(64) }));
    assert.equal(isProjectQualified(store, 'demo', review), false);
    assert.throws(() => saveSettings(store, { review }, 'owner'), /qualification/);
    store.kvSet('foreman:drill-receipt', JSON.stringify(drill));
    assert.equal(isProjectQualified(store, 'demo', review), true);

    // 5. Stale baseSha (new commit on project.repo) -> refused until re-canaried.
    writeAndCommit({ 'src/other.mjs': 'export const x = 1;\n' }, 'advance head');
    assert.equal(isProjectQualified(store, 'demo', review), false);
    assert.throws(() => saveSettings(store, { review }, 'owner'), /qualification/);

    const recanary = await runAcceptanceCanary(store, cfg, 'demo', { actor: 'owner' });
    assert.equal(recanary.ok, true);
    assert.equal(isProjectQualified(store, 'demo', review), true);

    // 6. Stale acceptanceHash (new item with different acceptance command) -> refused until re-canaried.
    enqueue(store, validItemSpec('demo', ['node', '--test', '--test-name-pattern=boundary', 'test/app.test.mjs']), 'owner');
    assert.equal(isProjectQualified(store, 'demo', review), false);
    assert.throws(() => saveSettings(store, { review }, 'owner'), /qualification/);

    // 7. Explicit trusted override remains supported.
    const overridden = saveSettings(store, { review }, 'owner', {
      loadFacts: () => ({ projects: ['demo'], roster: reviewRosterModels() }),
      qualified: () => true,
    });
    assert.equal(overridden.value.review.enabled, true);
  } finally {
    store.close();
  }
});

test('mutations scanner skips regex literals and Ruby inline comments while mutating template interpolations', () => {
  const regexSrc = [
    'const re = /===/;',
    'export function check(a, b) {',
    '  return a === b;',
    '}',
  ].join('\n');
  const regexMut = applyFirstMutation(regexSrc, undefined, { filePath: 'src/re.mjs' });
  assert.equal(regexMut.ok, true);
  if (regexMut.ok) {
    assert.equal(regexMut.line, 3);
    assert.match(regexMut.patched, /\/===\//);
    assert.match(regexMut.patched, /a !== b/);
  }

  const tplSrc = 'export const msg = (a, b) => `eq=${a === b}`;\n';
  const tplMut = applyFirstMutation(tplSrc, undefined, { filePath: 'src/tpl.mjs' });
  assert.equal(tplMut.ok, true);
  if (tplMut.ok) {
    assert.match(tplMut.patched, /`eq=\$\{a !== b\}`/);
  }

  const rubySrc = 'x=1# a === b\ndef ok(a, b)\n  return a === b\nend\n';
  const rubyMut = applyFirstMutation(rubySrc, undefined, { filePath: 'lib/app.rb' });
  assert.equal(rubyMut.ok, true);
  if (rubyMut.ok) {
    assert.equal(rubyMut.line, 3);
    assert.match(rubyMut.patched, /x=1# a === b/);
  }

  const privateFieldSrc = 'class Box { #v = 1; eq(o) { return this.#v === o; } }\n';
  const pfMut = applyFirstMutation(privateFieldSrc, undefined, { filePath: 'src/box.mjs' });
  assert.equal(pfMut.ok, true);
  if (pfMut.ok) {
    assert.match(pfMut.patched, /this\.#v !== o/);
  }

  const phpSrc = "#[Route('/x')] function eq($a, $b) { return $a === $b; }\n";
  const phpAttrMut = applyFirstMutation(phpSrc, undefined, { filePath: 'src/app.php' });
  assert.equal(phpAttrMut.ok, true);
  if (phpAttrMut.ok) {
    assert.match(phpAttrMut.patched, /\$a !== \$b/);
  }
  const phpCommentMut = applyFirstMutation("$x = 1 # $a === $b\nreturn $a === $b;\n", undefined, { filePath: 'src/app.php' });
  assert.equal(phpCommentMut.ok, true);
  if (phpCommentMut.ok) {
    assert.equal(phpCommentMut.line, 2);
  }

  const shellWordMut = applyFirstMutation('echo foo#bar && exit 0\n', undefined, { filePath: 'scripts/run.sh' });
  assert.equal(shellWordMut.ok, true);
  if (shellWordMut.ok) {
    assert.match(shellWordMut.patched, /foo#bar \|\| exit 0/);
  }
  const shellCommentNoMatch = applyFirstMutation('echo ok # a && b\n', undefined, { filePath: 'scripts/run.sh' });
  assert.equal(shellCommentNoMatch.ok, false);
});

test('canary junction cleanup handles shell metacharacters safely without invoking cmd', async (t) => {
  const stateRoot = makeTempDir(t, 'orch-canary-meta-');
  const sharedDeps = makeTempDir(t, 'orch-canary-shared-meta-');
  const markerFile = path.join(sharedDeps, 'preserve-me.txt');
  fs.writeFileSync(markerFile, 'must survive metachar junction removal\n', 'utf8');

  const metaName = 'deps & echo safe';
  const setupScript = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "fs.mkdirSync('orch', { recursive: true });",
    `const target = ${JSON.stringify(sharedDeps)};`,
    `const link = path.join(process.cwd(), 'orch', ${JSON.stringify(metaName)});`,
    "if (!fs.existsSync(link)) fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');",
  ].join(' ');

  const { repo } = createProjectRepo(t, {
    '.gitignore': 'orch/\n',
    'src/app.mjs': 'export function same(a, b) {\n  return a === b;\n}\n',
    'test/app.test.mjs': [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { same } from '../src/app.mjs';",
      "test('same works while setup creates metacharacter junction in worktrees', () => {",
      '  assert.equal(same(1, 1), true);',
      '  assert.equal(same(1, 2), false);',
      '});',
    ].join('\n'),
  });

  const store = Store.open(stateRoot);
  try {
    addProject(store, {
      id: 'demo',
      repo,
      setup: ['node', '-e', setupScript],
    }, 'owner');
    enqueue(store, validItemSpec('demo', ['node', '--test', 'test/app.test.mjs']), 'owner');
    const drill = passingDrill();
    store.kvSet('foreman:drill-receipt', JSON.stringify(drill));

    const cfg = loadConfig(stateRoot);
    const receipt = await runAcceptanceCanary(store, cfg, 'demo', { actor: 'owner' });
    assert.equal(receipt.ok, true, `canary failed: ${receipt.error}`);
    assert.equal(receipt.steps.some((s) => s.phase === 'fresh-worktree-setup' && s.ok === true), true);
    assert.equal(receipt.steps.some((s) => s.phase === 'seeded-defect-setup' && s.ok === true), true);
    assert.equal(fs.readFileSync(markerFile, 'utf8'), 'must survive metachar junction removal\n');
    assert.equal(worktreeCount(repo), 1);
  } finally {
    store.close();
  }
});

test('canary reads all project items (limit MAX_SAFE_INTEGER) and rejects dirty repos', async (t) => {
  const { repo, head } = createProjectRepo(t, {
    'src/app.mjs': 'export function same(a, b) {\n  return a === b;\n}\n',
    'test/app.test.mjs': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.ok(true));\n",
  });

  /** @type {any[]} */
  const listCalls = [];
  const mockStore = {
    getProject: (id) => (id === 'demo' ? { id: 'demo', repo, setup: null } : null),
    listItems: (query) => {
      listCalls.push(query);
      return [validItemSpec('demo', ['node', '--test', 'test/app.test.mjs'])];
    },
    kvGet: (k) => {
      if (k === 'foreman:drill-receipt') return JSON.stringify({ ok: true, suiteHash: 'a'.repeat(64), sourceHash: DRILL_SOURCE_HASH });
      if (k === 'qualification:demo') {
        return JSON.stringify({
          ok: true,
          project: 'demo',
          baseSha: head,
          acceptanceHash: 'b'.repeat(64),
          drillSuiteHash: 'a'.repeat(64),
          commandSource: 'item-acceptance',
        });
      }
      return null;
    },
  };
  isProjectQualified(mockStore, 'demo', {});
  assert.equal(listCalls.length, 1);
  assert.equal(listCalls[0].limit, Number.MAX_SAFE_INTEGER);

  const stateRoot = makeTempDir(t, 'orch-canary-dirty-');
  const store = Store.open(stateRoot);
  try {
    addProject(store, { id: 'demo', repo }, 'owner');
    enqueue(store, validItemSpec('demo', ['node', '--test', 'test/app.test.mjs']), 'owner');
    fs.writeFileSync(path.join(repo, 'src/app.mjs'), 'export function same(a, b) {\n  return a !== b;\n}\n', 'utf8');
    const cfg = loadConfig(stateRoot);
    const receipt = await runAcceptanceCanary(store, cfg, 'demo', { actor: 'owner' });
    assert.equal(receipt.ok, false);
    assert.match(receipt.error || '', /dirty/i);
    assert.equal(receipt.steps.length, 0);
  } finally {
    store.close();
  }
});

test('startOperatorReview and Dispatcher default to receipt-backed isProjectQualified without injected callbacks', async (t) => {
  const stateRoot = makeTempDir(t, 'orch-canary-defaults-');
  const configDir = makeTempDir(t, 'orch-canary-defaults-cfg-');
  const configPath = path.join(configDir, 'orch.config.json');
  const rosterPath = path.join(configDir, 'roster.json');
  fs.writeFileSync(configPath, '{}\n', 'utf8');
  fs.writeFileSync(rosterPath, JSON.stringify({ models: reviewRosterModels() }), 'utf8');

  const prev = { ORCH_CONFIG: process.env.ORCH_CONFIG, ORCH_ROSTER: process.env.ORCH_ROSTER, ORCH_QUOTA_POLICY: process.env.ORCH_QUOTA_POLICY, ORCH_ROUTING_POLICY: process.env.ORCH_ROUTING_POLICY };
  process.env.ORCH_CONFIG = configPath;
  process.env.ORCH_ROSTER = rosterPath;
  delete process.env.ORCH_QUOTA_POLICY;
  delete process.env.ORCH_ROUTING_POLICY;
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const { repo } = createProjectRepo(t, {
    'src/app.mjs': 'export function same(a, b) {\n  return a === b;\n}\n',
    'test/app.test.mjs': [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { same } from '../src/app.mjs';",
      "test('ok', () => { assert.equal(same(1, 1), true); assert.equal(same(1, 2), false); });",
    ].join('\n'),
  });

  const store = Store.open(stateRoot);
  try {
    addProject(store, { id: 'demo', repo }, 'owner');
    const item = enqueue(store, validItemSpec('demo', ['node', '--test', 'test/app.test.mjs']), 'owner');
    const cfg = loadConfig(stateRoot);

    const drill = passingDrill();
    assert.equal(drill.ok, true);
    store.kvSet('foreman:drill-receipt', JSON.stringify(drill));
    const receipt = await runAcceptanceCanary(store, cfg, 'demo', { actor: 'owner' });
    assert.equal(receipt.ok, true, receipt.error || '');

    saveSettings(store, { review: validReviewConfig('demo') }, 'owner');

    const review = readSettings(store).review;
    const dispatcher = new Dispatcher({ store, stateRoot, call: async () => ({ ok: true }) });
    assert.equal(dispatcher.reviewQualified('demo', review), true);

    const passedGate = await startOperatorReview(store, item.id, { attempt: 99, snapshot: 'bad' }, 'operator', stateRoot);
    assert.equal(passedGate.status, 'stale');

    store.kvDelete('qualification:demo');
    assert.equal(dispatcher.reviewQualified('demo', review), false);
    const missingGate = await startOperatorReview(store, item.id, { attempt: 99, snapshot: 'bad' }, 'operator', stateRoot);
    assert.equal(missingGate.status, 'qualification-required');
  } finally {
    store.close();
  }
});

test('isProjectQualified requires drill receipt sourceHash to match installed drill suite', async (t) => {
  const stateRoot = makeTempDir(t, 'orch-canary-drill-source-');
  const { repo } = createProjectRepo(t, {
    'src/app.mjs': 'export function same(a, b) {\n  return a === b;\n}\n',
    'test/app.test.mjs': [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { same } from '../src/app.mjs';",
      "test('ok', () => { assert.equal(same(1, 1), true); assert.equal(same(1, 2), false); });",
    ].join('\n'),
  });

  const store = Store.open(stateRoot);
  try {
    addProject(store, { id: 'demo', repo }, 'owner');
    enqueue(store, validItemSpec('demo', ['node', '--test', 'test/app.test.mjs']), 'owner');
    const cfg = loadConfig(stateRoot);

    const drillCmd = await cmdForeman(
      { _: ['drill'], json: true, 'state-root': stateRoot },
      { log: () => {} },
    );
    assert.equal(drillCmd.ok, true);
    assert.equal(drillCmd.exitCode, 0);
    const storedDrill = JSON.parse(store.kvGet('foreman:drill-receipt') || 'null');
    assert.equal(storedDrill.sourceHash, DRILL_SOURCE_HASH);

    const canary = await runAcceptanceCanary(store, cfg, 'demo', { actor: 'owner' });
    assert.equal(canary.ok, true, canary.error || '');
    assert.equal(isProjectQualified(store, 'demo', {}), true);

    // Mismatched sourceHash (e.g. after orch upgrade) fails closed even with matching suiteHash.
    store.kvSet('foreman:drill-receipt', JSON.stringify({ ...storedDrill, sourceHash: 'f'.repeat(64) }));
    assert.equal(isProjectQualified(store, 'demo', {}), false);

    // Missing sourceHash (legacy receipt from before this change) fails closed.
    const legacyDrill = { ...storedDrill };
    delete legacyDrill.sourceHash;
    store.kvSet('foreman:drill-receipt', JSON.stringify(legacyDrill));
    assert.equal(isProjectQualified(store, 'demo', {}), false);

    // Restoring the matching receipt qualifies again.
    store.kvSet('foreman:drill-receipt', JSON.stringify(storedDrill));
    assert.equal(isProjectQualified(store, 'demo', {}), true);
  } finally {
    store.close();
  }
});
