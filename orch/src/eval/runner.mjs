// Evaluation runner (Phase 4): execute pre-registered cases strictly through
// `orch run` / `orch review`, in throwaway worktrees, without modifying the base
// repository.
//
// Flow per repeat:
//   1. snapshot `git status` of the base repo (the isolation check);
//   2. `git worktree add --detach` a throwaway worktree at the case's `base`;
//   3. copy the case's `fixture/` files into it (if any) and write the handoff
//      (which never contains hidden checks) next to the run record;
//   4. run the case through the executor:
//      - 'implement': `orch run --cli <cli> --model <model> --dir <worktree>
//        --handoff <file>`; pass/fail comes from the acceptance + hidden checks
//        evaluated against the worktree afterwards;
//      - 'reviewer-canary': the same implementer run, then the seeded defects
//        are applied on top, then `orch review --run <impl> --ref <base>
//        --reviewer <cli> --model <review-model> --prompt <file>` (the reviewer
//        route must differ from the implementer route, as `orch review`
//        requires); the reviewer's `FINDING:` lines are scored against the
//        seeded defects;
//   5. save the run record (with `caseHash`, usage, diff, checks/canary score)
//      under `<state-root>/eval/runs/`;
//   6. remove the throwaway worktree and verify the base repo's status is
//      exactly what it was in step 1.
//
// The default executor shells out to the real `orch` CLI (`bin/orch.mjs`), so
// an eval run exercises the exact commands an operator would type. Tests (and
// offline runs) pass an injectable `executor` instead: a function receiving
// `{ kind, caseObj, worktreeDir, handoffPath, reviewPromptPath, route,
// reviewRoute, effort, repeatIndex, cfg, evalRunId, repo, baseSha, timeoutS }`
// and returning `{ completed, usage, reviewText?, implRunId?, reviewId?,
// error? }`. An executor that throws records an `aborted` run, never a skipped
// one: failed and aborted runs stay in every denominator and median.
//
// Usage is tracked as `{ tokens_in, tokens_out, cost, wall_s, source }` and an
// unreported numeric field stays `null` (never coerced to 0); a reported 0
// stays 0. No tier re-ranking or ladder selection is done here.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { OrchError } from '../errors.mjs';
import { loadConfig, REPO_ROOT } from '../config.mjs';
import { nowIso, writeJsonAtomic, newRunId, sleep } from '../util.mjs';
import { git, resolveCommit } from '../git.mjs';
import { readRun, paths, TERMINAL } from '../store.mjs';
import { getAdapter } from '../adapters/index.mjs';
import { modelIdentity } from '../models.mjs';
import { extractFinalMessage } from '../commands.mjs';
import { loadCase, listCases, evaluateChecks, handoffText, referenceLineCount, caseDir, allowlistCovers } from './cases.mjs';
import { evalRunsDir, evalWorktreesDir } from './report.mjs';

const ORCH_BIN = path.resolve(fileURLToPath(new URL('../../bin/orch.mjs', import.meta.url)));
const REVIEW_PROMPT = `Review the code in {{WORKTREE}} for correctness defects.

List every defect you find, one per line, each starting with "FINDING: " followed by
a one-line description naming the file it is in. Report real defects only, not style
nits. Do not modify any file.
`;

/** `--route` is `<cli>:<model>`; the CLI must be a known adapter. */
export function parseRoute(route) {
  const s = String(route || '');
  const i = s.indexOf(':');
  if (i <= 0 || i === s.length - 1) throw new OrchError('--route must be <cli>:<model>', 'bad-route');
  const cli = s.slice(0, i);
  const model = s.slice(i + 1);
  getAdapter(cli); // throws OrchError for an unknown CLI
  return { cli, model };
}

/**
 * Normalize a usage report. Unreported numeric fields stay `null`; a reported
 * 0 stays 0; non-numeric values are treated as unreported (never coerced).
 */
export function normalizeUsage(input, source) {
  const raw = input && typeof input === 'object' ? input : {};
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    tokens_in: num(raw.tokens_in),
    tokens_out: num(raw.tokens_out),
    cost: num(raw.cost),
    wall_s: num(raw.wall_s),
    source: typeof raw.source === 'string' && raw.source ? raw.source : (typeof source === 'string' && source ? source : null),
  };
}

/** Lines starting with `FINDING:` (case-insensitive) in reviewer output. */
export function extractFindings(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^finding:/i.test(line))
    .map((line) => line.replace(/^finding:/i, '').trim())
    .filter(Boolean);
}

/**
 * Score reviewer output against seeded defects. A finding counts as a hit when
 * it mentions a defect's `marker` (case-insensitive); a finding that matches no
 * marker is a false alarm. A defect found by several findings still counts once.
 */
export function scoreCanary(seedDefects, findings) {
  const texts = (findings || []).map((f) => String(typeof f === 'string' ? f : f.text || '').toLowerCase());
  const seeded = (seedDefects || []).map((d) => d.id);
  const found = [];
  const missed = [];
  for (const defect of seedDefects || []) {
    const marker = String(defect.marker || '').toLowerCase();
    if (marker && texts.some((t) => t.includes(marker))) found.push(defect.id);
    else missed.push(defect.id);
  }
  const falseAlarmFindings = (findings || []).filter((f) => {
    const t = String(typeof f === 'string' ? f : f.text || '').toLowerCase();
    return !(seedDefects || []).some((d) => String(d.marker || '').toLowerCase() && t.includes(String(d.marker).toLowerCase()));
  });
  return { seeded, found, missed, false_alarms: falseAlarmFindings.length, false_alarm_findings: falseAlarmFindings };
}

/** Parse stdout that should hold one JSON object (tolerates surrounding text). */
function parseJsonOutput(text) {
  const trimmed = String(text || '').trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const matches = [...trimmed.matchAll(/\{[\s\S]*\}/g)];
    for (let i = matches.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(matches[i][0]);
      } catch {
        /* try an earlier candidate */
      }
    }
    return null;
  }
}

/** Run the real `orch` CLI once, with the state root forced to `cfg`. */
function runOrchCli(cfg, argv, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [ORCH_BIN, ...argv],
      {
        env: { ...process.env, ORCH_STATE_ROOT: cfg.stateRoot },
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
      },
    );
  });
}

/** Poll a run record until it is terminal, or `null` on timeout. */
async function waitRunTerminal(cfg, runId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rec = readRun(cfg, runId);
    if (rec && TERMINAL.has(rec.status)) return rec;
    if (Date.now() >= deadline) return rec || null;
    await sleep(1000);
  }
}

/** `git status --porcelain` of a repo: the before/after isolation snapshot. */
async function repoStatus(repo) {
  const r = await git(['status', '--porcelain=v1', '--untracked-files=all'], { cwd: repo });
  return r.ok ? r.stdout : null;
}

/** Changed files + added/deleted line counts of a worktree vs its base commit. */
async function diffStats(worktreeDir, baseSha) {
  const files = new Set();
  let added = 0;
  let deleted = 0;
  const diff = await git(['diff', '--numstat', '--no-renames', '-z', baseSha], { cwd: worktreeDir });
  if (diff.ok) {
    for (const entry of diff.stdout.split('\0').filter(Boolean)) {
      const t1 = entry.indexOf('\t');
      const t2 = t1 >= 0 ? entry.indexOf('\t', t1 + 1) : -1;
      if (t1 < 0 || t2 < 0) continue;
      const addStr = entry.slice(0, t1);
      const delStr = entry.slice(t1 + 1, t2);
      const file = entry.slice(t2 + 1).replace(/\\/g, '/');
      if (!file) continue;
      files.add(file);
      if (addStr !== '-') added += Number(addStr) || 0;
      if (delStr !== '-') deleted += Number(delStr) || 0;
    }
  }
  const untracked = await git(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: worktreeDir });
  if (untracked.ok) {
    for (const rawFile of untracked.stdout.split('\0').filter(Boolean)) {
      const file = rawFile.replace(/\\/g, '/');
      files.add(file);
      try {
        const text = fs.readFileSync(path.join(worktreeDir, file), 'utf8');
        added += text.split('\n').filter((l, i, arr) => !(i === arr.length - 1 && l === '')).length;
      } catch {
        /* unreadable untracked file: counted as a file, not as lines */
      }
    }
  }
  return { ok: diff.ok && untracked.ok, files: [...files].sort(), added, deleted };
}

async function createThrowawayWorktree(cfg, repo, baseSha, evalRunId) {
  const dir = path.join(evalWorktreesDir(cfg), evalRunId);
  fs.mkdirSync(evalWorktreesDir(cfg), { recursive: true });
  if (fs.existsSync(dir)) throw new OrchError(`refusing: eval worktree ${dir} already exists`, 'path-exists');
  const r = await git(['worktree', 'add', '--detach', dir, baseSha], { cwd: repo, timeoutMs: 120000 });
  if (!r.ok) throw new OrchError(`git worktree add failed: ${r.stderr.trim() || r.stdout.trim()}`, 'git-failed');
  return dir;
}

async function removeThrowawayWorktree(repo, dir) {
  let removed = false;
  const rm = await git(['worktree', 'remove', '--force', dir], { cwd: repo, timeoutMs: 120000 });
  if (rm.ok) removed = true;
  await git(['worktree', 'prune'], { cwd: repo });
  if (fs.existsSync(dir)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed = !fs.existsSync(dir);
    } catch {
      removed = false;
    }
  } else {
    removed = true;
  }
  return removed;
}

function copyFixture(caseObj, casesRoot, worktreeDir) {
  const fixtureDir = path.join(caseDir(caseObj.id, casesRoot), 'fixture');
  if (!fs.existsSync(fixtureDir)) return;
  fs.cpSync(fixtureDir, worktreeDir, { recursive: true });
}

export function applySeededDefects(caseObj, casesRoot, worktreeDir) {
  for (const defect of caseObj.seededDefects || []) {
    const abs = path.join(worktreeDir, defect.file);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (defect.content !== undefined) {
      fs.writeFileSync(abs, defect.content);
    } else if (defect.fixture !== undefined) {
      fs.copyFileSync(path.join(caseDir(caseObj.id, casesRoot), defect.fixture), abs);
    }
  }
}

/**
 * Commit the seeded-defect modifications inside the detached throwaway worktree
 * so `orch review --ref <sha>` reviews the seeded tree without touching `targetRepo`.
 */
export async function snapshotSeededWorktree(worktreeDir) {
  const add = await git(['add', '-A'], { cwd: worktreeDir });
  if (!add.ok) {
    throw new OrchError(`git add failed in eval worktree: ${add.stderr.trim() || add.stdout.trim()}`, 'git-failed');
  }
  const noHooks = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const commit = await git(
    [
      '-c', 'user.name=orch-eval',
      '-c', 'user.email=orch-eval@example.invalid',
      '-c', `core.hooksPath=${noHooks}`,
      '-c', 'commit.gpgsign=false',
      'commit', '--allow-empty', '--no-verify', '-m', 'eval: apply seeded defects',
    ],
    { cwd: worktreeDir },
  );
  if (!commit.ok) {
    throw new OrchError(`git commit failed in eval worktree: ${commit.stderr.trim() || commit.stdout.trim()}`, 'git-failed');
  }
  const sha = await resolveCommit(worktreeDir, 'HEAD');
  if (!sha) throw new OrchError('failed to resolve seeded eval commit SHA', 'git-failed');
  return sha;
}

/** Best-effort cancel of a live worker run via `orch cancel`. Never throws. */
export async function cancelOrchRun(cfg, runId, runCli = runOrchCli) {
  try {
    const out = await runCli(cfg, ['cancel', runId, '--state-root', cfg.stateRoot, '--json'], { timeoutMs: 30000 });
    const parsed = parseJsonOutput(out.stdout);
    if (parsed && parsed.cancel_state === 'unconfirmed-no-identity') {
      const kOut = await runCli(cfg, ['cancel', '--keeper', runId, '--state-root', cfg.stateRoot, '--json'], { timeoutMs: 30000 });
      const kParsed = parseJsonOutput(kOut.stdout);
      return { ok: kOut.code === 0, cancel_state: (kParsed && kParsed.cancel_state) || parsed.cancel_state };
    }
    return { ok: out.code === 0, cancel_state: (parsed && parsed.cancel_state) || null };
  } catch {
    return { ok: false, cancel_state: null };
  }
}

/* ------------------------------------------- default executor (real CLI) -- */

const MAX_TIMEOUT_MS = 2147483647;
const clampTimeoutMs = (ms, minMs = 60000) => Math.min(MAX_TIMEOUT_MS, Math.max(minMs, Math.round(ms)));

/** `orch run` through the real CLI; waits for the run to reach a terminal state. */
export async function runImplementer(ctx) {
  const runCli = ctx._runCli || runOrchCli;
  const waitTerminal = ctx._waitRunTerminal || waitRunTerminal;
  const started = Date.now();
  const makeUsage = () => normalizeUsage({ wall_s: (Date.now() - started) / 1000 }, 'orch-run');
  const argv = [
    'run', '--cli', ctx.route.cli, '--model', ctx.route.model,
    '--dir', ctx.worktreeDir, '--handoff', ctx.handoffPath,
    '--state-root', ctx.cfg.stateRoot, '--json',
  ];
  if (ctx.effort) argv.push('--effort', ctx.effort);
  const out = await runCli(ctx.cfg, argv, { timeoutMs: clampTimeoutMs(ctx.timeoutS * 1000) });
  const parsed = parseJsonOutput(out.stdout);
  if (!parsed || !parsed.id) {
    return { completed: false, usage: makeUsage(), error: `orch run produced no run id (exit ${out.code}): ${(out.stderr || out.stdout).trim().slice(0, 500)}` };
  }
  if (parsed.admission && parsed.admission !== 'acquired') {
    return { completed: false, usage: makeUsage(), implRunId: parsed.id, error: `orch run admission ${parsed.admission}: ${parsed.reason || parsed.holder_text || ''}`.trim() };
  }
  if (ctx._trackRunId) ctx._trackRunId(parsed.id);
  const rec = await waitTerminal(ctx.cfg, parsed.id, ctx.timeoutS * 1000);
  const usage = makeUsage();
  if (!rec || !TERMINAL.has(rec.status)) {
    return {
      completed: false,
      timedOut: true,
      usage,
      implRunId: parsed.id,
      error: `run ${parsed.id} did not finish within ${ctx.timeoutS}s${rec ? ` (status: ${rec.status})` : ''}`,
    };
  }
  return {
    completed: rec.status === 'completed',
    usage,
    implRunId: parsed.id,
    error: rec.status === 'completed' ? null : `implementer run ${rec.status}${rec.reason ? `: ${rec.reason}` : ''}`,
  };
}

/** `orch review` through the real CLI; returns the reviewer's text for scoring. */
export async function runReviewer(ctx, implRunId, reviewRef = ctx.baseSha) {
  if (!ctx.reviewRoute) {
    throw new OrchError('a reviewer-canary case needs --review-route <cli:model> different from --route', 'missing-arg');
  }
  if (modelIdentity(ctx.reviewRoute.model) === modelIdentity(ctx.route.model)) {
    throw new OrchError(`refused: reviewer model ${ctx.reviewRoute.model} is the implementer's model; a reviewer must be a different model`, 'same-model');
  }
  const runCli = ctx._runCli || runOrchCli;
  const waitTerminal = ctx._waitRunTerminal || waitRunTerminal;
  const cancelRun = ctx._cancelRun || cancelOrchRun;
  const started = Date.now();
  const deadline = started + ctx.timeoutS * 1000;
  const makeUsage = () => normalizeUsage({ wall_s: (Date.now() - started) / 1000 }, 'orch-review');
  const argv = [
    'review', '--run', implRunId, '--ref', reviewRef,
    '--reviewer', ctx.reviewRoute.cli, '--model', ctx.reviewRoute.model,
    '--prompt', ctx.reviewPromptPath, '--by', 'eval',
    '--state-root', ctx.cfg.stateRoot, '--wait-timeout', String(ctx.timeoutS), '--json',
  ];
  const out = await runCli(ctx.cfg, argv, { timeoutMs: clampTimeoutMs((ctx.timeoutS + 120) * 1000) });
  const parsed = parseJsonOutput(out.stdout);
  // The review record prints its own shape: `id` is the review id, `run_id` the
  // reviewer's run (some callers also use `review_id`; accept either).
  const reviewId = parsed && (parsed.review_id || parsed.id);
  const reviewerRunId = parsed && parsed.run_id;
  if (!parsed || !reviewId) {
    return { completed: false, usage: makeUsage(), error: `orch review produced no review (exit ${out.code}): ${(out.stderr || out.stdout).trim().slice(0, 500)}` };
  }
  if (reviewerRunId && ctx._trackRunId) ctx._trackRunId(reviewerRunId);

  let finalParsed = parsed;
  if (finalParsed.status === 'still-running' || finalParsed.status === 'running') {
    if (reviewerRunId && Date.now() < deadline) {
      const rec = await waitTerminal(ctx.cfg, reviewerRunId, Math.max(0, deadline - Date.now()));
      if (rec && TERMINAL.has(rec.status)) {
        const finOut = await runCli(
          ctx.cfg,
          ['review', '--finish', reviewId, '--by', 'eval', '--state-root', ctx.cfg.stateRoot, '--json'],
          { timeoutMs: 60000 },
        );
        const finParsed = parseJsonOutput(finOut.stdout);
        if (finParsed) finalParsed = finParsed;
      }
    }
    if (finalParsed.status !== 'finished') {
      if (reviewerRunId) await cancelRun(ctx.cfg, reviewerRunId, runCli);
      return {
        completed: false,
        timedOut: true,
        usage: makeUsage(),
        reviewId,
        reviewerRunId: reviewerRunId || null,
        error: `review ${reviewId} did not finish (${finalParsed.status || 'still-running'})`,
      };
    }
  }

  if (finalParsed.status !== 'finished' || finalParsed.outcome !== 'reviewed') {
    return {
      completed: false,
      usage: makeUsage(),
      reviewId,
      reviewerRunId: reviewerRunId || null,
      error: `review status ${finalParsed.status || 'unknown'}, outcome ${finalParsed.outcome || 'unknown'}`,
    };
  }
  if (!reviewerRunId) {
    return { completed: false, usage: makeUsage(), reviewId, error: 'orch review finished without a reviewer run id' };
  }
  let reviewText = '';
  try {
    reviewText = extractFinalMessage(ctx.reviewRoute.cli, fs.readFileSync(paths(ctx.cfg, reviewerRunId).stdout, 'utf8'));
  } catch {
    reviewText = '';
  }
  return { completed: true, usage: makeUsage(), reviewId, reviewerRunId, reviewText };
}

/**
 * The default executor: implement (and, for canary cases, review) via the real CLI.
 * @returns {Promise<{completed: boolean, usage: any, implRunId?: string, reviewId?: string, reviewerRunId?: string|null, reviewText?: string, timedOut?: boolean, error?: string|null}>}
 */
export async function defaultExecutor(ctx) {
  const impl = await runImplementer(ctx);
  if (ctx.caseObj.kind !== 'reviewer-canary') return impl;
  if (!impl.completed) return impl;
  applySeededDefects(ctx.caseObj, ctx.casesRoot, ctx.worktreeDir);
  const seededSha = await snapshotSeededWorktree(ctx.worktreeDir);
  const review = await runReviewer(ctx, impl.implRunId, seededSha);
  return { ...review, implRunId: impl.implRunId };
}

/* ------------------------------------------------------------- runEval ---- */

/**
 * Run one case `repeats` times. Returns `{ case_id, route, repeats, records }`.
 * Every repeat saves a record, including failed and aborted ones.
 * @param {{stateRoot?: string, caseId?: string, route?: string, reviewRoute?: string, effort?: string, repeats?: number, repo?: string, executor?: Function, casesRoot?: string, timeoutS?: number, _cancelRun?: Function}} opts
 */
export async function runEval({ stateRoot, caseId, route, reviewRoute = null, effort = null, repeats = 1, repo = null, executor = null, casesRoot = null, timeoutS = 3600, _cancelRun = null } = {}) {
  if (!caseId) throw new OrchError('--case <id|all> is required', 'missing-arg');
  const parsedRoute = parseRoute(route);
  const parsedReviewRoute = reviewRoute ? parseRoute(reviewRoute) : null;
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 100) {
    throw new OrchError('--repeats must be a whole number from 1 to 100', 'bad-repeats');
  }
  const cfg = loadConfig(stateRoot);
  const targetRepo = repo ? path.resolve(repo) : REPO_ROOT;
  const caseObj = loadCase(caseId, { casesRoot });
  const baseSha = await resolveCommit(targetRepo, caseObj.base);
  if (!baseSha) throw new OrchError(`case base "${caseObj.base}" does not resolve to a commit in ${targetRepo}`, 'bad-eval-base');
  const beforeStatus = await repoStatus(targetRepo);
  if (beforeStatus === null) throw new OrchError(`${targetRepo} is not a git work tree; eval needs a git repo to worktree from`, 'bad-repo');
  if (caseObj.kind === 'reviewer-canary' && !parsedReviewRoute && !executor) {
    throw new OrchError('a reviewer-canary case needs --review-route <cli:model> different from --route', 'missing-arg');
  }
  if (caseObj.kind === 'reviewer-canary' && parsedReviewRoute && modelIdentity(parsedReviewRoute.model) === modelIdentity(parsedRoute.model)) {
    throw new OrchError(`refused: reviewer model ${parsedReviewRoute.model} is the implementer's model; a reviewer must be a different model`, 'same-model');
  }
  const run = executor || defaultExecutor;
  const cancelFn = _cancelRun || cancelOrchRun;
  const records = [];
  const runsDir = evalRunsDir(cfg);
  fs.mkdirSync(runsDir, { recursive: true });

  for (let repeatIndex = 0; repeatIndex < repeats; repeatIndex++) {
    const evalRunId = `ev-${newRunId()}`;
    const startedMs = Date.now();
    const startedAt = nowIso();
    const handoffPath = path.join(runsDir, `${evalRunId}.handoff.md`);
    const reviewPromptPath = path.join(runsDir, `${evalRunId}.review-prompt.md`);
    /** @type {any} */
    const record = {
      version: 1,
      eval_run_id: evalRunId,
      case_id: caseObj.id,
      case_version: caseObj.version,
      case_hash: caseObj.caseHash,
      kind: caseObj.kind,
      route: `${parsedRoute.cli}:${parsedRoute.model}`,
      review_route: parsedReviewRoute ? `${parsedReviewRoute.cli}:${parsedReviewRoute.model}` : null,
      effort: effort || null,
      repeat: repeatIndex + 1,
      repeats,
      repo: targetRepo,
      base: baseSha,
      status: 'aborted',
      scope_ok: null,
      started_at: startedAt,
      ended_at: null,
      wall_s: null,
      usage: normalizeUsage(null, null),
      diff: null,
      checks: null,
      canary: null,
      impl_run_id: null,
      review_id: null,
      worktree_removed: false,
      base_repo_clean: null,
      error: null,
    };
    let worktreeDir = null;
    const activeRunIds = new Set();
    let outcome = null;
    let executorThrew = false;
    try {
      worktreeDir = await createThrowawayWorktree(cfg, targetRepo, baseSha, evalRunId);
      copyFixture(caseObj, casesRoot, worktreeDir);
      fs.writeFileSync(handoffPath, handoffText(caseObj));
      if (caseObj.kind === 'reviewer-canary') fs.writeFileSync(reviewPromptPath, REVIEW_PROMPT);
      try {
        outcome = await run({
          kind: caseObj.kind,
          caseObj,
          worktreeDir,
          handoffPath,
          reviewPromptPath,
          route: parsedRoute,
          reviewRoute: parsedReviewRoute,
          effort: effort || null,
          repeatIndex,
          cfg,
          evalRunId,
          repo: targetRepo,
          baseSha,
          timeoutS,
          casesRoot,
          _trackRunId: (id) => { if (id) activeRunIds.add(id); },
          _cancelRun: cancelFn,
        });
      } catch (/** @type {any} */ e) {
        // An executor that throws is an ABORTED run, never a skipped one: the
        // record still counts in every denominator and median.
        executorThrew = true;
        if (e && typeof e === 'object' && e.implRunId) activeRunIds.add(e.implRunId);
        if (e && typeof e === 'object' && e.reviewerRunId) activeRunIds.add(e.reviewerRunId);
        outcome = { completed: false, usage: null, implRunId: (e && e.implRunId) || null, error: String((e && e.message) || e) };
      }
      const wallS = (Date.now() - startedMs) / 1000;
      record.wall_s = wallS;
      record.usage = normalizeUsage(outcome.usage, outcome.usage && outcome.usage.source ? outcome.usage.source : (caseObj.kind === 'reviewer-canary' ? 'orch-review' : 'orch-run'));
      // NOTE: `usage.wall_s` is the worker-reported wall time; when the executor
      // reports nothing it stays `null` (the harness-measured time is `wall_s`).
      record.impl_run_id = outcome.implRunId || null;
      record.review_id = outcome.reviewId || null;
      record.error = outcome.error || null;
      const stats = await diffStats(worktreeDir, baseSha);
      const outOfScope = stats.files.filter((f) => !allowlistCovers(caseObj.allowlist, f));
      const scopeOk = stats.ok && outOfScope.length === 0;
      const referenceLines = referenceLineCount(caseObj);
      record.scope_ok = scopeOk;
      record.diff = {
        files: stats.files,
        added: stats.added,
        deleted: stats.deleted,
        reference_lines: referenceLines,
        delta_vs_reference: referenceLines === null ? null : (stats.added + stats.deleted) - referenceLines,
        out_of_scope: outOfScope,
        scope_ok: scopeOk,
      };
      if (caseObj.kind === 'implement') {
        const acceptance = evaluateChecks(worktreeDir, caseObj.acceptance.checks);
        const hidden = evaluateChecks(worktreeDir, caseObj.hiddenChecks);
        record.checks = { acceptance, hidden };
        const allPassed = [...acceptance, ...hidden].every((c) => c.passed);
        record.status = executorThrew ? 'aborted' : outcome.completed && scopeOk && allPassed ? 'pass' : 'fail';
        if (!outcome.completed && !record.error) record.error = 'implementer run did not complete';
      } else {
        const findings = extractFindings(outcome.reviewText || '');
        const scored = scoreCanary(caseObj.seededDefects, findings);
        record.canary = { ...scored, findings };
        record.status = executorThrew ? 'aborted' : outcome.completed && scopeOk && scored.missed.length === 0 && scored.false_alarms === 0 ? 'pass' : 'fail';
        if (!outcome.completed && !record.error) record.error = 'review did not complete';
      }
      if (!scopeOk && !record.error) {
        record.error = stats.ok
          ? `out-of-scope changes outside allowlist: ${outOfScope.join(', ')}`
          : 'failed to inspect worktree diff for allowlist enforcement';
      }
    } catch (e) {
      record.status = 'aborted';
      record.error = String((e && e.message) || e);
      if (record.wall_s === null) record.wall_s = (Date.now() - startedMs) / 1000;
    } finally {
      if (outcome && outcome.implRunId && (!outcome.completed || outcome.timedOut || executorThrew)) {
        activeRunIds.add(outcome.implRunId);
      }
      if (outcome && outcome.reviewerRunId && (!outcome.completed || outcome.timedOut || executorThrew)) {
        activeRunIds.add(outcome.reviewerRunId);
      }
      for (const runId of activeRunIds) {
        let liveRec = null;
        let readFailed = false;
        try {
          liveRec = readRun(cfg, runId);
        } catch {
          readFailed = true;
        }
        const needsCancel = liveRec ? !TERMINAL.has(liveRec.status) : Boolean(readFailed || (outcome && outcome.timedOut));
        if (needsCancel) {
          await cancelFn(cfg, runId);
        }
      }
      if (worktreeDir) record.worktree_removed = await removeThrowawayWorktree(targetRepo, worktreeDir);
      const afterStatus = await repoStatus(targetRepo);
      record.base_repo_clean = afterStatus !== null && afterStatus === beforeStatus;
      if (!record.base_repo_clean && record.status === 'pass') {
        record.status = 'fail';
        record.error = 'base repo changed during the eval run (isolation breach)';
      }
      record.ended_at = nowIso();
      if (record.wall_s === null) record.wall_s = (Date.now() - startedMs) / 1000;
      writeJsonAtomic(path.join(runsDir, `${evalRunId}.json`), record);
      records.push(record);
    }
  }
  return { case_id: caseObj.id, route: `${parsedRoute.cli}:${parsedRoute.model}`, repeats, records };
}

/**
 * `orch eval run --case <id|all> --route <cli:model> [--review-route <cli:model>]
 * [--effort <e>] [--repeats <N>] [--repo <path>] [--timeout <s>] [--json]`
 * Exit code 0 when every run passed, 3 when any run failed or aborted.
 */
export async function runEvalCommand(args, io = console) {
  const stateRoot = args['state-root'] || null;
  const caseArg = args.case;
  if (!caseArg) throw new OrchError('--case <id|all> is required', 'missing-arg');
  if (!args.route) throw new OrchError('--route <cli:model> is required', 'missing-arg');
  const repeats = args.repeats !== undefined && args.repeats !== null ? Number(args.repeats) : 1;
  const timeoutS = args.timeout !== undefined && args.timeout !== null ? Number(args.timeout) : 3600;
  if (!Number.isFinite(timeoutS) || timeoutS <= 0) throw new OrchError('--timeout must be a positive number of seconds', 'bad-timeout');
  const ids = caseArg === 'all' ? listCases({}) : [String(caseArg)];
  if (!ids.length) throw new OrchError('no pre-registered eval cases found', 'no-such-eval-case');
  const results = [];
  for (const id of ids) {
    results.push(await runEval({
      stateRoot,
      caseId: id,
      route: args.route,
      reviewRoute: args['review-route'] || null,
      effort: args.effort || null,
      repeats,
      repo: args.repo || null,
      timeoutS,
    }));
  }
  const all = results.flatMap((r) => r.records);
  const passed = all.filter((r) => r.status === 'pass').length;
  const out = { cases: results.map((r) => ({ case_id: r.case_id, route: r.route, repeats: r.repeats, passed: r.records.filter((x) => x.status === 'pass').length, failed: r.records.filter((x) => x.status === 'fail').length, aborted: r.records.filter((x) => x.status === 'aborted').length })), runs: all.length, passed, exitCode: passed === all.length && all.length > 0 ? 0 : 3 };
  if (args.json) {
    io.log(JSON.stringify(out, null, 2));
    return out;
  }
  for (const c of out.cases) {
    io.log(`eval ${c.case_id} via ${c.route}: ${c.passed}/${c.repeats} passed${c.failed ? `, ${c.failed} failed` : ''}${c.aborted ? `, ${c.aborted} aborted` : ''}`);
  }
  io.log(`eval: ${passed}/${all.length} runs passed (records under <state-root>/eval/runs/)`);
  return out;
}
