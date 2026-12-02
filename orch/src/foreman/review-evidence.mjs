import { openInspection } from './git.mjs';
import { normalizeRepoPath } from '../scope.mjs';

const oid = (s) => typeof s === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
const MAX_BLOB = 1024 * 1024;
const MAX_CITATIONS = 128;
const data = (e) => { if (e.data && typeof e.data === 'object') return e.data; try { return JSON.parse(e.data_json || '{}'); } catch { return {}; } };

// Match the parser's last-fence rule. Only rubric reasons can be file evidence.
function citations(message, nonce) {
  if (typeof message !== 'string' || message.length > 1024 * 1024) return [];
  const openings = [...message.matchAll(/^[ \t]*```orch-review[^\r\n]*\r?$/gm)];
  const last = openings.at(-1);
  if (!last || !/^[ \t]*```orch-review[ \t]*\r?$/.test(last[0])) return [];
  const start = last.index + last[0].length;
  const close = /^\s*```[^\S\r\n]*\r?$/m.exec(message.slice(start));
  if (!close) return [];
  try {
    const report = JSON.parse(message.slice(start, start + close.index));
    if (!report || report.nonce !== nonce || !Array.isArray(report.rubrics)) return [];
    return report.rubrics.filter((r) => r?.met === 'met' && typeof r.reason === 'string')
      .map((r) => r.reason).filter((s) => !/^check\s*[:#]\s*(\S+)$/i.test(s.trim()) &&
        !/^(.+?)\s+(?:exit(?:\s+code)?|exited)\s*[:=]?\s*0$/i.test(s.trim()))
      .map((s) => /^(.+):(\d+)$/.exec(s)).filter(Boolean).map((m) => m[1]).slice(0, MAX_CITATIONS);
  } catch { return []; }
}

// Never trim a citation into another file. Git receives a literal pathspec, not a revision:path expression.
function literalPath(p) {
  if (!p || p !== p.trim() || /[\x00-\x1f:]/.test(p)) return null;
  const raw = p.replace(/\\/g, '/');
  if (raw.startsWith('/') || raw.split('/').some((part) => part.trim() === '..' || part.trim().toLowerCase() === '.git')) return null;
  let name = raw.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  while (name.startsWith('./')) name = name.slice(2);
  return name && name !== '.' ? name : null;
}

/** Collect parser evidence from a current recorded run and immutable snapshot.
 * Events are decoded Store.events() rows or raw SQL rows. usable must be checked before grading.
 * @param {{item:any, run:any, review:any, events:any[], message:string, ignoreCase:boolean}} input
 */
export function collectReviewEvidence({ item, run, review, events, message, ignoreCase }) {
  const out = { usable: false, changedPaths: [], successfulCheckIds: [], acceptanceResults: [], verifiedFiles: [], unknown: [] };
  const unknown = (s) => out.unknown.push(s);
  const unusable = (s) => { unknown(s); out.changedPaths = []; out.successfulCheckIds = []; out.acceptanceResults = []; out.verifiedFiles = []; return out; };
  if (!item || !run || !review || !Array.isArray(events) || typeof ignoreCase !== 'boolean' ||
      item.state !== 'reviewing' || !['running', 'preparing'].includes(review.state) ||
      typeof review.review_id !== 'string' || !review.review_id.trim() ||
      item.id !== run.item || item.id !== review.item || item.attempt !== run.attempt ||
      item.attempt !== review.attempt || (item.run_id != null && item.run_id !== run.run_id) || review.run_id !== run.run_id ||
      !run.run_id || review.run_row_id !== run.id || !run.worktree || !Number.isInteger(review.round) || review.round < 1 ||
      typeof review.nonce !== 'string' || !review.nonce || ![review.snapshot, review.snapshot_tree, review.baseline].every(oid)) {
    return unusable('current run or snapshot identity');
  }
  const ordered = events.filter((e) => e.item === item.id && Number.isSafeInteger(e.seq)).sort((a, b) => a.seq - b.seq);
  const launch = ordered.filter((e) => e.kind === 'launched').at(-1);
  const queue = ordered.filter((e) => e.kind === 'item-reviewing').at(-1);
  if (!launch || launch.run !== run.run_id || data(launch).attempt !== run.attempt || !queue || queue.seq <= launch.seq ||
      (queue.run != null && queue.run !== run.run_id)) return unusable('recorded snapshot');
  const q = data(queue);
  if (q.attempt !== review.attempt || q.round !== review.round || q.nonce !== review.nonce ||
      q.snapshot_sha !== review.snapshot || q.snapshot_tree !== review.snapshot_tree) return unusable('recorded snapshot');
  const attempts = ordered.filter((e) => e.kind === 'acceptance' && e.run === run.run_id && e.seq > launch.seq && e.seq < queue.seq);
  const results = attempts.length === 1 ? data(attempts[0]).results : null;
  const checks = item.spec?.acceptance;
  if (!Array.isArray(results) || !Array.isArray(checks)) unknown('acceptance results');
  else {
    for (let i = 0; i < checks.length; i++) {
      const check = checks[i];
      const matches = results.filter((r) => r?.index === i + 1);
      const r = matches.length === 1 ? matches[0] : null;
      if (!r || !check || r.kind !== check.kind) { unknown(`acceptance check ${i + 1}`); continue; }
      if (['command', 'validator'].includes(check.kind) && r.status === 'pass' && r.exit_code === 0 &&
          Array.isArray(check.argv) && check.argv.length && check.argv.every((a) => typeof a === 'string' && a.trim())) {
        out.successfulCheckIds.push(String(i + 1));
        out.acceptanceResults.push({ index: i + 1, kind: check.kind, status: 'pass', exit_code: 0, argv: [...check.argv] });
      } else if (['command', 'validator'].includes(check.kind) && ['fail', 'timeout', 'error'].includes(r.status)) {
        out.acceptanceResults.push({ index: i + 1, kind: check.kind, status: r.status, exit_code: r.exit_code ?? null, argv: [...check.argv] });
      } else if (check.kind !== 'rubric') unknown(`acceptance check ${i + 1}`);
    }
  }
  const inspection = openInspection(run.worktree);
  if (!inspection.ok) return unusable('git inspection');
  try {
    const runGit = (args, maxBuffer = 4 * 1024 * 1024) => inspection.run(args, { maxBuffer, timeout: 20000 });
    const commit = runGit(['rev-parse', '--verify', `${review.snapshot}^{commit}`]);
    const tree = runGit(['rev-parse', '--verify', `${review.snapshot}^{tree}`]);
    const baseline = runGit(['rev-parse', '--verify', `${review.baseline}^{commit}`]);
    if (commit.status !== 0 || commit.stdout.trim() !== review.snapshot || tree.status !== 0 ||
        tree.stdout.trim() !== review.snapshot_tree || baseline.status !== 0 || baseline.stdout.trim() !== review.baseline) {
      return unusable('snapshot objects');
    }
    const diff = runGit(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', review.baseline, review.snapshot, '--']);
    if (diff.status !== 0 || (diff.stdout && !diff.stdout.endsWith('\0'))) return unusable('changed paths');
    out.changedPaths = [...new Set(diff.stdout.split('\0').filter(Boolean).map((p) => normalizeRepoPath(p, ignoreCase)))];
    if (out.changedPaths.some((p) => !p)) return unusable('changed paths');
    const seen = new Set();
    for (const cited of citations(message, review.nonce)) {
      const name = literalPath(cited);
      if (!name) { unknown(`file citation: ${cited}`); continue; }
      if (seen.has(name)) continue;
      seen.add(name);
      const entry = runGit(['ls-tree', '-z', '--full-tree', review.snapshot_tree, '--', `:(literal)${name}`]);
      const match = entry.status === 0 && /^(100644|100755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\t([^\0]+)\0$/.exec(entry.stdout);
      if (!match || match[3] !== name) { unknown(`file citation: ${cited}`); continue; }
      const size = runGit(['cat-file', '-s', match[2]]);
      const n = Number(size.stdout.trim());
      if (size.status !== 0 || !Number.isSafeInteger(n) || n < 0 || n > MAX_BLOB) { unknown(`file citation: ${cited}`); continue; }
      const blob = runGit(['cat-file', 'blob', match[2]], MAX_BLOB + 1024);
      // spawnSync decodes as UTF-8; replacement characters indicate unreadable text.
      if (blob.status !== 0 || blob.stdout.includes('\0') || blob.stdout.includes('\ufffd') || Buffer.byteLength(blob.stdout) !== n) {
        unknown(`file citation: ${cited}`); continue;
      }
      const lineCount = blob.stdout.length ? (blob.stdout.match(/\n/g) || []).length + (blob.stdout.endsWith('\n') ? 0 : 1) : 0;
      out.verifiedFiles.push({ path: name, lineCount });
    }
  } finally { inspection.close(); }
  out.usable = true;
  return out;
}
