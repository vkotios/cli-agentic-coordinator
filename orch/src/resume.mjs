// Change B: recorded sessions and `orch resume`.
import fs from 'node:fs';
import path from 'node:path';
import { OrchError } from './errors.mjs';
import { loadConfig } from './config.mjs';
import { paths, readRun, writeRun, listRuns, TERMINAL } from './store.mjs';
import { canonicalId } from './models.mjs';
import { withOperationLock, withWpOperation } from './resources.mjs';
import { withRunOperation } from './retention.mjs';
import { nowIso, readJson, writeJsonAtomic } from './util.mjs';
import { requireClaim } from './claims.mjs';
import { readEvidence } from './archive.mjs';
import { parseAllowBlock } from './scope.mjs';
const USAGE = 'usage: orch resume <run-id> --handoff <file>';
const fail = (message, code = 'resume-unavailable') => {
  throw new OrchError(`${message}\n${USAGE}`, code);
};

export function sessionKey(identity) {
  if (!identity?.provider || !identity?.id) return null;
  return `${identity.provider}\n${identity.id}`;
}

/** Normalize a postExit session_identity into the recorded shape. */
export function normalizeObserved(identity, dir) {
  if (!identity || typeof identity.id !== 'string' || !identity.id || typeof identity.provider !== 'string') return null;
  return {
    provider: identity.provider,
    id: identity.id,
    cwd: identity.cwd || dir || null,
    evidence: identity.evidence ?? identity.rollout ?? null,
  };
}

/**
 * Apply Change B verification onto a terminal run record after postExit.
 * Deletes the old preserve-on-null behavior for verification purposes.
 */
export function applySessionVerification(rec, post) {
  const observed = post ? normalizeObserved(post.session_identity, rec.dir_real || rec.dir) : null;
  rec.session_observed = observed;
  // Keep legacy field as the observed identity when verified for older Foreman paths.
  if (observed) rec.session_identity = { ...observed, ...(post.session_identity?.model ? { model: post.session_identity.model } : {}), ...(post.session_identity?.rollout ? { rollout: post.session_identity.rollout } : {}) };
  else if (!rec.continued_from) rec.session_identity = null;

  const expected = rec.session_expected || null;
  let sessionVerified = false;
  let resumeBlock = null;
  if (!observed) {
    resumeBlock = 'session-unverified';
  } else if (expected && (observed.provider !== expected.provider || observed.id !== expected.id)) {
    resumeBlock = 'session-identity-changed';
  } else if (expected && observed.provider === expected.provider && observed.id === expected.id) {
    sessionVerified = true;
  } else if (!expected) {
    sessionVerified = true;
  } else {
    resumeBlock = 'session-unverified';
  }
  rec.session_verified = sessionVerified;

  let modelVerified;
  if (rec.continued_from) {
    const bound = expected?.model || rec.launch_binding?.model_actual || rec.launch_binding?.model_canonical;
    const actual = rec.model_actual;
    modelVerified = !!(actual && bound && canonicalId(actual) === canonicalId(bound) && rec.model_mismatch !== true);
  } else {
    modelVerified = !!(rec.model_actual && rec.model_mismatch !== true);
  }
  rec.model_verified = modelVerified;

  if (sessionVerified && modelVerified) {
    if (!rec.resume_block || ['session-unverified', 'session-identity-changed', 'model-unresolved'].includes(rec.resume_block)) {
      rec.resume_block = null;
    }
  } else if (resumeBlock) {
    rec.resume_block = resumeBlock;
  } else if (!modelVerified) {
    rec.resume_block = 'model-unresolved';
  }

  if (sessionVerified && observed) {
    rec.session_key = sessionKey(observed);
  }
  return rec;
}

export function evidenceExists(identity) {
  if (!identity) return false;
  const provider = identity.provider;
  if (provider === 'claude') return true; // vendor exits on unknown id
  if (provider === 'codex') {
    const file = identity.evidence || identity.rollout;
    try { return !!(file && fs.statSync(file).isFile() && fs.statSync(file).size > 0); } catch { return false; }
  }
  if (provider === 'vibe') {
    try { return !!(identity.evidence && fs.statSync(identity.evidence).isDirectory()); } catch { return false; }
  }
  if (provider === 'agy') {
    try {
      const file = identity.evidence;
      if (!file || !fs.statSync(file).isFile() || fs.statSync(file).size <= 0) return false;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const cwd = identity.cwd ? fs.realpathSync.native(identity.cwd) : null;
      const listed = cwd ? (raw?.[cwd] ?? raw?.[identity.cwd]) : null;
      return listed === identity.id;
    } catch { return false; }
  }
  if (provider === 'muse' || provider === 'copilot' || provider === 'aider') {
    try {
      const file = identity.evidence;
      return !!(file && fs.statSync(file).isFile() && fs.statSync(file).size > 0);
    } catch { return false; }
  }
  if (provider === 'opencode') return false;
  return false;
}

/** Adapters that cannot prove a served model today. */
export function adapterModelUnresolved(cli) {
  return cli === 'aider' || cli === 'opencode';
}

export function evaluateResumable(cfg, rec) {
  if (!rec) return { resumable: false, resume_block: 'no-such-run' };
  if (rec.resume_block === 'probe') return { resumable: false, resume_block: 'probe' };
  if (adapterModelUnresolved(rec.cli)) return { resumable: false, resume_block: 'model-unresolved' };
  if (rec.cli === 'copilot' && /^auto$/i.test(String(rec.model_requested || ''))) {
    return { resumable: false, resume_block: 'model-unresolved' };
  }
  if (rec.status !== 'completed') return { resumable: false, resume_block: 'not-completed' };
  if (rec.session_verified !== true) return { resumable: false, resume_block: rec.resume_block || 'session-unverified' };
  if (!rec.model_actual || rec.model_mismatch === true || (rec.continued_from && rec.model_verified !== true)) return { resumable: false, resume_block: 'model-unresolved' };
  const observed = rec.session_observed || normalizeObserved(rec.session_identity, rec.dir_real || rec.dir);
  if (!observed || !evidenceExists(observed)) return { resumable: false, resume_block: 'session-unverified' };
  const dir = rec.dir_real || rec.dir;
  try {
    if (!dir || !fs.statSync(dir).isDirectory() || fs.realpathSync.native(dir) !== dir) return { resumable: false, resume_block: 'worktree-missing' };
  } catch {
    return { resumable: false, resume_block: 'worktree-missing' };
  }
  if (rec.role === 'review' && rec.review_id) {
    const rv = readJson(path.join(cfg.stateRoot, 'reviews', `${rec.review_id}.json`), null);
    if (rv?.finished_at) return { resumable: false, resume_block: 'review-finalized' };
  }
  return { resumable: true, resume_block: null };
}

export function captureLaunchBinding({ built, args, role, scope, dirReal, museSandbox, claudeTools, claudePermissionMode, codexSandbox }) {
  return {
    argv: built.args.slice(),
    exe: built.file,
    cwd: built.cwd,
    role,
    muse_sandbox: museSandbox ?? null,
    claude_tools: claudeTools ?? null,
    claude_permission_mode: claudePermissionMode ?? null,
    codex_sandbox: codexSandbox ?? null,
    scope: scope ? {
      allow: scope.allow || null,
      baseline: scope.baseline || null,
      baseline_source: scope.baseline_source || null,
      worktree_id: scope.worktree_id || null,
      worktree_realpath: dirReal || null,
      repo_top: scope.repo_top || null,
    } : null,
    agent: args.agent || null,
    flags: args.flag || [],
    effort: args.effort || null,
    max_turns: args['max-turns'] != null ? Number(args['max-turns']) : null,
    max_price: args['max-price'] != null ? String(args['max-price']) : null,
    allow_non_ascii: !!args['allow-non-ascii'],
  };
}

export function reconcileUnstarted(cfg, rec) {
  if (!rec || TERMINAL.has(rec.status)) return rec;
  const P = paths(cfg, rec.id);
  // An empty, unreadable or partially published artifact is still evidence.
  if (rec.status !== 'registered' || rec.worker_pid != null || rec.keeper_pid != null ||
      rec.admission != null || rec.launch_attempted_at) return rec;
  for (const file of [P.keeper, P.admission, P.spawned]) {
    try { fs.lstatSync(file); return rec; }
    catch (e) { if (e.code !== 'ENOENT') return rec; }
  }
  const next = { ...rec, status: 'blocked', reason: 'resume-not-started', ended_at: rec.ended_at || nowIso() };
  return writeRun(cfg, next, { createDir: false });
}

export function runsForSessionKey(cfg, key) {
  if (!key) return [];
  return listRuns(cfg).filter((r) => r && r.session_key === key);
}

export async function withSessionKeyLock(cfg, key, fn) {
  if (!key) throw new OrchError('session lock requires a session_key', 'resume-unavailable');
  return withOperationLock(cfg, `session:${key}`, fn, 5000);
}

export function assertNoScopeExpand(originalScope, handoff) {
  const text = handoff.toString('utf8');
  if (!/^\s*ALLOW:/m.test(text)) return;
  const orig = new Set((originalScope?.allow || []).map(String));
  const next = parseAllowBlock(text);
  if (next.some(p => !orig.has(p)) || new Set(next).size !== orig.size) {
    fail('continuation handoff expands or replaces the allowlist (scope-expand)', 'resume-unavailable');
  }
}

// Caller holds the WP lock. Both finish and resume use this order, including
// when resuming a descendant rather than the first reviewer.
export async function withReviewLocks(cfg, rv, key, fn) {
  const locked = async () => {
    const lock = path.join(cfg.stateRoot, 'reviews', rv.id + '.finish.lock');
    try {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: nowIso() }), { flag: 'wx' });
    } catch (e) {
      if (e.code === 'EEXIST') throw new OrchError('another finish of ' + rv.id + ' holds ' + lock + '; inspect it before retrying', 'finish-in-progress');
      throw e;
    }
    try {
      const current = readEvidence(cfg, 'review', rv.id)?.record;
      if (!current || current.wp !== rv.wp || current.run_id !== rv.run_id) {
        throw new OrchError('review changed while acquiring locks', 'review-stale');
      }
      return await fn(current);
    } finally { try { fs.unlinkSync(lock); } catch { /* already gone */ } }
  };
  const underRun = () => rv.run_id ? withRunOperation(cfg, rv.run_id, locked) : locked();
  return key ? withSessionKeyLock(cfg, key, underRun) : underRun();
}

export function validateBinding(original) {
  const b = original?.launch_binding;
  if (!b) fail('missing launch binding (permission-drift)');
  const review = original.role === 'review';
  const dir = original.dir_real || original.dir;
  if (!Array.isArray(b.argv) || !Array.isArray(b.flags) || !b.exe || b.role !== original.role || !b.cwd ||
      (!!original.scope !== !!b.scope) ||
      (original.scope && (!b.scope || b.scope.worktree_realpath !== dir ||
        b.scope.baseline !== original.scope.baseline || b.scope.worktree_id !== original.scope.worktree_id ||
        b.scope.repo_top !== original.scope.repo_top || JSON.stringify(b.scope.allow) !== JSON.stringify(original.scope.allow))) ||
      (original.cli === 'agy' && b.argv[b.argv.indexOf('--mode') + 1] !== (review ? 'plan' : 'accept-edits')) ||
      (original.cli === 'vibe' && !b.argv.includes('--trust')) ||
      (original.cli === 'copilot' && (!b.argv.includes('--allow-all-tools') || !b.argv.includes('--no-ask-user'))) ||
      (original.cli === 'muse' && !['enabled','disabled'].includes(b.muse_sandbox)) ||
      (original.cli === 'codex' && b.codex_sandbox !== (review ? 'read-only' : 'workspace-write')) ||
      (original.cli === 'claude' && (b.claude_permission_mode !== (review ? 'default' : 'bypassPermissions') ||
        b.claude_tools !== (review ? 'Read,Grep,Glob' : 'Read,Grep,Glob,Edit,Write,Bash')))) {
    fail('incomplete or inconsistent launch binding (permission-drift)');
  }
  try {
    if (fs.realpathSync.native(b.cwd) !== dir || fs.realpathSync.native(dir) !== dir) fail('worktree identity changed');
  } catch { fail('worktree identity changed'); }
  return b;
}

/** @param {any} args @param {{log: Function}} io @param {any} callOpts */
export async function cmdResume(args, io = console, callOpts = {}) {
  const cfg = loadConfig(args['state-root']);
  const runId = args._?.[0];
  if (!runId || typeof runId !== 'string') fail('run id is required', 'missing-arg');
  if (args.handoff === undefined || args.handoff === true || args.handoff === '') fail('--handoff is required', 'missing-arg');
  const handoff = path.resolve(String(args.handoff));
  if (!fs.existsSync(handoff) || !fs.statSync(handoff).isFile()) fail(`--handoff file does not exist: ${handoff}`, 'bad-handoff');

  const original = readRun(cfg, runId);
  if (!original) fail('no such run: ' + runId);
  const observed = original.session_observed;
  const key = sessionKey(observed);
  if (!key || original.session_key !== key) fail('run is not resumable (' + (evaluateResumable(cfg, original).resume_block || 'session-unverified') + ')');
  const wp = original.wp;
  const by = args.by;
  if (wp && !by) fail('work-package resume requires --by', 'missing-arg');
  if (!wp && callOpts.expectedClaimToken !== undefined) fail('expected claim requires a work package', 'claim-changed');

  const spawnContinuation = async () => {
    const evaled = evaluateResumable(cfg, original);
    if (!evaled.resumable) fail('run is not resumable (' + evaled.resume_block + ')');
    const binding = validateBinding(original);
    const { cmdRun } = await import('./commands.mjs');
    // Vibe records the resolved model without its provider prefix; re-attach the
    // qualified launch route so quota routing cannot reject the bare name and Vibe
    // cannot fall back to its routing default. Only the pinned model may be re-qualified.
    const actualModel = original.model_actual || original.model_canonical;
    const requestedModel = original.model_requested;
    const launchModel = requestedModel && String(requestedModel).includes('/') &&
      canonicalId(requestedModel) === canonicalId(actualModel) ? requestedModel : actualModel;
    const resumeArgs = {
      _: [],
      cli: original.cli,
      model: launchModel,
      dir: original.dir_real || original.dir,
      handoff,
      'no-window': true,
      // cmdResume owns stdout; suppress cmdRun's duplicate JSON / prose.
      json: false,
      'state-root': args['state-root'],
      'quota-purpose': args['quota-purpose'] || original.continuation_policy?.quotaPurpose || 'normal',
    };
    if (original.continuation_policy?.quotaPolicy) resumeArgs['quota-policy'] = original.continuation_policy.quotaPolicy;
    if (original.continuation_policy?.capability) resumeArgs.capability = original.continuation_policy.capability;
    if (original.continuation_policy?.size || original.size) resumeArgs.size = original.continuation_policy?.size || original.size;
    if (original.continuation_policy?.routingPolicy) resumeArgs['routing-policy'] = original.continuation_policy.routingPolicy;
    if (original.continuation_policy?.routingMode) resumeArgs['routing-mode'] = original.continuation_policy.routingMode;
    if (original.continuation_policy?.task) resumeArgs.task = original.continuation_policy.task;
    if (original.continuation_policy?.profile) resumeArgs.profile = original.continuation_policy.profile;
    if (original.continuation_policy?.roster) resumeArgs.roster = original.continuation_policy.roster;
    if (original.continuation_policy?.effort || binding.effort) resumeArgs.effort = original.continuation_policy?.effort || binding.effort;
    const policy = original.continuation_policy;
    if (policy?.ledger) resumeArgs.ledger = policy.ledger;
    if (policy?.printTimeout) resumeArgs['print-timeout'] = policy.printTimeout;
    // Owner approval is per launch: a continuation never inherits it. A restricted
    // model needs a fresh --owner-approved-model on this resume; automatic repairs
    // cannot supply one and stay fail-closed.
    if (args['owner-approved-model']) resumeArgs['owner-approved-model'] = true;
    if (original.lane) resumeArgs.lane = original.lane;
    if (binding.agent) resumeArgs.agent = binding.agent;
    if (binding.flags?.length) resumeArgs.flag = binding.flags.slice();
    if (binding.max_turns != null) resumeArgs['max-turns'] = binding.max_turns;
    if (binding.max_price != null) resumeArgs['max-price'] = binding.max_price;
    if (binding.allow_non_ascii) resumeArgs['allow-non-ascii'] = true;
    if (wp) {
      resumeArgs.wp = wp;
      resumeArgs.slice = original.slice;
      resumeArgs.by = by;
    }

    const sessionExpected = {
      provider: observed.provider,
      id: observed.id,
      cwd: observed.cwd,
      evidence: observed.evidence,
      model: original.model_actual,
    };

    const runOpts = {
      role: original.role || 'implement',
      resumeRun: runId,
      sessionExpected,
      sessionKey: key,
      launchBinding: binding,
      expectedClaimToken: callOpts.expectedClaimToken,
      wpLockHeld: true,
      routingImplementerModels: policy?.implementerModels || [],
      recordExtra: {
        ...(original.review_id ? { review_id: original.review_id, review_of: original.review_of, wp: original.wp, by, slice: original.slice } : {}),
        session_key: key,
        session_expected: sessionExpected,
        continued_from: runId,
        status: 'registered',
      },
    };

    // Reviewer: update latest_run_id under the same lock after run record is created inside cmdRun.
    runOpts.onRegistered = (newId) => {
      if (original.review_id) updateReviewContinuation(cfg, original.review_id, newId);
    };

    const silentIo = { log() {} };
    return cmdRun(resumeArgs, silentIo, runOpts);
  };

  const underSession = async () => {
    for (const peer of runsForSessionKey(cfg, key)) {
      const live = reconcileUnstarted(cfg, peer);
      if (live && !TERMINAL.has(live.status)) {
        throw new OrchError(`resume-in-progress\n${USAGE}`, 'resume-in-progress');
      }
    }
    return spawnContinuation();
  };
  let launch;
  try {
    launch = await withWpOperation(cfg, wp, () => {
      if (wp) requireClaim(cfg, wp, by, callOpts.expectedClaimToken);
      if (original.role !== 'review') return withSessionKeyLock(cfg, key, underSession);
      const rv = original.review_id && readEvidence(cfg, 'review', original.review_id)?.record;
      if (!rv || rv.wp !== wp) fail('missing reviewer binding');
      return withReviewLocks(cfg, rv, key, current => {
        if (current.finished_at || ![current.run_id, ...(current.continuation_ids || [])].includes(runId)) fail('review finalized or unbound');
        return underSession();
      });
    });
  } catch (e) {
    // The session lock being held means a continuation of the same session is live:
    // report that, not a raw lock file.
    if (e instanceof OrchError && e.code === 'resource-locked' && String(e.message).includes('session:')) {
      throw new OrchError(`resume-in-progress\n${USAGE}`, 'resume-in-progress');
    }
    throw e;
  }

  if (launch?.id) {
    const out = {
      id: launch.id,
      continued_from: runId,
      session_key: key,
      admission: launch.admission,
      session_expected: { provider: observed.provider },
      cli: original.cli,
      dir: original.dir_real || original.dir,
    };
    if (args.json) io.log(JSON.stringify({ ...launch, ...out }, null, 2));
    else io.log(resumeText(out, launch));
    return { ...launch, ...out };
  }
  return launch;
}

export function resumeText(out, launch) {
  if (launch.admission !== 'acquired') return [launch.admission, launch.reason || launch.holder_text || launch.id].join(': ');
  return ['resumed ' + out.id + ' from ' + out.continued_from, 'cli: ' + out.cli, 'worktree: ' + out.dir].join('\n');
}

export function updateReviewContinuation(cfg, reviewId, newId) {
  const rvPath = path.join(cfg.stateRoot, 'reviews', `${reviewId}.json`);
  const rv = readJson(rvPath, null);
  if (!rv || rv.finished_at) throw new OrchError(`review is finalized\n${USAGE}`, 'resume-unavailable');
  const ids = Array.isArray(rv.continuation_ids) ? rv.continuation_ids.slice() : [];
  if (!ids.includes(newId)) ids.push(newId);
  rv.continuation_ids = ids;
  rv.latest_run_id = newId;
  writeJsonAtomic(rvPath, rv);
  return rv;
}

export function effectiveReviewRunId(rv) {
  return rv?.latest_run_id || rv?.run_id || null;
}
