import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planSteps, summarize, findOnPath } from '../tools/pre-push-gate.mjs';

test('gate always plans the required steps and marks missing scanners as skipped, not passed', () => {
  const steps = planSteps({ has: () => null, platform: 'linux' });
  assert.deepEqual(steps.filter((s) => s.required).map((s) => s.name), ['typecheck', 'lint (orch)', 'lint (hooks)', 'tests (commit stage)', 'release scan']);
  const optional = steps.filter((s) => !s.required);
  assert.deepEqual(optional.map((s) => [s.name, s.missing]), [['semgrep', 'semgrep'], ['osv-scanner', 'osv-scanner'], ['gitleaks', 'gitleaks']]);
  const { lines, code } = summarize(optional.map((s) => ({ name: s.name, status: 'skipped (not installed)', detail: s.missing })));
  assert.equal(code, 0);
  assert.match(lines.at(-1), /skipped steps .* were not checked/);
});

test('gate scanner commands use fixed rule packs, metrics off, the lockfile and the base range', () => {
  const steps = planSteps({ has: (n) => `/bin/${n}`, base: 'origin/main', platform: 'linux' });
  const semgrep = steps.find((s) => s.name === 'semgrep');
  assert.ok(semgrep.args.includes('p/security-audit') && semgrep.args.includes('p/javascript') && semgrep.args.includes('--metrics=off'));
  assert.ok(!semgrep.args.includes('auto'));
  assert.equal(semgrep.env.SEMGREP_SEND_METRICS, 'off');
  assert.deepEqual(steps.find((s) => s.name === 'osv-scanner').args, ['scan', '-L', 'orch/package-lock.json']);
  assert.ok(steps.find((s) => s.name === 'gitleaks').args.includes('--log-opts=origin/main..HEAD'));
  assert.equal(steps.some((s) => s.name === 'PSScriptAnalyzer'), false);
  assert.equal(planSteps({ has: () => null, platform: 'win32' }).find((s) => s.name === 'PSScriptAnalyzer').missing, 'powershell');
});

test('gate fails when any step failed and names every failed step', () => {
  const { lines, code } = summarize([{ name: 'typecheck', status: 'pass' }, { name: 'lint (orch)', status: 'FAIL' }, { name: 'release scan', status: 'FAIL' }]);
  assert.equal(code, 1);
  assert.equal(lines.at(-1), 'GATE FAILED: lint (orch), release scan');
});

test('findOnPath finds an executable through PATH and PATHEXT, and returns null otherwise', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-gate-'));
  try {
    fs.writeFileSync(path.join(dir, 'tool.CMD'), '');
    fs.writeFileSync(path.join(dir, 'other'), '');
    assert.equal(findOnPath('tool', { PATH: dir, PATHEXT: '.EXE;.CMD' }, 'win32'), path.join(dir, 'tool.CMD'));
    assert.equal(findOnPath('other', { PATH: dir }, 'linux'), path.join(dir, 'other'));
    assert.equal(findOnPath('absent', { PATH: dir }, 'linux'), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
