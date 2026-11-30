import { canonicalId } from '../models.mjs';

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
  const model = (v) => nonempty(v) ? canonicalId(v) : null;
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
      else if (signals.regression && verdict !== 'revert') verdict = signals.revisionJustified ? 'revise' : 'revert';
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
