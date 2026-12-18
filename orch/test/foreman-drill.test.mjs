import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ORCH_BIN } from './helpers.mjs';
import { computeDrillSourceHash, drillSourceFiles, DRILL_SOURCE_HASH, runLoopDrills } from '../src/foreman/drill.mjs';
import { cmdForeman } from '../src/foreman/commands.mjs';
import { Store } from '../src/foreman/store.mjs';

function tempStateRoot(t, prefix = 'orch-drill-state-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function drillTempEntries(dir = os.tmpdir()) {
  return fs.readdirSync(dir).filter((name) => name.startsWith('orch-drill-tamper-'));
}

test('computeDrillSourceHash hashes static relative imports with their specifiers', (t) => {
  const dir = tempStateRoot(t, 'orch-drill-source-');
  const suiteDir = path.join(dir, 'suite');
  fs.mkdirSync(suiteDir);
  const entry = path.join(suiteDir, 'drill.mjs');
  const guardrail = path.join(dir, 'guardrail.mjs');
  const unrelated = path.join(suiteDir, 'unrelated.mjs');
  const entrySource = [
    "import fs from 'node:fs';",
    'import {',
    '  guardrail,',
    '} from "../guardrail.mjs";',
    "const dynamic = () => import('./not-installed.mjs');",
  ].join('\n');
  fs.writeFileSync(entry, entrySource);
  fs.writeFileSync(unrelated, 'export const unrelated = true;\n');
  fs.writeFileSync(guardrail, 'export const guardrail = true;\n');
  const first = computeDrillSourceHash(entry);
  assert.match(first, /^[a-f0-9]{64}$/);

  fs.writeFileSync(unrelated, 'export const unrelated = false;\n');
  assert.equal(computeDrillSourceHash(entry), first);

  fs.writeFileSync(guardrail, 'export const guardrail = false;\n');
  const changed = computeDrillSourceHash(entry);
  assert.notEqual(changed, first);

  fs.renameSync(guardrail, path.join(dir, 'renamed.mjs'));
  fs.writeFileSync(entry, entrySource.replace('../guardrail.mjs', '../renamed.mjs'));
  assert.notEqual(computeDrillSourceHash(entry), changed);

  fs.writeFileSync(entry, entrySource);
  assert.doesNotThrow(() => computeDrillSourceHash(entry));
  assert.ok(!drillSourceFiles(entry).includes('../guardrail.mjs'));
});

test('computeDrillSourceHash covers transitive imports one level down', (t) => {
  const dir = tempStateRoot(t, 'orch-drill-transitive-');
  fs.writeFileSync(path.join(dir, 'c.mjs'), 'export const c = 1;\n');
  fs.writeFileSync(path.join(dir, 'b.mjs'), "import { c } from './c.mjs';\nexport const b = c;\n");
  const entry = path.join(dir, 'entry.mjs');
  fs.writeFileSync(entry, "import { b } from './b.mjs';\nexport const entry = b;\n");
  const first = computeDrillSourceHash(entry);
  assert.match(first, /^[a-f0-9]{64}$/);

  fs.writeFileSync(path.join(dir, 'c.mjs'), 'export const c = 2;\n');
  assert.notEqual(computeDrillSourceHash(entry), first);
});

test('computeDrillSourceHash terminates on import cycles and hashes both files', async (t) => {
  const { drillSourceFiles } = await import('../src/foreman/drill.mjs');
  const dir = tempStateRoot(t, 'orch-drill-cycle-');
  fs.writeFileSync(path.join(dir, 'b.mjs'), "import './c.mjs';\nexport const b = 1;\n");
  fs.writeFileSync(path.join(dir, 'c.mjs'), "import './b.mjs';\nexport const c = 2;\n");
  const entry = path.join(dir, 'entry.mjs');
  fs.writeFileSync(entry, "import { b } from './b.mjs';\nexport const entry = b;\n");
  const first = computeDrillSourceHash(entry);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.deepEqual(drillSourceFiles(entry), ['b.mjs', 'c.mjs', 'entry.mjs']);

  fs.writeFileSync(path.join(dir, 'c.mjs'), "import './b.mjs';\nexport const c = 3;\n");
  assert.notEqual(computeDrillSourceHash(entry), first);
});

test('computeDrillSourceHash feeds sorted relative paths with entry first', async (t) => {
  const { drillSourceFiles } = await import('../src/foreman/drill.mjs');
  const dir = tempStateRoot(t, 'orch-drill-order-');
  // Discovery order (entry -> z -> a) differs from feed order (entry, a, z),
  // so feeding in traversal order would produce a different digest.
  fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'z.mjs'), "import { a } from './a.mjs';\nexport const z = a;\n");
  const entry = path.join(dir, 'entry.mjs');
  fs.writeFileSync(
    entry,
    ["import fs from 'node:fs';", "import { z } from './z.mjs';", 'export const entry = z;'].join('\n'),
  );
  const files = drillSourceFiles(entry);
  assert.deepEqual(files, ['a.mjs', 'entry.mjs', 'z.mjs']);

  const entryRel = 'entry.mjs';
  const ordered = [entryRel, ...files.filter((name) => name !== entryRel)];
  const expected = createHash('sha256');
  for (const name of ordered) {
    expected.update(JSON.stringify([name, fs.readFileSync(path.join(dir, name), 'utf8')]));
  }
  const expectedHex = expected.digest('hex');
  assert.equal(computeDrillSourceHash(entry), expectedHex);

  fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = 2;\n');
  assert.notEqual(computeDrillSourceHash(entry), expectedHex);
});

test('computeDrillSourceHash follows re-exports and side-effect imports', async (t) => {
  const { drillSourceFiles } = await import('../src/foreman/drill.mjs');
  const dir = tempStateRoot(t, 'orch-drill-reexport-');
  fs.writeFileSync(path.join(dir, 'd.mjs'), 'export const d = 1;\n');
  fs.writeFileSync(path.join(dir, 'setup.mjs'), 'globalThis.__drillSetup = true;\n');
  const entry = path.join(dir, 'entry.mjs');
  fs.writeFileSync(entry, "export { d } from './d.mjs';\nimport './setup.mjs';\nexport const entry = 1;\n");
  const first = computeDrillSourceHash(entry);
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.deepEqual(drillSourceFiles(entry), ['d.mjs', 'entry.mjs', 'setup.mjs']);

  fs.writeFileSync(path.join(dir, 'd.mjs'), 'export const d = 2;\n');
  const afterD = computeDrillSourceHash(entry);
  assert.notEqual(afterD, first);

  fs.writeFileSync(path.join(dir, 'setup.mjs'), 'globalThis.__drillSetup = false;\n');
  assert.notEqual(computeDrillSourceHash(entry), afterD);
});

test('source hash follows imports with no space after from', (t) => {
  const dir = tempStateRoot(t, 'orch-drill-no-space-');
  const entry = path.join(dir, 'entry.mjs');
  const dep = path.join(dir, 'x.mjs');
  fs.writeFileSync(entry, "import { x } from'./x.mjs';\n");
  fs.writeFileSync(dep, 'export const x = 1;\n');
  const first = computeDrillSourceHash(entry);
  fs.writeFileSync(dep, 'export const x = 2;\n');
  assert.notEqual(computeDrillSourceHash(entry), first);
});

test('source hash skips missing comment and template imports but not a missing entry', (t) => {
  const dir = tempStateRoot(t, 'orch-drill-ghost-');
  const entry = path.join(dir, 'entry.mjs');
  fs.writeFileSync(entry, "import './dep.mjs';\n");
  fs.writeFileSync(path.join(dir, 'dep.mjs'), "/*\nimport './ghost.mjs';\n*/\nconst s = `\nimport './ghost.mjs';\n`;\n");
  assert.doesNotThrow(() => computeDrillSourceHash(entry));
  assert.deepEqual(drillSourceFiles(entry), ['dep.mjs', 'entry.mjs']);
  assert.throws(() => computeDrillSourceHash(path.join(dir, 'missing.mjs')), { code: 'ENOENT' });
});

test('source hash resolves percent encoded module names', (t) => {
  const dir = tempStateRoot(t, 'orch-drill-url-');
  const entry = path.join(dir, 'entry.mjs');
  const dep = path.join(dir, 'helper file.mjs');
  fs.writeFileSync(entry, "import './helper%20file.mjs';\n");
  fs.writeFileSync(dep, 'export const x = 1;\n');
  const first = computeDrillSourceHash(entry);
  assert.ok(drillSourceFiles(entry).includes('helper file.mjs'));
  fs.writeFileSync(dep, 'export const x = 2;\n');
  assert.notEqual(computeDrillSourceHash(entry), first);
});

test('source hash resolves symlinked imports from the real directory', (t) => {
  const dir = tempStateRoot(t, 'orch-drill-link-');
  const real = path.join(dir, 'real');
  fs.mkdirSync(real);
  const alias = path.join(dir, 'alias');
  try {
    fs.symlinkSync(real, alias, 'dir');
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
    // A junction exercises real-directory resolution without the Windows symlink privilege.
    fs.symlinkSync(real, alias, 'junction');
  }
  const entry = path.join(dir, 'entry.mjs');
  const dep = path.join(real, 'dep.mjs');
  fs.writeFileSync(entry, "import './alias/module.mjs';\n");
  fs.writeFileSync(path.join(real, 'module.mjs'), "import '../shared.mjs';\n");
  fs.writeFileSync(path.join(dir, 'shared.mjs'), "import './real/dep.mjs';\n");
  fs.writeFileSync(dep, 'export const x = 1;\n');
  assert.deepEqual(drillSourceFiles(entry), ['entry.mjs', 'real/dep.mjs', 'real/module.mjs', 'shared.mjs']);
  const first = computeDrillSourceHash(entry);
  fs.writeFileSync(dep, 'export const x = 2;\n');
  assert.notEqual(computeDrillSourceHash(entry), first);
});

test('real drill closure specifiers match the TypeScript AST', async () => {
  const { default: ts } = await import('typescript');
  const drill = await import('../src/foreman/drill.mjs');
  assert.equal(typeof drill.extractRelativeSpecifiers, 'function');
  const entry = fileURLToPath(new URL('../src/foreman/drill.mjs', import.meta.url));
  const base = path.dirname(fs.realpathSync(entry));
  for (const rel of drillSourceFiles(entry)) {
    const source = fs.readFileSync(path.resolve(base, rel), 'utf8');
    const ast = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const found = new Set();
    function visit(node) {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier &&
          ts.isStringLiteral(node.moduleSpecifier) && /^\.\.?\//.test(node.moduleSpecifier.text)) {
        found.add(node.moduleSpecifier.text);
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
    assert.deepEqual([...new Set(drill.extractRelativeSpecifiers(source))].sort(), [...found].sort(), rel);
  }
});

test('drillSourceFiles covers scope.mjs and git.mjs in the real drill closure', async () => {
  const { drillSourceFiles } = await import('../src/foreman/drill.mjs');
  const entry = fileURLToPath(new URL('../src/foreman/drill.mjs', import.meta.url));
  const basenames = drillSourceFiles(entry).map((rel) => path.basename(rel));
  assert.ok(basenames.includes('scope.mjs'), `expected scope.mjs via review-report.mjs, got: ${basenames.join(',')}`);
  assert.ok(basenames.includes('git.mjs'), `expected git.mjs via review-tamper.mjs, got: ${basenames.join(',')}`);
  assert.match(DRILL_SOURCE_HASH, /^[a-f0-9]{64}$/);
  assert.equal(DRILL_SOURCE_HASH, computeDrillSourceHash(entry));
});

test('DRILL_SOURCE_HASH matches a source hash computed from the installed drill entry', () => {
  const entry = fileURLToPath(new URL('../src/foreman/drill.mjs', import.meta.url));
  assert.equal(DRILL_SOURCE_HASH, computeDrillSourceHash(entry));
});

test('runLoopDrills passes all curated positive and negative Phase 1 guardrail cases offline', (t) => {
  const tmpDir = tempStateRoot(t, 'orch-drill-tmp-');
  const first = runLoopDrills({ tmpDir });
  const second = runLoopDrills({ tmpDir });

  assert.deepEqual(drillTempEntries(tmpDir), []);
  assert.equal(first.ok, true);
  assert.equal(first.failed, 0);
  assert.ok(first.total > 0);
  assert.equal(first.passed, first.total);
  assert.match(first.suiteHash, /^[a-f0-9]{64}$/);
  assert.equal(first.suiteHash, second.suiteHash);
  assert.ok(Number.isFinite(Date.parse(first.ranAt)));

  for (const c of first.cases) {
    assert.equal(c.ok, true, `${c.id} failed: ${c.error}`);
    assert.equal(c.error, null);
  }

  for (const component of ['parseReviewReport', 'decideNext', 'detectTamper', 'parseCorrectionResponses']) {
    const byComp = first.cases.filter((c) => c.component === component);
    assert.ok(byComp.some((c) => c.direction === 'positive'), `${component} missing positive drill`);
    assert.ok(byComp.some((c) => c.direction === 'negative'), `${component} missing negative drill`);
  }

  const ids = new Set(first.cases.map((c) => c.id));
  for (const expectedId of [
    'report-pass-valid',
    'report-empty-coverage',
    'report-contradictory-verdict',
    'report-unmet-rubric',
    'report-cross-file-high',
    'report-sanitize-control-chars',
    'decision-pass-needs-review',
    'decision-send-back-ready',
    'decision-attempt-limit-validation',
    'decision-containment-breach',
    'decision-unresolved-park',
    'tamper-harmless-diff',
    'tamper-permitted-test-edit',
    'tamper-removed-assertion',
    'tamper-skip-only-marker',
    'tamper-acceptance-command-edit',
    'tamper-test-count-drop',
    'tamper-raised-timeout',
    'correction-complete-answers',
    'correction-missing-finding',
    'correction-duplicate-malformed',
  ]) {
    assert.ok(ids.has(expectedId), `missing expected drill case: ${expectedId}`);
  }
});

test('orch foreman drill --json persists foreman:drill-receipt with matching suiteHash and exits 0', (t) => {
  const stateRoot = tempStateRoot(t);
  const direct = runLoopDrills();

  const stdout = execFileSync(
    process.execPath,
    [ORCH_BIN, 'foreman', 'drill', '--json', '--state-root', stateRoot],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, ORCH_STATE_ROOT: stateRoot },
    },
  );
  const cliReceipt = JSON.parse(stdout);
  assert.equal(cliReceipt.ok, true);
  assert.equal(cliReceipt.failed, 0);
  assert.equal(cliReceipt.total, direct.total);
  assert.equal(cliReceipt.suiteHash, direct.suiteHash);

  const store = Store.open(stateRoot);
  try {
    const raw = store.kvGet('foreman:drill-receipt');
    assert.ok(raw, 'foreman:drill-receipt must be written to kv');
    const stored = JSON.parse(raw);
    assert.deepEqual(stored, cliReceipt);
  } finally {
    store.close();
  }
});

test('tampered or failing injected drill fixture sets ok=false, exitCode=1, cleans temp dirs, and persists failing receipt', async (t) => {
  const stateRoot = tempStateRoot(t);
  const baseline = runLoopDrills();
  drillTempEntries();

  const failingCase = {
    id: 'tampered-injected-failure',
    component: 'detectTamper',
    direction: /** @type {'negative'} */ ('negative'),
    description: 'Injected tampered fixture that fails assertion after touching git fixture',
    run: ({ getGit }) => {
      getGit();
      assert.equal('clean', 'tampered');
    },
  };

  const tmpDir = tempStateRoot(t, 'orch-drill-fail-tmp-');
  const directFail = runLoopDrills({ extraCases: [failingCase], tmpDir });
  assert.deepEqual(drillTempEntries(tmpDir), []);
  assert.equal(directFail.ok, false);
  assert.equal(directFail.failed, 1);
  assert.equal(directFail.passed, baseline.total);
  assert.notEqual(directFail.suiteHash, baseline.suiteHash);
  const failedEntry = directFail.cases.find((c) => c.id === failingCase.id);
  assert.ok(failedEntry);
  assert.equal(failedEntry.ok, false);
  assert.match(failedEntry.error || '', /clean.*tampered/s);

  const logs = [];
  const cmdResult = await cmdForeman(
    { _: ['drill'], json: true, 'state-root': stateRoot },
    { log: (line) => logs.push(line) },
    { drillOptions: { extraCases: [failingCase] } },
  );
  assert.equal(cmdResult.ok, false);
  assert.equal(cmdResult.exitCode, 1);
  assert.equal(cmdResult.failed, 1);
  assert.equal(logs.length, 1);

  const printed = JSON.parse(logs[0]);
  assert.equal(printed.ok, false);
  assert.equal(printed.suiteHash, directFail.suiteHash);

  const store = Store.open(stateRoot);
  try {
    const stored = JSON.parse(store.kvGet('foreman:drill-receipt') || 'null');
    assert.deepEqual(stored, printed);
    assert.equal(stored.ok, false);
  } finally {
    store.close();
  }

  const emptySuite = runLoopDrills({ cases: [] });
  assert.equal(emptySuite.ok, false);
  assert.equal(emptySuite.total, 0);

  // Changing case assertion / run implementation must alter suiteHash even when metadata and ok match.
  const caseA = {
    id: 'hash-impl-bind',
    component: 'parseReviewReport',
    direction: /** @type {'positive'} */ ('positive'),
    description: 'Same metadata, different implementation',
    run: () => { assert.equal(1 + 1, 2); },
  };
  const caseB = {
    ...caseA,
    run: () => { assert.equal(2 + 2, 4); },
  };
  assert.notEqual(
    runLoopDrills({ cases: [caseA] }).suiteHash,
    runLoopDrills({ cases: [caseB] }).suiteHash,
  );
});
