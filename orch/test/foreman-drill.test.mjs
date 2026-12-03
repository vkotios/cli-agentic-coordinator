import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ORCH_BIN } from './helpers.mjs';
import { computeDrillSourceHash, DRILL_SOURCE_HASH, runLoopDrills } from '../src/foreman/drill.mjs';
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
  assert.throws(() => computeDrillSourceHash(entry), { code: 'ENOENT' });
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
  const beforeTmp = drillTempEntries();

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
