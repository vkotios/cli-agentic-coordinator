// Explicit cleanup and package closure. Retention collection is a separate policy.
import fs from 'node:fs';
import path from 'node:path';
import { OrchError } from './errors.mjs';
import { wpKey, readClaim, requireClaim, cmdRelease, readGateMode, claimRecordUnreadable, GATE_MODES } from './claims.mjs';
import { TERMINAL } from './store.mjs';
import { nowIso, writeJsonAtomic } from './util.mjs';
import { ledgerPath, readLedger, reviewCoversRun, reviewCoversPackage } from './ledger.mjs';
import { readRounds, computeGate } from './gate.mjs';
import { listResources, recordsIn, readResource, saveResource, withWpOperation, withResourceLock, inspectRemoval, inspectReverification, removeResource, dependentRunBlock, processBlock, claimIdentityBlock, cleanupAuthority, readClosure, closureFile } from './resources.mjs';
import { maintainOnUse, receiptGateMode } from './retention.mjs';
import { runInventory, listReviewEvidence } from './archive.mjs';

const emit = (args, io, out) => io.log(args.json ? JSON.stringify(out, null, 2) : [
  `${out.wp}: ${out.state}`,
  ...(out.gates_mode ? [`  gates_mode: ${out.gates_mode}`] : []),
  ...(out.gates_source ? [`  gates_source: ${out.gates_source}`] : []),
  ...(out.issues || []).map((issue) => `  ${issue}`),
  ...(out.blocked_by ? [`  blocked by ${out.blocked_by.check}: ${out.blocked_by.detail}; ${out.blocked_by.operator_action}`] : []),
  ...(out.resources || []).flatMap((r) => [`  ${r.id}: ${r.state || r.action}${r.reason ? ` (${r.reason})` : ''}`, ...(r.blocked_by ? [`    blocked by ${r.blocked_by.check}: ${r.blocked_by.detail}; ${r.blocked_by.operator_action}`] : [])]),
].join('\n'));
const sameWp = (a, b) => a && wpKey(a) === wpKey(b);
const needsRetention = (resources) => resources.some((r) => r.action === 'retain' && !r.intentional);
function inventory(cfg, wp) {
  const owned = listResources(cfg).filter((r) => sameWp(r.wp, wp));
  const known = new Set(owned.map((r) => r.id));
  const reviews = listReviewEvidence(cfg, { wp });
  const legacy = [...recordsIn(path.join(cfg.stateRoot, 'worktrees')), ...reviews]
    .filter((r) => sameWp(r.wp, wp) && !known.has(r.id) && !r.removed_at && !r.worktree_removed)
    .map((r) => ({ id: r.id, state: 'retained', action: 'retain', reason: 'legacy or foreign resource: confirmed ownership unavailable', legacy: true }));
  return { owned, legacy, reviews };
}
function retentionDecisions(file, ids) {
  if (!file) return new Map();
  let rows;
  try { rows = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); } catch { throw new OrchError('--retain needs a readable JSON decision file', 'bad-retention'); }
  if (!Array.isArray(rows)) throw new OrchError('--retain must contain an array', 'bad-retention');
  const out = new Map();
  for (const r of rows) {
    if (!r || !ids.has(r.id) || out.has(r.id) || typeof r.reason !== 'string' || !r.reason.trim() || typeof r.revisit !== 'string' || !r.revisit.trim()) throw new OrchError('each retention needs a unique resource id, reason and revisit condition', 'bad-retention');
    out.set(r.id, { reason: r.reason.trim(), revisit: r.revisit.trim() });
  }
  return out;
}

async function cleanupLocked(cfg, args) {
  const wp = args.wp;
  const { owned, legacy, reviews } = inventory(cfg, wp);
  const retained = retentionDecisions(args.retain, new Set([...owned, ...legacy].map((r) => r.id)));
  const previous = readClosure(cfg, wp);
  const resources = [];
  for (const initial of owned) {
    const inspect = async () => {
      const r = readResource(cfg, initial.id);
      const artifacts = (r.artifacts || []).map((a) => ({ ...a, cleanup: 'retained-audit', reason: 'review prompt evidence', revisit: 'configured evidence retention policy' }));
      if (r.state === 'removed') return { id: r.id, state: 'removed', action: 'none', artifacts };
      const decision = retained.get(r.id) || r.retention;
      if (decision) {
        if (args.apply) { r.retention = decision; r.state = 'retained'; saveResource(cfg, r); }
        return { id: r.id, state: 'retained', action: 'retain', ...decision, intentional: true, artifacts };
      }
      const review = reviews.find((v) => v.id === r.review_id);
      if (!args.apply) return { id: r.id, state: r.state, artifacts, ...await inspectRemoval(cfg, r, { review }) };
      const authority = cleanupAuthority(cfg, wp, args.by); // recheck authorization at deletion
      if (r.claim_token && r.claim_token !== authority.token) {
        const reason = 'resource belongs to an earlier claim; explicit retention required';
        return { id: r.id, state: 'retained', action: 'retain', reason, blocked_by: claimIdentityBlock(r, reason), artifacts };
      }
      return { ...await removeResource(cfg, r, { review }), artifacts };
    };
    resources.push(args.apply ? await withResourceLock(cfg, initial, inspect) : await inspect());
  }
  for (const r of legacy) {
    const saved = previous && (previous.resources || []).find((v) => v.id === r.id && v.intentional && v.reason && v.revisit);
    const decision = retained.get(r.id) || saved && { reason: saved.reason, revisit: saved.revisit };
    resources.push(decision ? { ...r, ...decision, intentional: true } : r);
  }
  const pending = resources.some((r) => r.state === 'cleanup-pending');
  const unresolved = resources.some((r) => r.action === 'retain' && !r.intentional);
  const blocked = resources.find((r) => r.blocked_by);
  return { wp, state: pending ? 'cleanup-pending' : unresolved ? 'retained' : 'complete', dry_run: !args.apply, resources, ...(blocked ? { blocked_by: blocked.blocked_by } : {}), exitCode: args.apply && (pending || unresolved) ? 3 : 0 };
}
export async function cmdCleanup(cfg, args, io) {
  if (args.reverify !== undefined) {
    if (typeof args.reverify !== 'string' || !args.reverify || !args.by || args.wp || args.apply || args.retain || args.force || args['delete-branch']) throw new OrchError('usage: orch cleanup --reverify <resource-id> [--dry-run] --by <holder>', 'bad-cleanup-option');
    const initial = readResource(cfg, args.reverify);
    if (!initial || !initial.wp) throw new OrchError('resource with work package authority required', 'resource-unavailable');
    return withWpOperation(cfg, initial.wp, () => withResourceLock(cfg, initial, async () => {
      const r = readResource(cfg, initial.id);
      if (!r || !sameWp(r.wp, initial.wp) || r.path !== initial.path) throw new OrchError('resource changed while acquiring lock', 'resource-unavailable');
      const authority = cleanupAuthority(cfg, r.wp, args.by);
      if (r.claim_token && r.claim_token !== authority.token) throw new OrchError('resource belongs to an earlier claim', 'not-claimed');
      const inspection = await inspectReverification(r);
      const out = { id: r.id, dry_run: !!args['dry-run'], ...inspection, state: inspection.ok ? (args['dry-run'] ? 'verified' : 'reverified') : 'refused', exitCode: inspection.ok ? 0 : 3 };
      if (inspection.ok && !args['dry-run']) {
        r.common_identity = inspection.new_stamps.common_identity;
        r.identity.path = inspection.new_stamps.path;
        r.identity.admin = inspection.new_stamps.admin;
        Object.assign(r, { reverified_by: args.by, reverified_at: nowIso(), reverified_old_stamps: inspection.old_stamps, reverified_new_stamps: inspection.new_stamps });
        saveResource(cfg, r);
      }
      io.log(args.json ? JSON.stringify(out, null, 2) : [`${r.id}: ${out.state}`, ...Object.keys(inspection.old_stamps).map((key) => `  ${key}: ${inspection.old_stamps[key]} -> ${inspection.new_stamps[key]}`), ...inspection.failures.map((f) => `  failed: ${f}`)].join('\n'));
      return out;
    }));
  }
  if (!args.wp || args.wp === true) throw new OrchError('usage: orch cleanup --wp <WP> --dry-run | --apply --by <holder>', 'missing-arg');
  wpKey(args.wp);
  if (!!args.apply === !!args['dry-run']) throw new OrchError('choose exactly one of --dry-run and --apply', 'missing-arg');
  if (args.force || args['delete-branch']) throw new OrchError('package cleanup does not discard content or delete branches', 'bad-cleanup-option');
  const perform = async () => {
    if (args.apply) cleanupAuthority(cfg, args.wp, args.by);
    const out = await cleanupLocked(cfg, args);
    emit(args, io, out);
    return out;
  };
  return args.apply ? withWpOperation(cfg, args.wp, perform) : perform();
}

/** `orch gate-mode <WP>`: read the mode in force. Read-only: the mode is fixed at claim time and changes only when finishing. */
export async function cmdGateMode(cfg, args, io) {
  const wp = (args._ || [])[0];
  if (!wp) throw new OrchError('usage: orch gate-mode <WP>', 'missing-arg');
  wpKey(wp);
  if (args.set !== undefined || args.reason !== undefined || args.by !== undefined) {
    throw new OrchError('the gate mode is fixed at claim time and can only be changed when finishing: orch finish <WP> --by <holder> --gates <mode> --reason <text>', 'bad-gates');
  }
  // With a claim present (or unreadable) the claim decides; with none, the finish receipt is
  // the mode of record, and only when there is no receipt either does the configured default
  // apply. A damaged or foreign receipt fails closed, never a silent default. "There is a
  // receipt" is decided by the FILE existing, not by the truthiness of its parsed value: a
  // receipt that parses to null/false/0/"" is damaged, not absent, so it fails closed too.
  const claim = readClaim(cfg, wp);
  let gm;
  if (claim.state === 'absent') {
    if (fs.existsSync(closureFile(cfg, wp))) {
      const closure = readClosure(cfg, wp);
      gm = receiptGateMode(closure === null ? false : closure, wp);
    } else {
      gm = readGateMode(cfg, wp, claim);
    }
  } else {
    gm = readGateMode(cfg, wp, claim);
  }
  const out = { wp, mode: gm.mode, source: gm.source };
  io.log(args.json ? JSON.stringify(out, null, 2) : `${wp}: gates ${gm.mode} (${gm.source})`);
  return { ...out, exitCode: 0 };
}

export async function cmdFinish(cfg, args, io) {
  for (const option of ['gates', 'reason']) {
    if (args[option] !== undefined && (typeof args[option] !== 'string' || args[option].startsWith('--'))) throw new OrchError(`--${option} requires a text value`, 'missing-arg');
  }
  const wp = (args._ || [])[0];
  if (!wp || !args.by) throw new OrchError('usage: orch finish <WP> --by <holder> [--gates per-slice|package --reason <text>] [--retain <decisions.json>]', 'missing-arg');
  if (args.force || args['dry-run'] || args['delete-branch']) throw new OrchError('finish does not support --force, --dry-run or --delete-branch; preview with cleanup --dry-run', 'bad-cleanup-option');
  const gates = args.gates === undefined ? null : String(args.gates);
  const reason = args.reason === undefined ? null : String(args.reason);
  if (gates !== null && !GATE_MODES.includes(gates)) throw new OrchError(`--gates must be per-slice or package (got "${gates}")`, 'bad-gates');
  if (gates === null && reason !== null) throw new OrchError('--reason explains a --gates change; give --gates too', 'missing-arg');
  const outputIo = io;
  if (args.json) io = { log() {} }; // emit one JSON result after optional maintenance
  const result = await withWpOperation(cfg, wp, async () => {
    const previous = readClosure(cfg, wp);
    // A receipt file that exists but is not a plain object (e.g. JSON null) is damaged, not
    // missing: refuse to overwrite it instead of silently taking the first-finish path.
    if (fs.existsSync(closureFile(cfg, wp)) && (previous === null || typeof previous !== 'object' || Array.isArray(previous))) {
      throw new OrchError(`the finish receipt of ${wp} is unreadable, so the finish cannot proceed`, 'gate-mode-unreadable');
    }
    const current = readClaim(cfg, wp);
    if (current.state === 'ok') {
      const problem = claimRecordUnreadable(current.value, wp);
      if (problem) throw new OrchError(`the claim record of ${wp} ${problem}, so the finish cannot proceed`, 'gate-mode-unreadable');
    }
    // A resume is a prior receipt whose claim token is the current authority's; it reads the
    // mode from the receipt and never the configured default. An unreadable claim can never be
    // a resume, so it must fail on the claim record (readGateMode) before the authority check.
    const mayResume = previous !== null && typeof previous === 'object' && previous.closed_at && current.state !== 'unreadable';
    let gm = mayResume ? null : readGateMode(cfg, wp);
    const authority = cleanupAuthority(cfg, wp, args.by);
    const sameClaim = previous !== null && typeof previous === 'object' && previous.claim_token === authority.token;
    if (sameClaim && !previous.closed_at) throw new OrchError(`the finish receipt of ${wp} belongs to this claim but has no closed_at; refusing to overwrite it`, 'gate-mode-unreadable');
    if (sameClaim) {
      // Resume after interrupted claim release or failed directory removal. The mode is the
      // one already recorded on the receipt (the configured default is never read here); a
      // --gates that disagrees with it is refused, and the receipt's gates_mode/gates_source/
      // gates_changed_from/gates_reason are kept as-is. A damaged receipt stops the resume, and
      // so does a claim record that is not this package's own: it cannot authorize the resume,
      // so it fails closed before any cleanup runs or the claim is released.
      const resumedMode = receiptGateMode(previous, wp);
      if (gates !== null && gates !== resumedMode.mode) throw new OrchError(`finish resume: --gates must match the mode on the finish receipt (${resumedMode.mode})`, 'bad-gates');
      const cleanup = await cleanupLocked(cfg, { ...args, wp, apply: true });
      const unresolved = needsRetention(cleanup.resources);
      const { blocked_by: _previousBlocker, ...priorClosure } = previous;
      const out = { ...priorClosure, state: unresolved ? 'retained' : cleanup.state === 'cleanup-pending' ? 'cleanup-pending' : 'finished', issues: unresolved ? ['explicit retained-resource decisions required'] : [], resources: cleanup.resources, ...(cleanup.blocked_by ? { blocked_by: cleanup.blocked_by } : {}), updated_at: nowIso() };
      writeJsonAtomic(closureFile(cfg, wp), out);
      const result = { ...out, gates_mode: resumedMode.mode, gates_source: resumedMode.source };
      if (current.state === 'ok') {
        const release = await cmdRelease(cfg, { _: [wp], by: args.by }, { log() {} });
        if (release.exitCode) { emit(args, io, { ...result, state: 'release-pending' }); return { ...result, state: 'release-pending', exitCode: 3 }; }
      }
      emit(args, io, result);
      return { ...result, exitCode: result.state === 'finished' ? 0 : 3 };
    }
    // First finish: the claim decides the mode (never read on the resume path above). --gates
    // may change it, but only with a reason. The mode the checks use is --gates when given,
    // else the claim's mode; the receipt records the choice.
    if (gm === null) gm = readGateMode(cfg, wp); // a reclaimed package: read the new claim's mode now
    if (gates !== null && gates !== gm.mode && !(reason && reason.trim())) throw new OrchError('--gates that changes the claim mode requires a non-empty --reason', 'missing-arg');
    requireClaim(cfg, wp, args.by);
    const mode = gates ?? gm.mode;
    const changed = gates !== null && gates !== gm.mode;
    const gates_source = changed ? 'finish' : gm.source;
    const issues = [];
    let blockedBy;
    // Strictly read the complete inventory; corrupt/missing run files are blockers.
    let runs = [], orphanRuns = [];
    try { const inv = runInventory(cfg); runs = inv.runs.filter((r) => sameWp(r.wp, wp)); orphanRuns = inv.orphans; } catch (e) { issues.push(`run inventory unreadable: ${e.message}`); }
    const ledger = readLedger(ledgerPath(cfg));
    if (ledger.bad) issues.push('ledger has unreadable rows');
    const reviews = listReviewEvidence(cfg, { wp });
    for (const run of runs) {
      if (!TERMINAL.has(run.status)) issues.push(`run ${run.id} not terminal`);
      const active = await dependentRunBlock(cfg, { id: run.scope && run.scope.worktree_id, path: run.dir_real || run.dir });
      if (active) { issues.push(active); blockedBy ||= processBlock(active, run.scope && run.scope.worktree_id); }
      const row = ledger.rows.find((r) => r.run_id === run.id);
      if (!row) issues.push(`run ${run.id} has no recorded disposition`);
      else if (run.role !== 'review' && row.disposition.startsWith('accepted')) {
        if (mode !== 'package') {
          const gate = computeGate(readRounds(cfg, wp, run.slice));
          if (gate.decision !== 'converged') issues.push(`slice ${run.slice} lacks a converged acceptance gate`);
          // A run-less review of the same slice also satisfies the per-run requirement.
          if (!reviews.some((r) => reviewCoversRun(r, run) && r.finished_at && r.outcome === 'reviewed' && r.containment === 'clean')) issues.push(`run ${run.id} lacks a clean completed independent review`);
        }
      }
    }
    // Package mode always needs one converged package gate and one clean run-less package
    // review, whether or not the package has accepted implementer runs (ORCHESTRATOR.md §6).
    if (mode === 'package') {
      if (computeGate(readRounds(cfg, wp, 'package')).decision !== 'converged') issues.push('package lacks a converged acceptance gate (record it with: orch gate record --slice package)');
      if (!reviews.some((r) => reviewCoversPackage(r, runs.map((run) => run.dir_real || run.dir)) && r.finished_at && r.outcome === 'reviewed' && r.containment === 'clean')) issues.push('package lacks a clean completed independent review');
    }
    for (const review of reviews) if (!review.finished_at) issues.push(`review ${review.id} not finalized`);
    if (issues.length) {
      const out = { wp, state: 'incomplete', gates_mode: mode, issues, ...(blockedBy ? { blocked_by: blockedBy } : {}), exitCode: 3 };
      emit(args, io, out);
      return out;
    }
    const cleanup = await cleanupLocked(cfg, { ...args, wp, apply: true });
    // Failed removal is retryable; an unexplained retain decision is not closure.
    if (needsRetention(cleanup.resources)) {
      const out = { ...cleanup, state: 'incomplete', gates_mode: mode, issues: ['explicit retained-resource decisions required'], exitCode: 3 };
      emit(args, io, out);
      return out;
    }
    const out = { wp, by: args.by, claim_token: authority.token, closed_at: nowIso(), state: cleanup.state === 'cleanup-pending' ? 'cleanup-pending' : 'finished', gates_mode: mode, gates_source, ...(changed ? { gates_changed_from: gm.mode, gates_reason: reason } : {}), run_ids: runs.map((r) => r.id), ...(orphanRuns.length ? { orphan_runs: orphanRuns.map((o) => o.id) } : {}), resources: cleanup.resources };
    writeJsonAtomic(closureFile(cfg, wp), out); // durable receipt BEFORE claim release
    const release = await cmdRelease(cfg, { _: [wp], by: args.by }, { log() {} });
    if (release.exitCode) { emit(args, io, { ...out, state: 'release-pending' }); return { ...out, state: 'release-pending', exitCode: 3 }; }
    emit(args, io, out);
    return { ...out, exitCode: out.state === 'finished' ? 0 : 3 };
  });
  if (result.state === 'finished' && !result.exitCode) {
    const maintenance = await maintainOnUse(cfg);
    if (maintenance && maintenance.state === 'pending' && !args.json) io.log(`maintenance pending: ${maintenance.reason || 'retry with orch maintain'}`);
    const out = maintenance ? { ...result, maintenance } : result;
    if (args.json) emit(args, outputIo, out);
    return out;
  }
  if (args.json) emit(args, outputIo, result);
  return result;
}
