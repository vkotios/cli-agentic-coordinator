// The Foreman's engine functions. The CLI, the MCP tools and the web GUI all call these (and,
// through the dispatcher, `runCommand`), so a GUI button runs the same checks as a command.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { OrchError } from '../errors.mjs';
import { loadConfig } from '../config.mjs';
import { Store } from './store.mjs';
import { validateItem, isProjectId, validateSetup, PARK_TAGS } from './schema.mjs';
import { VERDICTS } from './progress.mjs';
import { readRun } from '../store.mjs';
import { reviewTree } from './git.mjs';

export function openStore(stateRootArg) {
  return Store.open(loadConfig(stateRootArg).stateRoot);
}

function gitTop(repo) {
  try {
    return execFileSync('git', ['-C', repo, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

/**
 * Register a project. The repository must exist and be a git work tree; nothing in it is touched.
 * @param {any} store
 * @param {{id: string, repo: string, defaultBranch?: string, setup?: unknown, setupTimeout?: unknown}} project `setup` is an argv array run in each fresh worktree
 * @param {string} actor
 */
export function addProject(store, { id, repo, defaultBranch = 'main', setup, setupTimeout }, actor) {
  if (!isProjectId(id)) throw new OrchError(`invalid project id "${id}" (lowercase letters, digits, hyphen)`, 'foreman-bad-project');
  if (!repo || !path.isAbsolute(repo) || !fs.existsSync(repo)) throw new OrchError('--repo must be an absolute path to an existing directory', 'foreman-bad-repo');
  if (!gitTop(repo)) throw new OrchError(`${repo} is not inside a git work tree`, 'foreman-bad-repo');
  if (!/^[A-Za-z0-9._/-]{1,100}$/.test(defaultBranch)) throw new OrchError(`invalid branch name "${defaultBranch}"`, 'foreman-bad-branch');
  const checked = validateSetup(setup, setupTimeout);
  if (!checked.ok) throw new OrchError(checked.error, 'foreman-bad-setup');
  return store.addProject({ id, repo: path.resolve(repo), defaultBranch, setup: checked.setup }, actor);
}

/** Set or clear a project's setup command (`argv` null or empty clears it). It applies to runs that start afterwards. */
export function setProjectSetup(store, id, argv, timeoutS, actor) {
  const checked = validateSetup(argv, timeoutS);
  if (!checked.ok) throw new OrchError(checked.error, 'foreman-bad-setup');
  return store.setProjectSetup(id, checked.setup, actor);
}

/**
 * Validate and store one work item. Refuses an item that fails the schema (including one
 * with no acceptance check) and reports every problem at once.
 */
export function enqueue(store, raw, actor) {
  const checked = validateItem(raw);
  if (!checked.ok) {
    throw Object.assign(new OrchError(`work item refused:\n  - ${checked.errors.join('\n  - ')}`, 'foreman-bad-item'), { details: checked.errors });
  }
  return store.insertItem(checked.item, actor);
}

/** Park by hand (operator), with a reason. A running item must be cancelled first. */
export function parkItem(store, id, reason, actor, tag = 'operator') {
  if (!reason || !String(reason).trim()) throw new OrchError('parking needs a reason', 'foreman-reason');
  if (!PARK_TAGS.includes(tag)) throw new OrchError(`unknown park tag ${tag}`, 'foreman-park-tag');
  return store.transition(id, 'parked', { actor, reason: String(reason).trim(), parkTag: tag });
}

/** Return a parked or reviewed item to the ready queue; its attempt count is kept. */
export function requeueItem(store, id, actor, reason = 'requeued') {
  return store.transition(id, 'ready', { actor, reason, patch: { failed_reviews: 0, improvement_rounds: 0, phase: 'local', carry: null, waiting_for: null } });
}

/** Atomically validate a finished review. The optional resolver is trusted runtime
 * injection, never a CLI or answer field; its decision must include the exact
 * review identity, confirmed finding references, higher tier and worker route. */
export function validateReviewFindings(store, id, identity, answers, actor, resolveTrustedDecision = (_context) => null) {
  const decision = resolveTrustedDecision({ id, identity, answers });
  return store.validateReviewFindings(id, identity, answers, actor, decision);
}

export function archiveItem(store, id, actor) {
  return store.transition(id, 'archived', { actor, reason: 'archived' });
}

/** Accept only the current run's unchanged snapshot, retaining genuinely legacy items. */
export function acceptItem(store, id, actor, reason, stateRoot) {
  const item = store.getItem(id);
  if (!item || item.state !== 'needs-review') throw new OrchError(`item ${id} is not awaiting review`, 'foreman-not-needs-review');
  const current = store.currentRun(id);
  const events = store.q("SELECT seq, run, data_json FROM events WHERE item = ? AND kind = 'item-needs-review' ORDER BY seq DESC").all(id);
  const snapshots = events.map((e) => ({ run: e.run, data: e.data_json ? JSON.parse(e.data_json) : {} })).filter((e) => e.data.snapshot_tree);
  const snapshot = snapshots.find((e) => (e.data.run || e.run) === current?.run_id);
  if (snapshots.length) {
    const rec = current?.run_id && readRun(loadConfig(stateRoot), current.run_id);
    const tree = snapshot && rec?.scope?.baseline && current?.worktree ? reviewTree(current.worktree, rec.scope.baseline, rec.orch_written || [], null, item.spec.allowlist) : null;
    if (!tree?.ok || tree.tree !== snapshot?.data.snapshot_tree) throw new OrchError('the worktree differs from the reviewed snapshot', 'foreman-snapshot-mismatch');
  }
  return store.transition(id, 'done', { actor, reason, verifiedReview: {
    attempt: item.attempt, itemRun: item.run_id, runId: current?.id ?? null,
    run: current?.run_id ?? null, runAttempt: current?.attempt ?? null, worktree: current?.worktree ?? null, reviewSeq: events[0]?.seq ?? null,
  } });
}

export function summary(store) {
  return {
    counts: store.counts(),
    projects: store.listProjects().map((p) => ({ id: p.id, repo: p.repo, paused: p.paused, setup: p.setup })),
    goals: store.listGoals().map((g) => ({ id: g.id, project: g.project, status: g.status })),
    pending_checks: store.listChecks({ status: 'pending' }).length,
  };
}

/** Answer a pending tier-2 check. The dispatcher applies the verdict on its next tick. */
export function answerCheck(store, id, { verdict, reason, tag = null }, actor) {
  if (!VERDICTS.includes(verdict)) throw new OrchError(`verdict must be one of ${VERDICTS.join(', ')}`, 'foreman-bad-verdict');
  if (!reason || !String(reason).trim()) throw new OrchError('a verdict needs a one-line reason', 'foreman-reason');
  if (tag !== null && !PARK_TAGS.includes(tag)) throw new OrchError(`unknown park tag ${tag}`, 'foreman-park-tag');
  const check = store.getCheck(id);
  if (!check) throw new OrchError(`no such check: ${id}`, 'foreman-no-check');
  if (check.status !== 'pending') throw new OrchError(`check ${id} was already answered (${check.verdict})`, 'foreman-check-answered');
  const answered = store.answerCheck(id, { verdict, reason: String(reason).trim().slice(0, 500), executor: actor, tag });
  store.event('verdict-given', { item: check.item, run: check.run, actor, data: { check: id, verdict } });
  return answered;
}

/** Ask for a tier-2 check of a running item on the next tick. */
export function requestCheckNow(store, itemId, actor) {
  const item = store.getItem(itemId);
  if (!item) throw new OrchError(`no such item: ${itemId}`, 'foreman-no-item');
  const run = store.currentRun(itemId);
  if (item.state !== 'running' || !run?.run_id) throw new OrchError(`item ${itemId} is not running`, 'foreman-not-running');
  store.kvSet(`check_now:${run.run_id}`, actor);
  store.event('check-now-requested', { item: itemId, run: run.run_id, actor });
  return { item: itemId, run: run.run_id };
}
