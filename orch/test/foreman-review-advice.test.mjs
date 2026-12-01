import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideAdvice, parseAdviceAssessment } from '../src/foreman/review-advice.mjs';

const facts = (changes = {}) => ({ regression: false, revisionJustified: false, outOfScope: false,
  grew: false, overlapsDefectFix: false, ...changes });
const fixture = (verdict = 'kept', status = 'APPLIED', signals = facts()) => ({
  reviewerModel: 'provider/reviewer', implementerModel: 'worker',
  improvements: [{ id: 'I1', kind: 'simplify', advisorModel: 'advisor', signals }],
  responses: [{ id: 'I1', status, detail: 'explanation' }],
  assessments: [{ id: 'I1', verdict, reason: 'reason', evidence: 'evidence' }],
});
const outcome = (input) => Object.values(decideAdvice(input)).flat()[0];

for (const [status, verdict, group] of [
  ['DECLINED', 'decline-accepted', 'rejected'], ['DECLINED', 'reissue', 'actionable'],
  ['DECLINED', 'escalate', 'actionable'], ['APPLIED', 'kept', 'retained'],
  ['APPLIED', 'revise', 'actionable'], ['APPLIED', 'revert', 'rejected'],
]) test(`${status} ${verdict}`, () => assert.equal(decideAdvice(fixture(verdict, status))[group][0].verdict, verdict));

test('regression defaults to revert or revises on trusted implementation evidence', () => {
  assert.equal(outcome(fixture('kept', 'APPLIED', facts({ regression: true }))).verdict, 'revert');
  assert.equal(outcome(fixture('kept', 'APPLIED', facts({ regression: true, revisionJustified: true }))).verdict, 'revise');
  assert.equal(outcome(fixture('revert', 'APPLIED', facts({ regression: true, revisionJustified: true }))).verdict, 'revert');
  assert.equal(outcome(fixture('revise', 'APPLIED', facts({ regression: true }))).verdict, 'revise');
  assert.equal(outcome(fixture('kept', 'APPLIED', facts({ regression: true, outOfScope: true }))).verdict, 'revise');
});
test('scope and unjustified growth require revision; justified growth may be kept', () => {
  assert.equal(outcome(fixture('kept', 'APPLIED', facts({ outOfScope: true }))).verdict, 'revise');
  const input = fixture('kept', 'APPLIED', facts({ grew: true }));
  assert.equal(outcome(input).verdict, 'revise');
  input.assessments[0].growthJustification = 'Less duplication despite added lines';
  assert.equal(outcome(input).verdict, 'kept');
  input.improvements[0].kind = 'clarity';
  delete input.assessments[0].growthJustification;
  assert.equal(outcome(input).growthSignal, false);
});
test('a revert sharing a defect fix asks to undo only the improvement', () => {
  const result = outcome(fixture('revert', 'APPLIED', facts({ overlapsDefectFix: true })));
  assert.equal(result.verdict, 'revise');
  assert.equal(result.undoOnlyImprovement, true);
});
test('binds multiple outcomes by ID regardless of response order', () => {
  const input = fixture();
  input.improvements.push({ id: 'I2', kind: 'reuse', advisorModel: 'another-advisor', signals: facts() });
  input.responses.unshift({ id: 'I2', status: 'DECLINED', detail: 'reason' });
  input.assessments.unshift({ id: 'I2', verdict: 'reissue', reason: 'unclear', evidence: 'response' });
  const result = decideAdvice(input);
  assert.equal(result.retained[0].id, 'I1');
  assert.equal(result.actionable[0].id, 'I2');
});
test('reject missing, duplicate, unexpected and contradictory facts', () => {
  const variants = [
    (x) => { x.responses = []; }, (x) => { x.assessments = []; },
    (x) => { x.improvements.push(x.improvements[0]); }, (x) => { x.responses.push(x.responses[0]); },
    (x) => { x.assessments.push(x.assessments[0]); }, (x) => { x.assessments[0].id = 'other'; },
    (x) => { x.reviewerModel = 'other/WORKER'; }, (x) => { x.reviewerModel = 'other/ADVISOR'; },
    (x) => { x.reviewerModel = ''; }, (x) => { x.improvements[0].advisorModel = null; },
    (x) => { x.assessments[0].verdict = 'reissue'; }, (x) => { x.assessments[0].reason = ' '; },
    (x) => { x.assessments[0].evidence = ''; }, (x) => { x.responses[0].detail = ''; },
    (x) => { delete x.improvements[0].signals.regression; },
    (x) => { x.responses[0].status = 'DECLINED'; x.assessments[0].verdict = 'reissue'; x.improvements[0].signals.grew = true; },
  ];
  for (const change of variants) { const input = fixture(); change(input); assert.throws(() => decideAdvice(input), /Invalid/); }
});

test('effort variants of one model identity cannot review or assess each other', () => {
  const reviewer = fixture();
  reviewer.reviewerModel = 'gemini-4-neon-high';
  reviewer.implementerModel = 'gemini-4-neon-medium';
  assert.throws(() => decideAdvice(reviewer), /Invalid/);
  const advisor = fixture();
  advisor.reviewerModel = 'gemini-4-neon-high';
  advisor.improvements[0].advisorModel = 'gemini-4-neon-medium';
  assert.throws(() => decideAdvice(advisor), /Invalid/);
  const distinct = fixture();
  distinct.reviewerModel = 'gemini-4-neon-high';
  assert.equal(decideAdvice(distinct).retained[0].verdict, 'kept');
});

test('assessment report binds nonce and explicit outcomes to trusted signals', () => {
  const input = fixture();
  const { assessments, ...facts } = input;
  const context = { ...facts, nonce: 'assessment-nonce' };
  const block = (body) => '```orch-assessment\n' + JSON.stringify(body) + '\n```';
  const report = block({ nonce: context.nonce, assessments });
  assert.equal(parseAdviceAssessment(report, context).status, 'clean');
  assert.equal(parseAdviceAssessment(report, { ...context, nonce: 'other' }).status, 'invalid');
  assert.equal(parseAdviceAssessment(report + '\ntext', context).status, 'invalid');
  assert.equal(parseAdviceAssessment(report + '\n```orch-assessment invalid', context).status, 'invalid');
  assert.equal(parseAdviceAssessment(block({ nonce: context.nonce, assessments: [] }), context).status, 'invalid');
  assert.equal(parseAdviceAssessment(report, { ...context, reviewerModel: 'advisor' }).status, 'invalid');
  const regression = structuredClone(context);
  regression.improvements[0].signals.regression = true;
  const result = parseAdviceAssessment(report, regression);
  assert.equal(result.status, 'unresolved');
  assert.equal(result.decision.rejected[0].verdict, 'revert');
});
