import { modelIdentity } from '../models.mjs';
import { gitSafe } from './git.mjs';

/** Build trusted before/after facts from the recorded snapshots. */
export function adviceFacts({ repo, episode, assessment }) {
  const pre = assessment?.stage === 'followup' ? episode?.lastPost : episode;
  if (!episode || !assessment || assessment.pre?.snapshot !== pre?.snapshot || assessment.pre?.tree !== pre?.tree ||
      assessment.post?.baseline !== episode.baseline || !Array.isArray(episode.improvements) ||
      !Array.isArray(assessment.pre?.acceptance) || !Array.isArray(assessment.post?.acceptance)) return null;
  for (const side of [assessment.pre, assessment.post]) {
    if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(side.snapshot) || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(side.tree)) return null;
    const tree = gitSafe(repo, ['rev-parse', '--verify', `${side.snapshot}^{tree}`]);
    if (tree.status !== 0 || tree.stdout.trim() !== side.tree) return null;
  }
  const diff = gitSafe(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--numstat', '-z', assessment.pre.snapshot, assessment.post.snapshot, '--'], { maxBuffer: 1024 * 1024, timeout: 15000 });
  const text = gitSafe(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', assessment.pre.snapshot, assessment.post.snapshot, '--'], { maxBuffer: 256 * 1024, timeout: 15000 });
  if (diff.status !== 0 || diff.error || text.status !== 0 || text.error) return null;
  const changed = [];
  for (const entry of diff.stdout.split('\0').filter(Boolean)) {
    const m = /^(\d+|-)\t(\d+|-)\t([^\t]+)$/.exec(entry);
    if (!m || m[1] === '-' || m[2] === '-') return null;
    changed.push({ path: m[3], added: Number(m[1]), removed: Number(m[2]) });
  }
  const regression = assessment.pre.acceptance.some(pre => pre.status === 'pass' && assessment.post.acceptance.some(post => post.index === pre.index && post.status !== 'pass'));
  const named = new Set(episode.improvements.flatMap(i => [i.path, i.reuse].filter(Boolean)));
  const outOfScope = changed.some(c => !named.has(c.path));
  const defects = new Set((episode.defectPaths || []));
  const responses = assessment.responses?.responses;
  if (!responses) return null;
  const selected = assessment.improvementIds ? episode.improvements.filter(i => assessment.improvementIds.includes(i.id)) : episode.improvements;
  if (!selected.length || (assessment.improvementIds && selected.length !== assessment.improvementIds.length)) return null;
  const improvements = selected.map(i => {
    const response = responses[i.id];
    if (!response) return null;
    const applies = response.status === 'APPLIED';
    const paths = [i.path, i.reuse].filter(Boolean);
    return { id: i.id, kind: i.category, advisorModel: episode.advisor.model,
      signals: { regression: applies && regression, revisionJustified: false, outOfScope: applies && outOfScope,
        grew: applies && changed.some(c => paths.includes(c.path) && c.added > c.removed),
        overlapsDefectFix: applies && paths.some(p => defects.has(p)) } };
  });
  if (improvements.some(i => !i)) return null;
  return { diff: text.stdout, changed, improvements, responses: selected.map(i => ({ id: i.id, ...responses[i.id] })) };
}

/**
 * Decide advice dispositions from caller-verified evidence; performs no repository I/O.
 * Each expected item has id, kind, advisorModel and trusted signals. Signals are
 * explicit booleans: regression, revisionJustified, outOfScope, grew and
 * overlapsDefectFix. Assessments supply id, verdict, reason, evidence and, for
 * a kept growing simplify/refactor, growthJustification. Responses supply id and
 * status. Model identities must be observed identities supplied by the caller.
 *
 * @param {{reviewerModel: string, implementerModel: string, improvements: any[], responses: any[], assessments: any[]}} input
 */
export function decideAdvice(input) {
  const invalid = () => { throw new Error('Invalid or contradictory advice assessment'); };
  const nonempty = (v) => typeof v === 'string' && v.trim().length > 0;
  const model = (v) => nonempty(v) ? modelIdentity(v) : null;
  if (!input || !model(input.reviewerModel) || !model(input.implementerModel) ||
      model(input.reviewerModel) === model(input.implementerModel) ||
      !Array.isArray(input.improvements) || !input.improvements.length ||
      !Array.isArray(input.responses) || !Array.isArray(input.assessments)) return invalid();
  const indexed = (rows) => {
    const map = new Map();
    for (const row of rows) {
      if (!row || !nonempty(row.id) || map.has(row.id)) return invalid();
      map.set(row.id, row);
    }
    return map;
  };
  const expected = indexed(input.improvements), responses = indexed(input.responses), assessments = indexed(input.assessments);
  if (responses.size !== expected.size || assessments.size !== expected.size ||
      [...expected.keys()].some((id) => !responses.has(id) || !assessments.has(id))) return invalid();

  const result = { actionable: [], retained: [], rejected: [] };
  for (const [id, improvement] of expected) {
    const response = responses.get(id), assessment = assessments.get(id), signals = improvement.signals;
    if (!model(improvement.advisorModel) || model(improvement.advisorModel) === model(input.reviewerModel) ||
        !['simplify', 'refactor', 'reuse', 'optimise', 'clarity'].includes(improvement.kind) ||
        !signals || ['regression', 'revisionJustified', 'outOfScope', 'grew', 'overlapsDefectFix']
          .some((key) => typeof signals[key] !== 'boolean') ||
        !nonempty(response.detail) || !nonempty(assessment.reason) || !nonempty(assessment.evidence)) return invalid();
    const legal = response.status === 'DECLINED' ? ['decline-accepted', 'reissue', 'escalate'] :
      response.status === 'APPLIED' ? ['kept', 'revise', 'revert'] : [];
    if (!legal.includes(assessment.verdict)) return invalid();
    if (response.status === 'DECLINED' && Object.values(signals).some(Boolean)) return invalid();

    let verdict = assessment.verdict;
    const growthSignal = signals.grew && ['simplify', 'refactor'].includes(improvement.kind);
    if (response.status === 'APPLIED') {
      if (signals.outOfScope) verdict = 'revise';
      else if (signals.regression && verdict !== 'revert') verdict = signals.revisionJustified || (assessment.verdict === 'revise' && nonempty(assessment.evidence)) ? 'revise' : 'revert';
      else if (verdict === 'kept' && growthSignal && !nonempty(assessment.growthJustification)) verdict = 'revise';
      // A shared file must be repaired without discarding the defect fix.
    }
    const undoOnlyImprovement = verdict === 'revert' && signals.overlapsDefectFix;
    if (undoOnlyImprovement) verdict = 'revise';
    const outcome = { id, verdict, assessedVerdict: assessment.verdict, reason: assessment.reason,
      evidence: assessment.evidence, growthSignal, undoOnlyImprovement };
    if (verdict === 'kept') result.retained.push(outcome);
    else if (verdict === 'decline-accepted' || verdict === 'revert') result.rejected.push(outcome);
    else result.actionable.push(outcome);
  }
  return result;
}

/** Parse the final assessment block and apply caller-verified signals.  The
 * caller must bind the report to its review receipt, claim and snapshot before
 * using the decision; reviewer text is never a source of trusted signals.
 * @param {string} message
 * @param {{nonce:string, reviewerModel:string, implementerModel:string, improvements:any[], responses:any[]}} context
 */
export function parseAdviceAssessment(message, context) {
  const fail = () => ({ status: 'invalid', decision: null });
  if (typeof message !== 'string' || message.length > 1024 * 1024 ||
      typeof context?.nonce !== 'string' || !context.nonce) return fail();
  const openings = [...message.matchAll(/^[ \t]*```orch-assessment[^\r\n]*\r?$/gm)];
  const last = openings.at(-1);
  if (!last || !/^[ \t]*```orch-assessment[ \t]*\r?$/.test(last[0])) return fail();
  const start = last.index + last[0].length;
  const close = /^\s*```[^\S\r\n]*\r?$/m.exec(message.slice(start));
  if (!close || message.slice(start + close.index + close[0].length).trim()) return fail();
  let report;
  try { report = JSON.parse(message.slice(start, start + close.index)); } catch { return fail(); }
  if (!report || Array.isArray(report) || report.nonce !== context.nonce || !Array.isArray(report.assessments)) return fail();
  try {
    const decision = decideAdvice({ ...context, assessments: report.assessments });
    const outcomes = [...decision.retained, ...decision.rejected, ...decision.actionable];
    return { status: outcomes.every(o => ['kept', 'decline-accepted'].includes(o.verdict)) ? 'clean' : 'unresolved', decision };
  } catch { return fail(); }
}
