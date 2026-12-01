// Phase 4 evaluation harness: offline tests.
//
// Everything here runs without a model: the runner takes an injectable executor,
// so the worktree isolation, usage, median and canary-scoring behaviour is
// exercised with a fake executor that only touches the throwaway worktree.
// The real executor (through `orch run` / `orch review`) is wired but never
// invoked by this file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import './helpers.mjs';
import { loadCase, listCases, validateCase, caseHashOf, evaluateChecks } from '../src/eval/cases.mjs';
import { runEval, parseRoute, normalizeUsage, extractFindings, scoreCanary } from '../src/eval/runner.mjs';
import { buildEvalReport, listEvalRuns, median, evalRunsDir } from '../src/eval/report.mjs';
import { runCommand, COMMANDS } from '../src/cli.mjs';
import { writeJsonAtomic } from '../src/util.mjs';

const gitIn = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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
  const { caseHash, ...raw } = caseObj;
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
  bad((c) => { c.acceptance.checks.push({ id: 'greet-file', type: 'file-exists', path: 'src/eval-smoke/greet.mjs' }); }, /duplicate check id/);
  const canary = loadCase('sample-canary-v1');
  const canaryBase = JSON.parse(JSON.stringify(canary));
  delete canaryBase.caseHash;
  assert.throws(() => validateCase({ ...canaryBase, seededDefects: [] }, 'sample-canary-v1'), /seededDefects/);
  assert.throws(() => validateCase({ ...canaryBase, referenceDiff: { files: { 'src/eval-smoke/greet.mjs': 'x' } } }, 'sample-canary-v1'), /referenceDiff/);
  // Invalid JSON on disk is refused, not defaulted.
  const dir = path.join(casesRoot, 'broken-v1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'case.json'), '{ not json');
  assert.throws(() => loadCase('broken-v1', { casesRoot }), /not valid JSON/);
});

test('check evaluation covers the four check types', (t) => {
  const dir = tempDir(t, 'orch-eval-checks-');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/a.mjs'), GREET_OK);
  const checks = [
    { id: 'exists', type: 'file-exists', path: 'src/a.mjs' },
    { id: 'missing', type: 'file-exists', path: 'src/nope.mjs' },
    { id: 'contains', type: 'file-contains', path: 'src/a.mjs', text: 'Hello, ' },
    { id: 'not-contains', type: 'file-not-contains', path: 'src/a.mjs', text: 'Hello, World' },
    { id: 'present-but-should-not-be', type: 'file-not-contains', path: 'src/a.mjs', text: 'export function greet' },
  ];
  const out = evaluateChecks(dir, checks);
  assert.deepEqual(out.map((c) => c.passed), [true, false, true, true, false]);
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
