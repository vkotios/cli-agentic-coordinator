#!/usr/bin/env node
// `npm run lint`: ESLint over orch/ and ../hooks/. Both scopes always run, so findings in
// one do not hide the other; the exit code is non-zero when either reports a finding.
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ORCH = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const eslint = path.join(ORCH, 'node_modules', 'eslint', 'bin', 'eslint.js');
const scopes = [
  { name: 'orch', cwd: ORCH, args: ['--max-warnings', '0', '.'] },
  { name: 'hooks', cwd: path.dirname(ORCH), args: ['--config', 'orch/eslint.config.mjs', '--max-warnings', '0', 'hooks'] },
];
let code = 0;
for (const s of scopes) {
  const r = spawnSync(process.execPath, [eslint, ...s.args], { cwd: s.cwd, stdio: 'inherit' });
  if (r.status !== 0) { code = 1; console.error(`lint (${s.name}): ${r.error ? r.error.message : `exit ${r.status}`}`); }
}
process.exitCode = code;
