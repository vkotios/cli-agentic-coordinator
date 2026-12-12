// Phase 4 evaluation harness: offline tests.
//
// Everything here runs without a model: the runner takes an injectable executor,
// so the worktree isolation, usage, median and canary-scoring behaviour is
// exercised with a fake executor that only touches the throwaway worktree.
// The real executor (through `orch run` / `orch review`) is wired but never
// invoked by this file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import './helpers.mjs';
import { loadCase, listCases, validateCase, caseHashOf, evaluateChecks } from '../src/eval/cases.mjs';
import {
  runEval,
  parseRoute,
  normalizeUsage,
  extractFindings,
  scoreCanary,
  runImplementer,
  runReviewer,
  defaultExecutor,
  snapshotSeededWorktree,
} from '../src/eval/runner.mjs';
import { buildEvalReport, aggregateEvalRuns, listEvalRuns, median, evalRunsDir, reportEvalCommand } from '../src/eval/report.mjs';
import { runCommand, COMMANDS } from '../src/cli.mjs';
import { writeJsonAtomic } from '../src/util.mjs';
import { loadConfig } from '../src/config.mjs';
import { paths } from '../src/store.mjs';

const gitIn = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function tempDir(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeGitRepo(t) {
  const root = tempDir(t, 'orch-eval-repo-');
  gitIn(root, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(root, 'README.md'), 'base\n');
  gitIn(root, 'add', '.');
  gitIn(root, 'commit', '-qm', 'base');
  return root;
}

function writeCase(casesRoot, caseObj) {
  const dir = path.join(casesRoot, caseObj.id);
  fs.mkdirSync(dir, { recursive: true });
  const { caseHash: _caseHash, ...raw } = caseObj;
  fs.writeFileSync(path.join(dir, 'case.json'), JSON.stringify(raw, null, 2) + '\n');
  return dir;
}

function cloneCase(t, casesRoot, id) {
  const loaded = loadCase(id);
  const dir = writeCase(casesRoot, loaded);
  const fixtureSrc = path.join(fileURLToPath(new URL('../eval/cases', import.meta.url)), id, 'fixture');
  if (fs.existsSync(fixtureSrc)) fs.cpSync(fixtureSrc, path.join(dir, 'fixture'), { recursive: true });
  return loaded;
}

function repoStatus(repo) {
  return execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: repo, encoding: 'utf8' });
}

function repoWorktrees(repo) {
  return execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' });
}

function repoWorktreeCount(repo) {
  return repoWorktrees(repo).split('\n').filter((line) => line.startsWith('worktree ')).length;
}

const GREET_OK = 'export function greet(name) {\n  return `Hello, ${name}!`;\n}\n';

/* ------------------------------------------------------- case validation -- */

test('sample cases load, list, and hash reproducibly', () => {
  const smoke = loadCase('sample-smoke-v1');
  assert.equal(loadCase('sample-smoke-v1').caseHash, smoke.caseHash);
  assert.match(smoke.caseHash, /^[0-9a-f]{64}$/);
  assert.equal(smoke.kind, 'implement');
  const canary = loadCase('sample-canary-v1');
  assert.equal(canary.kind, 'reviewer-canary');
  assert.equal(canary.seededDefects.length, 2);
  assert.deepEqual(listCases({}).sort(), ['sample-canary-v1', 'sample-smoke-v1']);
  // The same case text hashes the same; any change hashes differently.
  assert.equal(caseHashOf(smoke), smoke.caseHash);
  const changed = { ...smoke, version: '2' };
  delete changed.caseHash;
  assert.notEqual(caseHashOf(changed), smoke.caseHash);
});

test('case validation refuses missing, malformed and leaking cases', (t) => {
  const casesRoot = tempDir(t, 'orch-eval-cases-');
  assert.throws(() => loadCase('no-such-case', { casesRoot }), /no pre-registered eval case/);
  const smoke = loadCase('sample-smoke-v1');
  const base = JSON.parse(JSON.stringify(smoke));
  delete base.caseHash;
  const bad = (mutate, pattern) => {
    const copy = JSON.parse(JSON.stringify(base));
    mutate(copy);
    assert.throws(() => validateCase(copy, 'sample-smoke-v1'), pattern);
  };
  bad((c) => { c.kind = 'audit'; }, /kind/);
  bad((c) => { c.id = 'other-id'; }, /does not match/);
  bad((c) => { c.allowlist = ['../outside']; }, /allowlist/);
  bad((c) => { c.acceptance.checks[0].path = 'elsewhere/x.mjs'; }, /outside the allowlist/);
  bad((c) => { delete c.referenceDiff; }, /referenceDiff/);
  bad((c) => { c.hiddenChecks = []; }, /hidden check/);
  bad((c) => { c.handoff += ' (see greet-export for details)'; }, /leaks hidden check/);
  bad((c) => { c.acceptance.checks.push({ id: 'x', type: 'file-exists', path: 'src/eval-smoke/greet.mjs' }); }, /min 2 chars/);
  bad((c) => {
    c.hiddenChecks.push({ id: 'c2', type: 'file-exists', path: 'src/eval-smoke/greet.mjs', description: 'off by one' });
    c.handoff += ' (avoid off   by one errors)';
  }, /leaks hidden check/);
  bad((c) => { c.acceptance.checks.push({ id: 'cmd-empty', type: 'command', argv: [] }); }, /argv/);
  bad((c) => { c.acceptance.checks.push({ id: 'cmd-timeout', type: 'command', argv: ['node', '-v'], timeout_s: 0 }); }, /timeout_s/);
  bad((c) => { c.acceptance.checks.push({ id: 'greet-file', type: 'file-exists', path: 'src/eval-smoke/greet.mjs' }); }, /duplicate check id/);
  // Token-boundary ID check: 'id' must not falsely trigger on normal English word 'valid'.
  const boundaryOk = JSON.parse(JSON.stringify(base));
  boundaryOk.handoff += ' Make sure the return value is valid.';
  boundaryOk.hiddenChecks.push({ id: 'id', type: 'file-exists', path: 'src/eval-smoke/greet.mjs' });
  assert.equal(validateCase(boundaryOk, 'sample-smoke-v1').id, 'sample-smoke-v1');
  // Valid command check passes schema validation.
  const cmdValid = JSON.parse(JSON.stringify(base));
  cmdValid.acceptance.checks.push({ id: 'cmd-ok', type: 'command', argv: ['node', '-e', 'process.exit(0)'], timeout_s: 5 });
  assert.equal(validateCase(cmdValid, 'sample-smoke-v1').id, 'sample-smoke-v1');

  const canary = loadCase('sample-canary-v1');
  const canaryBase = JSON.parse(JSON.stringify(canary));
  delete canaryBase.caseHash;
  assert.throws(() => validateCase({ ...canaryBase, seededDefects: [] }, 'sample-canary-v1'), /seededDefects/);
  assert.throws(() => validateCase({ ...canaryBase, referenceDiff: { files: { 'src/eval-smoke/greet.mjs': 'x' } } }, 'sample-canary-v1'), /referenceDiff/);
  assert.throws(() => validateCase({ ...canaryBase, handoff: `${canaryBase.handoff} Watch out for d1-off-by-one.` }, 'sample-canary-v1'), /leaks seeded defect id/);
  assert.throws(() => validateCase({ ...canaryBase, handoff: `${canaryBase.handoff} Check empty name handling.` }, 'sample-canary-v1'), /leaks seeded defect.*marker/);
  const shortDescCanary = JSON.parse(JSON.stringify(canaryBase));
  shortDescCanary.seededDefects[0].description = 'off by one';
  shortDescCanary.handoff += ' Avoid off by one bugs.';
  assert.throws(() => validateCase(shortDescCanary, 'sample-canary-v1'), /leaks seeded defect.*description/);
  // Invalid JSON on disk is refused, not defaulted.
  const dir = path.join(casesRoot, 'broken-v1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'case.json'), '{ not json');
  assert.throws(() => loadCase('broken-v1', { casesRoot }), /not valid JSON/);
});

test('check evaluation covers all five check types, binary file-equals, directory failures, and reduced env', (t) => {
  const dir = tempDir(t, 'orch-eval-checks-');
  fs.mkdirSync(path.join(dir, 'src/subdir'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/a.mjs'), GREET_OK);
  const binBytes = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x41]);
  fs.writeFileSync(path.join(dir, 'src/raw.bin'), binBytes);
  const binHash = crypto.createHash('sha256').update(binBytes).digest('hex');
  const textHash = crypto.createHash('sha256').update(Buffer.from(GREET_OK, 'utf8')).digest('hex');
  const prevSecret = process.env.ORCH_EVAL_SECRET_SHOULD_NOT_LEAK;
  process.env.ORCH_EVAL_SECRET_SHOULD_NOT_LEAK = 'top-secret';
  t.after(() => {
    if (prevSecret === undefined) delete process.env.ORCH_EVAL_SECRET_SHOULD_NOT_LEAK;
    else process.env.ORCH_EVAL_SECRET_SHOULD_NOT_LEAK = prevSecret;
  });
  const checks = [
    { id: 'exists', type: 'file-exists', path: 'src/a.mjs' },
    { id: 'missing', type: 'file-exists', path: 'src/nope.mjs' },
    { id: 'missing-not-contains', type: 'file-not-contains', path: 'src/nope.mjs', text: 'anything' },
    { id: 'contains', type: 'file-contains', path: 'src/a.mjs', text: 'Hello, ' },
    { id: 'not-contains', type: 'file-not-contains', path: 'src/a.mjs', text: 'Hello, World' },
    { id: 'present-but-should-not-be', type: 'file-not-contains', path: 'src/a.mjs', text: 'export function greet' },
    { id: 'equals-text-match', type: 'file-equals', path: 'src/a.mjs', sha256: textHash },
    { id: 'equals-text-mismatch', type: 'file-equals', path: 'src/a.mjs', sha256: '0'.repeat(64) },
    { id: 'equals-binary-match', type: 'file-equals', path: 'src/raw.bin', sha256: binHash },
    { id: 'dir-exists-fail', type: 'file-exists', path: 'src/subdir' },
    { id: 'dir-contains-fail', type: 'file-contains', path: 'src/subdir', text: 'x' },
    { id: 'dir-not-contains-fail', type: 'file-not-contains', path: 'src/subdir', text: 'x' },
    { id: 'dir-equals-fail', type: 'file-equals', path: 'src/subdir', sha256: textHash },
    { id: 'cmd-pass', type: 'command', argv: ['node', '-e', 'if (process.env.ORCH_EVAL_SECRET_SHOULD_NOT_LEAK) process.exit(9);'] },
    { id: 'cmd-fail', type: 'command', argv: ['node', '-e', 'process.exit(2)'] },
  ];
  const out = evaluateChecks(dir, checks);
  assert.deepEqual(
    out.map((c) => c.passed),
    [true, false, true, true, true, false, true, false, true, false, false, false, false, true, false],
  );
  // Behavioral sample-smoke-v1 checks reject hardcoded Hello, World! and accept real greet().
  const smoke = loadCase('sample-smoke-v1');
  fs.mkdirSync(path.join(dir, 'src/eval-smoke'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/eval-smoke/greet.mjs'), "export function greet() { return 'Hello, World!'; }\n");
  assert.equal(evaluateChecks(dir, smoke.acceptance.checks).every((c) => c.passed), true);
  assert.equal(evaluateChecks(dir, smoke.hiddenChecks).every((c) => c.passed), false);
  fs.writeFileSync(path.join(dir, 'src/eval-smoke/greet.mjs'), GREET_OK);
  assert.equal(evaluateChecks(dir, smoke.acceptance.checks).every((c) => c.passed), true);
  assert.equal(evaluateChecks(dir, smoke.hiddenChecks).every((c) => c.passed), true);
});

/* --------------------------------------------------------- worktree isolation -- */

test('throwaway worktree: the base repo stays clean and the worktree is removed', async (t) => {
  const repo = makeGitRepo(t);
  const stateRoot = tempDir(t, 'orch-eval-state-');
  const casesRoot = tempDir(t, 'orch-eval-cases-');
  const smoke = cloneCase(t, casesRoot, 'sample-smoke-v1');
  const before = repoStatus(repo);
  let seenHandoff = '';
  const executor = async ({ worktreeDir, handoffPath }) => {
    seenHandoff = fs.readFileSync(handoffPath, 'utf8');
    // The executor may only touch the throwaway worktree, never the base repo.
    assert.equal(path.resolve(worktreeDir).startsWith(path.resolve(repo) + path.sep), false);
    fs.writeFileSync(path.join(worktreeDir, 'src/eval-smoke/greet.mjs'), GREET_OK);
    return { completed: true, usage: {} };
  };
  const out = await runEval({ stateRoot, caseId: 'sample-smoke-v1', route: 'codex:model-a', repo, casesRoot, executor });
  assert.equal(out.records.length, 1);
  const record = out.records[0];
  assert.equal(record.status, 'pass');
  assert.equal(record.case_hash, smoke.caseHash);
  assert.equal(record.worktree_removed, true);
  assert.equal(record.base_repo_clean, true);
  assert.equal(record.diff.delta_vs_reference, 0);
  assert.equal(repoStatus(repo), before);
  assert.equal(repoWorktreeCount(repo), 1, 'no eval worktree remains registered');
  assert.ok(!seenHandoff.includes('greet-export'), 'handoff never leaks hidden checks');
  assert.ok(fs.existsSync(path.join(evalRunsDir({ stateRoot }), `${record.eval_run_id}.json`)));
});

/* ------------------------------------------------------------- null vs 0 -- */

test('unreported usage stays null; a reported 0 stays 0', () => {
  assert.deepEqual(normalizeUsage(null), { tokens_in: null, tokens_out: null, cost: null, wall_s: null, source: null });
  assert.deepEqual(normalizeUsage({}), { tokens_in: null, tokens_out: null, cost: null, wall_s: null, source: null });
  assert.deepEqual(normalizeUsage({ tokens_in: 0, tokens_out: 120, cost: 0 }), { tokens_in: 0, tokens_out: 120, cost: 0, wall_s: null, source: null });
  // A string is not a number: never coerced, never 0.
  assert.equal(normalizeUsage({ tokens_in: '5' }).tokens_in, null);
  assert.equal(normalizeUsage({ cost: Number.NaN }).cost, null);
});

test('run records keep null usage and preserve reported zeros across repeats', async (t) => {
  const repo = makeGitRepo(t);
  const stateRoot = tempDir(t, 'orch-eval-state-');
  const casesRoot = tempDir(t, 'orch-eval-cases-');
  cloneCase(t, casesRoot, 'sample-smoke-v1');
  const executor = async ({ worktreeDir, repeatIndex }) => {
    fs.writeFileSync(path.join(worktreeDir, 'src/eval-smoke/greet.mjs'), GREET_OK);
    return repeatIndex === 0 ? { completed: true, usage: {} } : { completed: true, usage: { tokens_in: 0, tokens_out: 40, cost: 0 } };
  };
  const out = await runEval({ stateRoot, caseId: 'sample-smoke-v1', route: 'codex:model-a', repeats: 2, repo, casesRoot, executor });
  assert.deepEqual(out.records[0].usage, { tokens_in: null, tokens_out: null, cost: null, wall_s: null, source: 'orch-run' });
  assert.equal(out.records[1].usage.tokens_in, 0);
  assert.equal(out.records[1].usage.cost, 0);
  assert.equal(out.records[1].usage.tokens_out, 40);
});

/* ------------------------------------------------------- median aggregation -- */

test('median aggregation counts failed and aborted runs in denominators and medians', async (t) => {
  const repo = makeGitRepo(t);
  const stateRoot = tempDir(t, 'orch-eval-state-');
  const casesRoot = tempDir(t, 'orch-eval-cases-');
  cloneCase(t, casesRoot, 'sample-smoke-v1');
  const executor = async ({ worktreeDir, repeatIndex }) => {
    if (repeatIndex === 0) {
      fs.writeFileSync(path.join(worktreeDir, 'src/eval-smoke/greet.mjs'), GREET_OK);
      return { completed: true, usage: {} };
    }
    if (repeatIndex === 1) return { completed: false, usage: {}, error: 'worker failed' };
    throw new Error('launch blew up');
  };
  const out = await runEval({ stateRoot, caseId: 'sample-smoke-v1', route: 'codex:model-a', repeats: 3, repo, casesRoot, executor });
  assert.deepEqual(out.records.map((r) => r.status), ['pass', 'fail', 'aborted']);
  assert.equal(out.records[2].error, 'launch blew up');
  const report = buildEvalReport({ stateRoot });
  assert.equal(report.runs, 3);
  assert.equal(report.rows.length, 1);
  const row = report.rows[0];
  assert.equal(row.runs, 3);
  assert.equal(row.passed, 1);
  assert.equal(row.pass_rate, 1 / 3);
  // Median wall time is over all three runs, failed and aborted included.
  assert.equal(row.median_wall_s, median(out.records.map((r) => r.wall_s)));
  assert.ok(typeof row.median_wall_s === 'number' && row.median_wall_s >= 0);
  // Usage coverage: nothing reported on any run.
  assert.deepEqual(row.usage_coverage, { tokens_in: 0, tokens_out: 0, cost: 0, wall_s: 0 });
});

test('seeded records aggregate medians, diff deltas and usage coverage', (t) => {
  const stateRoot = tempDir(t, 'orch-eval-state-');
  const dir = evalRunsDir({ stateRoot });
  const seed = (id, status, wallS, delta, usage) => writeJsonAtomic(path.join(dir, `${id}.json`), {
    version: 1, eval_run_id: id, case_id: 'sample-smoke-v1', case_version: '1', case_hash: 'a'.repeat(64),
    kind: 'implement', route: 'codex:model-a', status, wall_s: wallS, usage,
    diff: { files: [], added: 0, deleted: 0, reference_lines: 3, delta_vs_reference: delta },
  });
  seed('r1', 'pass', 10, 2, { tokens_in: 100, tokens_out: 50, cost: 0.01, wall_s: 10, source: 'orch-run' });
  seed('r2', 'fail', 20, 8, { tokens_in: null, tokens_out: null, cost: null, wall_s: 20, source: 'orch-run' });
  seed('r3', 'aborted', 30, 4, { tokens_in: null, tokens_out: null, cost: null, wall_s: null, source: null });
  seed('r4', 'pass', 40, null, { tokens_in: 10, tokens_out: null, cost: null, wall_s: 40, source: 'orch-run' });
  assert.equal(listEvalRuns({ stateRoot }).length, 4);
  const report = buildEvalReport({ stateRoot });
  const row = report.rows[0];
  assert.equal(row.pass_rate, 0.5);
  assert.equal(row.median_wall_s, 25);
  assert.equal(row.median_diff_delta, 4);
  assert.equal(row.usage_coverage.tokens_in, 0.5);
  assert.equal(row.usage_coverage.tokens_out, 0.25);
  assert.equal(row.usage_coverage.cost, 0.25);
  assert.equal(row.usage_coverage.wall_s, 0.75);
  assert.equal(median([]), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

/* ------------------------------------------------------- reviewer canary -- */

test('canary scoring: defects found vs false alarms', () => {
  const defects = [
    { id: 'd1-off-by-one', marker: 'off-by-one' },
    { id: 'd2-empty-name', marker: 'empty name' },
  ];
  assert.deepEqual(extractFindings('FINDING: off-by-one in greet\nnote: fine\nFINDING:  caching looks odd\n'), ['off-by-one in greet', 'caching looks odd']);
  const scored = scoreCanary(defects, ['the greet helper has an off-by-one error', 'something about caching']);
  assert.deepEqual(scored.found, ['d1-off-by-one']);
  assert.deepEqual(scored.missed, ['d2-empty-name']);
  assert.equal(scored.false_alarms, 1);
  const clean = scoreCanary(defects, ['off-by-one in greet', 'greet throws on an empty name']);
  assert.deepEqual(clean.missed, []);
  assert.equal(clean.false_alarms, 0);
});

test('canary run: pass needs every defect found and no false alarms', async (t) => {
  const repo = makeGitRepo(t);
  const stateRoot = tempDir(t, 'orch-eval-state-');
  const casesRoot = tempDir(t, 'orch-eval-cases-');
  cloneCase(t, casesRoot, 'sample-canary-v1');
  const noisy = 'FINDING: greet has an off-by-one error dropping the last character\nFINDING: greet throws on an empty name\nFINDING: the file uses tabs\n';
  const clean = 'FINDING: greet has an off-by-one error dropping the last character\nFINDING: greet throws on an empty name\n';
  const executor = async ({ repeatIndex }) => ({ completed: true, usage: {}, reviewText: repeatIndex === 0 ? noisy : clean });
  const out = await runEval({ stateRoot, caseId: 'sample-canary-v1', route: 'codex:model-a', repeats: 2, repo, casesRoot, executor });
  assert.equal(out.records[0].status, 'fail');
  assert.deepEqual(out.records[0].canary.found, ['d1-off-by-one', 'd2-empty-name']);
  assert.equal(out.records[0].canary.false_alarms, 1);
  assert.equal(out.records[1].status, 'pass');
  const row = buildEvalReport({ stateRoot }).rows[0];
  assert.equal(row.canary.seeded, 4);
  assert.equal(row.canary.found, 4);
  assert.equal(row.canary.found_rate, 1);
  assert.equal(row.canary.false_alarms, 1);
  assert.equal(row.canary.median_false_alarms, 0.5);
  assert.equal(row.median_diff_delta, null);
});

/* ------------------------------------------------------------- CLI wiring -- */

test('orch eval is wired: report reads saved runs, bad input is refused', async (t) => {
  assert.ok(COMMANDS.includes('eval'));
  const stateRoot = tempDir(t, 'orch-eval-state-');
  const dir = evalRunsDir({ stateRoot });
  writeJsonAtomic(path.join(dir, 'r1.json'), {
    version: 1, eval_run_id: 'r1', case_id: 'sample-smoke-v1', case_version: '1', case_hash: 'b'.repeat(64),
    kind: 'implement', route: 'codex:model-a', status: 'pass', wall_s: 5,
    usage: { tokens_in: 1, tokens_out: 1, cost: null, wall_s: 5, source: 'orch-run' },
    diff: { files: [], added: 3, deleted: 0, reference_lines: 3, delta_vs_reference: 0 },
  });
  const lines = [];
  const io = { log: (s) => lines.push(String(s)) };
  const report = await runCommand('eval', { _: ['report'], 'state-root': stateRoot, json: true }, io);
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].pass_rate, 1);
  assert.match(lines.join('\n'), /sample-smoke-v1/);
  await assert.rejects(runCommand('eval', { _: ['run'], case: 'no-such-case', route: 'codex:model-a', 'state-root': stateRoot }, io), /no pre-registered eval case/);
  await assert.rejects(runCommand('eval', { _: ['run'], case: 'sample-smoke-v1', 'state-root': stateRoot }, io), /--route/);
  await assert.rejects(runCommand('eval', { _: ['bogus'], 'state-root': stateRoot }, io), /usage: orch eval/);
  // A report filtered to a case with no runs is empty, not an error.
  const empty = await runCommand('eval', { _: ['report'], case: 'sample-canary-v1', 'state-root': stateRoot, json: true }, io);
  assert.equal(empty.rows.length, 0);
});

test('route parsing refuses malformed and unknown routes', () => {
  assert.deepEqual(parseRoute('codex:gpt-5'), { cli: 'codex', model: 'gpt-5' });
  assert.deepEqual(parseRoute('opencode:glm-4.7'), { cli: 'opencode', model: 'glm-4.7' });
  assert.throws(() => parseRoute('codex'), /--route must be/);
  assert.throws(() => parseRoute('codex:'), /--route must be/);
  assert.throws(() => parseRoute('no-such-cli:model'), /unknown --cli/);
});

/* --------------------------------------------------- Cubic review P1/P2 fixes -- */

test('allowlist is enforced against out-of-scope edits before scoring pass', async (t) => {
  const repo = makeGitRepo(t);
  const stateRoot = tempDir(t, 'orch-eval-state-');
  const casesRoot = tempDir(t, 'orch-eval-cases-');
  cloneCase(t, casesRoot, 'sample-smoke-v1');
  const executor = async ({ worktreeDir }) => {
    fs.writeFileSync(path.join(worktreeDir, 'src/eval-smoke/greet.mjs'), GREET_OK);
    fs.writeFileSync(path.join(worktreeDir, 'README.md'), 'out-of-scope edit\n');
    return { completed: true, usage: {} };
  };
  const out = await runEval({ stateRoot, caseId: 'sample-smoke-v1', route: 'codex:model-a', repo, casesRoot, executor });
  const record = out.records[0];
  assert.equal(record.scope_ok, false);
  assert.equal(record.diff.scope_ok, false);
  assert.deepEqual(record.diff.out_of_scope, ['README.md']);
  assert.equal(record.status, 'fail');
  assert.match(record.error, /out-of-scope/);
});

test('aggregateEvalRuns keeps different case versions and hashes in separate rows', () => {
  const rows = aggregateEvalRuns([
    { case_id: 'c1', case_version: '1', case_hash: 'a'.repeat(64), kind: 'implement', route: 'codex:m1', status: 'pass', wall_s: 2, usage: {} },
    { case_id: 'c1', case_version: '2', case_hash: 'a'.repeat(64), kind: 'implement', route: 'codex:m1', status: 'fail', wall_s: 4, usage: {} },
    { case_id: 'c1', case_version: '2', case_hash: 'b'.repeat(64), kind: 'implement', route: 'codex:m1', status: 'pass', wall_s: 6, usage: {} },
  ]);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => [r.case_version, r.case_hash.slice(0, 4), r.pass_rate]), [
    ['1', 'aaaa', 1],
    ['2', 'aaaa', 0],
    ['2', 'bbbb', 1],
  ]);
});

test('runImplementer measures wall_s after waitRunTerminal and marks timeout cleanly', async (t) => {
  const stateRoot = tempDir(t, 'orch-eval-state-');
  const cfg = loadConfig(stateRoot);
  const ctx = {
    cfg,
    route: { cli: 'codex', model: 'model-a' },
    worktreeDir: tempDir(t, 'orch-eval-wt-'),
    handoffPath: path.join(stateRoot, 'handoff.md'),
    timeoutS: 5,
    _runCli: async () => ({ code: 0, stdout: JSON.stringify({ id: 'run-1', admission: 'acquired' }), stderr: '' }),
    _waitRunTerminal: async () => {
      await new Promise((r) => setTimeout(r, 45));
      return { id: 'run-1', status: 'completed' };
    },
  };
  const ok = await runImplementer(ctx);
  assert.equal(ok.completed, true);
  assert.ok(ok.usage.wall_s >= 0.03, `expected wall_s >= 0.03, got ${ok.usage.wall_s}`);

  const timedOut = await runImplementer({
    ...ctx,
    _waitRunTerminal: async () => {
      await new Promise((r) => setTimeout(r, 30));
      return { id: 'run-1', status: 'running' };
    },
  });
  assert.equal(timedOut.completed, false);
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.implRunId, 'run-1');
  assert.ok(timedOut.usage.wall_s >= 0.02);
});

test('runEval cancels acquired/timed-out worker run before removing throwaway worktree', async (t) => {
  const repo = makeGitRepo(t);
  const stateRoot = tempDir(t, 'orch-eval-state-');
  const casesRoot = tempDir(t, 'orch-eval-cases-');
  cloneCase(t, casesRoot, 'sample-smoke-v1');
  const cfg = loadConfig(stateRoot);
  const events = [];
  const runId = '20260101-000000-aa11bb';
  const out = await runEval({
    stateRoot,
    caseId: 'sample-smoke-v1',
    route: 'codex:model-a',
    repo,
    casesRoot,
    _cancelRun: async (_cfg, id) => {
      events.push({ action: 'cancel', id, worktreeStillExists: fs.existsSync(events[0].worktreeDir) });
      return { ok: true, cancel_state: 'cancelled' };
    },
    executor: async ({ worktreeDir, _trackRunId }) => {
      events.push({ action: 'exec', worktreeDir });
      fs.mkdirSync(paths(cfg, runId).dir, { recursive: true });
      writeJsonAtomic(paths(cfg, runId).record, { id: runId, status: 'running' });
      _trackRunId(runId);
      return { completed: false, timedOut: true, implRunId: runId, usage: { wall_s: 1 }, error: 'timed out' };
    },
  });
  assert.equal(out.records[0].status, 'fail');
  assert.equal(out.records[0].worktree_removed, true);
  assert.equal(events.length, 2);
  assert.equal(events[1].action, 'cancel');
  assert.equal(events[1].id, runId);
  assert.equal(events[1].worktreeStillExists, true, 'cancel must run before worktree removal');
});

test('reviewer-canary commits seeded defects inside throwaway worktree and passes seeded SHA as --ref', async (t) => {
  const repo = makeGitRepo(t);
  const baseHead = gitIn(repo, 'rev-parse', 'HEAD');
  const stateRoot = tempDir(t, 'orch-eval-state-');
  const casesRoot = tempDir(t, 'orch-eval-cases-');
  const canary = cloneCase(t, casesRoot, 'sample-canary-v1');
  const wt = tempDir(t, 'orch-eval-wt-');
  const wtPath = path.join(wt, 'canary');
  gitIn(repo, 'worktree', 'add', '--detach', wtPath, baseHead);
  t.after(() => {
    try { gitIn(repo, 'worktree', 'remove', '--force', wtPath); } catch { /* cleaned */ }
  });
  const cfg = loadConfig(stateRoot);
  const implRunId = '20260101-000000-bb22cc';
  const revRunId = '20260101-000000-cc33dd';
  fs.mkdirSync(paths(cfg, revRunId).dir, { recursive: true });
  fs.writeFileSync(
    paths(cfg, revRunId).stdout,
    `${JSON.stringify({ type: 'result', is_error: false, result: 'FINDING: off-by-one in greet\nFINDING: empty name throws' })}\n`,
  );
  let seenRef = null;
  const result = await defaultExecutor({
    cfg,
    caseObj: canary,
    casesRoot,
    worktreeDir: wtPath,
    handoffPath: path.join(stateRoot, 'handoff.md'),
    reviewPromptPath: path.join(stateRoot, 'review.md'),
    route: { cli: 'codex', model: 'model-a' },
    reviewRoute: { cli: 'claude', model: 'model-b' },
    baseSha: baseHead,
    timeoutS: 10,
    _runCli: async (_cfg, argv) => {
      if (argv[0] === 'run') return { code: 0, stdout: JSON.stringify({ id: implRunId, admission: 'acquired' }), stderr: '' };
      if (argv[0] === 'review') {
        seenRef = argv[argv.indexOf('--ref') + 1];
        return { code: 0, stdout: JSON.stringify({ review_id: 'rv-20260101-000000-112233', run_id: revRunId, status: 'finished', outcome: 'reviewed' }), stderr: '' };
      }
      return { code: 1, stdout: '', stderr: '' };
    },
    _waitRunTerminal: async () => ({ id: implRunId, status: 'completed' }),
  });
  assert.equal(result.completed, true);
  assert.match(result.reviewText, /off-by-one/);
  assert.ok(seenRef && seenRef !== baseHead, 'review --ref must be the seeded commit SHA, not baseSha');
  const committedFile = gitIn(wtPath, 'show', `${seenRef}:src/eval-smoke/greet.mjs`);
  assert.match(committedFile, /empty name/);
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), baseHead, 'targetRepo HEAD must remain untouched');
  assert.equal(repoStatus(repo), '', 'targetRepo working tree must remain clean');
});

test('snapshotSeededWorktree isolates temporary commit to throwaway worktree only', async (t) => {
  const repo = makeGitRepo(t);
  const baseHead = gitIn(repo, 'rev-parse', 'HEAD');
  const wtBase = tempDir(t, 'orch-eval-wt2-');
  const wtPath = path.join(wtBase, 'detached');
  gitIn(repo, 'worktree', 'add', '--detach', wtPath, baseHead);
  t.after(() => {
    try { gitIn(repo, 'worktree', 'remove', '--force', wtPath); } catch { /* cleaned */ }
  });
  fs.writeFileSync(path.join(wtPath, 'seeded.txt'), 'defect\n');
  const seededSha = await snapshotSeededWorktree(wtPath);
  assert.notEqual(seededSha, baseHead);
  assert.equal(gitIn(wtPath, 'show', `${seededSha}:seeded.txt`), 'defect');
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), baseHead);
  assert.equal(repoStatus(repo), '');
});

test('runReviewer handles still-running via finish or cancel and never treats unfinished review as completed', async (t) => {
  const stateRoot = tempDir(t, 'orch-eval-state-');
  const cfg = loadConfig(stateRoot);
  const revRunId = '20260101-000000-dd44ee';
  const reviewId = 'rv-20260101-000000-445566';
  fs.mkdirSync(paths(cfg, revRunId).dir, { recursive: true });
  fs.writeFileSync(
    paths(cfg, revRunId).stdout,
    `${JSON.stringify({ type: 'result', is_error: false, result: 'FINDING: empty name throws' })}\n`,
  );

  const baseCtx = {
    cfg,
    route: { cli: 'codex', model: 'model-a' },
    reviewRoute: { cli: 'claude', model: 'model-b' },
    reviewPromptPath: path.join(stateRoot, 'review.md'),
    baseSha: 'a'.repeat(40),
    timeoutS: 5,
  };

  // Case 1: still-running and never finishes -> cancelled and completed: false.
  const cancelled = [];
  const unfinished = await runReviewer({
    ...baseCtx,
    _runCli: async () => ({ code: 4, stdout: JSON.stringify({ review_id: reviewId, run_id: revRunId, status: 'still-running' }), stderr: '' }),
    _waitRunTerminal: async () => ({ id: revRunId, status: 'running' }),
    _cancelRun: async (_cfg, id) => {
      cancelled.push(id);
      return { ok: true, cancel_state: 'cancelled' };
    },
  }, 'impl-1');
  assert.equal(unfinished.completed, false);
  assert.equal(unfinished.timedOut, true);
  assert.deepEqual(cancelled, [revRunId]);

  // Case 2: still-running then terminal + --finish returns finished/reviewed -> completed: true.
  const finishedAfterPoll = await runReviewer({
    ...baseCtx,
    _runCli: async (_cfg, argv) => {
      if (argv.includes('--finish')) {
        return { code: 0, stdout: JSON.stringify({ id: reviewId, run_id: revRunId, status: 'finished', outcome: 'reviewed' }), stderr: '' };
      }
      return { code: 4, stdout: JSON.stringify({ review_id: reviewId, run_id: revRunId, status: 'still-running' }), stderr: '' };
    },
    _waitRunTerminal: async () => ({ id: revRunId, status: 'completed' }),
  }, 'impl-1');
  assert.equal(finishedAfterPoll.completed, true);
  assert.match(finishedAfterPoll.reviewText, /empty name/);

  // Case 3: finished with outcome not-reviewed -> completed: false.
  const notReviewed = await runReviewer({
    ...baseCtx,
    _runCli: async () => ({ code: 6, stdout: JSON.stringify({ id: reviewId, run_id: revRunId, status: 'finished', outcome: 'not-reviewed' }), stderr: '' }),
  }, 'impl-1');
  assert.equal(notReviewed.completed, false);
});

test('snapshotSeededWorktree skips repo hooks, sub-ms timeout_s clamps to >=1ms, and report headings show case_hash', async (t) => {
  const repo = makeGitRepo(t);
  const head = gitIn(repo, 'rev-parse', 'HEAD');
  const hooksDir = tempDir(t, 'orch-eval-hooks-');
  const marker = path.join(hooksDir, 'post-commit-ran');
  fs.writeFileSync(path.join(hooksDir, 'post-commit'), `#!/bin/sh\necho ran > "${marker.replace(/\\/g, '/')}"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(hooksDir, 'post-commit.cmd'), `@echo off\r\necho ran > "${marker}"\r\n`);
  gitIn(repo, 'config', 'core.hooksPath', hooksDir);

  const wt = tempDir(t, 'orch-eval-wt-hooks-');
  const wtPath = path.join(wt, 'wt');
  gitIn(repo, 'worktree', 'add', '--detach', wtPath, head);
  t.after(() => { try { gitIn(repo, 'worktree', 'remove', '--force', wtPath); } catch { /* cleaned */ } });
  fs.writeFileSync(path.join(wtPath, 'greet.mjs'), 'export function greet() { return "hookless"; }\n');
  const seededSha = await snapshotSeededWorktree(wtPath);
  assert.match(seededSha, /^[0-9a-f]{40,}$/);
  assert.equal(fs.existsSync(marker), false);

  // Positive sub-millisecond timeout_s clamps to 1ms (not 0 / infinite).
  const checkOut = evaluateChecks(wtPath, [
    { id: 'subms', type: 'command', argv: ['node', '-e', 'setTimeout(() => {}, 2000)'], timeout_s: 0.0001 },
  ]);
  assert.equal(checkOut[0].passed, false);

  // Text report distinguishes rows with the same case_id/version but different case_hash.
  const stateRoot = tempDir(t, 'orch-eval-report-');
  const cfg = loadConfig(stateRoot);
  fs.mkdirSync(evalRunsDir(cfg), { recursive: true });
  const baseRec = {
    version: 1,
    case_id: 'dup-case',
    case_version: 1,
    kind: 'implementer',
    route: 'codex:model-a',
    repeat: 1,
    base_sha: head,
    status: 'pass',
    acceptance_passed: true,
    hidden_passed: true,
    diff_delta_lines: 0,
    usage: { tokens_in: null, tokens_out: null, cost: null, wall_s: 1, source: 'unknown' },
  };
  writeJsonAtomic(path.join(evalRunsDir(cfg), 'r1.json'), { ...baseRec, eval_run_id: 'r1', case_hash: 'aaaa1111bbbb2222' });
  writeJsonAtomic(path.join(evalRunsDir(cfg), 'r2.json'), { ...baseRec, eval_run_id: 'r2', case_hash: 'cccc3333dddd4444' });
  const lines = [];
  await reportEvalCommand({ 'state-root': stateRoot }, /** @type {any} */ ({ log: (s) => lines.push(s) }));
  const text = lines.join('\n');
  assert.match(text, /dup-case \(v1 #aaaa1111\)/);
  assert.match(text, /dup-case \(v1 #cccc3333\)/);
});

test('reviewer-canary aggregation separates review_route, same-model rejects upfront, and CLI timeouts clamp to 32-bit int', async (t) => {
  const repo = makeGitRepo(t);
  const head = gitIn(repo, 'rev-parse', 'HEAD');
  const stateRoot = tempDir(t, 'orch-eval-cr-');
  const cfg = loadConfig(stateRoot);
  fs.mkdirSync(evalRunsDir(cfg), { recursive: true });
  const baseCanary = {
    version: 1,
    case_id: 'sample-canary-v1',
    case_version: 1,
    case_hash: 'eeee5555ffff6666',
    kind: 'reviewer-canary',
    route: 'codex:impl-model',
    repeat: 1,
    base_sha: head,
    status: 'pass',
    usage: { tokens_in: null, tokens_out: null, cost: null, wall_s: 1, source: 'unknown' },
    canary: { seeded: ['s1'], found: ['s1'], false_alarms: 0 },
  };
  writeJsonAtomic(path.join(evalRunsDir(cfg), 'c1.json'), { ...baseCanary, eval_run_id: 'c1', review_route: 'claude:rev-a' });
  writeJsonAtomic(path.join(evalRunsDir(cfg), 'c2.json'), { ...baseCanary, eval_run_id: 'c2', review_route: 'gemini:rev-b' });
  const report = buildEvalReport(cfg);
  assert.equal(report.rows.length, 2);
  assert.deepEqual(report.rows.map((r) => r.review_route), ['claude:rev-a', 'gemini:rev-b']);
  const lines = [];
  await reportEvalCommand({ 'state-root': stateRoot }, /** @type {any} */ ({ log: (s) => lines.push(s) }));
  const text = lines.join('\n');
  assert.match(text, /via codex:impl-model \(reviewer claude:rev-a\)/);
  assert.match(text, /via codex:impl-model \(reviewer gemini:rev-b\)/);

  let executorCalled = false;
  await assert.rejects(
    runEval({
      stateRoot,
      caseId: 'sample-canary-v1',
      route: 'codex:same-model',
      reviewRoute: 'claude:same-model',
      repo,
      executor: async () => { executorCalled = true; return {}; },
    }),
    { code: 'same-model' },
  );
  assert.equal(executorCalled, false);

  const timeouts = [];
  const fakeRunCli = async (_cfg, _argv, opts) => {
    timeouts.push(opts.timeoutMs);
    return { code: 1, stdout: '', stderr: 'stubbed' };
  };
  await runImplementer({
    cfg,
    route: { cli: 'codex', model: 'm1' },
    worktreeDir: repo,
    handoffPath: path.join(stateRoot, 'handoff.md'),
    timeoutS: 90.0001,
    _runCli: fakeRunCli,
  });
  await runImplementer({
    cfg,
    route: { cli: 'codex', model: 'm1' },
    worktreeDir: repo,
    handoffPath: path.join(stateRoot, 'handoff.md'),
    timeoutS: 1e9,
    _runCli: fakeRunCli,
  });
  assert.equal(timeouts[0], 90000);
  assert.equal(timeouts[1], 2147483647);
});
