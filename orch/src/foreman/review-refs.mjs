import fs from 'node:fs';
import path from 'node:path';
import { openInspection } from './git.mjs';

/** Best-effort deletion of only recorded item refs still pointing at recorded commits. */
export function cleanupReviewRefs(store, id) {
  const item = store.getItem(id), repo = item && store.getProject(item.project)?.repo;
  if (!repo || !/^[a-z0-9][a-z0-9-]*-\d{4,}$/.test(id)) return { removed: 0, retained: 0 };
  const candidates = new Map();
  const add = (ref, sha) => {
    if (!/^refs\/orch\/review\/[a-z0-9-]+\/(?:a\d+|restore-\d+)$/.test(ref) || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha || '')) return;
    if (!candidates.has(ref)) candidates.set(ref, new Set());
    candidates.get(ref).add(sha);
  };
  for (const row of store.q('SELECT id, attempt, snapshot FROM reviews WHERE item = ?').all(id)) {
    add(`refs/orch/review/${id}/a${row.attempt}`, row.snapshot);
    try { const restore = JSON.parse(store.kvGet(`advice-restore:${row.id}`) || 'null'); if (restore?.state === 'complete') add(`refs/orch/review/${id}/restore-${row.id}`, restore.snapshot); } catch { /* retain */ }
  }
  for (const run of store.runsFor(id)) {
    try { const saved = JSON.parse(store.kvGet(`acceptance-run:${run.id}`) || 'null'); if (saved?.state === 'complete') add(`refs/orch/review/${id}/a${run.attempt}`, saved.snapshot?.sha); } catch { /* retain */ }
  }
  for (const e of store.events({ item: id, limit: 10000 })) if (e.data?.snapshot_sha) {
    const run = store.runsFor(id).find(r => r.run_id === (e.data.run || e.run));
    if (run) add(`refs/orch/review/${id}/a${run.attempt}`, e.data.snapshot_sha);
  }
  const inspection = openInspection(repo);
  if (!inspection.ok) return { removed: 0, retained: candidates.size };
  let removed = 0, retained = 0;
  try {
    const refs = path.join(inspection.root, 'git', 'refs'); fs.rmSync(refs, { recursive: true });
    fs.symlinkSync(path.join(inspection.common, 'refs'), refs, process.platform === 'win32' ? 'junction' : 'dir');
    for (const [ref, expected] of candidates) {
      const actual = inspection.run(['rev-parse', '--verify', ref]);
      if (actual.status !== 0) continue;
      const sha = actual.stdout.trim();
      if (!expected.has(sha)) { retained++; continue; }
      const deleted = inspection.run(['update-ref', '-d', ref, sha]);
      if (deleted.status === 0) removed++; else retained++;
    }
  } catch { retained += candidates.size - removed; }
  finally { inspection.close(); }
  return { removed, retained };
}
