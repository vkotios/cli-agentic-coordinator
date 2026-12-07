// Foreman L4 unit tests: senior-review triggers (§3.2) and plan delivery receipts (§3.3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SENIOR_REVIEW_MODES,
  DEFAULT_SENIOR_REVIEW_FILES,
  evaluateSeniorReview,
  buildPlanReceipt,
  verifyPlanReceiptHead,
  formatPrBody,
} from '../src/foreman/plan-review.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA256_PLAN = '1'.repeat(64);

test('constants expose expected modes and default file threshold', () => {
  assert.deepEqual(SENIOR_REVIEW_MODES, ['auto', 'always']);
  assert.equal(DEFAULT_SENIOR_REVIEW_FILES, 20);
});

test('evaluateSeniorReview skips senior review in auto mode when no trigger holds and files <= 20', () => {
  const out = evaluateSeniorReview({
    items: [
      { id: 'item-1', touchedRiskPath: false, escalatedPastT1: false, hasNeedsValidation: false },
      { id: 'item-2' },
    ],
    planAcceptance: { ok: true },
    diffFileCount: 20,
  });
  assert.equal(out.required, false);
  assert.equal(out.mode, 'auto');
  assert.deepEqual(out.reasons, []);
  assert.deepEqual(out.triggered, []);
  assert.equal(out.threshold, 20);
  assert.match(out.summary, /not required/);
});

test('evaluateSeniorReview fires for each of the 5 triggers individually', () => {
  const base = {
    items: [{ id: 'item-1' }],
    planAcceptance: { ok: true },
    diffFileCount: 5,
  };

  assert.deepEqual(
    evaluateSeniorReview({ ...base, items: [{ id: 'item-1', touchedRiskPath: true }] }).reasons,
    ['risk-path']
  );
  assert.deepEqual(
    evaluateSeniorReview({ ...base, items: [{ id: 'item-1', escalatedPastT1: true }] }).reasons,
    ['escalated-past-t1']
  );
  assert.deepEqual(
    evaluateSeniorReview({ ...base, items: [{ id: 'item-1', hasNeedsValidation: true }] }).reasons,
    ['needs-validation']
  );
  assert.deepEqual(
    evaluateSeniorReview({ ...base, planAcceptance: { ok: false, failedCommand: 'npm test' } }).reasons,
    ['plan-acceptance-failed']
  );
  const at21 = evaluateSeniorReview({ ...base, diffFileCount: 21 });
  assert.equal(at21.required, true);
  assert.deepEqual(at21.reasons, ['large-diff']);
});

test('evaluateSeniorReview combines multiple triggers and respects custom seniorReviewFiles', () => {
  const out = evaluateSeniorReview({
    seniorReviewFiles: 5,
    items: [
      { id: 'i1', touchedRiskPath: true },
      { id: 'i2', escalatedPastT1: true, hasNeedsValidation: true },
    ],
    planAcceptance: { ok: false },
    diffFileCount: 6,
  });
  assert.equal(out.required, true);
  assert.deepEqual(out.reasons, [
    'risk-path',
    'escalated-past-t1',
    'needs-validation',
    'plan-acceptance-failed',
    'large-diff',
  ]);
  assert.equal(out.threshold, 5);
});

test('evaluateSeniorReview mandatory always mode requires review even when zero triggers fire', () => {
  const clean = evaluateSeniorReview({
    mode: 'always',
    items: [{ id: 'i1' }],
    planAcceptance: { ok: true },
    diffFileCount: 2,
  });
  assert.equal(clean.required, true);
  assert.equal(clean.mode, 'always');
  assert.deepEqual(clean.triggered, []);
  assert.deepEqual(clean.reasons, ['mandatory-policy']);
  assert.match(clean.summary, /mandatory/);

  const withTrigger = evaluateSeniorReview({
    mode: 'always',
    items: [{ id: 'i1', touchedRiskPath: true }],
    planAcceptance: { ok: true },
    diffFileCount: 2,
  });
  assert.deepEqual(withTrigger.triggered, ['risk-path']);
  assert.deepEqual(withTrigger.reasons, ['mandatory-policy', 'risk-path']);
});

test('evaluateSeniorReview rejects invalid inputs', () => {
  assert.throws(() => evaluateSeniorReview(/** @type {any} */ (null)), /object/);
  assert.throws(() => evaluateSeniorReview({ mode: /** @type {any} */ ('never'), items: [], diffFileCount: 0 }), /mode/);
  assert.throws(() => evaluateSeniorReview({ seniorReviewFiles: 0, items: [], diffFileCount: 0 }), /seniorReviewFiles/);
  assert.throws(() => evaluateSeniorReview({ items: [], diffFileCount: -1 }), /diffFileCount/);
  assert.throws(() => evaluateSeniorReview({ items: [/** @type {any} */ ({ id: '' })], diffFileCount: 0 }), /items\[0\]/);
});

test('buildPlanReceipt hashes deterministically, validates verdicts, and verifies head SHA', () => {
  const input = {
    planId: 'plan-42',
    goal: 'Ship provider-agnostic PR delivery',
    planHash: SHA256_PLAN.toUpperCase(),
    headSha: SHA_A.toUpperCase(),
    items: [
      { id: 'wp-1', title: 'Add receipt builder', reviewReceiptId: 'rv-1', integrationSha: SHA_B },
    ],
    planChecks: { ok: true, results: [{ id: 'typecheck', command: 'npm run typecheck', ok: true }] },
    seniorReview: { required: false, verdict: /** @type {const} */ ('not-required'), reason: 'no triggers matched' },
    createdAt: '2026-12-06T00:00:00.000Z',
  };

  const r1 = buildPlanReceipt(input);
  const r2 = buildPlanReceipt(input);
  assert.equal(r1.receiptHash, r2.receiptHash);
  assert.match(r1.receiptHash, /^[0-9a-f]{64}$/);
  assert.equal(r1.headSha, SHA_A);
  assert.equal(r1.planHash, SHA256_PLAN);

  assert.deepEqual(verifyPlanReceiptHead(r1, SHA_A.toUpperCase()), { valid: true, headSha: SHA_A });
  assert.deepEqual(verifyPlanReceiptHead(r1, SHA_B), {
    valid: false,
    reason: 'stale-head',
    expected: SHA_A,
    actual: SHA_B,
  });

  // Verdict must match seniorReview.required
  assert.throws(
    () =>
      buildPlanReceipt({
        ...input,
        seniorReview: { required: false, verdict: 'approved', reason: 'mismatch' },
      }),
    /not-required/
  );
  assert.throws(
    () =>
      buildPlanReceipt({
        ...input,
        seniorReview: { required: true, verdict: 'not-required', reason: 'mismatch' },
      }),
    /cannot be "not-required"/
  );

  // planChecks.ok cannot contradict failed results or non-array results
  assert.throws(
    () =>
      buildPlanReceipt({
        ...input,
        planChecks: { ok: true, results: [{ id: 'typecheck', ok: false }] },
      }),
    /cannot be true/
  );
  assert.throws(
    () =>
      buildPlanReceipt({
        ...input,
        planChecks: /** @type {any} */ ({ ok: true, results: 'bad' }),
      }),
    /must be an array/
  );
});

test('formatPrBody renders receipt details, escapes Markdown, strips control chars, and validates guiUrl', () => {
  const receipt = buildPlanReceipt({
    planId: 'plan|99',
    goal: 'Fix\u0007 seam\u001b check [link](https://evil.example) **bold**',
    planHash: SHA256_PLAN,
    headSha: SHA_A,
    items: [{ id: 'i|1', title: 'Part | One\nLine2', reviewReceiptId: 'rv|10', integrationSha: SHA_B }],
    planChecks: { ok: true, results: [{ id: 'unit', ok: true }] },
    seniorReview: { required: false, verdict: 'not-required', reason: 'below #threshold' },
    createdAt: '2026-12-06T00:00:00.000Z',
  });

  const body = formatPrBody(receipt, { guiUrl: 'https://localhost:4321/plans/plan-99' });
  assert.match(body, /- \*\*Plan ID:\*\* `plan\|99`/);
  assert.match(body, /Fix seam check \\\[link\\\]\\\(https:\/\/evil\.example\\\) \\\*\\\*bold\\\*\\\*/);
  assert.doesNotMatch(body, /[\u0007\u001b]/);
  assert.match(body, /`i\\\|1` \| Part \\\| One Line2 \| `rv\\\|10`/);
  assert.match(body, /not required, because below \\#threshold/);
  assert.match(body, /https:\/\/localhost:4321\/plans\/plan-99/);
  assert.match(body, new RegExp(receipt.receiptHash));

  assert.throws(() => formatPrBody(receipt, { guiUrl: 'javascript:alert(1)' }), /http:\/\/ or https:\/\//);
  assert.throws(() => formatPrBody(receipt, { guiUrl: 'https://example.com/\n' }), /http:\/\/ or https:\/\//);
});
