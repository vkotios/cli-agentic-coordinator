// ESLint flat config for the orch package and the repository's guard hooks.
// Run with `npm run lint` from orch/. The hooks live one directory up (../hooks);
// the lint script passes that path explicitly.
import { defineConfig, globalIgnores } from 'eslint/config';
import js from '@eslint/js';
import globals from 'globals';

const shared = {
  eqeqeq: ['error', 'always', { null: 'ignore' }],
  'no-eval': 'error',
  'no-implied-eval': 'error',
  'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
  // Control-character regexes are intentional here: they are the sanitizers and guards' filters.
  'no-control-regex': 'off',
};

export default defineConfig([
  globalIgnores(['node_modules/**', '.state-test/**', '.state/**', '.worktrees/**', 'native/**']),
  {
    name: 'orch/node',
    files: ['**/*.mjs', '**/*.js'],
    ignores: ['gui/**'],
    extends: [js.configs.recommended],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: { ...globals.node } },
    rules: shared,
  },
  {
    name: 'orch/gui',
    files: ['gui/**/*.js'],
    extends: [js.configs.recommended],
    languageOptions: { ecmaVersion: 2024, sourceType: 'module', globals: { ...globals.browser } },
    rules: shared,
  },
]);
