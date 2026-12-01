import assert from 'node:assert/strict';
import { validateItem } from '../src/foreman/schema.mjs';

/** Seed a record created before the public routing-task requirement. */
export function enqueueLegacyFixture(store, raw, actor) {
  const checked = validateItem(raw);
  assert.equal(checked.ok, true, checked.errors?.join('\n'));
  return store.insertItem(checked.item, actor);
}

export const fixtureTask = (size = 'XS') => ({
  version: 1, type: 'helper', class: 'C2', size, risk: 'standard',
  tools: [], modalities: ['text'], contextTokens: 1024, capability: 'coding',
});
