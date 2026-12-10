// Every static CLI and MCP `--by` usage string listed here matches CLAIMANTS in order.
// (Separate GUI allowlists exist in src/gui/server.mjs and gui/app.js.)
// Only lists (containing `|`) are checked; placeholders such as `--by <x>` or `--by <holder>` are not claimant lists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { KIT } from './helpers.mjs';
import { CLAIMANTS } from '../src/claims.mjs';

const FILES = ['bin/orch.mjs', 'src/commands.mjs', 'src/claims.mjs', 'src/mcp.mjs'];

test('every --by usage text lists exactly the accepted claimants, in order', () => {
  let seen = 0;
  for (const rel of FILES) {
    const text = fs.readFileSync(path.join(KIT, rel), 'utf8');
    for (const m of text.matchAll(/--by <([A-Za-z-]+(?:\|[A-Za-z-]+)+)>/g)) {
      seen++;
      assert.deepEqual(m[1].split('|'), CLAIMANTS, `${rel}: ${m[0]}`);
    }
  }
  assert.ok(seen >= 6, `expected at least 6 --by usage texts, found ${seen}`);
});
