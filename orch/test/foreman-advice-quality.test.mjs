import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adviceQualityCounts } from '../src/foreman/api.mjs';

test('advice quality counts only completed assessment outcomes once', () => {
  const episode = (model, reviewId, decision, improvements = [{ id: 'I1' }]) => JSON.stringify({ advisor: { model }, improvements, history: [{ reviewId, decision }] });
  const rows = [
    episode('model-a', 1, { retained: [{ id: 'I1', verdict: 'kept' }], rejected: [{ id: 'I2', verdict: 'decline-accepted' }] }),
    episode('model-a', 2, { rejected: [{ id: 'I1', verdict: 'revert' }] }, [{ id: 'I1' }, { id: 'I2' }]),
    episode('model-b', 3, { retained: [{ id: 'I1', verdict: 'kept' }] }),
    '{bad json',
  ];
  const reviews = { 1: { outcome: 'pass', verdict: 'pass' }, 2: { outcome: 'pass', verdict: 'advice-reverted' }, 3: { outcome: 'park-unresolved' } };
  const store = { q: sql => sql.startsWith('SELECT value') ? { all: () => rows.map(value => ({ value })) } : { get: id => reviews[id] } };
  assert.deepEqual(adviceQualityCounts(store), [{ model: 'model-a', kept: 1, 'decline-accepted': 1, revert: 2 }]);
});

test('advice quality counts aggregate final per-improvement outcomes across rounds', () => {
  const mkEpisode = (model, history) => JSON.stringify({ advisor: { model }, improvements: [{ id: 'I1' }, { id: 'I2' }], history });
  const rows = [
    mkEpisode('model-multi', [
      { reviewId: 10, decision: { retained: [{ id: 'I1', verdict: 'kept' }], rejected: [] } },
      { reviewId: 11, decision: { retained: [{ id: 'I2', verdict: 'kept' }], rejected: [] } },
    ]),
    mkEpisode('model-reverted-item', [
      { reviewId: 20, decision: { retained: [{ id: 'I1', verdict: 'kept' }], rejected: [] } },
      { reviewId: 21, decision: { retained: [], rejected: [{ id: 'I1', verdict: 'revert' }] } },
    ]),
  ];
  const reviews = {
    11: { outcome: 'pass', verdict: 'pass' },
    21: { outcome: 'pass', verdict: 'pass' },
  };
  const store = { q: sql => sql.startsWith('SELECT value') ? { all: () => rows.map(value => ({ value })) } : { get: id => reviews[id] } };
  assert.deepEqual(adviceQualityCounts(store), [
    { model: 'model-multi', kept: 2, 'decline-accepted': 0, revert: 0 },
    { model: 'model-reverted-item', kept: 0, 'decline-accepted': 0, revert: 1 },
  ]);
});
