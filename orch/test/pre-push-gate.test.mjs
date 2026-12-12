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
  assert.deepEqual(steps.filter((s) => s.advisory).map((s) => s.name), [], 'no step is advisory: lint fails the gate as it does in CI');
  for (const s of steps.filter((x) => x.name.startsWith('lint'))) assert.ok(s.args.includes('--max-warnings') && s.args[s.args.indexOf('--max-warnings') + 1] === '0', `${s.name} fails on warnings`);
});

test('advisory lint findings are shown but do not fail the gate; a real failure still does', () => {
  const ok = summarize([{ name: 'typecheck', status: 'pass' }, { name: 'lint (orch)', status: 'findings (advisory)' }]);
  assert.equal(ok.code, 0);
  assert.match(ok.lines.at(-1), /advisory, not counted: lint \(orch\)/);
  assert.equal(summarize([{ name: 'lint (orch)', status: 'findings (advisory)' }, { name: 'release scan', status: 'FAIL' }]).code, 1);
});

test('gate scanner commands use fixed rule packs, metrics off, the lockfile and the base range', () => {
  const steps = planSteps({ has: (n) => `/bin/${n}`, base: 'refs/heads/release', platform: 'linux' });
  const semgrep = steps.find((s) => s.name === 'semgrep');
  assert.ok(semgrep.args.includes('p/security-audit') && semgrep.args.includes('p/javascript') && semgrep.args.includes('--metrics=off'));
  assert.ok(!semgrep.args.includes('auto'));
  assert.equal(semgrep.env.SEMGREP_SEND_METRICS, 'off');
  assert.deepEqual(steps.find((s) => s.name === 'osv-scanner').args, ['scan', '-L', 'orch/package-lock.json']);
  assert.ok(steps.find((s) => s.name === 'gitleaks').args.includes('--log-opts=refs/heads/release..HEAD'));
  assert.ok(steps.find((s) => s.name === 'gitleaks').args.includes('--redact'), 'findings are redacted in the terminal');
  assert.equal(steps.some((s) => s.name === 'PSScriptAnalyzer'), false);
  assert.equal(planSteps({ has: () => null, platform: 'win32' }).find((s) => s.name === 'PSScriptAnalyzer').missing, 'powershell');
});

test('gate fails when any step failed and names every failed step', () => {
  const { lines, code } = summarize([{ name: 'typecheck', status: 'pass' }, { name: 'lint (orch)', status: 'FAIL' }, { name: 'release scan', status: 'FAIL' }]);
  assert.equal(code, 1);
  assert.equal(lines.at(-1), 'GATE FAILED: lint (orch), release scan');
});

test('findOnPath finds an executable through PATH and PATHEXT, and returns null otherwise', (t) => {
  // real paths: findOnPath resolves PATH directories through the filesystem (macOS /var -> /private/var)
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orch-gate-')));
  const later = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orch-gate-')));
  t.after(() => fs.rmSync(later, { recursive: true, force: true }));
  try {
    fs.writeFileSync(path.join(dir, 'tool.CMD'), '');
    fs.writeFileSync(path.join(dir, 'shim.BAT'), '');
    fs.writeFileSync(path.join(later, 'tool.EXE'), '');
    fs.writeFileSync(path.join(dir, 'other'), '', { mode: 0o755 });
    fs.chmodSync(path.join(dir, 'other'), 0o755);
    fs.writeFileSync(path.join(dir, 'plain'), '', { mode: 0o644 });
    fs.chmodSync(path.join(dir, 'plain'), 0o644);
    // a .cmd/.bat shim cannot be started without a shell: skip it and keep searching
    assert.equal(findOnPath('tool', { PATH: [dir, later].join(path.delimiter), PATHEXT: '.CMD;.EXE' }, 'win32'), path.join(later, 'tool.EXE'));
    assert.equal(findOnPath('shim', { PATH: dir, PATHEXT: '.EXE;.BAT;.CMD' }, 'win32'), null);
    assert.equal(findOnPath('other', { PATH: dir }, 'linux'), path.join(dir, 'other'));
    assert.equal(findOnPath('absent', { PATH: dir }, 'linux'), null);
    const rel = path.relative(process.cwd(), later);
    const same = (a, b) => process.platform === 'win32' ? a?.toLowerCase() === b.toLowerCase() : a === b;
    const found = findOnPath('tool', { PATH: rel, PATHEXT: '.EXE' }, 'win32');
    assert.ok(path.isAbsolute(found) && same(found, path.join(later, 'tool.EXE')), `a relative PATH entry yields an absolute path (got ${found})`);
    if (process.platform === 'win32') t.diagnostic('execute-bit check runs on POSIX hosts only');
    else assert.equal(findOnPath('plain', { PATH: dir }, 'linux'), null, 'a file without the execute bit is not an executable');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
