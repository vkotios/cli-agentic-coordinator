import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideNext } from '../src/foreman/review-decision.mjs';

const settings = { autoReview: true };
const full = { review: 'full', acceptance: [{ kind: 'command' }] };
const light = { review: 'light', acceptance: [{ kind: 'command' }] };
const rubric = { review: 'light', acceptance: [{ kind: 'rubric' }] };
const verified = (spec) => ({ state: 'verifying', action: 'verified', spec });
const round = (outcome, containment = 'clear', unresolved = false) => ({ outcome, containment, unresolved });
const waiting = (over = {}) => ({ state: 'awaiting-validation', reviewInFlight: false, ...over });
const findings = (statuses) => waiting({ waitingFor: 'findings', action: 'validate-findings',
  findingIds: statuses.map((_, i) => `f${i}`), validations: statuses.map((status, i) => ({ id: `f${i}`, status })) });

/** @type {any[][]} */
const rows = [
  ['verified full', verified(full), null, settings, { state: 'reviewing' }],
  ['verified rubric', verified(rubric), null, settings, { state: 'reviewing' }],
  ['verified light without rubric', verified(light), null, settings, { state: 'needs-review' }],
  ['automatic review disabled', verified(full), null, { autoReview: false }, { state: 'needs-review' }],
  ...[
    ['pass', { state: 'needs-review' }],
    ['send-back', { state: 'ready' }],
    ['park-failed', { state: 'parked', parkTag: 'review-failed' }],
    ['validate-advice', { state: 'awaiting-validation', waitingFor: 'advice' }],
    ['deferred', { state: 'reviewing' }],
  ].map(([outcome, expected]) => [outcome, { state: 'reviewing' }, round(outcome), settings, expected]),
  ['recorded acceptance failures permit direct escalation', { state: 'reviewing' },
    { ...round('escalate'), allFailedAttemptsRecordedAcceptanceFailures: true }, settings,
    { state: 'ready', phase: 'escalated', carry: null }],
  ['blocking findings await validation', { state: 'reviewing' }, round('validate-findings'), settings,
    { state: 'awaiting-validation', waitingFor: 'findings' }],
  ['breach', { state: 'reviewing' }, round('park-breach', 'breached'), settings, { state: 'parked', parkTag: 'review-breach' }],
  ['unresolved', { state: 'reviewing' }, round('park-unresolved', 'clear', true), settings, { state: 'parked', parkTag: 'review-unresolved' }],
  ['skip advice', waiting({ waitingFor: 'advice', action: 'skip-advice' }), null, settings, { state: 'needs-review' }],
  ['confirmed finding', findings(['refuted', 'confirmed']), null, settings, { state: 'ready', phase: 'escalated', carry: null }],
  ['confirmed with unresolved finding', findings(['confirmed', 'unverifiable']), null, settings, { state: 'parked', parkTag: 'needs-input' }],
  ['all refuted', findings(['refuted', 'refuted']), null, settings, { state: 'needs-review' }],
  ['unverifiable remains', findings(['refuted', 'unverifiable']), null, settings, { state: 'parked', parkTag: 'needs-input' }],
  ['start from needs-review', { state: 'needs-review', action: 'start-review', reviewInFlight: false }, null, settings, { state: 'reviewing' }],
  ['start from review-failed', { state: 'parked', parkTag: 'review-failed', action: 'start-review', reviewInFlight: false }, null, settings, { state: 'reviewing' }],
];

for (const [name, item, lastRound, config, expected] of rows) {
  test(`decision table: ${name}`, () => assert.deepEqual(decideNext(item, lastRound, config), expected));
}

test('validation decisions carry their reason into the next action', () => {
  const advice = decideNext({ state: 'reviewing' }, round('validate-advice'), settings);
  assert.deepEqual(decideNext({ ...advice, reviewInFlight: false, action: 'skip-advice' }, null, settings),
    { state: 'needs-review' });

  const blocking = decideNext({ state: 'reviewing' }, round('validate-findings'), settings);
  assert.deepEqual(decideNext({ ...blocking, reviewInFlight: false, action: 'validate-findings',
    findingIds: ['f0'], validations: [{ id: 'f0', status: 'confirmed' }] }, null, settings),
  { state: 'ready', phase: 'escalated', carry: null });
});

/** @type {any[][]} */
const rejected = [
  ['direct escalation without acceptance failure evidence', { state: 'reviewing' }, round('escalate')],
  ['direct escalation with contrary acceptance failure evidence', { state: 'reviewing' },
    { ...round('escalate'), allFailedAttemptsRecordedAcceptanceFailures: false }],
  ['breached pass', { state: 'reviewing' }, round('pass', 'breached')],
  ['unresolved pass', { state: 'reviewing' }, round('pass', 'clear', true)],
  ['skip findings', { ...findings(['confirmed']), action: 'skip-advice' }, null],
  ['validate advice as findings', waiting({ waitingFor: 'advice', action: 'validate-findings' }), null],
  ['run while waiting', waiting({ waitingFor: 'findings', action: 'run' }), null],
  ['partial validation', { ...findings(['confirmed', 'refuted']), validations: [{ id: 'f0', status: 'confirmed' }] }, null],
  ['duplicate validation', { ...findings(['confirmed', 'refuted']), validations: [{ id: 'f0', status: 'confirmed' }, { id: 'f0', status: 'refuted' }] }, null],
  ['unknown finding', { ...findings(['confirmed']), validations: [{ id: 'other', status: 'confirmed' }] }, null],
  ['start wrong park tag', { state: 'parked', parkTag: 'timeout', action: 'start-review', reviewInFlight: false }, null],
  ['start with review in flight', { state: 'needs-review', action: 'start-review', reviewInFlight: true }, null],
  ['start with unknown in-flight status', { state: 'needs-review', action: 'start-review' }, null],
  ['start without action', { state: 'needs-review', reviewInFlight: false }, null],
  ['verification with prior round', verified(full), round('pass')],
];
for (const [name, item, lastRound] of rejected) {
  test(`reject: ${name}`, () => assert.throws(() => decideNext(item, lastRound, settings), /Contradictory/));
}
