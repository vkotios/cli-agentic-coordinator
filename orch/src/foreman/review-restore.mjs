import fs from 'node:fs';
import { carryReviewTree, reviewTree, openInspection } from './git.mjs';
import { worktreeRecordForDir } from '../worktrees.mjs';
import { readResource } from '../resources.mjs';
import { readClaim } from '../claims.mjs';
import { sameStamp } from '../stamp.mjs';
import path from 'node:path';

// Construct a snapshot from the pre-advice tree plus only separately identified
// defect files from the first post-fix snapshot. No working file is edited here.
export function defectPreservingSnapshot(dir, resource, episode, allowlist, ref) {
  const defectPaths = [...new Set(episode.defectPaths || [])];
  const advicePaths = new Set(episode.improvements.flatMap(i => [i.path, i.reuse].filter(Boolean)));
  const post = episode.history?.[0]?.snapshot;
  if (!defectPaths.length || !post || defectPaths.some(p => advicePaths.has(p) || !allowlist.includes(p) || !p || p.startsWith('/') || p.includes('\\') || p.split('/').some(x => !x || x === '.' || x === '..')) ||
      !/^refs\/orch\/review\/[a-z0-9-]+\/restore-[0-9]+$/.test(ref)) return { ok: false, reason: 'defect and advice paths overlap or are unbound' };
  const inspection = openInspection(dir);
  if ('error' in inspection) return { ok: false, reason: inspection.error };
  try {
    const real = p => { const v = fs.realpathSync.native(p); return process.platform === 'win32' ? v.toLowerCase() : v; };
    const stamp = p => { const s = fs.statSync(p, { bigint: true }); return `${s.dev}:${s.ino}:${s.birthtimeNs}`; };
    if (!resource || resource.state !== 'present' || !resource.confirmed_at || !resource.identity || real(resource.path) !== real(dir) ||
        real(resource.common_dir) !== real(inspection.common) || real(resource.identity.admin_dir) !== real(inspection.admin) ||
        !sameStamp(resource.identity.path, stamp(dir)).ok || !sameStamp(resource.identity.admin, stamp(inspection.admin)).ok ||
        !sameStamp(resource.common_identity, stamp(inspection.common)).ok) throw new Error('restore resource identity unavailable');
    const env = { GIT_INDEX_FILE: path.join(inspection.root, 'index'), GIT_OBJECT_DIRECTORY: path.join(resource.common_dir, 'objects') };
    const run = args => { const r = inspection.run(args, { env }); if (r.status !== 0 || r.error) throw new Error(r.stderr || r.error?.message || 'git failed'); return r.stdout; };
    for (const [snapshot, tree] of [[episode.snapshot, episode.tree], [post, episode.history[0].tree]]) {
      const commit = run(['cat-file', '-p', snapshot]).split('\n');
      if (commit[0] !== `tree ${tree}` || commit[1] !== `parent ${episode.baseline}` || commit[2]?.startsWith('parent ')) throw new Error('source snapshot identity changed');
    }
    // The defect fix may have touched secondary files beyond the finding-named paths.
    // Preserve every allowlisted file the advice implementation changed that is not an
    // advice path; advice-owned changed paths revert with the advice, and a changed
    // path outside the allowlist cannot be preserved safely, so fail closed on those.
    const changed = run(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', episode.snapshot, post]).split('\0').filter(Boolean);
    const invalidPath = p => !p || !allowlist.includes(p) || p.startsWith('/') || p.includes('\\') || p.split('/').some(x => !x || x === '.' || x === '..');
    const secondary = changed.filter(p => !advicePaths.has(p));
    if (secondary.some(invalidPath)) throw new Error('defect and advice paths overlap or are unbound');
    const preserved = [...new Set([...defectPaths, ...secondary])];
    run(['read-tree', episode.snapshot]);
    for (const file of preserved) {
      const entry = run(['ls-tree', '-z', post, '--', `:(literal)${file}`]);
      if (!entry) { run(['update-index', '--force-remove', '--', file]); continue; }
      const match = /^(100644|100755|120000) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\t([^\0]+)\0$/.exec(entry);
      if (!match || match[3] !== file) throw new Error('unsupported defect file');
      run(['update-index', '--add', '--cacheinfo', match[1], match[2], file]);
    }
    const tree = run(['write-tree']).trim();
    const identity = { ...env, GIT_AUTHOR_NAME: 'Orch Foreman', GIT_AUTHOR_EMAIL: 'foreman@orch.invalid', GIT_COMMITTER_NAME: 'Orch Foreman', GIT_COMMITTER_EMAIL: 'foreman@orch.invalid' };
    const commit = inspection.run(['commit-tree', tree, '-p', episode.baseline, '-m', 'Foreman defect-preserving advice restore'], { env: identity });
    if (commit.status !== 0 || commit.error) throw new Error('restore commit failed');
    const snapshot = commit.stdout.trim();
    const refs = path.join(inspection.root, 'git', 'refs'); fs.rmSync(refs, { recursive: true });
    fs.symlinkSync(path.join(resource.common_dir, 'refs'), refs, process.platform === 'win32' ? 'junction' : 'dir');
    run(['update-ref', ref, snapshot]);
    return { ok: true, snapshot, tree, baseline: episode.baseline };
  } catch (error) { return { ok: false, reason: String(error.message || error) }; }
  finally { inspection.close(); }
}

/** Verify the registered resource again before accepting the restored tree. */
export function verifyRestoredSnapshot(cfg, restored, allowlist) {
  try {
    const registration = worktreeRecordForDir(cfg, restored.path);
    const resource = registration && readResource(cfg, registration.id);
    if (!resource || registration.id !== restored.resourceId || resource.state !== 'present' || resource.claim_token !== restored.claimToken) return false;
    const inspection = openInspection(restored.path);
    if (!inspection.ok) return false;
    try {
      const real = p => { const v = fs.realpathSync.native(p); return process.platform === 'win32' ? v.toLowerCase() : v; };
      const stamp = p => { const s = fs.statSync(p, { bigint: true }); return `${s.dev}:${s.ino}:${s.birthtimeNs}`; };
      if (!resource.confirmed_at || !resource.identity || real(restored.path) !== real(resource.path) || real(inspection.admin) !== real(resource.identity.admin_dir) ||
          real(inspection.common) !== real(resource.common_dir) || !sameStamp(resource.identity.path, stamp(restored.path)).ok ||
          !sameStamp(resource.identity.admin, stamp(inspection.admin)).ok || !sameStamp(resource.common_identity, stamp(resource.common_dir)).ok) return false;
    } finally { inspection.close(); }
    const tree = reviewTree(restored.path, restored.baseline, [], null, allowlist, undefined, null, true);
    return tree.ok && tree.tree === restored.tree;
  } catch { return false; }
}

/** Restore a specific pre-advice snapshot in a newly registered worktree.
 * The caller owns the durable intent and must not publish this as the accepted
 * resource until the returned identity is committed with the item transition.
 */
export async function restoreAdviceSnapshot(d, { item, run, review, episode, settings }) {
  const valid = () => {
    const current = d.store.currentRun(item.id), row = d.store.boundReview(item.id, review);
    const claim = readClaim(d.cfg, item.wp || item.id);
    return row && current?.id === run.id && current.run_id === run.run_id && row.claim_token === review.claim_token &&
      claim.state === 'ok' && claim.value.by === settings.actor && claim.value.token === review.claim_token;
  };
  if (!valid() || !episode || episode.baseline !== review.baseline || !episode.snapshot || !episode.tree) return { ok: false, reason: 'stale restore identity' };
  const project = d.store.getProject(item.project);
  const created = await d.call(['worktree', 'create', '--repo', project.repo, '--wp', item.wp || item.id,
    '--slice', `restore-${review.id}`, '--by', settings.actor, '--base', episode.baseline], { expectedClaimToken: review.claim_token });
  if (!created.ok || !created.out?.path || !created.out?.id) return { ok: false, reason: 'restore worktree creation failed' };
  const path = created.out.path;
  if (!valid()) return { ok: false, reason: 'restore identity changed', path };
  const registration = worktreeRecordForDir(d.cfg, path);
  const resource = registration && readResource(d.cfg, registration.id);
  if (!registration || registration.id !== created.out.id || resource?.claim_token !== review.claim_token) return { ok: false, reason: 'restore resource identity changed', path };
  /** @type {any} */
  let target = { baseline: episode.baseline, snapshot: episode.snapshot, tree: episode.tree };
  if (episode.defectPaths?.length) {
    target = defectPreservingSnapshot(path, resource, episode, item.spec.allowlist, `refs/orch/review/${item.id}/restore-${review.id}`);
    if (!target.ok) return { ok: false, reason: `defect-preserving restore failed: ${target.reason}`, path };
  }
  const carried = carryReviewTree(path, target.baseline, target.snapshot, target.tree, item.spec.allowlist, resource);
  if (!carried.ok) return { ok: false, reason: `restore carry failed: ${carried.error}`, path };
  const check = reviewTree(path, episode.baseline, [], null, item.spec.allowlist, undefined, null, true);
  if (!check.ok || check.tree !== target.tree || !valid()) return { ok: false, reason: 'restored tree verification failed or identity changed', path };
  return { ok: true, path, resourceId: registration.id, baseline: target.baseline, snapshot: target.snapshot, tree: target.tree,
    runId: run.id, run: run.run_id, reviewId: review.id, claimToken: review.claim_token };
}
