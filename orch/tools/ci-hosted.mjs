// The caller decides the event profile. Workers receive one frozen selection.
// The gate reconstructs the required file inventory independently of reports.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlan, PLATFORMS, declaredTests, readPolicy, sourceInventory, testInventory, validatePolicy } from './ci-plan.mjs';
import { executeGroups, runStressMode, saveResult, testRoots } from './ci-run.mjs';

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
    const phases = result.phases.filter(p => p.groups.includes(group));
    assert.deepEqual(phases.flatMap(p => p.files).sort(), [...files].sort(), 'Inventory mismatch ' + key);
    for (const p of phases) {
      const c = p.counts;
      assert.ok(p.code === 0 && c.tests > 0 && c.fail === 0 && c.cancelled === 0 && c.pass > 0 &&
        Number.isInteger(c.pass) && Number.isInteger(c.skipped) && c.tests === c.pass + c.skipped, 'Invalid counts ' + key);
      // Captured skip identities (a multiset) must account for the skipped count,
      // so a capture loss fails closed instead of passing green.
      assert.ok(Array.isArray(p.skips) && p.skips.length === c.skipped, 'Skip evidence incomplete ' + key);
      // Per-file records must be self-consistent and sum to the phase totals.
      // Permits come from the same declaredTests walk (its skip map), so each
      // file is parsed once.
      const declared = declaredTests(root, p.files, context.platform);
      const permits = new Map();
      for (const [f, d] of declared) permits.set(f, d.skip);
      const sum = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0 };
      const collected = [];
      for (const file of p.files) {
        const pf = p.perFile?.[file];
        assert.ok(pf?.counts && pf.counts.tests >= 1 && pf.code === 0, 'No executed tests in ' + file + ' for ' + key);
        assert.ok(pf.counts.tests === pf.counts.pass + pf.counts.skipped && pf.counts.fail === 0 && pf.counts.cancelled === 0,
          'Invalid per-file counts ' + file + ' ' + key);
        assert.ok(Array.isArray(pf.skips) && pf.skips.length === pf.counts.skipped, 'Per-file skip evidence incomplete ' + file + ' ' + key);
        assert.ok(Array.isArray(pf.names) && pf.names.length === pf.counts.pass, 'Per-file pass names incomplete ' + file + ' ' + key);
        for (const k of Object.keys(sum)) sum[k] += pf.counts[k];
        collected.push(...pf.skips);
        const allowed = permits.get(file) ?? new Map();
        for (const name of pf.skips) {
          assert.ok((allowed.get(name) ?? 0) > 0, 'Unexpected skip "' + name + '" in ' + file + ' for ' + key);
          allowed.set(name, allowed.get(name) - 1);
        }
        // Every declared test that must run on this platform must appear in the
        // captured executed names, and the pass count must also cover dynamically
        // registered (non-literal-named) declarations; lost coverage fails.
        const captured = new Map();
        for (const n of pf.names) captured.set(n, (captured.get(n) ?? 0) + 1);
        let runTotal = 0;
        for (const [name, count] of declared.get(file)?.run ?? []) {
          runTotal += count;
          assert.ok((captured.get(name) ?? 0) >= count, 'Missing declared test "' + name + '" in ' + file + ' for ' + key);
        }
        assert.ok(pf.counts.pass >= runTotal + (declared.get(file)?.dynamic() ?? 0),
          'Fewer executed tests than declared in ' + file + ' for ' + key);
      }
      assert.deepEqual(sum, c, 'Per-file counts do not sum to phase counts ' + key);
      assert.deepEqual(collected.sort(), [...p.skips].sort(), 'Per-file skip names do not match phase skips ' + key);
    }
  }
  if (pending.size) throw Error('Missing reports (rerun all jobs): ' + [...pending.keys()].join(', '));
}

/** Integrity guard for a hosted shard: the tree must stay exactly the planned
 * commit while groups execute. Besides tracked or untracked (non-ignored)
 * modifications, skip-worktree/assume-unchanged bits and the installed
 * dependency fingerprint, it also fails the shard when HEAD moves (test code
 * that commits its tampering leaves `git status` clean but a different commit),
 * when repository config or exclude files change (a `.git/info/exclude` entry
 * or a `core.excludesFile` would mask an untracked helper from `git status`),
 * and on untracked files hidden by a `status.showUntrackedFiles` setting (the
 * status query pins that setting to `all` for this invocation). */
export function treeGuard(root, expectedHead) {
  const depsFingerprint = () => {
    const hash = createHash('sha256');
    for (const f of ['orch/node_modules/.package-lock.json', 'orch/node_modules/typescript/package.json'])
      try { hash.update(fs.readFileSync(path.join(root, f))); } catch { hash.update('missing:' + f); }
    return hash.digest('hex');
  };
  const gitFingerprint = () => {
    const hash = createHash('sha256');
    for (const f of ['.git/info/exclude', '.git/config'])
      try { hash.update(fs.readFileSync(path.join(root, f))); } catch { hash.update('missing:' + f); }
    return hash.digest('hex');
  };
  const deps0 = depsFingerprint(), git0 = gitFingerprint();
  return {
    assert(where) {
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
      assert.equal(head, expectedHead, 'HEAD moved ' + where + ' (expected ' + expectedHead + ')');
      const dirty = execFileSync('git', ['-c', 'status.showUntrackedFiles=all', 'status', '--porcelain', '--untracked-files=all'],
        { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
      assert.ok(!dirty.trim(), 'Worktree changed ' + where + ': ' + dirty.split('\n')[0]);
      const bits = execFileSync('git', ['ls-files', '-v'], { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
      // ls-files -v: 'S' = skip-worktree, lowercase = assume-unchanged.
      const masked = bits.split('\n').find(l => /^[a-zS] /.test(l));
      assert.ok(!masked, 'skip-worktree/assume-unchanged bit set ' + where + ': ' + masked);
      assert.equal(depsFingerprint(), deps0, 'Installed dependencies changed ' + where);
      assert.equal(gitFingerprint(), git0, 'Repository config or excludes changed ' + where);
    },
  };
}

async function runShard(policy, plan, env) {
  const shard = env.CI_SHARD;
  const groups = jobsFor(policy, plan)[shard];
  assert.ok(Array.isArray(groups) && groups.length, 'Unknown shard ' + shard);
  const context = identity(policy, plan, process.platform, shard, env);
  const dir = path.join(root, 'orch/.state-test/evidence');
  // A pre-existing evidence file must never survive into the upload: clear the
  // directory so planted reports are visible as missing/failed evidence.
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  // The tree must stay exactly the planned commit while groups execute, and
  // also between the individual files of a group, so tampering cannot be
  // consumed by a later file and then restored before a boundary check.
  const guard = treeGuard(root, context.tested_sha);
  guard.assert('before the first group');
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
  const reports = [];
  for (const group of groups) {
    const deadlineAt = groupDeadlineAt(Date.now(), shardDeadline, perGroupMs, group === 'stress');
    let result;
    try {
      result = group === 'stress' ? await runStressMode(root, policy, { deadlineAt, guard })
        : await executeGroups(root, policy, [group], { label: group, deadlineAt, guard });
      saveResult(root, result);
    } catch (error) {
      result = { scope: group, groups: [group], stress: group === 'stress', elapsedMs: 0, code: 1, phases: [], error: String(error?.message ?? error) };
    }
    try {
      guard.assert('after group ' + group);
    } catch (error) {
      result = { ...result, code: 1, error: String(error.message) };
    }
    reports.push({ context, group, result });
    if (result.code) process.exitCode = 1;
  }
  // Contain leftover descendants of the test children before the evidence is
  // finalised; survivors that cannot be reaped fail the shard. The walk starts
  // from every recorded test-process root, so a descendant whose test parent
  // already exited is still found and killed.
  reapDescendants([...testRoots]);
  // Evidence is accumulated in memory and written only after all groups ran, so
  // code under test in a later group cannot truncate or replace an earlier
  // group's report; a failed write fails the shard instead of being skipped.
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const report of reports) {
    const bytes = Buffer.from(JSON.stringify(report));
    try {
      fs.writeFileSync(path.join(dir, report.group + '.json'), bytes, { flag: 'wx' });
      // Re-read immediately: anything that rewrote the file in-process is caught.
      assert.ok(fs.readFileSync(path.join(dir, report.group + '.json')).equals(bytes), 'Evidence rewritten after write for ' + report.group);
    } catch (error) {
      console.error('Evidence write failed for ' + report.group + ': ' + (error?.message ?? error));
      process.exitCode = 1;
    }
  }
  const digest = evidenceDigest(dir);
  // The digest travels beside the evidence as its own artifact: the gate
  // recomputes it per shard, so any process that changes the evidence bytes
  // between the write here and the gate fails instead of forging a result.
  try {
    fs.writeFileSync(path.join(root, 'orch/.state-test/evidence-digest.txt'), digest + '\n', { flag: 'wx' });
  } catch (error) {
    console.error('Evidence digest write failed: ' + (error?.message ?? error));
    process.exitCode = 1;
  }
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, 'evidence_digest=' + digest + '\n');
  console.log('EVIDENCE_DIGEST ' + digest);
}

/** Digest of an evidence directory, as the gate recomputes it: the report
 * files sorted by name, hashed over their exact bytes. Computed from disk
 * (after the write-time re-read check) so the gate can detect any change to
 * the artifact content between the shard and the gate. */
export function evidenceDigest(dir) {
  const hash = createHash('sha256');
  for (const f of fs.readdirSync(dir).sort()) hash.update(fs.readFileSync(path.join(dir, f)));
  return hash.digest('hex');
}

/** Reads the downloaded evidence artifacts of this run and attempt: one
 * directory per expected origin named evidence-<run>-<attempt>-<os>-<shard>,
 * each with a sibling digest-<run>-<attempt>-<os>-<shard> artifact holding
 * the digest the shard computed when it wrote the evidence. Fails closed on
 * unexpected or missing origins, unexpected files, a missing digest, and any
 * mismatch between the recomputed and transported digest. */
export function collectGateEvidence(dir, shards, runId, attempt) {
  assert.ok(fs.existsSync(dir), 'No evidence downloaded (rerun all jobs)');
  const origins = new Map();
  for (const platform of platforms) for (const shard of shards)
    origins.set('evidence-' + runId + '-' + attempt + '-' + OS_LABELS[platform] + '-' + shard, { platform, shard });
  const entries = new Map();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    assert.ok(entry.isDirectory(), 'Unexpected evidence entry ' + entry.name);
    entries.set(entry.name, entry);
  }
  const digests = new Map();
  for (const name of entries.keys()) {
    if (!name.startsWith('digest-')) continue;
    const origin = name.slice('digest-'.length);
    assert.ok([...origins.keys()].some(k => k.slice('evidence-'.length) === origin), 'Unexpected digest origin ' + name);
    const files = fs.readdirSync(path.join(dir, name), { encoding: 'utf8' });
    assert.equal(files.length, 1, 'Digest artifact must hold exactly the digest file: ' + name);
    digests.set(origin, fs.readFileSync(path.join(dir, name, files[0]), 'utf8').trim());
  }
  const reports = [];
  const seen = new Set();
  for (const name of digests.keys()) seen.add('digest-' + name);
  for (const [name, origin] of origins) {
    assert.ok(entries.has(name), 'Missing evidence origin ' + name);
    seen.add(name);
    const files = fs.readdirSync(path.join(dir, name), { encoding: 'utf8' });
    assert.ok(files.length > 0 && files.every(f => f.endsWith('.json')), 'Unexpected evidence files in ' + name);
    const expected = digests.get(name.slice('evidence-'.length));
    assert.ok(expected !== undefined, 'Missing evidence digest for ' + name);
    assert.equal(evidenceDigest(path.join(dir, name)), expected, 'Evidence digest mismatch ' + name);
    for (const f of files) {
      const report = JSON.parse(fs.readFileSync(path.join(dir, name, f), 'utf8'));
      assert.equal(report.context.platform, origin.platform, 'Evidence origin mismatch ' + name);
      assert.equal(report.context.shard, origin.shard, 'Evidence origin mismatch ' + name);
      reports.push(report);
    }
  }
  assert.equal(digests.size, origins.size, 'Every origin must publish exactly one evidence digest');
  for (const name of entries.keys()) assert.ok(seen.has(name), 'Unexpected evidence origin ' + name);
  return reports;
}
// Kill any surviving descendant processes of this runner. A scan or reap
// failure fails the shard (exitCode) instead of being swallowed, so orphaned
// descendants cannot outlive the shard and rewrite evidence before upload.
// The walk starts from the runner pid and from every recorded test-process
// root (ci-run records them at spawn): a process whose parent has already
// exited still lists the dead pid as its parent, so descendants of an exited
// test child are found. On POSIX the test children are spawned detached (own
// process groups), so any process in one of their groups is a leftover
// descendant as well — including a double-forked one that was reparented to
// init after its intermediate parent exited and is unreachable by parent
// chain. (A descendant that creates its own session escapes the group scan;
// the gate-side evidence digest comparison is the backstop for rewriting.)
export function reapDescendants(roots = []) {
  let mine = [];
  try {
    let rows = [];
    if (process.platform === 'win32') {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress"], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
      rows = (JSON.parse(out) || []).map(r => [Number(r.ProcessId), Number(r.ParentProcessId), Number(r.ProcessId)]);
    } else {
      const out = execFileSync('ps', ['-eo', 'pid=,ppid=,pgid='], { encoding: 'utf8', timeout: 15000 });
      rows = out.trim().split('\n').map(l => l.trim().split(/\s+/).map(Number));
    }
    const children = new Map();
    for (const [pid, ppid] of rows) {
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(pid);
    }
    const walk = pid => { for (const c of children.get(pid) ?? []) { if (!mine.includes(c)) { mine.push(c); walk(c); } } };
    for (const seed of [process.pid, ...roots]) walk(seed);
    // POSIX: test children lead their own process groups; group members are
    // descendants even when their parent chain is gone (double fork).
    if (process.platform !== 'win32') {
      const groups = new Set(roots);
      for (const [pid, , pgid] of rows)
        if (pid !== process.pid && groups.has(pgid) && !mine.includes(pid)) mine.push(pid);
    }
    for (const pid of mine) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  } catch (error) {
    console.error('Descendant scan failed: ' + (error?.message ?? error));
    process.exitCode = 1;
    return;
  }
  if (mine.length) {
    try {
      if (process.platform !== 'win32') execFileSync('sleep', ['1'], { timeout: 5000 });
      else execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep 1'], { timeout: 5000, windowsHide: true });
    } catch { /* timing is best-effort */ }
    const alive = mine.filter(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
    if (alive.length) {
      console.error('Detached test descendants survived: ' + alive.join(','));
      process.exitCode = 1;
    }
  }
}

/** @param {(url: string, init?: { headers?: Record<string, string>, signal?: AbortSignal }) => Promise<{ ok: boolean, status: number, json: () => Promise<any> }>} [fetchImpl] */
export async function checkFresh(env, pr, fetchImpl = fetch, { attempts = 3, backoffMs = 2000 } = {}) {
  if (!pr) return;
  // Retry only transient failures (network error, 429, 5xx): one blip must not
  // discard a complete multi-OS qualification. Other 4xx fail immediately, and a
  // superseded PR is never retried.
  let response;
  for (let attempt = 1; ; attempt++) {
    try {
      response = await fetchImpl(env.GITHUB_API_URL + '/repos/' + env.GITHUB_REPOSITORY + '/pulls/' + pr.number,
        { headers: { Authorization: 'Bearer ' + env.GITHUB_TOKEN }, signal: AbortSignal.timeout(15000) });
    } catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise(r => setTimeout(r, backoffMs * attempt));
      continue;
    }
    if (response.ok || attempt >= attempts || !(response.status === 429 || response.status >= 500)) break;
    await new Promise(r => setTimeout(r, backoffMs * attempt));
  }
  if (!response.ok) throw Error('Cannot confirm PR state: HTTP ' + response.status);
  const live = await response.json();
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
  if (action === 'run') return runShard(policy, plan, env);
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
