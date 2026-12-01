import { createHash } from 'node:crypto';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clean = (line) => line.replace(/\x1b\[[0-9;]*m/g, '').trim().replace(/\s+/g, ' ');
// Durations differ between identical runs; strip elapsed runner timings on summary
// lines while preserving durations/thresholds inside concrete failure assertions.
const stripSummaryDurations = (line) => line.replace(/\bin \d+(?:\.\d+)?s\b/gi, 'in <duration>s').replace(/\(\d+(?:\.\d+)?\s*(?:ms|s)\)/gi, '(<duration>)');
// Strip only runner timings in detail lines (`(120 ms)`, `(1.2 s)`) while preserving integer
// or compact configuration thresholds such as `(2s)` or `(200ms)` and keeping `(<duration>)`.
const stripDetailRunnerTiming = (line) => line.replace(/\(\d+(?:\.\d+)?\s+(?:ms|s)\)\s*$/i, '(<duration>)');

/** Fingerprint trusted command output without discarding numbers that distinguish failures. */
export function acceptanceFingerprint(argv, output, testName = '') {
  if (!Array.isArray(argv) || !argv.length || argv.some((arg) => typeof arg !== 'string') ||
      typeof output !== 'string' || typeof testName !== 'string') throw new Error('Invalid command evidence');
  const lines = output.split(/\r?\n/).map(clean).filter(Boolean);
  const failureLines = lines.filter((line) => /\b([a-z]*(?:error|exception)|failed|failure|assertion|expected|actual|not ok)\b/i.test(line));
  // Prefer a detail line (assertion message, error class) over a bare summary
  // like "1 failed in 0.12s", whose duration-stripped form cannot distinguish failures.
  const detailLine = [...failureLines].reverse().find((line) => /\b([a-z]*(?:error|exception)|assertion|expected|actual)\b/i.test(line));
  const error = detailLine ? stripDetailRunnerTiming(detailLine) : stripSummaryDurations(failureLines.at(-1) || lines.at(-1) || '');
  const test = clean(testName) || [...lines].reverse().find((line) => /^(?:not ok\s+\d+\s*[-:]|(?:FAIL|FAILED)\s+)/i.test(line)) || '';
  return hash([argv, error, test]);
}

/**
 * Evaluate one outcome against trusted prior records. The caller persists the
 * returned record, and supplies snapshot trees and file-edit facts itself.
 * A finding key identifies the same blocking finding across reviewed rounds;
 * substantiveEdit is computed from the diff in that finding's file.
 *
 * @param {any} attempt
 * @param {any[]} history Previously returned records, in chronological order.
 * @param {number} maxFailedAttempts
 * @returns {any}
 */
export function decideAttempt(attempt, history = [], maxFailedAttempts = 3) {
  const invalid = () => { throw new Error('Invalid attempt evidence'); };
  if (!attempt || !Array.isArray(history) || !Number.isInteger(maxFailedAttempts) || maxFailedAttempts < 1 ||
      !['defect', 'check-failed', 'no-change', 'environment', 'timeout', 'review-limitation'].includes(attempt.outcome)) return invalid();
  if (history.some((r) => !r || typeof r.qualityFailure !== 'boolean' || typeof r.outcome !== 'string')) return invalid();
  if (attempt.outcome === 'defect' && (!Array.isArray(attempt.findings) || !attempt.findings.length ||
      attempt.findings.some((f) => !f || typeof f.key !== 'string' || !f.key || typeof f.substantiveEdit !== 'boolean'))) return invalid();

  let outcome = attempt.outcome;
  let fingerprint;
  if (outcome === 'check-failed') {
    const { command, baseline } = attempt;
    if (!command || command.failed !== true || !baseline || typeof baseline.failed !== 'boolean') return invalid();
    fingerprint = acceptanceFingerprint(command.argv, command.output, command.testName);
    // A baseline result is meaningful only for the exact same command.
    if (!Array.isArray(baseline.argv) || JSON.stringify(command.argv) !== JSON.stringify(baseline.argv)) return invalid();
    if (baseline.failed && fingerprint === acceptanceFingerprint(baseline.argv, baseline.output, baseline.testName)) {
      return { record: { outcome, qualityFailure: false, fingerprint, baseline: true }, action: 'park-baseline' };
    }
  }
  if (attempt.snapshot != null) {
    if (typeof attempt.snapshot.tree !== 'string' || !attempt.snapshot.tree ||
        typeof attempt.snapshot.carriedTree !== 'string' || !attempt.snapshot.carriedTree) return invalid();
    if (attempt.snapshot.tree === attempt.snapshot.carriedTree && ['defect', 'check-failed', 'no-change'].includes(outcome)) outcome = 'no-change';
  } else if (outcome === 'no-change') return invalid();
  if (outcome === 'no-change' && attempt.snapshot.tree !== attempt.snapshot.carriedTree) return invalid();

  /** @type {any} */
  const record = { outcome, qualityFailure: ['defect', 'check-failed', 'no-change'].includes(outcome) };
  if (outcome === 'check-failed') record.fingerprint = fingerprint;
  if (outcome === 'defect') {
    record.findings = attempt.findings.map((f) => ({ key: f.key, substantiveEdit: f.substantiveEdit }));
  }
  if (outcome === 'timeout') return { record, action: 'park-timeout' };
  if (!record.qualityFailure) return { record, action: 'continue' };

  // No-op rounds do not erase the last substantive failure or reviewed findings.
  const previous = [...history].reverse().find((r) => r.qualityFailure && r.outcome !== 'no-change');
  const repeatedCheck = outcome === 'check-failed' && previous?.outcome === 'check-failed' && previous.fingerprint === fingerprint;
  const repeatedFinding = outcome === 'defect' && previous?.outcome === 'defect' && Array.isArray(previous.findings) &&
    record.findings.some((f) => !f.substantiveEdit && previous.findings.some((p) => p.key === f.key));
  if (repeatedCheck || repeatedFinding) return { record, action: 'validate', reason: repeatedCheck ? 'repeated-check' : 'repeated-finding' };

  const failures = [...history, record].filter((r) => r.qualityFailure);
  if (failures.length >= maxFailedAttempts) {
    const allAcceptance = failures.every((r) => r.outcome === 'check-failed' && typeof r.fingerprint === 'string' && r.fingerprint.length > 0);
    return { record, action: allAcceptance ? 'escalate' : 'validate', reason: 'attempt-limit' };
  }
  return { record, action: 'send-back' };
}
