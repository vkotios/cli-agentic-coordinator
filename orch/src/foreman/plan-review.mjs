// Foreman L4: senior-review trigger policy (§3.2) and plan delivery receipt (§3.3).
import crypto from 'node:crypto';

export const SENIOR_REVIEW_MODES = Object.freeze(['auto', 'always']);
export const DEFAULT_SENIOR_REVIEW_FILES = 20;

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const SENIOR_REVIEW_VERDICTS = new Set(['approved', 'not-required', 'changes-requested']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function cleanText(value, limit = 8000) {
  return Array.from(String(value).replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === '\n' || c === '\t' ? c : '')))
    .slice(0, limit)
    .join('');
}

function cleanInlineCell(value, limit = 200) {
  return escapeMarkdown(cleanText(value, limit).replace(/[\r\n\t]+/g, ' ')).trim();
}

function cleanCodeSpan(value, limit = 120) {
  return String(value)
    .replace(/[\p{Cc}\p{Cf}`]+/gu, '')
    .trim()
    .slice(0, limit);
}

function escapeMarkdown(value) {
  return String(value)
    .replace(/([\\`*_[\]()<>|#!~])/g, '\\$1')
    .replace(/^([ \t]*)([>+-]|\d+\.)/gm, '$1\\$2');
}

function assertValidSha(value, label) {
  if (typeof value !== 'string' || !SHA_RE.test(value)) {
    throw new Error(`${label} must be a 40- or 64-character hex SHA`);
  }
  return value.toLowerCase();
}

function assertValidSha256(value, label) {
  if (typeof value !== 'string' || !SHA256_RE.test(value)) {
    throw new Error(`${label} must be a 64-character hex SHA-256`);
  }
  return value.toLowerCase();
}

function validateHttpUrl(value, label) {
  let parsed = null;
  try {
    parsed = new URL(value);
  } catch {
    parsed = null;
  }
  if (
    typeof value !== 'string' ||
    /[\p{Cc}\p{Cf}]/u.test(value) ||
    !parsed ||
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !parsed.hostname
  ) {
    throw new Error(`${label} must be an http:// or https:// URL`);
  }
  return value;
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Evaluate whether a plan requires senior review (§3.2), supporting either
 * trigger-driven `'auto'` mode or mandatory `'always'` mode.
 * @param {{
 *   mode?: 'auto' | 'always',
 *   seniorReviewFiles?: number,
 *   items: Array<{ id: string, touchedRiskPath?: boolean, escalatedPastT1?: boolean, hasNeedsValidation?: boolean }>,
 *   planAcceptance?: { ok: boolean, failedCommand?: string | null },
 *   diffFileCount: number,
 * }} input
 */
export function evaluateSeniorReview(input) {
  if (!isPlainObject(input)) throw new Error('evaluateSeniorReview input must be an object');
  const mode = input.mode ?? 'auto';
  if (typeof mode !== 'string' || !SENIOR_REVIEW_MODES.includes(mode)) {
    throw new Error('mode must be "auto" or "always"');
  }
  const threshold = input.seniorReviewFiles ?? DEFAULT_SENIOR_REVIEW_FILES;
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > 500) {
    throw new Error('seniorReviewFiles must be an integer from 1 to 500');
  }
  if (!Number.isInteger(input.diffFileCount) || input.diffFileCount < 0) {
    throw new Error('diffFileCount must be a non-negative integer');
  }
  if (!Array.isArray(input.items)) {
    throw new Error('items must be an array');
  }
  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i];
    if (!isPlainObject(item) || !isNonEmptyString(item.id)) {
      throw new Error(`items[${i}] must be an object with a non-empty id`);
    }
    for (const flag of ['touchedRiskPath', 'escalatedPastT1', 'hasNeedsValidation']) {
      if (item[flag] !== undefined && typeof item[flag] !== 'boolean') {
        throw new Error(`items[${i}].${flag} must be a boolean when provided`);
      }
    }
  }
  if (input.planAcceptance !== undefined) {
    if (!isPlainObject(input.planAcceptance) || typeof input.planAcceptance.ok !== 'boolean') {
      throw new Error('planAcceptance must be an object with a boolean ok field');
    }
    if (
      input.planAcceptance.failedCommand !== undefined &&
      input.planAcceptance.failedCommand !== null &&
      typeof input.planAcceptance.failedCommand !== 'string'
    ) {
      throw new Error('planAcceptance.failedCommand must be a string or null');
    }
  }

  /** @type {string[]} */
  const triggered = [];
  if (input.items.some((item) => item.touchedRiskPath === true)) triggered.push('risk-path');
  if (input.items.some((item) => item.escalatedPastT1 === true)) triggered.push('escalated-past-t1');
  if (input.items.some((item) => item.hasNeedsValidation === true)) triggered.push('needs-validation');
  if (input.planAcceptance?.ok === false) triggered.push('plan-acceptance-failed');
  if (input.diffFileCount > threshold) triggered.push('large-diff');

  const required = mode === 'always' || triggered.length > 0;
  const reasons = mode === 'always' ? ['mandatory-policy', ...triggered] : [...triggered];

  let summary;
  if (!required) {
    summary = `not required, because none of the senior-review triggers matched (${input.diffFileCount}/${threshold} files)`;
  } else if (mode === 'always' && triggered.length === 0) {
    summary = 'required by mandatory senior-review policy';
  } else {
    summary = `required due to: ${reasons.join(', ')}`;
  }

  return {
    required,
    mode,
    reasons,
    triggered,
    diffFileCount: input.diffFileCount,
    threshold,
    summary,
  };
}

/**
 * Build and hash a deterministic plan delivery receipt (§3.3).
 * @param {{
 *   planId: string,
 *   goal: string,
 *   planHash: string,
 *   headSha: string,
 *   items: Array<{ id: string, title?: string, reviewReceiptId?: string | null, integrationSha: string }>,
 *   planChecks: { ok: boolean, results?: Array<{ id?: string, command?: string, ok: boolean }> },
 *   seniorReview: { required: boolean, verdict: 'approved' | 'not-required' | 'changes-requested', reason: string, reviewer?: string | null, reviewedAt?: string | null },
 *   createdAt?: string,
 * }} input
 */
export function buildPlanReceipt(input) {
  if (!isPlainObject(input)) throw new Error('buildPlanReceipt input must be an object');
  if (!isNonEmptyString(input.planId)) throw new Error('planId must be a non-empty string');
  if (!isNonEmptyString(input.goal)) throw new Error('goal must be a non-empty string');
  const planHash = assertValidSha256(input.planHash, 'planHash');
  const headSha = assertValidSha(input.headSha, 'headSha');

  if (!Array.isArray(input.items)) throw new Error('items must be an array');
  const items = input.items.map((item, idx) => {
    if (!isPlainObject(item) || !isNonEmptyString(item.id)) {
      throw new Error(`items[${idx}] must be an object with a non-empty id`);
    }
    if (item.title !== undefined && typeof item.title !== 'string') {
      throw new Error(`items[${idx}].title must be a string when provided`);
    }
    if (
      item.reviewReceiptId !== undefined &&
      item.reviewReceiptId !== null &&
      !isNonEmptyString(item.reviewReceiptId)
    ) {
      throw new Error(`items[${idx}].reviewReceiptId must be a non-empty string or null`);
    }
    const integrationSha = assertValidSha(item.integrationSha, `items[${idx}].integrationSha`);
    return Object.freeze({
      id: item.id.trim(),
      ...(item.title !== undefined ? { title: item.title } : {}),
      reviewReceiptId: item.reviewReceiptId ?? null,
      integrationSha,
    });
  });

  if (!isPlainObject(input.planChecks) || typeof input.planChecks.ok !== 'boolean') {
    throw new Error('planChecks must be an object with a boolean ok field');
  }
  if (input.planChecks.results !== undefined && !Array.isArray(input.planChecks.results)) {
    throw new Error('planChecks.results must be an array when provided');
  }
  const checkResults = Array.isArray(input.planChecks.results)
    ? input.planChecks.results.map((r, idx) => {
        if (!isPlainObject(r) || typeof r.ok !== 'boolean') {
          throw new Error(`planChecks.results[${idx}] must be an object with a boolean ok field`);
        }
        if (r.id !== undefined && typeof r.id !== 'string') {
          throw new Error(`planChecks.results[${idx}].id must be a string`);
        }
        if (r.command !== undefined && typeof r.command !== 'string') {
          throw new Error(`planChecks.results[${idx}].command must be a string`);
        }
        return Object.freeze({
          ...(r.id !== undefined ? { id: r.id } : {}),
          ...(r.command !== undefined ? { command: r.command } : {}),
          ok: r.ok,
        });
      })
    : [];
  if (input.planChecks.ok === true && checkResults.some((r) => !r.ok)) {
    throw new Error('planChecks.ok cannot be true when a recorded check failed');
  }
  const planChecks = Object.freeze({
    ok: input.planChecks.ok,
    results: Object.freeze(checkResults),
  });

  if (!isPlainObject(input.seniorReview) || typeof input.seniorReview.required !== 'boolean') {
    throw new Error('seniorReview must be an object with a boolean required field');
  }
  const sr = input.seniorReview;
  if (typeof sr.verdict !== 'string' || !SENIOR_REVIEW_VERDICTS.has(sr.verdict)) {
    throw new Error('seniorReview.verdict must be "approved", "not-required", or "changes-requested"');
  }
  if (!sr.required && sr.verdict !== 'not-required') {
    throw new Error('seniorReview.verdict must be "not-required" when seniorReview.required is false');
  }
  if (sr.required && sr.verdict === 'not-required') {
    throw new Error('seniorReview.verdict cannot be "not-required" when seniorReview.required is true');
  }
  if (!isNonEmptyString(sr.reason)) {
    throw new Error('seniorReview.reason must be a non-empty string');
  }
  if (sr.reviewer !== undefined && sr.reviewer !== null && !isNonEmptyString(sr.reviewer)) {
    throw new Error('seniorReview.reviewer must be a non-empty string or null');
  }
  if (sr.reviewedAt !== undefined && sr.reviewedAt !== null && !isNonEmptyString(sr.reviewedAt)) {
    throw new Error('seniorReview.reviewedAt must be a non-empty string or null');
  }
  const seniorReview = Object.freeze({
    required: sr.required,
    verdict: sr.verdict,
    reason: sr.reason.trim(),
    reviewer: sr.reviewer ?? null,
    reviewedAt: sr.reviewedAt ?? null,
  });

  if (input.createdAt !== undefined && !isNonEmptyString(input.createdAt)) {
    throw new Error('createdAt must be a non-empty string when provided');
  }
  const createdAt = input.createdAt ?? new Date().toISOString();

  const core = {
    planId: input.planId.trim(),
    goal: input.goal,
    planHash,
    headSha,
    items,
    planChecks,
    seniorReview,
    createdAt,
  };
  const receiptHash = crypto.createHash('sha256').update(canonicalJson(core)).digest('hex');

  return Object.freeze({
    ...core,
    items: Object.freeze(items),
    receiptHash,
  });
}

/**
 * Verify that a plan receipt still matches the current plan branch head SHA (§4 / test 6).
 * @param {{ headSha: string }} receipt
 * @param {string} currentHeadSha
 */
export function verifyPlanReceiptHead(receipt, currentHeadSha) {
  if (!isPlainObject(receipt)) throw new Error('receipt must be an object');
  const expected = assertValidSha(receipt.headSha, 'receipt.headSha');
  const actual = assertValidSha(currentHeadSha, 'currentHeadSha');
  if (expected !== actual) {
    return { valid: false, reason: 'stale-head', expected, actual };
  }
  return { valid: true, headSha: actual };
}

/**
 * Render a Markdown PR body from a plan delivery receipt (§4).
 * @param {ReturnType<typeof buildPlanReceipt>} receipt
 * @param {{ guiUrl?: string | null }} [options]
 */
export function formatPrBody(receipt, options = {}) {
  if (!isPlainObject(receipt)) throw new Error('receipt must be an object');
  if (!isPlainObject(options)) throw new Error('options must be an object');
  const headSha = assertValidSha(receipt.headSha, 'receipt.headSha');
  const planHash = assertValidSha256(receipt.planHash, 'receipt.planHash');
  const receiptHash = assertValidSha256(receipt.receiptHash, 'receipt.receiptHash');
  if (!isNonEmptyString(receipt.planId) || !isNonEmptyString(receipt.goal)) {
    throw new Error('receipt must include non-empty planId and goal');
  }
  if (!Array.isArray(receipt.items) || !isPlainObject(receipt.planChecks) || !isPlainObject(receipt.seniorReview)) {
    throw new Error('receipt is missing items, planChecks, or seniorReview');
  }

  let guiLinkLine = '';
  if (options.guiUrl !== undefined && options.guiUrl !== null) {
    const url = validateHttpUrl(options.guiUrl, 'options.guiUrl');
    guiLinkLine = `\n- **Foreman GUI:** [Open plan panel](${url})`;
  }

  const lines = [
    `## Plan Delivery Receipt: ${cleanInlineCell(receipt.planId, 120)}`,
    '',
    `**Goal:** ${escapeMarkdown(cleanText(receipt.goal, 4000).trim())}`,
    '',
    `- **Plan ID:** \`${cleanCodeSpan(receipt.planId, 120)}\``,
    `- **Plan Hash:** \`${planHash}\``,
    `- **Head SHA:** \`${headSha}\``,
    `- **Plan Checks:** ${receipt.planChecks.ok ? 'passed' : 'failed'}${
      Array.isArray(receipt.planChecks.results) && receipt.planChecks.results.length > 0
        ? ` (${receipt.planChecks.results.filter((r) => r.ok).length}/${receipt.planChecks.results.length} passed)`
        : ''
    }`,
    `- **Senior Review:** ${
      receipt.seniorReview.required
        ? `${cleanInlineCell(receipt.seniorReview.verdict, 40)} — ${escapeMarkdown(cleanText(receipt.seniorReview.reason, 500).trim())}`
        : `not required, because ${escapeMarkdown(cleanText(receipt.seniorReview.reason, 500).trim())}`
    }`,
  ];
  if (guiLinkLine) lines.push(guiLinkLine.slice(1));

  lines.push('', '### Integrated Items', '', '| Item | Title | Review Receipt | Integration SHA |', '|---|---|---|---|');
  if (receipt.items.length === 0) {
    lines.push('| _(none)_ | | | |');
  } else {
    for (const item of receipt.items) {
      const id = cleanCodeSpan(item.id, 120).replace(/\|/g, '\\|');
      const title = item.title ? cleanInlineCell(item.title, 160) : '—';
      const rev = item.reviewReceiptId ? `\`${cleanCodeSpan(item.reviewReceiptId, 120).replace(/\|/g, '\\|')}\`` : '—';
      const sha = `\`${assertValidSha(item.integrationSha, 'item.integrationSha')}\``;
      lines.push(`| \`${id}\` | ${title} | ${rev} | ${sha} |`);
    }
  }

  lines.push('', `<sub>Receipt hash: \`${receiptHash}\` · Created: ${cleanInlineCell(receipt.createdAt ?? '', 64)}</sub>`);
  return lines.join('\n');
}
