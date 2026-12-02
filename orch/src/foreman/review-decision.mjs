import { needsReview } from './schema.mjs';

/**
 * Decide only the state transition. Round reconciliation, validation evidence and
 * the transaction that applies this decision belong to the caller.
 *
 * @param {{state: string, spec?: any, action?: string, parkTag?: string,
 *   reviewInFlight?: boolean, waitingFor?: string, findingIds?: string[],
 *   validations?: {id: string, status: string}[]}} item
 * @param {{outcome: string, containment: string, unresolved: boolean,
 *   allFailedAttemptsRecordedAcceptanceFailures?: boolean} | null} lastRound
 * @param {{autoReview: boolean}} settings Project-specific auto-review setting.
 * @returns {{state: string, parkTag?: string, phase?: string, carry?: null, waitingFor?: 'findings' | 'advice'}}
 */
export function decideNext(item, lastRound, settings) {
  const invalid = () => { throw new Error('Contradictory or unsupported review decision facts'); };
  if (!item || !settings || typeof settings.autoReview !== 'boolean') return invalid();

  if (item.state === 'verifying') {
    if (item.action !== 'verified' || lastRound !== null || !item.spec ||
        !Array.isArray(item.spec.acceptance) || item.reviewInFlight) return invalid();
    return { state: needsReview(item.spec) && settings.autoReview ? 'reviewing' : 'needs-review' };
  }

  if (item.state === 'needs-review' || item.state === 'parked') {
    if (item.action !== 'start-review' || item.reviewInFlight !== false || lastRound !== null ||
        (item.state === 'parked' && item.parkTag !== 'review-failed') ||
        (item.state === 'needs-review' && item.parkTag != null)) return invalid();
    return { state: 'reviewing' };
  }

  if (item.state === 'reviewing') {
    if (item.action != null || !lastRound || typeof lastRound.unresolved !== 'boolean' ||
        !['clear', 'breached'].includes(lastRound.containment)) return invalid();
    if (lastRound.containment === 'breached' && lastRound.outcome !== 'park-breach') return invalid();
    if (lastRound.containment === 'clear' && lastRound.outcome === 'park-breach') return invalid();
    if (lastRound.unresolved && lastRound.outcome !== 'park-unresolved') return invalid();
    if (!lastRound.unresolved && lastRound.outcome === 'park-unresolved') return invalid();
    switch (lastRound.outcome) {
      case 'pass': return { state: 'needs-review' };
      case 'send-back': return { state: 'ready' };
      case 'escalate':
        if (lastRound.allFailedAttemptsRecordedAcceptanceFailures !== true) return invalid();
        return { state: 'ready', phase: 'escalated', carry: null };
      case 'park-breach': return { state: 'parked', parkTag: 'review-breach' };
      case 'park-failed': return { state: 'parked', parkTag: 'review-failed' };
      case 'park-unresolved': return { state: 'parked', parkTag: 'review-unresolved' };
      case 'validate-findings': return { state: 'awaiting-validation', waitingFor: 'findings' };
      case 'validate-advice': return { state: 'awaiting-validation', waitingFor: 'advice' };
      case 'deferred': return { state: 'reviewing' };
      default: return invalid();
    }
  }

  if (item.state === 'awaiting-validation') {
    if (lastRound !== null || item.reviewInFlight !== false) return invalid();
    if (item.waitingFor === 'advice' && item.action === 'skip-advice' &&
        item.findingIds == null && item.validations == null) return { state: 'needs-review' };
    if (item.waitingFor !== 'findings' || item.action !== 'validate-findings' ||
        !Array.isArray(item.findingIds) || !item.findingIds.length || !Array.isArray(item.validations) ||
        new Set(item.findingIds).size !== item.findingIds.length ||
        item.findingIds.some((id) => typeof id !== 'string' || !id) ||
        item.validations.length !== item.findingIds.length ||
        new Set(item.validations.map((v) => v.id)).size !== item.validations.length ||
        item.validations.some((v) => !item.findingIds.includes(v.id) ||
          !['confirmed', 'refuted', 'unverifiable'].includes(v.status))) return invalid();
    if (item.validations.some((v) => v.status === 'unverifiable')) return { state: 'parked', parkTag: 'needs-input' };
    if (item.validations.some((v) => v.status === 'confirmed')) return { state: 'ready', phase: 'escalated', carry: null };
    if (item.validations.every((v) => v.status === 'refuted')) return { state: 'needs-review' };
    return { state: 'parked', parkTag: 'needs-input' };
  }
  return invalid();
}
