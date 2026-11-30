import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReviewReport } from '../src/foreman/review-report.mjs';

const context = { nonce: 'secret', changedPaths: ['src/Changed.mjs'], allowlist: ['src/changed.mjs'],
  handoff: 'The caller must receive a valid result.', rubricCount: 1, ignoreCase: true,
  verifiedFiles: [{ path: 'src/Changed.mjs', lineCount: 12 }] };
/** @returns {any} */
const base = () => ({ nonce: 'secret', findings: [], rubrics: [{ index: 0, met: 'met', reason: 'src/Changed.mjs:12' }],
  coverage: ['changed code'], limitations: [] });
const defect = (over = {}) => ({ id: 'F1', kind: 'defect', severity: 'High', in_scope: true,
  path: './src\\CHANGED.mjs', line: 12, claim: 'Incorrect result', evidence: 'Returns null',
  expected: 'Return a result', spec_ref: null, category: 'stub returns', failure_scenario: 'Caller fails', ...over });
const improvement = (over = {}) => ({ ...defect(), kind: 'improvement', category: 'simplify',
  better_way: 'Remove the duplicate branch', benefit: 'Less duplication', reuse: null, ...over });
const block = (r) => `\`\`\`orch-review\n${JSON.stringify(r)}\n\`\`\``;
const parse = (r, ctx = context) => parseReviewReport(block(r), ctx);

test('last block wins, including malformed or wrong nonce blocks', () => {
  assert.equal(parseReviewReport(`${block(base())}\n\`\`\`orch-review\n{`, context).verdict, 'unparseable');
  assert.equal(parseReviewReport(`${block(base())}\n\`\`\`orch-review invalid\n{}\n\`\`\``, context).verdict, 'unparseable');
  assert.equal(parseReviewReport(`${block(base())}\n${block({ ...base(), nonce: 'wrong' })}`, context).verdict, 'unparseable');
  assert.equal(parse(base()).verdict, 'pass');
});
test('only grounded in-scope defects block, advice and follow-ups stay separate', () => {
  const r = base();
  r.findings = [defect(), improvement({ id: 'F2' }), defect({ id: 'F3', in_scope: false }),
    defect({ id: 'F4', severity: 'Medium', path: 'src/other.mjs' }),
    improvement({ id: 'F5', in_scope: false })];
  const result = parse(r);
  assert.equal(result.verdict, 'changes-required');
  assert.deepEqual(result.blocking.map((f) => f.id), ['F1']);
  assert.deepEqual(result.advice.map((f) => f.id), ['F2']);
  assert.deepEqual(result.followups.map((f) => f.id), ['F3', 'F4', 'F5']);
  r.findings = [improvement()];
  assert.equal(parse(r).verdict, 'advised');
  r.findings = [defect({ severity: 'Medium', path: 'src/other.mjs', spec_ref: 'caller must receive a valid result' })];
  assert.equal(parse(r).blocking.length, 1);
});
test('cross-file High remains for validation and is never sent as automatic correction', () => {
  const r = base(); r.findings = [defect({ path: 'src/caller.mjs', spec_ref: 'The caller must receive a valid result.' })];
  const result = parse(r);
  assert.equal(result.verdict, 'changes-required');
  assert.equal(result.needsValidation.length, 1);
  assert.equal(result.blocking.length, 0);
});
test('null lines require a matching substantive handoff reference', () => {
  const r = base();
  r.findings = [defect({ severity: 'Medium', path: 'src/caller.mjs', line: null,
    spec_ref: 'The caller must receive a valid result.' })];
  assert.equal(parse(r).blocking.length, 1);
  r.findings = [defect({ path: 'src/caller.mjs', line: null,
    spec_ref: 'The caller must receive a valid result.' })];
  assert.equal(parse(r).needsValidation.length, 1);
  for (const spec_ref of [null, '', 'valid result', 'The caller must receive an invalid result.']) {
    r.findings = [defect({ line: null, spec_ref })];
    assert.equal(parse(r).verdict, 'unparseable');
  }
});
test('strict finding fields, categories, paths and identifiers', () => {
  for (const f of [defect({ id: '' }), defect({ in_scope: 'true' }), defect({ severity: 'critical' }),
    defect({ category: 'other' }), defect({ failure_scenario: '' }), defect({ path: '../outside' }),
    defect({ line: '12' }), defect({ line: 0 }), improvement({ better_way: '' }), improvement({ category: 'reuse', reuse: null })]) {
    const r = base(); r.findings = [f]; assert.equal(parse(r).verdict, 'unparseable');
  }
  const r = base(); r.findings = [defect(), defect()]; assert.equal(parse(r).verdict, 'unparseable');
});
test('rubrics must be complete, typed and supported by evidence', () => {
  for (const rubrics of [[], [{ index: 0, met: true, reason: 'src/a:1' }],
    [{ index: 0, met: 'met', reason: 'looks good' }],
    [{ index: 0, met: 'met', reason: 'src/a:1' }, { index: 0, met: 'unmet', reason: 'bad' }]]) {
    const r = base(); r.rubrics = rubrics; assert.equal(parse(r).verdict, 'unparseable');
  }
  for (const met of ['unmet', 'insufficient-evidence']) {
    const r = base(); r.rubrics = [{ index: 0, met, reason: 'Not established' }];
    assert.equal(parse(r).verdict, 'changes-required');
  }
  for (const reason of ['check: ok', 'check: failed', 'npm test exit code 1', 'exit code 0',
    '2026-11-30 12:30', '2026-11-30T12:30:45', 'looks good:1', 'src/a.mjs:0', '../src/a.mjs:1', '/src/a.mjs:1']) {
    const r = base(); r.rubrics[0].reason = reason; assert.equal(parse(r).verdict, 'unparseable', reason);
  }
  const trusted = { ...context, successfulCheckIds: ['negative-test'], verifiedFiles: [
    { path: 'src/a file.mjs', lineCount: 12 }, { path: 'README', lineCount: 3 },
  ], acceptanceResults: [
    { kind: 'command', status: 'pass', exit_code: 0, argv: ['npm', 'test'] },
    { kind: 'validator', status: 'pass', exit_code: 0, argv: ['validate'] },
    { kind: 'command', status: 'fail', exit_code: 1, argv: ['npm', 'run', 'failed'] },
    { kind: 'command', status: 'pass', exit_code: 1, argv: ['npm', 'run', 'inconsistent'] },
  ] };
  for (const reason of ['check: negative-test', 'npm test exit code 0', 'validate exited 0',
    'npm test exit:0', 'npm test exit code:0', 'validate exited:0', 'src/a file.mjs:12', './readme:3']) {
    const r = base(); r.rubrics[0].reason = reason; assert.equal(parse(r, trusted).verdict, 'pass', reason);
  }
  for (const reason of ['check: unknown', 'npm run failed exit code 0', 'npm run inconsistent exit code 0', 'npm run other exit code 0',
    'npm run other exit:0', 'npm run failed exit code:0', 'npm run inconsistent exited:0',
    'npm test exit:1', 'src/a file.mjs:13', 'README:0', 'README:9007199254740992', 'other:1']) {
    const r = base(); r.rubrics[0].reason = reason; assert.equal(parse(r, trusted).verdict, 'unparseable', reason);
  }
  const standalone = base(); standalone.rubrics[0].reason = 'npm test exit code 0';
  assert.equal(parse(standalone).verdict, 'unparseable');
  assert.equal(parse(standalone, { ...context, acceptanceResults: [] }).verdict, 'unparseable');
  assert.equal(parse(standalone, { ...context, acceptanceResults: [{ kind: 'other', status: 'pass', exit_code: 0, argv: ['npm', 'test'] }] }).verdict, 'unparseable');
  const file = base(); file.rubrics[0].reason = 'src/Changed.mjs:1';
  assert.equal(parse(file, { ...context, verifiedFiles: [] }).verdict, 'unparseable');
  assert.equal(parse(file, { ...context, verifiedFiles: undefined }).verdict, 'unparseable');
  assert.equal(parse(file, { ...context, verifiedFiles: [{ path: 'src/Changed.mjs', lineCount: 12 },
    { path: 'src/changed.mjs', lineCount: 12 }] }).verdict, 'unparseable');
  const whitespace = base(); whitespace.rubrics[0].reason = 'src/item.mjs:2';
  assert.equal(parse(whitespace, { ...context, verifiedFiles: [{ path: 'src/item.mjs ', lineCount: 2 }] }).verdict, 'unparseable');
  whitespace.rubrics[0].reason = 'src/item.mjs :2';
  assert.equal(parse(whitespace, { ...context, verifiedFiles: [{ path: 'src/item.mjs', lineCount: 2 }] }).verdict, 'unparseable');
  whitespace.rubrics[0].reason = ' src/item.mjs:2';
  assert.equal(parse(whitespace, { ...context, verifiedFiles: [{ path: 'src/item.mjs', lineCount: 2 }] }).verdict, 'unparseable');
  assert.throws(() => parse(file, { ...context, verifiedFiles: [{ path: 'README', lineCount: -1 }] }), /Invalid trusted review context/);
  assert.equal(parse({ ...base(), rubrics: [] }, { ...context, rubricCount: 0, verifiedFiles: undefined }).verdict, 'pass');
});
test('paths reject hidden roots, traversal, metadata and empty normalization', () => {
  for (const path of [' /etc/file', ' C:\\file', './C:/file', './', '.', 'src/../file',
    'src/ .git /config', 'src/.GIT/config', '\\server\\share']) {
    const r = base(); r.findings = [defect({ path })];
    assert.equal(parse(r).verdict, 'unparseable', path);
    assert.throws(() => parse(base(), { ...context, changedPaths: [path] }), /Invalid trusted review context/);
  }
  const r = base(); r.findings = [defect({ path: './src/my file.mjs' })];
  assert.equal(parse(r, { ...context, changedPaths: ['src/my file.mjs'] }).verdict, 'changes-required');
});
test('coverage and explicit verdict must agree with computed outcome', () => {
  const r = base(); r.coverage = []; assert.equal(parse(r).verdict, 'unparseable');
  r.findings = [improvement()]; assert.equal(parse(r).verdict, 'unparseable');
  r.findings = [defect()]; assert.equal(parse(r).verdict, 'changes-required');
  r.findings = [];
  r.coverage = ['checked']; r.verdict = 'changes-required'; assert.equal(parse(r).verdict, 'unparseable');
  r.findings = [defect()]; r.verdict = 'pass'; assert.equal(parse(r).verdict, 'unparseable');
  r.verdict = 'changes-required'; assert.equal(parse(r).verdict, 'changes-required');
  r.limitations = null; assert.equal(parse(r).verdict, 'unparseable');
});
