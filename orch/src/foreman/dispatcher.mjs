// The Foreman's dispatcher (DESIGN.md section 3.3): select -> route -> claim -> worktree -> run
// -> watch -> verify -> park or hand over. Deterministic: no model sits in this loop.
//
// `tick()` is one bounded step and is safe to call at any time. All durable state is in the
// store (items, run rows) and in orch's own records, so a restart simply calls `tick()` again:
// `reconcile()` finds what was running and carries on from the evidence, never from memory.
//
// A verified item stops at `needs-review` with its
// worktree retained; a failed one is parked with a tag and a reason. A run is never cancelled
// on a number (tier-1 signals only raise a check; see progress.mjs).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig } from '../config.mjs';
import { getAdapter } from '../adapters/index.mjs';
import { laneOccupancy } from '../commands.mjs';
import { foremanDir } from './store.mjs';
import { readSettings } from './settings.mjs';
import { runAcceptance, runCheck, tailOf, ignoredOutsideAllowlist, purgeIgnored, snapshotIgnored } from './acceptance.mjs';
import { setupEnv } from './env.mjs';
import { gitSafe, reviewTree, carryReviewTree } from './git.mjs';
import { needsReview } from './schema.mjs';
import { readRun, TERMINAL } from '../store.mjs';
import { recordRun } from '../ledger.mjs';
import { parkIntent } from './progress.mjs';
import { worktreeRecordForDir } from '../worktrees.mjs';
import { readResource, withWpOperation } from '../resources.mjs';
import { readClaim, cmdRelease } from '../claims.mjs';
import { reconcileReviews, launchReview, reviewRepoBusy } from './review-dispatch.mjs';

const verifying = new WeakMap();

function dispositionFor(rec, tag) {
  if (tag === 'scope-violation') return 'rejected';
  if (tag === 'timeout') return 'inconclusive-timeout';
  if (rec && ['blocked', 'interrupted'].includes(rec.status) && !rec.started_at && !rec.worker_pid && rec.reason !== 'lane-busy') return 'failed-launch';
  return 'blocked';
}

function laneBusy(run, rec) {
  return run.result?.admission === 'lane-busy' || (rec?.status === 'blocked' && rec.reason === 'lane-busy');
}

const TERMINAL_RUN = new Set(['completed', 'failed', 'cancelled', 'interrupted', 'blocked', 'blocked-quota', 'turn-cap']);

/** Park tag for a run that did not complete. A cancel by us carries its own tag in the item. */
const PARK_FOR_STATUS = {
  failed: 'capability-wall',
  'turn-cap': 'capability-wall',
  interrupted: 'needs-input',
  blocked: 'needs-input',
  'blocked-quota': 'needs-input',
  cancelled: 'operator',
};

export class Dispatcher {
  /**
   * @param {{store: any, stateRoot: string, call: (argv: string[], options?: any) => Promise<any>, progress?: any, now?: () => number, occupancy?: (cfg: any, lane: string) => Promise<any>, reviewQualified?: (project: string, review: any) => boolean, reviewRouteFacts?: (input: any) => any, resolveCorrection?: (input: any) => any}} o
   */
  constructor({ store, stateRoot, call, progress = null, now = () => Date.now(), occupancy = laneOccupancy, reviewQualified = () => false, reviewRouteFacts = () => null, resolveCorrection = () => null }) {
    this.store = store;
    this.stateRoot = stateRoot;
    this.call = call;
    this.progress = progress;
    this.now = now;
    this.occupancy = occupancy;
    this.reviewQualified = reviewQualified;
    this.reviewRouteFacts = reviewRouteFacts;
    this.resolveCorrection = resolveCorrection;
    this.cfg = loadConfig(stateRoot);
    this.dir = foremanDir(this.cfg.stateRoot);
  }

  get settings() {
    return readSettings(this.store);
  }

  /** One step: watch what is running, then start the next item if capacity allows. */
  async tick() {
    const settings = this.settings;
    await this.reconcile(settings);
    await reconcileReviews(this, settings);
    if (!settings.paused) {
      await launchReview(this, settings);
      await this.launchNext(settings);
    }
    return { counts: this.store.counts() };
  }

  // ---- watching ------------------------------------------------------------------------

  async reconcile(settings) {
    // Finish cleanup after a crash between recording evidence and clearing the request.
    const accounted = this.store.q(`SELECT r.item, r.run_id FROM runs r
      WHERE r.run_id IS NOT NULL AND r.state IN ('finished','abandoned')
        AND EXISTS (SELECT 1 FROM events WHERE run = r.run_id AND kind IN ('ledger-recorded','ledger-uncertain'))
        AND (EXISTS (SELECT 1 FROM kv WHERE key = 'park-run:' || r.run_id)
          OR EXISTS (SELECT 1 FROM kv k JOIN events e ON e.seq = (SELECT seq FROM events WHERE item = r.item AND kind = 'cancel-requested' ORDER BY seq DESC LIMIT 1)
            WHERE k.key = 'park:' || r.item AND e.run = r.run_id
              AND json_valid(k.value) AND json_valid(e.data_json)
              AND json_extract(k.value, '$.tag') = json_extract(e.data_json, '$.tag')
              AND json_extract(k.value, '$.reason') = json_extract(e.data_json, '$.reason')))`).all();
    for (const run of accounted) {
      if (parkIntent(this.store, run.item, run.run_id)) this.store.kvDelete(`park-run:${run.run_id}`);
    }
    const unattended = this.store.q("SELECT r.id FROM runs r JOIN items i ON i.id = r.item WHERE (i.state NOT IN ('running', 'verifying') OR r.id != (SELECT MAX(id) FROM runs WHERE item = i.id)) AND r.run_id IS NOT NULL AND COALESCE(json_extract(r.result_json, '$.admission'), '') != 'lane-busy' AND NOT EXISTS (SELECT 1 FROM events WHERE events.run = r.run_id AND events.kind IN ('ledger-recorded', 'ledger-uncertain'))").all();
    for (const row of unattended) {
      const run = this.store.getRun(row.id);
      const rec = readRun(this.cfg, run.run_id);
      if (laneBusy(run, rec)) continue;
      const item = this.store.getItem(run.item);
      const asked = parkIntent(this.store, run.item, run.run_id);
      if (rec && TERMINAL.has(rec.status)) {
        await this.recordEvidence(item, run, this.store.kvGet(`disposition:${run.run_id}`) || dispositionFor(rec, asked?.tag), settings);
        if (asked && this.store.q("SELECT 1 FROM events WHERE run = ? AND kind IN ('ledger-recorded','ledger-uncertain')").get(run.run_id)) this.store.kvDelete(`park-run:${run.run_id}`);
      }
    }
    for (const item of this.store.activeItems()) {
      try {
        await this.reconcileItem(item, settings);
      } catch (error) {
        this.store.event('dispatcher-error', { item: item.id, actor: settings.actor, data: { error: String(error && error.message ? error.message : error) } });
      }
    }
  }

  async reconcileItem(item, settings) {
    const run = this.store.currentRun(item.id);
    if (!run) {
      this.store.transition(item.id, 'parked', { actor: settings.actor, parkTag: 'needs-input', reason: 'no run row for a running item; inspect it' });
      return;
    }
    const rec = run.run_id && readRun(this.cfg, run.run_id);
    if (laneBusy(run, rec)) {
      await this.returnLaneBusy(item, run, settings);
      return;
    }
    if (run.state === 'preparing' && run.run_id) this.store.updateRun(run.id, { state: 'running' });
    if (run.state === 'preparing') {
      // The Foreman stopped between recording the launch and learning its result. An uncertain
      // launch is never retried automatically: orch may or may not have started a worker.
      if (!run.run_id) {
        this.store.updateRun(run.id, { state: 'abandoned', ended_at: new Date(this.now()).toISOString() });
        this.store.transition(item.id, 'parked', { actor: settings.actor, parkTag: 'needs-input', reason: 'launch interrupted before the run id was recorded; inspect the worktree and orch runs, then requeue' });
        await this.releaseClaim(item, settings);
        return;
      }
    }
    if (item.state === 'verifying') {
      await this.verify(item, run, settings);
      return;
    }
    const status = await this.call(['status', run.run_id]);
    const view = status.out?.runs?.[0];
    if (!view) {
      this.store.event('status-unavailable', { item: item.id, run: run.run_id, actor: settings.actor, data: { error: status.error || status.text.slice(0, 300) } });
      return;
    }
    const derived = view.derived_status || view.status;
    if (TERMINAL_RUN.has(derived)) {
      await this.finishRun(item, run, derived, settings);
      return;
    }
    if (this.progress) await this.progress.observe(item, run, view, settings);
  }

  async finishRun(item, run, derived, settings) {
    const ended = new Date(this.now()).toISOString();
    this.store.updateRun(run.id, { state: 'finished', ended_at: ended, result: { derived_status: derived } });
    // A verdict that arrived after the run ended has nothing left to act on; say so instead of leaving it open.
    for (const check of this.store.listChecks({ item: item.id, status: 'done', tier: 2 })) {
      if (check.run === run.run_id && !check.applied) {
        this.store.markCheckApplied(check.id);
        this.store.event('verdict-moot', { item: item.id, run: run.run_id, actor: settings.actor, data: { check: check.id, verdict: check.verdict, reason: 'the run ended before the verdict was applied' } });
      }
    }
    if (derived !== 'completed') {
      // A cancel the Foreman asked for after a written verdict carries that verdict's tag and reason.
      const override = parkIntent(this.store, item.id, run.run_id);
      const tag = override?.tag || PARK_FOR_STATUS[derived] || 'capability-wall';
      const rec = readRun(this.cfg, run.run_id);
      // A derived interruption can precede the monitor's persisted spawn evidence.
      // Keep the park reason and classify once the record is final in that case.
      if (!((!rec || !TERMINAL.has(rec.status)) && ['interrupted', 'blocked'].includes(derived) && !rec?.started_at && !rec?.worker_pid && !['scope-violation', 'timeout'].includes(tag))) {
        await this.recordEvidence(item, run, dispositionFor(rec && { ...rec, status: derived }, tag), settings);
      }
      this.store.transition(item.id, 'parked', { actor: settings.actor, parkTag: tag, reason: override ? `${override.reason} (run ${run.run_id} ${derived})` : `run ${run.run_id} ended ${derived}` });
      if (override && this.store.q("SELECT 1 FROM events WHERE run = ? AND kind IN ('ledger-recorded','ledger-uncertain')").get(run.run_id)) this.store.kvDelete(`park-run:${run.run_id}`);
      await this.releaseClaim(item, settings);
      return;
    }
    if (!this.store.transitionVerification(item.id, run, 'verifying', { actor: settings.actor, reason: 'worker finished', data: { run: run.run_id } }, 'running')) return;
    await this.verify(this.store.getItem(item.id), run, settings);
  }

  /**
   * The scope guard first, then the acceptance commands. Nothing the worker produced is
   * executed until orch has shown it changed only allowed files; any violation parks the item
   * without running a single command.
   */
  async verify(item, run, settings) {
    let pending = verifying.get(this.store);
    if (!pending) verifying.set(this.store, pending = new Set());
    if (pending.has(item.id) || this.store.getItem(item.id)?.state !== 'verifying' || this.store.currentRun(item.id)?.id !== run.id) return;
    pending.add(item.id);
    try { await this.verifyOnce(item, run, settings); } finally { pending.delete(item.id); }
  }

  async verifyOnce(item, run, settings) {
    const actor = settings.actor;
    const registration = worktreeRecordForDir(this.cfg, run.worktree);
    const resource = registration && readResource(this.cfg, registration.id);
    const transition = (to, options) => this.store.transitionVerification(item.id, run, to, options);
    const park = async (options, release = true) => {
      if (transition('parked', options) && release) await this.releaseBoundClaim(item, settings, resource?.claim_token);
    };
    const scope = await this.call(['scope', run.run_id]);
    this.store.event('scope', { item: item.id, run: run.run_id, actor, data: { exit_code: scope.exitCode, result: scope.out?.result ?? null, offending: scope.out?.offending ?? [] } });
    if (scope.exitCode === 3) {
      await this.recordEvidence(item, run, 'rejected', settings);
      await park({ actor, parkTag: 'scope-violation', reason: `changed files outside the allowlist: ${(scope.out?.offending || []).join(', ')}` });
      return;
    }
    if (scope.exitCode !== 0) {
      await this.recordEvidence(item, run, 'blocked', settings);
      await park({ actor, parkTag: 'needs-input', reason: `scope check was inconclusive: ${scope.error || scope.text.slice(0, 300)}` });
      return;
    }
    // orch's scope guard sees tracked and untracked files but not git-ignored ones; a worker could
    // hide code there for an acceptance command to run. Nothing executes until that is ruled out.
    const baseline = this.setupBaseline(run);
    const purged = purgeIgnored(run.worktree, settings.purgeIgnored, baseline);
    if (purged.count) {
      const { count, bytes, paths } = purged;
      this.store.event('purged', { item: item.id, run: run.run_id, actor, data: { count, bytes, paths } });
    }
    const ignored = purged.error
      ? { ok: false, error: purged.error, offending: [] }
      : ignoredOutsideAllowlist(run.worktree, item.spec.allowlist, settings.toleratedIgnored, baseline);
    ignored.offending = [...new Set([...purged.offending, ...ignored.offending])];
    if (!ignored.ok || ignored.offending.length) {
      await this.recordEvidence(item, run, ignored.ok ? 'rejected' : 'blocked', settings);
      this.store.event('ignored-files', { item: item.id, run: run.run_id, actor, data: { error: ignored.error, offending: ignored.offending.slice(0, 20) } });
      await park({
        actor,
        parkTag: ignored.ok ? 'scope-violation' : 'needs-input',
        reason: ignored.ok ? `git-ignored files outside the allowlist (nothing was run): ${ignored.offending.slice(0, 5).join(', ')}${ignored.offending.length > 5 ? ` and ${ignored.offending.length - 5} more` : ''}` : ignored.error,
      });
      return;
    }
    const logDir = path.join(this.dir, 'checks');
    const checks = item.spec.acceptance;
    const results = await runAcceptance(checks, { root: run.worktree, logDir, defaultTimeoutS: settings.acceptanceTimeoutSeconds, maxLogBytes: settings.maxLogBytes }, `${item.id}-a${item.attempt}`);
    if (this.store.getItem(item.id)?.state !== 'verifying' || this.store.currentRun(item.id)?.id !== run.id) return;
    const failed = results.find((r) => ['fail', 'timeout', 'error'].includes(r.status));
    this.store.event('acceptance', { item: item.id, run: run.run_id, actor, data: { results: results.map(({ index, kind, status, exit_code, ms, log }) => ({ index, kind, status, exit_code, ms, log })) } });
    if (failed) {
      await this.recordEvidence(item, run, failed.status === 'timeout' ? 'inconclusive-timeout' : 'rejected', settings);
      const why = failed.status === 'timeout' ? 'timed out' : failed.status === 'error' ? `could not run (${failed.error})` : `exited ${failed.exit_code}`;
      const tail = failed.log ? tailOf(failed.log) : '';
      await park({ actor, parkTag: failed.status === 'timeout' ? 'timeout' : 'check-failed', reason: `acceptance check ${failed.index} (${(failed.argv || []).join(' ')}) ${why}${tail ? '\n' + tail : ''}` });
      return;
    }
    // Everything checkable passed. Review, grading and merging stay with a person or a frontier
    // session (a deterministic daemon cannot grade findings), so the item waits here.
    const rec = readRun(this.cfg, run.run_id);
    const autoReview = settings.review.enabled === true && settings.review.projects.includes(item.project) && this.reviewQualified(item.project, settings.review) === true && needsReview({ ...item.spec, review: item.review });
    const liveClaim = () => {
      const claim = readClaim(this.cfg, item.wp || item.id);
      return claim.state === 'ok' && claim.value.by === actor && resource?.claim_token && claim.value.token === resource.claim_token ? claim.value : null;
    };
    if (autoReview && !liveClaim()) {
      await this.recordEvidence(item, run, 'blocked', settings);
      await park({ actor, parkTag: 'needs-input', reason: 'review claim missing, unreadable or changed; inspect the claim and worktree' }, false);
      return;
    }
    const snapshot = rec?.scope?.baseline ? reviewTree(run.worktree, rec.scope.baseline, rec.orch_written || [], `refs/orch/review/${item.id}/a${run.attempt}`, item.spec.allowlist, undefined, resource) : { ok: false, error: 'run has no baseline' };
    if (!snapshot.ok) {
      await this.recordEvidence(item, run, snapshot.scope ? 'rejected' : 'blocked', settings);
      await park({ actor, parkTag: snapshot.scope ? 'scope-violation' : 'needs-input', reason: `review snapshot failed: ${snapshot.error}` });
      return;
    }
    await this.recordEvidence(item, run, 'accepted', settings);
    if (this.store.getItem(item.id)?.state !== 'verifying' || this.store.currentRun(item.id)?.id !== run.id) return;
    if (autoReview) {
      const claim = liveClaim();
      if (!claim) {
        await park({ actor, parkTag: 'needs-input', reason: 'review claim missing, unreadable or changed; inspect the claim and snapshot' }, false);
        return;
      }
      try {
        this.store.queueReview(item.id, { attempt: run.attempt, runId: run.id, run: run.run_id, snapshot: snapshot.sha, tree: snapshot.tree, baseline: rec.scope.baseline, claimToken: claim.token, autoReview: true }, actor);
      } catch (error) {
        await park({ actor, parkTag: 'needs-input', reason: `could not queue review: ${error.message}` });
      }
      return;
    }
    const transitioned = transition('needs-review', {
      actor,
      reason: needsReview(item.spec) ? 'checks passed; awaiting review' : 'checks passed',
      data: { run: run.run_id, worktree: run.worktree, checks: results.length, judgement: results.filter((r) => r.status === 'needs-judgement').length, snapshot_sha: snapshot.sha, snapshot_tree: snapshot.tree },
    });
    if (transitioned) await this.releaseBoundClaim(item, settings, resource?.claim_token);
  }

  async releaseBoundClaim(item, settings, token, stillCurrent = () => true) {
    if (!token) return;
    const wp = item.wp || item.id;
    await withWpOperation(this.cfg, wp, async () => {
      if (!stillCurrent()) return;
      const claim = readClaim(this.cfg, wp);
      if (claim.state !== 'ok' || claim.value.by !== settings.actor || claim.value.token !== token) return;
      const result = await cmdRelease(this.cfg, { _: [wp], by: settings.actor }, { log() {} });
      if (result.exitCode && result.release !== 'not-claimed') this.store.event('release-failed', { item: item.id, actor: settings.actor, data: { exit: result.exitCode, text: 'reason' in result ? result.reason : 'claim release refused' } });
    });
  }

  async recordEvidence(item, run, disposition, settings) {
    if (!run.run_id || this.store.q("SELECT 1 FROM events WHERE run = ? AND kind IN ('ledger-recorded','ledger-uncertain') LIMIT 1").get(run.run_id)) return;
    if (laneBusy(run, readRun(this.cfg, run.run_id))) return;
    const key = `disposition:${run.run_id}`;
    disposition = this.store.kvGet(key) || disposition;
    this.store.kvSet(key, disposition);
    let result;
    try {
      result = await recordRun(this.cfg, { _: [run.run_id], disposition, project: item.project, attempt: run.attempt, size: item.size }, { log: () => {} }, { foreman: true });
    } catch {
      // Retry through the writer, including when it may have published a marker.
      return;
    }
    const uncertain = result.record === 'refused' && result.reason === 'an earlier record of this run did not complete' && ['pending', 'failed'].includes(result.marker?.state);
    if (result.record === 'refused' && !uncertain && result.reason !== 'this run is already in the ledger') return;
    this.store.event(uncertain ? 'ledger-uncertain' : 'ledger-recorded', { item: item.id, run: run.run_id, actor: settings.actor, data: uncertain ? { marker: result.marker ?? null } : { disposition } });
  }

  async releaseClaim(item, settings) {
    const r = await this.call(['release', item.wp || item.id, '--by', settings.actor]);
    if (!r.ok && r.out?.release !== 'not-claimed') {
      this.store.event('release-failed', { item: item.id, actor: settings.actor, data: { exit: r.exitCode, text: (r.error || r.text).slice(0, 300) } });
    }
  }

  async returnLaneBusy(item, run, settings) {
    this.store.updateRun(run.id, { state: 'abandoned', ended_at: new Date(this.now()).toISOString(), result: { admission: 'lane-busy' } });
    if (this.store.getItem(item.id).state === 'running') this.store.transition(item.id, 'ready', { actor: settings.actor, reason: 'lane busy at launch' });
    await this.releaseClaim(item, settings);
  }

  // ---- starting ------------------------------------------------------------------------

  resolveRoute(item, settings) {
    // Review corrections may only use their explicitly bound route.
    if (item.carry || item.phase === 'escalated') return null;
    const route = item.spec.route || settings.defaultRoute;
    if (!route || !route.cli || !route.model) return null;
    return route;
  }

  async launchNext(settings) {
    const running = this.store.activeItems().length;
    if (running >= settings.maxConcurrent) return null;
    const item = this.store.pickNext();
    if (!item) return null;
    if (reviewRepoBusy(this, item)) return null;
    const actor = settings.actor;
    let correction = null;
    try { correction = JSON.parse(this.store.kvGet(`correction:${item.id}`) || 'null'); } catch { correction = { status: 'invalid' }; }
    const lastReview = this.store.q('SELECT outcome, attempt FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(item.id);
    if (!correction && lastReview?.attempt === item.attempt && lastReview?.outcome === 'send-back') correction = { status: 'missing' };
    const route = correction ? (correction.status === 'ready' ? correction.route : null) : this.resolveRoute(item, settings);
    if (!route) {
      this.store.transition(item.id, 'parked', { actor, parkTag: 'needs-input', reason: 'no route: the item names none and the Foreman has no default route' });
      return item.id;
    }
    let adapter;
    try {
      adapter = getAdapter(route.cli);
    } catch {
      adapter = null;
    }
    if (!adapter) {
      this.store.transition(item.id, 'parked', { actor, parkTag: 'needs-input', reason: `unknown worker CLI "${route.cli}"` });
      return item.id;
    }
    if ((route.flags || []).length && !adapter.testOnly) {
      // Adapter flags can loosen a worker's own sandbox, so only the test adapter may take them.
      this.store.transition(item.id, 'parked', { actor, parkTag: 'needs-input', reason: 'route.flags are only accepted for the test adapter; remove them or ask the owner to allow them' });
      return item.id;
    }
    // A local run needs a free lane permit. Not free is not an error: the item stays ready.
    const occupancy = await this.occupancy(this.cfg, adapter.lane);
    if (occupancy.serial && occupancy.free < 1) return null;

    const project = this.store.getProject(item.project);
    let run;
    try { run = this.store.startRun(item.id, route, actor, correction); }
    catch (error) {
      if (!correction) throw error;
      this.store.transition(item.id, 'parked', { actor, parkTag: 'needs-input', reason: `correction intent refused: ${error.message}` });
      return item.id;
    }
    this.store.kvSet('last_project', item.project);
    try {
      await this.start(item, project, run, route, settings, correction);
    } catch (error) {
      const latest = this.store.getRun(run.id);
      const rec = latest.run_id && readRun(this.cfg, latest.run_id);
      if (laneBusy(latest, rec)) {
        await this.returnLaneBusy(item, latest, settings);
        return item.id;
      }
      if (rec && TERMINAL.has(rec.status)) await this.recordEvidence(item, latest, dispositionFor(rec), settings);
      this.store.updateRun(run.id, { state: 'abandoned', ended_at: new Date(this.now()).toISOString(), result: { error: String(error && error.message ? error.message : error) } });
      this.store.transition(item.id, 'parked', { actor, parkTag: 'needs-input', reason: `launch failed: ${String(error && error.message ? error.message : error).slice(0, 400)}` });
      if (correction) await this.releaseBoundClaim(item, settings, correction.claimToken);
      else await this.releaseClaim({ id: item.id, wp: item.id }, settings);
    }
    return item.id;
  }

  /** Where the ignored-file baseline of a run's setup is kept. */
  setupBaselineFile(run) {
    return path.join(this.dir, 'setup', `run-${run.id}.baseline.json`);
  }

  /**
   * The ignored files the project's setup made for this run (path to signature), or null when no setup ran, or when the
   * file is missing or no longer matches the digest the Foreman recorded in its store when it wrote it. Null means no
   * baseline, which is the strict direction: every ignored file outside the allowlist is then a violation.
   */
  setupBaseline(run) {
    const file = this.setupBaselineFile(run);
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
    const recorded = this.store.kvGet(`setup-baseline:${run.id}`);
    if (!recorded || crypto.createHash('sha256').update(text).digest('hex') !== recorded) {
      this.store.event('setup-baseline-rejected', { actor: 'foreman', data: { run: run.id, file, reason: recorded ? 'digest mismatch' : 'no digest recorded' } });
      return null;
    }
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  /**
   * Run the project's setup command in a fresh worktree. It gets the acceptance environment plus package-manager
   * settings (no keys or tokens), the same output cap, and its own time limit. Afterwards git must show nothing
   * changed that it tracks or would add (the scope guard compares the worktree with its starting commit, so setup may
   * only create git-ignored files), and those ignored files are recorded as the baseline for the acceptance-time check.
   * @returns {Promise<{ok: boolean, reason?: string, log?: string}>} `reason` and `log` are set when `ok` is false
   */
  async runSetup(item, project, run, worktree, settings) {
    const { argv, timeout_s: timeoutS } = project.setup;
    const logFile = path.join(this.dir, 'setup', `${item.id}-a${item.attempt + 1}.log`);
    const result = await runCheck({ kind: 'command', argv, timeout_s: timeoutS }, { root: worktree, logFile, defaultTimeoutS: timeoutS, maxLogBytes: settings.maxLogBytes, env: setupEnv() });
    const finish = (ok, reason, extra = {}) => {
      this.store.event('setup', { item: item.id, actor: settings.actor, data: { project: project.id, argv, status: ok ? 'pass' : result.status === 'pass' ? 'fail' : result.status, exit_code: result.exit_code ?? null, ms: result.ms ?? null, log: logFile, ...extra } });
      return ok ? { ok: true } : { ok: false, reason, log: logFile };
    };
    const command = argv.join(' ');
    if (result.status !== 'pass') {
      const why = result.status === 'timeout' ? `timed out after ${timeoutS} s` : result.status === 'error' ? `could not run (${result.error})` : `exited ${result.exit_code}`;
      const tail = tailOf(logFile);
      return finish(false, `setup (${command}) ${why}${tail ? '\n' + tail : ''}`);
    }
    const status = gitSafe(worktree, ['status', '--porcelain', '--ignore-submodules=all']);
    if (status.status !== 0) return finish(false, `setup (${command}) finished, but git could not check the worktree afterwards (${status.stderr?.slice(0, 200) || 'exit ' + status.status})`);
    const changed = status.stdout.split('\n').map((line) => line.trim()).filter(Boolean);
    if (changed.length) {
      return finish(false, `setup (${command}) changed files git tracks or would add: ${changed.slice(0, 5).join('; ')}${changed.length > 5 ? ` and ${changed.length - 5} more` : ''}. Setup may only create git-ignored files (for example node_modules or .venv); add what it creates to .gitignore.`);
    }
    const snapshot = snapshotIgnored(worktree);
    if (!snapshot.ok) return finish(false, `setup (${command}) finished, but its output could not be recorded: ${snapshot.error}`);
    fs.mkdirSync(path.dirname(this.setupBaselineFile(run)), { recursive: true });
    const text = JSON.stringify(snapshot.files);
    fs.writeFileSync(this.setupBaselineFile(run), text);
    this.store.kvSet(`setup-baseline:${run.id}`, crypto.createHash('sha256').update(text).digest('hex'));
    return finish(true, '', { ignored_files: snapshot.count, ignored_bytes: snapshot.bytes });
  }

  async start(item, project, run, route, settings, correction = null) {
    const actor = settings.actor;
    const wp = item.id;
    const assertCorrection = () => {
      const saved = JSON.parse(this.store.kvGet(`correction:${item.id}`) || 'null');
      const claim = readClaim(this.cfg, wp);
      const review = this.store.q('SELECT * FROM reviews WHERE item = ? ORDER BY round DESC LIMIT 1').get(item.id);
      if (!correction || JSON.stringify(saved) !== JSON.stringify({ ...correction, status: 'consumed' }) ||
          review?.id !== correction.reviewId || review?.nonce !== correction.nonce || review?.state !== 'finished' ||
          review?.run_row_id !== correction.runId || review?.claim_token !== correction.claimToken ||
          review?.snapshot !== correction.source.snapshot || review?.snapshot_tree !== correction.source.tree || review?.baseline !== correction.source.baseline ||
          this.store.currentRun(item.id)?.id !== run.id || this.store.getItem(item.id)?.state !== 'running' ||
          claim.state !== 'ok' || claim.value.by !== actor || claim.value.token !== correction.claimToken) throw new Error('correction intent or claim changed');
    };
    if (correction) assertCorrection();
    const claim = correction ? { ok: true } : await this.call(['claim', wp, '--by', actor]);
    if (!claim.ok) {
      if (claim.exitCode === 3) {
        // Someone else holds the package. Put the item back; nothing was created.
        this.store.updateRun(run.id, { state: 'abandoned', ended_at: new Date(this.now()).toISOString(), result: { claim: 'refused', holder: claim.out?.holder ?? null } });
        this.store.transition(item.id, 'ready', { actor, reason: `claim refused: held by ${claim.out?.holder?.by ?? 'unknown'}` });
        return;
      }
      throw new Error(`claim failed: ${claim.error || claim.text}`);
    }
    const bound = correction ? { expectedClaimToken: correction.claimToken } : undefined;
    const wt = await this.call(['worktree', 'create', '--repo', project.repo, '--wp', wp, '--slice', run.slice, '--by', actor, '--base', correction?.mode === 'fresh' ? project.default_branch : correction?.source.baseline || project.default_branch], bound);
    if (!wt.ok || !wt.out?.path) throw new Error(`worktree create failed: ${wt.error || wt.text.slice(0, 300)}`);
    this.store.updateRun(run.id, { worktree: wt.out.path });

    // The project's setup command (`npm ci`, `uv sync`) runs once in the fresh worktree, before the worker exists.
    if (project.setup) {
      const setup = await this.runSetup(item, project, run, wt.out.path, settings);
      if (!setup.ok) {
        this.store.updateRun(run.id, { state: 'abandoned', ended_at: new Date(this.now()).toISOString(), result: { setup: 'failed', log: setup.log } });
        this.store.transition(item.id, 'parked', { actor, parkTag: 'setup-failed', reason: setup.reason });
        if (correction) await this.releaseBoundClaim(item, settings, correction.claimToken);
        else await this.releaseClaim(item, settings);
        return;
      }
    }

    if (correction) {
      assertCorrection();
      if (correction.mode === 'fresh') {
        const object = gitSafe(wt.out.path, ['cat-file', '-p', correction.source.snapshot]);
        const type = gitSafe(wt.out.path, ['cat-file', '-t', correction.source.snapshot]);
        const lines = object.stdout?.split('\n') ?? [];
        if (object.status !== 0 || type.status !== 0 || type.stdout.trim() !== 'commit' || lines[0] !== `tree ${correction.source.tree}` ||
            lines[1] !== `parent ${correction.source.baseline}` || lines[2]?.startsWith('parent ')) throw new Error('correction snapshot identity mismatch');
      } else {
        const registration = worktreeRecordForDir(this.cfg, wt.out.path);
        const resource = registration && readResource(this.cfg, registration.id);
        const carried = carryReviewTree(wt.out.path, correction.source.baseline, correction.source.snapshot, correction.source.tree, item.spec.allowlist, resource);
        if (!carried.ok) throw new Error(`correction carry failed: ${carried.error}`);
      }
    }

    const handoffDir = path.join(this.dir, 'handoffs');
    fs.mkdirSync(handoffDir, { recursive: true });
    const handoffFile = path.join(handoffDir, `${item.id}-a${item.attempt + 1}.txt`);
    fs.writeFileSync(handoffFile, correction ? correction.contract : item.spec.handoff, 'utf8');

    const argv = ['run', '--cli', route.cli, '--model', route.model, '--dir', wt.out.path, '--handoff', handoffFile, '--wp', wp, '--slice', run.slice, '--by', actor, '--size', item.size, '--no-window'];
    for (const allowed of item.spec.allowlist) argv.push('--allow', allowed);
    for (const flag of route.flags || []) argv.push('--flag', flag);
    if (correction) assertCorrection();
    const launched = await this.call(argv, bound);
    const id = launched.out?.id ?? null;
    if (launched.out?.admission === 'lane-busy') {
      // Save the admission and ID in the same write before returning the item to ready.
      this.store.updateRun(run.id, { run_id: id, result: { admission: 'lane-busy' } });
      await this.returnLaneBusy(item, this.store.getRun(run.id), settings);
      return;
    }
    if (id) this.store.updateRun(run.id, { run_id: id });
    if (launched.out?.admission === 'acquired' && id) {
      this.store.updateRun(run.id, { state: 'running' });
      this.store.event('launched', { item: item.id, run: id, actor, data: { route, worktree: wt.out.path, attempt: item.attempt + 1 } });
      return;
    }
    throw new Error(`run did not start: ${launched.error || launched.out?.reason || launched.text.slice(0, 300)}`);
  }
}
