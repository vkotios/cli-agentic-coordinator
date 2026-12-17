// The caller decides the event profile. Workers receive one frozen selection.
// The gate reconstructs the required file inventory independently of reports.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlan, PLATFORMS, readPolicy, sourceInventory, testInventory, validatePolicy } from './ci-plan.mjs';
import { executeGroups, runStressMode, saveResult, verifyFile } from './ci-run.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const platforms = PLATFORMS;
// Bundled short shards are named with this prefix. The planner (jobsFor and
// shardTimeoutMinutes here) and ci-policy.json bundle names must agree; a
// ci-policy test ties them. qualify.yml only consumes the planner's timeouts.
export const BUNDLED_SHARD_PREFIX = 'short-';
// Runner labels the qualify matrix in test.yml uses per platform; the gate
// derives artifact origins from these (tied to the matrix by a ci-policy test).
export const OS_LABELS = { linux: 'ubuntu-latest', darwin: 'macos-latest', win32: 'windows-latest' };

export function profile(event, payload) {
  if (event === 'pull_request') {
    if (payload.action === 'edited' && payload.changes && !payload.changes.base) return 'metadata';
    if (typeof payload.pull_request?.draft !== 'boolean') throw Error('Missing draft state');
    return payload.pull_request.draft ? 'draft' : 'affected';
  }
  if (event === 'push') return 'affected';
  if (event === 'release') return 'full';
  if (event === 'workflow_dispatch' && ['fast', 'stress', 'full'].includes(payload.inputs?.suite)) return payload.inputs.suite;
  throw Error('Unknown verification event');
}

export function selection(plan, mode, pr) {
  return {
    mode, tested_sha: plan.head, baseline: plan.base,
    head: pr?.head.sha, base: pr?.base.sha, baseRef: pr?.base.ref,
    integration: mode === 'affected' ? plan.integration : [],
    stress: mode === 'affected' && plan.stress,
  };
}

/** Absolute deadline for one group: the per-group cap, bounded by the remaining
 * shard budget; stress uses the whole remaining budget (its job allows 90 min).
 * An exhausted shard budget yields a deadline in the past, so every queued file
 * is recorded as timed out and evidence is still written. */
export function groupDeadlineAt(now, shardDeadline, perGroupMs, stress) {
  const remaining = shardDeadline - now;
  if (remaining <= 0) return now;
  return stress ? shardDeadline : now + Math.min(perGroupMs, remaining);
}

/** Job timeout in minutes for an integration shard: the per-group cap times the
 * member count plus a 10-minute setup/upload buffer (runShard reserves 5 of it
 * for upload), so a single group can still use its whole cap. */
export function shardTimeoutMinutes(shard, groupCount, perGroupMs = 20 * 60 * 1000) {
  const members = shard.startsWith(BUNDLED_SHARD_PREFIX) ? groupCount : 1;
  return Math.ceil(members * perGroupMs / 60000 + 10);
}

export function jobsFor(policy, plan) {
  const groups = Object.keys(policy.groups);
  const commit = groups.filter(id => policy.groups[id].stage === 'commit');
  if (plan.mode === 'full') return { full: groups };
  if (plan.mode === 'stress') return { stress: ['stress'] };
  if (['metadata', 'draft'].includes(plan.mode)) return {};
  assert.ok(['fast', 'affected'].includes(plan.mode));
  const jobs = new Map([['commit', commit]]);
  // Keep long groups independently schedulable. Each bundled group still
  // gets its own Node invocation and result, even if an earlier group fails.
  const seen = new Set();
  for (const id of plan.integration) {
    assert.ok(policy.groups[id]?.stage === 'integration' && !seen.has(id), 'Invalid integration group ' + id);
    seen.add(id);
    const shard = policy.groups[id].bundle ?? id;
    jobs.set(shard, [...(jobs.get(shard) ?? []), id]);
  }
  if (plan.stress) jobs.set('stress', ['stress']);
  return Object.fromEntries(jobs);
}

export function identity(policy, plan, platform, shard, env) {
  const digest = createHash('sha256').update(JSON.stringify({ policy, plan })).digest('hex');
  return { ...plan, digest, platform, shard, run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT };
}

export function verifyReports(policy, plan, reports, env) {
  const pending = new Map();
  for (const platform of platforms) {
    for (const [shard, groups] of Object.entries(jobsFor(policy, plan))) {
      for (const group of groups) pending.set([platform, shard, group].join('/'), identity(policy, plan, platform, shard, env));
    }
  }
  for (const { context, group, result } of reports) {
    const key = [context.platform, context.shard, group].join('/');
    assert.ok(pending.has(key), 'Unexpected or duplicate report ' + key);
    assert.deepEqual(context, pending.get(key), 'Wrong evidence identity ' + key);
    pending.delete(key);
    assert.equal(result.code, 0);
    assert.equal(result.stress, group === 'stress');
    const files = group === 'stress' ? policy.stress : policy.groups[group].files;
    const phases = result.phases;
    for (const p of phases) assert.deepEqual(p.groups, [group], 'Wrong phase group ' + key);
    assert.deepEqual(phases.flatMap(p => p.files).sort(), [...files].sort(), 'Inventory mismatch ' + key);
    for (const p of phases) {
      const c = p.counts;
      assert.ok(p.code === 0 && c.tests > 0 && c.fail === 0 && c.cancelled === 0 && c.pass > 0 &&
        Number.isInteger(c.pass) && Number.isInteger(c.skipped) && c.tests === c.pass + c.skipped, 'Invalid counts ' + key);
      // Captured skip identities (a multiset) must account for the skipped count,
      // so a capture loss fails closed instead of passing green.
      assert.ok(Array.isArray(p.skips) && p.skips.length === c.skipped, 'Skip evidence incomplete ' + key);
      assert.deepEqual(Object.keys(p.perFile).sort(), [...p.files].sort(), 'Wrong per-file inventory ' + key);
      const sum = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0 };
      const collected = [];
      for (const file of p.files) {
        const pf = p.perFile?.[file];
        verifyFile(root, file, pf, context.platform);
        for (const k of Object.keys(sum)) sum[k] += pf.counts[k];
        collected.push(...pf.skips);
      }
      assert.deepEqual(sum, c, 'Per-file counts do not sum to phase counts ' + key);
      assert.deepEqual(collected.sort(), [...p.skips].sort(), 'Per-file skip names do not match phase skips ' + key);
    }
  }
  if (pending.size) throw Error('Missing reports (rerun all jobs): ' + [...pending.keys()].join(', '));
}

// Detect accidental changes at shard boundaries. These checks run with
// the same authority as the tests and cannot authenticate hostile code.
export function checkCheckout(dir, expectedHead) {
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', 'HEAD'), expectedHead, 'HEAD moved during qualification');
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), '', 'Worktree changed during qualification');
}

export async function runShard(root, policy, plan, env) {
  const shard = env.CI_SHARD;
  const groups = jobsFor(policy, plan)[shard];
  assert.ok(Array.isArray(groups) && groups.length, 'Unknown shard ' + shard);
  const context = identity(policy, plan, process.platform, shard, env);
  const dir = path.join(root, 'orch/.state-test/evidence');
  checkCheckout(root, context.tested_sha);
  // One absolute shard deadline anchored at job start (ORCH_JOB_STARTED_MS is
  // recorded after checkout and setup-node but before npm ci, which therefore
  // counts against the budget; the buffer below
  // covers checkout, setup and evidence upload) from the job budget (ORCH_CI_JOB_TIMEOUT_MIN,
  // default 45) minus a setup/upload buffer; each group gets the per-group cap
  // (ORCH_CI_GROUP_TIMEOUT_MS, default 20 min) bounded by the remaining budget,
  // so a stalled group is killed and reported instead of hanging the shard.
  const perGroupMs = Number(env.ORCH_CI_GROUP_TIMEOUT_MS ?? 20 * 60 * 1000);
  const jobStart = Number(env.ORCH_JOB_STARTED_MS);
  const shardDeadline = (Number.isFinite(jobStart) ? jobStart : Date.now()) +
    Math.max(60000, Number(env.ORCH_CI_JOB_TIMEOUT_MIN ?? 45) * 60000 - 300000);
  // Preserve completed groups even if a later group or the final checkout check fails.
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const group of groups) {
    const deadlineAt = groupDeadlineAt(Date.now(), shardDeadline, perGroupMs, group === 'stress');
    let result;
    try {
      result = group === 'stress' ? await runStressMode(root, policy, { deadlineAt })
        : await executeGroups(root, policy, [group], { label: group, deadlineAt });
      saveResult(root, result);
    } catch (error) {
      console.error(group, error);
      result = { scope: group, groups: [group], stress: group === 'stress', elapsedMs: 0, code: 1, phases: [], error: String(error?.message ?? error) };
    }
    try {
      fs.writeFileSync(path.join(dir, group + '.json'), JSON.stringify({ context, group, result }));
    } catch (error) {
      console.error('Failed to write evidence for ' + group, error);
      process.exitCode = 1;
    }
    if (result.code) process.exitCode = 1;
  }
  checkCheckout(root, context.tested_sha);
}

// download-artifact preserves one directory per immutable shard artifact.
export function collectGateEvidence(dir, shards, runId, attempt) {
  assert.ok(fs.existsSync(dir), 'No evidence downloaded (rerun all jobs)');
  const expected = new Map();
  for (const platform of platforms) for (const shard of shards)
    expected.set(`evidence-${runId}-${attempt}-${OS_LABELS[platform]}-${shard}`, { platform, shard });
  const reports = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const origin = expected.get(entry.name);
    assert.ok(entry.isDirectory() && origin, 'Unexpected evidence origin ' + entry.name);
    expected.delete(entry.name);
    const folder = path.join(dir, entry.name);
    const files = fs.readdirSync(folder);
    assert.ok(files.length && files.every(f => f.endsWith('.json')), 'Unexpected evidence files in ' + entry.name);
    for (const file of files) {
      const report = JSON.parse(fs.readFileSync(path.join(folder, file), 'utf8'));
      assert.equal(report.context.platform, origin.platform, 'Evidence origin mismatch ' + entry.name);
      assert.equal(report.context.shard, origin.shard, 'Evidence origin mismatch ' + entry.name);
      reports.push(report);
    }
  }
  if (expected.size) throw Error('Missing evidence origin (rerun all jobs): ' + [...expected.keys()].join(', '));
  return reports;
}

/** @param {(url: string, init?: { headers?: Record<string, string>, signal?: AbortSignal }) => Promise<{ ok: boolean, status: number, body?: { cancel: () => Promise<void> } | null, json: () => Promise<any> }>} [fetchImpl] */
export async function checkFresh(env, pr, fetchImpl = fetch, { attempts = 3, backoffMs = 2000 } = {}) {
  if (!pr) return;
  // Retry only transient failures (network error, 429, 5xx): one blip must not
  // discard a complete multi-OS qualification. Other 4xx fail immediately, and a
  // superseded PR is never retried.
  let live;
  for (let attempt = 1; ; attempt++) {
    let response;
    try {
      response = await fetchImpl(env.GITHUB_API_URL + '/repos/' + env.GITHUB_REPOSITORY + '/pulls/' + pr.number,
        { headers: { Authorization: 'Bearer ' + env.GITHUB_TOKEN }, signal: AbortSignal.timeout(15000) });
      if (response.ok) {
        // A timeout or truncated response can surface only while reading the body.
        live = await response.json();
        break;
      }
      await response.body?.cancel();
    } catch (error) {
      if (attempt >= attempts) throw error;
    }
    if (response && !response.ok && (attempt >= attempts || !(response.status === 429 || response.status >= 500)))
      throw Error('Cannot confirm PR state: HTTP ' + response.status);
    await new Promise(r => setTimeout(r, backoffMs * attempt));
  }
  assert.ok(live.state === 'open' && live.head.sha === pr.head.sha && live.base.sha === pr.base.sha &&
    live.base.ref === pr.base.ref && live.draft === pr.draft, 'Superseded PR qualification');
}

export function checkJobs(mode, needs) {
  for (const id of ['plan', 'security', 'lint']) assert.equal(needs[id]?.result, 'success', id + ' did not pass');
  assert.equal(needs.qualify?.result, mode === 'draft' ? 'skipped' : 'success', 'Unexpected qualification result');
}

async function main(action, env) {
  const payload = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const mode = profile(env.GITHUB_EVENT_NAME, payload);
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  assert.equal(sha, env.GITHUB_SHA);
  const policy = readPolicy(root);
  if (action === 'plan') {
    const plan = selection(await createPlan({ github: true }), mode, payload.pull_request);
    const jobs = jobsFor(policy, plan);
    const shards = Object.keys(jobs).filter(s => !['commit', 'full', 'stress'].includes(s));
    const perGroupMs = Number(env.ORCH_CI_GROUP_TIMEOUT_MS ?? 20 * 60 * 1000);
    const shardTimeouts = Object.fromEntries(shards.map(s => [s, shardTimeoutMinutes(s, jobs[s].length, perGroupMs)]));
    fs.appendFileSync(env.GITHUB_OUTPUT, 'plan=' + JSON.stringify(plan) + '\nshards=' + JSON.stringify(shards) +
      '\nshard_timeouts=' + JSON.stringify(shardTimeouts) + '\n');
    console.log(JSON.stringify(plan));
    return;
  }
  validatePolicy(policy, testInventory(root), sourceInventory(root));
  const plan = JSON.parse(env.CI_PLAN);
  assert.equal(plan.tested_sha, sha);
  assert.equal(plan.mode, mode);
  assert.equal(plan.base, payload.pull_request?.base.sha);
  assert.equal(plan.head, payload.pull_request?.head.sha);
  assert.equal(plan.baseRef, payload.pull_request?.base.ref);
  if (action === 'run') return runShard(root, policy, plan, env);
  assert.equal(action, 'gate');
  const needs = JSON.parse(env.CI_JOB_RESULTS);
  checkJobs(mode, needs);
  if (mode !== 'draft') {
    const reports = collectGateEvidence(path.join(root, 'evidence'), Object.keys(jobsFor(policy, plan)), env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT);
    verifyReports(policy, plan, reports, env);
  }
  await checkFresh(env, payload.pull_request);
  console.log('Verified ' + mode + ' at ' + sha);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv[2], process.env).catch(error => { console.error(error); process.exitCode = 1; });
