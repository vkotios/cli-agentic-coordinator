import { normalizeRepoPath } from '../scope.mjs';

// The defect categories adapt loopkit's adversarial-verify list, MIT,
// Copyright (c) 2026 Archive228; see orch/THIRD_PARTY.md.
export const DEFECT_CATEGORIES = Object.freeze([
  'relaxed tests', 'swallowed errors', 'fake renames', 'stub returns', 'comment-as-fix',
  'happy-path only', 'scope creep', 'invented API', 'silent decision', 'pass-by-mock', 'off-spec done',
]);
const improvements = ['simplify', 'refactor', 'reuse', 'optimise', 'clarity'];
const nonempty = (s) => typeof s === 'string' && !!s.trim();
const textArray = (a) => Array.isArray(a) && a.every(nonempty);
const repoPath = (p) => {
  if (!nonempty(p) || /[\x00-\x1f:]/.test(p)) return false;
  const raw = p.trim().replace(/\\/g, '/');
  if (/^(?:[a-z]:|\/)/i.test(raw) || raw.split('/').some((part) =>
    part.trim() === '..' || part.trim().toLowerCase() === '.git')) return false;
  const normalized = normalizeRepoPath(raw, false);
  return !!normalized && normalized !== '.' && !/^(?:[a-z]:|\/)/i.test(normalized);
};
const normalText = (s) => s.replace(/\s+/g, ' ').trim();
const evidence = (s, context) => {
  const value = s.trim();
  const check = /^check\s*[:#]\s*(\S+)$/i.exec(value);
  if (check) return (context.successfulCheckIds || []).includes(check[1]);
  const command = /^(.+?)\s+(?:exit(?:\s+code)?|exited)\s*[:=]?\s*0$/i.exec(value);
  if (command) {
    const cited = command[1].trim();
    return (context.acceptanceResults || []).some((r) => ['command', 'validator'].includes(r.kind) && r.status === 'pass' && r.exit_code === 0 &&
      Array.isArray(r.argv) && r.argv.join(' ') === cited);
  }
  const path = /^(.+):(\d+)$/.exec(value);
  if (path) {
    const line = Number(path[2]);
    if (s !== value || path[1] !== path[1].trim() ||
        !Number.isSafeInteger(line) || line < 1 || !repoPath(path[1])) return false;
    const name = normalizeRepoPath(path[1], context.ignoreCase);
    const matches = (context.verifiedFiles || []).filter((f) =>
      f.path === f.path.trim() && normalizeRepoPath(f.path, context.ignoreCase) === name);
    return matches.length === 1 && line <= matches[0].lineCount;
  }
  return false;
};

/** Parse a reviewer message against caller-supplied, trusted snapshot context.
 * @param {string} message
 * @param {{nonce:string, changedPaths:string[], allowlist:string[], handoff:string, rubricCount:number, ignoreCase:boolean, successfulCheckIds?:string[], acceptanceResults?:Array<{kind:string, status:string, exit_code?:number|null, argv?:string[]}>, verifiedFiles?:Array<{path:string, lineCount:number}>}} context
 */
export function parseReviewReport(message, context) {
  if (!context || !nonempty(context.nonce) || !Array.isArray(context.changedPaths) ||
      !context.changedPaths.every(repoPath) || !Array.isArray(context.allowlist) ||
      !context.allowlist.every(repoPath) || typeof context.handoff !== 'string' ||
      !Number.isSafeInteger(context.rubricCount) || context.rubricCount < 0 ||
      typeof context.ignoreCase !== 'boolean' ||
      (context.successfulCheckIds !== undefined && !textArray(context.successfulCheckIds)) ||
      (context.verifiedFiles !== undefined && (!Array.isArray(context.verifiedFiles) ||
        !context.verifiedFiles.every((f) => f && repoPath(f.path) && Number.isSafeInteger(f.lineCount) && f.lineCount >= 0))) ||
      (context.acceptanceResults !== undefined && (!Array.isArray(context.acceptanceResults) ||
        !context.acceptanceResults.every((r) => r && typeof r.kind === 'string' && typeof r.status === 'string' &&
          (r.argv === undefined || textArray(r.argv)))))) throw new Error('Invalid trusted review context');
  const fail = (reason) => ({ verdict: 'unparseable', reason });
  if (typeof message !== 'string') return fail('Review message must be text');
  // Find the last opening fence first, so a malformed final block cannot fall back to an earlier one.
  const openings = [...message.matchAll(/^[ \t]*```orch-review[^\r\n]*\r?$/gm)];
  if (!openings.length) return fail('Missing orch-review block');
  if (!/^[ \t]*```orch-review[ \t]*\r?$/.test(openings[openings.length - 1][0])) return fail('Invalid review fence');
  const start = openings[openings.length - 1].index + openings[openings.length - 1][0].length;
  const close = /^\s*```[^\S\r\n]*\r?$/m.exec(message.slice(start));
  if (!close) return fail('Unclosed orch-review block');
  let report;
  try { report = JSON.parse(message.slice(start, start + close.index)); } catch { return fail('Invalid review JSON'); }
  if (!report || typeof report !== 'object' || Array.isArray(report) || report.nonce !== context.nonce ||
      !Array.isArray(report.findings) || !Array.isArray(report.rubrics) ||
      !textArray(report.coverage) || !textArray(report.limitations)) return fail('Invalid review envelope');
  const norm = (p) => normalizeRepoPath(p.trim(), context.ignoreCase);
  const changed = new Set(context.changedPaths.map(norm));
  const allowed = new Set(context.allowlist.map(norm));
  const contract = normalText(context.handoff);
  const ids = new Set();
  const blocking = [], advice = [], followups = [], needsValidation = [];
  for (const f of report.findings) {
    if (!f || typeof f !== 'object' || Array.isArray(f) || !nonempty(f.id) || ids.has(f.id) ||
        !['defect', 'improvement'].includes(f.kind) || typeof f.severity !== 'string' ||
        !['high', 'medium', 'low'].includes(f.severity.toLowerCase()) || typeof f.in_scope !== 'boolean' ||
        !repoPath(f.path) || !(f.line === null || (Number.isSafeInteger(f.line) && f.line >= 1)) ||
        !nonempty(f.claim) || !nonempty(f.evidence) || !nonempty(f.expected) ||
        !(f.spec_ref === null || typeof f.spec_ref === 'string')) return { ...fail('Invalid finding'), repairFields: [nonempty(f?.id) ? `finding:${f.id}` : 'finding fields'] };
    ids.add(f.id);
    const severity = f.severity.toLowerCase();
    if (f.kind === 'defect' && (!DEFECT_CATEGORIES.includes(f.category) ||
        (severity === 'high' && !nonempty(f.failure_scenario)))) return fail('Invalid defect');
    if (f.kind === 'improvement' && (!improvements.includes(f.category) || !nonempty(f.better_way) ||
        !nonempty(f.benefit) || !(f.reuse === null || repoPath(f.reuse)) ||
        (f.category === 'reuse' && !repoPath(f.reuse)))) return fail('Invalid improvement');
    const onChange = changed.has(norm(f.path));
    const ref = typeof f.spec_ref === 'string' ? normalText(f.spec_ref) : '';
    const specGrounded = ref.replace(/\s/g, '').length >= 12 && contract.includes(ref);
    if (f.line === null && !specGrounded) return fail('Invalid finding');
    const grounded = onChange || specGrounded;
    if (!f.in_scope || severity === 'low') followups.push(f);
    else if (f.kind === 'improvement') (onChange && allowed.has(norm(f.path)) ? advice : followups).push(f);
    else if (severity === 'high' && !onChange) needsValidation.push(f);
    else (grounded ? blocking : followups).push(f);
  }
  const rubricIds = new Set();
  for (const r of report.rubrics) {
    if (!r || typeof r !== 'object' || !Number.isSafeInteger(r.index) || r.index < 0 ||
        r.index >= context.rubricCount || rubricIds.has(r.index) ||
        !['met', 'unmet', 'insufficient-evidence'].includes(r.met) || !nonempty(r.reason) ||
        (r.met === 'met' && !evidence(r.reason, context))) return { ...fail('Invalid rubric'), repairFields: [Number.isSafeInteger(r?.index) && r.index >= 0 && r.index < context.rubricCount ? `rubric:${r.index}` : 'rubric index and fields'] };
    rubricIds.add(r.index);
  }
  if (rubricIds.size !== context.rubricCount) return { ...fail('Missing rubric'), repairFields: Array.from({ length: context.rubricCount }, (_, i) => i).filter(i => !rubricIds.has(i)).map(i => `rubric:${i}`) };
  const failedRubrics = report.rubrics.filter((r) => r.met !== 'met');
  const verdict = blocking.length || needsValidation.length || failedRubrics.length ? 'changes-required' : advice.length ? 'advised' : 'pass';
  if (verdict !== 'changes-required' && !report.coverage.length) return fail('Proceeding requires coverage');
  if (report.verdict !== undefined && report.verdict !== verdict) return fail('Contradictory verdict');
  return { verdict, blocking, advice, followups, needsValidation, failedRubrics,
    coverage: report.coverage, limitations: report.limitations, rubrics: report.rubrics };
}
