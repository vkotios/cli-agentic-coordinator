#!/usr/bin/env node
// Local pre-push gate: run before asking to push. From orch/:
//
//   npm run gate [-- --base <git ref>]      (default base: origin/main)
//
// Runs every step and prints one summary, so one failure does not hide the others.
// Required steps: typecheck, lint (orch and ../hooks), commit-stage tests, release scan.
// Lint is advisory for now: it runs and its findings are shown, but they do not fail the
// gate until the existing findings are fixed and lint joins CI.
// Optional scanners run only when installed on PATH: Semgrep (p/security-audit and
// p/javascript, metrics off, never --config auto), OSV-Scanner (orch/package-lock.json),
// Gitleaks (commits from <base> to HEAD, with ../.gitleaks.toml) and PSScriptAnalyzer
// (orch/viewer/tail-view.ps1, Windows PowerShell only). A missing scanner is reported as
// "skipped (not installed)", never as a pass.
// Exit code: 0 = every step that ran passed, 1 = a step failed.
// This is a local convenience; the GitHub CI check remains the merge gate.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ORCH = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const ROOT = path.dirname(ORCH);

/**
 * Find an executable on PATH. Returns its path or null. The gate starts tools without a
 * shell, so on Windows only PATHEXT entries that run that way (.exe, .com) count: a
 * .cmd/.bat shim is skipped and the search goes on to later PATH directories. Elsewhere
 * the file needs its execute bit.
 */
export function findOnPath(name, env = process.env, platform = process.platform) {
  const runnable = (p) => {
    if (!fs.statSync(p).isFile()) return false;
    if (platform === 'win32') return true;
    try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
  };
  const dirs = String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean);
  const exts = platform === 'win32'
    ? String(env.PATHEXT ?? '.COM;.EXE').split(';').filter((e) => /^\.(exe|com)$/i.test(e))
    : [''];
  for (const entry of dirs) {
    // Resolve the directory through the filesystem (as the shell does, so "link/.." follows
    // the link) and keep it absolute, so the file launched from another cwd is the one found.
    let dir;
    try { dir = fs.realpathSync(entry); } catch { continue; }
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try { if (runnable(candidate)) return candidate; } catch { /* not here */ }
    }
  }
  return null;
}

/**
 * @typedef {{ name: string, required: boolean, cmd?: string, args?: string[], cwd?: string,
 *   env?: Record<string, string>, missing?: string, missingExit?: number, missingTool?: string,
 *   advisory?: boolean }} Step
 */

/**
 * The ordered list of steps. `has(name)` returns an executable path or null.
 * Each step: { name, required, cmd, args, cwd } or, for a missing optional tool,
 * { name, required: false, missing: '<tool>' }.
 * @param {{ has: (name: string) => string | null, base?: string, platform?: string, node?: string }} options
 * @returns {Step[]}
 */
export function planSteps({ has, base = 'origin/main', platform = process.platform, node = process.execPath }) {
  const eslint = path.join(ORCH, 'node_modules', 'eslint', 'bin', 'eslint.js');
  /** @type {Step[]} */
  const steps = [
    { name: 'typecheck', required: true, cmd: node, args: [path.join(ORCH, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.json'], cwd: ORCH },
    { name: 'lint (orch)', required: true, advisory: true, cmd: node, args: [eslint, '.'], cwd: ORCH },
    { name: 'lint (hooks)', required: true, advisory: true, cmd: node, args: [eslint, '--config', 'orch/eslint.config.mjs', 'hooks'], cwd: ROOT },
    { name: 'tests (commit stage)', required: true, cmd: node, args: ['tools/ci-run.mjs', '--mode', 'commit'], cwd: ORCH },
    { name: 'release scan', required: true, cmd: node, args: ['tools/release-scan.mjs'], cwd: ORCH },
  ];
  const optional = (name, tool, args, cwd, env) => {
    const exe = has(tool);
    steps.push(exe ? { name, required: false, cmd: exe, args, cwd, env } : { name, required: false, missing: tool });
  };
  optional('semgrep', 'semgrep', ['scan', '--metrics=off', '--config', 'p/security-audit', '--config', 'p/javascript', '--error', 'orch/src', 'orch/bin', 'orch/gui', 'hooks'], ROOT, { SEMGREP_SEND_METRICS: 'off' });
  optional('osv-scanner', 'osv-scanner', ['scan', '-L', 'orch/package-lock.json'], ROOT);
  optional('gitleaks', 'gitleaks', ['git', '--config', '.gitleaks.toml', '--redact', `--log-opts=${base}..HEAD`, '.'], ROOT);
  if (platform === 'win32') {
    const ps = has('powershell');
    const script = "$ErrorActionPreference = 'Stop'; if (-not (Get-Module -ListAvailable PSScriptAnalyzer)) { exit 3 }; Import-Module PSScriptAnalyzer; $r = Invoke-ScriptAnalyzer -Path 'viewer/tail-view.ps1' -Severity Warning,Error; $r | Format-Table -AutoSize | Out-String | Write-Output; if ($r) { exit 1 }";
    steps.push(ps ? { name: 'PSScriptAnalyzer', required: false, cmd: ps, args: ['-NoProfile', '-NonInteractive', '-Command', script], cwd: ORCH, missingExit: 3, missingTool: 'PSScriptAnalyzer' } : { name: 'PSScriptAnalyzer', required: false, missing: 'powershell' });
  }
  return steps;
}

/** Turn per-step results into summary lines and an exit code. */
export function summarize(results) {
  const lines = results.map((r) => `${r.status.padEnd(28)} ${r.name}${r.detail ? `  (${r.detail})` : ''}`);
  const failed = results.filter((r) => r.status === 'FAIL');
  const advisory = results.filter((r) => r.status === 'findings (advisory)');
  lines.push(failed.length ? `GATE FAILED: ${failed.map((r) => r.name).join(', ')}` : 'GATE PASSED (skipped steps are listed above and were not checked)');
  if (advisory.length) lines.push(`advisory, not counted: ${advisory.map((r) => r.name).join(', ')}`);
  return { lines, code: failed.length ? 1 : 0 };
}

function runStep(step) {
  if (step.missing) return { name: step.name, status: 'skipped (not installed)', detail: step.missing };
  console.log(`\n=== ${step.name}`);
  const started = Date.now();
  const r = spawnSync(step.cmd, step.args, { cwd: step.cwd, stdio: 'inherit', env: { ...process.env, ...(step.env || {}) }, windowsHide: true });
  const secs = `${Math.round((Date.now() - started) / 1000)}s`;
  if (r.error) return { name: step.name, status: 'FAIL', detail: `could not start: ${r.error.message}` };
  if (step.missingExit !== undefined && r.status === step.missingExit) return { name: step.name, status: 'skipped (not installed)', detail: step.missingTool };
  const failed = r.status !== 0;
  return { name: step.name, status: !failed ? 'pass' : step.advisory ? 'findings (advisory)' : 'FAIL', detail: !failed ? secs : `exit ${r.status ?? r.signal}, ${secs}` };
}

function main() {
  const args = process.argv.slice(2);
  const i = args.indexOf('--base');
  const base = i >= 0 ? args[i + 1] : 'origin/main';
  if (!base || base.startsWith('-')) { console.error('usage: node tools/pre-push-gate.mjs [--base <git ref>]'); process.exit(2); }
  const results = planSteps({ has: (n) => findOnPath(n), base }).map(runStep);
  const { lines, code } = summarize(results);
  console.log('\n=== pre-push gate summary');
  for (const line of lines) console.log(line);
  process.exitCode = code;
}

/** @param {string} p */
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) main();
