import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { acceptanceFingerprint, decideAttempt } from '../src/foreman/review-attempt.mjs';

const cmd = (output = 'Error: expected 4 got 5', argv = ['npm', 'test']) => ({ argv, output, failed: true });
const check = (output, baseline = { argv: ['npm', 'test'], failed: false }) =>
  ({ outcome: 'check-failed', command: cmd(output), baseline });
const noop = () => ({ outcome: 'no-change', snapshot: { tree: 'a', carriedTree: 'a' } });
const defect = (key, substantiveEdit = false) => ({ outcome: 'defect', findings: [{ key, substantiveEdit }] });

test('baseline requires the same command and matching failure signature', () => {
  const same = decideAttempt(check(undefined, cmd()));
  assert.equal(same.action, 'park-baseline');
  assert.equal(same.record.qualityFailure, false);
  assert.equal(decideAttempt(check(undefined, cmd('Error: expected 4 got 6'))).action, 'send-back');
  assert.throws(() => decideAttempt(check(undefined, cmd(undefined, ['other']))), /Invalid/);
  assert.throws(() => decideAttempt({ outcome: 'check-failed', command: cmd() }), /Invalid/);
});

test('fingerprints use argv, the final error line, test name and numeric details', () => {
  const a = acceptanceFingerprint(['test'], 'noise\nFAIL widget\nError: expected 4 got 5\nsummary');
  assert.equal(a, acceptanceFingerprint(['test'], 'different noise\r\nFAIL   widget\r\n Error: expected 4 got 5 \r\nsummary'));
  assert.notEqual(a, acceptanceFingerprint(['test'], 'FAIL widget\nError: expected 4 got 6'));
  assert.notEqual(a, acceptanceFingerprint(['test'], 'FAIL other\nError: expected 4 got 5'));
  assert.notEqual(a, acceptanceFingerprint(['test', 'other'], 'FAIL widget\nError: expected 4 got 5'));
  assert.notEqual(acceptanceFingerprint(['test'], 'Error: broken', 'case 1'), acceptanceFingerprint(['test'], 'Error: broken', 'case 2'));
});

test('compound error classes distinguish failures with the same TAP header and tail', () => {
  const output = (error) => `not ok 1 - same test\n${error}: broken\ncommon tail`;
  for (const error of ['TypeError', 'ReferenceError', 'AssertionError']) {
    const current = check(output(error), cmd(output('Error')));
    assert.equal(decideAttempt(current).action, 'send-back');
    const previous = decideAttempt(check(output('Error'))).record;
    assert.equal(decideAttempt(current, [previous]).action, 'send-back');
  }
  assert.notEqual(acceptanceFingerprint(['test'], output('TypeError')), acceptanceFingerprint(['test'], output('ReferenceError')));
});

test('compound exception classes distinguish failures with the same TAP header and stack frame', () => {
  const output = (exception) => `not ok 1 - same test\n${exception}: broken\n    at common.frame(File.java:42)`;
  const runtime = output('RuntimeException');
  const illegalState = output('IllegalStateException');
  assert.notEqual(acceptanceFingerprint(['npm', 'test'], runtime), acceptanceFingerprint(['npm', 'test'], illegalState));
  const previous = decideAttempt(check(runtime)).record;
  assert.equal(decideAttempt(check(illegalState, cmd(runtime))).action, 'send-back');
  assert.equal(decideAttempt(check(illegalState), [previous]).action, 'send-back');
});

test('defect evidence requires a blocking finding identity', () => {
  assert.throws(() => decideAttempt({ outcome: 'defect', findings: [] }), /Invalid/);
  assert.throws(() => decideAttempt({ outcome: 'defect', findings: [], snapshot: { tree: 'a', carriedTree: 'a' } }), /Invalid/);
  assert.throws(() => decideAttempt({ outcome: 'defect', findings: [{ key: '', substantiveEdit: false }] }), /Invalid/);
});

test('no-op is determined from trusted trees', () => {
  const result = decideAttempt({ ...defect('x'), snapshot: { tree: 'a', carriedTree: 'a' } });
  assert.equal(result.record.outcome, 'no-change');
  assert.equal(result.record.qualityFailure, true);
  assert.throws(() => decideAttempt({ outcome: 'no-change' }), /Invalid/);
  assert.throws(() => decideAttempt({ outcome: 'no-change', snapshot: { tree: 'a', carriedTree: 'b' } }), /Invalid/);
});

test('repeated acceptance failure survives a no-op but different failures break the sequence', () => {
  const first = decideAttempt(check()).record;
  const middle = decideAttempt(noop(), [first]).record;
  assert.equal(decideAttempt(check(), [first, middle]).reason, 'repeated-check');
  const different = decideAttempt(check('Error: expected 4 got 6'), [first]).record;
  assert.equal(decideAttempt(check(), [first, different], 4).action, 'send-back');
});

test('failure fingerprints ignore durations but keep failure details', () => {
  const a = acceptanceFingerprint(['npm', 'test'], 'not ok 1 - case\nAssertionError: expected 4 got 5\n1 failed in 0.12s');
  assert.equal(a, acceptanceFingerprint(['npm', 'test'], 'not ok 1 - case\nAssertionError: expected 4 got 5\n1 failed in 3.45s'));
  assert.equal(a, acceptanceFingerprint(['npm', 'test'], 'not ok 1 - case\r\nAssertionError: expected 4 got 5\r\n1 failed in 0.12s'));
  assert.equal(acceptanceFingerprint(['npm', 'test'], 'Error: boom (1200 ms)'), acceptanceFingerprint(['npm', 'test'], 'Error: boom (3400 ms)'));
  assert.equal(acceptanceFingerprint(['npm', 'test'], 'Error: boom (1200 ms)'), acceptanceFingerprint(['npm', 'test'], 'Error: boom (1.2 s)'));
  assert.notEqual(a, acceptanceFingerprint(['npm', 'test'], 'not ok 1 - case\nAssertionError: expected 4 got 6\n1 failed in 0.12s'));
  assert.notEqual(a, acceptanceFingerprint(['npm', 'test'], 'not ok 2 - case\nAssertionError: expected 4 got 5\n1 failed in 0.12s'));
  // A duration-only change in a runner summary still counts as the same repeated failure.
  const first = decideAttempt(check('Error: expected 4 got 5\n1 failed in 0.12s')).record;
  assert.equal(decideAttempt(check('Error: expected 4 got 5\n1 failed in 9.99s'), [first]).reason, 'repeated-check');
  // Concrete assertion lines keep durations/thresholds intact while stripping trailing test runner timings.
  assert.notEqual(
    acceptanceFingerprint(['npm', 'test'], 'AssertionError: expected response in 2s'),
    acceptanceFingerprint(['npm', 'test'], 'AssertionError: expected response in 5s'),
  );
  assert.equal(
    acceptanceFingerprint(['npm', 'test'], 'AssertionError: expected response in 2s (120 ms)'),
    acceptanceFingerprint(['npm', 'test'], 'AssertionError: expected response in 2s (950 ms)'),
  );
  // Parenthesized assertion thresholds remain distinct while trailing runner timings preserve 7dfedac hashes.
  assert.notEqual(
    acceptanceFingerprint(['npm', 'test'], 'AssertionError: expected configured timeout (2s)'),
    acceptanceFingerprint(['npm', 'test'], 'AssertionError: expected configured timeout (5s)'),
  );
  assert.notEqual(
    acceptanceFingerprint(['npm', 'test'], 'AssertionError: expected configured timeout (200ms)'),
    acceptanceFingerprint(['npm', 'test'], 'AssertionError: expected configured timeout (500ms)'),
  );
  assert.notEqual(
    acceptanceFingerprint(['npm', 'test'], 'AssertionError: expected configured timeout (2.5s)'),
    acceptanceFingerprint(['npm', 'test'], 'AssertionError: expected configured timeout (5.0s)'),
  );
  const legacyHash = createHash('sha256').update(JSON.stringify([['npm', 'test'], 'Error: boom (<duration>)', ''])).digest('hex');
  assert.equal(acceptanceFingerprint(['npm', 'test'], 'Error: boom (120 ms)'), legacyHash);
  assert.equal(
    decideAttempt(check('Error: boom (120 ms)'), [{ outcome: 'check-failed', qualityFailure: true, fingerprint: legacyHash }]).reason,
    'repeated-check',
  );
});

test('repeated blocking finding requires no substantive edit and survives no-op', () => {
  const first = decideAttempt(defect('file:issue')).record;
  const middle = decideAttempt(noop(), [first]).record;
  assert.equal(decideAttempt(defect('file:issue'), [first, middle]).reason, 'repeated-finding');
  assert.equal(decideAttempt(defect('file:issue', true), [first]).action, 'send-back');
  assert.equal(decideAttempt(defect('other'), [first]).action, 'send-back');
});

test('typed non-quality outcomes and attempt limit', () => {
  for (const outcome of ['environment', 'review-limitation']) {
    const result = decideAttempt({ outcome });
    assert.equal(result.record.qualityFailure, false);
    assert.equal(result.action, 'continue');
  }
  assert.equal(decideAttempt({ outcome: 'timeout' }).action, 'park-timeout');
  const a = decideAttempt(check()).record;
  const b = decideAttempt(check('Error: other'), [a]).record;
  assert.equal(decideAttempt(check('Error: third'), [a, b]).action, 'escalate');
  const d = decideAttempt(defect('x')).record;
  assert.equal(decideAttempt(check('Error: third'), [a, d]).action, 'validate');
  const n = decideAttempt(noop(), [a]).record;
  assert.equal(decideAttempt(check('Error: third'), [a, n]).action, 'validate');

  // Arbitrary output numbers (e.g. timeouts) stay distinct; runner summary durations normalize.
  assert.notEqual(
    acceptanceFingerprint(['cmd'], 'Timeout in 2s'),
    acceptanceFingerprint(['cmd'], 'Timeout in 5s'),
  );
  assert.equal(
    acceptanceFingerprint(['pytest'], '3 failed in 1.20s'),
    acceptanceFingerprint(['pytest'], '3 failed in 4.80s'),
  );
  assert.equal(
    acceptanceFingerprint(['npm', 'test'], 'FAIL widget (120 ms)\nError: broken'),
    acceptanceFingerprint(['npm', 'test'], 'FAIL widget (150 ms)\nError: broken'),
  );
  assert.notEqual(
    acceptanceFingerprint(['npm', 'test'], 'FAIL widget (2s)\nError: broken'),
    acceptanceFingerprint(['npm', 'test'], 'FAIL widget (3s)\nError: broken'),
  );
});
