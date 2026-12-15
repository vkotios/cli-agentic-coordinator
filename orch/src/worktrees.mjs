// Implementation worktrees and the scope command (slice 2).
//
// Destructive git operations happen ONLY on explicit command, ONLY on worktrees and
// branches orch created and recorded, and a worktree with uncommitted changes is
// refused unless --force (lesson 4 of the slice-2 brief).
//
// Files: <state-root>/worktrees/<id>.json   written by `orch worktree create` (create)
//        and `orch worktree remove` (the removal fields)
//        <run dir>/scope.json                 sole writer: `orch scope`
import fs from 'node:fs';
import { readArchived } from './archive.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { OrchError } from './errors.mjs';
import { nowIso, readJson, writeJsonAtomic, readTailLines } from './util.mjs';
import { git, gitOk, splitZ, topLevel, resolveCommit, worktreeList, samePath } from './git.mjs';
import { requireClaim, wpKey } from './claims.mjs';
import { paths, readRun, keeperFacts } from './store.mjs';
import { evaluateScope } from './scope.mjs';
import { beginResource, confirmResource, readResource, withWpOperation, withResourceLock, removeResource, assertPackageOpen } from './resources.mjs';
import { hardenedGitPrefix, hardenedGitEnv } from './foreman/git.mjs';

const wtDir = (cfg) => path.join(cfg.stateRoot, 'worktrees');
const wtFile = (cfg, id) => path.join(wtDir(cfg), `${id}.json`);

export function sliceKey(slice) {
  const s = String(slice ?? '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,59}$/.test(s)) {
    throw new OrchError(`invalid slice id "${s}" (letters, digits, . _ - ; max 60)`, 'bad-slice');
  }
  return s.toLowerCase();
}

export function listWorktreeRecords(cfg) {
  let files;
  try {
    files = fs.readdirSync(wtDir(cfg)).filter((f) => f.endsWith('.json') && !f.startsWith('.'));
  } catch {
    files = [];
  }
  return files
    .sort()
    .map((f) => readJson(path.join(wtDir(cfg), f), null))
    .filter(Boolean);
}

/** The recorded, not-yet-removed worktree whose path is `dir`, if any. */
export function worktreeRecordForDir(cfg, dir) {
  return listWorktreeRecords(cfg).find((r) => !r.removed_at && samePath(r.path, dir)) || null;
}

export async function cmdWorktree(cfg, args, io, opts = {}) {
  const sub = (args._ || [])[0];
  if (sub === 'create') return withWpOperation(cfg, args.wp, () => worktreeCreate(cfg, args, io, opts));
  if (sub === 'list') return worktreeListCmd(cfg, args, io);
  if (sub === 'remove') {
    const id = (args._ || [])[1] || '';
    // The worktree record may not exist (creation interrupted after the resource was
    // confirmed but before the record was written); the resource carries the same wp, so
    // the claim check and the package lock can still be resolved from it.
    const rec = readJson(wtFile(cfg, id), null) ?? readResource(cfg, id);
    return withWpOperation(cfg, rec && rec.wp, () => {
      if (opts.expectedClaimToken !== undefined) {
        if (!rec?.wp) throw new OrchError('expected claim requires a work package', 'claim-changed');
        requireClaim(cfg, rec.wp, args.by, opts.expectedClaimToken);
      }
      if (opts.guard && opts.guard() !== true) throw new OrchError('worktree cleanup identity changed', 'worktree-stale');
      return worktreeRemove(cfg, args, io);
    });
  }
  throw new OrchError('usage: orch worktree create|list|remove ...', 'missing-arg');
}

async function worktreeCreate(cfg, args, io, opts = {}) {
  const repoArg = req(args, 'repo');
  const wp = req(args, 'wp');
  const slice = req(args, 'slice');
  const by = req(args, 'by');
  const wk = wpKey(wp);
  const sk = sliceKey(slice);
  requireClaim(cfg, wp, by, opts.expectedClaimToken);
  assertPackageOpen(cfg, wp, by);

  const repo = path.resolve(repoArg);
  if (!fs.existsSync(repo)) throw new OrchError(`--repo does not exist: ${repo}`, 'bad-repo');
  const topRaw = await topLevel(repo);
  if (!topRaw) throw new OrchError(`--repo is not inside a git work tree: ${repo}`, 'bad-repo');
  const top = path.resolve(topRaw);
  const baseRef = args.base || 'HEAD';
  const baseline = await resolveCommit(top, baseRef);
  if (!baseline) throw new OrchError(`--base ${baseRef} does not resolve to a commit in ${top}`, 'bad-base');

  const branch = `orch/${wk}/${sk}`;
  const wtPath = path.join(top, '.worktrees', `${wk}-${sk}`);
  if (fs.existsSync(wtPath)) throw new OrchError(`refusing: ${wtPath} already exists (orch never reuses or overwrites a path)`, 'path-exists');
  const br = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: top });
  if (br.ok && br.stdout.trim()) throw new OrchError(`refusing: branch ${branch} already exists`, 'branch-exists');

  const exclude = await ensureWorktreesExcluded(top);
  const id = `wt-${wk}-${sk}-${crypto.randomBytes(3).toString('hex')}`;
  // The filter validation runs BEFORE the resource intent is published: a refusal
  // (a filter that cannot be neutralised, or an enumeration that failed) must leave
  // no durable intent behind for recovery to trip over with no worktree to remove.
  // The filter names come from the immutable baseline tree; the clearing/pinning
  // flags override whatever program the repository config names at add time, so there
  // is no check-then-run window.
  const prefix = hardenedGitPrefix(top, baseline);
  if (prefix === null) throw new OrchError(`refused: the filters named in ${baseline} cannot be neutralised for the worktree checkout (requires Git 2.40+ for --source attribute inspection)`, 'worktree-refused');
  const resource = await beginResource(cfg, { id, kind: 'implementation', wp, by, slice, repo: top, root: path.join(top, '.worktrees'), path: wtPath, branch, baseline });
  await withResourceLock(cfg, resource, async () => {
    // Hardened checkout: the repository config is worker-writable, so the worktree add
    // must not run programs it selects (filters, fsmonitor, hooks, diff drivers) or
    // inherit daemon credentials. The -c flags match the canary's worktree add, and the
    // filters the baseline tree names are cleared one by one (hardenedGitPrefix) --
    // clearing a filter leaves the raw bytes in place, so the checkout succeeds with
    // intact content, except canonical git-lfs whose approved commands are pinned so
    // LFS files check out as real content. The environment is the reduced safe env,
    // not the daemon's.
    await gitOk([...prefix, '-c', 'core.autocrlf=false', 'worktree', 'add', '-b', branch, wtPath, baseline], { cwd: top, timeoutMs: 120000, env: hardenedGitEnv() });
    await confirmResource(cfg, resource);
  });
  let real = wtPath;
  try {
    real = fs.realpathSync.native(wtPath);
  } catch {
    /* keep the resolved path */
  }
  const rec = {
    id,
    wp,
    slice,
    by,
    repo: top,
    path: real,
    branch,
    base_ref: baseRef,
    baseline,
    created_at: nowIso(),
    created_by: 'orch worktree create',
    info_exclude: exclude,
  };
  writeJsonAtomic(wtFile(cfg, id), rec);
  emit(args, io, { ...rec, exitCode: undefined }, `worktree ${id}\n  path ${real}\n  branch ${branch}\n  baseline ${baseline} (${baseRef})`);
  return { ...rec, exitCode: 0 };
}

async function worktreeListCmd(cfg, args, io) {
  const rows = [];
  for (const r of listWorktreeRecords(cfg)) {
    const resource = readResource(cfg, r.id);
    const removedAt = resource?.state === 'removed' ? resource.removed_at : r.removed_at;
    const exists = fs.existsSync(r.path);
    let dirty = null;
    if (exists && !removedAt) {
      // The status inspects the worktree: same config isolation as the create
      // checkout, so a filter or fsmonitor the repository config names cannot run
      // while listing. When the enumeration fails the entry is unknown, not wrong.
      const prefix = typeof r.baseline === 'string' && r.baseline ? hardenedGitPrefix(r.repo, r.baseline) : null;
      if (prefix !== null) {
        const st = await git([...prefix, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: r.path, env: hardenedGitEnv() });
        dirty = st.ok ? splitZ(st.stdout).length : null;
      }
    }
    rows.push({ id: r.id, wp: r.wp, slice: r.slice, path: r.path, branch: r.branch, baseline: r.baseline, created_at: r.created_at, removed_at: removedAt || null, cleanup_state: resource?.state || null, exists, dirty_entries: dirty });
  }
  if (args.json) io.log(JSON.stringify({ worktrees: rows }, null, 2));
  else if (!rows.length) io.log('(no recorded worktrees)');
  else {
    for (const r of rows) {
      const state = r.removed_at ? `removed ${r.removed_at}` : r.exists ? `present, ${r.dirty_entries === null ? 'status unknown' : `${r.dirty_entries} uncommitted entr${r.dirty_entries === 1 ? 'y' : 'ies'}`}` : 'MISSING on disk';
      io.log(`${r.id}  ${r.wp}/${r.slice}  ${r.branch}  ${state}\n  ${r.path}`);
    }
  }
  return { worktrees: rows, exitCode: 0 };
}

async function worktreeRemove(cfg, args, io) {
  const id = (args._ || [])[1];
  if (!id) throw new OrchError('usage: orch worktree remove <id> [--force] [--delete-branch]', 'missing-arg');
  if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new OrchError(`invalid worktree id "${id}"`, 'bad-id');
  const file = wtFile(cfg, id);
  let rec = readJson(file, null);
  if (!rec) {
    // No worktree record: creation may have been interrupted after the resource was
    // confirmed but before the record was written. A confirmed implementation resource
    // carries the same identity (wp, slice, repo, path, branch, baseline), so removal
    // proceeds from it and the record is written afterwards as a tombstone, so a repeat
    // remove is idempotent. Anything else is still refused: orch removes only worktrees
    // it created and recorded (or confirmed as a resource).
    const resource = readResource(cfg, id);
    if (!resource || resource.kind !== 'implementation') {
      throw new OrchError(`no orch-recorded worktree ${id}: orch removes only worktrees it created and recorded`, 'not-recorded');
    }
    if (resource.state === 'removed') {
      const tombstone = { id: resource.id, wp: resource.wp, slice: resource.slice, by: resource.by, repo: resource.repo, path: resource.path, branch: resource.branch, base_ref: resource.base_ref ?? 'HEAD', baseline: resource.baseline, created_at: resource.created_at ?? resource.confirmed_at, created_by: 'orch worktree create', removed_at: resource.removed_at ?? nowIso(), removed_by: args.by || null, removed_forced: !!args.force, branch_result: 'kept', path_still_exists: fs.existsSync(resource.path) };
      writeJsonAtomic(file, tombstone);
      const out = { id, remove: 'already-removed', removed_at: tombstone.removed_at };
      emit(args, io, out, `${id} was already removed at ${tombstone.removed_at}`);
      return { ...out, exitCode: 0 };
    }
    rec = { id: resource.id, wp: resource.wp, slice: resource.slice, by: resource.by, repo: resource.repo, path: resource.path, branch: resource.branch, base_ref: resource.base_ref ?? 'HEAD', baseline: resource.baseline, created_at: resource.created_at ?? resource.confirmed_at, created_by: 'orch worktree create' };
  }
  if (rec.removed_at) {
    const out = { id, remove: 'already-removed', removed_at: rec.removed_at };
    emit(args, io, out, `${id} was already removed at ${rec.removed_at}`);
    return { ...out, exitCode: 0 };
  }
  const force = !!args.force;
  const resource = readResource(cfg, id);
  if (!resource) {
    const out = { id, remove: 'refused', reason: 'legacy record has no confirmed resource identity; retained for inspection' };
    emit(args, io, out, out.reason);
    return { ...out, exitCode: 3 };
  }
  return withResourceLock(cfg, resource, async () => {
  const list = await worktreeList(rec.repo);
  if (!list) throw new OrchError(`cannot list worktrees of ${rec.repo}; nothing removed`, 'git-failed');
  const entry = list.find((w) => samePath(w.path, rec.path));
  // Git may already have removed the worktree while a later resource-state write
  // failed, leaving the resource cleanup-pending: the path is gone from the
  // registration and from disk, so let removeResource verify that absence under the
  // resource's identity checks and finish the cleanup, instead of refusing here.
  // A path that still exists but is not registered is still refused: something
  // orch did not record is there, and only an operator should decide about it.
  const alreadyGone = !entry && !fs.existsSync(rec.path);
  if (!entry && !alreadyGone) {
    throw new OrchError(`${rec.path} is not a registered worktree of ${rec.repo} any more; nothing removed (inspect it yourself)`, 'not-registered');
  }
  if (entry && entry.branch && entry.branch !== `refs/heads/${rec.branch}`) {
    throw new OrchError(`${rec.path} is on ${entry.branch}, not the recorded ${rec.branch}; nothing removed`, 'branch-changed');
  }
  let dirty = [];
  if (!alreadyGone) {
    // The status inspects the worktree, so it runs with the same config isolation as
    // the create checkout (hardenedGitPrefix): the repository config is
    // worker-writable and a filter or fsmonitor it names must not run here.
    if (typeof rec.baseline !== 'string' || !rec.baseline) throw new OrchError(`cannot verify ${rec.path} safely: no recorded baseline; refusing to remove what cannot be inspected`, 'git-failed');
    const prefix = hardenedGitPrefix(rec.repo, rec.baseline);
    if (prefix === null) throw new OrchError(`cannot verify ${rec.path} safely: the filter enumeration failed; refusing to remove what cannot be inspected`, 'git-failed');
    const st = await git([...prefix, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: rec.path, env: hardenedGitEnv() });
    if (!st.ok) throw new OrchError(`git status failed in ${rec.path}; refusing to remove what cannot be inspected`, 'git-failed');
    dirty = splitZ(st.stdout);
    if (dirty.length && !force) {
      const out = { id, remove: 'refused', reason: 'uncommitted changes', entries: dirty.slice(0, 50) };
      emit(args, io, out, `remove refused: ${rec.path} has ${dirty.length} uncommitted entr${dirty.length === 1 ? 'y' : 'ies'}:\n  ${dirty.slice(0, 20).join('\n  ')}\nCommit them, or pass --force to discard them.`);
      return { ...out, exitCode: 3 };
    }
  }
  const rm = await removeResource(cfg, resource, { force });
  if (rm.state !== 'removed') {
    const out = { id, remove: 'refused', reason: rm.reason, cleanup: rm };
    emit(args, io, out, `remove refused: ${rm.reason}`);
    return { ...out, exitCode: 3 };
  }
  let branchResult = 'kept';
  if (args['delete-branch']) {
    // -d refuses an unmerged branch; -D only with --force.
    const d = await git(['branch', force ? '-D' : '-d', rec.branch], { cwd: rec.repo });
    branchResult = d.ok ? 'deleted' : `not deleted: ${d.stderr.trim()}`;
  }
  const stillThere = fs.existsSync(rec.path);
  rec.removed_at = nowIso();
  rec.removed_by = args.by || null;
  rec.removed_forced = force;
  rec.discarded_entries = force ? dirty.slice(0, 200) : [];
  rec.branch_result = branchResult;
  rec.path_still_exists = stillThere;
  writeJsonAtomic(file, rec);
  const out = { id, remove: 'removed', forced: force, discarded_entries: rec.discarded_entries.length, branch: rec.branch, branch_result: branchResult, path_still_exists: stillThere };
  emit(args, io, out, `removed ${id} (${rec.path})${force && dirty.length ? ` - ${dirty.length} uncommitted entries DISCARDED (--force)` : ''}; branch ${rec.branch}: ${branchResult}${stillThere ? '\n  WARNING: the directory still exists on disk' : ''}`);
  return { ...out, exitCode: 0 };
  });
}

/**
 * Follow-up 3 (slice-2 smoke): keep `.worktrees/` out of the managed repo's `git status`
 * through `<common git dir>/info/exclude` - the repository-local, UNTRACKED exclude file.
 * Never `.gitignore` (a tracked file). Idempotent: an existing `/.worktrees/` or
 * `.worktrees/` line is left alone; otherwise one line is appended.
 * @returns {Promise<{file:string, action:string}>}
 */
export async function ensureWorktreesExcluded(top) {
  const r = await git(['rev-parse', '--git-common-dir'], { cwd: top });
  if (!r.ok || !r.stdout.trim()) throw new OrchError(`cannot find the git directory of ${top}`, 'git-failed');
  const common = path.resolve(top, r.stdout.trim());
  const file = path.join(common, 'info', 'exclude');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (/** @type {any} */ e) {
    if (!e || e.code !== 'ENOENT') throw e;
  }
  const present = text.split(/\r?\n/).some((l) => ['/.worktrees/', '.worktrees/', '/.worktrees', '.worktrees'].includes(l.trim()));
  if (present) return { file, action: 'already-present' };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sep = text.length && !text.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(file, `${sep}# added by orch worktree create: orch keeps implementation worktrees here\n/.worktrees/\n`);
  return { file, action: 'appended' };
}

/* ------------------------------------------------------------------ scope -- */

export async function cmdScope(cfg, args, io) {
  const id = (args._ || [])[0];
  if (!id) throw new OrchError('usage: orch scope <run-id> [--json]', 'missing-arg');
  const archived = readArchived(cfg, 'run', id);
  if (archived) {
    if (!archived.scope) throw new OrchError('retired run has no preserved scope result', 'record-retired');
    const out = { ...archived.scope, metadata: archived.metadata };
    io.log(args.json ? JSON.stringify(out, null, 2) : `scope ${out.result}: ${id} (preserved)`);
    return { ...out, exitCode: out.result === 'pass' ? 0 : out.result === 'fail' ? 3 : 4 };
  }
  const rec = readRun(cfg, id);
  if (!rec) throw new OrchError(`no such run: ${id}`, 'no-such-run');
  if (!rec.scope) throw new OrchError(`run ${id} has no allowlist/baseline (start it with --wp/--slice and --allow or an ALLOW: block)`, 'no-scope');
  const P = paths(cfg, id);
  const facts = keeperFacts(readTailLines(P.keeper, 32768));
  if (!facts.workerExit && !facts.blocked) {
    throw new OrchError(`run ${id} has not finished (no worker-exit recorded); a scope check now would be premature`, 'run-not-finished');
  }
  const top = fs.existsSync(rec.dir) ? await topLevel(rec.dir) : null;
  const res = await evaluateScope({ top, baseline: rec.scope.baseline, allow: rec.scope.allow, orchWritten: rec.orch_written || [] });
  const out = { run_id: id, wp: rec.wp || null, slice: rec.slice || null, ...res };
  writeJsonAtomic(path.join(P.dir, 'scope.json'), out);
  if (args.json) io.log(JSON.stringify(out, null, 2));
  else {
    io.log(`scope ${out.result}: ${id}  baseline ${out.baseline}`);
    io.log(`  changed ${out.changed.length}, untracked ${out.untracked.length}, allowed ${out.allow.length}${out.exempt.length ? `, orch-written exempt ${out.exempt.length}` : ''}`);
    for (const p of out.offending) io.log(`  NOT ALLOWED: ${p}`);
    for (const e of out.errors) io.log(`  unknown: ${e}`);
  }
  return { ...out, exitCode: out.result === 'pass' ? 0 : out.result === 'fail' ? 3 : 4 };
}

/* ---------------------------------------------------------------- helpers -- */

function req(args, name) {
  const v = args[name];
  if (v === undefined || v === null || v === '' || v === true) throw new OrchError(`--${name} is required\nusage: orch worktree create --repo <path> --wp <WP> --slice <id> --by <holder>`, 'missing-arg');
  return Array.isArray(v) ? v[v.length - 1] : v;
}

function emit(args, io, obj, text) {
  if (args.json) io.log(JSON.stringify(obj, null, 2));
  else io.log(text);
}
